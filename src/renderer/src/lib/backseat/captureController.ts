/**
 * Backseat capture controller (260728) — the renderer half of the session.
 *
 * Owns the shared MediaStream and everything downstream of it: the worker that
 * keeps the ring buffer and composites grids, the normalized PCM pipeline that
 * feeds the gain signal AND the streaming transcript, the rolling recorders
 * that back clip export, and the wakes the renderer raises locally (the
 * scheduled idle look, and the jolt).
 *
 * Audio (260728): the model never hears sound. Screen audio exists for two
 * local consumers only — the GAIN signal (the jolt trigger's gain arm) and the
 * STT TRANSCRIPT (sttStream.ts, the packaged Whisper model). Whatever the
 * platform source, audio is normalized to mono Float32 at STT_SAMPLE_RATE
 * before either consumer sees it, so the pipeline below the source line is
 * identical everywhere. 260801: audio no longer influences WHICH frames the
 * grid uses — the offset table does, unconditionally.
 *
 * It decides only WHEN to hand main a grid. Whether that grid becomes a spoken
 * line is entirely main's call — see src/main/backseat/backseatService.ts.
 */

import { sei } from '../ipcClient';
import {
  BUFFER_MS,
  CLIP_MS,
  ANALYSIS_FPS,
  CAPTURE_FPS,
  clipBitrate,
  clipFpsOf,
  streamFps,
  type ClipFps,
  CAPTURE_H,
  CAPTURE_W,
  JOLT_GAIN_DB,
  MIN_SPEAK_GAP_MS,
  nextIdleDelayMs,
  START_LOOK_MS,
  START_RETRY_DELAY_MS,
  SHARE_LABEL_INTERVAL_MS,
  STT_SAMPLE_RATE,
  SWITCH_DWELL_MS,
  USER_STT_FLUSH_WAIT_MS,
  shouldRetryOpening,
  type BackseatTickKind,
  type BackseatTickOutcome,
} from '../../../../shared/backseatIpc';
import { pushEnv, shareVoiceDuring, SHARE_VOICE_LEAD_MS, type EnvSample } from '../voice/echoGate';
import { downmixInterleaved, resampleMono, rmsDb } from './pcm';
import { createSttStream, type SttStream } from './sttStream';
import { blockMaxDelta } from './signals';
import { createSwitchDwell, switchDwellFor } from './switchDwell';
import { createEventLooks, type EventLookReason } from './eventLooks';
import { USER_ANCHOR_MAX_AGE_MS, userGridAnchor } from './gridPick';
import { createPlayerFloor } from './playerFloor';
import {
  captureSourceKind,
  CaptureStartError,
  desktopVideoConstraints,
  openWithRetry,
  type CaptureRetryOutcome,
  type OpenedCapture,
} from './captureOpen';
import type { CaptureFailDetail } from '../../../../shared/callEndReasons';
import { userChatLanguage } from '@shared/chatLanguage';
import { BACKSEAT_PERF_EVENT, type BackseatPerfPhase } from '../../../../shared/backseatPerf';

/** 261204: how often a switch look deferred for the talking player re-checks. */
const PLAYER_HOLD_RECHECK_MS = 750;

/**
 * Rolling-recorder geometry. A WebM segment is only decodable from its own
 * header, so "the last 15 seconds" cannot be assembled by keeping the tail of a
 * chunk list. Two recorders staggered by half a period solve it: at any instant
 * the older-running one has been recording for between STAGGER and PERIOD, so
 * stopping it always yields ONE complete, playable file that contains the whole
 * requested window. The cost is that a saved clip runs 15-30 s rather than
 * exactly 15 — it always covers the moment asked for, sometimes with more lead
 * in. That is the right way to be wrong here.
 */
const CLIP_PERIOD_MS = CLIP_MS * 2;
const CLIP_STAGGER_MS = CLIP_MS;

interface Rolling {
  recorder: MediaRecorder;
  chunks: Blob[];
  startedAt: number;
}

/** A composited grid as the worker returns it. */
interface Grid {
  dataUrl: string;
  /** The same grid at PREV_GRID_SCALE, for main to send back next tick. */
  smallUrl: string;
  /** 261213: the newest cell alone (only when the grid has more than one). */
  nowUrl?: string;
  /** Capture time of the NEWEST cell, not of the composite. */
  capturedAt: number;
  /** Age of each drawn cell in seconds before capturedAt, oldest first. */
  ages: number[];
  /** How many of the six offsets were dropped as duplicates or missing. */
  dropped: number;
}

export interface CaptureHandle {
  /**
   * The shared stream, for the preview in the call window (260803). Handing the
   * same MediaStream to a <video> costs nothing: a track feeds any number of
   * sinks, which is already how the clip recorders and the frame processor
   * coexist. The preview is a consumer, never the source of anything.
   */
  stream: MediaStream;
  /** How the start went (captureOpen.ts). */
  retry: CaptureRetryOutcome;
  stop: () => void;
  setPaused: (paused: boolean) => void;
  /** Latch a grid ending now, to ride along with the message being composed. */
  /** The player started speaking ('voice') or typing ('typed'): keep the frame
   *  that is live now, so the grid sent with their line can open on it. */
  armUserGrid: (source?: 'voice' | 'typed') => void;
  /** 261213: the utterance that armed it was discarded (junk, a filler that
   *  never got its second half): forget that start moment. */
  disarmUserGrid: () => void;
  /** Send the player's finished line with the latched (or a fresh) grid. */
  /**
   * `mic` (260925): set when the line came from the call's microphone (see
   * BackseatTick.mic); `t0`/`t1` are the utterance's span, used to judge
   * whether the shared window was playing speech under it.
   * `lineId` (261124): a typed line's optimistic bubble id (BackseatTick.lineId).
   * Resolves false when nothing was sent (capture stopped, no grid, or the IPC
   * failed), so a typed line can fall back to the ordinary chat send.
   */
  sendUserTick: (
    text: string,
    mic?: { ttsGapMs: number | null; t0: number; t1: number },
    lineId?: string,
  ) => Promise<boolean>;
  /**
   * The companion just said something. Push the scheduled look back a full
   * fresh interval: main already spoke about these seconds, and an idle tick
   * arriving right behind a jolt reply is two lines about one moment.
   * `quietExtraMs` (261103, BackseatLine.quietExtraMs): main's backoff while
   * nobody answers her; it is added to the next idle draw and to the switch
   * deferral so neither composes a look main would drop. 0 = normal pace.
   */
  noteSpoke: (quietExtraMs?: number) => void;
  /**
   * Echo gate (260807): the screen audio as an echo REFERENCE for the mic.
   * The loudness contour comes from the same normalized PCM feed that drives
   * the gain jolt; the transcript is whatever the ring has chewed so far
   * around [t0, t1]. Both local, nothing leaves the machine. See
   * voice/echoGate.ts for why the mic needs this: nothing cancels another
   * app's audio out of the microphone, so on speakers the reel speaks AS the
   * player unless its words/contour are recognized here.
   */
  echoProbe: (t0: number, t1: number) => { envelope: EnvSample[]; transcript: string };
  /** Pull the in-progress Whisper tail into the ring (bounded by the same
   *  flush wait a tick uses) so an ambiguous echoProbe can be re-asked with
   *  the words that were still being transcribed. */
  echoFlush: () => Promise<void>;
  /**
   * 261030: the echo reference also carries SEI'S OWN output. True for a
   * 'track' source (Windows desktop loopback, or a virtual output device):
   * both record the whole system mix, so the companion's TTS lands in the
   * screen transcript and contour too. False for the macOS SCK tap, which
   * excludes Sei. The mic echo check uses it to keep her words, which it
   * already judges against her known lines, from counting as SCREEN evidence
   * against the player's own interruption.
   */
  echoRefHasOwnAudio: boolean;
  /**
   * 261010 staleness gate: how far the screen has moved since `at` (a line's
   * frame time), as blockMaxDelta between the thumbnails nearest `at` and
   * now (0..1). Null when there is no thumbnail within a second of `at`.
   */
  sceneChangeSince: (at: number) => number | null;
  /**
   * 261204: the mic's voice activity on the call. While the player talks
   * (and briefly after, while their words are transcribed) the screen looks
   * wait: an idle look is skipped, a switch is deferred, a gain jolt is
   * dropped (playerFloor.ts). Their line outranks any of those.
   */
  setPlayerSpeaking: (active: boolean) => void;
  /** 261204: when the player last sent a line to this share (the staleness
   *  gate drops a screen line written from a frame older than that). */
  lastUserLineAt: () => number | null;
}

let active: CaptureHandle | null = null;

/**
 * Where the session's audio comes from. Everything downstream is identical;
 * only the source differs per platform:
 *
 *   'track'  a real MediaStreamTrack (Windows desktop loopback, or a virtual
 *            output device), read via MediaStreamTrackProcessor exactly like
 *            the video track.
 *   'tap'    the bundled macOS ScreenCaptureKit helper: main spawns it and
 *            relays interleaved Float32 PCM over backseat:pcm.
 *   'none'   video-only. The grid is unaffected (frame choice is purely
 *            temporal), but the gain jolt arm never fires and there is no
 *            transcript.
 */
type AudioSource =
  | { kind: 'track'; track: MediaStreamTrack }
  | { kind: 'tap'; sampleRate: number; channels: number }
  | { kind: 'none' };

/** Gain metering window: ~32 ms at 16 kHz, close to the old analyser's. */
const GAIN_WINDOW_SAMPLES = 512;

/**
 * Find a virtual loopback input device (BlackHole, Loopback, Soundflower, VB
 * Cable). This is the ONLY way to hear another app's audio on macOS today, so
 * when the player has one installed and set as their output, backseat can hear
 * their game and their videos. Returns null when none is present.
 */
async function findLoopbackDevice(): Promise<string | null> {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const hit = devices.find(
      (d) =>
        d.kind === 'audioinput' &&
        /blackhole|loopback|soundflower|vb-?cable|virtual/i.test(d.label),
    );
    return hit ? hit.deviceId : null;
  } catch {
    return null;
  }
}

/**
 * After a relaxed open, ask for the usual cap on the track itself. Chromium
 * scales and drops frames per track, so this normally lands the same shape the
 * strict request would have. Best effort: a refusal keeps the source's shape,
 * which still works (cells are downscaled anyway), it just costs more.
 */
async function capRelaxedTrack(stream: MediaStream, fps: number): Promise<void> {
  const track = stream.getVideoTracks()[0];
  if (!track) return;
  try {
    await track.applyConstraints({ width: { max: CAPTURE_W }, height: { max: CAPTURE_H }, frameRate: { max: fps } });
  } catch {
    /* keep whatever the capturer gives */
  }
}

/**
 * Open the shared stream. Audio is wanted but NEVER required.
 *
 * 260728, measured on macOS 26.4 / Electron 42 / Chromium 148: system-audio
 * loopback does not work on macOS at all. With
 * `MacSckSystemAudioLoopbackOverride` and `MacLoopbackAudioForScreenShare` both
 * enabled and verified applied, `audio: 'loopback'` produces a track labelled
 * "System audio" that carries digital silence, in every request shape tried:
 * combined with video, split into a second request, and audio-only with no
 * video at all. Electron documents `loopback` as Windows-only, and that matches
 * what the machine actually does.
 *
 * So the source order is:
 *   Windows   inline desktop loopback (works, documented).
 *   macOS     the bundled ScreenCaptureKit tap, spawned by main — the same
 *             OS facility OBS records desktop audio with, verified live
 *             (probe 260728: silence reads -inf, a tone reads ~-28 dB). No
 *             install, no extra permission (it rides Screen Recording, which
 *             the picker already required), and it EXCLUDES Sei's own audio
 *             so the companion cannot transcribe its own TTS voice.
 *   fallback  a virtual output device the player installed (BlackHole et al.)
 *   else      video-only: frame selection falls back to "last frame of each
 *             second", the gain jolt arm never fires (the colour arm still
 *             does), and there is no transcript. The grid and the gate are
 *             unaffected, both purely visual by design.
 */
async function openStream(
  sourceId: string,
  relaxed = false,
  fps: number = CAPTURE_FPS,
): Promise<{ stream: MediaStream; audioSource: AudioSource }> {
  // 261123: `relaxed` is the retry after a busy refusal (captureOpen.ts): no
  // max size or rate in the request. The cap is put back on the track
  // afterwards (capRelaxedTrack), where a capturer that cannot honour it just
  // keeps its own shape instead of refusing to start.
  const video = desktopVideoConstraints(sourceId, relaxed, { width: CAPTURE_W, height: CAPTURE_H, fps });
  // Windows: desktop loopback works, so ask for it inline.
  if (navigator.userAgent.includes('Windows')) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: 'desktop' } } as unknown as MediaTrackConstraints,
        video,
      });
      const track = stream.getAudioTracks()[0];
      if (track) {
        if (relaxed) await capRelaxedTrack(stream, fps);
        return { stream, audioSource: { kind: 'track', track } };
      }
      stream.getTracks().forEach((t) => t.stop());
    } catch {
      /* fall through to video-only */
    }
  }

  const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video });
  if (relaxed) await capRelaxedTrack(stream, fps);

  // macOS: the bundled tap. Main answers null anywhere it cannot run (not
  // macOS, binary missing, pre-13, TCC refused), which just falls through.
  if (navigator.userAgent.includes('Mac')) {
    try {
      const fmt = await sei.backseatAudioStart();
      if (fmt) return { stream, audioSource: { kind: 'tap', ...fmt } };
    } catch {
      /* fall through */
    }
  }

  // A virtual output device, if the player has one. Added as a real track on
  // the same stream so clips record it for free.
  const deviceId = await findLoopbackDevice();
  if (deviceId) {
    try {
      const mic = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: deviceId } },
        video: false,
      });
      const track = mic.getAudioTracks()[0];
      if (track) {
        stream.addTrack(track);
        return { stream, audioSource: { kind: 'track', track } };
      }
    } catch {
      /* device vanished or is in use; video-only is still a working session */
    }
  }
  return { stream, audioSource: { kind: 'none' } };
}

/**
 * Normalize an audio source into 16 kHz mono PCM and fan it out to the two
 * consumers (gain + STT). For the macOS tap it also regenerates a REAL audio
 * track (MediaStreamTrackGenerator) and adds it to the stream, so clip
 * recordings keep sound on macOS too — the loopback/virtual paths already
 * carry a real track.
 *
 * Returns a stop() that tears down whichever source was in use.
 */
function startAudioPipeline(
  source: AudioSource,
  stream: MediaStream,
  clipsOn: boolean,
  onPcm16k: (pcm: Float32Array) => void,
): { stop: () => void } {
  if (source.kind === 'none') return { stop: () => {} };

  if (source.kind === 'track') {
    // Same pattern as the video: MediaStreamTrackProcessor is throttle-immune
    // and hands AudioData off the realtime thread. Reading it does not steal
    // the track from MediaRecorder; a track feeds any number of sinks.
    let running = true;
    const processor = new (window as unknown as {
      MediaStreamTrackProcessor: new (o: { track: MediaStreamTrack }) => {
        readable: ReadableStream<AudioData>;
      };
    }).MediaStreamTrackProcessor({ track: source.track });
    const reader = processor.readable.getReader();
    void (async () => {
      while (running) {
        const { done, value } = await reader.read().catch(() => ({ done: true, value: null }));
        if (done || !value) break;
        try {
          const frames = value.numberOfFrames;
          const chans = Math.min(2, value.numberOfChannels) || 1;
          const planes: Float32Array[] = [];
          for (let c = 0; c < chans; c++) {
            const buf = new Float32Array(frames);
            value.copyTo(buf, { planeIndex: c, format: 'f32-planar' });
            planes.push(buf);
          }
          let mono = planes[0];
          if (planes.length === 2) {
            mono = new Float32Array(frames);
            for (let i = 0; i < frames; i++) mono[i] = (planes[0][i] + planes[1][i]) / 2;
          }
          onPcm16k(resampleMono(mono, value.sampleRate, STT_SAMPLE_RATE));
        } catch {
          /* one bad AudioData never kills the pipeline */
        } finally {
          value.close();
        }
      }
      try {
        reader.releaseLock();
      } catch {
        /* already released */
      }
    })();
    return {
      stop: () => {
        running = false;
        void reader.cancel().catch(() => {});
      },
    };
  }

  // The tap: PCM arrives over IPC as interleaved Float32 at the tap's rate.
  const { sampleRate, channels } = source;
  // Rebuild a real track for the clip recorders (16 kHz clips would sound like
  // a phone call; the generator carries the tap's full rate).
  let writer: { write: (d: unknown) => Promise<void>; close: () => Promise<void> } | null = null;
  let tsSamples = 0;
  const baseUs = performance.now() * 1000;
  const Gen = (window as unknown as {
    MediaStreamTrackGenerator?: new (o: { kind: 'audio' }) => MediaStreamTrack & {
      writable: WritableStream;
    };
  }).MediaStreamTrackGenerator;
  if (clipsOn && Gen) {
    try {
      const gen = new Gen({ kind: 'audio' });
      writer = gen.writable.getWriter();
      stream.addTrack(gen);
    } catch {
      writer = null;
    }
  }

  const off = sei.onBackseatPcm((chunk: ArrayBuffer) => {
    const interleaved = new Float32Array(chunk);
    const frames = Math.floor(interleaved.length / channels);
    if (!frames) return;
    if (writer) {
      try {
        const AD = (window as unknown as { AudioData: new (init: unknown) => unknown }).AudioData;
        void writer
          .write(
            new AD({
              format: 'f32',
              sampleRate,
              numberOfFrames: frames,
              numberOfChannels: channels,
              timestamp: baseUs + (tsSamples / sampleRate) * 1_000_000,
              data: interleaved,
            }),
          )
          .catch(() => {});
        tsSamples += frames;
      } catch {
        /* clip audio is best-effort */
      }
    }
    onPcm16k(resampleMono(downmixInterleaved(interleaved, channels), sampleRate, STT_SAMPLE_RATE));
  });

  return {
    stop: () => {
      off();
      void writer?.close().catch(() => {});
      void sei.backseatAudioStop().catch(() => {});
    },
  };
}

/** Whether the shared window was minimized when capture refused it. */
export type MinimizedState = 'yes' | 'no' | 'unknown';
/** How long a failed start waits on the minimized probe before reporting. */
const MINIMIZED_PROBE_WAIT_MS = 4_000;

/**
 * Ask main whether a window source is minimized (Windows only; anything else,
 * a screen, or a probe that does not answer in time is 'unknown').
 */
function probeMinimized(sourceId: string): Promise<MinimizedState> {
  if (captureSourceKind(sourceId) !== 'window' || !sei.backseatWindowMinimized) return Promise.resolve('unknown');
  const probe = sei
    .backseatWindowMinimized(sourceId)
    .then((m): MinimizedState => (m === true ? 'yes' : m === false ? 'no' : 'unknown'))
    .catch((): MinimizedState => 'unknown');
  const late = new Promise<MinimizedState>((r) => window.setTimeout(() => r('unknown'), MINIMIZED_PROBE_WAIT_MS));
  return Promise.race([probe, late]);
}

/** Read the failure detail startCapture attached to its error, if any. */
export function captureFailDetail(err: unknown): CaptureFailDetail | null {
  return (err as { captureDetail?: CaptureFailDetail } | null)?.captureDetail ?? null;
}

export async function startCapture(
  characterId: string,
  requestedId: string,
  requestedName: string,
  opts: {
    /** 261004: the shared window went away (the OS ended the track), after
     *  capture was torn down. 261023: the owner decides what that means
     *  (look for the window again, or end the session with 'capture_lost');
     *  with no owner the session is ended here. */
    onEnded?: () => void;
    /** 261023: capture picked back up under a live session (the store's
     *  recovery), so there is no opening look: the share did not just open. */
    skipOpening?: boolean;
  } = {},
): Promise<CaptureHandle> {
  stopCapture();
  // The session's settings, read once: the STT language, and Clip That
  // (261123: off by default; when on, the stream runs at the clip rate).
  let language = 'en';
  let clipThat = false;
  let clipFps: ClipFps = clipFpsOf(undefined);
  try {
    const cfg = (await sei.getConfig()) as {
      chat_language?: string;
      ui_language?: string;
      clip_that?: boolean;
      clip_fps?: number;
    } | null;
    language = userChatLanguage(cfg);
    clipThat = cfg?.clip_that === true;
    clipFps = clipFpsOf(cfg?.clip_fps);
  } catch {
    /* English, no clips: the right defaults */
  }
  const fps = streamFps(clipThat, clipFps);
  // 261123: one relaxed retry of the same source, never a wider one. See
  // captureOpen.ts for the busy telemetry this answers.
  // A holder, not a `let`: it is set inside a callback, which TS's flow
  // narrowing cannot see.
  const probe: { minimized: Promise<MinimizedState> | null } = { minimized: null };
  let opened: OpenedCapture<{ stream: MediaStream; audioSource: AudioSource }>;
  try {
    opened = await openWithRetry(
      { id: requestedId, name: requestedName },
      (id, relaxed) => openStream(id, relaxed, fps),
      () => {
        probe.minimized = probeMinimized(requestedId);
      },
    );
  } catch (err) {
    if (err instanceof CaptureStartError && err.retry !== 'none') {
      const detail: CaptureFailDetail = {
        source_kind: err.sourceKind,
        first_class: err.firstClass,
        retry: err.retry,
        minimized: probe.minimized ? await probe.minimized : 'unknown',
      };
      (err as unknown as { captureDetail: CaptureFailDetail }).captureDetail = detail;
      sei.track('backseat_capture_retried', { character_id: characterId, ...detail, outcome: 'failed' });
    } else if (err instanceof CaptureStartError) {
      (err as unknown as { captureDetail: CaptureFailDetail }).captureDetail = {
        source_kind: err.sourceKind,
        first_class: err.firstClass,
        retry: 'none',
        minimized: 'unknown',
      };
    }
    throw err;
  }
  const { stream, audioSource } = opened.value;
  const sourceId = requestedId;
  const sourceName = requestedName;
  if (opened.retry !== 'none') {
    const retry = opened.retry;
    const firstClass = opened.firstClass;
    console.log(`[backseat] capture started after a retry (${retry})`);
    void (probe.minimized ?? Promise.resolve<MinimizedState>('unknown')).then((m) =>
      sei.track('backseat_capture_retried', {
        character_id: characterId,
        source_kind: captureSourceKind(requestedId),
        ...(firstClass ? { first_class: firstClass } : {}),
        retry,
        minimized: m,
        outcome: retry,
      }),
    );
  }
  const videoTrack = stream.getVideoTracks()[0];
  if (!videoTrack) {
    stream.getTracks().forEach((t) => t.stop());
    if (audioSource.kind === 'tap') void sei.backseatAudioStop().catch(() => {});
    throw new Error('The shared window produced no video.');
  }

  const worker = new Worker(new URL('./captureWorker.ts', import.meta.url), { type: 'module' });

  // ── The switch dwell (260806) ───────────────────────────────────────────
  // Content switches (a colour discontinuity, a changed share label) no longer
  // raise a tick at the moment of the change: reacting AT the swipe meant the
  // grid was five cells of the old reel and one sliver of the new, and the
  // companion spent a whole live session reacting to the clip the player had
  // just left. The dwell fires only once the new content has held for
  // SWITCH_DWELL_MS, restarting on every further change, so the grid at fire
  // time is entirely the new thing and a fast scroll stays silent until the
  // player settles. Reasoning: SWITCH_DWELL_MS in shared/backseatIpc.ts.
  const switchDwell = createSwitchDwell({
    dwellMs: SWITCH_DWELL_MS,
    onFire: (sinceChangeMs) => {
      void fireSwitch(sinceChangeMs, pendingSwitchFast);
    },
  });
  /** 261213 (QA R6): whether the pending switch is a hard cut on the short
   *  dwell (switchDwellFor), and when the previous change signal landed. */
  let pendingSwitchFast = false;
  let lastSwitchSignalAt = -Infinity;
  /** A further change signal: any deferred fire is stale, the dwell restarts.
   *  `color` carries the colour arm's reading when that is what changed. */
  const noteSwitchSignal = (color?: { delta: number | null; thr: number | null }): void => {
    window.clearTimeout(switchDeferTimer);
    const t = Date.now();
    const { dwellMs, fast } = switchDwellFor(color?.delta ?? null, color?.thr ?? null, t - lastSwitchSignalAt, SWITCH_DWELL_MS);
    lastSwitchSignalAt = t;
    pendingSwitchFast = fast;
    if (fast) console.log(`[backseat] hard cut (colorDelta ${color?.delta}): short dwell ${dwellMs}ms`);
    switchDwell.change(dwellMs);
  };
  /** When the companion last spoke, mirrored from noteSpoke. The dwell often
   *  expires just inside main's MIN_SPEAK_GAP_MS (a swipe tends to follow a
   *  line about the previous reel by a second or two), and main DROPS a gapped
   *  tick rather than queueing it — so the settled switch would go unremarked
   *  until the next idle look. Deferring the fire past the gap keeps the
   *  reaction; a change during the deferral cancels it like any other. */
  let lastSpokeLocalAt = 0;
  /** 261204: the player's turn to talk (playerFloor.ts). */
  const floor = createPlayerFloor();
  /** 261103: main's current backoff (quietExtraMs), mirrored from noteSpoke. */
  let quietExtra = 0;
  let switchDeferTimer = 0;
  async function fireSwitch(sinceChangeMs: number, fast = false): Promise<void> {
    if (paused || stopped) return;
    // 261204: the player sent a line since the switch, so her answer to it
    // already had the new content in view; a second line about it is chatter.
    const userAt = floor.lastUserLineAt();
    if (userAt !== null && userAt >= Date.now() - sinceChangeMs) {
      console.log('[backseat] switch look skipped: the player spoke since the switch');
      return;
    }
    // 261204: the player is talking; react once they are done, if the new
    // content is still there (any further change cancels this like the gap).
    // 261213: a hard cut is an event, and main lets events through on the
    // base gap (eventGate.ts), so only an ordinary switch waits out the
    // quiet backoff.
    const gapLeft = floor.holding()
      ? PLAYER_HOLD_RECHECK_MS
      : MIN_SPEAK_GAP_MS + (fast ? 0 : quietExtra) - (Date.now() - lastSpokeLocalAt);
    if (gapLeft > 0) {
      window.clearTimeout(switchDeferTimer);
      switchDeferTimer = window.setTimeout(() => {
        void fireSwitch(sinceChangeMs + gapLeft, fast);
      }, gapLeft + 250);
      return;
    }
    const { grid, transcript } = await look();
    if (!grid) {
      console.warn('[backseat] switch tick dropped: no grid from worker');
      return;
    }
    if (paused || stopped) return;
    await sendTick('jolt', grid, {
      joltReason: 'switch',
      sinceSwitchS: Math.round(sinceChangeMs / 100) / 10,
      ...(fast ? { fastSwitch: true } : {}),
      transcript,
    });
  }

  // ── What is being shared ────────────────────────────────────────────────
  // One short line naming the surface, re-read on a slow timer because titles
  // move under a fixed source id (a browser tab switch changes the screen
  // completely). The pick-time name is the seed so the very first tick, which
  // can fire before the first poll lands, is not unlabelled.
  //
  // 260804: this replaces the OCR pass that used to occupy this slot. That
  // read the words ON the screen; this names the screen. The second turned out
  // to be the one carrying the context the companion was missing, and it costs
  // one window enumeration every five seconds instead of a recognition pass on
  // every other frame.
  let shareLabel: string | null = sourceName || null;
  // The seed is the pick-time source name, which rarely matches the polled
  // title byte for byte, so the first poll result is a BASELINE, never a
  // switch signal — otherwise every session opened with a phantom switch.
  let labelBaselined = false;
  const pollShareLabel = (): void => {
    void sei
      .backseatShareLabel(sourceId)
      .then((label) => {
        if (label && label !== shareLabel) {
          shareLabel = label;
          console.log(`[backseat] sharing: ${label}`);
          // A changed title is changed content (a tab switch, a new video, a
          // different window frontmost): feed the switch dwell alongside the
          // colour arm. The dwell coalesces the two when both notice one event.
          if (labelBaselined) noteSwitchSignal();
        }
        labelBaselined = true;
      })
      .catch(() => {
        /* a missed poll keeps the last good label */
      });
  };
  pollShareLabel();
  const labelTimer = window.setInterval(pollShareLabel, SHARE_LABEL_INTERVAL_MS);

  // MediaStreamTrackProcessor hands the worker a transferable stream of frames,
  // which is what keeps capture alive while the player is in a fullscreen game
  // and Sei is behind it. rAF-based capture stalls the moment the window hides.
  const processor = new (window as unknown as {
    MediaStreamTrackProcessor: new (o: { track: MediaStreamTrack }) => {
      readable: ReadableStream<VideoFrame>;
    };
  }).MediaStreamTrackProcessor({ track: videoTrack });
  worker.postMessage({ type: 'start', readable: processor.readable, analysisFps: ANALYSIS_FPS }, [
    processor.readable as unknown as Transferable,
  ]);

  // ── Audio: gain + transcript, one normalized feed ───────────────────────
  // The transcript ring runs for the whole session; the same 16 kHz mono PCM
  // drives the gain signal in ~32 ms windows, so every frame the worker sees
  // has a loudness reading about as fresh as the old analyser gave it.
  const stt: SttStream = createSttStream({ language });
  // Echo-gate reference contour (260807): the same ~32ms gain windows, kept
  // with wall-clock stamps so the mic's utterance window can be correlated
  // against what the speakers were playing. The chunk's audio ends at arrival;
  // its windows are stamped back across it.
  const echoEnv: EnvSample[] = [];
  const ECHO_ENV_KEEP_MS = 20_000;
  const pipeline = startAudioPipeline(audioSource, stream, clipThat, (pcm) => {
    stt.push(pcm);
    const endT = Date.now();
    const chunkMs = (pcm.length / STT_SAMPLE_RATE) * 1000;
    for (let i = 0; i < pcm.length; i += GAIN_WINDOW_SAMPLES) {
      const win = pcm.subarray(i, Math.min(pcm.length, i + GAIN_WINDOW_SAMPLES));
      const db = rmsDb(win);
      worker.postMessage({ type: 'gain', db });
      const t = endT - chunkMs + ((i + win.length) / pcm.length) * chunkMs;
      pushEnv(echoEnv, t, db, ECHO_ENV_KEEP_MS);
    }
  });
  /** The transcript a tick carries: bounded flush, then the window's text.
   *  Undefined (field omitted) when silent, so the prompt says nothing. */
  const tickTranscript = async (): Promise<string | undefined> => {
    try {
      const text = await stt.tickTranscript();
      return text || undefined;
    } catch {
      return undefined;
    }
  };

  // ── Rolling recorders (clip export) ─────────────────────────────────────
  const rollers: Array<Rolling | null> = [null, null];
  const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
    ? 'video/webm;codecs=vp9'
    : 'video/webm';
  const cycle = (slot: number): void => {
    const prev = rollers[slot];
    if (prev && prev.recorder.state !== 'inactive') prev.recorder.stop();
    let rec: MediaRecorder;
    try {
      rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: clipBitrate(clipFps) });
    } catch {
      rollers[slot] = null;
      return;
    }
    const entry: Rolling = { recorder: rec, chunks: [], startedAt: Date.now() };
    rec.ondataavailable = (e) => {
      if (e.data && e.data.size) entry.chunks.push(e.data);
    };
    rollers[slot] = entry;
    rec.start(1000);
  };
  const cycleTimers: number[] = [];
  let staggerTimer = 0;
  // Continuously encoding the stream for a whole session is by far the most
  // expensive thing here, and it exists only so a rare save_clip has something
  // to harvest. 261123: only for a player who turned Clip That on (Settings);
  // off, no MediaRecorder is ever created.
  if (clipThat) {
    cycle(0);
    cycleTimers.push(window.setInterval(() => cycle(0), CLIP_PERIOD_MS));
    staggerTimer = window.setTimeout(() => {
      cycle(1);
      cycleTimers.push(window.setInterval(() => cycle(1), CLIP_PERIOD_MS));
    }, CLIP_STAGGER_MS);
  }

  /** The complete segment that best covers the last BUFFER_MS. */
  const harvestClip = async (): Promise<string | null> => {
    if (!clipThat) return null;
    const candidates = rollers.filter((r): r is Rolling => !!r && r.chunks.length > 0);
    if (!candidates.length) return null;
    // Longest-running recorder = the one whose segment reaches furthest back.
    const pick = candidates.sort((a, b) => a.startedAt - b.startedAt)[0];
    // Flush whatever has not hit a timeslice boundary yet, so the clip runs all
    // the way to the moment the model asked for it rather than up to a second
    // short of it.
    await new Promise<void>((resolve) => {
      if (pick.recorder.state !== 'recording') return resolve();
      const done = (): void => resolve();
      pick.recorder.addEventListener('dataavailable', done, { once: true });
      try {
        pick.recorder.requestData();
      } catch {
        resolve();
      }
      window.setTimeout(done, 400);
    });
    const blob = new Blob(pick.chunks, { type: mime });
    const buf = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    const CH = 0x8000;
    for (let i = 0; i < buf.length; i += CH) {
      bin += String.fromCharCode(...buf.subarray(i, i + CH));
    }
    return btoa(bin);
  };

  // ── Grid requests ───────────────────────────────────────────────────────
  // `offsets` is what the worker ACTUALLY achieved per cell, in seconds before
  // capturedAt (null = the cell was left black). Diagnostics only: it is logged
  // so a session can be checked for whether the log spacing held, and nothing
  // downstream reads it.
  let seq = 0;
  const pendingGrids = new Map<string, (g: Grid | null) => void>();
  const composite = (anchorAt: number | null = null): Promise<Grid | null> => {
    const requestId = `g${++seq}`;
    return new Promise((resolve) => {
      pendingGrids.set(requestId, resolve);
      worker.postMessage({ type: 'composite', requestId, anchorAt });
      // The worker decodes six JPEGs per grid; if it ever wedges, the session
      // must not wedge with it.
      window.setTimeout(() => {
        if (pendingGrids.delete(requestId)) resolve(null);
      }, 4000);
    });
  };

  /**
   * 261010: one look the companion takes on its own (start, idle, jolt): the
   * bounded STT flush FIRST, then the grid. It used to be the other way round
   * ("the grid and the transcript describe the same window"), which shipped a
   * grid already as old as the flush, up to STT_FLUSH_WAIT_MS (1.2 s); the
   * 261010 replay measured the newest frame at 1.4 s old when the tick left.
   * Every second of that is a second later the line lands after what it is
   * about. The transcript now ends where the flush began, a second or so
   * before the newest frame, and the next look picks up what it missed. The
   * player's own tick composites at send, reaching back to when they began.
   */
  const look = async (): Promise<{ grid: Grid | null; transcript: string | undefined }> => {
    const transcript = await tickTranscript();
    return { grid: await composite(), transcript };
  };

  let paused = false;
  let stopped = false;
  /**
   * 261213 (QA R1): when the player began their current line. This replaced
   * a GRID latched at that moment and reused for up to 30 s: a mic blip
   * armed it, nothing cleared it when the blip was thrown away as junk, and
   * the next real question was answered from a picture 20 s old (a trench
   * the player had left, a map they had closed). Now only the moment is
   * kept; the grid is composited when the line is sent.
   */
  let userAnchorAt: number | null = null;

  const sendTick = async (
    kind: BackseatTickKind,
    grid: Grid,
    extra: {
      text?: string;
      joltReason?: 'gain' | 'color' | 'switch' | 'hud';
      sinceSwitchS?: number;
      fastSwitch?: boolean;
      gridNow?: string;
      transcript?: string;
      mic?: { ttsGapMs: number | null; shareVoice?: boolean | null };
      lineId?: string;
    } = {},
  ): Promise<BackseatTickOutcome | undefined> => {
    if (stopped) return undefined;
    console.log(
      `[backseat] tick ${kind}: ${grid.ages.length} cell(s) at -${grid.ages
        .map((a) => a.toFixed(2))
        .join('/')}s` + (grid.dropped ? `, ${grid.dropped} dropped as duplicates` : ''),
    );
    try {
      return await sei.backseatTick({
        characterId,
        kind,
        grid: grid.dataUrl,
        gridSmall: grid.smallUrl,
        capturedAt: grid.capturedAt,
        frameAges: grid.ages,
        ...(shareLabel ? { shareLabel } : {}),
        ...extra,
      });
    } catch (err) {
      /* a dropped tick is a missed comment, never a broken session */
      console.warn(`[backseat] tick send failed: ${(err as Error)?.message}`);
      return 'failed';
    }
  };

  // 261010 staleness gate: the worker's twice-a-second thumbnails, newest
  // last, kept as long as the frame ring (BUFFER_MS).
  const sceneThumbs: Array<{ at: number; thumb: Uint8ClampedArray }> = [];
  const sceneChangeSince = (at: number): number | null => {
    const newest = sceneThumbs[sceneThumbs.length - 1];
    if (!newest) return null;
    let best: { at: number; thumb: Uint8ClampedArray } | null = null;
    for (const t of sceneThumbs) if (!best || Math.abs(t.at - at) < Math.abs(best.at - at)) best = t;
    if (!best || Math.abs(best.at - at) > 1_000) return null;
    return blockMaxDelta(best.thumb, newest.thumb);
  };

  // ── backseat_perf (261123, shared/backseatPerf.ts) ─────────────────────
  // The worker's cumulative counters arrive with its 10 s stats; the sample
  // rates them over the time since capture began. Main adds CPU and memory.
  const perfStartedAt = Date.now();
  let perfTotals: { at: number; analysed: number; skipped: number; encodes: number; sampleBusy: number } | null =
    null;
  const sendPerf = (phase: BackseatPerfPhase): void => {
    try {
      const t = perfTotals;
      const windowS = t ? (t.at - perfStartedAt) / 1000 : 0;
      const perMin = (n: number): number => (windowS > 0 ? Math.round((n / windowS) * 60) : 0);
      const settings = videoTrack.getSettings();
      sei.track(BACKSEAT_PERF_EVENT, {
        phase,
        window_s: Math.round(windowS),
        source_frames_per_min: t ? perMin(t.analysed + t.skipped) : 0,
        analysed_per_min: t ? perMin(t.analysed) : 0,
        skipped_per_min: t ? perMin(t.skipped) : 0,
        samples_per_min: t ? perMin(t.encodes) : 0,
        sample_busy_per_min: t ? perMin(t.sampleBusy) : 0,
        stream_fps: fps,
        track_fps: typeof settings.frameRate === 'number' ? Math.round(settings.frameRate) : null,
        track_height: typeof settings.height === 'number' ? settings.height : null,
        clip_that: clipThat,
        clip_fps: clipThat ? clipFps : null,
        clip_recorders: rollers.filter((r) => r && r.recorder.state === 'recording').length,
        audio_source: audioSource.kind,
      });
    } catch {
      /* analytics is never load-bearing */
    }
  };
  sendPerf('start');
  const perfMinuteTimer = window.setTimeout(() => sendPerf('first_minute'), 65_000);

  worker.onmessage = (e: MessageEvent): void => {
    const msg = e.data as
      | { type: 'thumb'; at: number; thumb: Uint8ClampedArray }
      | { type: 'grid'; requestId: string; grid: Grid | null }
      | {
          type: 'jolt';
          reason: 'gain' | 'color' | 'hud';
          hudScore?: number | null;
          hudBar?: number | null;
          hudBlock?: number;
          at: number;
          gainDb: number;
          baseDb: number;
          colorDelta: number | null;
          colorThr: number | null;
        }
      | {
          type: 'stats';
          fps: number | null;
          eps: number | null;
          gainDb: number;
          baseDb: number;
          colorDelta: number | null;
          colorThr: number | null;
          samples: number;
          totals?: { analysed: number; skipped: number; encodes: number; sampleBusy: number };
        };
    if (msg.type === 'thumb') {
      sceneThumbs.push({ at: msg.at, thumb: msg.thumb });
      while (sceneThumbs.length && msg.at - sceneThumbs[0].at > BUFFER_MS) sceneThumbs.shift();
      return;
    }
    if (msg.type === 'grid') {
      const resolve = pendingGrids.get(msg.requestId);
      if (resolve) {
        pendingGrids.delete(msg.requestId);
        resolve(msg.grid);
      }
      return;
    }
    if (msg.type === 'stats') {
      if (msg.totals) perfTotals = { at: Date.now(), ...msg.totals };
      // Every 10 s, so "are the signals alive" is answerable from the devtools
      // console of the main window (260803: capture runs here now, so these are
      // reachable without the overlay's console relay). gain vs base is what the
      // gain jolt arms on; colorDelta is what the colour arm sees.
      console.log(
        `[backseat] signals: ${msg.fps ?? '?'}fps, ${msg.eps ?? '?'} encodes/s, ${msg.samples} samples, ` +
          `gain ${msg.gainDb}dB vs base ${msg.baseDb}dB (jolt at +${JOLT_GAIN_DB}), ` +
          `colorDelta ${msg.colorDelta ?? 'n/a'} (jolt at ${msg.colorThr ?? 'n/a'})`,
      );
      return;
    }
    if (msg.type === 'jolt') {
      console.log(
        `[backseat] JOLT ${msg.reason}: gain ${msg.gainDb}dB vs base ${msg.baseDb}dB, ` +
          (msg.reason === 'hud'
            ? `hud ${msg.hudScore} vs ${msg.hudBar} at block ${msg.hudBlock}`
            : `colorDelta ${msg.colorDelta ?? 'n/a'}`),
      );
      if (paused || stopped) return;
      // A colour discontinuity is a content switch, and reacting AT the switch
      // is reacting to the thing that just left the screen (the one-reel-behind
      // failure). It arms the dwell instead (short for a hard cut, 261213).
      if (msg.reason === 'color') {
        noteSwitchSignal({ delta: msg.colorDelta, thr: msg.colorThr });
        return;
      }
      // 261204: a loud moment while the player is talking is theirs to
      // react to; her line would land on top of them or ahead of her answer.
      // Their own line's grid is taken as they finish (261213), so what
      // happened is in it.
      if (floor.holding()) {
        console.log(`[backseat] ${msg.reason} jolt dropped: the player is talking`);
        return;
      }
      if (msg.reason === 'hud') eventLooks.hud();
      else eventLooks.gain();
    }
  };

  /** 261213: one event look (eventLooks.ts decides when). */
  const eventLook = (reason: EventLookReason): boolean => {
    if (paused || stopped) return false;
    if (floor.holding()) {
      console.log(`[backseat] ${reason} look dropped: the player is talking`);
      return false;
    }
    void (async () => {
      // On a gain jolt the transcript is literally what the loud thing said.
      const { grid, transcript } = await look();
      if (!grid) {
        console.warn('[backseat] jolt tick dropped: no grid from worker');
        return;
      }
      if (paused || stopped) return;
      await sendTick('jolt', grid, { joltReason: reason, transcript });
    })();
    return true;
  };
  const eventLooks = createEventLooks({ onLook: eventLook });

  // ── The scheduled look ──────────────────────────────────────────────────
  // The steady-state wake, and the only one with no opinion about the screen:
  // a randomised timer (nextIdleDelayMs) composites a grid and hands it up. All
  // of the "was that worth saying anything about" judgement happens in the
  // model, prompted by tickNote's 'idle' branch.
  //
  // 260801: this replaces a 6 s poll of a small VLM asked whether the grid was
  // interesting. Measured, that model said yes far too readily and the
  // narration-novelty scheme meant to replace it carried almost no signal, so
  // the gate is gone rather than retuned (docs/design/backseat-v2-260801.md).
  //
  // A setTimeout chain rather than setInterval: the delay is redrawn every
  // time, and it also has to be resettable from outside (noteSpoke) so an idle
  // look never lands seconds after a jolt already produced a line about the
  // same moment.
  let idleTimer = 0;
  let idleBusy = false;
  const scheduleIdle = (): void => {
    if (stopped) return;
    window.clearTimeout(idleTimer);
    // 261103: shifted by main's backoff while nobody answers her. Adding it
    // moves the whole distribution, so the wait stays memoryless past the
    // new floor.
    const delay = nextIdleDelayMs() + quietExtra;
    idleTimer = window.setTimeout(() => {
      scheduleIdle();
      if (paused || stopped || idleBusy) return;
      // 261204: skipped, not deferred, while the player talks: the next look
      // is a fresh draw anyway, and this one would only talk over them.
      if (floor.holding()) {
        console.log('[backseat] idle look skipped: the player is talking');
        return;
      }
      idleBusy = true;
      void (async () => {
        try {
          const { grid, transcript } = await look();
          if (!grid) {
            // Capture is not producing frames; there is nothing to look at.
            console.warn('[backseat] idle look skipped: no grid from worker (ring empty?)');
            return;
          }
          if (paused || stopped) return;
          await sendTick('idle', grid, { transcript });
        } catch {
          /* a missed look is a missed comment, never a broken session */
        } finally {
          idleBusy = false;
        }
      })();
    }, delay);
    console.log(`[backseat] next idle look in ${(delay / 1000).toFixed(1)}s`);
  };
  scheduleIdle();

  // ── The opening look (260803) ───────────────────────────────────────────
  // Sharing a screen is the player making an opening move, and the session used
  // to answer it with silence: nothing has jolted yet and the idle floor is
  // 12 s, so pressing Share and waiting looked like the companion had not
  // noticed. One look, START_LOOK_MS in, once per session.
  //
  // It is scheduled here rather than raised by whoever called startCapture
  // because both entry points (the call controls, and the chat header's pending
  // share) land in exactly this function, and because the delay exists to let
  // the frame ring fill: the grid is composited from history that does not
  // exist yet at t=0.
  //
  // No idleBusy guard and no reschedule: it cannot collide with the idle timer,
  // whose floor is far beyond it, and if the player says something first that
  // tick outranks this one in main's ladder.
  //
  // 261023: taken once more, with a fresh grid, when it had no grid yet or its
  // turn failed or came back empty (shouldRetryOpening). Main runs it on a
  // shorter budget with no SDK retry (START_LOOK_TIMEOUT_MS), so a stalled
  // first call costs seconds, not the minute of silence it used to.
  let startRetryTimer = 0;
  const openingLook = async (attempt: number): Promise<void> => {
    if (paused || stopped) return;
    let outcome: BackseatTickOutcome | undefined = 'failed';
    try {
      const { grid, transcript } = await look();
      if (!grid) {
        console.warn('[backseat] opening look skipped: no grid yet');
      } else {
        if (paused || stopped) return;
        outcome = await sendTick('start', grid, { transcript });
      }
    } catch {
      /* a missed opening line is not a broken session */
    }
    if (paused || stopped || !shouldRetryOpening(outcome, attempt)) return;
    console.log(`[backseat] opening look ${outcome}: taking it again`);
    startRetryTimer = window.setTimeout(() => void openingLook(attempt + 1), START_RETRY_DELAY_MS);
  };
  const startTimer = opts.skipOpening
    ? 0
    : window.setTimeout(() => void openingLook(0), START_LOOK_MS);

  // ── Clip requests from main ─────────────────────────────────────────────
  const offClip = sei.onBackseatClipRequest(({ characterId: id, requestId }) => {
    if (id !== characterId || stopped) return;
    void (async () => {
      try {
        const b64 = await harvestClip();
        await sei.backseatSaveClip(characterId, requestId, b64);
      } catch {
        try {
          await sei.backseatSaveClip(characterId, requestId, null);
        } catch {
          /* main will time the request out */
        }
      }
    })();
  });

  // The OS ends the track when the window goes away, when a game recreates
  // its window, or from its own "Stop sharing" control. 261023: the owner
  // (useBackseatStore) tells those apart and may pick the window back up, so
  // the session is only ended here when there is no owner.
  videoTrack.addEventListener('ended', () => {
    // Ours stopping the track (handle.stop) also lands here; only a track the
    // OS ended, with this capture still the live one, is the window going away.
    if (stopped) return;
    handle.stop();
    if (opts.onEnded) opts.onEnded();
    else void sei.backseatEnd(characterId, 'capture_lost').catch(() => {});
  });

  const handle: CaptureHandle = {
    stream,
    retry: opened.retry,
    sceneChangeSince,
    stop: () => {
      if (stopped) return;
      stopped = true;
      window.clearTimeout(perfMinuteTimer);
      sendPerf('end');
      switchDwell.cancel();
      eventLooks.cancel();
      window.clearTimeout(switchDeferTimer);
      window.clearTimeout(idleTimer);
      window.clearTimeout(startTimer);
      window.clearTimeout(startRetryTimer);
      window.clearInterval(labelTimer);
      pipeline.stop();
      stt.stop();
      window.clearTimeout(staggerTimer);
      cycleTimers.forEach((t) => window.clearInterval(t));
      offClip();
      rollers.forEach((r) => {
        if (r && r.recorder.state !== 'inactive') {
          try {
            r.recorder.stop();
          } catch {
            /* already stopping */
          }
        }
      });
      worker.postMessage({ type: 'stop' });
      // Give the worker a beat to close its bitmaps before the thread dies.
      window.setTimeout(() => worker.terminate(), 250);
      stream.getTracks().forEach((t) => t.stop());
      if (active === handle) active = null;
    },
    setPaused: (p: boolean) => {
      paused = p;
      // A grid latched before the pause describes a moment the player has since
      // stepped away from; dropping it means unpausing starts clean. Same for a
      // pending switch: whatever changed is old news by the time they unpause.
      if (p) {
        userAnchorAt = null;
        worker.postMessage({ type: 'unpin' });
        eventLooks.cancel();
        switchDwell.cancel();
        window.clearTimeout(switchDeferTimer);
      }
    },
    armUserGrid: (source: 'voice' | 'typed' = 'typed') => {
      if (paused || stopped) return;
      const t = Date.now();
      // Typing arms on every keystroke; the first one is the start. A new
      // utterance always restarts it (the previous one was sent or dropped).
      if (source === 'typed' && userAnchorAt !== null && t - userAnchorAt < USER_ANCHOR_MAX_AGE_MS) return;
      userAnchorAt = t;
      worker.postMessage({ type: 'pin' });
    },
    disarmUserGrid: () => {
      if (userAnchorAt === null) return;
      userAnchorAt = null;
      worker.postMessage({ type: 'unpin' });
    },
    sendUserTick: async (
      text: string,
      mic?: { ttsGapMs: number | null; t0: number; t1: number },
      lineId?: string,
    ) => {
      if (stopped) return false;
      // 261204: from here every screen line written from an older frame is
      // dropped before it plays (staleGate), so this line is answered first.
      floor.noteUserLine();
      eventLooks.cancel();
      // 261213 (QA R1): the grid is composited NOW, so its newest frame is
      // the screen as they finish. Its oldest frame reaches back to when they
      // started (the utterance's own start on voice, the first keystroke when
      // typed), as history the prompt names as such.
      const anchorAt = userGridAnchor(mic, userAnchorAt, Date.now());
      userAnchorAt = null;
      // What the game said around the moment they reacted to. 261213 (R7):
      // not waited for when the screen transcript already covers the end of
      // their utterance, and never longer than USER_STT_FLUSH_WAIT_MS; it runs
      // alongside the composite rather than ahead of it.
      const flushMs = mic && stt.judgedThrough() >= mic.t1 ? 0 : USER_STT_FLUSH_WAIT_MS;
      const [grid, transcript] = await Promise.all([
        composite(anchorAt),
        (async (): Promise<string | undefined> => {
          try {
            return (await stt.tickTranscript(flushMs)) || undefined;
          } catch {
            return undefined;
          }
        })(),
      ]);
      worker.postMessage({ type: 'unpin' });
      if (!grid) return false;
      // 260925 act: after the flush above, the screen transcript covers the
      // utterance, so main can tell a "yes" said over the shared window's own
      // speech from the player's.
      const micInfo = mic
        ? {
            ttsGapMs: mic.ttsGapMs,
            shareVoice: shareVoiceDuring(
              {
                envelope: echoEnv.filter((s) => s.t >= mic.t0 - SHARE_VOICE_LEAD_MS && s.t <= mic.t1),
                transcript: stt.textAround(mic.t0 - SHARE_VOICE_LEAD_MS, mic.t1),
                judgedThrough: stt.judgedThrough(),
              },
              mic.t0,
              mic.t1,
            ),
          }
        : undefined;
      if (stopped) return false;
      const out = await sendTick('user', grid, {
        text,
        ...(grid.nowUrl ? { gridNow: grid.nowUrl } : {}),
        transcript,
        ...(micInfo ? { mic: micInfo } : {}),
        ...(lineId ? { lineId } : {}),
      });
      return out !== 'failed';
    },
    setPlayerSpeaking: (on: boolean) => floor.setSpeaking(on),
    lastUserLineAt: () => floor.lastUserLineAt(),
    noteSpoke: (quietExtraMs = 0) => {
      lastSpokeLocalAt = Date.now();
      quietExtra = Math.max(0, quietExtraMs);
      if (!stopped) scheduleIdle();
    },
    echoProbe: (t0, t1) => ({
      envelope: echoEnv.filter((s) => s.t >= t0 - 1_000 && s.t <= t1 + 800),
      // Wider than the utterance: a Whisper segment's bounds cover its whole
      // 3s chunk, and the sentence the speakers were mid-way through matters.
      transcript: stt.textAround(t0 - 1_500, t1 + 1_500),
    }),
    echoRefHasOwnAudio: audioSource.kind === 'track',
    echoFlush: async () => {
      try {
        await stt.tickTranscript();
      } catch {
        /* bounded; a failed flush just leaves the ring as it was */
      }
    },
  };

  active = handle;
  return handle;
}

export function stopCapture(): void {
  active?.stop();
  active = null;
}
