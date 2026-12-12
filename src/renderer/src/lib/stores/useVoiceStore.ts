/**
 * useVoiceStore (260705, multi-companion 260706) — the live voice-call session.
 *
 * ONE call, but it can hold MULTIPLE companions. startCall(id) dials the first;
 * calling again for another id ADDS them to the same live call (addParticipant).
 * The pipeline is shared:
 *   mic → energy VAD → local Whisper (worker)  ──transcript──▶ the DIRECTOR
 *   companion reply text  ──voiceTts (proxy)──▶ ONE audio queue → speakers
 *
 * TURN-TAKING (the director, below). The single audio queue already serializes
 * all speech, so two companions physically cannot talk over each other. The
 * director sits on top and decides WHO generates when (policy in ../voice/pfcSteer,
 * "PFC steer"):
 *   - a player utterance is broadcast to EVERY participant (260708): each gets a
 *     real turn and decides for itself whether the line is its to answer (the
 *     group-call prompt sanctions "(silence)"), so nobody is left with a
 *     transcript row and no voice — the old single-responder pick starved the
 *     others of launch() and had the picked one fabricating their lines;
 *   - after a companion speaks, another companion MAY react — a probabilistic,
 *     depth-decaying decision, so an exchange sometimes stops at one line and
 *     sometimes banters on for a few turns (the player can just listen);
 *   - a player barge-in bumps the director sequence, cancelling any pending
 *     chain, and clears the audio queue — the player always wins the floor.
 * The chain is bounded (PFC_MAX_CHAIN) and single-flight, so it can never
 * deadlock or run away.
 *
 * PER-COMPANION SPEAKING STATE. Every TTS clip is tagged with its characterId,
 * so the queue reports WHO is speaking; `speakingId` names that companion (null
 * when silent) and the call UIs (tasks 3-4) render each pfp lit/dimmed from it.
 *
 * Once live, main is asked to make the (first) companion GREET first; an added
 * companion greets the room. Companions can hang up via end_call(): on a solo
 * call that ends the call (after the goodbye drains); on a group call it just
 * drops that one companion.
 *
 * Mute/deafen live in useUiStore (shared with the CallMiniBar); we
 * subscribe and forward them. Half-duplex: while companion audio is audible the
 * mic is held, so the companions never hear themselves.
 */

import { create } from 'zustand';
import { sei } from '../ipcClient';
import { useUiStore } from './useUiStore';
import { useChatStore } from './useChatStore';
import { useDataStore } from './useDataStore';
// 260804: the director has to know whether the companion it is about to give a
// turn to is already running one with the screen attached. One-way — the
// backseat store knows nothing about calls.
import { useBackseatStore, backseatCapture } from './useBackseatStore';
import { backseatReasonForCallEnd, type CallEndReason } from '@shared/callEndReasons';
import { createStaleGate } from '../backseat/staleGate';
import { voicePitchRate } from '@shared/voicePitch';
import type { VoiceTtsNoticePush } from '@shared/ipc';
import type { FishFailureReason } from '@shared/fishVoices';
import { createAudioQueue, type AudioQueue, type TtsStreamHandle } from '../voice/audioQueue';
import { createSentenceTts, sentenceRequests } from '../voice/sentenceTts';
import {
  createVoiceFailNoticeGate,
  genericTtsFailureKind,
  nextUnvoicedRun,
  type UnvoicedRun,
} from '../voice/unvoicedLine';
import { localTtsModel, seiVoicesActive } from '@shared/ttsEngine';
import { t, uiLanguage } from '../i18n';
import { joinSentences } from '@shared/uiLanguage';
import { currentResetLine } from '../useResetLine';
import { burstLanguageFor, cloudPassText, createDictation, type Dictation } from '../voice/dictation';
import { micDeviceIdOf, micGateScale } from '../voice/micPrefs';
import type { CloudPass, SttHint } from '../voice/sttArbiter';
import {
  companionAudioGapMs,
  classifyScreenEcho,
  envelopeCorrelation,
  finalScreenEcho,
  MIN_ECHO_TOKENS,
  normalizeTokens,
  SELF_ECHO_OVERLAP,
  stripOwnWords,
  textOverlap,
  type MicEchoInfo,
} from '../voice/echoGate';
import { createInterruptStats } from '../voice/interruptStats';
import { createFillerHold } from '../voice/fillerHold';
import { createCutTracker } from '../voice/bargeCut';
import { createVoiceReplyClock } from '../voice/replyClock';
import type { CallInterruptCounts } from '@shared/callInterrupts';
import { sttPolicy } from '../voice/sttPolicy';
import {
  decideInactivity,
  countdownSecondsLeft,
} from '../voice/inactivityWatchdog';
import { prefetchVoiceModel } from '../voice/modelPrefetch';
import { registerVoiceHooks } from '../voice/voiceBridge';
import { decideReaction, isJunkTranscript, type Participant } from '../voice/pfcSteer';
import { idleNudgeEligible, lineOpensChain, reactorPool } from '../voice/turnEligibility';
import type { SpokenLineContext } from '../voice/voiceBridge';
import {
  startRingtone,
  startAmbience,
  playConnectedChime,
  playHangupChime,
  playMuteClick,
  type StopFn,
} from '../voice/callTones';
import { warm as warmPitchBus } from '../voice/pitchBus';
import { isPermissionRefusal, micPreflight } from '../permissions/permissionFlow';
import { callSetupFailureProps } from '../voice/callSetupFailure';
import { createCallConnectClock } from '../voice/connectClock';
import type { CallConnectTiming } from '@shared/callConnect';
import { userChatLanguage } from '@shared/chatLanguage';

/**
 * 260929: a call held up by microphone access. MicAccessCard (mounted in
 * App.tsx, so it shows over any view) explains it, opens Settings, polls, and
 * dials `characterId` again the moment access is on.
 */
export interface MicBlocked {
  characterId: string;
  /** macOS: Screen Time / MDM owns the setting; Settings cannot change it. */
  restricted: boolean;
  /** macOS says granted but the mic still refused: offer a restart. */
  needsRestart: boolean;
}

export type CallStatus =
  | 'idle'
  | 'connecting' // mic permission + model load in flight (first dial only)
  | 'live'
  | 'error';

interface VoiceState {
  /** Companions on the call, in join order (first = the one that was dialed).
   * Empty when no call is open. */
  participants: string[];
  /** Primary participant (participants[0]); kept for the surfaces that key off a
   * single character (VoiceCallScreen dial guard, CallMiniBar). null = no call. */
  callCharacterId: string | null;
  status: CallStatus;
  /** Any companion audio currently playing (drives the minimized "on call" pulse). */
  speaking: boolean;
  /**
   * WHICH companion is speaking right now (null when silent). Per-companion
   * speaking state for the call UIs: a pfp is lit when its id === speakingId.
   *
   * Set from the first AUDIBLE sample of a clip, not from the moment it reaches
   * the audio queue's playhead (260730). For a streamed clip the playhead comes
   * first by an entire TTS round trip, so every ring, caption and talking
   * animation in the app used to start before the voice did.
   */
  speakingId: string | null;
  /** True while the player's own mic has live speech — lights the SAME ring on
   * the caller's avatar that companions get while speaking. */
  userSpeaking: boolean;
  /** 260725: true while a failed voice turn is being retried (LLM/proxy
   * hiccup). The call screen swaps the duration subtitle for "Reconnecting…"
   * so a retry window reads as a connection blip, not a frozen companion. */
  reconnecting: boolean;
  /** Last transcribed player utterance (caption line). */
  lastHeard: string;
  /** Last companion line sent to TTS (caption line). */
  lastSpoken: string;
  /** Which companion said `lastSpoken` (caption attribution). */
  lastSpokenId: string | null;
  /**
   * 260908: system notice about the call's VOICE itself (voice unavailable,
   * paused, spoken with a substitute local pack). Rendered as a notice-styled
   * line, NEVER as companion speech — these used to ride `lastSpoken` and
   * showed up in the caption as if the companion had said the bracket text.
   * Empty = none; cleared on call start/end, replaced by newer notices.
   */
  callNotice: string;
  /**
   * 261121 (T507): a companion line just failed to voice (cloud TTS error
   * before any audio, a failed whole-clip fetch, a stalled stream). The line
   * is put in the caption anyway and the call screens show captions while
   * this is true, even with captions turned off, so the player reads what
   * was said instead of hearing nothing. Cleared when audio plays again.
   */
  voiceFailing: boolean;
  /** User-facing error copy when status === 'error'. */
  error: string | null;
  /** While connecting: model-download percentage ('43') or null. */
  connectingDetail: string | null;
  /** Epoch ms the call went live — drives the on-screen duration timer. */
  liveAt: number | null;
  /** 260725: cloud STT failed on a model-less ('none' policy) call, so an
   * utterance was dropped with nothing to fall back on. The call screen shows
   * a non-blocking prompt offering the local backup-model install. Edge-fired
   * once per call by dictation; dismissing hides it for the rest of the call. */
  sttFallbackPrompt: boolean;
  /**
   * 260730 — hold the companion's first line while a call scene plays its
   * intro. The scene raises this on mount and drops it when the character has
   * finished walking on, so she starts talking where she stopped rather than
   * from off-screen.
   *
   * It reuses the buffer the 'connecting' window already fills, so nothing new
   * races it: lines keep arriving and keep queueing, the flush just happens
   * later. Held lines are never lost, and `setIntroHold(true)` arms a cap so a
   * scene that somehow never reports arrival cannot mute the call.
   */
  introHold: boolean;

  /** 260929: set while a call is waiting on microphone access. */
  micBlocked: MicBlocked | null;
  /** Close the microphone card without dialing. */
  dismissMicBlocked: () => void;

  /** Dial the first companion, OR add another to a call already open. */
  startCall: (characterId: string) => Promise<void>;
  /** Add a companion to the live call (no-op if already on it). */
  addParticipant: (characterId: string) => void;
  /** Drop one companion from the call (ends the whole call if it was the last).
   *  `reason` (261023) is why, for that companion's voice_call_ended. */
  removeParticipant: (characterId: string, reason?: CallEndReason) => void;
  /** Hang up the whole call. `reason` (261023) is why, for voice_call_ended
   *  and for the share the call takes with it (callEndReasons.ts). */
  endCall: (reason?: CallEndReason) => void;
  /** 261030: the manual interrupt (the call-controls hand pill and the
   *  overlay's button). The same cut a confirmed voice barge-in makes: stop the audio,
   *  cancel the line being generated, abort a pending backseat line. */
  interrupt: () => void;
  /** Accept the local-backup offer: persists stt_local_fallback = true and
   * starts the model download now; the fallback applies from the NEXT call. */
  acceptSttFallback: () => Promise<void>;
  /** Dismiss the local-backup offer for the rest of this call. */
  dismissSttFallback: () => void;
  /** 260730: hold (or release) the companion's first line for a scene intro. */
  setIntroHold: (hold: boolean) => void;
  /** 260810 inactivity watchdog: true while the "Are you still there?" popup
   * is up (10 minutes with zero player activity on a live call). Rendered by
   * CallInactivityPopup, which CallMiniBar mounts on every view. */
  inactivityPrompt: boolean;
  /** Seconds left on the popup's end-call countdown (10 → 0). */
  inactivitySecondsLeft: number;
  /** "I'm here": dismiss the inactivity popup and reset the 10-minute clock. */
  confirmPresence: () => void;
}

/** Non-reactive session internals (torn down in endCall). */
let dictation: Dictation | null = null;
let queue: AudioQueue | null = null;

/**
 * Echo gate (260807) — see voice/echoGate.ts for the full story. Two
 * references, checked in order:
 *
 *   1. The companion's OWN lines. Known verbatim with exact audible windows
 *      (pushed from the queue's onAudible / stop callbacks below), so this is
 *      pure text: a mic transcript whose words are mostly a fragment of a
 *      line that was audible at the time is her voice coming back off the
 *      speakers past AEC. Zero latency, works on plain calls with no share.
 *   2. The shared screen's audio (backseat only): the tap's loudness contour
 *      and the screen transcript ring, via the capture handle's echoProbe.
 *      This is what nothing else in the stack can do — AEC has no reference
 *      for another app's sound, so a reel at speaker volume used to speak AS
 *      the player.
 *
 * Ambiguity (an active reference whose words are not chewed yet) is resolved
 * by ONE bounded screen-STT flush and re-asking; the words get the last word,
 * so a player talking OVER the reel stays the player at the cost of ~1s of
 * added latency on exactly those utterances.
 */
interface AudibleLine {
  text: string;
  t0: number;
  /** 0 while still audible. */
  t1: number;
}
const audibleLines: AudibleLine[] = [];

function noteAudibleLine(text: string): void {
  audibleLines.push({ text, t0: Date.now(), t1: 0 });
  while (audibleLines.length > 24) audibleLines.shift();
}

function closeAudibleLines(): void {
  const now = Date.now();
  for (const l of audibleLines) if (!l.t1) l.t1 = now;
}

async function micEchoCheck(info: MicEchoInfo): Promise<boolean> {
  const { text, t0, t1, envelope, purpose } = info;
  const micTokens = normalizeTokens(text).length;
  if (!micTokens) return false;
  // Barge fragments are ~400ms and rarely reach three tokens; two matching
  // tokens is enough evidence to keep her line alive (a wrong abort only
  // delays the interrupt to utterance end, a wrong commit destroys the line).
  const minTokens = purpose === 'barge' ? 2 : MIN_ECHO_TOKENS;

  // 1. Her own voice. Generous slack on the windows: the mic hears her a
  // beat late, and Whisper's segment bounds are approximate.
  const lines = audibleLines.filter((l) => l.t0 <= t1 + 500 && (!l.t1 || l.t1 >= t0 - 1_500));
  for (const l of lines) {
    if (micTokens >= minTokens && textOverlap(text, l.text) >= SELF_ECHO_OVERLAP) {
      console.log(`[sei/voice] echo-gate: own voice off the speakers — "${text.slice(0, 60)}"`);
      return true;
    }
  }

  // 2. The shared screen's sound.
  const cap = backseatCapture();
  if (!cap?.echoProbe) return false;
  // 261030: a Windows loopback share records HER voice too, so her words sit
  // in the screen transcript. Step 1 just ruled this utterance is not her
  // line; her words must not then condemn it a second time as "the screen".
  // The window is wider than step 1's because the probe's transcript spans
  // whole 3 s Whisper chunks plus its own 1.5 s margin.
  const ownTexts = cap.echoRefHasOwnAudio
    ? audibleLines.filter((l) => l.t0 <= t1 + 1_500 && (!l.t1 || l.t1 >= t0 - 4_500)).map((l) => l.text)
    : [];
  const screenWords = (transcript: string): string => stripOwnWords(transcript, ownTexts);
  const probe = cap.echoProbe(t0, t1);
  const corr = envelopeCorrelation(envelope, probe.envelope, t0, t1);
  const overlap = textOverlap(text, screenWords(probe.transcript));
  const verdict = classifyScreenEcho({
    corr,
    overlap,
    micTokens,
    minTokens,
    refHasText: probe.transcript.length > 0,
  });
  if (verdict !== 'ambiguous') {
    if (verdict === 'echo') {
      console.log(
        `[sei/voice] echo-gate: screen audio (r=${corr.r.toFixed(2)} overlap=${overlap.toFixed(2)}) — "${text.slice(0, 60)}"`,
      );
    }
    return verdict === 'echo';
  }
  // The reference was live but its words are still in Whisper's throat: pull
  // the tail and let the transcript decide. Bounded (STT_FLUSH_WAIT_MS), and
  // for a barge the companion is already ducked while this runs.
  await cap.echoFlush();
  const again = cap.echoProbe(t0, t1);
  const o2 = textOverlap(text, screenWords(again.transcript));
  const echo = finalScreenEcho({
    corr,
    overlap: o2,
    micTokens,
    refHasText: again.transcript.length > 0,
  });
  if (echo) {
    console.log(
      `[sei/voice] echo-gate: screen audio after flush (r=${corr.r.toFixed(2)} overlap=${o2.toFixed(2)}) — "${text.slice(0, 60)}"`,
    );
  }
  return echo;
}
/** Session token — guards async completions from a superseded/ended call. */
let session = 0;
/** 261030: interrupt diagnostics for voice_call_ended (interruptStats.ts). */
const interruptStats = createInterruptStats();
/** 261112: the companion line a voice barge-in cut, for the words that cut it (bargeCut.ts). */
const cutTracker = createCutTracker();

/** 261106: utterance -> first audible reply, sent as reply_latency (replyClock.ts). */
const replyClock = createVoiceReplyClock({
  now: () => performance.now(),
  report: (sample) => {
    // 261123: the phase breakdown in DevTools too (numbers only).
    console.log(
      `[sei/voice] reply_latency turn=${sample.turn} ${sample.outcome} ms=${sample.ms} ` +
        `speech_end_to_final=${sample.speech_end_to_final_ms ?? '-'} llm_request=${sample.llm_request_ms ?? '-'} ` +
        `llm_first_token=${sample.llm_first_token_ms ?? '-'} line_queued=${sample.line_queued_ms ?? '-'} ` +
        `tts_first_chunk=${sample.tts_first_chunk_ms ?? '-'}`,
    );
    try {
      sei.track('reply_latency', { ...sample });
    } catch {
      /* analytics is never load-bearing */
    }
  },
  setTimer: (fn, ms) => window.setTimeout(fn, ms),
  clearTimer: (h) => window.clearTimeout(h as number),
});

/** A companion who is live (or joining) in a game answers through its bot. */
function inGameNow(characterId: string): boolean {
  const st = useDataStore.getState().summons[characterId];
  // 261130: a companion waiting for the world to open answers in the app.
  if (st?.kind === 'connecting' && st.stage === 'waiting_world') return false;
  return st?.kind === 'online' || st?.kind === 'connecting';
}
/** A companion's slice of the interrupt counts, for its hang-up report. */
function interruptsFor(characterId: string): { interrupts: CallInterruptCounts } {
  return { interrupts: interruptStats.take(characterId) };
}
/** 261127 (T563): Call press -> live -> opener audible, for voice_call_ended
 * (connectClock.ts). Measures only; nothing waits on it. */
const connectClock = createCallConnectClock({ now: () => performance.now() });
/** The dialed companion's connect timing for its hang-up report (none for a
 * joiner, or a call that never connected). */
function connectFor(characterId: string): { connect?: CallConnectTiming } {
  const connect = connectClock.take(characterId);
  return connect ? { connect } : {};
}
/** DevTools line (numbers only) once the opener is audible. */
function logConnectTiming(): void {
  const t = connectClock.peek();
  if (!t) return;
  const f = (v: number | string | undefined): string => (v === undefined ? '-' : String(v));
  console.log(
    `[sei/voice] call_connect first_line=${f(t.first_line_ms)} connect=${f(t.connect_ms)} gate=${f(t.gate)} ` +
      `mic_permission=${f(t.mic_permission_ms)} setup_reads=${f(t.setup_reads_ms)} mic_open=${f(t.mic_open_ms)} ` +
      `stt_ready=${f(t.stt_ready_ms)} greet_request=${f(t.greet_request_ms)} greet_ready=${f(t.greet_ready_ms)} ` +
      `opener_tts=${f(t.opener_tts_ms)} opener_queued=${f(t.opener_queued_ms)} greet_path=${f(t.greet_path)} stt_local=${f(t.stt_local)}`,
  );
}
/** When each participant's audio went live — basis for their connectedMs row. */
const liveSince = new Map<string, number>();
/** TTS fetches in flight — the remote-end drain waits for these. */
let pendingTts = 0;
/**
 * Local TTS is active for this call (260816, china-compat W3+W4): BYOK backend
 * with tts_engine 'local'. Set from the same config read that feeds the STT
 * policy at call start, reset at dial. While set, speakCompanionLine never
 * takes the streaming path — local synthesis returns whole WAV clips, which
 * cannot ride the audio/mpeg MSE pipeline; the blob path sniffs the container
 * (audioQueue playBuffer) and plays them fine.
 */
let localTtsCall = false;
let kokoroTtsCall = false;
/** 261103: Fish Audio is this call's local voice. Its clips are mp3, so the
 * streaming path is open again (a Fast fallback arrives as one WAV chunk and
 * the stream player sniffs it). */
let fishTtsCall = false;
/** 261110: "Sei voices" with the ChatGPT brain this call (see localTtsCall). */
let seiVoicesCall = false;
/** Characters with their own Fish voice this call: played without the pitch
 * shift (the user picked that exact voice). */
let fishOverrideIds = new Set<string>();
/** Fish fallback reasons already shown this call: the notice is once per
 * reason per call, not once per line (every queued line can fail the same
 * way). Cleared at call start. */
const fishNoticeReasons = new Set<string>();
/** 261121: the generic "voice could not load" notice (unvoicedLine.ts). */
const voiceFailNotice = createVoiceFailNoticeGate();
/** The copy that notice was shown with, so audio clears only IT (never a
 * more specific notice that replaced it). */
let voiceFailNoticeText = '';
/** The unvoiced lines currently in the caption (see nextUnvoicedRun). */
let unvoicedRun: UnvoicedRun | null = null;
let sentenceTts: ReturnType<typeof createSentenceTts> | null = null;
/** Companion lines that arrived while the (first) call was still 'connecting'.
 * `seq` is the line's ORIGIN sequence resolved at buffer time (see
 * speakerOriginSeq), threaded through the flush into speakAndCapture. */
let pendingCompanionLines: PendingCompanionLine[] = [];
/**
 * 261128 (T571, O5 speed): a buffered line's TTS, requested before the line is
 * handed to the audio queue. Once the call is live, the buffered opener's
 * synthesis starts at once (startTtsPrefetch) instead of after the pickup beat
 * or a call scene's walk-on, so it is ready when the beat ends. The beat, the
 * ring and the order lines play in are unchanged; only the request moves
 * earlier. `route` is the path speakCompanionLine would pick for the line (a
 * prefetch for another route is discarded and the line fetched as before);
 * `sentences` holds only the FIRST sentence's clip (sentenceTts.first).
 */
type TtsPrefetch =
  | { route: 'stream'; started: Promise<{ streamId: string }>; discarded: boolean }
  | { route: 'clip' | 'sentences'; started: Promise<ArrayBuffer>; discarded: boolean };
type PendingCompanionLine = {
  characterId: string;
  text: string;
  seq: number;
  ctx: SpokenLineContext;
  prefetch?: TtsPrefetch;
};
const MAX_PENDING_COMPANION_LINES = 12;
/** Auto-release for a scene intro hold that never reports arrival. */
let introHoldTimer = 0;
/** 260725 turn-failure retry: while runCompanionTurnInner has a player send in
 * flight for a speaker, this maps speakerId → its director sequence. The chat
 * store's real-failure path asks (via the voiceBridge onTurnFailed hook)
 * whether the director owns the failure; ownership = an entry here that is
 * still current. Typed-composer sends are never in this map, so they keep the
 * chat surface's apology bubble. */
const directorSendSeq = new Map<string, number>();
/** Speakers whose in-flight director send just failed (consumed by the retry
 * loop right after send() settles). */
const directorSendFailed = new Set<string>();
/** Backoff schedule for retrying a failed voice turn. Bounded: after the last
 * attempt the line clears and the turn stays silent — the player's next
 * utterance starts a fresh turn anyway. */
const TURN_RETRY_DELAYS_MS = [1_500, 3_000, 6_000];
/** How many retry waits are showing "Reconnecting…" right now (a group
 * broadcast can have several). State flag = count > 0. */
let reconnectingCount = 0;
/** Solo companion hang-up (end_call): end as soon as queued speech finishes. */
let remoteEndAt: number | null = null;
let remoteDrainedAt: number | null = null;
let remoteEndTimers: number[] = [];
/** Call dressing (260705): ring while dialing, comfort-noise bed while live. */
let stopRing: StopFn | null = null;
let stopAmbience: StopFn | null = null;
/** Live TTS streams: streamId → queue slot. */
/** A line's stream slot plus `error`: the terminal failure, reported to the
 * line (caption + notice) before the slot is failed. */
type LineStreamHandle = TtsStreamHandle & { error(msg: string): void };
const ttsStreams = new Map<string, LineStreamHandle>();
const ttsOrphans = new Map<string, Array<{ chunk?: ArrayBuffer; done?: boolean; error?: string }>>();
/** 261128 (T571): streams of prefetched lines that will never be spoken (hung
 * up during the pickup beat, the speaker left). Main has no cancel for a TTS
 * stream, so its remaining pushes are dropped here instead of piling up as
 * orphans. An id leaves on its terminal push. */
const ttsDiscarded = new Set<string>();
/** Module-level listener handles, torn down on HMR dispose (see module foot). */
let unsubUiMirror: (() => void) | null = null;
let offTtsChunk: (() => void) | null = null;
let offTtsNotice: (() => void) | null = null;
let offCallEnded: (() => void) | null = null;
let offCreditsHardStop: (() => void) | null = null;
let offPersonaBlocked: (() => void) | null = null;

// ── PFC steer: turn-taking director state ────────────────────────────────────
// The decision policy (who speaks, whether to chain, junk rejection) lives in
// ../voice/pfcSteer; this is the mutable session state the director threads
// through it. Search "pfc steer" to find the whole seam.
/** Bumped by every player utterance and by teardown; a running companion chain
 * that finds its captured value stale aborts (barge-in / supersede). */
let directorSeq = 0;
/** Who reacted most recently in the current chain — down-weighted so a trio
 * spreads the floor rather than two of them ping-ponging. */
let lastReactorId: string | null = null;
/** Perf: when the last player utterance was dispatched, so we can log the
 * renderer-visible reply latency (utterance → first spoken line) to the IN-APP
 * DevTools console. Main's [sei/chat] line only reaches the terminal; this makes
 * the number visible without leaving the app. Cleared once the first line lands. */
let replyClockAt: number | null = null;
/** Small pacing gaps between chained companion turns so banter doesn't feel
 * instant (and audio has a beat to start). */
const CHAIN_GAP_FIRST_MS = 300;
const CHAIN_GAP_NEXT_MS = 450;

// ── Idle conversation starter (260707) ───────────────────────────────────────
// The call's equivalent of the in-game idle tick: when the line has been quiet
// for a randomly sampled 5-60s stretch (measured from the moment the last clip
// finished playing / the last activity settled), one companion gets a nudge to
// start a topic — or to stay quiet via silence(). Gated on the "Conversation
// starters" settings toggle (useUiStore.convoStartersEnabled, default ON).
// A 1s tick (chained setTimeout, session-guarded) evaluates a busy predicate;
// while ANYTHING is happening — audio playing, TTS in flight, the player
// mid-utterance, a reply being captured, a reaction generating, a nudge already
// running — the quiet clock keeps resetting, so the timer can only expire on a
// genuinely dead line. The nudge NEVER preempts real work: main additionally
// skips it if a turn is in flight for the character, and the reply is dropped
// if the player spoke while it generated (director sequence check).
const IDLE_NUDGE_MIN_MS = 5_000;
const IDLE_NUDGE_MAX_MS = 60_000;
const IDLE_TICK_MS = 1_000;
// 260730: an UNANSWERED QUESTION is not the same silence. When the companion's
// last spoken line ended in a question mark, the quiet that follows is the
// player not answering, and the ordinary 5-60s window leaves the question
// hanging long past the point a person would have followed up. That case gets
// its own much tighter window and its own note in main (see sendVoiceIdleTurn):
// one gentle, unpressured follow-up.
const QUESTION_NUDGE_MIN_MS = 5_000;
const QUESTION_NUDGE_MAX_MS = 15_000;
/** The last line spoken on the call ended in a question mark. */
let idleAwaitingAnswer = false;
/** A follow-up already went out for that question. One is a nudge; a second one
 * on the same unanswered question is nagging, so the normal window (and its
 * backoff) takes over until the player says something. */
let idleQuestionNudged = false;
/** True when the next nudge should be the gentle follow-up to a question. */
function idleQuestionMode(): boolean {
  return idleAwaitingAnswer && !idleQuestionNudged && idleQuietStreak === 0;
}
/** Ends in '?' (or the full-width '？'), ignoring trailing quotes/space. */
function endsWithQuestion(line: string): boolean {
  return /[?？]["'”’)\]\s]*$/.test(line.trim());
}
/** When the conversation last was busy — the quiet stretch is measured from here. */
let idleQuietSince = 0;
/** The current sampled quiet threshold; resampled for every new quiet stretch. */
let idleTargetMs = IDLE_NUDGE_MAX_MS;
/** True while a nudge turn is in flight (counts as busy — never stack nudges). */
let idleNudgeInFlight = false;
/** Companion reaction turns currently generating (no turn capture is armed for
 * these, so the busy predicate needs its own signal). */
let companionTurnsInFlight = 0;
/** Consecutive nudges that produced no spoken line (chose silence, were
 * skipped, or FAILED — e.g. the network is down). Each one doubles the next
 * quiet threshold (capped 8x, so 40s-8min), so an unattended silent call tapers
 * off instead of firing an LLM turn every ~30s forever. Any real conversation
 * activity resets it. */
let idleQuietStreak = 0;
const IDLE_BACKOFF_CAP = 8;
// 260725: proactiveness is a runtime-only Minecraft mode now (never read from
// character metadata), so every call runs the one laid-back nudge window.
function sampleIdleTarget(): number {
  // The tight window applies only to the FIRST nudge after the question
  // (streak 0). If that follow-up also goes unanswered, the normal window and
  // its backoff take over — asking again every 10 seconds is the pressuring
  // behavior this is meant to avoid, not the point of it.
  if (idleQuestionMode()) {
    return QUESTION_NUDGE_MIN_MS + Math.random() * (QUESTION_NUDGE_MAX_MS - QUESTION_NUDGE_MIN_MS);
  }
  return IDLE_NUDGE_MIN_MS + Math.random() * (IDLE_NUDGE_MAX_MS - IDLE_NUDGE_MIN_MS);
}

// ── Inactivity watchdog (260810) ─────────────────────────────────────────────
// Decision logic + constants live in ../voice/inactivityWatchdog (pure,
// tested); this is the mutable session state. Wall-clock timestamps only —
// the tick compares Date.now() against these, never accumulates intervals, so
// a sleep/wake gap collapses into one late evaluation. Both are module-level
// (never component state) so they survive renders; the chained tick is
// session-guarded so it dies with the call.
/** Wall-clock ms of the last real player activity (utterance dispatched,
 * chat typed to an on-call companion, "I'm here", live screenshare). */
let inactivityLastActivityAt = 0;
/** Wall-clock ms the "Are you still there?" popup went up; null while down. */
let inactivityPromptAt: number | null = null;
/** Faster tick while the countdown is showing, so it reads smoothly. */
const INACTIVITY_COUNTDOWN_TICK_MS = 250;

/** Spoken-turn capture. A companion's spoken lines almost always arrive ASYNC
 * through onCompanionText — streamed reply sentences land while send() is still
 * in flight, an in-world routed reply streams back over the chat push, a join
 * greeting or a typed-message reply arrives with no director turn running at
 * all — so the director can never see a turn's lines inline to drive the banter
 * chain. Instead, whoever holds the floor gets a capture: the lines are
 * collected as they arrive, and a short quiet window then finalizes the turn
 * (mirror to peers + hand the floor to a reactor, see chainFromLines). Only ONE
 * is ever pending — deeper reaction turns use the synchronous voiceCompanionTurn
 * path, which returns its lines directly. */
let turnCapture:
  | { seq: number; speakerId: string; depth: number; lines: string[]; timer: number }
  | null = null;
/** Quiet gap after the last captured line before the reaction fires — long
 * enough that a multi-line reply lands as one turn, short enough to keep banter
 * tight. Only starts once the FIRST line has arrived (a reply's own generation
 * latency is seconds, far longer than this). */
const CAPTURE_QUIET_MS = 900;
/** How long to wait for a captured turn to START producing lines before giving
 * up on the chain. Covers the in-game bot's generation latency (~chat timeout);
 * if nothing lands by then the turn produced nothing, so the chain just rests
 * (finalizing with no lines is a harmless no-op). */
const CAPTURE_FIRST_LINE_MS = 22_000;
/** Once a NOT-in-game responder's send() has fully resolved with no spoken
 * line, its empty capture is released after this short grace instead of the
 * full first-line window (see the silent-turn release in runCompanionTurnInner). */
const CAPTURE_SILENT_RELEASE_MS = 1200;
function clearTurnCapture(): void {
  if (!turnCapture) return;
  window.clearTimeout(turnCapture.timer);
  turnCapture = null;
}

/** ORIGIN sequence of each speaker's latest renderer-dispatched generation: the
 * directorSeq current when it was kicked off (recorded by armTurnCapture and
 * the voiceGreet dispatches). Spoken lines land ASYNC through onCompanionText,
 * so this is how a line is dated to its turn: origin !== directorSeq means a
 * barge-in superseded the turn while it generated — the line is still spoken
 * and mirrored, but may never arm or feed a capture (arming at the LIVE seq
 * would pass the seq guard trivially and revive the chain the player just
 * killed). No entry = a generation the renderer never dispatched (an in-world
 * say() routed up): treated as current. The record is released when the turn's
 * capture finalizes, so a later spontaneous line opens a fresh turn again;
 * entries left stale by a barge are overwritten by the speaker's next dispatch. */
const speakerOriginSeq = new Map<string, number>();

function silenceDressing(): void {
  stopRing?.();
  stopRing = null;
  stopAmbience?.();
  stopAmbience = null;
}

/** Resolve a companion's display name (for prompt framing + greetings). */
function nameOf(characterId: string): string {
  return useDataStore.getState().characters.find((c) => c.id === characterId)?.name ?? 'Companion';
}

/** Participant ids → {id, name} pairs for the pure turn-taking helpers. */
function asParticipants(ids: string[]): Participant[] {
  return ids.map((id) => ({ id, name: nameOf(id) }));
}

/**
 * 261204: recent screen lines (ambientCapturedAt) by speaker, so the queue's
 * onAudible, which knows only the speaker and the clip's text, can tell their
 * clips from a reply. The text is matched as a substring because the Kokoro
 * route plays a line one sentence per clip. Bounded rather than consumed: a
 * line can play as several clips, or never (stale, cut by a barge-in).
 */
const ambientLines: Array<{ characterId: string; text: string }> = [];
const AMBIENT_LINES_MAX = 8;
function noteAmbientClip(characterId: string, text: string): void {
  ambientLines.push({ characterId, text });
  if (ambientLines.length > AMBIENT_LINES_MAX) ambientLines.shift();
}
/** True when an audible clip belongs to one of those screen lines. */
function isAmbientClip(characterId: string, text: string | undefined): boolean {
  const clip = text?.trim();
  if (!clip) return false;
  return ambientLines.some((l) => l.characterId === characterId && l.text.includes(clip));
}

/** 261010: the backseat staleness gate for one ambient line (staleGate.ts).
 *  With no capture running there is nothing to compare, so only a line older
 *  than the whole thumbnail history is dropped. */
function staleGate(text: string, capturedAt: number): (when: 'arrival' | 'playhead') => boolean {
  return createStaleGate(text, capturedAt, {
    sceneChangeSince: (at) => backseatCapture()?.sceneChangeSince(at) ?? null,
    // 261204: a screen line from before the player's newest line goes unsaid.
    userSpokeAt: () => backseatCapture()?.lastUserLineAt() ?? null,
  });
}

/** Pitch shift for a companion's TTS clips, as a frequency multiplier (1 = as
 * recorded). Applied locally at playback and pace-preserving, so synthesis is
 * asked for nothing (see shared/voicePitch.ts, lib/voice/pitchBus.ts). */
function pitchRateOf(characterId: string): number {
  if (fishTtsCall && fishOverrideIds.has(characterId)) return 1;
  const character = useDataStore.getState().characters.find((c) => c.id === characterId);
  return voicePitchRate(character ?? { id: characterId, metadata: {} });
}

const wait = (ms: number): Promise<void> => new Promise((r) => window.setTimeout(r, ms));

/** Solo companion hang-up must not clip the goodbye (see the single-call notes). */
const REMOTE_END_GRACE_MS = 1800;
const REMOTE_END_TAIL_MS = 700;
const REMOTE_END_MAX_WAIT_MS = 12_000;
/** Dial theater: let the ring play at least this long before the companion picks
 * up. 260706: 3000 → 1300. 3s of ring was the single largest fixed delay before
 * the first word; the greeting LLM call now runs DURING the ring (see startCall),
 * so a shorter ring lands the first word ~2s after dialing instead of ~8s. */
const MIN_RING_MS = 1300;
/** How long the ring will wait for the mic before starting anyway (260730 — see
 * ringNow in startCall). Normally getUserMedia resolves in well under this; the
 * wait only bites on a first-run permission prompt or a busy device, where a
 * silent dial would read as a broken call button. */
const RING_WITHOUT_MIC_MS = 600;
// 260706 (tasks 2/3): the call stays OUTGOING (ringing, no stopwatch) until the
// companion's first line is actually ready — "connected" should never begin on
// dead air. We poll for the buffered greeting up to this cap, then connect
// anyway so a slow/empty greeting can't hang the dial forever.
const GREETING_READY_CAP_MS = 5000;
// Once connected, hold a beat before the first word — a real "pickup" pause.
// 261128 (T571): the opener's TTS is requested at connect, so it synthesizes
// during this beat and plays as it ends (prefetchPendingTts).
const CONNECT_SPEAK_DELAY_MS = 1000;
/**
 * 260730: hard cap on a call scene's intro hold. The scene backs its arrival
 * callback with its own timer, and this backs THAT: a bug in scene data (a
 * walk that never ends) must degrade to a slightly late greeting, never to a
 * companion who picks up and says nothing.
 */
const INTRO_HOLD_CAP_MS = 8000;
/**
 * Shortest line that still goes down the STREAMING TTS path (see
 * speakCompanionLine). Below this the clip is fetched whole and played from one
 * Blob, which cannot underrun. 24 chars is roughly a second of speech at these
 * voices: long enough that streaming's head start is worth having, short enough
 * that the one-word answers and interjections that were coming out choppy
 * ("you", "are you", "yeah lol") take the safe path. Raise it if choppiness
 * shows up on longer lines; each raise trades a little first-word latency on
 * those lines for buffer safety.
 */
const STREAM_MIN_CHARS = 24;

function friendlyError(err: unknown): string {
  const msg = String((err as Error)?.message ?? err);
  // getUserMedia failures arrive as DOMExceptions whose `message` is often
  // empty — the `name` is the reliable signal (NotAllowedError / NotFoundError).
  const name = (err as { name?: string })?.name ?? '';
  if (/VOICE_NO_SESSION/.test(msg)) return t('Sign in to use voice calls.');
  // 261019: the user's OWN ElevenLabs account answered (direct key route).
  // Checked before the Sei-credit copy: a BYOK user has no Sei credits.
  if (/VOICE_NEEDS_PAID_PLAN/.test(msg)) {
    return t('Free ElevenLabs plans cannot play this voice through your key. Pick one of your own voices.');
  }
  if (/VOICE_ELEVEN_QUOTA/.test(msg)) return t('Your ElevenLabs account is out of credits.');
  if (/VOICE_ELEVEN_KEY_INVALID/.test(msg)) return t('ElevenLabs rejected your key. Check it in Playtime.');
  if (/VOICE_NO_CREDITS/.test(msg)) {
    // 260926: say when free play comes back, not just that it is gone.
    const base = t("You've used this week's credits. Upgrade or top up to keep calling.");
    const reset = currentResetLine();
    return reset ? joinSentences(uiLanguage(), base, reset) : base;
  }
  // 260810: the daily dollar cap was retired 260724, so a voice 429 is the
  // burst rate gate — never claim a daily cap or a tomorrow reset.
  if (/VOICE_RATE_LIMITED/.test(msg)) return t('Too many requests right now. Wait a little and try again.');
  if (/VOICE_NOT_CONFIGURED/.test(msg)) return t('Voice service is not available right now.');
  // BYOK (260726): the curated pool lives in Sei's ElevenLabs account, so the
  // user's own key cannot speak that voice until they add it to their library.
  if (/VOICE_NOT_IN_LIBRARY/.test(msg)) {
    return t('This voice is not in your ElevenLabs library. Add it there, or pick a different voice.');
  }
  if (name === 'NotFoundError' || /device not found/i.test(msg)) {
    return t('No microphone was found. Connect one and try again.');
  }
  // 261023: the mic exists but would not open. On Windows this is most often
  // another app holding it (exclusive mode, a game or chat app's voice), and
  // "try again in a moment" sent people round the same failure several times.
  if (name === 'NotReadableError' || name === 'AbortError' || name === 'OverconstrainedError') {
    return t('Your microphone could not be opened. Close other apps that use it, or pick a different microphone in your sound settings, then try again.');
  }
  if (name === 'NotAllowedError' || /permission/i.test(msg)) {
    // 260929: the fix lives on MicAccessCard (why, Open Settings, and the call
    // starts by itself once access is on), so this line only names the state.
    return t('Microphone access is off for Sei.');
  }
  // 261023: the local speech model's own failures (dictation.ts names them).
  // Before this the download watchdog's message was built and then thrown away.
  if (name === 'TimeoutError') {
    return t('Voice recognition took too long to download. Check your connection and try again.');
  }
  if (name === 'ModelLoadError') {
    return t('Voice recognition could not start. Check your connection and try again.');
  }
  return t('Voice call failed to start. Try again in a moment.');
}

/** Which conversation-language family a local speech pack speaks (pack ids
 * from src/main/speech/packs.ts). */
function isZhPack(packId: string | undefined): boolean {
  return packId === 'tts-zh';
}

/** Notice copy when NO installed local pack can speak (260908): the
 * VOICE_PACK_MISSING sentinel carries the pack id matching the conversation
 * language, so the notice names the exact download instead of a generic
 * "the local voice pack". */
function missingPackNotice(packId: string | undefined): string {
  if (isZhPack(packId)) {
    return t('[voice unavailable, download the Chinese voice pack in Playtime]');
  }
  if (packId === 'tts-kokoro') return t('[voice unavailable, download the Kokoro voice pack in Playtime]');
  if (packId === 'tts-en') {
    return t('[voice unavailable, download the English voice pack in Playtime]');
  }
  return t('[voice unavailable, download the local voice pack in Playtime]');
}

/** Notice copy when a line WAS spoken, but with a substitute pack because the
 * language-matching one is not installed (260908, voice:tts-notice push). */
function substitutePackNotice(push: { missingPackId: string; spokenPackId: string }): string {
  return isZhPack(push.missingPackId)
    ? t('[spoken with the English voice, download the Chinese voice pack in Playtime for a better fit]')
    : t('[spoken with the Chinese voice, download the English voice pack in Playtime for a better fit]');
}

/** Notice copy when a cloud line for the user's OWN ElevenLabs voice was
 * spoken with the character's stand-in Sei voice instead (261020, T158). */
export function ownVoiceStandInNotice(
  reason: 'no-key' | 'key-invalid' | 'voice-missing' | 'quota' | 'plan',
): string {
  switch (reason) {
    case 'no-key':
      return t('[speaking with a Sei voice, add your ElevenLabs key in Playtime to hear their own voice]');
    case 'key-invalid':
      return t('[speaking with a Sei voice, ElevenLabs rejected your key]');
    case 'voice-missing':
      return t('[speaking with a Sei voice, their voice is no longer in your ElevenLabs account]');
    case 'quota':
      return t('[speaking with a Sei voice, your ElevenLabs account is out of credits]');
    case 'plan':
      return t('[speaking with a Sei voice, your ElevenLabs plan cannot use their voice]');
  }
}

/** Notice copy when Kokoro is the chosen local voice but the Fast voices
 * spoke the line instead (261102, kokoro-fallback push). */
export function kokoroFallbackNotice(reason: 'pack-missing' | 'failed'): string {
  return reason === 'pack-missing'
    ? t('[spoken with the Fast voice, download the Kokoro voice pack in Playtime]')
    : t('[spoken with the Fast voice, the Kokoro voice could not load]');
}

/** Notice copy when Fish Audio is the chosen local voice but the Fast voices
 * spoke the line instead (261103, fish-fallback push). */
export function fishFallbackNotice(reason: FishFailureReason): string {
  switch (reason) {
    case 'no-key':
      return t('[spoken with the Fast voice, add your Fish Audio key in Playtime]');
    case 'key-invalid':
      return t('[spoken with the Fast voice, Fish Audio rejected your key]');
    case 'no-credit':
      return t('[spoken with the Fast voice, the Fish Audio free model may have ended, or your account needs credit]');
    case 'busy':
      return t('[spoken with the Fast voice, Fish Audio is busy right now]');
    case 'voice-missing':
      return t('[spoken with the Fast voice, the Fish Audio voice was not found]');
    case 'failed':
      return t('[spoken with the Fast voice, Fish Audio could not be reached]');
  }
}

/** 261120: Fish Audio is the chosen cloud voice but Sei's voices spoke the
 * line instead. */
export function fishCloudFallbackNotice(reason: FishFailureReason): string {
  return reason === 'no-key'
    ? t('[spoken with a Sei voice, add your Fish Audio key in Playtime]')
    : t('[spoken with a Sei voice, Fish Audio could not speak this line]');
}

/** The call notice for one voice:tts-notice push. */
/** 261110: a "Sei voices" line spoken on-device instead (ChatGPT brain). */
export function seiVoicesFallbackNotice(reason: 'no-credits' | 'rate-limited' | 'no-session' | 'failed'): string {
  if (reason === 'no-credits') return t('[Sei voices are used up this week, using voices on this device]');
  return t('[Sei voices are unavailable right now, using voices on this device]');
}

/** 261119: a Voice Library voice the proxy no longer plays; the stand-in Sei
 * voice spoke the line. */
export function libraryVoiceUnavailableNotice(): string {
  return t('[spoken with a similar Sei voice, their Voice Library voice is no longer available]');
}

function ttsNoticeText(push: VoiceTtsNoticePush): string {
  if (push.kind === 'library-voice-unavailable') return libraryVoiceUnavailableNotice();
  if (push.kind === 'own-voice-stand-in') return ownVoiceStandInNotice(push.reason);
  if (push.kind === 'sei-voices-fallback') return seiVoicesFallbackNotice(push.reason);
  if (push.kind === 'kokoro-fallback') return kokoroFallbackNotice(push.reason);
  if (push.kind === 'fish-fallback') return fishFallbackNotice(push.reason);
  if (push.kind === 'fish-cloud-fallback') return fishCloudFallbackNotice(push.reason);
  return substitutePackNotice(push);
}

export const useVoiceStore = create<VoiceState>((set, get) => {
  // Forward the shared mute/deafen toggles into the live pipeline.
  unsubUiMirror = useUiStore.subscribe((s, prev) => {
    if (s.callMuted !== prev.callMuted) {
      dictation?.setMuted(s.callMuted);
      if (get().participants.length) playMuteClick(s.callMuted);
    }
    if (s.callDeafened !== prev.callDeafened) {
      queue?.setOutputMuted(s.callDeafened);
      if (get().status === 'live') {
        if (s.callDeafened) {
          stopAmbience?.();
          stopAmbience = null;
        } else if (!stopAmbience) {
          stopAmbience = startAmbience();
        }
      }
      if (get().participants.length) playMuteClick(s.callDeafened);
    }
  });

  /** Solo companion hang-up: end once nothing is left to say. */
  function maybeFinishRemoteEnd(): void {
    if (remoteEndAt === null) return;
    const s = get();
    if (!s.callCharacterId) {
      remoteEndAt = null;
      remoteDrainedAt = null;
      return;
    }
    const waited = Date.now() - remoteEndAt;
    const drained = pendingTts === 0 && !(queue?.speaking() ?? false);
    if (!drained) {
      remoteDrainedAt = null;
    } else if (remoteDrainedAt === null) {
      remoteDrainedAt = Date.now();
      remoteEndTimers.push(window.setTimeout(maybeFinishRemoteEnd, REMOTE_END_TAIL_MS + 30));
    }
    const tailDone = drained && remoteDrainedAt !== null && Date.now() - remoteDrainedAt >= REMOTE_END_TAIL_MS;
    if ((tailDone && waited >= REMOTE_END_GRACE_MS) || waited >= REMOTE_END_MAX_WAIT_MS) {
      remoteEndAt = null;
      remoteDrainedAt = null;
      const characterId = s.callCharacterId;
      get().endCall('companion_hangup');
      const ui = useUiStore.getState();
      if (ui.view.kind === 'voice-call' && ui.view.characterId === characterId) {
        ui.navigate({ kind: 'chat', characterId });
      }
    }
  }

  /** A companion asked to hang up (end_call). Solo call → drain then end the
   * call; group call → drop just that companion once its goodbye has played. */
  function requestRemoteEnd(characterId: string): void {
    const s = get();
    if (!s.participants.includes(characterId)) return;
    if (s.participants.length > 1) {
      // Let the goodbye clip (already queued) play, then remove just this one.
      remoteEndTimers.push(
        window.setTimeout(() => get().removeParticipant(characterId, 'companion_hangup'), REMOTE_END_GRACE_MS + REMOTE_END_TAIL_MS),
      );
      return;
    }
    if (remoteEndAt !== null) return;
    remoteEndAt = Date.now();
    remoteEndTimers.push(window.setTimeout(maybeFinishRemoteEnd, REMOTE_END_GRACE_MS + 50));
    remoteEndTimers.push(window.setTimeout(maybeFinishRemoteEnd, REMOTE_END_MAX_WAIT_MS + 50));
  }

  /** 261121 (T507): a line that could not be voiced still reaches the
   * player as text. It goes in the caption (joined with the rest of its
   * reply, see nextUnvoicedRun) and `voiceFailing` makes the call screens
   * show captions even when the player turned them off. The text already
   * lands in the chat thread the way every call line does; only the voice
   * was missing. */
  function showUnvoicedLine(characterId: string, text: string): void {
    if (!text.trim() || !get().participants.includes(characterId)) return;
    unvoicedRun = nextUnvoicedRun(unvoicedRun, get().lastSpoken, characterId, text, Date.now());
    set({ lastSpoken: unvoicedRun.caption, lastSpokenId: characterId, voiceFailing: true });
  }

  /** The TTS path `text` takes on this call: Kokoro sentence by sentence, a
   * stream, or one whole clip. speakCompanionLine branches on it and a
   * prefetch (startTtsPrefetch) must have taken the same one. */
  function ttsRouteFor(text: string): TtsPrefetch['route'] {
    if (kokoroTtsCall && sentenceTts && queue) return 'sentences';
    const canStream =
      typeof sei.voiceTtsStream === 'function' &&
      typeof sei.onVoiceTtsChunk === 'function' &&
      // Local TTS (260816): whole WAV clips only — see localTtsCall. Fish
      // Audio (261103) is mp3 and streams.
      (!localTtsCall || fishTtsCall);
    // 260726: a TINY line does not stream. Streaming exists to cut time-to-
    // first-audio on a long clip, and its cost is that playback starts on a
    // buffer that is still filling. On a clip of a few hundred ms there is
    // never a lead to absorb a network hiccup, and the underruns land at the
    // only two places available — the first frames and the last ones before
    // endOfStream. Symptom: "are you" and "you" came out choppy at both ends
    // while full sentences were clean. Under the threshold the whole clip is
    // fetched, then played from one Blob with its silence padding already baked
    // in: no MSE, no underrun, and the latency given up is only the tail of an
    // already-short synthesis.
    //
    // 260731: what made this ACUTE was pitched playback — every pitched
    // character ran playbackRate > 1 (Sui: 1.224) with preservesPitch off, so
    // the renderer drained the buffer faster than the network filled it. The
    // shift is local and pace-preserving now (pitchBus.ts), so clips play at
    // rate 1 and the drain is back to real time. The threshold stays: a short
    // clip has no lead to spare either way, and the latency it trades is small.
    return canStream && text.length >= STREAM_MIN_CHARS && queue ? 'stream' : 'clip';
  }

  /** What main's TTS is asked for `text`: the line plus its place in its reply
   * (`more` / `prev`). The rest of the context is renderer bookkeeping. */
  function ttsRequestFor(
    characterId: string,
    text: string,
    ctx: SpokenLineContext,
  ): { characterId: string; text: string; more?: boolean; prev?: string } {
    const { turn: _turn, confirmId: _confirmId, ambientCapturedAt: _captured, replyTiming: _timing, ...ttsCtx } = ctx;
    return { characterId, text, ...ttsCtx };
  }

  /** 261128 (T571): start a buffered line's TTS now, before it is spoken (see
   * TtsPrefetch). undefined = nothing to start early. */
  function startTtsPrefetch(line: PendingCompanionLine, first: boolean): TtsPrefetch | undefined {
    // The backseat staleness gate may drop the line unsynthesized at speak
    // time, and with no queue nothing is played: neither is worth a request.
    if (!queue || line.ctx.ambientCapturedAt !== undefined) return undefined;
    const route = ttsRouteFor(line.text);
    const req = ttsRequestFor(line.characterId, line.text, line.ctx);
    let prefetch: TtsPrefetch;
    if (route === 'stream') {
      prefetch = { route, started: sei.voiceTtsStream(req), discarded: false };
    } else if (route === 'clip') {
      prefetch = { route, started: sei.voiceTts(req), discarded: false };
    } else {
      // On-device Kokoro synthesizes one sentence at a time (sentenceTts's
      // tail), so only the opener's first sentence starts early: more at once
      // would only compete for the same CPU.
      const firstSentence = first ? sentenceRequests(req)[0] : undefined;
      if (!firstSentence) return undefined;
      prefetch = { route, started: sei.voiceTts(firstSentence), discarded: false };
    }
    // Consumed (and its failure reported) when the line is spoken; until then
    // a rejection must not surface as unhandled.
    (prefetch.started as Promise<unknown>).catch(() => {});
    connectClock.mark('opener_tts_ms');
    return prefetch;
  }

  /** A prefetched line that will not be spoken: nothing of it may ever play.
   * Its clip is simply never used; a stream's chunks are dropped as they
   * arrive (ttsDiscarded). Main has no cancel, so the synthesis itself runs
   * to its end. */
  function discardTtsPrefetch(p: TtsPrefetch | undefined): void {
    if (!p || p.discarded) return;
    p.discarded = true;
    if (p.route !== 'stream') return;
    p.started.then(
      ({ streamId }) => {
        ttsOrphans.delete(streamId);
        if (ttsStreams.has(streamId)) return; // already attached to a line
        if (ttsDiscarded.size > 32) ttsDiscarded.clear();
        ttsDiscarded.add(streamId);
      },
      () => {},
    );
  }

  /** Drop the buffered lines (call start / end), and any TTS they started. */
  function dropPendingCompanionLines(): void {
    for (const line of pendingCompanionLines) discardTtsPrefetch(line.prefetch);
    pendingCompanionLines = [];
  }

  /** Once live, every buffered line without a prefetch starts its TTS. */
  function prefetchPendingTts(): void {
    pendingCompanionLines.forEach((line, i) => {
      if (line.prefetch || !get().participants.includes(line.characterId)) return;
      line.prefetch = startTtsPrefetch(line, i === 0);
    });
  }

  /** Synthesize + display one companion line on the LIVE call, tagged with the
   * speaker so the queue can report per-companion speaking state. `ctx` places
   * the line inside its own reply (previous sibling / whether one follows),
   * which is what main conditions the clip's opening and closing contour on
   * (see ttsContextFor). */
  function speakCompanionLine(
    characterId: string,
    text: string,
    ctx: SpokenLineContext = {},
    prefetch?: TtsPrefetch,
  ): void {
    const mySession = session;
    // 261204: a screen line she said on her own is not the reply, so it
    // neither stops nor times the clock (Backseat turns used to count it).
    const ambient = ctx.ambientCapturedAt !== undefined;
    if (replyClockAt !== null && !ambient) {
      console.log(
        `[sei/voice] reply latency ${Math.round(performance.now() - replyClockAt)}ms ` +
          `(your utterance -> first spoken line). Excludes end-silence + Whisper before it.`,
      );
      replyClockAt = null;
    }
    // 261123: the turn's first line also times its first audio bytes (and
    // carries main's LLM stamps on ctx.replyTiming); see replyClock.ts.
    if (ambient) noteAmbientClip(characterId, text);
    const firstAudio = ambient ? null : replyClock.lineQueued(ctx.replyTiming);
    connectClock.mark('opener_tts_ms'); // unless a prefetch already asked
    connectClock.mark('opener_queued_ms'); // only the call's first line counts
    // Caption is set when this clip reaches the playhead (see the audio queue's
    // onSpeakingChange below), NOT here at enqueue time — otherwise a multi-line
    // reply (or two companions' queued lines) would jump the caption straight to
    // the LAST enqueued line while earlier lines are still being spoken. Threading
    // the text through the queue makes the caption flow in step with the audio.
    pendingTts += 1;

    const surfaceTtsError = (msg: string): void => {
      if (session !== mySession) return;
      // 260810: these lines are user-visible (they render in the call caption
      // area), so they go through t(). And a TTS 429 is the burst rate gate,
      // not a daily cap (that cap was retired 260724).
      // 260908: they land in `callNotice`, NOT `lastSpoken` — a notice about
      // the voice pipeline must render as a system line, never styled (or
      // spoken by the overlay surfaces) as something the companion said.
      if (/VOICE_RATE_LIMITED/.test(msg)) {
        set({ callNotice: t('[voice paused, too many requests right now]') });
      } else if (/VOICE_NO_CREDITS/.test(msg)) {
        set({ callNotice: t('[voice paused, out of credits]') });
      } else if (/VOICE_NOT_IN_LIBRARY/.test(msg)) {
        // BYOK key + a curated-pool voice: every clip fails until they add the
        // voice to their own ElevenLabs library or pick another one (260726).
        set({ callNotice: t('[voice unavailable, this voice is not in your ElevenLabs library]') });
      } else if (/VOICE_NEEDS_PAID_PLAN/.test(msg)) {
        // 261019: free ElevenLabs plan + a Voice Library (pool) voice.
        set({ callNotice: t('[voice unavailable, free ElevenLabs plans cannot use this voice]') });
      } else if (/VOICE_ELEVEN_QUOTA/.test(msg)) {
        set({ callNotice: t('[voice paused, your ElevenLabs account is out of credits]') });
      } else if (/VOICE_ELEVEN_KEY_INVALID/.test(msg)) {
        set({ callNotice: t('[voice unavailable, ElevenLabs rejected your key]') });
      } else if (/VOICE_PACK_MISSING/.test(msg)) {
        // Local TTS (260816): NO installed voice pack can speak this line
        // (main already falls back to any installed pack, 260908). The
        // sentinel carries the pack id that would fit the conversation
        // language, so the notice can name the exact download. Never
        // auto-downloaded mid-call; Settings owns the download prompt.
        const packId = /VOICE_PACK_MISSING:([\w-]+)/.exec(msg)?.[1];
        set({ callNotice: missingPackNotice(packId) });
      } else if (/SPEECH_RUNTIME_FAILED: os_blocked/.test(msg)) {
        // 261127 (issue #59): Windows security (Smart App Control) refused to
        // load the on-device voice runtime. No on-device voice can speak
        // until it is allowed, so point at the voices that need no native code.
        set({ callNotice: t('[voice blocked by Windows security, pick an online voice in Playtime]') });
      } else if (/SPEECH_RUNTIME_FAILED/.test(msg)) {
        // Local TTS (260817, W10): the sherpa-onnx runtime failed to load
        // (e.g. a mac x64 build shipped without the platform package).
        // Without this branch the companion is silently mute on every line.
        set({ callNotice: t('[voice unavailable, local speech cannot run on this install]') });
      } else {
        // 261121 (T507): every other failure (a network error before any
        // audio, a failed clip fetch, a stalled stream) used to set nothing,
        // so a call whose TTS could not download looked silent. The line
        // itself is shown as text (showUnvoicedLine); this says why.
        const kind = genericTtsFailureKind(msg, localTtsCall && !fishTtsCall);
        if (!kind || !voiceFailNotice.failed(Date.now())) return;
        voiceFailNoticeText =
          kind === 'local'
            ? t('[voice could not play this line]')
            : t('[voice could not load, check your connection]');
        set({ callNotice: voiceFailNoticeText });
      }
    };
    // 261121 (T507): set BEFORE the queue slot is failed, so the slot's
    // onDone(false) (lineDone below) knows the line failed rather than was
    // cut off, superseded or found stale. A companion with no voice is not
    // a failure.
    let ttsFailed = false;
    const failLine = (msg: string, failSlot?: () => void): void => {
      if (!/VOICE_DISABLED/.test(msg)) ttsFailed = true;
      failSlot?.();
      surfaceTtsError(msg);
    };
    // Fires when the line's slot leaves the playhead, so an unvoiced line
    // shows in the same order the voice would have spoken it. A stream that
    // stalled part way is shown too: the caption already holds it (from its
    // first audible sample), and the rest of it was never heard.
    const lineDone = (completed: boolean): void => {
      onDone?.(completed);
      if (completed || !ttsFailed || session !== mySession) return;
      showUnvoicedLine(characterId, text);
    };
    const settleTts = (): void => {
      if (session !== mySession) return;
      pendingTts = Math.max(0, pendingTts - 1);
      maybeFinishRemoteEnd();
    };

    // `turn` is queue bookkeeping (drop a superseded turn's unplayed lines),
    // never a synthesis parameter: main's TTS zod would strip it silently, but
    // splitting here keeps the request honest.
    // `confirmId` (260925 backseat act) is bookkeeping too: main asks to hear
    // whether THIS line (a "want me to ...?" control offer) played to its end,
    // and the offer only becomes answerable once it did.
    // `ambientCapturedAt` (261010) is the staleness gate's input, never sent.
    // `replyTiming` (261123) is reply_latency bookkeeping, never sent either.
    const { turn, confirmId, ambientCapturedAt, replyTiming: _replyTiming, ...ttsCtx } = ctx;
    // 261128 (T571): a prefetch started for this line is used only when it
    // took the same route; otherwise it is dropped and the line fetched now.
    const route = ttsRouteFor(text);
    const pre = prefetch && !prefetch.discarded && prefetch.route === route ? prefetch : undefined;
    if (prefetch && !pre) discardTtsPrefetch(prefetch);
    const stale = ambientCapturedAt !== undefined ? staleGate(text, ambientCapturedAt) : undefined;
    const onDone = confirmId
      ? (completed: boolean): void => {
          void sei.backseatLineHeard?.({ characterId, confirmId, completed }).catch(() => {});
        }
      : undefined;
    if (!queue) onDone?.(false);
    // Already stale on arrival (it sat behind a slow turn): never synthesized.
    if (stale?.('arrival')) {
      discardTtsPrefetch(pre);
      onDone?.(false);
      settleTts();
      return;
    }
    if (route === 'sentences' && sentenceTts) {
      void sentenceTts({ characterId, text, ...ttsCtx }, {
        ...(pre?.route === 'sentences' ? { first: pre.started } : {}),
        rate: pitchRateOf(characterId),
        turn,
        onDone: lineDone,
        stale: stale ? () => stale('playhead') : undefined,
        onError: (error) => failLine(String((error as Error)?.message ?? '')),
      }).finally(settleTts);
      return;
    }
    if (route === 'stream' && queue) {
      const slot = queue.enqueueStream(characterId, text, pitchRateOf(characterId), {
        turn,
        onDone: lineDone,
        ...(stale ? { stale: () => stale('playhead') } : {}),
        // A Fish line that falls back to the Fast voices arrives as one WAV,
        // and so does a "Sei voices" line spoken on-device (261110).
        ...(fishTtsCall || seiVoicesCall ? { sniff: true } : {}),
      });
      // The stream's chunks and its terminal error arrive through
      // applyTtsPush; this wrapper tells the line which happened.
      const handle: LineStreamHandle = {
        push: (chunk) => {
          firstAudio?.();
          slot.push(chunk);
        },
        end: () => slot.end(),
        fail: () => slot.fail(),
        error: (msg) => failLine(msg, () => slot.fail()),
      };
      void (pre?.route === 'stream' ? pre.started : sei.voiceTtsStream({ characterId, text, ...ttsCtx }))
        .then(({ streamId }) => {
          if (session !== mySession) {
            handle.fail();
            settleTts();
            return;
          }
          ttsStreams.set(streamId, handle);
          const early = ttsOrphans.get(streamId);
          if (early) {
            ttsOrphans.delete(streamId);
            for (const p of early) applyTtsPush(streamId, p);
          }
        })
        .catch((err) => {
          failLine(String((err as Error)?.message ?? ''), () => handle.fail());
          settleTts();
        });
      return;
    }

    // Reserve the slot NOW, fill it when the clip lands (260729). This path used
    // to enqueue on RESOLVE, which put the line's position in the reply at the
    // mercy of its synthesis time: a short line emitted first was heard after a
    // long one emitted later, because the long one streams and takes its slot
    // instantly. Live: "oh." / "so you're still tweaking me." played backwards,
    // and a five-line reply came out shuffled. `blob: true` keeps the safe
    // fetch-whole playback that STREAM_MIN_CHARS chose (see above); only the
    // bookkeeping moves.
    const slot = queue?.enqueueStream(characterId, text, pitchRateOf(characterId), {
      blob: true,
      turn,
      onDone: lineDone,
      ...(stale ? { stale: () => stale('playhead') } : {}),
    });
    void (pre?.route === 'clip' ? pre.started : sei.voiceTts({ characterId, text, ...ttsCtx }))
      .then((buf) => {
        if (session !== mySession) {
          slot?.fail();
          return;
        }
        firstAudio?.();
        slot?.push(buf);
        slot?.end();
      })
      .catch((err) => {
        failLine(String((err as Error)?.message ?? ''), () => slot?.fail());
      })
      .finally(settleTts);
  }

  /** Speak one companion line on the live call and run the director's capture
   * bookkeeping for it. `originSeq` is the directorSeq current when this line's
   * generation was dispatched (see speakerOriginSeq) — only a CURRENT-origin
   * line may arm or feed the capture; a late line from a superseded turn is
   * spoken and mirrored but must never revive the chain the barge-in killed.
   * A current line landing with NO capture armed is a spoken turn the director
   * didn't run — a join greeting, the reply to a typed message, an in-world
   * say() routed up mid-call — so on a group call, open a capture for it: the
   * rest of the room hears it (mirror) and gets a turn to react. Without this,
   * companions are deaf to every speech path except the mic one (the "Sui does
   * not respond to Lyra" report: Sui never heard Lyra's greeting OR her
   * typed-prompted reply). An armed capture for THIS speaker collects the line
   * and re-arms the quiet timer; the reaction fires once the speaker stops (see
   * armTurnCapture). Any spoken line that cannot own the capture — the floor is
   * another speaker's, or the turn was superseded — is mirrored to the peers
   * immediately: the room heard it, so its transcripts must too, it just takes
   * no floor and chains nothing. */
  function speakAndCapture(
    characterId: string,
    text: string,
    originSeq: number,
    ctx: SpokenLineContext,
    prefetch?: TtsPrefetch,
  ): void {
    speakCompanionLine(characterId, text, ctx, prefetch);
    // 261204: a line the screen-watching companion said on her own (a look,
    // not an answer) is heard by the room but opens no reaction chain. Each
    // look used to arm a capture, so in a group call every screen remark
    // started a run of screenless replies from the others, and the call
    // filled with commentary on commentary. Answers to the player still chain.
    if (!lineOpensChain(ctx)) {
      if (get().participants.length > 1) mirrorLinesToPeers(characterId, [text], null);
      return;
    }
    const current = originSeq === directorSeq;
    // Floor-steal (260708): an armed capture whose speaker has produced NOTHING
    // yet is a pending floor, not a held one. A real spoken line from someone
    // ELSE takes it: without this, a responder that chose silence held the
    // floor for the full CAPTURE_FIRST_LINE_MS (22s), and any line landing in
    // that window — a join greeting, an in-world say() — was mirrored but never
    // chained, so the room audibly heard it and nobody reacted (Sui greeted the
    // call, Marv's empty reply-capture ate the chain, Marv "said nothing").
    // A capture that already has lines keeps the floor; the newcomer's line
    // stays a mirrored interjection as before.
    if (
      current &&
      turnCapture &&
      turnCapture.seq === directorSeq &&
      turnCapture.speakerId !== characterId &&
      turnCapture.lines.length === 0
    ) {
      clearTurnCapture();
    }
    if (current && !turnCapture && get().participants.length > 1) {
      armTurnCapture(directorSeq, characterId, 0);
    }
    if (current && turnCapture && turnCapture.seq === directorSeq && turnCapture.speakerId === characterId) {
      turnCapture.lines.push(text);
      window.clearTimeout(turnCapture.timer);
      turnCapture.timer = window.setTimeout(() => finalizeTurnCapture(), CAPTURE_QUIET_MS);
      return;
    }
    // Spoken but uncaptured (interjection over another speaker's floor, or a
    // superseded turn's straggler): mirror it now or the bystanders permanently
    // miss a line that was audibly said on the call.
    if (get().participants.length > 1) mirrorLinesToPeers(characterId, [text], null);
  }

  /** Flush the lines buffered during the first 'connecting' window. */
  function flushPendingCompanionLines(): void {
    if (pendingCompanionLines.length === 0) return;
    const lines = pendingCompanionLines;
    pendingCompanionLines = [];
    for (const line of lines) {
      if (get().participants.includes(line.characterId)) {
        speakAndCapture(line.characterId, line.text, line.seq, line.ctx, line.prefetch);
      } else {
        discardTtsPrefetch(line.prefetch);
      }
    }
  }

  // ── Turn-taking director ───────────────────────────────────────────────────

  /** Everyone on the call HEARS everything: mirror `speakerId`'s spoken lines
   * into every OTHER companion's transcript so bystanders keep context.
   * `excludeId` skips a companion that receives the lines through its own turn
   * trigger instead (the reactor — voiceCompanionTurn persists them; mirroring
   * there too would double them). null = no exclusion. */
  function mirrorLinesToPeers(speakerId: string, lines: string[], excludeId: string | null): void {
    const speakerName = nameOf(speakerId);
    for (const id of get().participants) {
      if (id === speakerId || id === excludeId) continue;
      for (const l of lines) {
        void sei.voiceObserve?.({ characterId: id, from: speakerName, text: l }).catch(() => {});
      }
    }
  }

  /** Given the lines `speakerId` just spoke at `depth`, mirror them to the other
   * companions for context and hand the floor to the next companion. Ends the
   * chain when the speaker said nothing (a natural lull) or the turn was
   * superseded. Shared by the synchronous paths and the in-world async capture. */
  async function chainFromLines(mySeq: number, speakerId: string, lines: string[], depth: number): Promise<void> {
    if (mySeq !== directorSeq) return;
    const parts = get().participants;
    if (!parts.includes(speakerId)) return;
    if (lines.length === 0) return; // natural lull — the exchange rests here

    // Who takes the floor next. No random stop: with two+ companions the banter
    // keeps going until one has nothing to add (its own turn returns no line),
    // and the player can cut in at any time (barge-in supersedes this chain).
    // 260708: in-game companions are excluded from the reactor pool. They hear
    // every mirrored line inside their game session (main routes voiceObserve
    // into the live session as record-only context, waking on a by-name
    // request) and drive their own reactions there; handing them a standalone
    // chat turn here as well double-drove them with a brain that has no world
    // state. All reactors in-game → the chain rests and the game brains carry
    // the conversation.
    const chainSummons = useDataStore.getState().summons;
    // 261023: the companion watching the screen is excluded the same way, for
    // the same reason: her backseat loop is her brain on this call, and a
    // screenless reaction turn here would double-drive her. She still hears
    // the room (the mirror below records peers' lines into her transcript),
    // and her next look answers with the screen in view.
    const pool = reactorPool(parts, speakerId, chainSummons, useBackseatStore.getState().sharingFor);
    const decision = decideReaction({
      speakerId,
      participants: asParticipants(pool),
      depth,
      lastReactorId,
      // The line just spoken — if it names a peer, that peer is forced to answer.
      text: lines[lines.length - 1],
    });
    const reactorId = decision?.reactorId ?? null;

    // The reactor is excluded from the mirror — it receives the line as its own
    // turn trigger (voiceCompanionTurn persists it), so mirroring there too
    // would double it.
    mirrorLinesToPeers(speakerId, lines, reactorId);

    if (!decision) return;
    lastReactorId = decision.reactorId;
    const lastLine = lines[lines.length - 1];
    await wait(depth === 0 ? CHAIN_GAP_FIRST_MS : CHAIN_GAP_NEXT_MS);
    if (mySeq !== directorSeq) return;
    void runCompanionTurn(mySeq, decision.reactorId, { from: 'companion', fromName: nameOf(speakerId), text: lastLine }, depth + 1);
  }

  /** Arm the spoken-turn capture for `speakerId`: its lines stream in via
   * onCompanionText, which appends to it and re-arms the quiet timer; when the
   * speaker falls quiet the chain fires. If nothing arrives, the timer still
   * fires with no lines and chainFromLines([]) is a harmless no-op, so a stuck
   * turn can never wedge the director. */
  function armTurnCapture(seq: number, speakerId: string, depth: number): void {
    clearTurnCapture();
    // Date the dispatch: lines from this turn arrive later through
    // onCompanionText and resolve their origin here (see speakerOriginSeq).
    speakerOriginSeq.set(speakerId, seq);
    // Wait for the turn to START producing lines (generation latency). Once the
    // first line lands, onCompanionText switches this to the short quiet window.
    const timer = window.setTimeout(() => finalizeTurnCapture(), CAPTURE_FIRST_LINE_MS);
    turnCapture = { seq, speakerId, depth, lines: [], timer };
  }

  function finalizeTurnCapture(): void {
    const cap = turnCapture;
    turnCapture = null;
    if (!cap) return;
    // The turn is complete: release the speaker's dispatch-origin record so a
    // later spontaneous line (an in-world say()) opens a fresh turn again.
    if (speakerOriginSeq.get(cap.speakerId) === cap.seq) speakerOriginSeq.delete(cap.speakerId);
    void chainFromLines(cap.seq, cap.speakerId, cap.lines, cap.depth);
  }

  /** Run one companion's turn, then let the banter chain continue. `incoming` is
   * either the player's utterance or the previous companion's spoken line. */
  async function runCompanionTurn(
    mySeq: number,
    speakerId: string,
    incoming:
      | { from: 'player'; text: string; interrupted?: { line: string } }
      | { from: 'companion'; fromName: string; text: string },
    depth: number,
    opts?: { capture?: boolean },
  ): Promise<void> {
    if (mySeq !== directorSeq) return;
    const parts = get().participants;
    if (!parts.includes(speakerId)) return;
    const peers = parts.filter((id) => id !== speakerId).map(nameOf);

    // Signal the idle-starter clock that a turn is generating (the reaction
    // path arms no capture, so this counter is its only busy signal).
    companionTurnsInFlight += 1;
    try {
      await runCompanionTurnInner(mySeq, speakerId, incoming, depth, peers, opts?.capture !== false);
    } finally {
      companionTurnsInFlight = Math.max(0, companionTurnsInFlight - 1);
    }
  }

  async function runCompanionTurnInner(
    mySeq: number,
    speakerId: string,
    incoming:
      | { from: 'player'; text: string; interrupted?: { line: string } }
      | { from: 'companion'; fromName: string; text: string },
    depth: number,
    peers: string[],
    capture: boolean = true,
  ): Promise<void> {
    let lines: string[] = [];
    try {
      if (incoming.from === 'player') {
        // Same pipeline as typed chat: persists, routes to a live game session if
        // in-world, and speaks each reply via the onCompanionText hook. The
        // capture is armed BEFORE the send because every reply path delivers its
        // spoken lines through onCompanionText while (or long after) send() is
        // in flight — streamed sentences, the blocking reveal loop, an in-world
        // routed reply — and the chain fires from the capture once the responder
        // falls quiet. Chaining from send()'s returned replies instead would
        // race the stream and double-drive the chain. (260708: a multi-bot
        // in-game broadcast passes capture=false — the single capture slot
        // cannot track parallel responders, and replies still speak + mirror
        // through onCompanionText → speakAndCapture.)
        if (capture) armTurnCapture(mySeq, speakerId, depth);
        // 260725 turn-failure retry: a real send() failure on a call used to
        // be pure dead air — the chat store's apology bubble is never spoken,
        // so the companion just froze (the "Marv froze after okay bye" class
        // of report, when the cause IS a failed LLM call). The chat store now
        // hands call-time failures back here (voiceBridge onTurnFailed); we
        // retry the same utterance on a short backoff while the call subtitle
        // shows "Reconnecting…". A new utterance (directorSeq bump), a
        // hang-up, or exhausting the schedule ends the loop; the retried
        // send's replies stream through onCompanionText like any other turn.
        let holdsReconnectSlot = false;
        try {
          for (let attempt = 0; ; attempt += 1) {
            directorSendFailed.delete(speakerId);
            directorSendSeq.set(speakerId, mySeq);
            try {
              await useChatStore
                .getState()
                .send(speakerId, incoming.text, undefined, peers, incoming.interrupted ? { interrupted: incoming.interrupted } : undefined);
            } finally {
              directorSendSeq.delete(speakerId);
            }
            // Success, abort/supersede, or a failure the chat surface kept.
            if (!directorSendFailed.delete(speakerId)) break;
            if (attempt >= TURN_RETRY_DELAYS_MS.length) {
              replyClock.failed(mySeq);
              break;
            }
            if (mySeq !== directorSeq || get().status !== 'live' || !get().participants.includes(speakerId)) break;
            if (!holdsReconnectSlot) {
              holdsReconnectSlot = true;
              reconnectingCount += 1;
              if (!get().reconnecting) set({ reconnecting: true });
            }
            await wait(TURN_RETRY_DELAYS_MS[attempt]);
            if (mySeq !== directorSeq || get().status !== 'live') break;
          }
        } finally {
          // Whichever way the loop exited (reply landed, superseded, gave up),
          // this turn stops contributing to the indicator.
          if (holdsReconnectSlot) {
            reconnectingCount = Math.max(0, reconnectingCount - 1);
            if (reconnectingCount === 0 && get().reconnecting) set({ reconnecting: false });
          }
        }
        // Silent-turn floor release (260708). For a NOT-in-game responder,
        // send() resolving means the whole turn is done — every streamed
        // sentence was already pushed — so a capture still empty here is a
        // turn that chose silence. Shorten its timer from the 22s
        // first-line window (which exists for in-game routed replies that
        // arrive long after send() returns) to a short IPC grace, so the
        // floor and the idle-starter clock free up as soon as the quiet is
        // real. A straggler line landing inside the grace still feeds the
        // capture and re-arms the normal quiet window.
        const st = useDataStore.getState().summons[speakerId];
        // 261130: waiting for the world = answering in the app, like idle.
        const k = st?.kind === 'connecting' && st.stage === 'waiting_world' ? 'idle' : st?.kind;
        if (
          k !== 'online' &&
          k !== 'connecting' &&
          turnCapture &&
          turnCapture.seq === mySeq &&
          turnCapture.speakerId === speakerId &&
          turnCapture.lines.length === 0
        ) {
          window.clearTimeout(turnCapture.timer);
          turnCapture.timer = window.setTimeout(() => finalizeTurnCapture(), CAPTURE_SILENT_RELEASE_MS);
        }
        return;
      } else {
        // Cross-companion reaction: a direct invoke that returns the lines (no
        // push), so the director speaks them here — but only if still current.
        const replies = await sei
          .voiceCompanionTurn?.({ characterId: speakerId, speakerName: incoming.fromName, text: incoming.text, peers, depth })
          .catch(() => [] as { text: string }[]);
        lines = (replies ?? []).map((r) => r.text).filter(Boolean);
        if (mySeq !== directorSeq) return; // barged over while generating
        // Don't let a companion who was dropped mid-generation (end_call, or the
        // user removed them) still speak a queued reaction into the room — that
        // was the "Sui kept talking in the background after she left" bug.
        if (!get().participants.includes(speakerId)) return;
        // Place each line inside its own reply for TTS conditioning (260729),
        // the same way the reveal loop and the idle nudge do.
        if (get().status === 'live') {
          for (let i = 0; i < lines.length; i++) {
            speakCompanionLine(speakerId, lines[i], {
              prev: i > 0 ? lines[i - 1] : undefined,
              more: i < lines.length - 1,
            });
          }
        }
      }
    } catch {
      lines = [];
    }
    await chainFromLines(mySeq, speakerId, lines, depth);
  }

  /** One tick of the idle-starter clock (module-level notes at the constants).
   * Chained setTimeout guarded by the session token, so the chain dies with the
   * call and two calls can never double-tick. */
  function idleTick(mySession: number): void {
    if (session !== mySession) return;
    const s = get();
    const busyConversation =
      (queue?.speaking() ?? false) ||
      pendingTts > 0 ||
      s.userSpeaking ||
      turnCapture !== null ||
      companionTurnsInFlight > 0;
    const busy = s.status !== 'live' || busyConversation || idleNudgeInFlight;
    if (busy) {
      // The conversation is doing something: restart the quiet stretch and give
      // it a fresh randomly-sampled target ("x is sampled every turn"). Real
      // conversation (not the nudge machinery itself) also clears the backoff.
      idleQuietSince = Date.now();
      idleTargetMs = sampleIdleTarget();
      if (busyConversation) idleQuietStreak = 0;
    } else if (
      useUiStore.getState().convoStartersEnabled &&
      // 2 ** not <<: the 32-bit shift goes NEGATIVE at streak 31 and wraps back
      // to 1 at 32, snapping an abandoned overnight call from the 8x backoff to
      // full-rate paid nudges. 2 ** overflows toward Infinity; the cap holds.
      Date.now() - idleQuietSince >= idleTargetMs * Math.min(IDLE_BACKOFF_CAP, 2 ** idleQuietStreak)
    ) {
      void fireIdleNudge(mySession);
    }
    window.setTimeout(() => idleTick(mySession), IDLE_TICK_MS);
  }

  /** The quiet stretch expired: ask one companion to start a topic (or stay
   * silent via silence()). Never preempts real work — main skips the turn if
   * one is in flight for the character, and the reply is dropped here if the
   * player spoke (director sequence) or the call changed while it generated. */
  async function fireIdleNudge(mySession: number): Promise<void> {
    const s = get();
    if (s.status !== 'live' || !s.participants.length) return;
    // In-game companions already have their own idle ticks (their lines reach
    // the call through say()); nudging them here too would double-drive. Pick
    // only from participants NOT in a game session; all in-game → skip.
    const summons = useDataStore.getState().summons;
    // 261023: nor the companion watching the screen. Backseat is her loop:
    // its idle looks already break the quiet, with the screen in view. A
    // nudge here ran a second, screenless turn alongside it, so she talked
    // over her own commentary about something unrelated to the game, and the
    // nudge's end_call could hang up the call in the middle of the share.
    const eligible = idleNudgeEligible(s.participants, summons, useBackseatStore.getState().sharingFor);
    idleNudgeInFlight = true;
    connectClock.closeOpener(); // a nudged line is not the opener
    // Read BEFORE the turn runs and spend it here: main gets a different note
    // for a follow-up, and only one follow-up goes out per question.
    const awaitingAnswer = idleQuestionMode();
    if (awaitingAnswer) idleQuestionNudged = true;
    const mySeq = directorSeq;
    let spoke = false;
    try {
      if (!eligible.length) return;
      // 260725: no per-character proactiveness dial anymore — any eligible
      // companion may start a topic; the random pick keeps the spread.
      const speakerId = eligible[Math.floor(Math.random() * eligible.length)];
      const peers = s.participants.filter((id) => id !== speakerId).map(nameOf);
      const quietSeconds = Math.round((Date.now() - idleQuietSince) / 1000);
      const result = await sei
        .voiceIdleNudge?.({ characterId: speakerId, quietSeconds, peers, awaitingAnswer })
        ?.catch(() => null);
      if (session !== mySession || mySeq !== directorSeq) return; // superseded while generating
      if (get().status !== 'live' || !get().participants.includes(speakerId)) return;
      const nudgeLines = (result?.messages ?? []).filter((r) => r.text);
      for (let i = 0; i < nudgeLines.length; i++) {
        // Group calls: capture opens so the room hears it and may react.
        spoke = true;
        speakAndCapture(speakerId, nudgeLines[i].text, mySeq, {
          prev: i > 0 ? nudgeLines[i - 1].text : undefined,
          more: i < nudgeLines.length - 1,
        });
      }
      // The nudge turn hung up (end_call). Same path as the send() endCall flag
      // and the voice:call-ended push: the goodbye lines just queued above get
      // to finish playing before the companion (or the whole call) drops.
      if (result?.endCall) requestRemoteEnd(speakerId);
    } finally {
      idleNudgeInFlight = false;
      // The next quiet stretch starts now, with a fresh target. A quiet outcome
      // (silence, skip, failure) grows the backoff; a spoken line resets it.
      idleQuietStreak = spoke ? 0 : idleQuietStreak + 1;
      idleQuietSince = Date.now();
      idleTargetMs = sampleIdleTarget();
    }
  }

  /** Real player activity on the call: reset the inactivity clock and retract
   * the "Are you still there?" popup if it is up. Companion speech NEVER calls
   * this — a companion keeping itself alive is the failure mode the watchdog
   * exists for (the 260809 unattended-call flood). */
  /**
   * Cut the companions off (261030: extracted from onBargeIn so the manual
   * interrupt runs the SAME path). Stops the audio, cancels the turn being
   * generated, and aborts a pending backseat line.
   */
  function cutCompanions(): void {
    // The player spoke over the companions: cut playback AND cancel any
    // in-flight banter chain right now. Bumping the director sequence
    // here (not waiting for the utterance to finish transcribing) is what
    // makes two-bot banter interruptible — otherwise the chain kept
    // generating and re-queuing lines while the player talked, so they
    // never actually went quiet (the "not interruptible with two bots"
    // report). dispatchUserTurn bumps the sequence again and starts the
    // responder; a junk/echo barge-in just leaves the floor to the player.
    directorSeq++;
    clearTurnCapture();
    queue?.clear();
    // The caption follows the voice (260806): an interrupted line's
    // caption must vanish WITH the audio, not page on through its
    // remaining chunks and linger. lastSpoken is only read by the
    // caption/overlay surfaces, so clearing it here cannot affect the
    // transcript or the turn itself.
    set({ lastSpoken: '', lastSpokenId: null });
    // Kill the screen-share turn too. Clearing the queue only silences
    // what is already synthesised; a backseat turn still generating
    // would land its line a second later, which reads as the companion
    // carrying on with the sentence she was interrupted in.
    const sharing = useBackseatStore.getState().sharingFor;
    if (sharing) void sei.backseatInterrupt?.(sharing).catch(() => {});
  }

  function noteCallActivity(): void {
    inactivityLastActivityAt = Date.now();
    if (inactivityPromptAt !== null || get().inactivityPrompt) {
      inactivityPromptAt = null;
      set({ inactivityPrompt: false });
    }
  }

  /** One tick of the inactivity watchdog. Chained setTimeout guarded by the
   * session token (same pattern as idleTick), so it dies with the call. All
   * decisions compare wall-clock timestamps (inactivityWatchdog.ts), so a
   * machine that slept 8 hours evaluates once on wake: prompt, then the 10s
   * countdown — never an end without the popup having been shown. */
  function inactivityTick(mySession: number): void {
    if (session !== mySession) return;
    const s = get();
    if (s.status === 'live') {
      const now = Date.now();
      // An active screenshare is continuous presence: the watchdog never
      // fires during one, and resetting the clock here means ending the share
      // restarts the full 10-minute window.
      const sharing = useBackseatStore.getState().sharingFor !== null;
      if (sharing) inactivityLastActivityAt = now;
      const decision = decideInactivity({
        lastActivityAt: inactivityLastActivityAt,
        promptAt: inactivityPromptAt,
        now,
        sharing,
      });
      if (decision === 'end') {
        inactivityPromptAt = null;
        set({ inactivityPrompt: false, inactivitySecondsLeft: 0 });
        // The normal hang-up path, so every teardown (dictation, queue,
        // voiceCallSetActive with connectedMs, UI state) runs as usual.
        get().endCall('inactivity');
        return; // endCall bumped the session; this chain is dead
      }
      if (decision === 'prompt') {
        if (inactivityPromptAt === null) inactivityPromptAt = now;
        const left = countdownSecondsLeft(inactivityPromptAt, now);
        if (!s.inactivityPrompt || s.inactivitySecondsLeft !== left) {
          set({ inactivityPrompt: true, inactivitySecondsLeft: left });
        }
      } else if (s.inactivityPrompt || inactivityPromptAt !== null) {
        // 'ok' with a prompt up (activity landed, or a share started):
        // retract it.
        inactivityPromptAt = null;
        set({ inactivityPrompt: false });
      }
    }
    window.setTimeout(
      () => inactivityTick(mySession),
      inactivityPromptAt !== null ? INACTIVITY_COUNTDOWN_TICK_MS : IDLE_TICK_MS,
    );
  }

  /** A player utterance arrived (from the mic). Barge-in already cleared the
   * audio queue; here we supersede any running chain, mirror the line to the
   * non-responders for context, and kick off the responder's turn. */
  function dispatchUserTurn(text: string, span?: { t0: number; t1: number; speechEnd?: number }): void {
    const parts = get().participants;
    if (!parts.length || get().status !== 'live') return;
    // 261112: the first utterance after a confirmed barge-in is the one that
    // cut the companion off (consumed even when it turns out to be junk).
    const cut = cutTracker.take(Date.now(), span);
    // Reject Whisper hallucinations (echo/breath/silence → "hhhhh", "you",
    // "[BLANK_AUDIO]") before they become a turn: otherwise they inject lines
    // the player never said and, via supersede, delay the real reply.
    // 261213: and forget the screen moment its onset armed (QA R1).
    if (isJunkTranscript(text)) {
      backseatCapture()?.disarmUserGrid();
      return;
    }
    if (cut && parts.includes(cut.speakerId)) interruptStats.note('cut_lines');
    // A confirmed, dispatched utterance is real presence (junk and echo-gated
    // transcripts never reach this line, so phantom audio cannot keep an
    // unattended call alive).
    noteCallActivity();
    replyClockAt = performance.now(); // start the reply-latency clock (see speakCompanionLine)
    connectClock.closeOpener(); // a clip heard after this answers the player
    const mySeq = ++directorSeq; // cancels any in-flight companion chain
    clearTurnCapture(); // a fresh utterance supersedes any pending turn capture
    lastReactorId = null; // fresh utterance: reset the chain's spread memory
    // Whatever they said, the question is no longer hanging (260730).
    idleAwaitingAnswer = false;
    idleQuestionNudged = false;
    set({ lastHeard: text });
    // 260708: EVERY participant gets a real turn for every player utterance —
    // in-game or not. In-game recipients route to their game brain, which
    // carries the group-addressing guidance and decides for itself whether the
    // line is its to answer (this replaced pickResponder for play-while-calling
    // sessions, where STT-mangled names — "Marv" heard as "My bar", "Sui" as
    // "sweet"/"soy" — routed commands to the wrong bot). Off-game recipients
    // run the standalone voice turn, which honors launch() against live LAN
    // state and may yield via "(silence)". Later the same day the director's
    // single-responder flow was dropped for pure-call groups too: routing
    // "both of you join my world" to ONE companion left the other with a
    // transcript row and no turn — it could neither answer nor launch, and the
    // picked one (told the other "spoke" only through the transcript) filled
    // the gap by fabricating a line in the other's voice. The group-call
    // prompt gives every recipient the yield guidance, so a line meant for one
    // companion alone still gets one answer, not N. send() persists the player
    // row before routing, so no separate observe mirror is needed.
    // 260804: a companion who is watching a shared screen answers THROUGH
    // backseat, not through the standalone voice turn.
    //
    // The bug this fixes was two conversations at once. Backseat runs its own
    // turn loop with the grid attached; the director runs its own with the
    // microphone attached; both write to the same chat thread and both speak
    // through the same call. So the player got a companion who could see their
    // screen and never heard a word they said, talking over a companion who
    // could hear them and had no idea what was on screen. Nothing was broken in
    // either loop — there were simply two of them, and neither knew.
    //
    // The share is the more informed of the two (it has the grid, the audio
    // transcript and the window title on top of everything the voice turn has),
    // so the utterance is routed there and the duplicate voice turn is skipped.
    // Anyone else on the call still takes a normal turn.
    const sharingFor = useBackseatStore.getState().sharingFor;
    const capture = sharingFor && parts.includes(sharingFor) ? backseatCapture() : null;
    // 261106 reply_latency: the clock runs until the first audible clip. Only
    // off-game turns that all return can call it silent (in-game replies come
    // back over the push long after the send, and backseat's own loop owns
    // its reply), so those wait for the give-up timer.
    const inGame = parts.some(inGameNow);
    replyClock.utterance(mySeq, inGame ? 'in_game' : capture ? 'backseat' : 'app', span?.speechEnd);
    const directTurns: Promise<void>[] = [];
    for (const id of parts) {
      if (capture && id === sharingFor) {
        // Date the dispatch the way armTurnCapture would, so the reply arriving
        // later through onCompanionText resolves to THIS turn rather than being
        // read as a spontaneous line from an older one.
        if (parts.length === 1) armTurnCapture(mySeq, id, 0);
        else speakerOriginSeq.set(id, mySeq);
        // 260925 act: how close companion audio was, so main can refuse a
        // "yes" to a control offer that may have been a companion's voice.
        const now = Date.now();
        const t0 = span?.t0 ?? now;
        const t1 = span?.t1 ?? now;
        const ttsGapMs = companionAudioGapMs(audibleLines, t0, t1);
        void capture.sendUserTick(text, { ttsGapMs, t0, t1 }).catch(() => {
          /* a dropped tick is a missed answer, never a broken call */
        });
        continue;
      }
      // No director-side turn capture on a multi-recipient broadcast: the
      // capture slot is single and the replies stream back through
      // onCompanionText, which speaks and mirrors them regardless (the first
      // responder to actually produce a line takes the floor there).
      // 261112: only the companion whose line was cut hears this as an
      // interruption; everyone else on the call gets a normal line.
      const interrupted = cut && cut.speakerId === id ? { line: cut.line } : undefined;
      directTurns.push(
        runCompanionTurn(mySeq, id, { from: 'player', text, ...(interrupted ? { interrupted } : {}) }, 0, {
          capture: parts.length === 1,
        }),
      );
    }
    const settles = !inGame && !capture;
    void Promise.allSettled(directTurns).then(() => {
      if (settles) replyClock.settled(mySeq);
    });
  }

  // Chat → voice seam: companion text lands here from BOTH reply paths (send()
  // result + chat:message push), and companion hang-ups from BOTH end_call paths.
  registerVoiceHooks({
    isCallActive: (characterId) => get().participants.includes(characterId),
    onRemoteEndCall: requestRemoteEnd,
    onTurnFailed: (characterId) => {
      // Own the failure only when it belongs to a director-dispatched voice
      // turn that is STILL current — the retry loop in runCompanionTurnInner
      // is awaiting this very send. Typed-composer sends (never in the map)
      // and stale turns keep the chat surface's apology bubble.
      if (directorSendSeq.get(characterId) !== directorSeq) return false;
      if (get().status !== 'live' || !get().participants.includes(characterId)) return false;
      directorSendFailed.add(characterId);
      return true;
    },
    onCompanionText: (characterId, text, ctx) => {
      const s = get();
      if (!s.participants.includes(characterId)) return;
      // Date the line to its turn: the seq current when this speaker's
      // generation was dispatched (armTurnCapture / voiceGreet recorded it). No
      // record = a generation the renderer never dispatched (an in-world say()
      // routed up), which is current by definition.
      const originSeq = speakerOriginSeq.get(characterId) ?? directorSeq;
      // 261127 (T563): the dialed companion's first line is the greeting.
      connectClock.greetLine(characterId, ctx.replyTiming?.llmStartAt);
      // Lines can arrive before the (first) line opens, or while a call scene
      // is still walking the companion on (introHold): buffer, and flush when
      // the gate lifts. Anything outside those two states has no call to speak
      // into and is dropped.
      if (s.status === 'connecting' || (s.status === 'live' && s.introHold)) {
        if (pendingCompanionLines.length < MAX_PENDING_COMPANION_LINES) {
          pendingCompanionLines.push({ characterId, text, seq: originSeq, ctx });
          // 261128 (T571): live but held by a call scene's walk-on: its TTS
          // can start now, so the line is ready the moment she arrives.
          if (s.status === 'live') prefetchPendingTts();
        }
        return;
      }
      if (s.status !== 'live') return;
      // Speak it, and open/feed the director's turn capture so the rest of the
      // room hears it and the banter chain runs (see speakAndCapture).
      speakAndCapture(characterId, text, originSeq, ctx);
    },
    onPlayerText: (characterId, text) => {
      // A message TYPED to an on-call companion (the chat composer mid-call)
      // bypasses dispatchUserTurn, so the director does its bookkeeping here:
      // the player took the floor addressing `characterId`, the others should
      // hear the words, and the reply should chain reactions like any responder
      // turn. Solo calls need none of that (the addressee is the whole room).
      const s = get();
      // Typing to an on-call companion is presence for the inactivity
      // watchdog, solo or group alike; the director bookkeeping below stays
      // group-only.
      if (s.status === 'live' && s.participants.includes(characterId)) noteCallActivity();
      if (s.status !== 'live' || s.participants.length < 2 || !s.participants.includes(characterId)) return;
      const mySeq = ++directorSeq; // the player takes the floor: cancel running banter
      clearTurnCapture();
      lastReactorId = null;
      set({ lastHeard: text });
      for (const id of s.participants) {
        if (id !== characterId) {
          void sei.voiceObserve?.({ characterId: id, from: 'player', text }).catch(() => {});
        }
      }
      armTurnCapture(mySeq, characterId, 0);
    },
    voicePeersFor: (characterId) => {
      const s = get();
      if (!s.participants.includes(characterId)) return [];
      return s.participants.filter((id) => id !== characterId).map(nameOf);
    },
  });

  function applyTtsPush(
    streamId: string,
    push: { chunk?: ArrayBuffer; done?: boolean; error?: string },
  ): void {
    const handle = ttsStreams.get(streamId);
    if (!handle) return;
    if (push.chunk) handle.push(push.chunk);
    if (push.done || push.error) {
      ttsStreams.delete(streamId);
      if (push.error) handle.error(push.error);
      else handle.end();
      pendingTts = Math.max(0, pendingTts - 1);
      maybeFinishRemoteEnd();
    }
  }

  try {
    offTtsChunk = sei.onVoiceTtsChunk?.((push) => {
      if (ttsDiscarded.has(push.streamId)) {
        if (push.done || push.error) ttsDiscarded.delete(push.streamId);
        return;
      }
      if (!ttsStreams.has(push.streamId)) {
        if (ttsOrphans.size > 32) ttsOrphans.clear();
        const list = ttsOrphans.get(push.streamId) ?? [];
        list.push(push);
        ttsOrphans.set(push.streamId, list);
        return;
      }
      applyTtsPush(push.streamId, push);
    }) ?? null;
  } catch {
    /* preload without streaming — buffered path covers it */
  }

  // Substitute-pack notice (260908): the line played, but with a local voice
  // pack that does not match the conversation language. 261020: or with the
  // stand-in Sei voice for an own ElevenLabs voice the key cannot speak. A
  // system notice, not companion speech — see callNotice.
  try {
    offTtsNotice =
      sei.onVoiceTtsNotice?.((push) => {
        if (!get().participants.length) return; // no call surface to show it on
        if (push.kind === 'fish-fallback') {
          if (fishNoticeReasons.has(push.reason)) return;
          fishNoticeReasons.add(push.reason);
        }
        // 261120: once per reason per call (main reports the failure class).
        if (push.kind === 'fish-cloud-fallback') {
          const key = `fish-cloud:${push.reason}`;
          if (fishNoticeReasons.has(key)) return;
          fishNoticeReasons.add(key);
        }
        // 261110: once per call, whatever the reason.
        if (push.kind === 'sei-voices-fallback') {
          if (fishNoticeReasons.has('sei-voices')) return;
          fishNoticeReasons.add('sei-voices');
          // Playtime funnel (261110): the free Sei voices ran out (or failed)
          // and the call fell back to on-device voices. Once per call.
          sei.track('voice_trial_state', {
            state: push.reason === 'no-credits' ? 'used_up' : 'fallback',
            reason: push.reason,
          });
        }
        // 261119: once per companion per call (shape only, no voice name).
        if (push.kind === 'library-voice-unavailable') {
          const key = `library:${push.characterId}`;
          if (fishNoticeReasons.has(key)) return;
          fishNoticeReasons.add(key);
          sei.track('library_voice_fallback', { surface: 'call' });
        }
        set({ callNotice: ttsNoticeText(push) });
      }) ?? null;
  } catch {
    /* preload without onVoiceTtsNotice — the line still plays, just unannotated */
  }

  try {
    offCallEnded =
      sei.onVoiceCallEnded?.(({ characterId }) => requestRemoteEnd(characterId)) ?? null;
  } catch {
    /* preload without onVoiceCallEnded — companion hang-ups just won't land */
  }

  // Usage limit (260730): every companion line on a call is a cloud LLM + TTS
  // call, so once the ledger 402s the call is a dead line anyway. Hang up so
  // the player is not left talking to silence; the HardStopModal (raised by
  // the same push, at the App root) explains what happened.
  try {
    offCreditsHardStop =
      sei.onCreditsHardStop?.(() => {
        const st = useVoiceStore.getState();
        if (st.participants.length > 0 && (st.status === 'live' || st.status === 'connecting')) {
          st.endCall('credits_depleted');
        }
      }) ?? null;
  } catch {
    /* preload without onCreditsHardStop — the popup alone covers it */
  }
  // 261207 (T643a) persona moderation: main refused a cloud interaction with
  // a flagged companion. Product call: end the call with it. On a group call
  // only that companion leaves (the others' personas are fine and the call
  // keeps going); a solo call ends (removeParticipant hangs up on the last).
  // 261207 follow-up: a solo call that ends this way also leaves the call
  // screen for that character's chat, so the popup is not left over a dead
  // call (status idle, timer at 00:00). endCall already stopped capture, the
  // ring and the TTS queue; a dial still booting its dictation sees the
  // session change and stops the mic it just opened.
  try {
    offPersonaBlocked =
      sei.onPersonaBlocked?.((ev) => {
        const st = useVoiceStore.getState();
        if (!st.participants.includes(ev.characterId)) return;
        const solo = st.participants.length === 1;
        st.removeParticipant(ev.characterId, 'persona_flagged');
        if (!solo) return;
        const ui = useUiStore.getState();
        if (ui.view.kind === 'voice-call') ui.navigate({ kind: 'chat', characterId: ev.characterId });
      }) ?? null;
  } catch {
    /* preload without onPersonaBlocked: the popup alone covers it */
  }

  return {
    participants: [],
    callCharacterId: null,
    micBlocked: null,
    dismissMicBlocked: () => set({ micBlocked: null }),
    status: 'idle',
    speaking: false,
    speakingId: null,
    userSpeaking: false,
    reconnecting: false,
    lastHeard: '',
    lastSpoken: '',
    lastSpokenId: null,
    callNotice: '',
    voiceFailing: false,
    error: null,
    connectingDetail: null,
    liveAt: null,
    sttFallbackPrompt: false,
    introHold: false,
    inactivityPrompt: false,
    inactivitySecondsLeft: 0,

    startCall: async (characterId) => {
      const prev = get();
      if (prev.participants.includes(characterId) && prev.status !== 'error') return;
      // A call is already open (or dialing) — add to it rather than restart.
      if (prev.participants.length > 0 && prev.status !== 'error') {
        get().addParticipant(characterId);
        return;
      }

      // 260730: this used to prime the shared AudioContext here, before the mic
      // work below. That turned out to be backwards. The context opened at dial
      // is precisely the one the mic's echo-cancellation reroute then tears
      // down, so priming early guaranteed it was caught by the switch. The
      // context is now created by the first call sound instead, which happens
      // after the mic is up (see ringNow), and callTones waits for the output
      // to be genuinely rendering before it schedules anything.
      const mySession = ++session;
      directorSeq++; // fresh call: invalidate any stale chain token
      clearTurnCapture();
      speakerOriginSeq.clear();
      lastReactorId = null;
      const dialStart = Date.now();
      connectClock.start(characterId);
      liveSince.clear();
      interruptStats.reset();
      cutTracker.clear();
      replyClock.reset();
      pendingTts = 0;
      dropPendingCompanionLines();
      remoteEndAt = null;
      remoteDrainedAt = null;
      ttsStreams.clear();
      ttsOrphans.clear();
      directorSendSeq.clear();
      directorSendFailed.clear();
      reconnectingCount = 0;
      inactivityLastActivityAt = Date.now();
      inactivityPromptAt = null;
      set({
        participants: [characterId],
        callCharacterId: characterId,
        status: 'connecting',
        speaking: false,
        speakingId: null,
        userSpeaking: false,
        reconnecting: false,
        lastHeard: '',
        lastSpoken: '',
        lastSpokenId: null,
        callNotice: '',
        voiceFailing: false,
        error: null,
        connectingDetail: null,
        liveAt: null,
        sttFallbackPrompt: false,
        inactivityPrompt: false,
        inactivitySecondsLeft: 0,
        micBlocked: null,
      });

      // Microphone access (260929), asked HERE, on the Call press and before
      // anything rings, rather than at app boot. On macOS the first call is
      // where the system prompt appears; a denial stops the dial and hands off
      // to MicAccessCard, which dials again by itself once access is on.
      const mic = await micPreflight();
      if (session !== mySession) return;
      connectClock.mark('mic_permission_ms');
      if (mic !== 'ok') {
        set({
          participants: [],
          callCharacterId: null,
          status: 'error',
          error: t('Microphone access is off for Sei.'),
          micBlocked: { characterId, restricted: mic === 'restricted', needsRestart: false },
        });
        return;
      }

      silenceDressing();
      // The ring waits for the MIC, not for the dial (260730). Opening a
      // capture stream with echoCancellation reconfigures the page's audio
      // OUTPUT: Chromium reroutes playback through the echo canceller so it can
      // subtract it from the mic, and whatever was scheduled across that switch
      // is dropped. The mic opens a few hundred ms into dialing, which is
      // exactly the ring's first bar — heard as "the chime is cut off at the
      // start, only audible after a second". It survived the earlier
      // shared-AudioContext fix because the switch happens on EVERY dial, warm
      // context or not, which is why it was broken "always" and not just on the
      // first call of a session.
      const ringNow = (): void => {
        if (session !== mySession || stopRing) return;
        stopRing = startRingtone();
        // The pitch shifter is built here for the SAME reason the ring is:
        // it lives on the same shared context, and a worklet created across
        // the echo-canceller reroute comes up attached to an output being
        // torn down. Fire-and-forget, and seconds ahead of the first TTS
        // clip; if it is somehow not ready when one lands, that clip plays
        // unshifted rather than waiting (see pitchBus.ts).
        warmPitchBus();
      };
      // If the mic is slow (a first-run permission prompt, a busy device), ring
      // anyway rather than leave the dial silent: a clipped ring beats none.
      const ringFallback = window.setTimeout(ringNow, RING_WITHOUT_MIC_MS);

      void sei.voiceCallSetActive({ characterId, active: true }).catch(() => {});

      // Ask main to have the companion greet FIRST — fired NOW, before the local
      // Whisper model boots (the await below), so the greeting's Haiku + TTS
      // round-trip overlaps model load instead of starting after it. That model
      // bootup is the single largest unavoidable delay; running the greeting in
      // parallel with it is what lets the first word land right as we connect.
      // The reply arrives via onCompanionText while status is still 'connecting'
      // and is buffered into pendingCompanionLines, then spoken once we go live.
      speakerOriginSeq.set(characterId, directorSeq); // date the greet's lines
      void sei.voiceGreet?.(characterId)?.catch(() => {});
      // Main greets over the bot's port when this companion is in a game
      // (index.ts greetVoiceCall), else with a standalone turn.
      connectClock.note({
        greetPath: useDataStore.getState().summons[characterId]?.kind === 'online' ? 'in_game' : 'app',
      });

      queue = createAudioQueue(
        (speaking, cid, text) => {
          if (session !== mySession) return;
          // Only the STOP is published from here. A slot reaching the playhead
          // is not a sound: for a streamed clip the TTS request has not even
          // been sent yet, so lighting the ring (and the caption, and the call
          // scene's mouth) here put all three ahead of the audio by a whole
          // synthesis round trip. The start is published from onAudible below.
          if (!speaking) set({ speaking: false, speakingId: null });
          // Track whether the floor was handed back with a question on it
          // (260730) — read by sampleIdleTarget and sent to main with the
          // nudge. Set from the line that actually REACHES the playhead, so a
          // question that was cut off by a barge-in never counts as asked.
          if (speaking && text) {
            const asks = endsWithQuestion(text);
            if (asks !== idleAwaitingAnswer) idleQuestionNudged = false;
            idleAwaitingAnswer = asks;
          }
          // Hold still tracks the SLOT, not the audio: the synthesis gap before
          // a clip's first byte must keep the stiffer barge bar, or a noise in
          // that gap trips the much lower normal speech threshold instead. The
          // grace window inside the hold is armed separately, below.
          dictation?.setHold(speaking);
          // Echo gate: playback stopped, so every open audible window closes.
          if (!speaking) closeAudibleLines();
          if (!speaking) maybeFinishRemoteEnd();
        },
        (cid, text) => {
          if (session !== mySession) return;
          // First audible sample of this clip: the companion is talking NOW.
          // Everything the player can see of that lands together here, so the
          // caption advances with the voice rather than ahead of it.
          // 261121: audio is back, so the voice-failure notice (if it is
          // the one up) and the forced captions go.
          unvoicedRun = null;
          const clearNotice = voiceFailNotice.audible() && get().callNotice === voiceFailNoticeText;
          set({
            speaking: true,
            speakingId: cid,
            ...(text ? { lastSpoken: text, lastSpokenId: cid } : {}),
            ...(get().voiceFailing ? { voiceFailing: false } : {}),
            ...(clearNotice ? { callNotice: '' } : {}),
          });
          // Echo gate: this exact text is now coming out of the speakers, so
          // the mic hearing these words back is her, not the player.
          if (text) noteAudibleLine(text);
          if (!isAmbientClip(cid, text)) replyClock.audible();
          if (connectClock.audible()) logConnectTiming();
          dictation?.armBargeGrace();
        },
      );
      queue.setOutputMuted(useUiStore.getState().callDeafened);
      sentenceTts = createSentenceTts(queue, (request) => sei.voiceTts(request), () => session === mySession);

      // 260709: conversation language — picks the local Whisper model
      // (English-only tiny.en vs multilingual base) and pins its decode
      // language. Read at call start; the value is auto-detected from voice
      // by main (260725, voice/languageAutoSwitch.ts), so a mid-call switch
      // applies from the next call. Best-effort: a failed config read falls
      // back to English rather than blocking the dial.
      // 260725: the same read feeds the STT policy (sttPolicy.ts) — whether the
      // local Whisper worker boots at all, and whether cloud Scribe is wired.
      // 261128 (T571): this read and the two status reads below are
      // independent, so all three go out together and are awaited in order
      // (one round trip to main instead of three). Each keeps its own
      // fallback, exactly as when they ran one after another.
      const callCfgRead = sei.getConfig().catch(() => null);
      const elevenKeyRead = (async () => (await sei.voiceElevenKeyStatus?.())?.present === true)();
      const speechPackRead = (async () => sei.speechPackStatus?.())();
      // Settled below; until then a rejection is not unhandled.
      elevenKeyRead.catch(() => {});
      speechPackRead.catch(() => {});
      const callCfg = await callCfgRead;
      if (session !== mySession) return;
      // 261116: the player's language (chat_language, else the UI language).
      const chatLanguage = userChatLanguage(callCfg);
      // Local TTS route (260816): the same read decides how this call's clips
      // are synthesized. See localTtsCall.
      // 260908: BYOK on the ElevenLabs engine with NO key stored also counts —
      // main falls back to any installed local voice pack there, and those
      // clips are WAV, which cannot ride the streaming audio/mpeg pipeline.
      // (A dev shell's SEI_TTS_DEV_KEY still routes ElevenLabs in main; the
      // cost of counting it here is only whole-clip playback, dev-only.)
      let elevenKeyPresent = false;
      try {
        elevenKeyPresent = await elevenKeyRead;
      } catch {
        /* status read failed → assume absent, which only costs streaming */
      }
      if (session !== mySession) return;
      // 261110: "Sei voices" with the ChatGPT brain streams the proxy's mp3
      // like a cloud call; a line it cannot speak arrives as one on-device
      // WAV chunk, which the stream player sniffs (seiVoicesCall).
      seiVoicesCall = seiVoicesActive(callCfg);
      localTtsCall =
        !seiVoicesCall &&
        (callCfg?.ai_backend_kind ?? 'cloud-proxy') === 'local' &&
        (callCfg?.tts_engine === 'local' || !elevenKeyPresent);
      // 261102: Kokoro lines go sentence by sentence (slower synthesis, so
      // the first sentence plays while the next one generates).
      kokoroTtsCall = localTtsCall && localTtsModel(callCfg) === 'kokoro';
      // 261103: Fish Audio only when it is really the engine (tts_engine
      // 'local'), not the no-ElevenLabs-key fallback above.
      fishTtsCall =
        localTtsCall && callCfg?.tts_engine === 'local' && localTtsModel(callCfg) === 'fish';
      fishOverrideIds = new Set(fishTtsCall ? Object.keys(callCfg?.fish_voice_overrides ?? {}) : []);
      fishNoticeReasons.clear();
      voiceFailNotice.reset();
      voiceFailNoticeText = '';
      unvoicedRun = null;
      // 260725: kind from the fresh config read (main truth), not the display
      // store — the store can be UNKNOWN (null) at call time.
      // 260816 SenseVoice: the policy also reads whether the SenseVoice pack is
      // on disk (best-effort — a failed status read just means Whisper, which
      // is the model-missing rule anyway) and the app UI language.
      let sensevoiceReady = false;
      try {
        const status = await speechPackRead;
        sensevoiceReady = status?.packs?.['stt-sensevoice']?.state === 'ready';
      } catch {
        /* absent bridge / failed read → whisper behavior */
      }
      if (session !== mySession) return;
      connectClock.mark('setup_reads_ms');
      const policy = sttPolicy(callCfg, callCfg?.ai_backend_kind ?? 'cloud-proxy', {
        uiLanguage: callCfg?.ui_language,
        language: chatLanguage,
        sensevoiceReady,
      });
      connectClock.note({ sttLocal: policy.localModel });
      // The SenseVoice local leg: utterance PCM → main-side sherpa. Text comes
      // back already normalized (main applies the same normalizeSttText as the
      // cloud path).
      const senseVoiceTranscribe = async (audio: Float32Array): Promise<string> => {
        const res = await sei.speechSttTranscribe?.({
          pcm: audio.buffer.slice(0, audio.byteLength) as ArrayBuffer,
          sampleRate: 16000,
        });
        return res?.text ?? '';
      };

      // Cloud STT (260724): race ElevenLabs Scribe against the local Whisper
      // worker for every utterance (dictation/sttArbiter own the policy; local
      // is always the fallback, so this can only improve transcripts). One
      // {unavailable} answer (signed out + no dev key, no credits, daily cap)
      // turns it off for the remainder of this call — no per-utterance
      // re-probing of a dead surface.
      let cloudSttOff = false;
      // 260725: 'no-credentials' means cloud STT can never work this call
      // (signed out, or BYOK with no ElevenLabs key and no dev key) — that
      // disable stays SILENT: in 'none' mode it must not raise the backup-
      // model prompt the way a genuine upstream failure does.
      let cloudSttSilentOff = false;
      const cloudTranscribe = async (audio: Float32Array, hint?: SttHint): Promise<string | CloudPass | null> => {
        if (cloudSttOff || !sei.voiceStt) return null;
        try {
          // Language (260725): main persists a confident repeated detection
          // into UserConfig.chat_language (voice/languageAutoSwitch.ts), which
          // is how the conversation language switches now that the picker UI
          // is gone. 261202: main also pins the pass to the player's language
          // when it has its own script (sttPinLanguage), read per pass. The
          // next call start re-reads the config for the local model choice.
          const res = await sei.voiceStt({
            pcm: audio.buffer.slice(0, audio.byteLength) as ArrayBuffer,
          });
          if ('unavailable' in res) {
            cloudSttOff = true;
            const { reason } = res as { unavailable: true; reason?: 'no-credentials' | 'upstream' };
            if (reason === 'no-credentials') cloudSttSilentOff = true;
            return null;
          }
          // A barge burst Scribe was unsure of is her echo it made a word of
          // (dictation.ts burstWordUnsure): no word, not an interrupt.
          const text = cloudPassText(res, hint);
          if (text !== res.text) {
            console.log(
              `[sei/voice] barge: unsure burst word dropped (logprob ${res.minWordLogprob?.toFixed(2)}) — "${res.text.slice(0, 40)}"`,
            );
          }
          // 261127: a bare laughter tag; the arbiter keeps it only when the
          // clip had a voice in it (dictation.ts laughHasVoice).
          const audioEvent = (res as { audioEvent?: 'laugh' }).audioEvent;
          return audioEvent === 'laugh' && text ? { text, audioEvent } : text;
        } catch {
          return null; // transient — local covers this utterance, retry on the next
        }
      };

      // 261213 (QA R8): during a share, a filler-only utterance ("so um")
      // waits a moment for the rest of the sentence instead of becoming a
      // turn of its own (fillerHold.ts).
      const fillerHold = createFillerHold({
        deliver: (text, span) => {
          if (session !== mySession) return;
          const s = get();
          if (s.status !== 'live' || !s.participants.length) return;
          dispatchUserTurn(text, span);
        },
        onDrop: () => backseatCapture()?.disarmUserGrid(),
        speaking: () => get().userSpeaking,
        enabled: () => useBackseatStore.getState().sharingFor !== null,
      });
      try {
        dictation = await createDictation({
          language: chatLanguage,
          burstLanguage: burstLanguageFor(
            callCfg?.chat_language,
            callCfg?.ui_language,
            typeof navigator !== 'undefined' ? navigator.language : undefined,
          ),
          // 261127 Settings > Microphone: device + sensitivity.
          micDeviceId: micDeviceIdOf(callCfg?.mic_device_id),
          gateScale: micGateScale(callCfg?.mic_sensitivity),
          onMicFallback: () => {
            if (session !== mySession) return;
            set({ callNotice: t('[using the default microphone, the one picked in Settings is not connected]') });
            try {
              sei.track('mic_device_fallback', { surface: 'call' });
            } catch {
              /* analytics is never load-bearing */
            }
          },
          onAudioEvent: (kept) => {
            if (session !== mySession) return;
            interruptStats.note(kept ? 'laugh_kept' : 'laugh_dropped');
          },
          // 261202: a slow speaker's pause (dictation.ts CONTINUE_MAX_GAP_MS).
          onContinuation: (kind) => {
            if (session !== mySession) return;
            interruptStats.note(kind);
          },
          // Output path settled — safe to schedule the ring (see ringNow).
          onMicReady: () => {
            window.clearTimeout(ringFallback);
            if (session === mySession) connectClock.mark('mic_open_ms');
            ringNow();
          },
          // Mode matrix (sttPolicy.ts): cloud users without the local-fallback
          // opt-in run 'none' (Scribe-only, no model download); everyone else
          // runs 'eager' (today's race). BYOK with stt_engine 'whisper' drops
          // cloudTranscribe entirely.
          localModel: policy.localModel,
          // 260816: SenseVoice serves the local leg via main when the policy
          // picked it (BYOK stt_engine 'sensevoice', or the zh-UI cloud
          // fallback); the arbiter race itself is unchanged.
          localEngine: policy.localEngine,
          mainTranscribe: policy.localEngine === 'sensevoice' ? senseVoiceTranscribe : undefined,
          cloudTranscribe: policy.useCloud ? cloudTranscribe : undefined,
          onCloudSttFailure:
            policy.localModel === 'none'
              ? () => {
                  if (session !== mySession) return;
                  if (cloudSttSilentOff) return; // no-credentials: stay quiet
                  set({ sttFallbackPrompt: true });
                }
              : undefined,
          onStatus: (status, detail) => {
            if (session !== mySession) return;
            set({ connectingDetail: status === 'loading-model' && detail ? detail : null });
          },
          onUtterance: (text, span) => {
            if (session !== mySession) return;
            const s = get();
            if (s.status !== 'live' || !s.participants.length) return;
            // The director handles addressing, mirroring, and the reply chain.
            fillerHold.offer(text, span);
          },
          // Speakers-into-the-mic filter (260807): her own leaked TTS and the
          // shared screen's audio must not become "the player said ...".
          echoCheck: micEchoCheck,
          // Stage one (260804): something that might be the player crossed a low
          // bar. Duck, do not clear — the seq is NOT bumped and no chain is
          // cancelled, because this is retractable and half of these are a
          // cough. The player perceives this as the interrupt; onBargeIn below
          // is only the bookkeeping that follows a confirmed word.
          onBargeSuspect: () => {
            if (session !== mySession) return;
            interruptStats.note('ducks');
            queue?.duck(true);
          },
          onBargeAbort: (reason) => {
            if (session !== mySession) return;
            if (reason === 'echo') interruptStats.note('echo_rejected');
            else if (reason === 'no_voice' || reason === 'no_word') interruptStats.note(reason);
            queue?.duck(false);
          },
          onBargeIn: () => {
            if (session !== mySession) return;
            interruptStats.note('cuts');
            // 261112: remember whose line was audible (read before
            // cutCompanions clears the caption), so the words that cut it
            // reach that companion marked as an interruption.
            {
              const s = get();
              const speaker = s.speaking ? s.speakingId : null;
              cutTracker.note(speaker, s.lastSpokenId === speaker ? s.lastSpoken : '', Date.now());
            }
            cutCompanions();
          },
          // 261030: during a share the room floor is mostly the game's audio,
          // so the barge bars stop scaling with it (dictation.ts bargeBars).
          shareActive: () => useBackseatStore.getState().sharingFor !== null,
          onSpeechActive: (active) => {
            // Light the caller's own avatar ring while they talk (same ring the
            // companions get). Muted → never lit, even if a frame leaks through.
            if (session !== mySession) return;
            // 260724 latency: speech just OPENED — prewarm the voice upstream
            // now so the STT request at utterance-end (and the TTS reply after)
            // lands on a warm connection. Throttled in main; fire-and-forget.
            if (active) void sei.voiceSttPrewarm?.().catch(() => {});
            // Keep the frame from when they STARTED talking: their line's grid
            // is taken as they finish (the newest frame is now), and reaches
            // back to this moment as history (261213, QA R1).
            if (active) backseatCapture()?.armUserGrid('voice');
            const speaking = active && !useUiStore.getState().callMuted;
            // 261204: the screen looks wait while the player talks.
            backseatCapture()?.setPlayerSpeaking(speaking);
            set({ userSpeaking: speaking });
          },
        });
      } catch (err) {
        if (session !== mySession) return;
        queue?.stop();
        queue = null;
        silenceDressing();
        void sei.voiceCallSetActive({ characterId, active: false }).catch(() => {});
        // Analytics (260828): the call pipeline failed to come up (mic denied,
        // capture init, dictation boot). A superseded/ended session returned
        // above, so this is a genuine failure, not a hang-up. Shape only: a
        // fixed class token, never the error text the user sees.
        // 261023: plus WHERE it failed — `stage` and a fixed-vocab
        // `error_name` (callSetupFailure.ts), and which STT path the call was
        // booting, so the Windows failure rate can be split into a refused
        // mic, a busy or missing mic, and a speech model that never loaded.
        sei.track('surface_error', {
          surface: 'voice',
          error_class: 'call_setup_failed',
          character_id: characterId,
          ...callSetupFailureProps(err),
          stt_local: policy.localModel,
          stt_engine: policy.localEngine,
        });
        // A refused mic gets the card, not just a line of text (260929). If
        // macOS already reports access as granted, the grant has not reached
        // this process, so the card offers a restart instead of Settings.
        let micBlocked: MicBlocked | null = null;
        if (isPermissionRefusal(err)) {
          const status = await sei.permissionsStatus('mic').catch(() => 'unknown');
          if (session !== mySession) return;
          micBlocked = {
            characterId,
            // Restricted means Screen Time / MDM, a macOS-only answer.
            restricted: sei.platform === 'darwin' && status === 'restricted',
            needsRestart: sei.platform === 'darwin' && status === 'granted',
          };
        }
        set({
          participants: [],
          callCharacterId: null,
          status: 'error',
          error: friendlyError(err),
          connectingDetail: null,
          micBlocked,
        });
        return;
      }

      if (session !== mySession) {
        dictation.stop();
        dictation = null;
        return;
      }
      connectClock.mark('stt_ready_ms');
      dictation.setMuted(useUiStore.getState().callMuted);

      // Stay OUTGOING (ringing, no stopwatch) until the min ring has elapsed AND
      // the companion's first line is buffered and ready to play — so "connected"
      // never starts on dead air (tasks 2/3). The greeting was fired at dial time
      // and generates during model bootup, so it is usually already waiting here;
      // the cap only bites if it is slow or produced nothing, and connects anyway.
      const ringLeft = MIN_RING_MS - (Date.now() - dialStart);
      if (ringLeft > 0) {
        await wait(ringLeft);
        if (session !== mySession) return;
      }
      const greetDeadline = Date.now() + GREETING_READY_CAP_MS;
      while (pendingCompanionLines.length === 0 && Date.now() < greetDeadline) {
        await wait(80);
        if (session !== mySession) return;
      }

      // Connected: the stopwatch starts HERE, the moment we are actually ready.
      connectClock.connected({ minRingMs: MIN_RING_MS, greetingTimedOut: pendingCompanionLines.length === 0 });
      const now = Date.now();
      liveSince.set(characterId, now);
      interruptStats.join(characterId);
      // Tell main the call is live (260926): it closes the call itself on an
      // account switch and needs the same stopwatch start to time it.
      void sei.voiceCallSetActive({ characterId, active: true, live: true }).catch(() => {});
      silenceDressing();
      if (!useUiStore.getState().callDeafened) {
        playConnectedChime();
        stopAmbience = startAmbience();
      }
      set({ status: 'live', connectingDetail: null, liveAt: now });
      // 261128 (T571): the buffered opener's TTS starts NOW, so it synthesizes
      // during the pickup beat below (or a call scene's walk-on) instead of
      // after it. When the lines are handed to the queue they use it.
      prefetchPendingTts();

      // Idle conversation starter: the quiet clock starts at connect (the
      // greeting about to play immediately resets it anyway) and ticks for the
      // life of the call — the session guard kills the chain at hang-up.
      idleQuietSince = now;
      idleAwaitingAnswer = false; // module state: never inherit the last call's
      idleQuestionNudged = false;
      idleTargetMs = sampleIdleTarget();
      idleQuietStreak = 0;
      window.setTimeout(() => idleTick(mySession), IDLE_TICK_MS);

      // Inactivity watchdog: armed only while the call is live; the session
      // guard tears the chain down at hang-up. The clock starts at connect.
      inactivityLastActivityAt = now;
      inactivityPromptAt = null;
      window.setTimeout(() => inactivityTick(mySession), IDLE_TICK_MS);

      // A one-second beat after "connected" before the companion speaks — a real
      // pickup pause. The opener's TTS was requested at connect (above), so
      // its first audio is usually waiting by the time the beat ends.
      await wait(CONNECT_SPEAK_DELAY_MS);
      if (session !== mySession) return;
      // A call scene still walking the companion on keeps the lines buffered;
      // its setIntroHold(false) does this flush instead.
      if (!get().introHold) flushPendingCompanionLines();
    },

    addParticipant: (characterId) => {
      const s = get();
      if (s.participants.includes(characterId)) return;
      if (s.participants.length === 0) {
        void get().startCall(characterId);
        return;
      }
      const peerNames = s.participants.map(nameOf); // names already on the call
      const joinerName = nameOf(characterId);
      set({ participants: [...s.participants, characterId] });
      liveSince.set(characterId, Date.now());
      interruptStats.join(characterId);
      // A join is live the moment it lands (no ring), so open + live in one.
      void sei.voiceCallSetActive({ characterId, active: true, live: true }).catch(() => {});
      // Tell the companions already on the call that someone joined, so they know
      // it is now a bigger room and act accordingly (their next turn's voicePeers
      // will include the newcomer, but this lands the fact in their transcript now).
      for (const id of s.participants) {
        void sei.voiceObserve?.({ characterId: id, from: joinerName, text: 'just joined the call.' }).catch(() => {});
      }
      // Greet the room (once the line is actually live). A companion added while
      // still dialing simply joins; the primary's greeting covers the opening.
      if (s.status === 'live') {
        speakerOriginSeq.set(characterId, directorSeq); // date the greet's lines
        void sei.voiceGreet?.(characterId, peerNames)?.catch(() => {});
      }
    },

    removeParticipant: (characterId, reason = 'companion_hangup') => {
      const s = get();
      if (!s.participants.includes(characterId)) return;
      const next = s.participants.filter((id) => id !== characterId);
      if (next.length === 0) {
        // The last one leaving ends the call: one teardown, one reason.
        get().endCall(reason);
        return;
      }
      if (useBackseatStore.getState().watch?.characterId === characterId) {
        useBackseatStore.getState().stopWatch();
      }
      // 261023: a share belongs to the companion it shows the screen to. One
      // who left the call must not keep watching (and commenting into a chat
      // thread nobody is looking at) for the rest of the call.
      if (useBackseatStore.getState().sharingFor === characterId) {
        void useBackseatStore.getState().stopSharing('companion_left');
      }
      // A membership change is a barge point: cancel any in-flight companion chain
      // so the departing companion's queued reaction can't still fire (the
      // "she left but kept talking in the background" bug), and so a chain that
      // was about to hand the floor to the now-absent companion stops cleanly.
      // The seq bump and the capture clear travel TOGETHER at every barge point:
      // a stale armed capture blocks speakAndCapture from arming a fresh one
      // (it only arms when null) and fails its seq guard, so later companion
      // lines would speak but never mirror to the peers again.
      directorSeq++;
      clearTurnCapture();
      speakerOriginSeq.delete(characterId);
      if (lastReactorId === characterId) lastReactorId = null;
      const since = liveSince.get(characterId);
      liveSince.delete(characterId);
      void sei
        .voiceCallSetActive({
          characterId,
          active: false,
          ...(since !== undefined
            ? { connectedMs: Date.now() - since, ...interruptsFor(characterId), ...connectFor(characterId) }
            : {}),
          reason,
        })
        .catch(() => {});
      set({
        participants: next,
        callCharacterId: next[0],
        ...(get().speakingId === characterId
          ? { speaking: false, speakingId: null }
          : {}),
      });
    },

    endCall: (reason = 'user_hangup') => {
      const { participants } = get();
      session += 1;
      // A share waiting for its game's window (261004) belongs to this call:
      // the window opening after the call is over must not start one.
      useBackseatStore.getState().stopWatch();
      // 261023: and so does a running share. Only the hang-up button used to
      // stop it, so a call that ended any other way (the companion hanging
      // up, the inactivity watchdog, the usage limit) left capture running
      // and the companion commenting into a call that was gone. Stopped
      // first, so capture ends before the call does (as the button did).
      // Sharing requires a call, so any share goes (as the button did).
      const bs = useBackseatStore.getState();
      if (bs.sharingFor) void bs.stopSharing(backseatReasonForCallEnd(reason));
      directorSeq++; // cancel any running companion chain (bump + clear travel together)
      replyClock.end();
      clearTurnCapture();
      speakerOriginSeq.clear();
      lastReactorId = null;
      pendingTts = 0;
      dropPendingCompanionLines();
      remoteEndAt = null;
      remoteDrainedAt = null;
      for (const t of remoteEndTimers) window.clearTimeout(t);
      remoteEndTimers = [];
      silenceDressing();
      if (participants.length) playHangupChime();
      ttsStreams.clear();
      ttsOrphans.clear();
      dictation?.stop();
      dictation = null;
      queue?.stop();
      queue = null;
      const now = Date.now();
      for (const id of participants) {
        const since = liveSince.get(id);
        void sei
          .voiceCallSetActive({
            characterId: id,
            active: false,
            ...(since !== undefined ? { connectedMs: now - since, ...interruptsFor(id), ...connectFor(id) } : {}),
            reason,
          })
          .catch(() => {});
      }
      liveSince.clear();
      connectClock.reset();
      directorSendSeq.clear();
      directorSendFailed.clear();
      reconnectingCount = 0;
      window.clearTimeout(introHoldTimer);
      inactivityPromptAt = null;
      inactivityLastActivityAt = 0;
      set({
        participants: [],
        callCharacterId: null,
        status: 'idle',
        speaking: false,
        speakingId: null,
        userSpeaking: false,
        reconnecting: false,
        lastHeard: '',
        lastSpoken: '',
        lastSpokenId: null,
        callNotice: '',
        voiceFailing: false,
        error: null,
        connectingDetail: null,
        liveAt: null,
        sttFallbackPrompt: false,
        introHold: false,
        inactivityPrompt: false,
        inactivitySecondsLeft: 0,
        micBlocked: null,
      });
      useUiStore.getState().endCall();
    },

    interrupt: () => {
      const s = get();
      if (s.status !== 'live' || !s.participants.length) return;
      interruptStats.note('manual');
      cutCompanions();
    },

    // 260725: the cloud-STT backup-model offer (see sttFallbackPrompt).
    acceptSttFallback: async () => {
      set({ sttFallbackPrompt: false });
      try {
        const cfg = await sei.getConfig();
        await sei.saveConfig({ ...cfg, stt_local_fallback: true });
      } catch {
        // Best-effort: if the write fails the prompt can fire again next call.
      }
      // Start the ~40MB download NOW so the next call boots with the fallback
      // in place. This call stays cloud-only — hot-swapping a Whisper worker
      // into a live dictation session is not worth the machinery, and the
      // download would not finish in time to help this call anyway.
      void prefetchVoiceModel().catch(() => {});
    },

    dismissSttFallback: () => set({ sttFallbackPrompt: false }),

    // "I'm here" on the inactivity popup: real presence, so the popup drops
    // and the 10-minute clock restarts.
    confirmPresence: () => noteCallActivity(),

    setIntroHold: (hold) => {
      window.clearTimeout(introHoldTimer);
      if (hold) {
        set({ introHold: true });
        introHoldTimer = window.setTimeout(
          () => get().setIntroHold(false),
          INTRO_HOLD_CAP_MS,
        );
        return;
      }
      if (!get().introHold) return;
      set({ introHold: false });
      // Releasing IS the flush the connect path skipped. Only once live: a
      // release while still ringing must not jump the pickup.
      if (get().status === 'live') flushPendingCompanionLines();
    },
  };
});

/**
 * Chess reveal gating (260710): whether the call's speech pipeline is fully
 * drained — no TTS fetch in flight AND nothing playing. Same predicate the
 * solo hang-up drain uses (maybeFinishRemoteEnd). Module-level because
 * pendingTts / queue are non-reactive session internals; poll it (the chess
 * useAiMoveReveal hook does) rather than subscribing.
 */
export function voiceTtsDrained(): boolean {
  return pendingTts === 0 && !(queue?.speaking() ?? false);
}

/** 261127: Settings > Microphone sensitivity moved during a call. The device
 * choice waits for the next call (reopening the mic mid-call would reset the
 * echo canceller); the threshold applies at once. */
export function applyMicSensitivityToCall(sensitivity: number): void {
  dictation?.setGateScale(micGateScale(sensitivity));
}

// Dev-only (Vite HMR): let the STALE instance release the world before the
// fresh module re-registers everything (see the single-call notes).
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    try {
      useVoiceStore.getState().endCall('dev_reload');
    } catch {
      /* dispose must never block the reload */
    }
    unsubUiMirror?.();
    offTtsChunk?.();
    offTtsNotice?.();
    offCallEnded?.();
    offCreditsHardStop?.();
    offPersonaBlocked?.();
  });
}
