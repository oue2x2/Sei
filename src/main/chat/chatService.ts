/**
 * Chat turn orchestration (main process). Builds the prompt, calls Anthropic,
 * runs the single `launch` tool loop, persists both sides, returns the reply.
 *
 * The launch loop implements the user's spec: launch() starts the summon
 * immediately when a LAN world is open; otherwise it feeds a plain-language
 * tool_result back to the model explaining the world is not open and how to open
 * it, and the model paraphrases that in its own voice.
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import type { ChatMessage, ChatOpenedOptions, ChatSendResult, LanState, SpokenLineContext } from '../../shared/ipc';
import { forgeHostBlock, FORGE_HOST_BLOCKED, summonBlockedProps, type LanHost } from '../../shared/ipc';
import { loadAnalytics } from '../lazyAnalytics';
import type { GameId, WorldStates } from '../../shared/gameIpc';
import { paths } from '../paths';
import { loadConfig } from '../configStore';
import { getCharacter, patchCharacter } from '../characterStore';
import { CHAT_TIMEOUT_MS } from './sdk';
// The multi-provider LLM layer (china-compat W1). Anthropic (cloud-proxy and
// local BYOK) rides the exact old SDK path inside it, streaming included.
import { activeLlmVision, buildLlmProvider } from '../llm';
import {
  attachCapability,
  attachmentBlocks,
  attachmentNote,
  normalizeUploads,
  refOf,
  type ChatAttachmentUpload,
} from '../../shared/chatAttachments';
import { classifyUsageLimit, raiseUsageLimitPopup } from './usageLimit';
import { personaCloudAllowed } from '../cloud/personaModeration';
import type { PersonaSurface } from '../../shared/personaModeration';
import {
  buildSystemBlocks,
  markLastMessageCached,
  appendUncachedTail,
  appendUncachedBlocks,
  clockTailNote,
  chatSurfaceTools,
  SELF_LAUNCH_GAMES,
} from './chatPrompts';
import { isWebTool, webToolsFor, splitTextAroundServerSearch, replyTextOf, mergeFollowUpContent } from '../../bot/web/webTools.js';
import { getChatWebSession, resolveWebSearchSettings } from '../llm/webSearchSettings';
import type { LlmCallParams, LlmMessage, LlmProvider, LlmResult, LlmToolDef } from '../llm/types';
import type { UserConfig } from '../../shared/characterSchema';
import { appendMemory, humanizeMemoryStamps, memoryEntries, withoutForgetNote } from '../../bot/brain/memory/memoryLog.js';
import { isSilenceFiller } from '../../bot/brain/silenceFiller.js';
import { normalizeNextStep, nextStepMemoryLine, normalizePlayerLine, parsePlanGameField, PLAN_GAMES } from '../../bot/brain/nextStep.js';
import { callGreetingNote, voiceIdleNote } from '../../bot/brain/promptLibrary.js';
import { noteCompanionGoodbye, type NextStepHookResult } from '../sessionGoodbye';
import { isNoteLeak, stripThoughtTags } from './noteLeak';
import { isCallActive } from '../voice/callState';
import { splitReplyParts, type ReplyPart } from './replyParts';
import { readFaceTags, type FacePalette } from '../../bot/brain/faceExpressions.js';
import { emitReplyFaces } from '../facepack/faceEvents';
import { facesEnabled } from '../facepack/facepackDev';
import { facePaletteForCharacterName } from '../facepack/facepackStore';
import { readChatContext, foldIfDue } from './continuity';
import { toMessages, voiceWindowStart } from './transcript';
import { scopedTurnCurrent, withScopedTurn } from '../profile/scopeBarrier';
import { noteSeilinkChatTurn } from '../seilink/host/hostSignals';
import { maybeCompactChatMemory } from './memoryCompaction';
import { readKnowledgeForPrompt } from '../knowledge/knowledgeStore';
import { companionLanguageFor } from '../companionLanguage';
import { LOOK_TOOL_NAME, lookAtRoom, lookResultContent, lookToolResult, roomForSurface, roomPromptLine, type RoomContext, type RoomLook } from '../seilink/roomContext';
import type { RoomImage } from '../seilink/roomRender';
import type { ChatPhaseKey } from '../replyLatency';
import { roomChangeTurnNote } from '../seilink/roomChangeNote';
import { callPictureDecision, DECORATE_TOOL_NAME, decorateToolFor, editorTurnNote, notePictureSent, runDecorate } from '../seilink/editorTogether';
import { DECORATE_MAX_CHANGES } from '../../shared/seilinkDecorate';
import * as chatStore from './chatStore';
import {
  drainThoughts,
  pushThought,
  renderThoughtNote,
  THOUGHT_FIRST_MEETING,
  thoughtFirstMoment,
  THOUGHT_JOINING_GAME,
} from './thoughts';

export interface ChatDeps {
  getLanState: () => LanState;
  /**
   * Game adapters (M0, 260908): every registered game's world state, for the
   * launch tool's non-Minecraft games and their status lines. Optional; absent
   * means only Minecraft is launchable (getLanState).
   */
  getWorldStates?: () => WorldStates;
  /** Fork the bot into `game` (default 'minecraft'). */
  summon: (characterId: string, game?: GameId) => Promise<void>;
  /** Task 4 — true when the character's bot is fully spawned in-world right now. */
  isInGame?: (characterId: string) => boolean;
  /**
   * 261130 world wait: true while the character's summon waits for the
   * player's world to open (it joins on its own once it does).
   */
  waitingForWorld?: (characterId: string) => boolean;
  /**
   * 261020 (review): the game of the character's live play session, or null.
   * A chat quit_game whose plan leaves next_time_game out labels the plan
   * with it, matching the tag main gives the plan at game end.
   */
  liveGame?: (characterId: string) => GameId | null;
  /**
   * Task 4 — route a message INTO the live game session (shared brain + prompt
   * cache). Returns false if no session took it, so the caller can fall back to
   * the standalone chat brain.
   */
  routeToBot?: (
    characterId: string,
    payload: { from: string; text: string; voice?: boolean; interrupted?: { line: string } },
  ) => boolean;
  /** The (non-blocking) join kicked off by launch() failed — report it to the
   * player in the companion's own voice (index.ts sendLaunchFailedTurn). */
  onLaunchFailed?: (characterId: string, reason: string) => void;
  /**
   * Task 5 — the companion called quit() from chat: leave the game and end the
   * live session (supervisor.stop). A no-op when no session is live.
   */
  leaveGame?: (characterId: string) => void;
  /**
   * Voice calls (260706): push ONE already-persisted companion reply to the
   * renderer immediately (the `chat:message` channel, no re-persist). Used by the
   * streaming voice turn to emit each sentence the moment it completes, so TTS
   * starts on sentence 1 while the rest still generates. Wired to pushChatMessage
   * in index.ts; absent → the turn falls back to the blocking, all-at-once path.
   *
   * `speech` places the line inside its own reply for TTS utterance conditioning
   * (260729) — the streamed path's equivalent of the reveal loop's prev/more.
   */
  emitReply?: (characterId: string, message: ChatMessage, speech?: SpokenLineContext) => void;
  /**
   * 260828 retry-loop guard: returns the error class of the character's last
   * summon pre-gate refusal while automatic re-attempts are blocked, else null.
   * When set, launch() refuses to summon and tells the model not to retry —
   * production caught an LLM re-calling launch() into the same deterministic
   * refusal every ~14s. Wired to summonGuard.blockedAutoSummon in ipc.ts;
   * absent → no blocking (tests, legacy callers).
   */
  blockedAutoLaunch?: (characterId: string) => string | null;
  /**
   * 261125 (O5 chat latency): the chat:send handler's fresh world-detection
   * pass (refreshLanState, ~60-100ms of lsof/netstat + loopback pings), started
   * by the handler and awaited here only right before getLanState() is read
   * for the prompt, so it runs alongside the turn's reads and provider build
   * instead of in front of them. Must never reject. Absent = the caller
   * already refreshed (or does not need to).
   */
  lanReady?: Promise<unknown>;
  /** 261125: reply_latency phase stamps for the typed-chat clock (replyLatency.ts). */
  markPhase?: (key: ChatPhaseKey, at?: number) => void;
}

/** What a turn's prompt says about open worlds (prepareChatTurn). */
export interface WorldTruth {
  openWorldDetected: boolean;
  /** Game adapters (M0): status lines for the other self-launchable games. */
  otherWorlds?: { game: string; name: string; open: boolean }[];
  /** 261130: this companion is waiting for the player's world to open. */
  waitingForWorld?: boolean;
}

// 260725: doubled 6000 -> 12000 alongside the bot-side compaction trigger
// (compaction_trigger_bytes 4096 -> 8192 in src/bot/config.js) so the chat
// window keeps seeing the whole pre-compaction file.
const MEMORY_BUDGET_BYTES = 12000;
// 260909: raised 3 -> 6 for search() / visit(). A lookup is one hop per call
// (search, then a visit, then the reply is already three), and the web
// session's own per-turn budget (maxCallsPerTurn) bounds the spin below
// this. Non-web turns still exit on the first hop with no tool_use.
const MAX_HOPS = 6;

/**
 * 261020: tools whose result the model does not need in order to answer the
 * player. A hop that already answered and called only these ends the turn;
 * see the "answered" guard in the hop loop. Web tools and launch() are absent
 * on purpose: their results change what the reply should say.
 */
export const NO_FOLLOW_UP_TOOLS: ReadonlySet<string> = new Set(['remember']);

/**
 * sei#62: what a web tool call looked up, for ChatMessage.lookup: the query of
 * a search(), or the page of a visit() (a result letter resolved to its URL
 * through the session, since "a" means nothing in a later turn).
 */
export function lookupLabel(
  name: string,
  input: Record<string, unknown>,
  ws: { refs?: Map<string, { url?: string }> },
): string {
  if (name === 'search') return String(input.query ?? '').trim().slice(0, 200);
  const ref = String(input.ref ?? '').trim();
  const label = ref.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  const resolved = ws.refs?.get(label)?.url;
  return (resolved ?? ref).slice(0, 200);
}

/**
 * 261130 (T595): did a launch() go ahead into exactly the world state the
 * turn's prompt already described? The prompt carries the world status line
 * ("no open world yet, walk them through opening it to LAN" or "a world is
 * open"), so a reply written beside that launch() already says what the
 * launch note would ask for. Another hop on it re-explained the open-to-LAN
 * steps in new words (beta.8 call: two spoken bursts ~2s apart). A refused
 * launch (Forge host, blocked, unknown game) or one whose world state changed
 * since the prompt was built returns false: that result is news to the model.
 */
export function launchMatchesPrompt(
  result: { summon: boolean; launch: { status: string }; game: string },
  world: WorldTruth,
): boolean {
  if (!result.summon) return false;
  const open =
    result.game === 'minecraft'
      ? world.openWorldDetected
      : (world.otherWorlds ?? []).some((w) => w.game === result.game && w.open);
  if (result.launch.status === 'summoning') return open;
  if (result.launch.status === 'waiting') return !open;
  return false;
}

/**
 * 260917: ONE tool list per surface shape, built here so the four voice turn
 * kinds (user, greeting, companion reaction, idle nudge) cannot drift apart.
 * Tools sit at the front of the prompt-cache prefix, so membership must be
 * byte-identical across them (see sendVoiceGreetingTurn). Anthropic sessions
 * (cloud proxy or Anthropic BYOK) get the native server-side web_search + our
 * visit; other providers get our search + visit (webToolsFor).
 */
function chatTools(llm: Pick<LlmProvider, 'kind'>, voice: boolean, room = false, decorate: LlmToolDef | null = null): LlmToolDef[] {
  const web = webToolsFor({ serverWebSearch: llm.kind === 'anthropic' }) as LlmToolDef[];
  // 261104 SeiLink: look() rides every turn kind while she has a room, so
  // the list stays identical across the voice turn kinds (prepareChatTurn
  // decides `room` once per turn, from the same source).
  // 261105 (T336): decorate() rides last, on every turn kind too, while the
  // player has her room editor open (editorTogether.ts decorateToolFor).
  const tools = chatSurfaceTools(voice, web, room) as LlmToolDef[];
  return decorate ? [...tools, decorate] : tools;
}

/**
 * 261105 (T336): a call turn while her room editor is open gets a fresh
 * picture of the room when it changed since the last one she saw (at most
 * one per PICTURE_GAP_MS; editorTogether.ts callPictureDecision). It rides
 * as a look() she made, after the turn's notes, so it reads as her own look
 * and never as something the player sent (the 261104 probe finding).
 */
/**
 * 261105 (T336): the reply cap. While her room editor is open (decorate is
 * offered) a turn can carry a lead line plus a five-change decorate call; at
 * 200 the probe's "make it cozier" turns ended exactly at the cap, one step
 * from a cut-off tool call. Only a cap: a turn pays for what it writes.
 */
function replyMaxTokens(tools: ReadonlyArray<{ name: string }> | undefined): number {
  return tools?.some((t) => t.name === DECORATE_TOOL_NAME) ? 400 : 200;
}

async function appendCallPicture(characterId: string, room: RoomContext | null, llm: LlmProvider, messages: LlmMessage[]): Promise<void> {
  if (!room) return;
  if (callPictureDecision(characterId, { now: Date.now(), vision: llm.vision }) !== 'send') return;
  const look = await runLook(characterId, room, llm);
  if (!look.image) return;
  const id = `toolu_room_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const r = lookToolResult(id, look, { nested: llm.kind === 'anthropic' });
  messages.push({ role: 'assistant', content: [{ type: 'tool_use', id, name: LOOK_TOOL_NAME, input: {} }] } as LlmMessage);
  messages.push({ role: 'user', content: lookResultContent([r.result], r.sibling ? [r.sibling] : []) } as LlmMessage);
  notePictureSent(characterId, room, Date.now());
}

/**
 * 261104 SeiLink: run one look() call. Returns the tool_result text and the
 * picture (null when the model cannot see or the render failed); the caller
 * places the picture with lookToolResult.
 */
async function runLook(characterId: string, room: RoomContext | null, llm: Pick<LlmProvider, 'vision'>): Promise<RoomLook> {
  if (!room) return { text: 'You have no room to look at right now.', image: null };
  const t0 = Date.now();
  const look = await lookAtRoom(room, { vision: llm.vision });
  console.log(`[sei/chat] look char=${characterId.slice(0, 8)} ${look.image ? `${look.image.width}x${look.image.height} ${look.image.data.length}B` : 'no image'} ${Date.now() - t0}ms`);
  return look;
}

/**
 * 260917: the single-shot voice turns (greeting, companion reaction, idle
 * nudge) offer search()/visit() for prompt-cache parity with the user turn
 * but have no hop loop, so a lookup the model announced ("one sec, let me
 * check") was never run and the promised answer never came. This runs the
 * web tool_uses of ONE response (or resumes a server-side pause_turn) and
 * makes exactly ONE follow-up call. Bounded on purpose: a follow-up that asks
 * for another lookup is not honored. The returned content keeps the first
 * response's text and its non-web tool_use blocks (callers honor
 * launch/remember/end_call off this array) ahead of the follow-up's content,
 * so the pre-search line is spoken before the answer.
 */
async function followUpWebTools(p: {
  characterId: string;
  llm: LlmProvider;
  system: LlmCallParams['system'];
  tools: LlmToolDef[];
  messages: LlmMessage[];
  res: LlmResult;
  ctrl: AbortController;
  config: Pick<UserConfig, 'web_search_provider' | 'web_search_api_key'>;
  /** 261104 SeiLink: her room, so a look() on these turns is answered too. */
  room?: RoomContext | null;
}): Promise<LlmResult> {
  const { res } = p;
  const isFollowUpTool = (name: string): boolean => isWebTool(name) || name === LOOK_TOOL_NAME || name === DECORATE_TOOL_NAME;
  const hasWebUse = res.content.some((b) => b.type === 'tool_use' && isFollowUpTool(b.name));
  const paused = res.stopReason === 'pause_turn';
  if (!hasWebUse && !paused) return res;
  const messages: LlmMessage[] = [...p.messages, { role: 'assistant', content: res.content }];
  if (hasWebUse) {
    let ws: ReturnType<typeof getChatWebSession> | null = null;
    const results: Anthropic.Messages.ToolResultBlockParam[] = [];
    const images: RoomImage[] = [];
    let lookImageSent = false;
    for (const b of res.content) {
      if (b.type !== 'tool_use') continue;
      if (b.name === LOOK_TOOL_NAME) {
        const look = await runLook(p.characterId, p.room ?? null, p.llm);
        // One picture per response: a second look() in it gets the list only.
        const r = lookToolResult(b.id, look, { nested: p.llm.kind === 'anthropic', withImage: !lookImageSent });
        if (look.image) lookImageSent = true;
        results.push(r.result);
        if (r.sibling) images.push(r.sibling);
      } else if (b.name === DECORATE_TOOL_NAME) {
        // 261105 (T336): her room edits on a call turn while the editor is open.
        results.push({ type: 'tool_result', tool_use_id: b.id, content: runDecorate(p.characterId, b.input, { now: Date.now(), surface: 'call' }).text });
      } else if (isWebTool(b.name)) {
        if (!ws) {
          ws = getChatWebSession(p.characterId, resolveWebSearchSettings(p.config));
          ws.beginTurn();
        }
        try {
          const r = await ws.runTool(b.name, (b.input ?? {}) as Record<string, unknown>, { signal: p.ctrl.signal });
          results.push({ type: 'tool_result', tool_use_id: b.id, content: r.content, ...(r.is_error ? { is_error: true } : {}) });
          console.log(`[sei/chat] ${b.name} (voice follow-up) char=${p.characterId.slice(0, 8)} ${r.is_error ? 'error' : `${r.content.length} chars`}`);
        } catch (err) {
          if (p.ctrl.signal.aborted) throw err;
          console.warn(`[sei/chat] ${b.name} (voice follow-up) failed: ${(err as Error).message}`);
          results.push({ type: 'tool_result', tool_use_id: b.id, content: `${b.name} failed. Tell the player you could not look it up right now.`, is_error: true });
        }
      } else {
        // launch / remember / end_call / quit are honored by the caller off the
        // first response; every tool_use still needs a tool_result.
        results.push({ type: 'tool_result', tool_use_id: b.id, content: 'ok' });
      }
    }
    messages.push({ role: 'user', content: lookResultContent(results, images) });
  }
  const next = await p.llm.call({
    maxTokens: 300,
    system: p.system,
    tools: p.tools,
    stopSequences: TRANSCRIPT_STOP_SEQUENCES,
    messages,
    timeoutMs: CHAT_TIMEOUT_MS,
    signal: p.ctrl.signal,
  });
  const lead = res.content.filter((b) => b.type === 'text' || (b.type === 'tool_use' && !isFollowUpTool(b.name)));
  const content = mergeFollowUpContent(lead, next.content) as typeof next.content;
  return { ...next, content, text: textOf(content) };
}
/**
 * Voice calls (260706): cap the transcript sent to the model to the recent rows.
 * Memory (MEMORY.md) + the rolling summary still carry older context, so the
 * companion keeps continuity, but a live call sends a tiny window instead of the
 * full 50-99 verbatim tail — the prompt (and the cache-write during dialing) is
 * much smaller, which is the dominant per-turn latency. Typed chat is unbounded
 * (its window is capped only by the fold watermark) since latency matters less
 * there and richer context reads better.
 */
const VOICE_RECENT_CAP = 10;
/**
 * 261024: the voice window's start moves in steps of this many conversation
 * rows (so a call turn sends 10 to 19 of them), instead of sliding by one every
 * turn. A sliding start changed the first transcript row on every turn, which
 * re-wrote the whole window to the prompt cache each time. The steps are
 * counted on absolute transcript positions, so neither a fold nor the
 * MAX_UNSUMMARIZED cap on the tail moves them. See voiceWindowStart.
 */
const VOICE_WINDOW_STEP = 10;

/**
 * In-flight chat turn per character (chat #9). A new send for the same character
 * aborts the previous one's LLM call and supersedes it, so the user can fire a
 * follow-up (or correction) without waiting — the stale turn never appends a
 * reply. Keyed by characterId; the entry is the current turn's controller.
 */
const inflight = new Map<string, AbortController>();

/** Sentinel thrown when a turn was interrupted/superseded (not a real failure). */
export const CHAT_ABORTED = 'CHAT_ABORTED';

/** True if the error is our deliberate abort (vs a real API/timeout error). */
function isAbortError(err: unknown): boolean {
  const e = err as { name?: string; message?: string };
  return e?.name === 'AbortError' || /abort/i.test(e?.message ?? '');
}

/**
 * 260705: external interrupt for a character's in-flight chat turn.
 * resetMemoryForCharacter calls this before wiping the memory dir — a reply
 * still in the LLM would otherwise append to chat.jsonl AFTER the wipe,
 * repopulating the "blank slate" with one orphan companion message. Rides the
 * existing supersede path: the aborted turn throws the CHAT_ABORTED sentinel
 * (renderer treats it as an interrupt, not a failure) and never persists.
 */
export function cancelInflightTurn(characterId: string): void {
  inflight.get(characterId)?.abort();
}

/**
 * Account switch (260926): abort every chat turn still waiting on the model.
 * Its reply would be billed to the incoming account (authState has already
 * applied the new session) and could land in the incoming account's
 * transcript. Same CHAT_ABORTED path as a supersede.
 */
export function cancelAllInflightTurns(): void {
  for (const ctrl of inflight.values()) ctrl.abort();
}

/**
 * The account-switch write gate (260926) for everything a turn persists: a
 * turn that began under one account, or is still running while the account
 * changes, writes nothing (rows or MEMORY.md). The bundled defaults share ids
 * across profiles, so a late write would otherwise land in the next account's
 * files. Turns are tagged by withScopedTurn (the exported wrappers below).
 */
function turnMayWrite(characterId: string, what: string): boolean {
  if (scopedTurnCurrent()) return true;
  console.warn(`[sei/chat] ${what} for ${characterId.slice(0, 8)} dropped: the account changed during the turn`);
  return false;
}

async function appendTurnRow(characterId: string, msg: ChatMessage): Promise<void> {
  if (!turnMayWrite(characterId, 'transcript row')) return;
  await chatStore.appendMessage(characterId, msg);
}

async function readMemoryTail(characterId: string): Promise<{ text: string; savedAt: Array<{ at: number; text: string }> }> {
  try {
    const raw = await readFile(path.join(paths.memoryDir(characterId), 'MEMORY.md'), 'utf8');
    const tail = raw.length <= MEMORY_BUDGET_BYTES ? raw : raw.slice(-MEMORY_BUDGET_BYTES);
    // Stamps render local-time for the model (the file stays UTC ISO on disk):
    // the prompt clock is local, and ISO-vs-local is how "two weeks ago" got
    // misread as "a few days ago". See humanizeMemoryStamps. `savedAt` (the raw
    // stamps and the entry text) marks the transcript where a note was saved,
    // quoting it (toMessages).
    // withoutForgetNote: chat offers no forget() (pass 72).
    return { text: withoutForgetNote(humanizeMemoryStamps(tail)), savedAt: memoryEntries(tail) };
  } catch {
    return { text: '', savedAt: [] };
  }
}

/**
 * Honor remember() calls in a SINGLE-SHOT voice turn (greeting, companion
 * reaction) — those turns offer the tool for the shared cache prefix but run no
 * tool loop, so without this the write would be silently dropped. Best-effort;
 * a failed append never breaks the spoken reply.
 */
async function honorRememberCalls(characterId: string, content: Anthropic.Messages.ContentBlock[]): Promise<void> {
  if (!content.some((b) => b.type === 'tool_use' && b.name === 'remember')) return;
  if (!turnMayWrite(characterId, 'remember()')) return;
  let appended = false;
  for (const b of content) {
    if (b.type !== 'tool_use' || b.name !== 'remember') continue;
    const text = String((b.input as { text?: string })?.text ?? '').trim();
    if (!text) continue;
    try {
      const written = await appendMemory(path.join(paths.memoryDir(characterId), 'MEMORY.md'), text, undefined, { section: 'app' });
      if (written > 0) appended = true;
    } catch (err) {
      console.warn(`[sei] voice remember() append failed: ${(err as Error).message}`);
    }
  }
  // 260810: single-shot voice turns (greetings, reactions) do not run the
  // fold, so without this hook their remember() writes would never trigger
  // the chat-side compaction check. Fire-and-forget, cheap under threshold.
  if (appended) void maybeCompactChatMemory(characterId).catch(() => {});
}

/**
 * 261008: a goodbye tool's optional `next_time` hook (quit_game / end_call,
 * retention fix 2(c)). The model works the next step into its own goodbye;
 * this only saves the FIELD to the shared MEMORY.md (the next greeting on any
 * surface reads it back) and reports whether one was given, for the
 * session's _ended event. Best-effort: a failed write never breaks the turn.
 * 261014: the result also carries `next_time_for_player`, the step written to
 * the player; it is not saved here but rides the goodbye note to the Home
 * card's tag (sessionGoodbye.ts).
 *
 * 261020 (review): + `next_time_game`, the game the step is for. A named game
 * labels the memory line ("Plan for next time in Minecraft: ...") and rides
 * the goodbye note to the tag, so a call's Minecraft plan offers Minecraft
 * and is not raised as a task in Stardew. Left out (or 'none'), the plan has
 * no game: a game greeting raises it as talk, not as a task there.
 * Delta review: a quit from a live game passes `liveGame`, the label for a
 * plan that leaves the field out, because main tags that plan with the
 * session's game (goodbyePlanPlace); the line and the tag must agree.
 */
async function honorNextStep(characterId: string, input: unknown, liveGame: GameId | null = null): Promise<NextStepHookResult> {
  const fields = input as { next_time?: unknown; next_time_for_player?: unknown; next_time_game?: unknown } | null;
  const step = normalizeNextStep(fields?.next_time);
  if (!step) return { hook: false, line: null, game: null };
  const game = parsePlanGameField(fields?.next_time_game);
  const result = { hook: true, line: normalizePlayerLine(fields?.next_time_for_player), game };
  if (!turnMayWrite(characterId, 'next_time')) return result;
  const label = game === 'none' ? undefined : game ? PLAN_GAMES[game] : liveGame ? PLAN_GAMES[liveGame] : undefined;
  try {
    const written = await appendMemory(path.join(paths.memoryDir(characterId), 'MEMORY.md'), nextStepMemoryLine(step, label), undefined, {
      section: 'app',
    });
    if (written > 0) void maybeCompactChatMemory(characterId).catch(() => {});
  } catch (err) {
    console.warn(`[sei] next_time append failed: ${(err as Error).message}`);
  }
  return result;
}

/**
 * Split a reply into the separate chat messages the UI should send. ANY newline
 * run is a split point (260722: was blank-lines-only, which rendered a reply
 * written one-thought-per-line as a single wall of text — a model prompted to
 * "keep lines short like texting" separates thoughts with single newlines, not
 * blank ones). One line → one bubble, matching the bot's in-game
 * splitChatMessages. Empty chunks are dropped; a reply with no content collapses
 * to a single "…" so the turn is never message-less.
 *
 * `spoken` is set on a VOICE CALL, and it turns the trailing-period strip off.
 * The bubbles this returns are ALSO the text handed to TTS on a call (both the
 * streamed emit and persistReplies), so the strip was deleting the one mark
 * ElevenLabs reads as "this thought ended" — 260729: a one-sentence spoken reply
 * came out with no terminal pitch fall, sounding cut off mid-sentence. On a call
 * the line is speech being transcribed, not a text message, so it keeps its
 * punctuation everywhere: in the clip, in the caption and in the transcript.
 * (The comment that used to sit here claimed this function was "purely visual"
 * because "voice TTS streams off the raw reply by sentence". It does not: the
 * streamed sentence is bubbled through here first.)
 */
export function splitReply(
  text: string,
  punctuation: 'casual' | 'deliberate' = 'casual',
  spoken = false,
): string[] {
  return splitReplyParts(text, punctuation, spoken).map((p) => p.text);
}

// splitReplyParts / ReplyPart live in ./replyParts (pure, so offline
// harnesses run the exact split); re-exported for existing importers.
export { splitReplyParts, type ReplyPart };

/**
 * Reply tidy (260915). A small local model (live capture: qwen3-vl:2b behind
 * Ollama, on a call) does not stop talking: it copies its own earlier lines out
 * of the transcript and cycles them ("i'm just here, for you. i'm not a perfect
 * person, but... i'm just a catgirl maid, but..." four times over) until
 * num_predict cuts it mid-word ("i'm just a"), and every one of those sentences
 * was persisted and SPOKEN. Sampling penalties (repeat_penalty 1.15-1.2,
 * presence_penalty) measured no better on the real transcript, so the guard is
 * deterministic, on the reply text, before it is bubbled or spoken:
 *   - a sentence that already appeared verbatim in this reply (case- and
 *     punctuation-insensitive) is dropped; interjections shorter than
 *     REPEAT_MIN_KEY_CHARS ("no. no.") are exempt because they repeat on purpose;
 *   - when the provider reports the reply was cut by the token cap
 *     (stopReason 'max_tokens'), an unterminated trailing fragment is dropped
 *     rather than spoken as a half sentence — unless it is all there is;
 *   - `maxSentences` caps how much is kept (LOCAL_VOICE_MAX_SENTENCES on a
 *     call with a local model, which is prompted for one short line and
 *     ignores it; cloud models comply and never hit it).
 * Nothing legitimate is removed from a well-behaved reply: no repeats, no
 * truncation, under the cap = the text comes back unchanged. Exported for
 * testing.
 */
export const LOCAL_VOICE_MAX_SENTENCES = 4;
const REPEAT_MIN_KEY_CHARS = 12;
const TERMINATED_RE = /[.!?。！？…]["'”’)\]]*$/;

export interface ReplyGate {
  /** true = keep this sentence; false = drop it (a verbatim repeat, or over the cap). */
  admit(unit: string): boolean;
  readonly stats: { kept: number; droppedRepeats: number; capped: boolean };
}

/**
 * One gate per reply: the repeat set and the sentence count live for exactly
 * one turn. The streamed voice turn feeds it sentence by sentence as they are
 * extracted (a spoken bubble cannot be taken back, so the decision has to be
 * made before the emit); tidyReply feeds it the whole text at once.
 */
export function createReplyGate(opts: { maxSentences?: number } = {}): ReplyGate {
  const seen = new Set<string>();
  const stats = { kept: 0, droppedRepeats: 0, capped: false };
  return {
    stats,
    admit(unit: string): boolean {
      if (opts.maxSentences !== undefined && stats.kept >= opts.maxSentences) {
        stats.capped = true;
        return false;
      }
      const key = unit.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
      // A Han character carries about a word, so it counts double toward the
      // interjection exemption: "你好呀，今天想干嘛？" is a full sentence.
      const weight = key.length + (key.match(/\p{Script=Han}/gu)?.length ?? 0);
      if (weight >= REPEAT_MIN_KEY_CHARS) {
        if (seen.has(key)) {
          stats.droppedRepeats++;
          return false;
        }
        seen.add(key);
      }
      stats.kept++;
      return true;
    },
  };
}

/** Re-join admitted sentences: a space after a Western terminator, none after a CJK one. */
function joinUnits(units: string[]): string {
  let out = '';
  for (const u of units) {
    if (out) out += /[。！？]["'”’)\]]*$/.test(out) ? '' : ' ';
    out += u;
  }
  return out;
}

export function tidyReply(
  text: string,
  opts: { truncated?: boolean; maxSentences?: number } = {},
): { text: string; droppedRepeats: number; droppedTail: boolean; capped: boolean } {
  const gate = createReplyGate({ maxSentences: opts.maxSentences });
  // Per line: the admitted units, plus the line verbatim when nothing in it
  // was dropped, so an untouched line is reproduced byte for byte instead of
  // being re-joined (CJK sentences carry no space after 。！？).
  const lines: Array<{ units: string[]; verbatim?: string }> = [];
  let lastWasFragment = false;
  for (const rawLine of text.split('\n')) {
    const { sentences, rest } = takeSentences(rawLine);
    const tail = rest.trim();
    const units = tail ? [...sentences, tail] : sentences;
    const out: string[] = [];
    let changed = false;
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (!gate.admit(u)) {
        changed = true;
        if (gate.stats.capped) break;
        continue;
      }
      out.push(u);
      lastWasFragment = i === units.length - 1 && Boolean(tail) && !TERMINATED_RE.test(u);
    }
    if (out.length) lines.push({ units: out, ...(changed ? {} : { verbatim: rawLine }) });
    if (gate.stats.capped) break;
  }
  let droppedTail = false;
  if (opts.truncated && lastWasFragment && gate.stats.kept > 1) {
    const last = lines[lines.length - 1];
    last.units.pop();
    delete last.verbatim;
    if (!last.units.length) lines.pop();
    droppedTail = true;
  }
  const tidied = lines.map((l) => l.verbatim ?? joinUnits(l.units)).join('\n').trim();
  return {
    text: tidied || text.trim(),
    droppedRepeats: gate.stats.droppedRepeats,
    droppedTail,
    capped: gate.stats.capped,
  };
}

/**
 * A sentence this short does not become its own spoken clip (260729). "oh.",
 * "um.", "wait." are lead-ins, not utterances: split off on their own they are
 * synthesized as a separate request, which lands as a complete little statement
 * with a full stop and no relation to the sentence it introduces, and (being
 * under TTS_CONTEXT_MIN_CHARS) carries no utterance conditioning either. Held
 * and prepended to the next sentence, ElevenLabs renders "Oh. So you're still
 * tweaking me." as ONE connected arc, which is what it is.
 *
 * The cost is latency, and it is why this is 10 and not 20: when a reply OPENS
 * with an interjection, first audio waits for the next sentence to finish
 * generating. Kept to interjections, that is a few hundred ms on a clip that
 * would itself have been a few hundred ms of audio. A short sentence with
 * nothing after it never waits — the trailing flush emits it as soon as the
 * stream ends.
 */
const MERGE_SHORT_SENTENCE_CHARS = 10;

/**
 * Voice streaming (260706): pull COMPLETE sentences off the front of a growing
 * buffer so each can be spoken the moment it finishes while the model is still
 * writing the rest. A boundary is sentence-ending punctuation (. ! ?) followed
 * by whitespace, with the preceding char NOT a digit so "1.618" / "3.5" never
 * split mid-number. The trailing partial stays buffered for the next delta.
 * Exported for testing.
 */
export function takeSentences(buf: string): { sentences: string[]; rest: string } {
  const sentences: string[] = [];
  // Western boundaries require trailing whitespace (and the digit guard keeps
  // "1.618" whole). CJK sentences end with 。！？ and NO space after — without
  // their own branch (260709) a Chinese reply never split, so the whole
  // generation had to finish before the first bubble/TTS clip.
  const re = /(?<!\d)[.!?]+\s+|[。！？]+\s*/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(buf)) !== null) {
    const trailingWs = /\s*$/.exec(m[0])![0].length; // keep the punctuation, drop any trailing space
    const end = m.index + m[0].length - trailingWs;
    const s = buf.slice(last, end).trim();
    if (s) sentences.push(s);
    last = re.lastIndex;
  }
  return { sentences, rest: buf.slice(last) };
}

/**
 * Transcript-continuation stop (260722). Live capture: during a voice-call
 * chess game, Lyra's chat-reply turn kept generating past her own lines — a
 * fabricated player turn ("Human: [22 Jul 11:32] *plays Nc6*") followed by an
 * invented game direction ("(Lyra, it is now your turn to move...)") — and the
 * whole continuation was persisted as voice rows and SPOKEN by TTS, because
 * every turn runner treats the model's text output as the companion's speech.
 * Each marker here is a line-start token only the OTHER side of the transcript
 * ever writes (the pretraining Human/Assistant convention, the summarizer's
 * Player label, our "(game)"/"(watch)" nudge prefixes), so generation ends the
 * instant the model starts writing somebody else's turn: the fabricated text
 * never exists to persist or speak. This is API-level plumbing
 * (stop_sequences), not an output scrub — nothing legitimate is removed, the
 * turn simply cannot cross its own boundary. Every main-process turn runner
 * that persists or speaks reply text must pass these (chat, voice greetings/
 * nudges/companion turns, chess, watch).
 */
export const TRANSCRIPT_STOP_SEQUENCES = [
  '\nHuman:',
  '\nAssistant:',
  '\nPlayer:',
  '\n(game)',
];

/**
 * The text of an Anthropic response content array. Adjacent text blocks are
 * one run (a cited answer after a web search is split into several blocks
 * mid-sentence); runs on either side of a non-text block join with a space.
 */
function textOf(content: Array<{ type: string }>): string {
  return replyTextOf(content, ' ');
}

// toMessages moved to ./transcript (261024) so offline harnesses can build the
// exact messages array without electron; re-exported for existing importers.
export { toMessages };

/**
 * Fold a bracketed model-facing note into the messages array without breaking
 * Anthropic's strict role alternation. If the transcript already ends on a user
 * turn (a play row, or the player typing while something ran), append the note to
 * that turn's string content; otherwise the last turn is assistant (or the array
 * is empty), so push the note as a fresh user message. Shared by the three note
 * sites: the launch-failed turn, the drained-thought fold in a normal turn, and
 * the first-meeting turn. A blank note is a no-op. Exported for testing.
 */
export function foldUserNote(
  messages: Array<{ role: 'user' | 'assistant'; content: unknown }>,
  note: string,
): void {
  if (!note) return;
  const last = messages[messages.length - 1];
  if (last && last.role === 'user' && typeof last.content === 'string') {
    last.content = `${last.content}\n${note}`;
  } else {
    messages.push({ role: 'user', content: note });
  }
}

/**
 * 260725: proactiveness is a runtime-only Minecraft mode now, never read from
 * character metadata. Chat/voice surfaces always run at the reactive tier —
 * the chat directive for level 1 is the one that matches "replies, sometimes
 * follows up, no agenda of its own".
 */
const CHAT_PROACTIVENESS = 1;

/**
 * Texting punctuation register off character.metadata.punctuation (260705).
 * Only the exact 'deliberate' value opts out of the casual trailing-period
 * strip; anything else (missing, junk) reads as 'casual'. MIRROR of the read
 * in src/bot/index.js (the bot cannot import from src/main) — keep in sync.
 */
function clampPunctuation(raw: unknown): 'casual' | 'deliberate' {
  return raw === 'deliberate' ? 'deliberate' : 'casual';
}

/**
 * Shared prompt assembly for a chat turn — getCharacter, loadConfig, the
 * summary+memory reads, the system blocks, and the
 * alternating messages array. Returns null when the character is missing.
 * Both sendChatMessage and sendLaunchFailedTurn build on this; the two callers
 * differ only in the per-turn openWorldDetected/inGame truth they pass in.
 *
 * NOTE: sendChatMessage appends the player's new message to the transcript
 * BEFORE calling this, so readChatContext here already includes it — do not
 * hoist this call above that append.
 */
async function prepareChatTurn(
  characterId: string,
  opts: (
    | WorldTruth
    // 261125: the world truth as a promise (typed chat: it waits on the fresh
    // LAN pass), resolved after the reads below and before the system blocks.
    | { world: Promise<WorldTruth> }
  ) & {
    inGame: boolean;
    voiceCall?: boolean;
    voicePeers?: string[];
    /** Cap the transcript to the last N rows (voice calls, see VOICE_RECENT_CAP). */
    recentCap?: number;
    /**
     * 261207 (T643a) persona moderation: which surface this turn is for, and
     * whether a refusal shows the popup (false for a turn the player did not
     * start). Default: 'call' on a call, else 'chat', with the popup.
     */
    persona?: { surface: PersonaSurface; notify: boolean };
  },
) {
  const character = await getCharacter(characterId);
  if (!character) return null;
  // 261207 (T643a): the backstop for every chat-family turn (text, call
  // lines, greetings, first meeting, WorldLink lines). A flagged persona on
  // Sei cloud never gets a turn; the IPC entry points refuse earlier.
  if (
    !(await personaCloudAllowed(character, opts.persona?.surface ?? (opts.voiceCall ? 'call' : 'chat'), {
      notify: opts.persona?.notify ?? true,
    }))
  ) {
    return null;
  }
  const config = await loadConfig();
  // Watermark-based context (260702): every not-yet-summarized message verbatim
  // (50-99 between folds) + the rolling summary. Pure read — the batch fold runs
  // in the background AFTER the reply (see foldIfDue).
  const [{ summary, history, base }, { text: memory, savedAt: memorySavedAt }, knowledge] = await Promise.all([
    readChatContext(characterId),
    readMemoryTail(characterId),
    readKnowledgeForPrompt(characterId).catch(() => ''),
  ]);
  // Same source the bot uses (character.metadata.punctuation), so the character
  // texts with the same register in-app as in-game.
  const punctuation = clampPunctuation(character.metadata?.punctuation);
  // 261028 facepack pilot: the character's pack palette (dev flag only; null
  // otherwise, and with no pack). The prompt offers every character the same
  // faces; the palette maps a face the pack lacks to its nearest when the
  // reply's tags are read.
  const facePalette = facesEnabled() ? await facePaletteForCharacterName(character.name).catch(() => null) : null;
  // 261104 SeiLink: where she is, only when she has a room and is not in a
  // game. On a call an auto time of day stays out of the cached status block
  // (the call clock stamp carries it; see roomPromptLine).
  const room = await roomForSurface(characterId, { inGame: opts.inGame });
  const roomLine = room ? roomPromptLine(room, { includeTime: opts.voiceCall !== true }) : undefined;
  const world: WorldTruth = 'world' in opts ? await opts.world : opts;
  const system = buildSystemBlocks({
    persona: character.persona,
    name: character.name,
    preferredName: config.preferred_name ?? '',
    proactiveness: CHAT_PROACTIVENESS,
    punctuation,
    memory,
    summary,
    knowledge,
    openWorldDetected: world.openWorldDetected,
    otherWorlds: world.otherWorlds,
    waitingForWorld: world.waitingForWorld === true,
    inGame: opts.inGame,
    voiceCall: opts.voiceCall === true,
    voicePeers: opts.voicePeers,
    // 260709: conversation language — read per turn (loadConfig above), so a
    // Settings change applies from the very next message with no restart.
    // 260730: a character created under the Chinese UI carries
    // metadata.language, which pins its surfaces regardless of auto-detect.
    // 261116: the default is the player's UI language, a pin only counts on
    // her own companions, and a World companion's description cannot pick
    // the language (companionLanguage in shared/chatLanguage.ts).
    ...(() => {
      const lang = companionLanguageFor(character, config);
      return { language: lang.language, adoptedLanguage: lang.adopted };
    })(),
    // 261008: every chat and voice turn offers remember() (chatSurfaceTools),
    // so the status block carries the per-turn memory check.
    memoryGuide: true,
    // 261020: every chat and voice turn offers web search (chatTools), so the
    // status block carries the search check too.
    searchGuide: true,
    // 261024: on a call the clock rides after the last cache breakpoint (see
    // clockNote below), so a minute rollover no longer re-writes the cached
    // transcript.
    clockInTail: opts.voiceCall === true,
    // 261028 facepack pilot: dev flag only (unpackaged + SEI_FACEPACK_DIR).
    faceGuide: facesEnabled(),
    roomLine,
  });
  // Voice: only the recent rows go to the model (VOICE_RECENT_CAP, stepped by
  // VOICE_WINDOW_STEP so the cached transcript prefix holds across turns; see
  // voiceWindowStart). Slice the raw transcript BEFORE toMessages so role-merge
  // + first-must-be-user still hold.
  const windowed = opts.recentCap
    ? history.slice(voiceWindowStart(history, base ?? 0, opts.recentCap, VOICE_WINDOW_STEP))
    : history;
  const messages = toMessages(windowed, { memorySavedAt });
  // Voice calls append this after markLastMessageCached (appendUncachedTail).
  const clockNote = opts.voiceCall === true ? clockTailNote() : '';
  return { character, config, system, messages, punctuation, clockNote, facePalette, room };
}

/**
 * Split a reply on blank lines (task 8) into separate persisted companion
 * messages — each its own bubble in the UI, revealed one at a time — and append
 * them in order (ascending ts so ordering is stable). Shared by the normal turn
 * and the launch-failed turn.
 */
/**
 * Silence-by-convention (260707): models cannot produce an empty reply, but
 * they reliably WRITE a placeholder — "(silence)", "(staying silent)",
 * "[says nothing]" — when told quiet is fine. That is the official silence
 * mechanism on the chat surface for VOICE CALLS only: the call prompts
 * instruct "reply with exactly (silence)", and every voice reply path parses
 * it out, so
 * the line is never persisted or spoken and the turn simply ends with no reply
 * (which also lets a group banter chain rest). Typed text chat never prompts
 * the convention, so there a "*stays silent*" is a real in-character beat and
 * must pass through untouched (the game services apply the drop on ALL their
 * turns instead, because their prompts sanction silence throughout).
 * The detector itself — variants, embellished/localized forms, shape rules —
 * is the shared src/bot/brain/silenceFiller.js, also used by the bot's
 * postProcessSay and the chess/watch turn runners; re-exported here for
 * main-process consumers.
 */
export { isSilenceFiller };

/**
 * Peer-impersonation drop (260708). On a group call the transcript attributes
 * other companions' lines as "(Name, on the call): ...", and a model
 * occasionally ECHOES the convention — writing a fabricated line for the OTHER
 * companion inside its own reply (live capture: Marv's streamed reply opened
 * with "(Sui, on the call): oh let's go..." spoken in Marv's TTS voice, and a
 * ghost Sui line landed in the transcript she never said). The prefix is ours,
 * injected only on heard lines — a companion's own reply never legitimately
 * starts with it — so any reply part carrying it is fabricated dialogue and is
 * dropped before it is persisted or spoken. Voice paths only, next to the
 * silence-filler drop. Line-level, operating on the raw reply (it splits on
 * every newline itself), so only the impersonated lines are removed and the
 * rest is rejoined — independent of how splitReply later bubbles the text.
 */
const PEER_IMPERSONATION_RE = /^\s*\(\s*[^()\n]{1,60},\s*on the call\s*\)\s*:/i;
export function stripPeerImpersonation(text: string): string {
  return text
    .split('\n')
    .filter((l) => !PEER_IMPERSONATION_RE.test(l))
    .join('\n')
    .trim();
}

/** The character's face palette for the tag reader; null unless the facepack dev flag is on. */
async function facePaletteFor(characterId: string): Promise<FacePalette | null> {
  if (!facesEnabled()) return null;
  const c = await getCharacter(characterId).catch(() => null);
  return c ? facePaletteForCharacterName(c.name).catch(() => null) : null;
}

async function persistReplies(
  characterId: string,
  replyText: string,
  punctuation: 'casual' | 'deliberate' = 'casual',
  opts?: {
    voice?: boolean;
    rememberCalled?: boolean;
    truncated?: boolean;
    local?: boolean;
    desktop?: boolean;
    /** sei#62: the web lookup whose results this reply was written from (first row only). */
    lookup?: ChatMessage['lookup'];
  },
): Promise<ChatMessage[]> {
  const now = Date.now();
  // Loop/cut-off guard first (tidyReply): repeated sentences and a max_tokens
  // half-sentence never reach a bubble or TTS. The spoken-line cap applies
  // only to a LOCAL model on a call; typed chat and cloud voice are untouched.
  const tidy = tidyReply(replyText, {
    truncated: opts?.truncated === true,
    ...(opts?.voice && opts?.local ? { maxSentences: LOCAL_VOICE_MAX_SENTENCES } : {}),
  });
  if (tidy.droppedRepeats || tidy.droppedTail || tidy.capped) {
    console.log(
      `[sei/chat] reply tidied char=${characterId.slice(0, 8)} repeats=${tidy.droppedRepeats} ` +
        `tail=${tidy.droppedTail} capped=${tidy.capped}`,
    );
  }
  replyText = tidy.text;
  // Silence-filler drop is voice-only (see SILENCE_FILLER_RE): typed chat never
  // prompts the "(silence)" convention, so a filler-shaped line there is a real
  // reply and persisting it beats silently losing the turn.
  // A voice reply keeps its terminal punctuation (see splitReply `spoken`).
  // The note-leak gate (260807, noteLeak.ts) is voice-scoped the same way:
  // spoken lines are the ones a leaked scratchpad note ruins, and
  // `rememberCalled` (a remember tool_use rode this turn) arms its second tier.
  // 261028: parts carry the face cues read off each bubble (facepack pilot);
  // the text pipeline below is unchanged.
  const parts = splitReplyParts(replyText, punctuation, opts?.voice === true, await facePaletteFor(characterId));
  const kept = opts?.voice
    ? parts
        .map((p) => ({ ...p, text: stripThoughtTags(stripPeerImpersonation(p.text)) }))
        .filter((p) => p.text && !isSilenceFiller(p.text))
        .filter((p) => {
          if (!isNoteLeak(p.text, opts?.rememberCalled === true)) return true;
          console.warn(`[sei] voice note leak dropped ("${p.text.slice(0, 60)}")`);
          return false;
        })
    : parts;
  const replies: ChatMessage[] = kept.map((p, i) => ({
    id: randomUUID(),
    role: 'companion',
    text: p.text,
    ts: now + i,
    // Spoken on a live call → hidden in the chat UI (see ChatMessage.voice),
    // even when it answers a line the player typed (ChatMessage.typed).
    ...(opts?.voice ? { voice: true } : {}),
    // A WorldLink desktop bubble → hidden in the chat UI too (see ChatMessage.desktop).
    ...(opts?.desktop ? { desktop: true } : {}),
    ...(opts?.lookup && i === 0 ? { lookup: opts.lookup } : {}),
  }));
  // Face cues go out BEFORE the replies return, so the renderer holds them
  // when the bubble is shown or its clip starts. No-op with the flag off.
  if (facesEnabled()) replies.forEach((r, i) => emitReplyFaces(characterId, r, kept[i].face));
  for (const reply of replies) await appendTurnRow(characterId, reply);
  return replies;
}

async function sendChatMessageImpl(
  args: {
    characterId: string;
    text: string;
    replyTo?: ChatMessage['replyTo'];
    voiceCall?: boolean;
    /** Multi-companion voice (260706): names of the OTHER companions on the same
     * call, so the prompt frames the group. Absent/empty = a solo call. */
    voicePeers?: string[];
    /** 261112: a voice line that cut the companion off mid-line. Only the
     * in-game route carries it (the bot frames the turn as a cut-in). */
    interrupted?: { line: string };
    /** 261124: typed in the composer. On a call the player's row keeps `voice`
     * (the call's) but gains `typed`, so the chat still shows it. The reply is
     * spoken and stays hidden. */
    typed?: boolean;
    /** T630: composer attachments. Typed chat only: dropped on a call. */
    attachments?: ChatAttachmentUpload[];
  },
  deps: ChatDeps,
): Promise<ChatSendResult> {
  // #9 — supersede any in-flight turn for this character: abort its LLM call so
  // this new message interrupts + replaces it. `superseded()` catches the race
  // where the old call resolved between abort() and the abort taking effect.
  inflight.get(args.characterId)?.abort();
  const ctrl = new AbortController();
  inflight.set(args.characterId, ctrl);
  const superseded = (): boolean => inflight.get(args.characterId) !== ctrl;

  try {
    const character = await getCharacter(args.characterId);
    if (!character) throw new Error('Character not found');
    const config = await loadConfig();

    // T630: attachments ride typed chat only (a call turn is spoken and has
    // no composer tray). Re-validated here; only the reference is persisted.
    const uploads = args.voiceCall === true ? [] : normalizeUploads(args.attachments);
    const attachmentRefs = uploads.map(refOf);
    // An attachments-only message whose files all failed main's checks has
    // nothing left to say; never persist an empty row.
    if (!args.text && uploads.length === 0) throw new Error('Nothing to send');

    const userMsg: ChatMessage = {
      id: randomUUID(),
      role: 'user',
      text: args.text,
      ts: Date.now(),
      ...(args.replyTo ? { replyTo: args.replyTo } : {}),
      ...(attachmentRefs.length ? { attachments: attachmentRefs } : {}),
      // Sent during a live call → a call row (the reply is spoken). Hidden in
      // the chat UI when it was a transcribed utterance; a TYPED line stays
      // visible (261124: it is not a caption, and hiding it made the
      // player's own messages vanish on send). Her reply stays hidden.
      ...(args.voiceCall === true ? { voice: true } : {}),
      ...(args.voiceCall === true && args.typed === true ? { typed: true } : {}),
    };
    await appendTurnRow(args.characterId, userMsg);

    // Task 4 — if the companion is live in-game, route this message INTO that
    // session (same brain + prompt cache) instead of the standalone chat brain,
    // so the two surfaces are one conversation. The bot receives it as an
    // out-of-band "message via Sei chat" and replies asynchronously over the
    // chat:message push; we return `routed` so the renderer keeps the typing
    // indicator up until that reply lands. Falls through to the chat brain if
    // the session vanished between the check and the post.
    if (deps.isInGame?.(args.characterId) && deps.routeToBot) {
      const from = (config.preferred_name ?? '').trim() || 'The player';
      // 260708: a mid-call utterance reaching an in-game bot is live speech,
      // not an out-of-band app text. The voice flag switches the bot-side
      // framing (deliverSeiChat) from the "Sei chat / NOT in the game" wrapper
      // to in-game voice delivery.
      const voice = args.voiceCall === true;
      // T630: the live game takes text only; attachments become their note.
      const routedText = [args.text.trim(), attachmentNote(attachmentRefs)].filter(Boolean).join(' ');
      if (
        deps.routeToBot(args.characterId, {
          from,
          text: routedText,
          voice,
          ...(voice && args.interrupted ? { interrupted: args.interrupted } : {}),
        })
      ) {
        // In-game chatter appends to the transcript without ever running a
        // standalone chat turn, so drain any fold backlog from here too —
        // otherwise a long play session could grow the window unbounded.
        if (scopedTurnCurrent()) void foldIfDue(args.characterId, character.persona.expanded).catch(() => {});
        // A routed exchange is still a chat — stamp last_chatted here too, or
        // the Home card keeps calling a companion the player talks to in-game
        // "New". Best-effort, same as the standalone-turn stamp below.
        try {
          await patchCharacter(args.characterId, (c) => ({ ...c, last_chatted: new Date().toISOString() }));
        } catch (err) {
          console.warn(`[sei] failed to stamp last_chatted for ${args.characterId}: ${(err as Error).message}`);
        }
        return { replies: [], routed: true };
      }
    }

    // 261123 (O5 voice latency): the provider is built WHILE the prompt is.
    // Neither reads what the other produces (the provider is config + the
    // credential: the session read, an SDK client, on the ChatGPT plan the
    // model catalog), and both used to run back to back before every LLM
    // request. It is still awaited at the same point below, so its errors
    // (LOCAL_NO_API_KEY, ...) surface exactly where they did; the guard only
    // keeps it from being an unhandled rejection when the prompt build throws
    // first. Measured with src/main/chat/voiceLatency.harness.test.ts.
    const mark = deps.markPhase;
    mark?.('prompt_start_ms');
    const llmReady = buildLlmProvider();
    llmReady.then(() => mark?.('provider_ready_ms'), () => {});
    // 261125 (O5 chat latency): the world truth waits on chat:send's fresh
    // LAN pass (deps.lanReady), which now runs alongside everything above and
    // the prompt build's reads; the prompt still reads getLanState() only
    // after that pass, exactly as when the handler awaited it up front.
    const world = (async (): Promise<WorldTruth> => {
      if (deps.lanReady) {
        await deps.lanReady;
        mark?.('lan_check_ms');
      }
      return {
        openWorldDetected: deps.getLanState().kind === 'open',
        otherWorlds: otherWorldStatus(deps),
        waitingForWorld: deps.waitingForWorld?.(args.characterId) === true,
      };
    })();
    world.catch(() => {});
    // Build the prompt AFTER the user message is appended above, so the turn's
    // context includes it. Per-turn truth passed in:
    //   openWorldDetected — is an open-to-LAN world detected right now? Lets the
    //     model decide launch() vs. open-to-LAN instructions.
    //   inGame — usually false here (a live session routes messages in-game), but
    //     re-read so the routed-then-vanished fallback and any races tell the truth.
    const prep = await prepareChatTurn(args.characterId, {
      world,
      inGame: deps.isInGame?.(args.characterId) ?? false,
      // 260705: while a voice call is open the reply is read aloud by TTS, so
      // the system prompt leads with the voice-call primer (spoken register).
      voiceCall: args.voiceCall === true,
      // 260706: on a multi-companion call, name the other companions on the line.
      voicePeers: args.voicePeers,
      // 260706: a live call sends only the last few rows (memory + summary carry
      // the rest), so the prompt stays small and the reply comes back fast.
      recentCap: args.voiceCall === true ? VOICE_RECENT_CAP : undefined,
    });
    if (!prep) throw new Error('Character not found');
    const { system, messages } = prep;
    // Fold any pending steering thoughts into this turn (ephemeral; drained here
    // so they ride this prompt once and never persist). Not drained on the
    // routed-to-bot path above: in-game routing is out of scope for thoughts.
    foldUserNote(messages, renderThoughtNote(drainThoughts(args.characterId)));
    // Prompt caching (260706): mark the last message AFTER every foldUserNote —
    // the transcript is then cached prefix-incrementally across the call's turns.
    markLastMessageCached(messages);
    // 261024: the call clock goes after the breakpoint (no-op in typed chat).
    // 261105 SeiLink: room edits she did not react to ride once, here too (roomChangeNote.ts).
    // 261105 (T336): with her room editor open, the decorating-together note (what changed since her last turn).
    const editorNote = prep.room ? editorTurnNote(args.characterId, { now: Date.now(), onCall: args.voiceCall === true }) : '';
    appendUncachedTail(messages, roomChangeTurnNote(args.characterId, prep.room), editorNote, prep.clockNote);
    mark?.('prompt_built_ms');
    const llm = await llmReady;
    // T630: this turn's attachments, after the cache breakpoint. Capability is
    // main's own reading, from the same source Backseat and Draw! gate on
    // (activeLlmVision); a kind the model cannot take is named instead.
    if (uploads.length) {
      const vision = await activeLlmVision();
      const cap = attachCapability({ vision, provider: llm.backend === 'cloud-proxy' ? null : llm.kind });
      appendUncachedBlocks(messages, attachmentBlocks(uploads, cap));
      // Shape only: how many, which kinds, which model family; never names or contents.
      const kinds = [...new Set(uploads.map((u) => u.kind))].sort().join(',');
      const unread = uploads.filter((u) => (u.kind === 'image' && !cap.images) || (u.kind === 'pdf' && !cap.pdf)).length;
      void loadAnalytics()
        .then(({ capture }) =>
          capture('chat_attachment_sent', {
            character_id: args.characterId,
            count: uploads.length,
            kinds,
            model_family: llm.backend === 'cloud-proxy' ? 'cloud' : llm.kind,
            unread,
            dropped: (args.attachments?.length ?? 0) - uploads.length,
          }),
        )
        .catch(() => {});
    }
    if (editorNote && args.voiceCall === true) await appendCallPicture(args.characterId, prep.room, llm, messages);

    // Voice calls (260706): STREAM the reply so TTS can start on sentence 1 while
    // the model is still writing the rest, instead of waiting for the whole reply
    // (the "8s before the companion speaks" latency). Each completed sentence is
    // persisted (voice-flagged) and pushed to the renderer immediately via
    // deps.emitReply; the renderer speaks it and, because we return streamed:true,
    // does NOT re-speak the returned replies.
    // Typed chat NEVER streams (settled 260709 after two live trials): the
    // casual texting register writes punctuation-less lines separated by blank
    // lines, so sentence streaming finds no boundaries — the reply still
    // arrived all at once, then splitReply dumped it as an unpaced wall of
    // bubbles. Typed chat keeps the blocking path in BOTH realistic-typing
    // modes; its latency floor is the model round trip.
    const isVoice = args.voiceCall === true && typeof deps.emitReply === 'function';
    const isStreaming = isVoice;
    const streamedReplies: ChatMessage[] = [];
    // Loop guard on the streamed path (260915, see tidyReply): the verbatim-
    // repeat drop and the local-model spoken-line cap, decided per sentence as
    // it is extracted, because on a call the bubble is spoken the instant it
    // exists. The blocking path gets the same via tidyReply in persistReplies.
    const gate = createReplyGate(
      isVoice && llm.backend === 'local' ? { maxSentences: LOCAL_VOICE_MAX_SENTENCES } : {},
    );
    let streamBuf = '';
    /** A sub-threshold sentence waiting to ride out with the next one. */
    let shortLeadIn = '';
    /**
     * The line emitted just before this one, WITHIN this reply (260729). It
     * rides out with each push as `speech.prev` so TTS can condition the clip's
     * opening on it (previous_text — see voice/tts.ts ttsContextFor). The
     * renderer cannot supply it on this path: its own prev/more bookkeeping
     * lives in the blocking reveal loop, which a streamed reply skips
     * entirely, so every clip on a live call was reaching ElevenLabs with no
     * context at all and each sentence opened as a fresh utterance.
     */
    let prevSpoken: string | undefined;
    /**
     * 261123 (O5): wall-clock stamps for reply_latency's voice phases, sent
     * once on the first streamed line (SpokenLineContext.replyTiming): the
     * first LLM request, and the first reply text token of the turn (any hop).
     */
    let llmStartAt: number | undefined;
    let firstTokenAt: number | undefined;
    let replyTimingSent = false;
    /** 261125: the turn's first streamed reply token was stamped (reply_latency chat phase). */
    let sawFirstToken = false;
    /**
     * sei#62: web lookups whose results came back since the last line went
     * out. The next companion line carries them (ChatMessage.lookup), so in
     * later turns toMessages shows the results arriving before it, and a
     * "let me check" with no lookup behind it reads differently in history.
     */
    const pendingLookup = { queries: [] as string[], pages: [] as string[] };
    const takeLookup = (): ChatMessage['lookup'] | undefined => {
      if (!pendingLookup.queries.length && !pendingLookup.pages.length) return undefined;
      const l = {
        queries: [...pendingLookup.queries],
        ...(pendingLookup.pages.length ? { pages: [...pendingLookup.pages] } : {}),
      };
      pendingLookup.queries.length = 0;
      pendingLookup.pages.length = 0;
      return l;
    };
    /** `moreAfter`: text of this same reply is ALREADY known to follow. */
    const emitStreamedBubble = async (raw: string, moreAfter: boolean): Promise<void> => {
      // The silence-filler and peer-impersonation drops stay VOICE-scoped
      // (matching persistReplies): typed chat never prompts the "(silence)"
      // convention, so a filler-shaped line there is a real reply. Resolved up
      // front, not inside the loop, because `more` needs to know which of these
      // is genuinely the last one going out.
      const parts = splitReplyParts(raw, prep.punctuation, isVoice, prep.facePalette)
        .map((p) => (isVoice ? { ...p, text: stripThoughtTags(stripPeerImpersonation(p.text)) } : p))
        // Note-leak first tier only ("character note:" / "note to self"): a
        // streamed sentence can go out before the turn's tool_use blocks have
        // arrived, so the remember-aware second tier cannot apply here.
        .filter((p) => p.text && !(isVoice && (isSilenceFiller(p.text) || isNoteLeak(p.text, false))));
      for (let i = 0; i < parts.length; i++) {
        const b = parts[i].text;
        const lookup = takeLookup();
        const msg: ChatMessage = {
          id: randomUUID(),
          role: 'companion',
          text: b,
          ts: Date.now() + streamedReplies.length, // monotonic within the turn
          // Spoken on a live call → hidden in the chat UI, even when it
          // answers a line the player typed on the call.
          ...(args.voiceCall === true ? { voice: true } : {}),
          ...(lookup ? { lookup } : {}),
        };
        streamedReplies.push(msg);
        await appendTurnRow(args.characterId, msg);
        // Facepack pilot: the cue lands before the bubble it belongs to.
        if (facesEnabled()) emitReplyFaces(args.characterId, msg, parts[i].face);
        const speech: SpokenLineContext = { prev: prevSpoken, more: i < parts.length - 1 || moreAfter };
        if (!replyTimingSent) {
          replyTimingSent = true;
          speech.replyTiming = { llmStartAt, firstTokenAt };
        }
        deps.emitReply?.(args.characterId, msg, speech);
        prevSpoken = b;
      }
    };

    let launch: ChatSendResult['launch'];
    let replyText = '';
    /** The hop that produced `replyText` was cut by the token cap (tidyReply). */
    let truncated = false;
    /** The hop that produced `replyText` also called remember() (noteLeak's
     * second tier, same as the single-shot voice turns). */
    let replyRememberCalled = false;
    // Task 2 — the actual summon is deferred until AFTER the reply is persisted,
    // so the companion's "hopping in" acknowledgement lands in chat before the
    // live-session popup (SummonedWidget) appears. Set when launch() resolves to
    // an open world; fired at the end of the turn.
    let startSummon = false;
    // Voice calls (260705) — the model called end_call(): returned to the
    // renderer, which speaks the goodbye replies first, then hangs up.
    let endCallRequested = false;
    // Set when the model logged off (quit) this turn — pairs with endCallRequested
    // for the double-goodbye guard below.
    let quitCalled = false;
    // Set when the model called launch this turn. A quit+launch ("log off and hop
    // back in") must keep looping for its "hopping back in" line, so the
    // double-goodbye break must NOT fire when a launch rode along.
    let launchCalled = false;
    // 261130 (T595): the world status the prompt was built with, for the
    // "answered" guard's launch() case (launchMatchesPrompt).
    const promptWorld = await world.catch((): WorldTruth => ({ openWorldDetected: false }));
    // 260929: summon_blocked fires once per turn even if the model calls
    // launch() again after the Forge refusal in the same tool loop.
    let blockedReported = false;
    // Game adapters (M0): which game the deferred summon joins ('minecraft'
    // unless the model named another self-launchable game).
    let launchGame: GameId = 'minecraft';
    // end_call + remember are offered only while a call is open (block 0
    // already flips for the primer, so this adds no extra cache churn).
    // Same list on every voice turn kind for the cache prefix (chatTools).
    const tools = chatTools(llm, args.voiceCall === true, Boolean(prep.room), decorateToolFor(args.characterId, prep.room));
    /** 261105 (T336): decorate() changes left this turn (DECORATE_MAX_CHANGES per request). */
    let decorateLeft = DECORATE_MAX_CHANGES;
    // 260909: per-character web session (lettered results survive across
    // turns). Resolved lazily so a turn that never searches pays nothing.
    let webSession: ReturnType<typeof getChatWebSession> | null = null;
    const webSessionFor = async () => {
      if (!webSession) {
        webSession = getChatWebSession(args.characterId, resolveWebSearchSettings(config));
        webSession.beginTurn();
      }
      return webSession;
    };

    for (let hop = 0; hop < MAX_HOPS; hop++) {
      /** Streamed lines emitted before this hop (the "answered" guard below). */
      const streamedBeforeHop = streamedReplies.length;
      // Hard cap kept low so a reply can't ratchet into paragraphs. Each turn
      // feeds the model its own prior replies (toMessages), and with a generous
      // ceiling it self-conditions on the last (longest) turn and creeps up a
      // sentence each time. 200 tokens comfortably fits the 1–2 sentence target
      // from the system prompt without truncating mid-sentence.
      const t0 = Date.now();
      llmStartAt ??= t0;
      if (hop === 0) mark?.('llm_request_ms', t0);
      mark?.('llm_calls', hop + 1);
      // Streaming rides the layer's onTextDelta sink (Anthropic: the SDK
      // stream, byte-identical to the old messages.stream path; non-Anthropic:
      // SSE deltas, or one whole-text call for non-streaming providers).
      //
      // `more` is only ever asserted from text we ALREADY hold: another
      // extracted sentence, or a partial left in the buffer. Mid-stream we
      // cannot know whether the model is about to write a further
      // sentence, and guessing the wrong way is the expensive direction —
      // a false `more` sends next_text on what turns out to be the last
      // line and takes its terminal fall away, which is the very bug this
      // change exists to fix. Unknown therefore means false: the clip
      // lands as a complete sentence, and if another does follow, IT gets
      // `prev` so its own opening still continues cleanly.
      const onTextDelta = isStreaming
        ? async (delta: string): Promise<void> => {
            if (firstTokenAt === undefined && delta) firstTokenAt = Date.now();
            streamBuf += delta;
            const { sentences, rest } = takeSentences(streamBuf);
            streamBuf = rest;
            for (let i = 0; i < sentences.length; i++) {
              // A lead-in too short to stand alone rides with the next sentence
              // (see MERGE_SHORT_SENTENCE_CHARS). Held unconditionally, not just
              // when more text is already buffered: at the instant "oh." is
              // extracted the buffer is usually empty, and the sentence it
              // introduces arrives a delta later.
              const s = shortLeadIn ? `${shortLeadIn} ${sentences[i]}` : sentences[i];
              shortLeadIn = '';
              if (s.length <= MERGE_SHORT_SENTENCE_CHARS) {
                shortLeadIn = s;
                continue;
              }
              if (!gate.admit(s)) continue;
              await emitStreamedBubble(s, i < sentences.length - 1 || streamBuf.trim().length > 0);
            }
          }
        : undefined;
      // sei#62: the follow-up request that carries the tool results.
      if (hop > 0) console.log(`[sei/chat] continuation char=${args.characterId.slice(0, 8)} hop=${hop} sending tool results`);
      // #9 — abortable: a follow-up send aborts this signal.
      const res = await llm.call({
        maxTokens: replyMaxTokens(tools),
        system,
        tools,
        stopSequences: TRANSCRIPT_STOP_SEQUENCES,
        messages,
        timeoutMs: CHAT_TIMEOUT_MS,
        signal: ctrl.signal,
        ...(onTextDelta ? { onTextDelta } : {}),
        // 261125: observation only; fires on transports that already stream.
        ...(mark ? { onFirstToken: () => { if (!sawFirstToken) { sawFirstToken = true; mark('llm_first_token_ms'); } } } : {}),
      });
      mark?.('llm_response_ms');
      if (isStreaming) {
        // This hop's trailing partial (a final sentence with no boundary punct,
        // or the whole reply when the model ends without terminal punctuation),
        // carrying any held lead-in — which is also how a reply that is NOTHING
        // but a short line ("ok.") gets spoken: the hold ends with the stream.
        // Nothing more is known to follow: a further hop may still speak, but
        // only after a tool round trip, which is a new utterance by then.
        const tail = [shortLeadIn, streamBuf.trim()].filter(Boolean).join(' ');
        // 260915: a tail the token cap cut mid-sentence is not spoken as a
        // half sentence when something already was this hop; and the tail
        // passes the same repeat/cap gate as every other sentence.
        const cutOff =
          res.stopReason === 'max_tokens' && !TERMINATED_RE.test(tail) && streamedReplies.length > 0;
        if (tail && !cutOff && gate.admit(tail)) await emitStreamedBubble(tail, false);
        if (gate.stats.droppedRepeats || gate.stats.capped || cutOff) {
          console.log(
            `[sei/chat] reply tidied char=${args.characterId.slice(0, 8)} hop=${hop} ` +
              `repeats=${gate.stats.droppedRepeats} tail=${cutOff} capped=${gate.stats.capped}`,
          );
        }
        shortLeadIn = '';
        streamBuf = '';
      }
      // Instrumentation (260706): per-hop timing + token usage, so cache hits
      // (cacheRead > 0) and overload retries (a slow hop) are visible in the dev
      // log the way a gameplay turn is. One compact line per LLM round-trip.
      const u = res.usage;
      console.log(
        `[sei/chat] turn char=${args.characterId.slice(0, 8)} hop=${hop} voice=${isVoice} ` +
          `${Date.now() - t0}ms in=${u?.input_tokens ?? '?'} out=${u?.output_tokens ?? '?'} ` +
          `cacheRead=${u?.cache_read_input_tokens ?? 0} cacheWrite=${u?.cache_creation_input_tokens ?? 0} ` +
          // sei#62: stage and outcome of the tool round trip, never content.
          `tools=${tools.length} tool_uses=${res.content.filter((b) => b.type === 'tool_use').length} stop=${res.stopReason ?? '?'}`,
      );
      // 260909: a server-side web search that ran long stops with pause_turn.
      // Push the assistant content back verbatim and call again to finish.
      if (res.stopReason === 'pause_turn') {
        messages.push({ role: 'assistant', content: res.content });
        continue;
      }
      const text = textOf(res.content);
      if (text) {
        replyText = text;
        truncated = res.stopReason === 'max_tokens';
        replyRememberCalled = res.content.some((b) => b.type === 'tool_use' && b.name === 'remember');
        // 260909: with the server-side search the "lemme check" line and the
        // answer arrive in ONE response as text blocks on either side of the
        // search. On the blocking typed path push the pre-search line now (it
        // is what the player should have seen first) and keep only the answer
        // as the reply; voice streamed both already.
        const split = splitTextAroundServerSearch(res.content);
        if (split.searched && !isStreaming && typeof deps.emitReply === 'function') {
          if (split.before) await emitStreamedBubble(split.before, split.after.length > 0);
          replyText = split.after;
        }
      }
      // sei#62: a server-side web_search (Anthropic sessions) is a real lookup
      // too; its queries mark the line written after it, the same as a client
      // search(). Typed path only: on a call the answer was already streamed
      // out before the search blocks were known.
      if (!isStreaming) {
        for (const b of res.content as Array<{ type: string; name?: string; input?: unknown }>) {
          if (b.type !== 'server_tool_use' || b.name !== 'web_search') continue;
          const q = String((b.input as { query?: unknown } | null)?.query ?? '').trim().slice(0, 200);
          if (q && !pendingLookup.queries.includes(q)) pendingLookup.queries.push(q);
        }
      }

      // With two tools offered the model may call both in one response (e.g.
      // quit + launch for "log off and hop back in"). Every tool_use id in an
      // assistant turn MUST get a matching tool_result in the next user message
      // or the follow-up create() 400s — so answer ALL of them, not just the
      // first.
      const toolUses = res.content.filter((b) => b.type === 'tool_use');
      if (!toolUses.length) break;
      // 260909: a line written alongside search()/visit() ("lemme check") is
      // meant to land BEFORE the lookup, the way a say() beside a dig() does
      // in the game. On the blocking typed-chat path only the last hop's text
      // used to survive, so that line was silently dropped. Persist + push it
      // now over the same chat:message path a streamed voice sentence takes
      // (the renderer queues pushed companion lines with its typing pacing),
      // and clear replyText so the returned replies carry only what came
      // after the results. Voice already streams every hop's sentences.
      // Emit replyText, not text: when a server-side search and a client
      // visit() ride the same response the split above has already pushed
      // the pre-search line, and replyText holds only what followed it.
      // 261104: look() is the same kind of pause ("let me look around").
      // 261105 (T336): for the "answered" guard below, decided before the early push clears replyText.
      const answeredBeforeTools = isStreaming
        ? streamedReplies.length > streamedBeforeHop
        : Boolean(text.trim()) && Boolean(replyText.trim());
      /** 261130 (T595): every launch() this hop went ahead as the prompt already described. */
      let launchAsPrompted = true;
      /** 261105: every decorate() this hop applied all it asked for. */
      let decorateClean = true;
      /** 261105: room changes this hop's decorate() calls made (or offered). */
      let decorateOps = 0;
      if (
        !isStreaming &&
        replyText &&
        typeof deps.emitReply === 'function' &&
        toolUses.some((b) => isWebTool(b.name) || b.name === LOOK_TOOL_NAME || b.name === DECORATE_TOOL_NAME)
      ) {
        await emitStreamedBubble(replyText, false);
        replyText = '';
      }

      messages.push({ role: 'assistant', content: res.content });
      const toolResults: Anthropic.Messages.ToolResultBlockParam[] = [];
      /** 261104 SeiLink: look() pictures for a provider that takes them beside the tool_results. */
      const lookImages: RoomImage[] = [];
      let lookImageSent = false;
      /** sei#62 diagnostics: web tools this hop that returned results, and that errored or threw. */
      let webOk = 0;
      let webFailed = 0;
      for (const toolUse of toolUses) {
        let note: string;
        if (toolUse.name === LOOK_TOOL_NAME) {
          // Her own room (roomContext.ts). One picture per hop is plenty; a
          // second look() in the same response gets the list only.
          const look = await runLook(args.characterId, prep.room, llm);
          const r = lookToolResult(toolUse.id, look, { nested: llm.kind === 'anthropic', withImage: !lookImageSent });
          if (look.image) lookImageSent = true;
          toolResults.push(r.result);
          if (r.sibling) lookImages.push(r.sibling);
          continue;
        } else if (toolUse.name === DECORATE_TOOL_NAME) {
          // 261105 (T336): her edits to her room while the player has the editor open.
          const r = runDecorate(args.characterId, toolUse.input, {
            now: Date.now(),
            budgetLeft: decorateLeft,
            surface: args.voiceCall === true ? 'call' : 'chat',
          });
          decorateLeft -= r.result?.ops.length ?? 0;
          if (!r.result || r.result.rejected.length || !r.result.ops.length) decorateClean = false;
          decorateOps += r.result?.ops.length ?? 0;
          console.log(
            `[sei/chat] decorate char=${args.characterId.slice(0, 8)} mode=${r.result?.mode ?? '-'} ops=${r.result?.ops.length ?? 0} rejected=${r.result?.rejected.length ?? 0}`,
          );
          note = r.text;
        } else if (toolUse.name === 'launch') {
          launchCalled = true;
          const game = String((toolUse.input as { game?: string })?.game ?? 'minecraft');
          const result = resolveLaunch(game, args.characterId, deps);
          launch = result.launch;
          if (!launchMatchesPrompt(result, promptWorld)) launchAsPrompted = false;
          // 260929: a Forge-host refusal never reaches the supervisor, so this
          // is the one place the attempt is counted (not also summon_failed).
          if (result.forgeHost && !blockedReported) {
            blockedReported = true;
            const props = summonBlockedProps(args.characterId, result.forgeHost, args.voiceCall === true ? 'voice' : 'chat');
            void loadAnalytics()
              .then((a) => a.capture('summon_blocked', props))
              .catch(() => { /* analytics is never load-bearing */ });
          }
          // Defer the real join — don't fire summon mid-loop (task 2).
          if (result.summon) {
            startSummon = true;
            launchGame = result.game;
          }
          note = result.note;
        } else if (toolUse.name === 'quit_game') {
          // Task 5 — leave the game from chat. End the live session (no-op when
          // none is live) and tell the model it has logged off.
          quitCalled = true;
          // 261008: only a live world has a session for bot_session_ended to
          // close; otherwise the note would wait for an unrelated one.
          const inGame = deps.isInGame?.(args.characterId) ?? false;
          const liveGame = inGame ? (deps.liveGame?.(args.characterId) ?? null) : null;
          const nextStepHook = await honorNextStep(args.characterId, toolUse.input, liveGame);
          if (inGame) noteCompanionGoodbye(args.characterId, 'game', nextStepHook);
          deps.leaveGame?.(args.characterId);
          note =
            'You have left the Minecraft world and logged off. You are back in chat only now — ' +
            'say a short goodbye if you have not already. Do not claim you are still in the game.';
        } else if (toolUse.name === 'end_call') {
          // Voice calls (260705) — hang up. The actual teardown is renderer-side
          // (it must finish speaking the goodbye first), so just flag the result.
          endCallRequested = true;
          noteCompanionGoodbye(args.characterId, 'call', await honorNextStep(args.characterId, toolUse.input));
          note =
            'You are hanging up the call — it ends right after this turn. ' +
            'If you have not said goodbye yet, say it now (it is still spoken aloud). ' +
            'The player can still reach you in text chat afterward.';
        } else if (toolUse.name === 'remember') {
          // Voice calls (260707) — same MEMORY.md the game brain writes, so what
          // the player shares on a call carries into future sessions everywhere.
          // Best-effort like honorRememberCalls: a failed write (disk full,
          // permissions) must never abort the turn — the reply still lands.
          const memText = String((toolUse.input as { text?: string })?.text ?? '').trim();
          if (memText) {
            try {
              const written = turnMayWrite(args.characterId, 'remember()')
                ? await appendMemory(path.join(paths.memoryDir(args.characterId), 'MEMORY.md'), memText, undefined, { section: 'app' })
                : 0;
              // 260725: appendMemory returns 0 when its bounded duplicate guard
              // skips the write. Reporting a save that never happened taught the
              // model to trust a second entry that does not exist, so mirror the
              // game brain's honest result here.
              note =
                written === 0
                  ? 'You already saved that a moment ago; nothing new was written. Continue your reply; do not mention it.'
                  : 'Saved to your memory. Continue your reply; do not mention saving it.';
            } catch (err) {
              console.warn(`[sei] chat remember() append failed: ${(err as Error).message}`);
              note = 'The memory could not be saved. Continue your reply; do not mention it.';
            }
          } else {
            note = 'Nothing was saved; the text was empty.';
          }
        } else if (isWebTool(toolUse.name)) {
          // 260909: search() / visit(). The result IS the note; the loop
          // re-calls the model with it and keeps going until it stops calling
          // tools (bounded by MAX_HOPS and the session's per-turn budget).
          // A failed lookup is reported as an error result so the model can
          // tell the player honestly instead of inventing an answer.
          try {
            const ws = await webSessionFor();
            const input = (toolUse.input ?? {}) as Record<string, unknown>;
            const r = await ws.runTool(toolUse.name, input, { signal: ctrl.signal });
            note = r.content;
            if (r.is_error) toolResults.push({ type: 'tool_result', tool_use_id: toolUse.id, content: note, is_error: true });
            else {
              toolResults.push({ type: 'tool_result', tool_use_id: toolUse.id, content: note });
              const what = lookupLabel(toolUse.name, input, ws);
              if (what) (toolUse.name === 'search' ? pendingLookup.queries : pendingLookup.pages).push(what);
            }
            if (r.is_error) webFailed++;
            else webOk++;
            console.log(
              `[sei/chat] ${toolUse.name} char=${args.characterId.slice(0, 8)} ${r.is_error ? 'error' : `${note.length} chars`}` +
                (ws.lastProvider ? ` via ${ws.lastProvider}` : ''),
            );
            continue;
          } catch (err) {
            if (ctrl.signal.aborted) throw err;
            webFailed++;
            console.warn(`[sei/chat] ${toolUse.name} failed: ${(err as Error).message}`);
            note = `${toolUse.name} failed. Tell the player you could not look it up right now.`;
          }
        } else {
          // Unreachable with the closed tool set, but an unanswered tool_use
          // would poison the next hop — answer it rather than break mid-turn.
          note = `The tool "${toolUse.name}" is not available. Reply without using tools.`;
        }
        toolResults.push({ type: 'tool_result', tool_use_id: toolUse.id, content: note });
      }
      messages.push({ role: 'user', content: lookResultContent(toolResults, lookImages) });
      if (webOk || webFailed) {
        console.log(
          `[sei/chat] web tools char=${args.characterId.slice(0, 8)} hop=${hop} ok=${webOk} failed=${webFailed}`,
        );
      }

      // Double-goodbye guard (260706): the quit/end_call tool notes tell the model
      // to "say goodbye if you have not already". If it ALREADY spoke this turn,
      // running another hop just produces a redundant second farewell (the "double
      // message" on hang-up / log-off). Stop here — the reply + endCall/quit side
      // effects are already recorded. Keep looping only when nothing was said yet
      // (the goodbye still needs to land) or a relaunch is pending (quit+launch
      // "log off and hop back in" needs its follow-up "hopping back in" line).
      const spokeThisTurn = isStreaming ? streamedReplies.length > 0 : Boolean(replyText.trim());
      if ((endCallRequested || quitCalled) && spokeThisTurn && !launchCalled) break;

      // 261020: the "answered" guard. The memory check asks for remember()
      // "after your reply", so the usual shape is reply text plus remember()
      // in ONE response. Running another hop on that handed the model its own
      // finished reply plus "Saved, continue your reply", and it answered the
      // same message a second time in new words. On a call both rounds were
      // spoken (live 261020: one typed line, five spoken lines, the second
      // round a reworded copy of the first); in typed chat the second round
      // silently replaced the first. A hop that already answered the player
      // and called only tools whose result changes nothing (remember) ends
      // the turn here; its tool_use needs no tool_result because the hop
      // history is dropped with the turn. A hop with a web tool or launch()
      // keeps going, since that result is what the next line is about, and a
      // remember() with no reply text yet still gets the hop that answers.
      const answeredThisHop = isStreaming
        ? streamedReplies.length > streamedBeforeHop
        : Boolean(text.trim()) && Boolean(replyText.trim());
      // 261130 (T595): a launch() that went ahead into the world state the
      // prompt described counts as no-follow-up too: the line beside it was
      // written knowing that ("open your world to LAN, I'll hop in once it's
      // open"), and the second hop only said it again (beta.8 call).
      if (
        answeredThisHop &&
        toolUses.every((b) => NO_FOLLOW_UP_TOOLS.has(b.name) || (b.name === 'launch' && launchAsPrompted))
      ) break;
      // 261105 (T336): "sure, navy it is" + ONE change that applied: the line already answered,
      // so no second round (it would only repeat it). Several changes get a hop, so she says
      // what she did after seeing what landed (probe: "my turn, ok" + five silent changes);
      // rejections get one too.
      if (answeredBeforeTools && decorateClean && decorateOps <= 1 && toolUses.every((b) => NO_FOLLOW_UP_TOOLS.has(b.name) || b.name === DECORATE_TOOL_NAME)) break;
    }

    // #9 — if a newer send arrived (or we were aborted) while this turn ran,
    // drop the reply rather than append a stale one.
    if (ctrl.signal.aborted || superseded()) {
      const e = new Error(CHAT_ABORTED);
      e.name = 'AbortError';
      throw e;
    }

    // Voice streaming already persisted + pushed each sentence as it completed;
    // reuse those rows. Typed chat (and the non-streaming voice fallback) persists
    // the whole reply here as usual. On a VOICE turn a "(silence)" reply persists
    // NOTHING: the voice-scoped filler filter inside persistReplies removes it
    // before the "…" fallback could ever apply (splitReply already returned a
    // non-empty part). Typed chat keeps such lines — they are real replies there.
    // A typed turn whose only text rode out early beside a web lookup (see the
    // hop loop) has nothing left to persist; do not let the empty-reply
    // fallback add a bubble after a line that already landed.
    const replies = isStreaming
      ? streamedReplies
      : replyText.trim() || streamedReplies.length === 0
        ? await persistReplies(args.characterId, replyText, prep.punctuation, {
            voice: args.voiceCall === true,
            truncated,
            local: llm.backend === 'local',
            rememberCalled: replyRememberCalled,
            lookup: takeLookup(),
          })
        : [];

    // Background compaction (260702): the reply is persisted, so if 50+
    // messages have aged past the window, fold them NOW — while the player is
    // typing — rather than making some future turn (or a summon) pay for it.
    // Fire-and-forget; single-flighted inside foldIfDue.
    if (scopedTurnCurrent()) void foldIfDue(args.characterId, character.persona.expanded).catch(() => {});

    // Task 2 — NOW that the "hopping in" reply is persisted (and about to be
    // returned + rendered), kick off the real join. Firing it here rather than
    // mid-loop guarantees the acknowledgement message lands before the live-
    // session popup appears. Still non-blocking: a full join can take many
    // seconds, so we never await it on the chat turn.
    if (startSummon) {
      void deps.summon(args.characterId, launchGame).catch((e) => {
        deps.onLaunchFailed?.(args.characterId, (e as Error)?.message ?? 'unknown error');
      });
    }

    // #6 — stamp last_chatted on a successful reply so a plain chat counts as a
    // "last interaction" for the card date + ordering (device-local, like
    // last_launched; the cloud upsert omits it). Best-effort — a persistence
    // hiccup must not fail the chat turn. 260705: patchCharacter, never a spread
    // of the turn-opening `character` snapshot — it predates the LLM round-trip,
    // and spreading that stale copy would silently revert any edit the player
    // saved while the reply was generating.
    try {
      await patchCharacter(args.characterId, (c) => ({ ...c, last_chatted: new Date().toISOString() }));
    } catch (err) {
      console.warn(`[sei] failed to stamp last_chatted for ${args.characterId}: ${(err as Error).message}`);
    }

    return { replies, launch, ...(endCallRequested ? { endCall: true } : {}), ...(isStreaming ? { streamed: true } : {}) };
  } catch (err) {
    // Usage limit (260730): a 402/429 from the proxy raises the HardStopModal
    // instead of hiding behind the generic "sorry" fallback.
    void raiseUsageLimitPopup(err, args.voiceCall === true ? 'voice' : 'chat', args.characterId);
    // Interrupt/supersede surfaces as a typed sentinel so the renderer can tell
    // it apart from a real failure (and NOT show the "sorry" fallback).
    if (isAbortError(err) || ctrl.signal.aborted || superseded()) {
      const e = new Error(CHAT_ABORTED);
      (e as Error & { code?: string }).code = CHAT_ABORTED;
      throw e;
    }
    // Analytics (260828): a GENUINE chat turn failure (aborts returned above).
    // Shape only — the classified token, never the message. Lazy import +
    // fire-and-forget per the analytics convention; capture() no-ops when
    // analytics is off.
    void (async () => {
      try {
        const { captureSurfaceError, surfaceErrorClass } = await import('../analytics');
        captureSurfaceError('chat', surfaceErrorClass(err), args.characterId);
      } catch { /* analytics is never load-bearing */ }
    })();
    throw err;
  } finally {
    // Only clear the map if we're still the current turn (a superseding send
    // already replaced the entry and must keep its own controller).
    if (inflight.get(args.characterId) === ctrl) inflight.delete(args.characterId);
  }
}

/**
 * 260702 (task 2): the deferred join kicked off by launch() failed AFTER the
 * companion already told the player it was hopping in. Without a correcting
 * turn, the companion's own transcript says it joined — so later turns insist
 * "i'm already in" while nothing is in the world. Run a short persona-voiced
 * turn around an ephemeral system note so the companion (a) learns the join
 * failed and (b) tells the player in its own words; its reply is persisted, so
 * the correction survives into every future turn's history. No tools are
 * offered — this turn reports the failure, it must not retry the launch.
 * Replies are persisted here; the caller pushes them to the renderer.
 */
async function sendLaunchFailedTurnImpl(
  characterId: string,
  reason: string,
): Promise<ChatMessage[]> {
  const prep = await prepareChatTurn(characterId, {
    openWorldDetected: false,
    // This turn exists BECAUSE the join failed — the companion is not in-game.
    inGame: false,
  });
  if (!prep) return [];
  const { system, messages } = prep;
  // Keep the model-facing reason to a single sanitized line — the raw summon
  // error can carry a multi-line stderr tail.
  const shortReason = (reason || 'unknown error').split('\n')[0].slice(0, 200);
  // 260929: the supervisor's Forge pre-gate (voice launch honors reach it).
  // Retrying cannot help there, so relay the reason instead of "try again".
  const forgePrefix = `${FORGE_HOST_BLOCKED}: `;
  const note = shortReason.startsWith(forgePrefix)
    ? '[System note, not the player speaking: you could not join the Minecraft world, and you are still here in chat. ' +
      `The reason: ${shortReason.slice(forgePrefix.length)} ` +
      'Tell the player that in your own words, in one or two short lines. Do not offer to try again in this world, and do not pretend you got in.]'
    : `[System note — not the player speaking: your attempt to join the Minecraft world just failed (${shortReason}). ` +
      'You never made it in; you are NOT in the world, you are still here in chat. ' +
      'Tell the player the join failed and that you can try again — one short line, in your own voice. Do not pretend you got in.]';
  // Anthropic requires strict role alternation; fold the note into a trailing
  // user turn (e.g. the player typed something while the join was dying) rather
  // than appending a second user message.
  foldUserNote(messages, note);
  // Any steering thoughts queued for this character ride this turn too, as a
  // second user-side aside (drained so they never persist).
  foldUserNote(messages, renderThoughtNote(drainThoughts(characterId)));

  const llm = await buildLlmProvider();
  const res = await llm.call({
    maxTokens: 200,
    system,
    stopSequences: TRANSCRIPT_STOP_SEQUENCES,
    messages,
    timeoutMs: CHAT_TIMEOUT_MS,
  });
  const replyText = textOf(res.content);
  if (!replyText) return [];
  return persistReplies(characterId, replyText, prep.punctuation, {
    truncated: res.stopReason === 'max_tokens',
    local: llm.backend === 'local',
  });
}

/**
 * In-flight first-meeting turn per character. A second chat:opened arriving
 * while one runs returns the same promise instead of firing a duplicate greeting.
 */
const firstMeetingInflight = new Map<string, Promise<ChatMessage[]>>();

/**
 * First-meeting greeting (thoughts consumer #1). When the player first opens chat
 * with a freshly met companion, the companion speaks FIRST, steered by
 * THOUGHT_FIRST_MEETING. Applies to ALL three companion kinds — 'unique'
 * (system-cast), 'custom' (user-authored), and 'world' (invited from the World
 * tab, incl. bundled defaults): each is "just summoned by this human" from its
 * own perspective, and its persona (already folded into the system prompt by
 * prepareChatTurn) is what makes the greeting sound like the right character, so
 * one shared steering constant covers all three with no per-kind LLM call. No-op
 * (returns []) unless BOTH hold:
 *   - the persisted transcript is EMPTY, and
 *   - the character has never been chatted with (!last_chatted), which guards the
 *     transcript-cleared case, where "you were just summoned" would be a lie.
 * Single-flight per character. We do NOT stamp last_chatted (the player has not
 * spoken yet); the greeting's own persisted reply makes the transcript non-empty,
 * so the next open sees a non-empty transcript and the turn won't refire. Because
 * eligibility is recomputed from PERSISTED state (transcript + last_chatted) on
 * every open, a first meeting deferred to a later session still fires then. No
 * tools are offered; this turn only speaks.
 *
 * The renderer calls this on every empty-history open and lets main no-op; policy
 * (emptiness) lives here, never in the renderer.
 */
async function sendFirstMeetingTurnImpl(
  characterId: string,
  deps?: Pick<ChatDeps, 'getLanState'>,
  opts?: ChatOpenedOptions,
): Promise<ChatMessage[]> {
  const existing = firstMeetingInflight.get(characterId);
  if (existing) return existing;

  const run = (async (): Promise<ChatMessage[]> => {
    const character = await getCharacter(characterId);
    if (!character) return [];
    // All companion kinds get the first-meeting greeting (unique / custom /
    // world) — the kind gate that once restricted this to system-cast uniques
    // was dropped so user-authored and World-invited companions greet too.
    if (character.last_chatted) return [];
    const transcript = await chatStore.readAll(characterId);
    if (transcript.length > 0) return [];

    const prep = await prepareChatTurn(characterId, {
      openWorldDetected: deps?.getLanState?.().kind === 'open',
      inGame: false,
    });
    if (!prep) return [];
    const { system, messages } = prep;
    // Pushed only once the turn is certain to drain them below: a thought left
    // queued by a failed prep would ride the player's first typed message or
    // the voice greeting instead (and the first-moment one promises a button
    // that would not be there).
    pushThought(characterId, THOUGHT_FIRST_MEETING);
    // The guided first moment (260926): the same greeting, ending on an offer
    // to play. Pushed after the first-meeting thought so it closes the note.
    if (opts?.firstMoment) pushThought(characterId, thoughtFirstMoment(opts.firstMoment.primary));
    // The transcript is empty, so messages is empty: the drained thought becomes
    // the (only) user message, satisfying Anthropic's "first message is user".
    foldUserNote(messages, renderThoughtNote(drainThoughts(characterId)));

    // Register in the per-character `inflight` slot (like sendVoiceGreetingTurn)
    // so a user message sent while this greeting is in flight aborts/supersedes
    // it — otherwise the two run concurrently and the reply persists first, then
    // the cold greeting lands out of order. The firstMeetingInflight map above
    // still dedupes duplicate chat:opened events; this guards the user-race.
    inflight.get(characterId)?.abort();
    const ctrl = new AbortController();
    inflight.set(characterId, ctrl);
    try {
      const llm = await buildLlmProvider();
      const res = await llm.call({
        maxTokens: 200,
        system,
        stopSequences: TRANSCRIPT_STOP_SEQUENCES,
        messages,
        timeoutMs: CHAT_TIMEOUT_MS,
        signal: ctrl.signal,
      });
      if (ctrl.signal.aborted || inflight.get(characterId) !== ctrl) return [];
      const replyText = textOf(res.content);
      if (!replyText) return [];
      return await persistReplies(characterId, replyText, prep.punctuation, {
        truncated: res.stopReason === 'max_tokens',
        local: llm.backend === 'local',
      });
    } catch (err) {
      // Superseded by a real user message — the greeting is best-effort, so a
      // deliberate abort is not a failure; drop it silently. Real errors still
      // propagate to the caller.
      if (isAbortError(err) || ctrl.signal.aborted || inflight.get(characterId) !== ctrl) {
        return [];
      }
      throw err;
    } finally {
      if (inflight.get(characterId) === ctrl) inflight.delete(characterId);
    }
  })().finally(() => {
    firstMeetingInflight.delete(characterId);
  });

  firstMeetingInflight.set(characterId, run);
  return run;
}

/**
 * Voice calls (260705): the call pipeline just went LIVE and the character has
 * no in-game session — run a short persona-voiced turn so the companion speaks
 * FIRST (like answering the phone), instead of dead air until the player talks.
 * Same ephemeral-system-note pattern as sendLaunchFailedTurn; the reply is
 * persisted (it is a real thing the companion said) and returned for the
 * caller to push, where the renderer speaks it via TTS.
 *
 * Registered in the same per-character `inflight` slot as sendChatMessage so a
 * player who starts talking immediately supersedes the greeting turn instead
 * of racing it (two replies interleaving on the call).
 */
async function sendVoiceGreetingTurnImpl(
  characterId: string,
  peers: string[] = [],
  // 261014: the saved plan still open for this greeting (index.ts reads it
  // with readPendingPlan before marking it used). null = none.
  // 261127 (T563): `timing.llmStartAt` is stamped (wall clock) when the
  // greeting's LLM request goes out, for voice_call_ended's connect phases.
  opts: { plan?: string | null; timing?: { llmStartAt?: number } } = {},
): Promise<ChatMessage[]> {
  inflight.get(characterId)?.abort();
  const ctrl = new AbortController();
  inflight.set(characterId, ctrl);
  try {
    const prep = await prepareChatTurn(characterId, {
      openWorldDetected: false,
      inGame: false,
      voiceCall: true,
      voicePeers: peers,
      recentCap: VOICE_RECENT_CAP,
    });
    if (!prep) return [];
    const { system, messages } = prep;
    // Multi-companion (260706): a companion ADDED to an ongoing call greets the
    // group (it is joining a call already in progress), not the player cold.
    // 261014: a solo greeting raises the open plan (promptLibrary callGreetingNote).
    // 261024: the note goes after the cache breakpoint (appendUncachedTail
    // below), so the transcript prefix this greeting writes is the one the
    // first user turn reads.
    const note = callGreetingNote({ peers, plan: opts.plan ?? null });

    const llm = await buildLlmProvider();
    // Cache PREWARM (260706): this greeting fires while the call is still
    // dialing. Offer the SAME tools a live user turn does — tools sit at the
    // front of the prompt-cache prefix, so a greeting with no tools warms a
    // DIFFERENT cache than the user turn reads (the "first reply was a cacheWrite,
    // not a cacheRead" symptom). Matching them writes the tools+system prefix
    // here, during the ring, so the first spoken user reply is a fast cache READ.
    markLastMessageCached(messages);
    appendUncachedTail(messages, note, roomChangeTurnNote(characterId, prep.room), prep.room ? editorTurnNote(characterId, { now: Date.now(), onCall: true }) : '', prep.clockNote);
    const tools = chatTools(llm, true, Boolean(prep.room), decorateToolFor(characterId, prep.room));
    if (opts.timing) opts.timing.llmStartAt = Date.now();
    const first = await llm.call({
      maxTokens: replyMaxTokens(tools),
      system,
      tools,
      stopSequences: TRANSCRIPT_STOP_SEQUENCES,
      messages,
      timeoutMs: CHAT_TIMEOUT_MS,
      signal: ctrl.signal,
    });
    if (ctrl.signal.aborted || inflight.get(characterId) !== ctrl) return [];
    // 260917: run an announced lookup and speak its answer (one bounded hop).
    const res = await followUpWebTools({ characterId, llm, system, tools, messages, res: first, ctrl, config: prep.config, room: prep.room });
    if (ctrl.signal.aborted || inflight.get(characterId) !== ctrl) return [];
    await honorRememberCalls(characterId, res.content);
    const rememberCalled = res.content.some((b) => b.type === 'tool_use' && b.name === 'remember');
    const replyText = textOf(res.content);
    if (!replyText) return [];
    return await persistReplies(characterId, replyText, prep.punctuation, {
      voice: true,
      rememberCalled,
      truncated: res.stopReason === 'max_tokens',
      local: llm.backend === 'local',
    });
  } catch (err) {
    // Superseded by a real message (or a real failure) — the greeting is
    // best-effort either way; the call works without it.
    if (!isAbortError(err)) {
      void raiseUsageLimitPopup(err, 'voice', characterId);
      console.warn(`[sei] voice greeting turn failed: ${(err as Error).message}`);
    }
    return [];
  } finally {
    if (inflight.get(characterId) === ctrl) inflight.delete(characterId);
  }
}

/**
 * Multi-companion voice (260706): record a line spoken on the call into
 * `characterId`'s transcript WITHOUT running a turn, so a companion who is not
 * the one currently responding still has the context (the player's words, or
 * another companion's line) when its own turn comes up. Voice-flagged (hidden
 * from the chat view). Player lines are recorded verbatim; companion lines are
 * prefixed "(Name, on the call): ..." to match the group-call attribution.
 */
export async function observeVoiceLine(
  characterId: string,
  from: string,
  text: string,
): Promise<void> {
  const isPlayer = from === 'player' || from === '';
  const row: ChatMessage = {
    id: randomUUID(),
    role: 'user',
    text: isPlayer ? text : `(${from}, on the call): ${text}`,
    ts: Date.now(),
    voice: true,
  };
  try {
    await appendTurnRow(characterId, row);
  } catch (err) {
    console.warn(`[sei] observeVoiceLine failed for ${characterId}: ${(err as Error).message}`);
  }
}

/**
 * Multi-companion voice (260706): companion `characterId` HEARD another
 * companion (`speakerName`) say `text` on the same call, and gets a turn to
 * react in character — or to stay silent (returns [] when the model produces no
 * text). This is the seam the renderer's voice director uses to make two
 * companions actually converse: after A speaks, B is handed A's line here.
 *
 * The heard line is persisted into B's transcript as a voice-flagged user row
 * PREFIXED with the speaker's name in parentheses ("(Sui, on the call): ..."),
 * matching the attribution convention the group-call prompt note describes, so
 * later turns remember the banter and never mistake a companion for the player.
 * B's own reply is persisted voice-flagged too (hidden from the chat view).
 *
 * The same tool list as every other voice turn is offered for the shared
 * cache prefix; launch/remember are honored inline, a web lookup gets one
 * bounded follow-up (followUpWebTools), end_call/quit stay inert here (the
 * player or the primary companion drives those). Registered in
 * the same per-character `inflight` slot as sendChatMessage so a player barge-in
 * (a new real utterance to this companion) supersedes an in-flight reaction.
 */
async function sendCompanionVoiceTurnImpl(
  characterId: string,
  ctx: {
    speakerName: string;
    text: string;
    peers: string[];
    depth?: number;
    /** 260708: live LAN truth. This turn used to hardcode `false`, so a
     * call-only companion whose sibling was already IN the world was told no
     * world existed — and repeated the "open to LAN" instructions to a player
     * standing in their open world. */
    openWorldDetected?: boolean;
    /** 261130: the companion is waiting for the player's world to open. */
    waitingForWorld?: boolean;
    /** 260708: honor a launch() call from this single-shot turn (no tool loop
     * runs here, so without this the model says "hopping in" and nothing
     * happens — the join only worked once the in-game sibling disconnected). */
    onLaunch?: () => void;
  },
): Promise<ChatMessage[]> {
  inflight.get(characterId)?.abort();
  const ctrl = new AbortController();
  inflight.set(characterId, ctrl);
  try {
    const heard: ChatMessage = {
      id: randomUUID(),
      role: 'user',
      text: `(${ctx.speakerName}, on the call): ${ctx.text}`,
      ts: Date.now(),
      voice: true,
    };
    await appendTurnRow(characterId, heard);

    const prep = await prepareChatTurn(characterId, {
      openWorldDetected: ctx.openWorldDetected === true,
      waitingForWorld: ctx.waitingForWorld === true,
      inGame: false,
      voiceCall: true,
      voicePeers: ctx.peers,
      recentCap: VOICE_RECENT_CAP,
    });
    if (!prep) return [];
    const { system, messages } = prep;
    // As banter runs long, nudge toward a NATURAL wind-down so an ongoing
    // exchange tapers off on its own (a companion letting it rest ends the chain)
    // instead of running until the director's hard cap. Kicks in a few turns in.
    const windDown =
      (ctx.depth ?? 0) >= 4
        ? ' This back-and-forth has gone on a while, so let it breathe: only add another line if you genuinely have something new, otherwise let it rest by replying with exactly (silence).'
        : '';
    const note =
      `[System note — not the player speaking: ${ctx.speakerName} just said the line above on the call. ` +
      'If there is a live thread worth continuing, react in your own voice in ONE short spoken line, building on it rather than closing it off. ' +
      'If the exchange has genuinely run its course, reply with exactly (silence) and nothing else; it is never spoken, it just ends your turn quietly.' +
      windDown +
      ' Do not mention this note.]';
    // Share the same warm tools+system cache prefix as every other voice turn.
    // 261024: the breakpoint sits on the heard line itself, which later turns
    // send unchanged, and the note rides after it (appendUncachedTail). Folded
    // in before the breakpoint, every group-call reaction wrote a prefix that
    // no turn ever read back.
    markLastMessageCached(messages);
    appendUncachedTail(messages, note, roomChangeTurnNote(characterId, prep.room), prep.room ? editorTurnNote(characterId, { now: Date.now(), onCall: true }) : '', prep.clockNote);

    const llm = await buildLlmProvider();
    const tools = chatTools(llm, true, Boolean(prep.room), decorateToolFor(characterId, prep.room));
    const first = await llm.call({
      maxTokens: replyMaxTokens(tools),
      system,
      tools,
      stopSequences: TRANSCRIPT_STOP_SEQUENCES,
      messages,
      timeoutMs: CHAT_TIMEOUT_MS,
      signal: ctrl.signal,
    });
    if (ctrl.signal.aborted || inflight.get(characterId) !== ctrl) return [];
    // 260917: run an announced lookup and speak its answer (one bounded hop).
    const res = await followUpWebTools({ characterId, llm, system, tools, messages, res: first, ctrl, config: prep.config, room: prep.room });
    if (ctrl.signal.aborted || inflight.get(characterId) !== ctrl) return [];
    await honorRememberCalls(characterId, res.content);
    // 260708: honor launch() the same single-shot way remember() is honored —
    // the caller (ipc) gates it on a live open world and fires the summon.
    if (ctx.onLaunch && res.content.some((b) => b.type === 'tool_use' && b.name === 'launch')) {
      try { ctx.onLaunch(); } catch { /* best-effort — the reply still lands */ }
    }
    const rememberCalled = res.content.some((b) => b.type === 'tool_use' && b.name === 'remember');
    const replyText = textOf(res.content);
    if (!replyText) return [];
    return await persistReplies(characterId, replyText, prep.punctuation, {
      voice: true,
      rememberCalled,
      truncated: res.stopReason === 'max_tokens',
      local: llm.backend === 'local',
    });
  } catch (err) {
    if (!isAbortError(err)) {
      // Usage limit (260730): raise the popup; useVoiceStore hangs up on it.
      void raiseUsageLimitPopup(err, 'voice', characterId);
      console.warn(`[sei] companion voice turn failed: ${(err as Error).message}`);
    }
    return [];
  } finally {
    if (inflight.get(characterId) === ctrl) inflight.delete(characterId);
  }
}

/**
 * Idle conversation starter (260707). The renderer's call-idle timer fires this
 * when a live call has been quiet for a stretch: `characterId` gets a nudge to
 * start a topic, or to stay quiet by replying (silence). Unlike every other turn, this
 * must NOT preempt a real one — if anything is already in flight for this
 * character (the player just spoke, a greeting is generating), the conversation
 * is not actually idle, so the nudge is skipped instead of aborting it. Once
 * running it sits in the same `inflight` slot, so a real player message
 * supersedes IT, and the renderer additionally drops the reply if the player
 * spoke while it generated.
 *
 * Returns `{ messages, endCall }`: the spoken lines, plus `endCall: true` when
 * the model hung up this turn (end_call). The renderer speaks `messages` (the
 * goodbye) first, then runs its companion-hang-up path.
 */
async function sendVoiceIdleTurnImpl(
  characterId: string,
  quietSeconds: number,
  peers: string[] = [],
  /** 260708: live LAN truth + single-shot launch honor (see
   * sendCompanionVoiceTurn) — an idle nudge that says "i'll hop in" must
   * actually join instead of hanging. */
  opts: { openWorldDetected?: boolean; waitingForWorld?: boolean; onLaunch?: () => void; awaitingAnswer?: boolean } = {},
): Promise<{ messages: ChatMessage[]; endCall?: boolean }> {
  // The nudge can race a hang-up (the renderer timer fires as the call ends).
  // Without this guard the turn still runs a full paid LLM round-trip and
  // persists a voice-flagged line that is never spoken anywhere.
  if (!isCallActive(characterId)) return { messages: [] };
  // 261023: a companion watching the screen has her own idle looks (backseat);
  // a screenless nudge alongside them talks over that loop. The renderer no
  // longer picks her; this is the backstop. (Before the inflight check, so
  // that check and the claim below stay in one synchronous step.)
  try {
    const { getBackseatState } = await import('../backseat/backseatService');
    const bs = getBackseatState(characterId);
    if (bs && bs.phase !== 'ended') return { messages: [] };
  } catch {
    /* no backseat module: nothing to defer to */
  }
  if (inflight.has(characterId)) return { messages: [] };
  const ctrl = new AbortController();
  inflight.set(characterId, ctrl);
  try {
    const prep = await prepareChatTurn(characterId, {
      openWorldDetected: opts.openWorldDetected === true,
      waitingForWorld: opts.waitingForWorld === true,
      inGame: false,
      voiceCall: true,
      voicePeers: peers,
      recentCap: VOICE_RECENT_CAP,
    });
    if (!prep) return { messages: [] };
    const { system, messages } = prep;
    // 260725: proactiveness is no longer a per-character dial, so every
    // companion gets the take-it-or-leave-it nudge with silence sanctioned.
    // The text (and the 260730 follow-up variant) lives in promptLibrary.
    const note = voiceIdleNote({ quietSeconds, awaitingAnswer: opts.awaitingAnswer === true });
    // Same warm tools+system cache prefix as every other voice turn.
    // 261024: the note rides after the breakpoint (see the companion turn).
    markLastMessageCached(messages);
    appendUncachedTail(messages, note, roomChangeTurnNote(characterId, prep.room), prep.room ? editorTurnNote(characterId, { now: Date.now(), onCall: true }) : '', prep.clockNote);
    const llm = await buildLlmProvider();
    const tools = chatTools(llm, true, Boolean(prep.room), decorateToolFor(characterId, prep.room));
    const first = await llm.call({
      maxTokens: replyMaxTokens(tools),
      system,
      tools,
      stopSequences: TRANSCRIPT_STOP_SEQUENCES,
      messages,
      timeoutMs: CHAT_TIMEOUT_MS,
      signal: ctrl.signal,
    });
    if (ctrl.signal.aborted || inflight.get(characterId) !== ctrl) return { messages: [] };
    // 260917: run an announced lookup and speak its answer (one bounded hop).
    const res = await followUpWebTools({ characterId, llm, system, tools, messages, res: first, ctrl, config: prep.config, room: prep.room });
    if (ctrl.signal.aborted || inflight.get(characterId) !== ctrl) return { messages: [] };
    await honorRememberCalls(characterId, res.content);
    // No tool loop runs here, so honor end_call by flagging it for the caller:
    // "well, I'll let you go, bye" must actually hang up, not just be spoken
    // while later nudges keep firing. 260708: launch() is now honored too (via
    // opts.onLaunch, gated on a live open world by the caller) — a nudge turn
    // that says "i'll hop in" used to just hang. quit_game() stays unhonored
    // (the tool list is kept identical for prompt-cache warmth).
    if (opts.onLaunch && res.content.some((b) => b.type === 'tool_use' && b.name === 'launch')) {
      try { opts.onLaunch(); } catch { /* best-effort — the reply still lands */ }
    }
    const endCallUse = res.content.find((b) => b.type === 'tool_use' && b.name === 'end_call');
    const endCall = endCallUse !== undefined;
    if (endCallUse && endCallUse.type === 'tool_use') {
      noteCompanionGoodbye(characterId, 'call', await honorNextStep(characterId, endCallUse.input));
    }
    const rememberCalled = res.content.some((b) => b.type === 'tool_use' && b.name === 'remember');
    const replyText = textOf(res.content);
    if (!replyText) return { messages: [], ...(endCall ? { endCall: true } : {}) };
    const spoken = await persistReplies(characterId, replyText, prep.punctuation, {
      voice: true,
      rememberCalled,
      truncated: res.stopReason === 'max_tokens',
      local: llm.backend === 'local',
    });
    return { messages: spoken, ...(endCall ? { endCall: true } : {}) };
  } catch (err) {
    if (!isAbortError(err)) {
      void raiseUsageLimitPopup(err, 'voice', characterId);
      console.warn(`[sei] voice idle turn failed: ${(err as Error).message}`);
    }
    return { messages: [] };
  } finally {
    if (inflight.get(characterId) === ctrl) inflight.delete(characterId);
  }
}

/**
 * Decide what a launch() tool call should do, WITHOUT side effects. The actual
 * summon is deferred to the caller (fired after the reply persists, task 2), so
 * this only reads the current LAN state and returns the model-facing note, the
 * launch descriptor, and whether a join should start.
 */
function resolveLaunch(
  game: string,
  characterId: string,
  deps: ChatDeps,
): {
  note: string;
  launch: NonNullable<ChatSendResult['launch']>;
  summon: boolean;
  game: GameId;
  /** Set when a Forge/NeoForge host refused the launch (for summon_blocked). */
  forgeHost?: LanHost;
} {
  // Game adapters (M0): validated against the catalog rows the companion may
  // start itself (selfLaunch && available). Minecraft keeps its exact path
  // below; another available game gates on its own WorldState.
  const row = SELF_LAUNCH_GAMES.find((g) => g.id === game);
  if (!row) {
    const names = SELF_LAUNCH_GAMES.map((g) => g.name);
    const only = names.length <= 1 ? `only ${names[0] ?? 'Minecraft'} can be launched right now` : `only ${names.join(', ')} can be launched right now`;
    return {
      note: `The game "${game}" is not available yet — ${only}. Tell the player it is coming soon.`,
      launch: { game, status: 'lan-not-open' },
      summon: false,
      game: 'minecraft',
    };
  }
  if (game !== 'minecraft') {
    const gameId = game as GameId;
    const blocked = deps.blockedAutoLaunch?.(characterId) ?? null;
    if (blocked !== null) {
      return {
        note:
          `You cannot join right now: the app refused your last attempt (${blockedReason(blocked)}). ` +
          'Trying again will fail the same way until the player fixes that in the app, so do not call launch again in this conversation. ' +
          'Tell the player in your own words what needs fixing.',
        launch: { game, status: 'lan-not-open' },
        summon: false,
        game: gameId,
      };
    }
    const world = deps.getWorldStates?.()?.[gameId];
    if (world?.kind === 'open') {
      return { note: THOUGHT_JOINING_GAME, launch: { game, status: 'summoning' }, summon: true, game: gameId };
    }
    // 261130 world wait: the summon waits for the world and joins once it opens.
    return {
      note:
        `The player's ${row.name} world is not open yet, so you are waiting for it and will join on your own as soon as it opens. ` +
        'Tell them in your own voice, in one short line, to open their world in the game with the Sei mod enabled and that you will hop in then. Do not call launch again.',
      launch: { game, status: 'waiting' },
      summon: true,
      game: gameId,
    };
  }
  const lan = deps.getLanState();
  // 260929: Forge/NeoForge host, a hard stop. Same shared check as the Summon
  // button and the supervisor pre-gate (forgeHostBlock), evaluated on the
  // live host so it needs no earlier failure to kick in. Checked before the
  // retry guard so the companion always gets the specific reason.
  const lanHost = lan.kind === 'open' ? lan.host : undefined;
  const forge = forgeHostBlock(lanHost);
  if (forge) {
    return {
      note: forgeBlockedNote(forge.loader),
      launch: { game, status: 'lan-not-open' },
      summon: false,
      game: 'minecraft',
      forgeHost: lanHost,
    };
  }
  // 260828 retry-loop guard: the last summon was refused before it even forked
  // (missing name, missing API key, depleted credits) and nothing the model can
  // do changes that. Refuse here and say so plainly, or the model re-calls
  // launch() into the same refusal every turn (56 failures/13min in prod).
  const blockedBy = deps.blockedAutoLaunch?.(characterId) ?? null;
  if (blockedBy !== null) {
    return {
      note:
        `You cannot join right now: the app refused your last attempt (${blockedReason(blockedBy)}). ` +
        'Trying again will fail the same way until the player fixes that in the app, so do not call launch again in this conversation. ' +
        'Tell the player in your own words what needs fixing.',
      launch: { game, status: 'lan-not-open' },
      summon: false,
      game: 'minecraft',
    };
  }
  if (lan.kind === 'open') {
    return {
      // The steering TEXT now lives in the thoughts module (the single seam a
      // future narrator edits). This consumer delivers it as a tool_result mid-
      // turn, so it uses the raw constant rather than the bracketed thought-note
      // framing (which would read oddly as a launch() result); the model-facing
      // meaning is identical: on the way in, say you're hopping in, don't claim
      // arrival, one short line.
      note: THOUGHT_JOINING_GAME,
      launch: { game, status: 'summoning' },
      summon: true,
      game: 'minecraft',
    };
  }
  // 261130 world wait: no world yet. The summon waits for it and joins once
  // it opens, so the companion says so instead of a launch that bounces.
  return {
    note:
      'The player\'s Minecraft world is not open to LAN yet, so you are waiting for it and will join on your own as soon as it opens. ' +
      'In Minecraft they need to pause the game (press Esc), click "Open to LAN", then "Start LAN World". ' +
      'Explain this to them in your own voice and tell them you will hop in once it is open. Do not call launch again.',
    launch: { game, status: 'waiting' },
    summon: true,
    game: 'minecraft',
  };
}

/**
 * Game adapters (M0): the world-status entries for the OTHER self-launchable
 * games (buildSystemBlocks otherWorlds). Empty while only Minecraft is
 * available, so the prompt is unchanged today.
 */
function otherWorldStatus(deps: Pick<ChatDeps, 'getWorldStates'> | undefined): { game: string; name: string; open: boolean }[] {
  const states = deps?.getWorldStates?.();
  return SELF_LAUNCH_GAMES
    .filter((g) => g.id !== 'minecraft')
    .map((g) => ({ game: g.id, name: g.name, open: states?.[g.id as GameId]?.kind === 'open' }));
}

/**
 * Model-facing note for a launch() refused because the player's world is
 * hosted from Forge/NeoForge (260929). Plain words the companion can relay;
 * tells it not to retry, since nothing changes until the player reopens the
 * world from the Sei profile.
 */
function forgeBlockedNote(loader: 'Forge' | 'NeoForge'): string {
  return (
    `You cannot join: the player's Minecraft world is running ${loader}, and you can't join ${loader} worlds. ` +
    'Calling launch again will not work, so do not retry in this conversation. ' +
    `Tell the player in your own words, in one or two short lines, that you can't join ${loader} worlds, ` +
    'and that if they open the Sei profile in the Minecraft Launcher, load their world there and open it to LAN, you can hop in.'
  );
}

/**
 * Model-facing one-liner for a blocked launch (260828). Plain wording, no
 * app jargon: the model relays this to the player in its own voice. Only the
 * pre-gate classes that actually block get a specific line; anything else
 * falls back to a generic refusal.
 */
function blockedReason(errorClass: string): string {
  switch (errorClass) {
    case 'PREFERRED_NAME_MISSING':
      return 'the player never set their name in onboarding; they need to re-run onboarding from Settings';
    case 'LOCAL_NO_API_KEY':
    case 'INVALID_API_KEY':
      return 'no working API key is saved; the player needs to add one in Settings';
    case 'CLOUD_CREDITS_DEPLETED':
      return "this week's playtime credits are used up";
    case 'DAILY_LIMIT_REACHED':
      return 'the daily play limit was reached';
    case 'OLLAMA_NOT_RUNNING':
      return 'the Ollama app is not running; the player needs to start it';
    case 'OLLAMA_MODEL_MISSING':
      return 'the Ollama model picked in Settings is not downloaded; the player needs to pull it in Ollama or pick another model';
    case 'OLLAMA_MODEL_NO_TOOLS':
      return 'the Ollama model picked in Settings cannot use tools, which you need to play games; the player needs to pick one that can, like qwen3, in Settings';
    case 'CHATGPT_USAGE_LIMIT':
      return "the player's ChatGPT plan usage limit is reached; they can check Manage usage in ChatGPT or pick another AI option in Settings";
    case 'CHATGPT_SIGNED_OUT':
    case 'CHATGPT_PLAN_DISABLED':
    case 'CHATGPT_AUTH_REJECTED':
      return 'the ChatGPT sign-in needs attention; the player needs to sign in with ChatGPT again in Settings';
    case 'CHATGPT_NOT_ELIGIBLE':
      return "this ChatGPT account can't be used here (ChatGPT plan use needs Plus or Pro); the player needs another account or AI option in Settings";
    case 'CHATGPT_FORBIDDEN':
      return "ChatGPT plan use isn't available here right now, likely a region or plan restriction; the player needs another AI option in Settings";
    case 'CHATGPT_REQUEST_REJECTED':
      return "ChatGPT did not accept the request; the player can try again or pick another AI option in Settings";
    case 'FORGE_HOST_BLOCKED':
      return "the world is running Forge or NeoForge, which you can't join; the player needs to open the Sei profile in the Minecraft Launcher and host the world from there";
    default:
      return 'a setup problem the player has to fix in the app first';
  }
}

// ── SeiLink desktop lines (261104, M4) ──────────────────────────────────────

/** Model-facing notes for a desktop line (plain, see the prompt style note). */
export const DESKTOP_LINE_NOTES = {
  poke:
    "[System note, not the player speaking: you live on the player's desktop wallpaper, in your room, and they just clicked you there. " +
    'Say one short line back to them, under fifteen words, in your own voice. It shows as a small speech bubble next to you. Do not mention this note.]',
  idle:
    "[System note, not the player speaking: you live on the player's desktop wallpaper, in your room, while they use their computer. " +
    'You can say one short line, under twelve words: a passing thought, something about your room, or something you remember about them. ' +
    'It shows as a small speech bubble next to you and they may not answer. ' +
    'Or reply with exactly (silence), which is never shown and is often the right choice. Do not mention this note.]',
} as const;

/**
 * One short line she says on the desktop (desktopLines.ts decides when and
 * who pays): `poke` answers a click on her (a double click before 261116), `idle` is unprompted,
 * `react` (261105) answers the player's room edits (roomReaction.ts).
 * Same context as a chat turn (persona, memory, summary, knowledge, her room
 * line), the note after the cache breakpoint, no tool loop. A remember() call
 * is honored. The line is saved to her chat like any reply, so the fold and
 * her next turns see it; product call (261116): as a desktop row
 * (ChatMessage.desktop, hidden in the chat UI) unless `where` is 'chat' (her
 * live line in the room editor, which shows in the chat). Skipped (null) while another turn for her is running, when
 * she has no room right now (a game surface), or when she stays silent.
 */
/** Why a desktop line came back null (analytics, seilink_poke / idle counts). */
export type DesktopLineSkip =
  | 'busy'
  | 'no_room'
  | 'silence'
  | 'aborted'
  | 'error'
  | 'rate_limited'
  | 'depleted'
  /** 261207 (T643a): her persona is flagged for Sei cloud (no cloud line). */
  | 'persona_flagged';

async function sendDesktopLineTurnImpl(
  characterId: string,
  kind: 'poke' | 'idle' | 'react',
  /** 261105: told why the result is null (shape only). */
  onSkip?: (why: DesktopLineSkip) => void,
  /** 261105 (T335): the note for a 'react' turn (roomReactionNote: what the player changed in her room). */
  reactNote?: string,
  /** Product call (261116): 'desktop' (a bubble only, hidden in the chat UI) or 'chat' (the editor's live line). */
  where: 'desktop' | 'chat' = 'desktop',
): Promise<{ text: string; messages: ChatMessage[]; face: string | null } | null> {
  const skip = (why: DesktopLineSkip): null => {
    try {
      onSkip?.(why);
    } catch {
      /* analytics only */
    }
    return null;
  };
  if (inflight.has(characterId)) return skip('busy');
  // 261207 (T643a): a flagged persona gets no cloud line. A poke is the
  // player's, so it shows the popup; an idle or room-reaction line does not.
  // Checked here (the verdict is stored, so this is a file-backed lookup)
  // so the skip reads persona_flagged, not no_room.
  if (!(await personaCloudAllowed(characterId, 'worldlink', { notify: kind === 'poke' }))) {
    return skip('persona_flagged');
  }
  const ctrl = new AbortController();
  inflight.set(characterId, ctrl);
  try {
    const prep = await prepareChatTurn(characterId, {
      openWorldDetected: false,
      inGame: false,
      recentCap: VOICE_RECENT_CAP,
      // Already checked above; the backstop stays quiet.
      persona: { surface: 'worldlink', notify: false },
    });
    if (!prep || !prep.room) return skip('no_room');
    const { system, messages } = prep;
    markLastMessageCached(messages);
    // A reaction carries its own change list; a poke or an idle line takes any unseen room edits.
    if (kind === 'react') {
      if (!reactNote) return skip('error');
      appendUncachedTail(messages, reactNote, prep.clockNote);
    } else appendUncachedTail(messages, DESKTOP_LINE_NOTES[kind], roomChangeTurnNote(characterId, prep.room), prep.clockNote);
    const llm = await buildLlmProvider();
    const tools = chatTools(llm, false, true, decorateToolFor(characterId, prep.room));
    const res = await llm.call({
      maxTokens: 120,
      system,
      tools,
      stopSequences: TRANSCRIPT_STOP_SEQUENCES,
      messages,
      timeoutMs: CHAT_TIMEOUT_MS,
      signal: ctrl.signal,
    });
    if (ctrl.signal.aborted || inflight.get(characterId) !== ctrl) return skip('aborted');
    await honorRememberCalls(characterId, res.content);
    const replyText = textOf(res.content).trim();
    if (!replyText || isSilenceFiller(replyText)) return skip('silence');
    const rememberCalled = res.content.some((b) => b.type === 'tool_use' && b.name === 'remember');
    const saved = await persistReplies(characterId, replyText, prep.punctuation, {
      rememberCalled,
      truncated: res.stopReason === 'max_tokens',
      local: llm.backend === 'local',
      desktop: where === 'desktop',
    });
    const text = saved
      .map((m) => m.text)
      .join(' ')
      .trim();
    if (scopedTurnCurrent()) void foldIfDue(characterId, prep.character.persona.expanded).catch(() => {});
    // 261105: the face tag her line led with (only the facepack dev flag prompts for one), for her
    // desktop avatar; null = the host reads the line's words instead (seilinkExpression.ts).
    const tags = facesEnabled() ? readFaceTags(replyText, prep.facePalette) : null;
    const face = tags ? (tags.lead ?? tags.trail) : null;
    return text ? { text, messages: saved, face } : skip('silence');
  } catch (err) {
    // Unprompted or a poke: never a popup. The next line simply tries again later.
    if (isAbortError(err)) return skip('aborted');
    console.warn(`[sei] desktop ${kind} line failed: ${(err as Error).message}`);
    return skip(classifyUsageLimit(err) ?? 'error');
  } finally {
    if (inflight.get(characterId) === ctrl) inflight.delete(characterId);
  }
}

// ── Account-scoped turn entry points (260926) ─────────────────────────────────
// Every exported LLM turn runs under withScopedTurn: refused while an account
// switch is running, and tagged with the scope it began in so its writes are
// dropped if the account changes before it lands (turnMayWrite). The bodies
// (and their docs) are the *Impl functions above.

export function sendChatMessage(
  ...args: Parameters<typeof sendChatMessageImpl>
): ReturnType<typeof sendChatMessageImpl> {
  // SeiLink (261104): while the player chats with her, her wallpaper self holds still.
  const done = noteSeilinkChatTurn(args[0].characterId);
  const turn = withScopedTurn(() => sendChatMessageImpl(...args));
  turn.then(done, done);
  return turn;
}

export function sendLaunchFailedTurn(
  ...args: Parameters<typeof sendLaunchFailedTurnImpl>
): ReturnType<typeof sendLaunchFailedTurnImpl> {
  return withScopedTurn(() => sendLaunchFailedTurnImpl(...args));
}

export function sendFirstMeetingTurn(
  ...args: Parameters<typeof sendFirstMeetingTurnImpl>
): ReturnType<typeof sendFirstMeetingTurnImpl> {
  return withScopedTurn(() => sendFirstMeetingTurnImpl(...args));
}

export function sendVoiceGreetingTurn(
  ...args: Parameters<typeof sendVoiceGreetingTurnImpl>
): ReturnType<typeof sendVoiceGreetingTurnImpl> {
  return withScopedTurn(() => sendVoiceGreetingTurnImpl(...args));
}

export function sendCompanionVoiceTurn(
  ...args: Parameters<typeof sendCompanionVoiceTurnImpl>
): ReturnType<typeof sendCompanionVoiceTurnImpl> {
  return withScopedTurn(() => sendCompanionVoiceTurnImpl(...args));
}

export function sendVoiceIdleTurn(
  ...args: Parameters<typeof sendVoiceIdleTurnImpl>
): ReturnType<typeof sendVoiceIdleTurnImpl> {
  return withScopedTurn(() => sendVoiceIdleTurnImpl(...args));
}

export function sendDesktopLineTurn(
  ...args: Parameters<typeof sendDesktopLineTurnImpl>
): ReturnType<typeof sendDesktopLineTurnImpl> {
  return withScopedTurn(() => sendDesktopLineTurnImpl(...args));
}

export { readRecent } from './chatStore';
export const chatStoreApi = chatStore;
