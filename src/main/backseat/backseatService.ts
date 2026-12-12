/**
 * Backseat service (260728) — session state, tick arbitration, and the
 * companion turn runner.
 *
 * The renderer raises ticks; this module decides which of them become speech.
 * That split matters: the three triggers fire at wildly different rates and
 * have no idea about each other, so all of the "should the companion actually
 * talk right now" judgement has to live in one place, and this is it.
 *
 * ── Tick arbitration ────────────────────────────────────────────────────
 *
 * One turn in flight per session, ever. Which tick wins is a strict priority
 * ladder (PRIORITY below), and the ordering is the whole point: the more
 * specific the reason for looking, the more it deserves the turn.
 *
 *   'user'  the player spoke. Being spoken to and ignored is the one failure
 *           they definitely notice, so it preempts anything, including an
 *           older user turn still running (261204), and ignores
 *           MIN_SPEAK_GAP_MS.
 *   'start' the share just opened, once per session. Below 'user' rather than
 *           equal to it, so a player who says something while the first look
 *           is still running gets answered instead of talked over.
 *   'jolt'  something measurable changed on screen or in the sound. Preempts a
 *           scheduled look, because a reaction to the thing that just happened
 *           beats an idle glance at the same six seconds.
 *   'idle'  the scheduled look. Preempts nothing.
 *
 * A tick that cannot preempt is DROPPED, never queued. A queued reaction
 * arrives describing a moment that has passed, which reads as the companion
 * being confused rather than late.
 *
 * Silence is a first-class outcome: most ticks end with the model replying
 * "(silence)", which is parsed out and never persisted or spoken.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import type { ChatMessage, SpokenLineContext } from '../../shared/ipc';
import {
  clipFpsOf,
  quietExtraMs,
  PREV_GRID_MAX_AGE_MS,
  START_LOOK_TIMEOUT_MS,
  type BackseatLine,
  type BackseatMode,
  type BackseatState,
  type BackseatTick,
  type BackseatTickOutcome,
} from '../../shared/backseatIpc';
import { isEventTick, pruneEventLines, speakGapVerdict } from './eventGate';
import { paths } from '../paths';
import { loadConfig } from '../configStore';
import { getCharacter } from '../characterStore';
import { CHAT_TIMEOUT_MS } from '../chat/sdk';
import { activeLlmVision, buildLlmProvider } from '../llm';
import { buildSystemBlocks, clockTailNote, markMessageCached, REMEMBER_TOOL } from '../chat/chatPrompts';
import { toMessages, isSilenceFiller, splitReply } from '../chat/chatService';
import { isNoteLeak, stripThoughtTags } from '../chat/noteLeak';
import { readChatContext, foldIfDue } from '../chat/continuity';
import { accountSwitchingError, beginSessionStart, trackScopedWrite } from '../profile/scopeBarrier';
import { playSummaryText } from '../chat/playSummary';
import { readKnowledgeForPrompt } from '../knowledge/knowledgeStore';
import { companionLanguageFor } from '../companionLanguage';
import { appendMemory, humanizeMemoryStamps, withoutForgetNote } from '../../bot/brain/memory/memoryLog.js';
import * as chatStore from '../chat/chatStore';
import { classifyUsageLimit, raiseUsageLimitPopup } from '../chat/usageLimit';
import { reportNextStepNotRun, startPlayerEndNextStep } from '../playerEndNextStep';
import type { LogBatch } from '../../shared/ipc';
import {
  BACKSEAT_CONTRACT,
  BACKSEAT_MEMORY_NOTE,
  SAVE_CLIP_TOOL,
  endAtLastSentence,
  backseatMaxTokens,
  recentOpeners,
  renderBackseatGameBlock,
  stripDashes,
  tickNote,
} from './backseatPrompts';
import { resolveGameContext } from './games';
import type { BackseatGameDef, BackseatGameInfo, BackseatGameSelection } from '../../shared/backseatGames';
import { isWebTool, webToolsFor, replyTextOf, mergeFollowUpContent } from '../../bot/web/webTools.js';
import { getChatWebSession, resolveWebSearchSettings } from '../llm/webSearchSettings';
import type { LlmMessage, LlmProvider, LlmResult, LlmToolDef } from '../llm/types';
import { createBackseatLog, NULL_BACKSEAT_LOG, type BackseatLog } from './backseatLog';
import { actFlagFromEnv, CONTROL_TOOL, controlCall, controlEventNote } from '../computerUse/controlTool';
import { ControlGate, type ControlOrigin } from '../computerUse/controlPolicy';
import type { ActOutcome } from '../computerUse/actLoop';
import { loadAnalytics } from '../lazyAnalytics';
import { WatchedTally, classifyWatched, watchedProps } from './watchedGame';

/**
 * Tick priority. Strictly ordered: a tick preempts an in-flight turn only when
 * its priority is higher, and is dropped otherwise.
 */
const PRIORITY: Record<BackseatTick['kind'], number> = { user: 4, start: 3, jolt: 2, idle: 1 };

const MEMORY_BUDGET_BYTES = 12000;
/** Transcript window. Backseat turns are frequent and short, so the same
 *  reasoning as voice applies: memory and the rolling summary carry the long
 *  arc, and a small verbatim tail keeps the per-tick prefill cheap. */
const RECENT_CAP = 12;
/** Lines kept for the overlay's mini chat. */
const LINE_TAIL = 30;
/** How long a clip request waits on the renderer before giving up. */
const CLIP_TIMEOUT_MS = 12_000;
/** The one surface constant that is genuinely a per-surface tier: backseat
 *  runs at the reactive tier like chat, chess and voice. */
const BACKSEAT_PROACTIVENESS = 1;

/**
 * The tool array for a session, fixed when the session starts (260925 act).
 * control() is on it only for a WINDOW share with the flag on and the helper
 * bundled (controlAvailability). Tools render at the head of the cached
 * prefix, so an array that changed between ticks (say, control() only on
 * user ticks) would make every switch a full cache miss. The share kind
 * cannot change inside a session, so one decision at start holds for every
 * tick kind; whether a call RUNS is decided later, per call (ControlGate).
 */
// 261123: save_clip is on the array only when the player turned Clip That on
// (UserConfig.clip_that, off by default). With it off there is nothing to
// harvest, and a companion offered the tool would promise clips that never
// arrive. Fixed arrays so a session's tool array keeps one identity.
const TOOLS_BASE = [REMEMBER_TOOL];
const TOOLS_WITH_CONTROL = [REMEMBER_TOOL, CONTROL_TOOL];
const TOOLS_BASE_CLIPS = [SAVE_CLIP_TOOL, REMEMBER_TOOL];
const TOOLS_WITH_CONTROL_CLIPS = [SAVE_CLIP_TOOL, REMEMBER_TOOL, CONTROL_TOOL];

/**
 * 260929: a session started from a backseat GAME tile (Roblox) also offers
 * web search, so "how do I get to the second sea" can be answered. The same
 * pair chat uses (webToolsFor): Anthropic's server-side web_search + visit on
 * an Anthropic backend, our search() + visit() elsewhere. Only game sessions:
 * the tool array is fixed per session (it heads the cached prefix) and an
 * ordinary share keeps exactly the array it had. Flip this to false to ship
 * the game tiles without search if it measurably costs lines (see "Attaching
 * TOOLS suppresses speech" in CLAUDE.md).
 */
export const GAME_SESSION_WEB_SEARCH = true;

/** The tool array for one turn of a session. Stable for the session: the
 *  provider kind only changes if the player switches backends mid-share. */
export function sessionTools(
  s: Pick<Session, 'controlOffered' | 'game'> & { clipsOffered?: boolean },
  llmKind: string,
): LlmToolDef[] {
  const base = (
    s.clipsOffered
      ? s.controlOffered
        ? TOOLS_WITH_CONTROL_CLIPS
        : TOOLS_BASE_CLIPS
      : s.controlOffered
        ? TOOLS_WITH_CONTROL
        : TOOLS_BASE
  ) as LlmToolDef[];
  if (!s.game || !GAME_SESSION_WEB_SEARCH) return base;
  return [...base, ...(webToolsFor({ serverWebSearch: llmKind === 'anthropic' }) as LlmToolDef[])];
}

export interface BackseatDeps {
  /** `speech` (260806): set on a voice-mode reply's per-part pushes — prosody
   *  context (prev/more) plus the turn tag the audio queue uses to drop a
   *  superseded turn's unplayed lines (see SpokenLineContext.turn). */
  pushChatMessage: (
    characterId: string,
    message: ChatMessage,
    speech?: SpokenLineContext,
  ) => void;
  pushState: (state: BackseatState) => void;
  pushLine: (characterId: string, line: BackseatLine) => void;
  requestClip: (characterId: string, requestId: string) => void;
  /** True when a voice call is open, so replies are spoken rather than shown. */
  isCallActive?: (characterId: string) => boolean;
  /** Batched log lines into the in-app developer console (LogsBar), same
   *  pipeline as bot/chess/draw logs. */
  pushLog?: (batch: LogBatch) => void;
  /** 261010: warm the TTS connection (voice/tts prewarmTts, self-throttled)
   *  while the model is still writing, so the line's TTS request does not pay
   *  for a cold connection after it. Only called on a voice call. */
  prewarmSpeech?: () => void;
}

interface Session {
  characterId: string;
  /** desktopCapturer source id of the share (260925: the act loop's target). */
  sourceId: string;
  state: BackseatState;
  /** Aborts the in-flight turn, if any. */
  inflight: AbortController | null;
  /** Kind of the in-flight turn, so a user tick knows what it may preempt. */
  inflightKind: BackseatTick['kind'] | null;
  lastSpokeAt: number;
  /** Pending clip harvests, keyed by requestId. */
  clips: Map<string, (b64: string | null) => void>;
  /** Set once a clip has been saved for the current moment, so a model that
   *  calls save_clip on two consecutive ticks about the same play does not
   *  produce two files. Cleared when the companion next stays quiet. */
  clipCooldownUntil: number;
  /** When the last SCREEN-driven remember() was honored (260808). Live, Haiku
   *  filed a memory on nearly every jolt turn — 30 entries in 14 minutes, all
   *  narrating what the screen made the player look like they were doing —
   *  and each write also churned the cached prefix (memory rides the stable
   *  region), so cacheRead sat at 0 all session. The tool description already
   *  asks for person-facts only and is ignored, so the gate is mechanical:
   *  screen ticks honor at most one remember per REMEMBER_COOLDOWN_MS; a
   *  remember on a USER tick is always honored (the player just said
   *  something, which is exactly what memory is for). */
  lastRememberAt: number;
  /**
   * 261103: lines she has said on her own (start, jolt, idle turns) since the
   * player last spoke. Feeds quietExtraMs, which grows the speak gap for
   * screen ticks once nobody has answered for a while. A user tick resets it.
   * Carried over a resumed share (RESUME_WINDOW_MS), which is the same sitting.
   */
  unansweredLines: number;
  /** 261213: when event ticks last produced a line (eventGate.ts cap). */
  eventLineTimes: number[];
  /**
   * Index into the chat history where this session's verbatim window starts.
   *
   * Prompt caching (260801): the obvious `history.slice(-RECENT_CAP)` slides
   * by one every time a line is appended, which changes the FIRST message in
   * the request and therefore invalidates the whole message prefix — a
   * guaranteed cache miss on every line the companion speaks. Holding the
   * start fixed and only re-anchoring once the window has grown to twice
   * RECENT_CAP makes the prefix byte-identical between ticks, which is the
   * only thing a breakpoint can actually exploit. Cost of the re-anchor is one
   * miss per RECENT_CAP lines instead of one per line.
   *
   * -1 until the first turn reads the history length.
   */
  historyAnchor: number;
  /**
   * The half-size copy of the grid the companion was looking at when it last
   * spoke, and when that was (260802). Sent alongside the next grid so the
   * model can tell what has moved on since its own last line.
   *
   * Held here rather than fetched from anywhere because there is nowhere to
   * fetch it from: the chat store has only ever held text, so without this the
   * companion's memory of what it has SEEN is exactly one image deep.
   */
  prevGrid: { data: string; at: number } | null;
  /** Per-session log into the in-app console + a rolling file (backseatLog). */
  log: BackseatLog;
  /** 260925 act: control() is on this session's tool array (see TOOLS_WITH_CONTROL). */
  controlOffered: boolean;
  /** 261123: Clip That was on when the session started (save_clip offered). */
  clipsOffered: boolean;
  /** 261123: the clip rate the player picked, for analytics (null when off). */
  clipFps: number | null;
  /** 261123: clips actually written this session (backseat_ended clips_saved). */
  clipsSaved: number;
  /** 260925 act: the pending "want me to ...?" offer, settled by the player's next line. */
  control: ControlGate;
  /**
   * Credit wall (260926). Until this time screen-driven ticks are dropped: on a
   * spent allowance every one of them 402s, silently, every few seconds. The
   * player's own lines still get a turn (and re-raise the popup), so a top up
   * brings the companion straight back.
   */
  creditWallUntil: number;
  /** The first wall of this session raised the popup and the analytics event. */
  creditWallReported: boolean;
  /**
   * 260929: set when the share was started from a backseat game tile (Roblox):
   * the registry entry plus the picked experience, when there is one. Fixed
   * for the session, so its prompt block never moves the cached prefix.
   */
  game: { def: BackseatGameDef; game: BackseatGameInfo | null } | null;
  /** 261023 (backseat_ended): model turns that failed, and the last one's
   *  error class (surfaceErrorClass). */
  failedTurns: number;
  lastErrorClass: string | null;
  /** 261023: when the companion's first line went out (null = never). */
  firstLineAt: number | null;
  /** 261031 (T278): what the share showed, by window title, for the analytics `game`. */
  watched: WatchedTally;
  /** 261023: ms between this character's previous share ending and this one
   *  starting, when that share had her talking and ended under
   *  RESUME_WINDOW_MS ago. Set = the opening look is a resume, not a hello. */
  resumedAfterMs: number | null;
}

/** How long screen ticks rest after a 402 before one tries again (260926). */
const CREDIT_WALL_BACKOFF_MS = 60_000;

const sessions = new Map<string, Session>();
let deps: BackseatDeps | null = null;

/**
 * 261023: how and when each character's last session ended, so the next
 * backseat_started can say it is a restart (221 of 794 sessions in the 30
 * days to 261023 started within 30 s of the previous one ending, with no way
 * to tell a lost window from a source switch). Kept in memory only.
 */
const lastEnded = new Map<string, { at: number; reason: string; spoke: boolean; unansweredLines?: number }>();
/** A start this soon after an end is reported as a restart. */
const RESTART_WINDOW_MS = 10 * 60_000;
/** A start this soon after a share she spoke in opens without a new hello. */
export const RESUME_WINDOW_MS = 2 * 60_000;

/**
 * 261023: whether a new share resumes the previous one. Only when the previous
 * share had her talking (a share that died before her first line was never a
 * conversation to resume) and ended under RESUME_WINDOW_MS ago. A resumed
 * share that itself ended still counts as spoken, so a flapping window does
 * not greet again on its third start.
 */
export function resumedAfterMs(
  prev: { at: number; spoke: boolean } | undefined,
  now: number,
): number | null {
  if (!prev || !prev.spoke) return null;
  const gap = now - prev.at;
  return gap >= 0 && gap <= RESUME_WINDOW_MS ? gap : null;
}

/**
 * Dev only: keep the most recent grid per kind on disk so a human can check
 * what the models are actually being shown (cell legibility, ordering, JPEG
 * artifacts). Overwrites in place — this is a peephole, not a recording.
 */
async function dumpGridForDev(kind: string, grid: string): Promise<void> {
  try {
    const { app } = await import('electron');
    if (app.isPackaged) return;
    const dir = path.join(app.getPath('userData'), 'backseat-debug');
    await mkdir(dir, { recursive: true });
    const b64 = grid.replace(/^data:image\/\w+;base64,/, '');
    await writeFile(path.join(dir, `grid-${kind}-latest.jpg`), Buffer.from(b64, 'base64'));
  } catch {
    /* debug aid only, never load-bearing */
  }
}

export function initBackseatService(d: BackseatDeps): void {
  deps = d;
}

function requireDeps(): BackseatDeps {
  if (!deps) throw new Error('backseat service not initialized');
  return deps;
}

/** One line to BOTH sinks: the terminal (prefixed) and the session's in-app
 *  console log. Every user-visible diagnostic in this module goes through
 *  here — a line that only reaches the terminal is invisible to anyone
 *  debugging from LogsBar (260728: the in-app console read empty for a whole
 *  session while the terminal had the full story). */
function slog(s: Session, msg: string, warn = false): void {
  (warn ? console.warn : console.log)(`[sei/backseat] ${msg}`);
  s.log.line(msg);
}

export function getBackseatState(characterId: string): BackseatState | null {
  return sessions.get(characterId)?.state ?? null;
}

function push(s: Session): void {
  requireDeps().pushState({ ...s.state, lines: [...s.state.lines] });
}

// ── Lifecycle ─────────────────────────────────────────────────────────────

export async function startBackseat(
  characterId: string,
  sourceId: string,
  sourceName: string,
  mode: BackseatMode,
  gameSel?: BackseatGameSelection,
  /** 261023 (analytics): what started it (BackseatStartTrigger). */
  trigger?: string,
): Promise<BackseatState> {
  // 260926: no session may start across an account switch (scopeBarrier).
  const startGuard = beginSessionStart();
  const existing = sessions.get(characterId);
  const replaced = !!existing && existing.state.phase !== 'ended';
  if (replaced) await endBackseat(characterId, 'replaced');

  // Vision hard gate (china-compat W1): every backseat turn is an image call,
  // so a text-only model (deepseek, qwen-plus, ...) cannot run this surface
  // at all. The renderer gates the entry points too (W9); this is the
  // authoritative backstop. 'unknown' is allowed through on purpose: a wrong
  // refusal silently hides the feature, a wrong allow fails visibly.
  if ((await activeLlmVision()) === 'no') {
    throw new Error(
      'LLM_NO_VISION: the selected model cannot see images, so screen sharing is unavailable. Pick a vision-capable model in Settings.',
    );
  }

  // The game's details were fetched by the pick step, so this is normally a
  // cache hit; resolveGameContext caps a miss so the share never waits long.
  const [character, log, game] = await Promise.all([
    getCharacter(characterId),
    createBackseatLog(characterId, deps?.pushLog ?? (() => {})),
    resolveGameContext(gameSel).catch(() => null),
  ]);
  const control = actFlagFromEnv()
    ? (await import('../computerUse/actSession')).controlAvailability(sourceId)
    : ({ ok: false, why: 'flag_off' } as const);
  // 261123: Clip That (Settings, off by default). Read once: the tool array is
  // fixed for the session, and the renderer reads the same keys at capture.
  let clipThat = false;
  let clipFps: number | null = null;
  try {
    const cfg = await loadConfig();
    clipThat = cfg.clip_that === true;
    clipFps = clipThat ? clipFpsOf(cfg.clip_fps) : null;
  } catch {
    /* off */
  }
  const s: Session = {
    characterId,
    sourceId,
    state: {
      characterId,
      phase: 'watching',
      mode,
      sourceName,
      aiName: character?.name ?? 'Your companion',
      lines: [],
      startedAt: Date.now(),
    },
    inflight: null,
    inflightKind: null,
    lastSpokeAt: 0,
    clips: new Map(),
    clipCooldownUntil: 0,
    lastRememberAt: 0,
    historyAnchor: -1,
    prevGrid: null,
    log,
    controlOffered: control.ok,
    clipsOffered: clipThat,
    clipFps,
    clipsSaved: 0,
    control: new ControlGate(),
    creditWallUntil: 0,
    creditWallReported: false,
    game,
    failedTurns: 0,
    lastErrorClass: null,
    firstLineAt: null,
    resumedAfterMs: resumedAfterMs(lastEnded.get(characterId), Date.now()),
    unansweredLines: 0,
    eventLineTimes: [],
    watched: new WatchedTally(),
  };
  // A resumed share is the same sitting: a player who was not answering
  // before the window came back is still not answering.
  if (s.resumedAfterMs !== null) s.unansweredLines = lastEnded.get(characterId)?.unansweredLines ?? 0;
  s.watched.note(sourceName);
  if (!startGuard.stillValid()) {
    void log.close().catch(() => {});
    throw accountSwitchingError();
  }
  sessions.set(characterId, s);
  slog(s, `session start: mode=${mode}, source="${sourceName}"`);
  if (game) {
    slog(
      s,
      `game: ${game.def.id}` +
        (game.game
          ? ` "${game.game.name}" (universe ${game.game.universeId})`
          : gameSel?.universeId
            ? ` (universe ${gameSel.universeId}, details unavailable)`
            : ' (no specific game)'),
    );
  }
  if (actFlagFromEnv()) slog(s, control.ok ? 'control: offered (window share)' : `control: not offered (${control.why})`);
  // 260803: main no longer opens a window here. The renderer starts capture
  // itself right after this resolves (useBackseatStore.share), which is what
  // lets the share be a call control rather than a launch.
  push(s);

  void (async () => {
    const { app } = await import('electron');
    if (!app.isPackaged) {
      slog(s, `dev grid dumps: ${path.join(app.getPath('userData'), 'backseat-debug')}`);
    }
  })().catch(() => {});

  // 261023: a start close behind the previous end is a restart; say so, and
  // why the previous one ended, so restarts can be split by cause.
  const prevEnd = lastEnded.get(characterId);
  const sincePrevEndMs = prevEnd ? Date.now() - prevEnd.at : null;
  const restart =
    prevEnd && sincePrevEndMs !== null && sincePrevEndMs <= RESTART_WINDOW_MS
      ? { since_prev_end_ms: sincePrevEndMs, prev_end_reason: prevEnd.reason }
      : {};
  void (async () => {
    try {
      const { capture } = await loadAnalytics();
      capture('backseat_started', {
        character_id: characterId,
        mode,
        ...(trigger ? { trigger } : {}),
        replaced_live: replaced,
        ...restart,
        source_kind: sourceId.startsWith('screen:') ? 'screen' : 'window',
        // 261123: Clip That setting, shape only.
        clip_that: s.clipsOffered,
        ...(s.clipFps !== null ? { clip_fps: s.clipFps } : {}),
        // 260929: which backseat game tile started it, if any. Shape only:
        // the id, never the game's name. 261031: otherwise the game the
        // shared window's title names, from a closed list (watchedGame.ts).
        ...watchedProps(game?.def.id ?? null, classifyWatched(sourceName)),
        ...(game ? { has_specific_game: !!gameSel?.universeId } : {}),
      });
    } catch {
      /* analytics is never load-bearing */
    }
  })();

  return s.state;
}

export function setBackseatPaused(characterId: string, paused: boolean): void {
  const s = sessions.get(characterId);
  if (!s || s.state.phase === 'ended') return;
  s.state.phase = paused ? 'paused' : 'watching';
  // Pausing aborts whatever was mid-thought. The player pressed pause because
  // they stopped wanting commentary, and a line that lands two seconds later
  // is exactly the thing they were trying to stop.
  if (paused) {
    s.inflight?.abort();
    s.inflight = null;
    s.inflightKind = null;
    // An open "want me to ...?" does not survive a pause: the next line after
    // unpausing is not an answer to it.
    s.control.clear();
  }
  push(s);
}

/**
 * End one session: analytics (backseat_ended, duration_ms), the play row and
 * the fold. `reason` is analytics only (261023: always set, see
 * shared/callEndReasons.ts; main's own are 'replaced', 'app_quit',
 * 'account_switch', 'window_closed', 'renderer_gone', 'renderer_reload').
 * Tracked by the scope write barrier so an account switch waits for the row
 * before it moves the scope.
 */
/**
 * `opts.playerEnded` (261011): the player pressed End. Only that path runs the
 * player-end "next time" check (playerEndNextStep.ts); a restart, an account
 * switch or a renderer death is not the player leaving.
 */
export function endBackseat(
  characterId: string,
  reason = 'unspecified',
  /** `extraProps` (261123): validated shape-only props for backseat_ended,
   *  e.g. how a capture start failed (normalizeCaptureFailDetail). */
  opts: { playerEnded?: boolean; extraProps?: Record<string, string> } = {},
): Promise<void> {
  return trackScopedWrite(endBackseatSession(characterId, reason, opts));
}

async function endBackseatSession(
  characterId: string,
  reason: string,
  opts: { playerEnded?: boolean; extraProps?: Record<string, string> } = {},
): Promise<void> {
  const s = sessions.get(characterId);
  if (!s || s.state.phase === 'ended') return;
  s.inflight?.abort();
  s.inflight = null;
  s.state.phase = 'ended';
  s.control.clear();
  if (actFlagFromEnv()) {
    const { stopAct } = await import('../computerUse/actSession');
    stopAct(characterId);
  }
  const durationMs = Date.now() - s.state.startedAt;
  const lineCount = s.state.lines.length;
  // Unresolved clip harvests would otherwise keep their promises alive.
  for (const resolve of s.clips.values()) resolve(null);
  s.clips.clear();
  push(s);
  sessions.delete(characterId);
  lastEnded.set(characterId, {
    at: Date.now(),
    reason,
    spoke: s.firstLineAt !== null || s.resumedAfterMs !== null,
    unansweredLines: s.unansweredLines,
  });
  slog(
    s,
    `session end (${reason}): ${Math.round(durationMs / 1000)}s, ${lineCount} line(s) said` +
      (s.failedTurns ? `, ${s.failedTurns} failed turn(s)` : ''),
  );
  try {
    const { stopAudioTap } = await import('./audioTap');
    stopAudioTap();
  } catch {
    /* tap never ran */
  }
  void (async () => {
    try {
      const { capture } = await loadAnalytics();
      // duration_ms is the load-bearing key name: the analytics dashboard sums
      // playtime across every event in SESSION_EVENTS by that field.
      capture('backseat_ended', {
        character_id: characterId,
        duration_ms: durationMs,
        mode: s.state.mode,
        lines: lineCount,
        ...watchedProps(s.game?.def.id ?? null, s.watched.top()),
        reason,
        // 261023: what the session was like, by shape: how long the first
        // line took (absent when there was none) and how many turns failed.
        ...(s.firstLineAt !== null ? { first_line_ms: s.firstLineAt - s.state.startedAt } : {}),
        failed_turns: s.failedTurns,
        clip_that: s.clipsOffered,
        ...(s.clipFps !== null ? { clip_fps: s.clipFps } : {}),
        clips_saved: s.clipsSaved,
        ...(s.lastErrorClass ? { last_error_class: s.lastErrorClass } : {}),
        ...(opts.extraProps ?? {}),
      });
    } catch {
      /* analytics is never load-bearing */
    }
  })();

  // 261011: the player ended it, so there is no goodbye turn to carry a plan
  // for next time. One small background check decides if there is one. It
  // never delays this teardown and swallows its own errors.
  if (opts.playerEnded) {
    const playerLines = s.state.lines.filter((l) => l.who === 'player').length;
    void startPlayerEndNextStep({
      characterId,
      surface: 'backseat',
      ...(s.game ? { game: s.game.def.id } : {}),
      activity: s.game ? `watching the player play ${s.game.def.name}` : "watching the player's screen",
      durationMs,
      lines: s.state.lines.slice(-16).map((l) => ({ who: l.who === 'player' ? 'player' : 'you', text: l.text })),
      playerLines,
    }).catch(() => {});
  } else {
    // 261107 (O2 reach): a share that ended any other way runs no check; say so.
    reportNextStepNotRun({
      characterId,
      surface: 'backseat',
      ...(s.game ? { game: s.game.def.id } : {}),
      outcome: 'not_covered',
      endReason: reason,
      durationMs,
    });
  }

  // Continuity, OUT/short-term: one play row so the session exists in the
  // rolling summary, then the fold. Without this the companion watches an hour
  // of someone's game and afterwards has no idea it happened.
  try {
    // One shape for every game surface (src/main/chat/playSummary.ts). The
    // window name is deliberately dropped with the rest of the detail; what
    // survives is that the two of them spent the time together.
    const character = await getCharacter(characterId);
    // 260929: a session from a game tile remembers the GAME ("played Roblox"),
    // which is what the two of them did; "Backseat" is only how.
    const played = s.game?.def.name ?? 'Backseat';
    const row: ChatMessage = {
      id: randomUUID(),
      role: 'system',
      ts: Date.now(),
      text: playSummaryText(
        character?.name ?? 'your companion',
        played,
        durationMs,
        // The row is PERSISTED transcript content, so it is written in the
        // language the two of them talk in, not the current UI language.
        // playSummaryText only has a zh wording; every other language falls
        // back to the English sentence, same as Draw!.
        companionLanguageFor(character ?? {}, await loadConfig()).language === 'zh'
          ? 'zh'
          : undefined,
      ),
      event: { kind: 'play', game: played, durationMs },
    };
    await chatStore.appendMessage(characterId, row);
    requireDeps().pushChatMessage(characterId, row);
    if (character) void foldIfDue(characterId, character.persona.expanded).catch(() => {});
  } catch (err) {
    slog(s, `play row failed: ${(err as Error).message}`, true);
  }
  void s.log.close().catch(() => {});
}

/**
 * The player started talking over a line that is still generating (260804).
 *
 * Without this the barge-in only silences what has already been synthesised:
 * the turn behind it keeps running and its line arrives a second later, which
 * is the companion finishing the sentence the player interrupted. The abort is
 * enough on its own — runTurn checks `s.inflight !== ctrl` after the call and
 * returns without speaking or persisting.
 *
 * Deliberately NOT a phase change. The session stays live and the next tick,
 * which is almost always the player's own words, runs normally.
 */
export function interruptBackseat(characterId: string): void {
  const s = sessions.get(characterId);
  if (!s) return;
  // 260925 act: a barge-in also withdraws a "want me to ...?" offer. The
  // player talked over the companion, so there is no telling how much of the
  // offer they heard, and their words are not an answer to it.
  if (s.control.dropOffer()) slog(s, 'control offer withdrawn: the player talked over the companion');
  if (!s.inflight) return;
  slog(s, `${s.inflightKind ?? 'idle'} turn aborted: the player started talking`);
  s.inflight.abort();
  s.inflight = null;
  s.inflightKind = null;
}

/**
 * 260925 act: the renderer's report on a control offer line (SpokenLineContext
 * .confirmId): it played to its end, or it was cut off (barge-in, a newer
 * turn superseding it, a TTS failure). Only a line heard in full makes the
 * offer answerable; see ControlGate.heard.
 */
export function backseatLineHeard(characterId: string, confirmId: string, completed: boolean): void {
  const s = sessions.get(characterId);
  if (!s || s.state.phase === 'ended') return;
  const r = s.control.heard(confirmId, completed);
  slog(s, `control offer ${confirmId}: ${completed ? 'played' : 'cut off'} -> ${r}`);
}

/**
 * End every session for an account switch (260926) and wait for their rows.
 * The renderer stops its capture on app:scope-ending; this is main's half.
 */
export async function endAllBackseat(reason: string): Promise<void> {
  await Promise.all([...sessions.keys()].map((id) => endBackseat(id, reason).catch(() => {})));
}

/** Drop every session (renderer death/reload — capture cannot outlive it). */
export function clearAllBackseat(reason = 'renderer_gone'): void {
  for (const id of [...sessions.keys()]) void endBackseat(id, reason).catch(() => {});
}

// ── Clips ─────────────────────────────────────────────────────────────────

/** Answer to a backseat:clip-request. `b64` is null when capture could not
 *  produce a segment. */
export function receiveClip(characterId: string, requestId: string, b64: string | null): void {
  const s = sessions.get(characterId);
  const resolve = s?.clips.get(requestId);
  if (!resolve) return;
  s!.clips.delete(requestId);
  resolve(b64);
}

async function harvestClip(s: Session): Promise<string | null> {
  const requestId = randomUUID();
  const got = new Promise<string | null>((resolve) => {
    s.clips.set(requestId, resolve);
    setTimeout(() => {
      if (s.clips.delete(requestId)) resolve(null);
    }, CLIP_TIMEOUT_MS);
  });
  requireDeps().requestClip(s.characterId, requestId);
  const b64 = await got;
  if (!b64) return null;
  try {
    const dir = path.join(paths.profileRoot(), 'clips', s.characterId);
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.webm`);
    await writeFile(file, Buffer.from(b64, 'base64'));
    return file;
  } catch (err) {
    slog(s, `clip write failed: ${(err as Error).message}`, true);
    return null;
  }
}

// ── Turn runner ───────────────────────────────────────────────────────────

async function readMemoryTail(characterId: string): Promise<string> {
  try {
    const raw = await readFile(path.join(paths.memoryDir(characterId), 'MEMORY.md'), 'utf8');
    return withoutForgetNote(
      humanizeMemoryStamps(raw.length <= MEMORY_BUDGET_BYTES ? raw : raw.slice(-MEMORY_BUDGET_BYTES)),
    );
  } catch {
    return '';
  }
}

/** Screen-driven remember() throttle — see Session.lastRememberAt. */
const REMEMBER_COOLDOWN_MS = 180_000;

/**
 * Continuity, OUT/long-term: remember() writes to the same per-character
 * MEMORY.md that chat, voice, chess and the bot all share. Honored inline
 * because a backseat tick is a single-shot call with no tool loop, and an
 * un-honored tool call is a silently dropped write.
 *
 * Throttled (260808) unless `fromUserTick`: a screen tick may land at most
 * one memory per REMEMBER_COOLDOWN_MS. A memory prompted by something the
 * PLAYER said is always written — dropping those is how a correction gets
 * forgotten. The live failure this gates: per-turn screen narration filed as
 * memory ("he's editing captions frame by frame"), which the next turn then
 * read back as established fact and re-confirmed — a feedback loop the
 * player's corrections could not outweigh, at 30 entries in 14 minutes.
 */
async function honorRemember(
  s: Session,
  content: Anthropic.Messages.ContentBlock[],
  fromUserTick: boolean,
  cutOff = false,
): Promise<void> {
  for (const b of content) {
    if (b.type !== 'tool_use' || b.name !== 'remember') continue;
    const text = String((b.input as { text?: string })?.text ?? '').trim();
    if (!text) continue;
    // 261010: a look is capped at a few dozen tokens (backseatMaxTokens), so a
    // remember() written after the line can be cut off mid-input. The last
    // block of a max_tokens stop is the one that was cut; saving it would
    // write half a sentence into MEMORY.md.
    if (cutOff && b === content[content.length - 1]) {
      slog(s, `remember() cut off at max_tokens, not saved ("${text.slice(0, 60)}")`);
      continue;
    }
    if (!fromUserTick && Date.now() - s.lastRememberAt < REMEMBER_COOLDOWN_MS) {
      slog(s, `remember() throttled ("${text.slice(0, 60)}")`);
      continue;
    }
    try {
      await appendMemory(path.join(paths.memoryDir(s.characterId), 'MEMORY.md'), text, undefined, { section: 'app' });
      s.lastRememberAt = Date.now();
    } catch (err) {
      slog(s, `remember() failed: ${(err as Error).message}`, true);
    }
  }
}

/**
 * Run one tick. Resolves once its turn is over, with what happened
 * (261023: the IPC handler hands this back for the opening look only, so the
 * renderer can take a failed or empty one again; see shouldRetryOpening).
 */
export async function handleTick(tick: BackseatTick): Promise<BackseatTickOutcome> {
  const s = sessions.get(tick.characterId);
  if (!s) return 'dropped';
  if (s.state.phase === 'ended') return 'dropped';
  // 261031: every tick's window title counts toward what the session showed,
  // even one dropped below (the title is what was on screen either way).
  if (s.state.phase !== 'paused') s.watched.note(tick.shareLabel);
  // Paused holds everything, including user ticks: the overlay's chat input is
  // disabled while paused, so a user tick arriving here is a race with the
  // button, and honoring it would speak right after the player asked for quiet.
  if (s.state.phase === 'paused') return 'dropped';

  const isUser = tick.kind === 'user';
  const label = tick.kind + (tick.joltReason ? `:${tick.joltReason}` : '');
  // 261103: the player spoke, so the run of lines nobody answered is over.
  if (isUser) s.unansweredLines = 0;

  // 260925 act spike: while the companion is driving (control()), jolts and
  // idle looks are dropped (the livelock lesson: nothing may preempt the act
  // loop). The player's own lines still get a normal turn below, so the
  // companion can talk while it drives.
  const acting = actFlagFromEnv() && (await import('../computerUse/actSession')).isActing(s.characterId);
  if (acting && !isUser) {
    slog(s, `tick ${label} dropped (acting)`);
    return 'dropped';
  }

  if (!isUser && Date.now() < s.creditWallUntil) {
    slog(s, `tick ${label} dropped (credit wall)`);
    return 'credit_wall';
  }

  // Being talked to always earns an answer, so a user tick skips the speak-gap
  // floor. Everything else respects it: two lines about the same six seconds
  // is worse than one. 261103: the floor grows while nobody answers her
  // (quietExtraMs); the renderer already pushed its idle look back by the
  // same amount. 261213: event ticks (a loud moment, a HUD event, a hard cut)
  // wait only the base gap and are capped per minute instead (eventGate.ts).
  const gap = speakGapVerdict(tick, Date.now(), s.lastSpokeAt, s.unansweredLines, s.eventLineTimes);
  if (!gap.ok) {
    slog(s, `tick ${label} dropped (${gap.why})`);
    return 'dropped';
  }

  if (s.inflight) {
    const running = s.inflightKind ?? 'idle';
    // 261204: a newer player line also takes over from an older one still
    // being answered. It used to be dropped as "equal priority", unsaved and
    // unanswered, which is how a sentence the mic split at a pause ("so..."
    // then "what do I do here") got an answer to its first half only. The
    // older line is already in the transcript, so the new turn reads both.
    const newerUserLine = isUser && running === 'user';
    if (!newerUserLine && PRIORITY[tick.kind] <= PRIORITY[running]) {
      slog(s, `tick ${label} dropped (${running} turn in flight)`);
      return 'dropped';
    }
    slog(s, `tick ${label} preempts in-flight ${running} turn`);
    s.inflight.abort();
    s.inflight = null;
    s.inflightKind = null;
  }
  slog(s, `tick ${label} -> turn`);
  void dumpGridForDev(tick.kind, tick.grid);

  // Claim the turn NOW, before the turn's own awaits (261010). It used to come
  // after the player's line was persisted and the act/control checks ran, so
  // a jolt that landed during those awaits saw no turn in flight and started
  // a second one: a paid call that the user turn then discarded, or, when
  // the jolt's call won the race, a screen line spoken ahead of the answer
  // (4 of 18 runs in the 261009 live replay). Everything below runs under
  // this claim, so a lower tick is dropped and a higher one preempts it.
  const ctrl = new AbortController();
  s.inflight = ctrl;
  s.inflightKind = tick.kind;
  // 261010: the line will be spoken about 1.5 s from now; warm TTS meanwhile.
  if (requireDeps().isCallActive?.(s.characterId) === true) requireDeps().prewarmSpeech?.();
  const spokeBefore = s.lastSpokeAt;
  try {
    await prepareAndRunTurn(s, tick, ctrl, { isUser, label, acting });
    if (s.lastSpokeAt !== spokeBefore) {
      if (isEventTick(tick)) s.eventLineTimes = [...pruneEventLines(s.eventLineTimes, Date.now()), Date.now()];
      return 'spoke';
    }
    return ctrl.signal.aborted || s.inflight !== ctrl ? 'aborted' : 'silent';
  } catch (err) {
    const e = err as { name?: string; message?: string };
    if (e?.name === 'AbortError' || /abort/i.test(e?.message ?? '')) return 'aborted';
    slog(s, `turn failed: ${e?.message}`, true);
    s.failedTurns += 1;
    // Analytics (260828): genuine backseat turn failure (aborts excluded
    // above). Shape only, never the message.
    void (async () => {
      try {
        const { captureSurfaceError, surfaceErrorClass } = await loadAnalytics();
        s.lastErrorClass = surfaceErrorClass(err);
        captureSurfaceError('backseat', `turn_${s.lastErrorClass}`, s.characterId);
      } catch { /* analytics is never load-bearing */ }
    })();
    void onCreditWall(s, err, isUser);
    return classifyUsageLimit(err) === 'depleted' ? 'credit_wall' : 'failed';
  } finally {
    if (s.inflight === ctrl) {
      s.inflight = null;
      s.inflightKind = null;
    }
  }
}

/**
 * The part of handleTick that runs under the turn claim: persist the player's
 * line, settle a pending control offer, then run the model turn. Split out so
 * the claim and its release wrap every await in one try/finally.
 */
async function prepareAndRunTurn(
  s: Session,
  tick: BackseatTick,
  ctrl: AbortController,
  t: { isUser: boolean; label: string; acting: boolean },
): Promise<void> {
  const { isUser, label, acting } = t;

  // The player's typed line is real conversation: persist it to the shared
  // chat thread (so the main window shows it and the NEXT turn's history has
  // the player's side), and echo it into the overlay's mini chat. Without this
  // the transcript read like the companion talking to itself (260728 live).
  //
  // The row is voice-flagged on a call, exactly as the companion's own reply
  // below is. That was missing, and it became visible the moment user turns
  // started routing through here: a spoken utterance is transcribed, so a chat
  // row is a CAPTION of something already said aloud, and the thread filled
  // with the player's own half of the call (reported live). `voice` is
  // the existing answer to that (see ChatMessage.voice): the row is still
  // persisted, and the model still reads it as history, it is only hidden from
  // the transcript, which shows the "You and X called for Y" summary instead.
  //
  // 261124: a TYPED line (no `mic`, sent from the chat composer) is not a
  // caption, so it also carries `typed` and stays visible. Its id is the
  // renderer's optimistic bubble's. Her answer is spoken and stays hidden
  // (product call (261124)).
  if (isUser && tick.text) {
    const onCall = requireDeps().isCallActive?.(s.characterId) === true;
    const typed = !tick.mic;
    const msg: ChatMessage = {
      id: typed && tick.lineId ? tick.lineId : randomUUID(),
      role: 'user',
      text: tick.text,
      ts: Date.now(),
      ...(onCall ? { voice: true } : {}),
      ...(onCall && typed ? { typed: true } : {}),
    };
    try {
      await chatStore.appendMessage(s.characterId, msg);
    } catch (err) {
      slog(s, `player line persist failed: ${(err as Error).message}`, true);
    }
    const d = requireDeps();
    d.pushChatMessage(s.characterId, msg);
    const line: BackseatLine = { id: msg.id, text: msg.text, at: msg.ts, who: 'player' };
    s.state.lines.push(line);
    while (s.state.lines.length > LINE_TAIL) s.state.lines.shift();
    d.pushLine(s.characterId, line);
  }

  const notes: string[] = [];
  // 260925 act: the player's line settles a pending "want me to ...?" offer
  // (controlPolicy). Only a bare yes, and only this next line, starts it. A
  // spoken yes too close to a companion's voice is asked again instead.
  let confirmedThisTurn = false;
  let reoffer: { line: string; id: string } | undefined;
  if (isUser && s.controlOffered) {
    const r = s.control.onUserLine(tick.text, tick.mic);
    if (r.kind !== 'none') slog(s, `control offer "${r.goal.slice(0, 120)}": ${r.kind}`);
    if (r.kind === 'affirmed') {
      confirmedThisTurn = true;
      void beginControl(s, r.goal, { origin: 'confirmed' });
      notes.push(
        `[System note, not the player speaking: you offered to "${r.goal}" and they said yes, so it is starting now in the background. Do not call control for it again.]`,
      );
    } else if (r.kind === 'unsure') {
      reoffer = s.control.offer(r.goal);
      notes.push(
        `[System note, not the player speaking: you offered to "${r.goal}". A yes came in while a voice was still playing, so it may not have been them.` +
          ` Nothing was started. The offer is asked again after your line; do not call control for it.]`,
      );
    } else if (r.kind === 'declined') {
      notes.push(`[System note, not the player speaking: you offered to "${r.goal}" and they did not say yes, so it was not done.]`);
    }
  }
  if (acting && isUser) {
    const { actPlayerLine, actingGoal } = await import('../computerUse/actSession');
    const goal = actingGoal(s.characterId);
    const r = actPlayerLine(s.characterId, tick.text ?? '');
    slog(s, `tick ${label} -> act ${r}`);
    // A stop word stopped the run mechanically; the completion event turn
    // is the reply, so this line does not get a second one.
    if (r === 'stopped') return;
    notes.push(
      `[System note, not the player speaking: you are controlling their computer right now for "${goal ?? ''}", and it keeps running while you talk.` +
      ` Their line is also passed to it. Call control again only if they want something different done.]`,
    );
  }
  const extraNote = notes.length ? notes.join('\n\n') : undefined;

  // A barge-in or a higher tick may have taken the turn during the awaits
  // above; the player's line is persisted either way, so the turn that won
  // reads it from history.
  if (ctrl.signal.aborted || s.inflight !== ctrl) return;
  await runTurn(s, tick, ctrl, { extraNote, confirmedThisTurn, offer: reoffer });
}

/**
 * A turn failed: if it was the credit wall, rest the screen ticks, raise the
 * usage-limit popup (the first time this session, and again whenever the
 * player spoke into the wall), and report the degrade once (260926). Before
 * this the 402s were silent: the companion just stopped talking mid-share.
 */
async function onCreditWall(s: Session, err: unknown, fromUser: boolean): Promise<void> {
  if (classifyUsageLimit(err) !== 'depleted') return;
  s.creditWallUntil = Date.now() + CREDIT_WALL_BACKOFF_MS;
  if (s.creditWallReported && !fromUser) return;
  const reason = await raiseUsageLimitPopup(err, 'backseat', s.characterId);
  if (reason !== 'depleted' || s.creditWallReported) return;
  s.creditWallReported = true;
  slog(s, 'credit wall: screen ticks rest, the player can still talk');
  try {
    const { capture } = await loadAnalytics();
    capture('credit_wall_degraded', {
      surface: 'backseat',
      character_id: s.characterId,
      mode: 'screen_ticks_paused',
    });
  } catch { /* analytics is never load-bearing */ }
}

/**
 * 260929: the bounded web follow-up for a game session, modelled on chat's
 * followUpWebTools. Backseat turns are single-shot, so a client search()/
 * visit() the model asked for, or a server-side search that stopped with
 * pause_turn, gets ONE more call with the results and no further lookups
 * (a follow-up that asks for another is not honored). Any other tool_use in
 * the first response (remember, save_clip, control) gets a plain "ok" result
 * so the request is well-formed, and stays in the returned content so the
 * caller still honors it. The first response's text is the line before the
 * lookup ("let me check"): it goes to `onLead` BEFORE the lookup runs, so the
 * player hears it during the wait, and the returned content leaves it out so
 * it is not spoken twice. Everything else returns `res` as is.
 */
async function followUpWebLookup(p: {
  s: Session;
  llm: LlmProvider;
  system: ReturnType<typeof buildSystemBlocks>;
  tools: LlmToolDef[];
  messages: LlmMessage[];
  res: LlmResult;
  ctrl: AbortController;
  /** Speak the first response's text now, before the client lookup runs. */
  onLead: (text: string) => void;
}): Promise<LlmResult> {
  const { res, s } = p;
  const webUses = res.content.filter(
    (b): b is Anthropic.Messages.ToolUseBlock => b.type === 'tool_use' && isWebTool(b.name),
  );
  const paused = res.stopReason === 'pause_turn';
  if (!webUses.length && !paused) return res;
  const messages: LlmMessage[] = [...p.messages, { role: 'assistant', content: res.content }];
  if (webUses.length) {
    const leadText = replyTextOf(res.content, '\n');
    if (leadText) p.onLead(leadText);
    const ws = getChatWebSession(s.characterId, resolveWebSearchSettings(await loadConfig()));
    ws.beginTurn();
    const results: Anthropic.Messages.ToolResultBlockParam[] = [];
    for (const b of res.content) {
      if (b.type !== 'tool_use') continue;
      if (!isWebTool(b.name)) {
        results.push({ type: 'tool_result', tool_use_id: b.id, content: 'ok' });
        continue;
      }
      try {
        const r = await ws.runTool(b.name, (b.input ?? {}) as Record<string, unknown>, { signal: p.ctrl.signal });
        results.push({ type: 'tool_result', tool_use_id: b.id, content: r.content, ...(r.is_error ? { is_error: true } : {}) });
        slog(s, `${b.name}: ${r.is_error ? 'error' : `${r.content.length} chars`}`);
      } catch (err) {
        if (p.ctrl.signal.aborted) throw err;
        slog(s, `${b.name} failed: ${(err as Error).message}`, true);
        results.push({
          type: 'tool_result',
          tool_use_id: b.id,
          content: `${b.name} failed. Tell the player you could not look it up right now.`,
          is_error: true,
        });
      }
    }
    messages.push({ role: 'user', content: results });
  } else {
    slog(s, 'web search paused the turn; resuming once');
  }
  const next = await p.llm.call({
    maxTokens: 400,
    system: p.system,
    tools: p.tools,
    messages,
    timeoutMs: CHAT_TIMEOUT_MS,
    signal: p.ctrl.signal,
  });
  // Client lookup: the first response's text was already spoken through
  // onLead, so only its non-web tool calls stay (the caller still honors
  // them). A resumed server search keeps the whole first response: its text
  // before the search was spoken while streaming, and runTurn skips exactly
  // that part (textAfterLead).
  const first = webUses.length
    ? res.content.filter((b) => b.type === 'tool_use' && !isWebTool(b.name))
    : res.content;
  const content = mergeFollowUpContent(first, next.content) as typeof next.content;
  return { ...next, content, text: replyTextOf(content, '\n') };
}

/**
 * The text still to speak once the response is complete (261003b). When the
 * line written before a server-side search was already spoken during the
 * stream, the rest starts at that search; otherwise it is all of it.
 */
function textAfterLead(content: LlmResult['content'], leadSpoken: boolean): string {
  const at = leadSpoken ? content.findIndex((b) => b.type === 'server_tool_use') : -1;
  return replyTextOf(at >= 0 ? content.slice(at) : content, '\n');
}

async function runTurn(
  s: Session,
  tick: BackseatTick,
  ctrl: AbortController,
  opts: {
    extraNote?: string;
    noteOverride?: string;
    confirmedThisTurn?: boolean;
    /** An offer to (re-)ask after this turn's line (ControlGate.offer). */
    offer?: { line: string; id: string };
  } = {},
): Promise<void> {
  const character = await getCharacter(s.characterId);
  if (!character) return;
  const config = await loadConfig();
  const [{ summary, history }, memory, knowledge] = await Promise.all([
    readChatContext(s.characterId),
    readMemoryTail(s.characterId),
    readKnowledgeForPrompt(s.characterId).catch(() => ''),
  ]);

  const voiceCall = requireDeps().isCallActive?.(s.characterId) === true;
  const llm = await buildLlmProvider();
  const tools = sessionTools(s, llm.kind);
  const system = buildSystemBlocks({
    persona: character.persona,
    name: character.name,
    preferredName: config.preferred_name ?? '',
    proactiveness: BACKSEAT_PROACTIVENESS,
    punctuation:
      character.metadata?.punctuation === 'deliberate' ? 'deliberate' : 'casual',
    memory,
    summary,
    knowledge,
    openWorldDetected: false,
    inGame: false,
    voiceCall,
    // 261010: a look always gets a line, so the call's (silence) option is
    // not offered here (runTurn still logs one if it comes back anyway).
    allowSilence: false,
    // 261010: the reply text is the line; there is no say() tool here.
    voiceSpeech: 'text',
    // A character pinned to a language speaks it on EVERY surface, so this
    // reads the pin first and falls back to the auto-detected conversation
    // language, the same as chat, voice, chess and Draw!.
    ...(() => {
      // 261116: the player's language by default (companionLanguage).
      const lang = companionLanguageFor(character, config);
      return { language: lang.language, adoptedLanguage: lang.adopted };
    })(),
    // 261010: the notes are about the player's real life, not the screen.
    memoryNote: BACKSEAT_MEMORY_NOTE,
    // 261102: the minute clock rides after the last breakpoint, at the end
    // of the look note (clockTailNote below), the same move calls made on
    // 261024. In the status block, every minute rollover changed a cached
    // block and re-wrote the whole transcript below it to cache; looks land
    // 12-60 s apart, so that was roughly one look in five.
    clockInTail: true,
    // The whole-session contract rides inside the cached region, so the grid
    // explanation and the register are written once and read every tick.
    // 260929: a game tile's block (knowledge + the picked experience) rides
    // with it; fixed for the session, so it never moves the prefix.
    extraStable: s.game
      ? `${BACKSEAT_CONTRACT}\n\n${renderBackseatGameBlock(s.game.def, s.game.game, {
          canSearch: tools.some((t) => isWebTool(t.name) || t.name === 'web_search'),
        })}`
      : BACKSEAT_CONTRACT,
  } as Parameters<typeof buildSystemBlocks>[0]);

  // Verbatim window, anchored rather than sliding (see Session.historyAnchor).
  // A sliding tail changes messages[0] every time a line lands, which throws
  // away the entire message-prefix cache; re-anchoring only when the window has
  // doubled costs one miss per RECENT_CAP lines instead of one per line.
  if (s.historyAnchor < 0 || history.length - s.historyAnchor > RECENT_CAP * 2) {
    s.historyAnchor = Math.max(0, history.length - RECENT_CAP);
  }
  // On a user tick the player's line was just persisted (handleTick), so it is
  // also the tail of `history`; drop that copy — the canonical one goes inline
  // below with the grid attached, and the model must not read it twice.
  let recent = history.slice(s.historyAnchor);
  if (tick.kind === 'user' && tick.text) {
    const last = recent[recent.length - 1];
    if (last && last.role === 'user' && last.text === tick.text) recent = recent.slice(0, -1);
  }
  // appendOnly (261102): each row is its own text block, so appending the
  // line this tick produces leaves the block the breakpoint below sits on
  // byte-identical next tick. Merged into one growing string (the companion
  // speaks on every look, so her lines run together into one assistant
  // message), that block changed every tick and the transcript was re-written
  // to cache on every look without ever being read back (see toMessages).
  const messages = toMessages(recent, { appendOnly: true });
  // Prompt caching (260801), and the reason this is NOT markLastMessageCached.
  // buildSystemBlocks already spent three of Anthropic's four breakpoints. The
  // fourth belongs HERE, at the end of the history, not on the message below:
  // that message carries a fresh ~1548-token grid and a note unique to this
  // tick, so a breakpoint on it writes ~1600 tokens at the 1.25x write
  // multiplier every single tick and can never read one of them back. Marking
  // the history instead makes system + transcript a cache READ per tick and
  // leaves the image as plain input, written nowhere.
  markMessageCached(messages, messages.length - 1);

  // The player's own line is a real user message; a gate/jolt tick is not, so
  // it is framed as a system note. Either way the grid is attached to the same
  // turn, and images go BEFORE text (Anthropic's documented ordering).
  // The previous grid, when there is a usable one. It goes FIRST, so the model
  // reads the old picture and then the new one in that order, and it sits after
  // the cache breakpoint as plain input: moving it above the breakpoint would
  // change the message array's shape every tick and invalidate the entire
  // prefix to save 396 tokens.
  const prevAge = s.prevGrid ? Date.now() - s.prevGrid.at : Infinity;
  const prev = prevAge <= PREV_GRID_MAX_AGE_MS ? s.prevGrid : null;

  const baseNote = opts.noteOverride ?? tickNote({
    kind: tick.kind,
    joltReason: tick.joltReason,
    sinceSwitchS: tick.sinceSwitchS,
    fastSwitch: tick.fastSwitch,
    secondsSinceLastLine: s.lastSpokeAt ? (Date.now() - s.lastSpokeAt) / 1000 : null,
    sourceName: s.state.sourceName,
    transcript: tick.transcript,
    shareLabel: tick.shareLabel,
    frameAges: tick.frameAges,
    ...(tick.kind === 'user' && tick.gridNow ? { nowImage: true } : {}),
    secondsSincePrevGrid: prev ? prevAge / 1000 : undefined,
    recentOpeners: recentOpeners(history.filter((m) => m.role === 'companion').map((m) => m.text)),
    ...(tick.kind === 'start' && s.resumedAfterMs !== null ? { resumedAfterS: s.resumedAfterMs / 1000 } : {}),
  });
  const note = opts.extraNote ? `${baseNote}\n\n${opts.extraNote}` : baseNote;
  const strip = (d: string): string => d.replace(/^data:image\/\w+;base64,/, '');
  const image = (data: string): unknown => ({
    type: 'image',
    source: { type: 'base64', media_type: 'image/jpeg', data },
  });
  const nowImage = tick.kind === 'user' && tick.gridNow ? tick.gridNow : null;
  const content: unknown[] = [
    ...(prev ? [image(strip(prev.data))] : []),
    image(strip(tick.grid)),
    ...(nowImage ? [{ type: 'text', text: 'Their screen right now:' }, image(strip(nowImage))] : []),
    {
      type: 'text',
      text: `${tick.kind === 'user' ? `${note}\n\n${tick.text ?? ''}` : note}\n${clockTailNote()}`,
    },
  ];
  messages.push({ role: 'user', content: content as never });

  // 261003b: the line the model writes before a lookup ("let me check") is
  // spoken as soon as it exists, so the player hears it during the wait and
  // the answer follows as its own line. Server search: the text blocks that
  // completed before the first server_tool_use block, delivered while the
  // response streams. Client search: the first response's text, before
  // followUpWebLookup runs the tool. Both turns share one turn tag so the
  // renderer's audio queue never drops the lead in favour of the answer.
  const turnTag = randomUUID();
  // 261010 staleness gate: lines she said on her own carry their frame time.
  // 261023: not the opening line. It answers the player pressing Share, and
  // the first turn of a session is the slowest (nothing is cached yet), so
  // the gate dropped it exactly when the screen was still settling (a game
  // loading, a window coming forward) and the share opened in silence.
  const ambientCapturedAt = tick.kind === 'user' || tick.kind === 'start' ? undefined : tick.capturedAt;
  const punctuation = character.metadata?.punctuation === 'deliberate' ? 'deliberate' : 'casual';
  let leadSpoken = false;
  let leadEmit: Promise<void> = Promise.resolve();
  const speakLead = (text: string, blocks: ReadonlyArray<{ type: string; name?: string }>): void => {
    if (leadSpoken || ctrl.signal.aborted || s.inflight !== ctrl) return;
    const rememberCalled = blocks.some((b) => b.type === 'tool_use' && b.name === 'remember');
    const parts = spokenParts(s, tick.kind, stripDashes(text), punctuation, rememberCalled);
    if (!parts.length) return;
    leadSpoken = true;
    s.lastSpokeAt = Date.now();
    if (tick.kind !== 'user') s.unansweredLines += 1;
    slog(s, `turn ${tick.kind}: said ${parts.length} line(s) before the lookup`);
    leadEmit = emitCompanionLines(s, parts, voiceCall, null, undefined, { turnTag, ambientCapturedAt });
  };
  const streamed: Anthropic.Messages.ContentBlock[] = [];
  const webSearchOffered = tools.some((t) => t.name === 'web_search');

  const first = await llm.call({
    // One short line. A cap this low is itself a register control: it is
    // hard to write a paragraph in 100 tokens (backseatMaxTokens; 160 until
    // 261008, when Haiku 5.5 ran 30-47 words a line). 260804: a tick the player
    // SPOKE gets room for a real answer, because this is now the only turn
    // they get — the director routes their utterance here rather than running
    // a second, screenless one alongside it.
    maxTokens: backseatMaxTokens(tick.kind),
    system,
    tools,
    messages,
    // 261023: the opening look gets one attempt at a shorter budget; the
    // renderer takes a failed one again with a fresh grid (START_LOOK_TIMEOUT_MS).
    ...(tick.kind === 'start'
      ? { timeoutMs: START_LOOK_TIMEOUT_MS, maxRetries: 0 }
      : { timeoutMs: CHAT_TIMEOUT_MS }),
    signal: ctrl.signal,
    ...(webSearchOffered
      ? {
          onContentBlock: (b: Anthropic.Messages.ContentBlock) => {
            if (b.type === 'server_tool_use' && !streamed.some((x) => x.type === 'server_tool_use')) {
              const lead = replyTextOf(streamed, '\n');
              if (lead) speakLead(lead, streamed);
            }
            streamed.push(b);
          },
        }
      : {}),
  });
  if (ctrl.signal.aborted || s.inflight !== ctrl) return;
  // 260929: a game session's lookup (web tools) gets exactly one follow-up.
  const res = await followUpWebLookup({
    s, llm, system, tools, messages, res: first, ctrl,
    onLead: (text) => speakLead(text, first.content),
  });
  if (ctrl.signal.aborted || s.inflight !== ctrl) return;

  // The cache layout above is only worth anything if it hits, and the only way
  // to know is to read it back. cacheRead should dominate within a session;
  // cacheWrite staying high tick after tick means the prefix is churning.
  const u = first.usage as unknown as {
    input_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  slog(
    s,
    `turn ${tick.kind}: in=${u?.input_tokens ?? 0} cacheRead=${u?.cache_read_input_tokens ?? 0} ` +
      `cacheWrite=${u?.cache_creation_input_tokens ?? 0}`,
  );

  // 261010: a look that ran into its token cap is logged, so a session log
  // shows how often the cap (not the model) ended a line.
  const cutOff = res.stopReason === 'max_tokens';
  if (cutOff) slog(s, `turn ${tick.kind}: stopped at max_tokens (${backseatMaxTokens(tick.kind)})`);

  await honorRemember(s, res.content, tick.kind === 'user', cutOff);

  // 260925 act spike: control({goal}) is async. The run starts in the
  // background (replacing any running one) and this turn's own line is still
  // spoken below; when the run ends, runControlEvent gives the companion a
  // turn to react. It runs at once only when the player's own words on this
  // USER tick asked for it (ControlGate checks the `request` quote against
  // what they said). Anything else, a jolt, an idle look, or a call the
  // screen talked the model into, becomes an offer read back to the player
  // ("want me to ...?"), which runs only if their next line is a yes.
  // The offer is a draft until the player has heard it (emitCompanionLines).
  let offer: { line: string; id: string } | null = opts.offer ?? null;
  const call = s.controlOffered ? controlCall(res.content as never) : null;
  if (call) {
    // A call that passes the words check still needs the intent check (one
    // small model call that sees only the player's line and the goal); any
    // doubt, error or timeout turns it into an offer.
    const { checkControlIntent } = await import('../computerUse/actSession');
    const d = await s.control.decide(
      { tickKind: tick.kind, userText: tick.text, call, confirmedThisTurn: opts.confirmedThisTurn, mic: tick.mic },
      checkControlIntent,
      ctrl.signal,
    );
    if (ctrl.signal.aborted || s.inflight !== ctrl) return;
    slog(s, `turn ${tick.kind}: control "${d.goal.slice(0, 120)}" -> ${d.kind}${d.kind === 'run' ? '' : ` (${d.why})`}`);
    if (d.kind === 'run') {
      offer = null;
      void beginControl(s, d.goal, { origin: 'asked', request: d.request });
    } else if (d.kind === 'propose' && d.offer) offer = d.offer;
  }
  const offerLine = offer?.line ?? null;

  // stripDashes because asking did not work: the contract has forbidden em
  // dashes since 260802 and the model still writes them in most lines, and
  // these lines are spoken aloud where a dash has no sound.
  // replyTextOf, not a newline join (261003): an answer after a server-side
  // search comes back as one text block per cited span, cut mid-sentence, and
  // a newline join spoke ". They're all free" as its own line.
  const fullText = stripDashes(textAfterLead(res.content, leadSpoken));
  // 261010: a line cut at the look cap ends at its last finished sentence.
  // 261023: and is not spoken at all when it has none. Only when the cut
  // landed in the text: a cap that stopped a save_clip()/remember() after it
  // left the line itself whole, finished with a full stop or not.
  const blocks = res.content as Array<{ type?: string }>;
  const cutInText = cutOff && blocks.length > 0 && blocks[blocks.length - 1]?.type === 'text';
  const replyText = cutInText ? endAtLastSentence(fullText) : fullText;
  if (cutInText && !replyText && fullText.trim()) {
    slog(s, `turn ${tick.kind}: cut line had no finished sentence, not spoken ("${fullText.trim().slice(0, 40)}")`);
  } else if (cutInText && replyText !== fullText.trimEnd()) {
    slog(s, `turn ${tick.kind}: cut line ended at its last sentence ("${fullText.slice(replyText.length).trim().slice(0, 40)}" dropped)`);
  }

  // 260802: silence is no longer an outcome the prompts offer, so reaching here
  // means the model ignored an explicit instruction (or returned nothing at
  // all). The parse STAYS, because without it a stray "(silence)" would be
  // spoken aloud in a voice call, but it is now an anomaly worth counting
  // rather than the expected path — if this line shows up often in a session
  // log, the contract is not landing and the fix is the prompt, not the parse.
  if ((!replyText || isSilenceFiller(replyText)) && !offerLine) {
    if (leadSpoken) {
      slog(s, `turn ${tick.kind}: no answer after the lookup`);
      await leadEmit;
      return;
    }
    slog(
      s,
      `turn ${tick.kind}: NO LINE despite always-speak` +
        (replyText
          ? ` ("${replyText.slice(0, 60)}")`
          : ` (empty reply: ${res.content.map((b) => (b.type === 'tool_use' ? `tool_use ${b.name}` : b.type)).join(', ') || 'no blocks'})`),
    );
    s.clipCooldownUntil = 0;
    return;
  }

  const clipCall = res.content.find(
    (b) => b.type === 'tool_use' && b.name === 'save_clip',
  ) as Anthropic.Messages.ToolUseBlock | undefined;
  let clip: { path: string; reason: string } | null = null;
  if (clipCall && Date.now() >= s.clipCooldownUntil) {
    // One clip per moment: the model reliably calls save_clip again on the very
    // next tick about the same play, and two files for one highlight is worse
    // than none.
    s.clipCooldownUntil = Date.now() + 30_000;
    const file = await harvestClip(s);
    if (file) {
      s.clipsSaved += 1;
      clip = {
        path: file,
        reason: String((clipCall.input as { reason?: string })?.reason ?? '').trim() || 'that bit',
      };
    }
  }

  s.lastSpokeAt = Date.now();
  // What the companion was looking at when it wrote this line, for the next
  // turn to compare against. Set only on a turn that produced a line, so the
  // prompt's "what you were looking at when you last spoke" stays true.
  if (tick.gridSmall) s.prevGrid = { data: tick.gridSmall, at: tick.capturedAt };
  // The note-leak gate (260807, see noteLeak.ts): on a remember() turn the
  // text block can slip into scratchpad register ("character note: ...",
  // "remember sei's ...") and everything here is spoken verbatim. The tool
  // call itself was honored above; only the leaked note is dropped.
  const rememberCalled = res.content.some((b) => b.type === 'tool_use' && b.name === 'remember');
  const parts = spokenParts(s, tick.kind, replyText, punctuation, rememberCalled);
  // The queries this turn's answer came from (server web_search, or a client
  // search() in the first response), recorded on the answer's first line.
  const queries = [...first.content, ...res.content]
    .filter(
      (b): b is Anthropic.Messages.ToolUseBlock =>
        (b.type === 'server_tool_use' && b.name === 'web_search') || (b.type === 'tool_use' && b.name === 'search'),
    )
    .map((b) => String((b.input as { query?: unknown } | null)?.query ?? '').trim())
    .filter((q, i, a) => q && a.indexOf(q) === i);
  // The offer is composed from the literal goal, not left to the model, so
  // the player says yes to exactly what would run.
  if (offer) parts.push(offer.line);
  // The lead (if any) is persisted and pushed before the answer.
  await leadEmit;
  if (!parts.length) return;
  // 261103: one more line nobody has answered yet (once per turn; a lead
  // spoken before a lookup already counted it).
  if (tick.kind !== 'user' && !leadSpoken) s.unansweredLines += 1;
  // 261010: how stale the line is before TTS even starts (newest grid frame ->
  // line ready), so a live log shows the timing the player hears as retrospective.
  slog(
    s,
    `turn ${tick.kind}: said ${parts.length} line(s)${clip ? ' + clip' : ''}, ` +
      `${Math.max(0, Date.now() - tick.capturedAt)}ms after the newest frame`,
  );

  // Awaited, as before the act spike: the lines are persisted before this
  // turn ends and the next one reads the transcript.
  await emitCompanionLines(
    s,
    parts,
    voiceCall,
    clip,
    offer ? { index: parts.length - 1, id: offer.id } : undefined,
    { turnTag, ambientCapturedAt, ...(queries.length ? { lookup: { queries } } : {}) },
  );
}

/**
 * The reply text split into the parts that are spoken. Drops only what is not
 * speech: an empty part, a "(silence)" filler, the model's pseudo-XML thought
 * tags, and a remember() note that slipped into the text (noteLeak.ts).
 */
function spokenParts(
  s: Session,
  kind: BackseatTick['kind'],
  text: string,
  punctuation: 'deliberate' | 'casual',
  rememberCalled: boolean,
): string[] {
  const parts: string[] = [];
  const raw = text && !isSilenceFiller(text) ? splitReply(text, punctuation) : [];
  for (const r of raw) {
    // stripThoughtTags before the empty check: a part that was ONLY the model's
    // pseudo-XML ("</final_thought>", spoken and captioned live 260807) strips
    // to nothing and drops here.
    const t = stripThoughtTags(r);
    if (!t || isSilenceFiller(t)) continue;
    if (isNoteLeak(t, rememberCalled)) {
      slog(s, `turn ${kind}: note leak dropped ("${t.slice(0, 60)}")`);
      continue;
    }
    parts.push(t);
  }
  return parts;
}

/**
 * Persist + push the companion's spoken parts (the tail of runTurn, shared
 * with the 260925 act loop's say() lines so both speak through one path).
 * Never rejects: a failure is logged.
 */
function emitCompanionLines(
  s: Session,
  parts: string[],
  voiceCall: boolean,
  clip: { path: string; reason: string } | null,
  /**
   * 260925 act: parts[index] is a control offer. On a call the renderer
   * reports whether that clip played in full (backseatLineHeard) and only
   * then is it answerable; in text it is answerable once it is shown.
   */
  confirm?: { index: number; id: string },
  opts: {
    /** Share one turn tag across several emits of the same turn (lead + answer). */
    turnTag?: string;
    /** The web lookup the first part was spoken from (ChatMessage.lookup). */
    lookup?: { queries: string[] };
    /** 261010: set on a line she said on her own; see SpokenLineContext. */
    ambientCapturedAt?: number;
  } = {},
): Promise<void> {
  return (async () => {
    const d = requireDeps();
    const now = Date.now();
    if (s.firstLineAt === null && parts.length) s.firstLineAt = now;
    // One tag per turn (260806). Backseat turns land every 10-20 s while TTS
    // playback of a multi-part reply can run longer, so a new turn's lines used
    // to queue behind the old turn's and the spoken commentary drifted further
    // behind the screen every turn. The tag lets the renderer's audio queue drop
    // the OLD turn's unplayed parts the moment a NEW turn's first line arrives —
    // the clip already playing finishes its sentence, then playback jumps to now.
    const turnTag = opts.turnTag ?? randomUUID();
    for (let i = 0; i < parts.length; i++) {
      const msg: ChatMessage = {
        id: randomUUID(),
        role: 'companion',
        text: parts[i],
        ts: now + i,
        // In voice mode the line is spoken by the live call and hidden from the
        // transcript, exactly as every other call line is, even when it
        // answers a line the player typed.
        ...(voiceCall ? { voice: true } : {}),
        // The clip rides on the last part so it renders under the whole thought.
        ...(clip && i === parts.length - 1 ? { clip } : {}),
        ...(opts.lookup && i === 0 ? { lookup: opts.lookup } : {}),
      };
      await chatStore.appendMessage(s.characterId, msg);
      // The offer line goes out now: from here it can block a repeat and be
      // armed by the renderer's report (never before, see ControlGate).
      if (confirm && confirm.index === i) s.control.spoken(confirm.id);
      d.pushChatMessage(
        s.characterId,
        msg,
        // Voice mode also gets the prosody context the streamed chat reply's
        // per-sentence pushes carry; these parts were synthesized context-free
        // before, so every clip's intonation reset mid-thought.
        voiceCall
          ? {
              ...(i > 0 ? { prev: parts[i - 1] } : {}),
              ...(i < parts.length - 1 ? { more: true } : {}),
              turn: turnTag,
              ...(confirm && confirm.index === i ? { confirmId: confirm.id } : {}),
              ...(opts.ambientCapturedAt !== undefined ? { ambientCapturedAt: opts.ambientCapturedAt } : {}),
            }
          : undefined,
      );
      if (confirm && confirm.index === i && !voiceCall) s.control.heard(confirm.id, true);
      // The overlay's mini chat is fed separately: it shows lines in BOTH modes
      // (voice included, where the transcript deliberately hides them) because
      // the overlay is the only thing on screen while a game is fullscreen.
      const quiet = quietExtraMs(s.unansweredLines);
      const line: BackseatLine = {
        id: msg.id,
        text: msg.text,
        at: msg.ts,
        ...(clip && i === parts.length - 1 ? { clipPath: clip.path } : {}),
        // 261103: the renderer pushes its next idle look back by this much.
        ...(quiet > 0 ? { quietExtraMs: quiet } : {}),
      };
      s.state.lines.push(line);
      while (s.state.lines.length > LINE_TAIL) s.state.lines.shift();
      d.pushLine(s.characterId, line);
    }
    push(s);
  })().catch((err) => slog(s, `line emit failed: ${(err as Error).message}`, true));
}

/** This session is still the live one for its character (not ended or replaced). */
function sessionLive(s: Session): boolean {
  return sessions.get(s.characterId) === s && s.state.phase !== 'ended';
}

/** 260925 act spike: start (or replace) the control run on this share. */
async function beginControl(
  s: Session,
  goal: string,
  how: { origin: ControlOrigin; request?: string },
): Promise<void> {
  const { startControl, stopAct, ACT_CANCELLED } = await import('../computerUse/actSession');
  const character = await getCharacter(s.characterId);
  const playerName = (await loadConfig()).preferred_name ?? '';
  if (!sessionLive(s)) return;
  slog(s, `control starting (${how.origin}): "${goal.slice(0, 200)}"`);
  const r = await startControl({
    characterId: s.characterId,
    characterName: character?.name ?? s.state.aiName,
    persona: character?.persona?.expanded,
    playerName,
    sourceId: s.sourceId,
    sourceName: s.state.sourceName,
    goal,
    origin: how.origin,
    request: how.request,
    log: (m, warn) => slog(s, m, warn),
    speak: (text) => {
      const parts = splitReply(stripDashes(text), 'casual')
        .map(stripThoughtTags)
        .filter((t) => t && !isSilenceFiller(t));
      if (!parts.length) return;
      s.lastSpokeAt = Date.now();
      void emitCompanionLines(s, parts, requireDeps().isCallActive?.(s.characterId) === true, null);
    },
    onEnd: (outcome, g) => void runControlEvent(s, g, outcome),
  });
  // Stopped or replaced before it started: nothing ran, nothing to report.
  // (First, so a start cancelled by a newer session's call never stops that
  // newer run below.)
  if (!r.ok && r.error === ACT_CANCELLED) {
    slog(s, 'control start cancelled');
    return;
  }
  // The share may have ended while the run was starting (helper spawn,
  // permissions, choosers). endBackseat's stopAct cancels a start it can see;
  // this catches the one that had not registered yet.
  if (!sessionLive(s)) {
    if (r.ok) stopAct(s.characterId);
    return;
  }
  if (!r.ok) {
    slog(s, `control failed to start: ${r.error}`, true);
    void runControlEvent(s, goal, {
      reason: 'error',
      status: 'aborted',
      steps: 0,
      elapsedMs: 0,
      summary: `It could not start (${r.error}).`,
      timings: [],
      history: [],
    });
  }
}

/**
 * 260925 act spike: the completion event. When a control run ends, the
 * companion gets its own turn with the run's last frame and a note saying
 * {status, steps, summary}, and reacts to it. A run replaced by a newer
 * control() call reports nothing (the new run will). Waits briefly for a
 * turn already in flight so the reaction does not cut off an answer.
 */
async function runControlEvent(s: Session, goal: string, outcome: ActOutcome): Promise<void> {
  if (outcome.reason === 'replaced') return;
  slog(s, `control event: ${outcome.status} steps=${outcome.steps} "${outcome.summary.slice(0, 160)}"`);
  for (let waited = 0; s.inflight && waited < 10_000; waited += 200) {
    await new Promise((r) => setTimeout(r, 200));
  }
  if (sessions.get(s.characterId) !== s || s.state.phase === 'ended') return;
  if (s.inflight) {
    s.inflight.abort();
    s.inflight = null;
    s.inflightKind = null;
  }
  const frame = outcome.lastFrame;
  if (!frame) {
    slog(s, 'control event: no frame to show, skipped', true);
    return;
  }
  const secondsSinceLastLine = s.lastSpokeAt ? (Date.now() - s.lastSpokeAt) / 1000 : null;
  const note =
    `[System note, not the player speaking: ${controlEventNote(goal, { status: outcome.status, steps: outcome.steps, summary: outcome.summary })}` +
    (secondsSinceLastLine === null ? '' : ` You last spoke about ${Math.round(secondsSinceLastLine)} seconds ago.`) +
    ']';
  const tick: BackseatTick = { characterId: s.characterId, kind: 'jolt', grid: frame.data, capturedAt: frame.capturedAt, frameAges: [0] };
  const ctrl = new AbortController();
  s.inflight = ctrl;
  s.inflightKind = 'jolt';
  try {
    await runTurn(s, tick, ctrl, { noteOverride: note });
  } catch (err) {
    const e = err as { name?: string; message?: string };
    if (e?.name !== 'AbortError' && !/abort/i.test(e?.message ?? '')) slog(s, `control event turn failed: ${e?.message}`, true);
  } finally {
    if (s.inflight === ctrl) {
      s.inflight = null;
      s.inflightKind = null;
    }
  }
}
