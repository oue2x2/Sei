/**
 * Backseat: shared renderer <-> main contract (260728).
 *
 * The companion watches a window the player shares (video + audio) and talks
 * about it: reacting to what just happened, and — true to the name — pushing
 * for what it wants to see next. It can also save the last 15 seconds as a clip
 * and drop it into the normal chat thread.
 *
 * Authority split, mirroring chess/Draw!:
 *
 *   renderer  owns PIXELS AND SOUND. It runs getDisplayMedia, keeps the ring
 *             buffer, scores every frame, composites the image grid, records
 *             the rolling clip, runs local STT over the game audio, and raises
 *             every wake. It decides nothing about what the companion says.
 *   main      owns the SESSION AND THE MODEL CALL: the companion turn (Haiku),
 *             clip files, analytics, and the continuity rows. It never sees a
 *             raw frame, only finished grids. (On macOS it also SUPPLIES the
 *             sound: it spawns the bundled ScreenCaptureKit tap and relays raw
 *             PCM to the overlay renderer — see `backseat:pcm` below — because
 *             Chromium loopback is Windows-only.)
 *
 * Audio never reaches the big model as audio (260728). Screen sound exists for
 * exactly two consumers, both local: the GAIN signal (the jolt trigger) and the
 * STT TRANSCRIPT (the same packaged Whisper model voice calls use). The
 * transcript of the grid's window rides each tick as text.
 *
 * The unit of work is a TICK: one image grid plus the reason it fired. Ticks
 * are raised four ways, in descending priority (see BackseatTickKind):
 *
 *   1. 'user'     the player said or typed something. Always answered.
 *   2. 'start'    the share just opened. Fires once per session, START_LOOK_MS
 *                 in, so the companion reacts to being shown something instead
 *                 of sitting silent until the first idle timer.
 *   3. 'jolt'     a large local discontinuity, no model in the loop (JOLT_*).
 *                 A GAIN jolt fires at the moment; a colour discontinuity or a
 *                 share-label change instead arms the SWITCH DWELL and the
 *                 tick fires only once the new content has held for
 *                 SWITCH_DWELL_MS (see that constant for why).
 *   4. 'idle'     the scheduled look: a randomised IDLE_* timer, nothing more.
 *
 * 260801: there used to be a fourth source, a small VLM on DeepInfra asked
 * every 6 s whether the grid was interesting. It is gone. Measured on real
 * footage it had a strong yes-bias, and the narration-novelty scheme meant to
 * replace it carried 0.037 of real signal against 0.25 of resampling noise
 * (docs/design/backseat-v2-260801.md). A dice roll is cheaper and no worse, and
 * unlike a gate it cannot be wrong in a way that is invisible.
 *
 * Both text mode and voice mode use the SAME chat thread and the same
 * per-character memory as every other surface; backseat is a lens on the
 * existing conversation, not a second one.
 */

// ── Ring buffer ───────────────────────────────────────────────────────────
//
// There are TWO independent buffers, and conflating them was the first design's
// mistake. The frame ring only ever needs to reach back far enough to build a
// grid, plus slack for the latency between a trigger firing and the composite
// being requested. That is GRID_OFFSETS_S[0] + a few seconds, NOT 15.
//
// The 15 seconds belongs solely to CLIP capture (the Outplayed-style "save that
// bit" feature), which is served by MediaRecorder and nothing else. So clipping
// can be switched off independently, and when it is, the whole MediaRecorder
// path disappears and the retained window shrinks to BUFFER_MS.

/**
 * How far back the frame ring reaches: one grid's span (6 s) plus 3 s of slack,
 * so a tick that fires and then waits on a composite still finds its own moment
 * in the buffer rather than a window that has already rolled past it.
 */
export const BUFFER_MS = 9_000;
/** Length of a saved clip. Only meaningful when Clip That is on. */
export const CLIP_MS = 15_000;
/**
 * Clip That (261123, product call 261123) is a SETTING, off by default for new
 * and existing players (`UserConfig.clip_that`).
 *
 * The rolling clip recorders were the single most expensive thing in the
 * pipeline: two MediaRecorders continuously encoding the shared stream for the
 * whole session, purely so that a rare save_clip call has something to
 * harvest. Lag and freeze reports on Windows ("the whole PC freezes when I
 * share") came from a session that ran them at 720p60 for everyone. Now they
 * run only for a player who turned Clip That on, at the rate they picked
 * (`clip_fps`). Off, no MediaRecorder exists and save_clip is not offered to
 * the model at all, so the companion never promises a clip it cannot make.
 */
export const CLIP_FPS_OPTIONS = [30, 60, 120] as const;
export type ClipFps = (typeof CLIP_FPS_OPTIONS)[number];
export const DEFAULT_CLIP_FPS: ClipFps = 30;
/** A clip_fps value from config, or the default for anything else. */
export function clipFpsOf(raw: unknown): ClipFps {
  return (CLIP_FPS_OPTIONS as readonly unknown[]).includes(raw) ? (raw as ClipFps) : DEFAULT_CLIP_FPS;
}
/** Recorder bitrate per clip rate: more frames need more bits for the same
 *  picture, but not proportionally more (motion between frames shrinks). */
export function clipBitrate(fps: ClipFps): number {
  return fps >= 120 ? 5_000_000 : fps >= 60 ? 3_500_000 : 2_500_000;
}
/**
 * What the capture stream runs at for everything EXCEPT clips (261123, was
 * 60): the frame ring samples at 10 Hz (SAMPLE_INTERVAL_MS), both jolt arms
 * are time-based and were tuned in a 10 Hz sim (signals.test "a 10 Hz sim and
 * a 60 fps app agree"), and the audio gain arrives in ~32 ms windows, so 30
 * frames a second still reads every gain window. The extra 30 frames were
 * captured, scaled and analysed for nothing.
 *
 * With Clip That on, the STREAM runs at the clip rate (the recorder needs the
 * frames) and the worker still analyses at most ANALYSIS_FPS, closing the rest
 * on arrival.
 */
export const CAPTURE_FPS = 30;
/** The most frames a second the capture worker analyses, whatever the stream gives. */
export const ANALYSIS_FPS = 30;
/** Stream rate for a session: the analysis rate, or the clip rate when higher. */
export function streamFps(clipThat: boolean, clipFps: ClipFps): number {
  return clipThat ? Math.max(CAPTURE_FPS, clipFps) : CAPTURE_FPS;
}
/** Capture resolution requested from getDisplayMedia (downscaled per cell). */
export const CAPTURE_W = 1280;
export const CAPTURE_H = 720;

// ── Image grid (IG-VLM, arXiv 2403.18406) ─────────────────────────────────
//
// The paper's finding, reproduced here exactly: SIX frames, composited into a
// single image on a 3-row x 2-column grid, filled row-first (left to right,
// then down). N=6 beat 4/9/12/16/20, and near-square grids beat wide ones —
// which is why 3x2 (not 2x3) is right for 16:9 cells: 2 cells across by 3 down
// gives a 32:27 canvas, close to square, where 2 rows of 3 would be 32:9.
//
// Sizing is pinned to what Haiku 4.5 can actually see. It is a STANDARD-tier
// vision model: long edge <= 1568 px AND <= 1568 visual tokens, where an image
// costs ceil(w/28) * ceil(h/28) tokens. Anything larger is downscaled server
// side, so sending more pixels than this buys nothing and just costs upload.
//
// Maximising ceil(w/28)*ceil(h/28) <= 1568 at a 32:27 aspect gives 43x36
// patches = 1204x1008 px = 1548 tokens, the largest legal grid that still
// looks like the source. (44x35=1540 and 42x37=1554 both fit the token cap but
// distort the aspect ratio further.) Each cell is then 602x336.
//
// If this is ever pointed at a high-resolution-tier model (4.7+, 2576 px /
// 4784 tokens) these four numbers are the only thing that needs to change.

export const GRID_COLS = 2;
export const GRID_ROWS = 3;
export const GRID_FRAMES = GRID_COLS * GRID_ROWS; // 6
export const CELL_W = 602;
export const CELL_H = 336;
export const GRID_W = CELL_W * GRID_COLS; // 1204
export const GRID_H = CELL_H * GRID_ROWS; // 1008
/** What the above costs Haiku, asserted in tests so a resize cannot silently
 *  blow the cap and get the grid downscaled behind our back. */
export const GRID_VISUAL_TOKENS = Math.ceil(GRID_W / 28) * Math.ceil(GRID_H / 28); // 1548

// ── Dropping duplicate frames (260804) ────────────────────────────────────
//
// The grid was always six cells, so a screen that had not moved was sent as six
// copies of one picture. The companion noticed and said so, which is the
// clearest possible signal that it was reading the repetition as meaningful:
// asked what was happening it wanted to know why it had been shown "six
// identical YouTube frames". It was a fair question. Six identical cells claim
// six sampled moments and carry the information of one, at 1548 tokens.
//
// So consecutive cells that are the same picture collapse to one, and the grid
// is built at whatever size the survivors need. A paused video costs 264 tokens
// instead of 1548; a firefight still costs the full six.
//
// The comparison is deliberately conservative: it is the LARGEST change over a
// 4x3 split of the 32x18 thumbnail (signals.blockMaxDelta, the same measure the
// colour jolt arm uses), so a change that covers only a corner of the screen
// still counts as a difference. Anything at or under this is JPEG noise on a
// still image. Erring toward keeping a frame is right — a redundant cell costs
// tokens, a dropped one costs the sequence.

/** At or below this largest-block distance two frames are the same picture. */
export const GRID_DUPLICATE_DELTA = 0.02;

/**
 * Rows and columns for a grid of `n` frames, and what it costs.
 *
 * Near-square wherever there is a choice, for the reason the six-cell layout is
 * 2x3 and not 3x2: a wide canvas of 16:9 cells is mostly cell and barely grid,
 * and the vision model reads a squarer arrangement more reliably. Three across
 * is not an option at any count, because 3 * 602 = 1806 px is past Haiku's
 * 1568 px long edge and would be downscaled server side.
 */
export function gridLayout(n: number): { cols: number; rows: number; w: number; h: number } {
  const count = Math.max(1, Math.min(GRID_FRAMES, Math.round(n)));
  const cols = count <= 3 ? 1 : 2;
  const rows = Math.ceil(count / cols);
  return { cols, rows, w: CELL_W * cols, h: CELL_H * rows };
}

/** Visual-token cost of a layout, by Anthropic's ceil(w/28)*ceil(h/28). */
export function gridVisualTokens(n: number): number {
  const { w, h } = gridLayout(n);
  return Math.ceil(w / 28) * Math.ceil(h / 28);
}

// ── The previous grid, carried as memory (260802) ─────────────────────────
//
// Chat history is text, and the service rebuilds every turn's messages from the
// chat store, which has never held an image. So until now each look was the
// companion's entire visual world: it could read its own last LINE but had no
// idea what it had been looking at when it wrote it. With silence removed and
// every look producing a line, that gap becomes the main failure mode, because
// the only way to avoid repeating yourself about an unchanged screen is to know
// what the screen looked like last time.
//
// The previous grid therefore rides along with the current one, at HALF linear
// size: 602x504 is 396 visual tokens against the full grid's 1548, all six
// cells still present, and unmistakably the older and smaller of the two images
// so it cannot be confused for now. The renderer produces it at composite time,
// so the main process never has to touch pixels to build a prompt.
//
// It sits AFTER the cache breakpoint, as plain input. Putting it in the history
// to earn a cache read would change the message array's shape on every tick and
// invalidate the whole prefix, which costs far more than the 396 tokens it
// would save.

export const PREV_GRID_SCALE = 0.5;
export const PREV_GRID_W = GRID_W * PREV_GRID_SCALE; // 602
export const PREV_GRID_H = GRID_H * PREV_GRID_SCALE; // 504
export const PREV_GRID_VISUAL_TOKENS =
  Math.ceil(PREV_GRID_W / 28) * Math.ceil(PREV_GRID_H / 28); // 396
/**
 * Past this age the previous grid is dropped rather than sent. The scheduled
 * look tops out at IDLE_MAX_MS, so anything older than a few minutes means the
 * session was paused, and a picture from before a pause is a picture of a
 * different moment entirely.
 */
export const PREV_GRID_MAX_AGE_MS = 180_000;

// ── Frame spacing: logarithmic, not uniform (260801) ──────────────────────
//
// Six frames at 1 Hz cannot show a sequence. A dodge-then-fire is roughly
// 600 ms end to end, so at one sample a second it is either one frame or none,
// and the companion's "you dodged then fired" was never recoverable from the
// pixels it was given. Worse, the frames were not even at 1 Hz: the old worker
// picked each cell by running argmax over audio gain inside a one-second
// bucket, so consecutive cells landed 40 ms to 1.9 s apart while the prompt
// claimed "about a second apart". Every temporal inference sat on a false clock.
//
// The offsets below are geometric, ratio 2, measured back from the moment the
// grid is composited. Three consequences, all wanted:
//
//   • the same six-second reach as before, so context is not lost;
//   • the last three cells are all inside the final second, which is where an
//     action-then-consequence pair actually lives;
//   • the gaps halve toward the present, which the prompt states, and which is
//     itself a hint that the bottom of the grid is where to look.
//
// Verified on real footage before it was built: on a Valorant grid the HUD
// round timer reads 1:13 / 1:10 / 1:08 / 1:07 / 1:07 / 1:07 across the cells —
// exactly the 3.0 / 1.5 / 0.75 / sub-second deltas — and the ammo counter reads
// 5 / 1 / 6 / 6 / 5 / 4, resolving fire-through-cover, reload, emerge, aim,
// fire into three distinct states inside the last 600 ms.
export const GRID_OFFSETS_S = [6.0, 3.0, 1.5, 0.75, 0.375, 0.1875];

/**
 * Ring sample rate. Uniform 10 Hz: the tightest gap in the table above is
 * 187 ms (0.375 -> 0.1875), so 100 ms sampling resolves every cell with at most
 * 50 ms of placement error. One cell-sized JPEG per sample, ~90 resident over
 * BUFFER_MS (~3 MB) at 10 encodes/second, replacing the old 1/second.
 *
 * A tiered scheme (ImageBitmaps for the recent cells, JPEGs for the old) was
 * considered and rejected: ~18 MB of bitmaps to save 9 encodes/second of a
 * 602x336 JPEG, and two retention paths where one will do.
 */
export const SAMPLE_INTERVAL_MS = 100;

/**
 * How far a sample may sit from its target offset before the cell is left
 * black instead. At 10 Hz nothing inside the buffer ever exceeds 50 ms, so in
 * practice this only fires for cells older than the session itself.
 */
export const SAMPLE_TOLERANCE_MS = 500;

/** The window a grid spans: its oldest cell. */
export const GRID_SPAN_MS = GRID_OFFSETS_S[0] * 1000; // 6000

// ── Audio: gain + transcript, never the model's ears ──────────────────────
//
// One normalized pipeline on both platforms: whatever the source, the renderer
// ends up holding mono Float32 PCM at STT_SAMPLE_RATE and feeds it to the gain
// meter and to a continuously running Whisper worker (the exact
// voice/whisperWorker.ts voice calls ship, same model cache, no new download).
//
//   Windows  the desktop-loopback audio track, read via
//            MediaStreamTrackProcessor exactly like the video track.
//   macOS    the bundled ScreenCaptureKit tap (native/mac-audio-tap): main
//            spawns it, relays 48 kHz stereo f32le over `backseat:pcm`, and the
//            renderer downmixes/resamples. Falls back to a virtual output
//            device (BlackHole et al.), else video-only.
//
// The transcript is a RING of timed segments, not per-tick transcription:
// Whisper chews CHUNK-sized pieces continuously, so at tick time nearly the
// whole window is already text and the tick only waits for a bounded FLUSH of
// the in-progress tail. Transcribing 6 s on demand would put 1-2 s of Whisper
// latency in front of every tick; the flush wait is a few hundred ms.

/** The tap helper's fixed wire format (48 kHz stereo Float32 LE). */
export const TAP_SAMPLE_RATE = 48_000;
export const TAP_CHANNELS = 2;
/** What Whisper wants, and what the whole renderer pipeline normalizes to. */
export const STT_SAMPLE_RATE = 16_000;
/** Steady-state transcription chunk. Short enough that the flush tail is
 *  cheap, long enough that Whisper has context to segment words. */
export const STT_CHUNK_MS = 3_000;
/** A flush tail shorter than this is dropped rather than transcribed: Whisper
 *  on a fraction of a word only hallucinates. */
export const STT_MIN_FLUSH_MS = 400;
/** Hard bound on how long a tick waits for the flush before shipping with
 *  whatever transcript exists (the spec's "wait a few milliseconds longer"). */
export const STT_FLUSH_WAIT_MS = 1_200;
/** 261213 (QA R7): the player's own tick waits at most this for the screen
 *  audio flush, and not at all when the transcript already covers the end of
 *  their utterance. Every millisecond here is a millisecond before the answer
 *  starts, and the screen audio is context, not the question. */
export const USER_STT_FLUSH_WAIT_MS = 400;
/** Segment retention. Longer than any tick window so a slow user tick still
 *  finds the words that were said when they started typing. */
export const TRANSCRIPT_KEEP_MS = 30_000;
/** The transcript window a tick carries: the grid span plus lead-in, so a
 *  line that STARTED just before the oldest frame is not cut mid-sentence. */
export const TICK_TRANSCRIPT_MS = GRID_SPAN_MS + 2_000;
/** Cap on the transcript text a tick ships. A dialogue-heavy video can emit a
 *  lot of words in 8 s; past this the OLDEST text is dropped, keeping the tail
 *  (closest to the moment the tick is about). */
export const TICK_TRANSCRIPT_MAX_CHARS = 600;

// ── What is being shared (260804) ─────────────────────────────────────────
//
// One short line naming the surface: the shared window's current title, or on a
// whole-screen share the title of whatever is frontmost. Read in main (see
// backseat/shareLabel.ts) because only main can see the window list.
//
// This replaces SCREEN TEXT, and the trade is worth writing down. Screen text
// was a full OCR pass over every frame — a bundled Swift Vision helper on
// macOS, tesseract.js everywhere else — and it worked: whole phrases at ~72 ms,
// 94 of 94 frames. What it did not do was answer the question that was actually
// hurting, which is "what am I even looking at". A HUD full of numbers does not
// tell you the difference between a game and a stream of that game, and the
// title does, in four words, for no per-frame cost at all. So the OCR path is
// gone (260804) rather than kept alongside: it was the most expensive local
// work in the pipeline, and the cheap string was the one carrying the meaning.

/** How often the label is re-read. Titles change on human timescales (a tab
 *  switch, a new video), and this crosses an IPC boundary into a window
 *  enumeration — but a zero-thumbnail enumeration is a few ms, and since 260806
 *  a label CHANGE also feeds the switch dwell below, whose 6 s promise is only
 *  as accurate as this poll. 2.5 s keeps the dwell honest to within half its
 *  own length while staying by far the slowest consumer in the pipeline. */
export const SHARE_LABEL_INTERVAL_MS = 2_500;

// ── The switch wake: react to the NEW thing, not the change (260806) ──────
//
// A colour jolt fires AT the discontinuity, and that timing is exactly wrong
// for a content switch. Live on an Instagram Reels session the companion was
// reliably one reel behind: the swipe fired the jolt, the grid composited at
// that instant was five cells of the OLD reel and one sliver of the new, and
// she reacted to what she could actually see — the reel the player had just
// left. Every reaction landed on the previous subject, for the whole session.
//
// So a colour jolt no longer raises a tick directly. It (and a share-label
// change: a tab switch, a different window, a new video title) arms a DWELL:
// the wake fires only once the new content has been on screen for
// SWITCH_DWELL_MS with no further change, and every further change restarts
// the clock. Two things fall out, both wanted:
//
//   • the grid at fire time spans exactly the dwell, so every cell shows the
//     new thing (the oldest may catch the tail of the old one, and the note
//     says so);
//   • a fast scroll through five reels produces NO wake until the player
//     settles, instead of five reactions to five already-abandoned clips.
//
// The dwell equals GRID_SPAN_MS deliberately: shorter and the old content
// still dominates the grid; longer and the reaction goes stale. GAIN jolts
// stay immediate — a loudness spike is a moment inside a scene that is still
// going, and reacting at the moment is the point.
export const SWITCH_DWELL_MS = 6_000;

// ── Cadence ───────────────────────────────────────────────────────────────

// ── The scheduled look ────────────────────────────────────────────────────
//
// The steady-state wake. No model decides this and nothing about the screen
// feeds into it: the companion simply glances up every so often, sees whatever
// is there, and stays quiet if nothing happened. Its opening line (tickNote's
// 'idle' branch) is what sets the bar for speaking, not the schedule.

/** Never sooner than this after the last look. */
export const IDLE_MIN_MS = 12_000;
/** Mean of the exponential tail ADDED to the floor. */
export const IDLE_MEAN_EXTRA_MS = 16_000;
/** Never later than this. ~5% of draws land exactly here. */
export const IDLE_MAX_MS = 60_000;

/**
 * How long to wait before the next scheduled look: a shifted exponential,
 * clamped to [IDLE_MIN_MS, IDLE_MAX_MS], mean ~28 s.
 *
 * The distribution matters more than the numbers. Past the floor an
 * exponential has a CONSTANT hazard rate, which is the formal way of saying
 * the wait is memoryless: however long it has already been quiet, the next
 * look is no more imminent than it was a moment ago, so the player cannot
 * learn the rhythm. A uniform draw over the same range has exactly the
 * opposite property — the longer the silence runs, the more overdue the next
 * line becomes — which is the metronome feel this is avoiding.
 *
 * `rand` is injected so tests and the offline sim can seed it.
 */
export function nextIdleDelayMs(rand: () => number = Math.random): number {
  // -ln(1-u) is the inverse CDF of Exp(1); scaling gives the mean we want.
  const extra = -Math.log(1 - rand()) * IDLE_MEAN_EXTRA_MS;
  return Math.min(IDLE_MIN_MS + extra, IDLE_MAX_MS);
}

/**
 * Floor between two companion lines, whatever raised them. Backseat is a
 * commentator, not a stream of consciousness: without this a jolt landing on
 * the heels of an idle tick produces two lines about the same moment.
 * A 'user' tick ignores it — being talked to always earns an answer.
 */
export const MIN_SPEAK_GAP_MS = 8_000;

// ── Backing off when nobody answers (261103) ──────────────────────────────
//
// Feedback from a free user (Valheim, custom companion): the chatter was too
// much and they quit after about 15 minutes. Every look speaks by design, so
// the only lever is how often she looks, and on a player who never answers the
// schedule above lands about two lines a minute (the idle mean alone is ~28 s;
// gain jolts add more in a loud game): 30-40 lines in 15 minutes with no reply.
//
// So the floor grows with the run of lines she has said on her own since the
// player last spoke. The first QUIET_FREE_LINES (the hello and one more) keep
// the normal pace; each further unanswered line adds QUIET_STEP_MS to BOTH the
// speak gap (main, every jolt and idle) and the idle draw (renderer, which
// shifts the whole distribution, so it stays memoryless past the new floor),
// up to QUIET_MAX_EXTRA_MS. The player saying anything resets it. Talking
// with her is unaffected: a user tick always answers and resets the run.
// Modelled on a silent player over 15 minutes: ~2.0-2.6 lines/min -> ~0.9-1.0.

/** Unanswered lines spoken at the normal pace before the floor starts to grow. */
export const QUIET_FREE_LINES = 2;
/** Added to the floor per unanswered line past QUIET_FREE_LINES. */
export const QUIET_STEP_MS = 10_000;
/** Most the floor ever grows by. Reached after 8 unanswered lines. */
export const QUIET_MAX_EXTRA_MS = 60_000;

/**
 * Extra quiet, in ms, before her next line on her own, given how many lines in
 * a row she has said since the player last spoke. 0 while the run is short.
 */
/**
 * 261213 (QA R3-R5): event looks (a loud moment, a HUD event, a hard cut) are
 * the companion noticing something happen, and the quiet backoff above used
 * to drop them: three kills in a row went unremarked because nobody had
 * answered her last two idle remarks. Event lines now wait only the base
 * MIN_SPEAK_GAP_MS, and instead are capped at EVENT_LINES_MAX per
 * EVENT_WINDOW_MS so a busy fight cannot turn into a running commentary.
 * Idle looks and ordinary switches keep the backoff.
 */
export const EVENT_LINES_MAX = 3;
export const EVENT_WINDOW_MS = 60_000;
/** 261213: how long after a loudness spike the gain look is taken. The gain
 *  arm fires on the FIRST loud moment (the first shot of a burst), and the
 *  banner saying what the burst did lands later: 1.4 s later in the QA
 *  shooter, where a 1.2 s delay still looked too early and the HUD fire that
 *  followed was coalesced away. A HUD fire inside the delay takes the look at
 *  once, so the wait only costs time when nothing visible happened. */
export const GAIN_LOOK_DELAY_MS = 2_500;
/** 261213: an event trigger this soon after an event look is the same event. */
export const EVENT_COALESCE_MS = 3_000;

export function quietExtraMs(unansweredLines: number): number {
  const over = Math.max(0, Math.floor(unansweredLines) - QUIET_FREE_LINES);
  return Math.min(over * QUIET_STEP_MS, QUIET_MAX_EXTRA_MS);
}

/**
 * Refractory period for the GAIN arm of the local jolt trigger. The idle
 * schedule covers the steady state; a jolt exists to put a look ON the moment
 * that matters rather than up to a minute later, so it needs to be rare enough
 * that it never becomes the dominant source of ticks.
 *
 * 260803: this used to be both arms. The colour arm now has its own and much
 * shorter one, signals.COLOR_REFRACTORY_MS, which is where that reasoning is.
 * The short version: scene changes come in runs (six swipes through Reels,
 * every gap under 20 s) and each one is a different subject, while loudness
 * spikes come in runs inside ONE scene and are the same subject.
 */
export const JOLT_REFRACTORY_MS = 20_000;

/**
 * Jolt thresholds. Both arms are measured against a rolling baseline rather
 * than an absolute, so a loud game and a quiet game behave alike.
 *
 *   JOLT_GAIN_DB      jump over the trailing median loudness. 18 dB is a
 *                     roughly 8x amplitude step: an explosion in a quiet room,
 *                     not gunfire during a firefight.
 *   JOLT_COLOR_MAD    how many median absolute deviations above the trailing
 *                     MEDIAN colour delta counts as a change. See
 *                     signals.colorThreshold for why this is not a fixed
 *                     number any more: at a fixed 0.34 the arm was over
 *                     threshold on 38% of the Valorant clip's steps and every
 *                     event it raised was the refractory period expiring.
 *   JOLT_COLOR_FLOOR  absolute floor under that, so a menu screen sitting
 *                     still (median ~0, MAD ~0) cannot jolt on compression
 *                     noise.
 *
 * 260802: the colour arm also changed shape underneath these — it is now the
 * largest change over a 4x3 split of the thumbnail, against the better of a
 * 1.0 s and a 2.5 s lookback, rather than a mean over the whole frame against
 * one lookback. Both changes exist because the arm only ever fired on hard
 * scene cuts and never on a change within a scene.
 *
 * 260803: the floor moved 0.2 -> 0.15. It only binds when the moving part of
 * the bar is below it, which is to say on a calm screen, and 0.2 turned out to
 * be sized to "a big change" rather than to noise: metered over a still stretch
 * of a screen recording the block-max delta reads 0.001 to 0.002, so 0.15 still
 * sits about 75x above what compression actually produces. It was blocking two
 * real swipes on the Reels recording whose peaks were 0.187 and 0.179 while the
 * moving bar there sat at the floor. Honest caveat: at that point in that clip
 * the video's own motion also reaches 0.176, so this pair is not separable by
 * amplitude and the floor is buying sensitivity, not discrimination. It is
 * inert on anything busy, where median + k*MAD sits far above it: on the
 * Valorant montage the count of steps over the bar is identical at 0.2 and 0.15
 * (81 of 1863), so this change is scoped to calm screens by construction.
 */
export const JOLT_GAIN_DB = 18;
export const JOLT_COLOR_MAD = 4;
export const JOLT_COLOR_FLOOR = 0.15;

// ── Session shape ─────────────────────────────────────────────────────────

/** Voice mode speaks replies through the existing call; text mode shows them
 *  in the overlay's mini chat. Both persist to the same chat thread. */
export type BackseatMode = 'voice' | 'text';

export type BackseatPhase =
  /** The picker is up: choosing a window/screen to share. No capture yet. */
  | 'picking'
  /** Capturing and commentating. */
  | 'watching'
  /** Capture is live but every trigger is held (the pause button). */
  | 'paused'
  /** Torn down. */
  | 'ended';

/** A shareable source, as offered by the picker (from Electron desktopCapturer). */
export interface BackseatSource {
  id: string;
  name: string;
  /** 'screen' entries are whole displays; 'window' entries are single apps. */
  kind: 'screen' | 'window';
  /** Data-URL thumbnail for the picker tile. */
  thumbnail: string;
  /** Data-URL app icon, when the platform provides one (windows only). */
  appIcon?: string;
}

/** Descending priority. A tick preempts an in-flight turn of strictly lower
 *  priority and is dropped otherwise; see backseatService.handleTick. */
export type BackseatTickKind = 'user' | 'start' | 'jolt' | 'idle';

/**
 * How long after the share opens the first look is taken (260803).
 *
 * The session used to begin with silence: nothing had jolted yet and the idle
 * schedule's floor is 12 s, so a player who pressed Share and waited got a
 * companion who appeared not to have noticed. Showing someone your screen is
 * itself the opening move, and it deserves an answer.
 *
 * The value is bounded on both sides. Below it, the frame ring is still empty
 * and there is nothing to composite: at 10 Hz, 1.8 s of history resolves the
 * three offsets under a second and leaves the older cells as honest holes, so
 * the first grid is small but real. Above it, the moment has passed. It is
 * deliberately not zero for a second reason: the picker closes over the screen
 * being shared, and a grid taken instantly is a grid of the app's own modal
 * still dismissing.
 */
export const START_LOOK_MS = 1_800;

/**
 * The opening look's model budget (261023). The general turn budget is 30 s
 * and the Anthropic SDK retries a timed-out request once, so a stalled first
 * look used to leave the player in silence for up to a minute: 70bf5bab's
 * first share (261008) timed out and they ended it at 48 s. The opening look
 * now gets one SDK attempt at this budget, and a failed or empty one is taken
 * again with a fresh grid (shouldRetryOpening), so a stall costs about 20 s
 * and a transient failure still produces an opening line.
 */
export const START_LOOK_TIMEOUT_MS = 20_000;
/** Pause before the opening look is taken again, so the new grid is new. */
export const START_RETRY_DELAY_MS = 1_500;

/** What main did with a tick (261023), returned for the opening look only. */
export type BackseatTickOutcome =
  /** The companion said at least one line. */
  | 'spoke'
  /** The turn ran but produced no line (an empty or "(silence)" reply). */
  | 'silent'
  /** The model call failed (timeout, network, provider error). */
  | 'failed'
  /** The allowance is spent; retrying would 402 again. */
  | 'credit_wall'
  /** Not run: gap floor, paused, a higher-priority turn in flight, no session. */
  | 'dropped'
  /** Superseded by a higher tick or a barge-in while it ran. */
  | 'aborted';

/**
 * Whether the renderer should take the opening look again (261023). Only a
 * look that ran and failed or came back empty, and only once: a dropped or
 * aborted look means the player is already being answered, and the credit
 * wall would fail again.
 */
export function shouldRetryOpening(outcome: BackseatTickOutcome | null | undefined, attempt: number): boolean {
  return attempt < 1 && (outcome === 'failed' || outcome === 'silent');
}

// ── Staleness gate (261010) ───────────────────────────────────────────────
//
// Product feedback: every comment lands in retrospect. A line about the screen is heard
// a few seconds after the frame it was written from (replay: about 2.8 s to
// line-ready, plus TTS), and longer when it queues behind a clip still
// playing. A line the companion said on her own (never a reply to the player)
// is dropped right before playback when it is BOTH older than
// STALE_LINE_AGE_MS since its newest frame AND the screen now differs from
// that frame by at least STALE_SCENE_DELTA (blockMaxDelta on the 32x18
// thumbnails, 0..1). This is a timing gate: it never reads the line.
//
// The delta floor was measured on the three 261009 replay videos: active
// gameplay alone puts blockMaxDelta at a median 0.19-0.26 over 5 s (p75
// 0.26-0.36, p90 0.33-0.46), so 0.35 means "changed more than play normally
// does in that time", i.e. a cut, a new area, a menu.

/** A line younger than this always plays. */
export const STALE_LINE_AGE_MS = 5_000;
/** How different the screen must be from the line's frame to drop it. */
export const STALE_SCENE_DELTA = 0.35;
/** How often the capture worker hands the renderer a thumbnail for the gate. */
export const SCENE_THUMB_INTERVAL_MS = 500;

/**
 * True when an ambient backseat line should be dropped instead of played.
 * `sceneDelta` is null when there is nothing to compare against (capture
 * stopped, or the line's frame has aged out of the thumbnail history); then
 * only a line older than the whole history (BUFFER_MS) is dropped.
 */
export function staleLineVerdict(ageMs: number, sceneDelta: number | null): boolean {
  if (ageMs < STALE_LINE_AGE_MS) return false;
  if (sceneDelta === null) return ageMs >= BUFFER_MS;
  return sceneDelta >= STALE_SCENE_DELTA;
}

/**
 * One unit of work sent renderer -> main. `grid` is a JPEG data URL of the
 * composited grid; `text` is the player's line on a 'user' tick.
 *
 * `capturedAt` is when the grid's LAST frame was taken, not when the tick was
 * sent. On a 'user' tick those differ by however long the player kept talking,
 * and the companion needs to know it is looking at the moment they reacted to
 * rather than the moment they stopped speaking.
 */
export interface BackseatTick {
  characterId: string;
  kind: BackseatTickKind;
  grid: string;
  /** The same grid at PREV_GRID_SCALE. Main holds onto it and sends it back
   *  with the NEXT tick as "what you were looking at last time". */
  gridSmall?: string;
  /** 261213: on a 'user' tick, the grid's newest frame on its own. Main shows
   *  it after the grid as "their screen right now": in QA the model kept
   *  describing a map the player had closed from an older cell even when the
   *  note said the last cell was the present. */
  gridNow?: string;
  capturedAt: number;
  /** The player's message on a 'user' tick. Absent otherwise. */
  text?: string;
  /**
   * Why a jolt fired, for the prompt. 'gain' is a loudness spike, immediate.
   * 'switch' is the dwell wake above: the content changed (colour
   * discontinuity or a new share label) and then STAYED for SWITCH_DWELL_MS.
   * 'color' is the pre-260806 immediate colour jolt; the renderer no longer
   * sends it, but the prompt still knows how to read one.
   * 'hud' (261213) is something appearing in one part of the screen and
   * staying (a kill banner, a toast, a level-up card): hudSignal.ts.
   * Since 261213 the gain look is taken GAIN_LOOK_DELAY_MS after the spike,
   * so a banner that follows the bang is in the frame.
   */
  joltReason?: 'gain' | 'color' | 'switch' | 'hud';
  /** 261213: on a 'switch' jolt, the change was a hard cut after a calm
   *  stretch and was looked at after the short dwell (switchDwellFor). */
  fastSwitch?: boolean;
  /** On a 'switch' jolt: how many seconds ago the last change signal landed,
   *  so the note can say how long they have been on the new thing. */
  sinceSwitchS?: number;
  /**
   * What the game audio said during (roughly) the grid's window, from the
   * local Whisper ring. Absent when there is no audio source or nothing was
   * said. This is DATA about the game, never the player speaking, and the
   * prompts frame it that way.
   */
  transcript?: string;
  /**
   * What the shared surface is called right now: the window title, or on a
   * whole-screen share the frontmost window's title. Absent when it could not
   * be read. This is the model's only cheap answer to "am I watching a game or
   * a film", so it rides every tick.
   */
  shareLabel?: string;
  /**
   * 260925 act: set on a 'user' tick whose text came from the MICROPHONE (a
   * call), absent for typed lines. `ttsGapMs` is how long before the start of
   * the utterance any companion's voice last stopped: 0 when it overlapped,
   * null when no companion has spoken on this call. `shareVoice` is whether
   * the shared window's audio carried speech during the utterance or in the
   * 300 ms before it (screen transcript words plus audible level; null when
   * there is no share audio to judge). A yes to a control offer within 300 ms
   * of companion audio, or over speech from the shared window (a game, a
   * stream, a friend through the speakers), may not be the player, so it is
   * re-asked rather than acted on.
   */
  mic?: { ttsGapMs: number | null; shareVoice?: boolean | null };
  /**
   * 261124: on a TYPED 'user' tick (the chat composer), the id the renderer
   * already gave the player's optimistic bubble, so main persists and pushes
   * the row under that id and the push dedupes instead of doubling it.
   */
  lineId?: string;
  /**
   * How old each frame in the grid is, in seconds before `capturedAt`, oldest
   * first — one entry per cell ACTUALLY drawn, after duplicates were dropped.
   *
   * It has to be sent now that the grid is variable-size. When every grid was
   * the same six cells at the same six offsets, the layout could be stated once
   * in the cached contract; a grid that may be one cell or six, at whichever
   * offsets survived deduplication, has to describe itself per tick.
   */
  frameAges: number[];
}

/** A line in the overlay's mini chat: the companion's, or the player's own. */
export interface BackseatLine {
  id: string;
  text: string;
  at: number;
  /** Set when this is the player's own typed line. Absent = the companion. */
  who?: 'player';
  /** Set when the line accompanied a saved clip. */
  clipPath?: string;
  /** 261103: on a companion line, the extra quiet (quietExtraMs) now in force
   *  before her next line on her own. The renderer adds it to the idle draw
   *  and the switch deferral. Absent = 0 (a reply, or a short run). */
  quietExtraMs?: number;
}

export interface BackseatState {
  characterId: string;
  phase: BackseatPhase;
  mode: BackseatMode;
  /** The shared source's display name, for the overlay tooltip. */
  sourceName: string;
  /** Companion display name, for the mini chat. */
  aiName: string;
  /** Rolling tail of the session's mini chat (companion + player lines). */
  lines: BackseatLine[];
  /** Session start, for the duration the analytics event reports. */
  startedAt: number;
}

/** Typed error codes thrown by backseatStart (surface as popups, not toasts). */
export const BACKSEAT_ERR_MC_ACTIVE = 'BACKSEAT_MC_SESSION_ACTIVE';
export const BACKSEAT_ERR_NO_SOURCE = 'BACKSEAT_NO_SOURCE';

/**
 * window.sei surface (implemented in src/preload/index.ts):
 *
 *   backseatSources(): Promise<BackseatSource[]>
 *     Enumerate shareable windows and screens for the picker panel.
 *   backseatStart(characterId, sourceId, sourceName, mode): Promise<BackseatState>
 *     Begin a session. Rejects with BACKSEAT_ERR_MC_ACTIVE when summoned.
 *   backseatGetState(characterId): Promise<BackseatState | null>
 *   backseatTick(tick: BackseatTick): Promise<void>
 *     Raise a tick. Main decides whether it becomes a spoken line.
 *   backseatAudioStart(): Promise<{sampleRate, channels} | null>
 *     macOS only: spawn the bundled system-audio tap and start relaying PCM to
 *     this window on backseat:pcm. Null when the tap cannot run (not macOS,
 *     helper missing, TCC refused, pre-13 macOS) — the renderer then tries a
 *     virtual device, else runs video-only.
 *   backseatAudioStop(): Promise<void>
 *   onBackseatPcm(cb: (chunk: ArrayBuffer) => void): () => void
 *     Raw interleaved Float32 LE at TAP_SAMPLE_RATE/TAP_CHANNELS, whole frames
 *     guaranteed.
 *   backseatSetPaused(characterId, paused): Promise<void>
 *   backseatSaveClip(characterId, webmBase64): Promise<void>
 *     Answer to a backseat:clip-request: the last 15 seconds, which main writes
 *     to disk and attaches to the chat line that asked for it.
 *   backseatEnd(characterId): Promise<void>
 *   onBackseatState(cb): () => void
 *   onBackseatLine(cb: (l: BackseatLine & {characterId}) => void): () => void
 *   onBackseatClipRequest(cb: (r: {characterId, requestId}) => void): () => void
 */
