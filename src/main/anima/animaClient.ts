/**
 * Anima client (261105): her face set, baked in the cloud the first time
 * SeiLink opens for her, then kept on disk.
 *
 * Product feedback (msg 1607): the bake starts only when the user opens SeiLink (the
 * move-in sheet, the room editor, or her desktop room starting), never at
 * app start, so people who never use SeiLink cost nothing. It runs in the
 * background while the user sets up the room.
 *
 * prepare(characterId, trigger):
 *   1. Her pack is on disk and her portrait has not changed since the last
 *      check (and that check is under CHECK_TTL_MS old): ready, no network.
 *   2. Offline, or signed out (no Sei session): nothing. The fallback avatar
 *      (portrait cutout, silhouette) stays. BYOK/local-model users with a Sei
 *      account still get a bake: it goes through sei-proxy on their Sei auth.
 *   3. POST /anima/v1/request. queued/running: poll GET /anima/v1/status
 *      (4 s for 2 min, then 15 s, then 45 s, for at most POLL_MAX_MS; a run
 *      that downloads polls every 2 s from 20 s to 2 min, see pollDelay). ready: download
 *      the signed pack.zip, check its sha256, extract (animaPacks.ts), then
 *      tell every view to re-resolve her avatar (onReady), which crossfades
 *      to the face set with no restart.
 *   no_pack / failed / deferred / unavailable / 4xx: nothing shown, fallback
 *   kept; the next SeiLink open asks again (the proxy keeps no_pack final for
 *   that portrait, so asking again is cheap).
 *   no_pack with `cutout` (261118, product call: every character shows as a
 *   clean figure): her picture has no face to animate, but the cloud cut her
 *   figure out cleanly. The PNG is downloaded (sha256 + PNG checked, kept in
 *   the store's `cutouts`), and views re-resolve: RoomAvatar draws it in place
 *   of its own cut-out of her picture (which can only fade an oval round her
 *   on a busy background). The stage is still `unavailable` (no face set);
 *   cutoutFor() only answers while her portrait is the one it was cut from.
 *
 * Avatar library (261106): when her effective avatar is a portrait avatar
 * from the library (avatarFor), the bake is asked for THAT avatar
 * (avatar_id on request and status), so each portrait avatar gets its own
 * face set, deduped server-side by portrait hash. Without one (old proxy,
 * no library, a model avatar) the request is the old per-character one.
 *
 * Stages (261106, the WorldLink first-link intro): besides the ui state,
 * each run reports where it stands (`AnimaStage`: checking, requesting,
 * queued, running, downloading, ready, or how it ended) through onProgress,
 * so the intro can pace its status lines on the real pipeline.
 *
 * Download only what is needed (261124, product call 261124, storage egress):
 *   - The move-in sheet starts her bake but downloads nothing (`fetch` false):
 *     half the sheets were dismissed, and a third of the people who saw one
 *     never moved anyone in, yet each open downloaded a 5-45 MB pack. The
 *     pack (or cut-out) is downloaded once she really needs it: her desktop
 *     host starts or is restored, or the room editor opens. A sheet run still
 *     polling when the host starts is upgraded in place. A character that
 *     already has a look on disk keeps it current from any trigger.
 *   - One download per archive at a time: a second run for the same pack (a
 *     portrait or avatar change restarting her run mid-download) waits for
 *     the first instead of downloading it again.
 *   - The proxy may offer a smaller encoding of the same pack (`pack_format`
 *     2: AVIF frames, see shared/facepack.ts) with the older encoding's sha in
 *     `alt_sha256`; a pack on disk in either encoding is used as is.
 *   - Packs she switched away from stay a while as spares (animaPacks.ts
 *     SPARE_PACKS), so switching back costs no download.
 *
 * Analytics: `seilink_anima` with `phase` (shape only, never the portrait or
 * a URL), see docs/agents/seilink-analytics.md. Every phase that downloaded
 * something carries `bytes` (what came over the network). 261129 (T581):
 * `ready` and `cutout` also split wait_ms into request_ms (the first answer),
 * bake_ms (first answer to the one that said ready: the cloud bake plus the
 * poll lag), polls, and, when this run downloaded, download_ms / install_ms.
 */
import type { AnimaFailure, AnimaShownKind, AnimaStage, AnimaStatus, AnimaTrigger, AnimaUiState } from '../../shared/anima';
import { animaPackId } from '../../shared/anima';
import { ANIMA_CUTOUT_MAX_BYTES, AnimaPackError, type AnimaCutoutEntry, type AnimaIndexEntry, type AnimaPackStore } from './animaPacks';

export const CHECK_TTL_MS = 12 * 60 * 60 * 1000;
export const POLL_MAX_MS = 25 * 60 * 1000;
export const DOWNLOAD_MAX_BYTES = 60 * 1024 * 1024;
/** How long an old pack stays after a new one replaced it (a view may still be reading it). */
export const PRUNE_DELAY_MS = 120_000;
/** After a portrait edit the cloud row may lag the local save: look again at these delays. */
export const PORTRAIT_RECHECK_MS = [20_000, 90_000, 240_000] as const;
/** The newest pack encoding this build reads (261124: 2 = AVIF frames). Sent on request and status. */
export const ANIMA_PACK_FORMAT = 2;
/** Triggers that mean she is on screen now and needs her look on disk. */
const FETCH_TRIGGERS: ReadonlySet<AnimaTrigger> = new Set<AnimaTrigger>(['editor', 'host_start', 'host_restore']);

export type ProxyState = 'none' | 'queued' | 'running' | 'ready' | 'no_pack' | 'failed' | 'deferred' | 'unavailable';

export interface ProxyReply {
  state: ProxyState;
  reason?: string;
  portrait_hash?: string;
  pack?: {
    url: string;
    sha256: string;
    bytes: number | null;
    expires_in: number;
    /** 261124: the encoding (1 WebP, 2 AVIF); absent = 1. */
    format?: number;
    /** 261124: the same pack in other encodings; one of these on disk is used instead of downloading. */
    alt_sha256?: string[];
  };
  /** no_pack only (261118): a clean cut-out of her figure, a PNG. */
  cutout?: { url: string; sha256: string; bytes: number | null; expires_in: number };
  created?: boolean;
}

export class AnimaNoSession extends Error {
  constructor() {
    super('no session');
    this.name = 'AnimaNoSession';
  }
}

export interface AnimaClientDeps {
  /** Call sei-proxy with the user's Sei JWT. Throws AnimaNoSession when signed out. */
  api(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
  online(): boolean;
  /** GET a signed URL, at most maxBytes. */
  download(url: string, maxBytes: number): Promise<Uint8Array>;
  store: AnimaPackStore;
  /** Her local portrait ref (portrait_image + cloud watermark); undefined = no such character. */
  portraitRef(characterId: string): Promise<string | null | undefined>;
  /**
   * The library portrait avatar that plays for her (261106), or null: bake
   * her card image the old way. Optional (tests, old wiring).
   */
  avatarFor?(characterId: string): Promise<{ avatarId: string; rev: string } | null>;
  capture(event: string, props: Record<string, unknown>): void;
  /** Her pack is installed (or changed): views re-resolve her avatar. */
  onReady(characterId: string, packId: string): void;
  onStatus(status: AnimaStatus): void;
  /** The stage changed (AnimaStatus with `stage`); the ui state may be the same. */
  onProgress?(status: AnimaStatus): void;
  now(): number;
  setTimeout(fn: () => Promise<void> | void, ms: number): unknown;
  clearTimeout(t: unknown): void;
  log?(line: string): void;
}

interface Run {
  /** Bumped by reset(): a run from before an account switch stops. */
  gen: number;
  trigger: AnimaTrigger;
  startedAt: number;
  ui: AnimaUiState;
  timer: unknown;
  polls: number;
  /** A bake was waited on (not ready at the first answer). */
  waited: boolean;
  busy: boolean;
  /** portrait_changed: the hash the old pack was baked from, to spot a cloud row that has not caught up. */
  oldPortraitHash: string | null;
  recheck: number;
  /** The library avatar this run bakes (avatar_id), or null for the card image. */
  avatarId: string | null;
  /** 261124: download the pack when it is ready. False: bake only (the move-in sheet), until a fetch trigger upgrades the run. */
  fetch: boolean;
  /** 261129: when the proxy first answered (null until then), and when it said ready (for request_ms / bake_ms). */
  answeredAt: number | null;
  landedAt: number | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 261129 (T581): how often a run that downloads (she is on screen, waiting
 * for her look) polls while bakes usually land. Server side (7 days to
 * 261129) a cut-out lands 25-38 s after the request (p10-p90) and a face set
 * 56-97 s, so the 4 s poll added 2 s on average (up to 4 s) to every first
 * look. Bake-only runs (the move-in sheet) keep 4 s: nothing is waiting on
 * them, and the proxy allows 400 status reads an hour.
 */
export const FAST_POLL_MS = 2_000;
export const FAST_POLL_FROM_MS = 20_000;
const FAST_POLL_UNTIL_MS = 120_000;

// A bake takes about 50-70 s, so poll every 4 s for the first 2 minutes to show it as soon
// as it lands, then back off for slow or queued bakes (15 s for the next 150 s, then 45 s).
// By time since the run started (until 261129 by poll count, which came to the same times).
function pollDelay(elapsedMs: number, fast: boolean): number {
  if (elapsedMs < FAST_POLL_UNTIL_MS) return fast && elapsedMs >= FAST_POLL_FROM_MS ? FAST_POLL_MS : 4_000;
  if (elapsedMs < FAST_POLL_UNTIL_MS + 10 * 15_000) return 15_000;
  return 45_000;
}

function asReply(v: unknown): ProxyReply | null {
  const r = v as ProxyReply | null;
  return r && typeof r === 'object' && typeof r.state === 'string' ? r : null;
}

export class AnimaClient {
  private gen = 0;
  private readonly runs = new Map<string, Run>();
  private readonly ui = new Map<string, AnimaUiState>();
  private readonly stages = new Map<string, { stage: AnimaStage; failure?: AnimaFailure }>();
  /** Once per app run: (phase|character|...) keys already sent. */
  private readonly sent = new Set<string>();
  /** 261124: characters a fetch trigger asked for this run (their look is needed on disk). */
  private readonly wanted = new Set<string>();
  /** 261124: archive downloads in flight, by sha256 (a second run for the same pack waits for the first). */
  private readonly downloads = new Map<string, Promise<number>>();
  private pruned: Promise<number> | null = null;

  constructor(private readonly d: AnimaClientDeps) {}

  status(characterId: string): AnimaStatus {
    const st = this.stages.get(characterId);
    return { characterId, state: this.ui.get(characterId) ?? 'idle', ...(st ? { stage: st.stage, ...(st.failure ? { failure: st.failure } : {}) } : {}) };
  }

  /** A run for her is still going (a bake, a download, or her cut-out landing after `unavailable`). */
  inFlight(characterId: string): boolean {
    return this.runs.has(characterId);
  }

  /** Her pack id when it is on disk (RoomAvatar's facepackForCharacter). */
  packIdFor(characterId: string): Promise<string | null> {
    return this.d.store.packIdFor(characterId);
  }

  /** SeiLink opened for her. Never throws; resolves once the first answer is handled. */
  async prepare(characterId: string, trigger: AnimaTrigger): Promise<AnimaStatus> {
    if (!UUID_RE.test(characterId)) return this.status(characterId);
    if (FETCH_TRIGGERS.has(trigger)) this.wanted.add(characterId);
    const live = this.runs.get(characterId);
    if (live) {
      // A sheet run still baking: she is needed now, so it downloads when ready.
      if (this.wanted.has(characterId)) live.fetch = true;
      return this.status(characterId);
    }
    // Synchronously, before the first await: a caller that reads status() right after sees this run, not the last one's end.
    this.setStage(characterId, 'checking');
    try {
      // Once per run, before any install (every prepare waits on the same pass).
      this.pruned ??= this.d.store.prune(true).catch(() => 0);
      await this.pruned;
      const found = await this.refFor(characterId);
      if (!found) {
        this.setStage(characterId, 'unavailable');
        return this.status(characterId);
      }
      const { ref, avatarId } = found;
      const entry = await this.d.store.entry(characterId);
      const packId = entry ? await this.d.store.packIdFor(characterId) : null;
      const cut = entry ? null : await this.d.store.cutoutEntry(characterId).catch(() => null);
      const fresh = entry && packId && entry.portrait_ref === ref && this.d.now() - entry.checked_at < CHECK_TTL_MS;
      if (fresh && trigger !== 'portrait_changed') {
        this.setUi(characterId, 'ready');
        this.setStage(characterId, 'ready');
        this.once(`ready|${characterId}`, { phase: 'ready', trigger, from_cache: true, source: 'disk', wait_ms: 0 });
        return this.status(characterId);
      }
      if (!this.d.online()) {
        this.once(`skipped|offline|${characterId}`, { phase: 'skipped', reason: 'offline', trigger });
        if (packId) this.setUi(characterId, 'ready');
        this.setStage(characterId, packId ? 'ready' : 'offline');
        return this.status(characterId);
      }
      const run: Run = {
        gen: this.gen,
        trigger,
        startedAt: this.d.now(),
        ui: packId ? 'ready' : 'idle',
        timer: null,
        polls: 0,
        waited: false,
        busy: false,
        oldPortraitHash: trigger === 'portrait_changed' ? (entry?.portrait_hash ?? cut?.portrait_hash ?? null) : null,
        recheck: 0,
        avatarId,
        // A look already on disk is kept current from any trigger; else only a fetch trigger downloads.
        fetch: this.wanted.has(characterId) || !!entry || !!cut,
        answeredAt: null,
        landedAt: null,
      };
      this.runs.set(characterId, run);
      this.setStage(characterId, 'requesting');
      await this.ask(characterId, run, 'request', ref);
    } catch (err) {
      this.d.log?.(`[anima] prepare failed (${(err as Error).message})`);
      this.runs.delete(characterId);
      this.setStage(characterId, 'failed', 'error');
    }
    return this.status(characterId);
  }

  /**
   * Her character was saved. When her portrait ref differs from the one her
   * pack was checked against, ask again (a few times: the cloud row may lag
   * the local save). Only for characters that already went through SeiLink.
   */
  async portraitMaybeChanged(characterId: string): Promise<void> {
    const entry = await this.lookEntry(characterId);
    if (!entry && !this.ui.has(characterId)) return;
    const found = await this.refFor(characterId).catch(() => null);
    if (!found || (entry && entry.portrait_ref === found.ref)) return;
    this.stop(characterId);
    const gen = this.gen;
    this.d.setTimeout(async () => {
      if (gen === this.gen) await this.prepare(characterId, 'portrait_changed');
    }, PORTRAIT_RECHECK_MS[0]);
  }

  /**
   * Her effective library avatar changed (owner default, viewer pick, a new
   * card image): ask again now. Only for characters that went through SeiLink.
   */
  async avatarChanged(characterId: string): Promise<void> {
    const entry = await this.lookEntry(characterId);
    if (!entry && !this.ui.has(characterId)) return;
    const found = await this.refFor(characterId).catch(() => null);
    if (!found || (entry && entry.portrait_ref === found.ref)) return;
    this.stop(characterId);
    await this.prepare(characterId, 'portrait_changed');
  }

  /** Her pack's index entry, else her cut-out's (both carry the portrait ref they were made for). */
  private async lookEntry(characterId: string): Promise<{ portrait_ref: string | null } | null> {
    const pack = await this.d.store.entry(characterId).catch(() => null);
    return pack ?? (await this.d.store.cutoutEntry(characterId).catch(() => null));
  }

  /**
   * Her cloud cut-out (261118) as {sha256, path}, only while her look is
   * still the picture it was cut from (a new portrait or library avatar: null
   * until the next SeiLink open fetches the new one). Null when she has none.
   */
  async cutoutFor(characterId: string): Promise<{ sha256: string; path: string } | null> {
    if (!UUID_RE.test(characterId)) return null;
    const found = await this.d.store.cutoutFileFor(characterId).catch(() => null);
    if (!found) return null;
    const now = await this.refFor(characterId).catch(() => null);
    if (!now || now.ref !== found.entry.portrait_ref) return null;
    return { sha256: found.sha256, path: found.path };
  }

  /**
   * What her pack is checked against: the library avatar (`avatar:<id>:<rev>`)
   * when one plays, else her local portrait ref. Null: no such character.
   */
  private async refFor(characterId: string): Promise<{ ref: string | null; avatarId: string | null } | null> {
    const ref = await this.d.portraitRef(characterId);
    if (ref === undefined) return null;
    const avatar = this.d.avatarFor ? await this.d.avatarFor(characterId).catch(() => null) : null;
    if (avatar && UUID_RE.test(avatar.avatarId) && /^[0-9a-f]{16,64}$/.test(avatar.rev)) {
      return { ref: `avatar:${avatar.avatarId}:${avatar.rev}`, avatarId: avatar.avatarId };
    }
    return { ref, avatarId: null };
  }

  /** What a view ended up showing for her (once per character, surface and kind per run). */
  noteShown(characterId: string, kind: AnimaShownKind, surface: 'desktop' | 'editor', extra?: Record<string, unknown>): void {
    if (!UUID_RE.test(characterId)) return;
    this.once(`shown|${characterId}|${surface}|${kind}`, {
      phase: 'shown',
      avatar_kind: kind,
      surface,
      anima_state: this.ui.get(characterId) ?? 'idle',
      // 261122: a Live2D model's resolved parameters (standard or remapped ids, mouth/blink/gaze), shape only.
      ...(extra ?? {}),
    });
  }

  /** Account switch or quit: stop every poll; nothing from before carries on. */
  reset(): void {
    this.gen++;
    for (const id of [...this.runs.keys()]) this.stop(id);
    this.ui.clear();
    this.stages.clear();
    this.wanted.clear();
  }

  private stop(characterId: string): void {
    const run = this.runs.get(characterId);
    if (!run) return;
    if (run.timer) this.d.clearTimeout(run.timer);
    run.timer = null;
    this.runs.delete(characterId);
  }

  private setUi(characterId: string, state: AnimaUiState): void {
    if ((this.ui.get(characterId) ?? 'idle') === state) return;
    this.ui.set(characterId, state);
    try {
      this.d.onStatus(this.status(characterId));
    } catch {
      /* a closed window */
    }
  }

  private setStage(characterId: string, stage: AnimaStage, failure?: AnimaFailure): void {
    const was = this.stages.get(characterId);
    if (was && was.stage === stage && was.failure === failure) return;
    this.stages.set(characterId, failure ? { stage, failure } : { stage });
    try {
      this.d.onProgress?.(this.status(characterId));
    } catch {
      /* a closed window */
    }
  }

  private once(key: string, props: Record<string, unknown>): void {
    if (this.sent.has(key)) return;
    this.sent.add(key);
    this.capture(props);
  }

  private capture(props: Record<string, unknown>): void {
    try {
      this.d.capture('seilink_anima', props);
    } catch {
      /* analytics is optional */
    }
  }

  private schedule(characterId: string, run: Run, ms: number, ref: string | null): void {
    // The callback returns the poll's promise (tests await it; timers ignore it).
    run.timer = this.d.setTimeout(() => {
      run.timer = null;
      if (this.runs.get(characterId) !== run || run.gen !== this.gen) return undefined;
      return this.ask(characterId, run, 'status', ref);
    }, ms);
  }

  private schedulePoll(characterId: string, run: Run, ref: string | null): void {
    run.polls++;
    this.schedule(characterId, run, pollDelay(this.d.now() - run.startedAt, run.fetch), ref);
  }

  /** 261129: where a run's wait went (request_ms, bake_ms, polls), for `ready` and `cutout`. */
  private timings(run: Run): Record<string, number> {
    const answered = run.answeredAt ?? run.startedAt;
    return {
      request_ms: answered - run.startedAt,
      bake_ms: (run.landedAt ?? answered) - answered,
      polls: run.polls,
    };
  }

  private finish(characterId: string, run: Run): void {
    if (this.runs.get(characterId) === run) this.runs.delete(characterId);
  }

  private async ask(characterId: string, run: Run, kind: 'request' | 'status', ref: string | null): Promise<void> {
    if (run.busy) return;
    run.busy = true;
    let res: { status: number; body: unknown };
    try {
      res =
        kind === 'request'
          ? await this.d.api('POST', '/anima/v1/request', {
              character_id: characterId,
              ...(run.avatarId ? { avatar_id: run.avatarId } : {}),
              pack_format: ANIMA_PACK_FORMAT,
            })
          : await this.d.api(
              'GET',
              `/anima/v1/status/${encodeURIComponent(characterId)}?${run.avatarId ? `avatar_id=${encodeURIComponent(run.avatarId)}&` : ''}pack_format=${ANIMA_PACK_FORMAT}`,
            );
    } catch (err) {
      run.busy = false;
      if (err instanceof AnimaNoSession) {
        this.once(`skipped|signed_out|${characterId}`, { phase: 'skipped', reason: 'signed_out', trigger: run.trigger });
        this.setStage(characterId, 'unavailable');
        this.finish(characterId, run);
        return;
      }
      // Network: keep polling a bake we know about; give up on a first request.
      if (kind === 'status' && this.d.now() - run.startedAt < POLL_MAX_MS) {
        this.schedulePoll(characterId, run, ref);
        return;
      }
      this.once(`failed|network|${characterId}`, { phase: 'failed', reason: 'network', trigger: run.trigger });
      this.setStage(characterId, 'failed', 'network');
      this.settleUi(characterId, run);
      this.finish(characterId, run);
      return;
    }
    run.busy = false;
    if (run.gen !== this.gen || this.runs.get(characterId) !== run) return;
    run.answeredAt ??= this.d.now();

    if (res.status === 429 && this.d.now() - run.startedAt < POLL_MAX_MS) {
      this.schedule(characterId, run, 60_000, ref);
      return;
    }
    const reply = res.status === 200 ? asReply(res.body) : null;
    if (!reply) {
      const reason = res.status === 404 ? 'not_found' : res.status === 403 ? 'forbidden' : res.status === 401 ? 'auth' : `http_${res.status}`;
      const phase = res.status === 404 || res.status === 403 ? 'unavailable' : 'failed';
      this.once(`${phase}|${reason}|${characterId}`, { phase, reason, trigger: run.trigger });
      if (phase === 'unavailable') this.setStage(characterId, 'unavailable');
      else this.setStage(characterId, 'failed', res.status === 401 ? 'auth' : 'http');
      this.settleUi(characterId, run);
      this.finish(characterId, run);
      return;
    }

    if (kind === 'request') {
      this.once(`requested|${characterId}|${run.trigger}`, {
        phase: 'requested',
        trigger: run.trigger,
        state: reply.state,
        created: reply.created === true,
        fetch: run.fetch,
        // 261129: the first answer's round trip (the proxy queues the bake and wakes a worker before it answers).
        request_ms: run.answeredAt - run.startedAt,
      });
    }

    switch (reply.state) {
      case 'queued':
      case 'running': {
        // A portrait edit the cloud has not seen yet still answers for the old portrait.
        run.waited = true;
        if (this.ui.get(characterId) !== 'ready') this.setUi(characterId, 'preparing');
        if (this.d.now() - run.startedAt >= POLL_MAX_MS) {
          this.once(`failed|timeout|${characterId}`, { phase: 'failed', reason: 'poll_timeout', trigger: run.trigger });
          this.setStage(characterId, 'failed', 'timeout');
          this.settleUi(characterId, run);
          this.finish(characterId, run);
          return;
        }
        this.setStage(characterId, reply.state);
        this.schedulePoll(characterId, run, ref);
        return;
      }
      case 'ready': {
        if (run.oldPortraitHash && reply.portrait_hash === run.oldPortraitHash && run.recheck < PORTRAIT_RECHECK_MS.length - 1) {
          // The cloud row still has the old portrait: look again a little later.
          run.recheck++;
          this.schedule(characterId, run, PORTRAIT_RECHECK_MS[run.recheck], ref);
          return;
        }
        if (!run.fetch) return this.hold(characterId, run, reply.pack?.bytes ?? null);
        run.landedAt = this.d.now();
        await this.install(characterId, run, reply, ref);
        return;
      }
      case 'no_pack':
      case 'failed':
      case 'deferred':
      case 'unavailable':
      case 'none': {
        if (run.oldPortraitHash && reply.portrait_hash === run.oldPortraitHash && run.recheck < PORTRAIT_RECHECK_MS.length - 1) {
          run.recheck++;
          this.schedule(characterId, run, PORTRAIT_RECHECK_MS[run.recheck], ref);
          return;
        }
        if (reply.state === 'no_pack' && reply.cutout) {
          if (!run.fetch) return this.hold(characterId, run, reply.cutout.bytes ?? null);
          run.landedAt = this.d.now();
          await this.installCutout(characterId, run, reply, ref);
          return;
        }
        const phase = reply.state === 'none' ? 'failed' : reply.state;
        this.once(`${phase}|${characterId}|${reply.portrait_hash ?? ''}`, {
          phase,
          ...(reply.reason ? { reason: reply.reason } : reply.state === 'none' ? { reason: 'not_queued' } : {}),
          trigger: run.trigger,
          wait_ms: this.d.now() - run.startedAt,
        });
        if (reply.state === 'failed') this.setStage(characterId, 'failed', 'bake_failed');
        else this.setStage(characterId, 'unavailable');
        // Her old pack (or cut-out) was for another portrait: it no longer shows her.
        const entry = await this.d.store.entry(characterId).catch(() => null);
        const cut = await this.d.store.cutoutEntry(characterId).catch(() => null);
        const stalePack = !!entry && !!reply.portrait_hash && entry.portrait_hash !== reply.portrait_hash;
        const staleCut = !!cut && !!reply.portrait_hash && cut.portrait_hash !== reply.portrait_hash;
        if (staleCut) await this.d.store.setCutoutEntry(characterId, null).catch(() => {});
        if (stalePack) {
          await this.d.store.setEntry(characterId, null).catch(() => {});
          this.setUi(characterId, 'idle');
        } else {
          this.settleUi(characterId, run);
        }
        if (stalePack || staleCut) this.notifyReady(characterId, '');
        this.finish(characterId, run);
        return;
      }
    }
    this.finish(characterId, run);
  }

  /**
   * 261124: a bake-only run (the move-in sheet) found her look ready in the
   * cloud. Nothing is downloaded; a fetch trigger (her host starting, the
   * editor) asks again and downloads it. The stage goes back to none, as if
   * never asked: nothing is on its way.
   */
  private hold(characterId: string, run: Run, bytes: number | null): void {
    this.once(`held|${characterId}`, {
      phase: 'held',
      trigger: run.trigger,
      wait_ms: this.d.now() - run.startedAt,
      ...(typeof bytes === 'number' && bytes > 0 ? { skipped_bytes: bytes } : {}),
    });
    if (this.stages.delete(characterId)) {
      try {
        this.d.onProgress?.(this.status(characterId));
      } catch {
        /* a closed window */
      }
    }
    this.settleUi(characterId, run);
    this.finish(characterId, run);
  }

  /**
   * Download and install one archive, once at a time per sha256: a run that
   * finds the same download in flight waits for it. Resolves to the bytes
   * THIS call downloaded (0 when it joined another or the pack was there).
   */
  private fetchOnce(sha: string, start: () => Promise<number>): Promise<number> {
    const inflight = this.downloads.get(sha);
    if (inflight) return inflight.then(() => 0);
    const p = start().finally(() => {
      if (this.downloads.get(sha) === p) this.downloads.delete(sha);
    });
    this.downloads.set(sha, p);
    return p;
  }

  /** Back to ready if her pack is on disk, else idle. */
  private settleUi(characterId: string, run: Run): void {
    void this.d.store
      .packIdFor(characterId)
      .catch(() => null)
      .then((id) => {
        if (run.gen === this.gen) this.setUi(characterId, id ? 'ready' : 'idle');
      });
  }

  private notifyReady(characterId: string, packId: string): void {
    try {
      this.d.onReady(characterId, packId);
    } catch (err) {
      this.d.log?.(`[anima] ready push failed (${(err as Error).message})`);
    }
  }

  private async install(characterId: string, run: Run, reply: ProxyReply, ref: string | null): Promise<void> {
    const pack = reply.pack;
    if (!pack || !/^[0-9a-f]{64}$/.test(pack.sha256) || !/^https:\/\//i.test(pack.url)) {
      this.once(`failed|bad_reply|${characterId}`, { phase: 'failed', reason: 'bad_reply', trigger: run.trigger });
      this.setStage(characterId, 'failed', 'http');
      this.settleUi(characterId, run);
      this.finish(characterId, run);
      return;
    }
    // 261124: the same pack in another encoding already on disk (an older app's download) is used as is.
    const alts = (Array.isArray(pack.alt_sha256) ? pack.alt_sha256 : []).filter((s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s));
    let sha = pack.sha256;
    for (const alt of alts) {
      if (!(await this.d.store.hasPack(animaPackId(sha))) && (await this.d.store.hasPack(animaPackId(alt)))) sha = alt;
    }
    const id = animaPackId(sha);
    const before = await this.d.store.entry(characterId).catch(() => null);
    const had = await this.d.store.hasPack(id);
    const format = sha !== pack.sha256 ? 'alt' : pack.format === ANIMA_PACK_FORMAT ? ANIMA_PACK_FORMAT : 1;
    let bytes = 0;
    /** 261129: this run's download and install (sha256 check, unzip, write) times; empty when it downloaded nothing. */
    let spent: { download_ms: number; install_ms: number } | null = null;
    if (!had) {
      if (this.ui.get(characterId) !== 'ready') this.setUi(characterId, 'preparing');
      this.setStage(characterId, 'downloading');
      const t0 = this.d.now();
      let got = 0;
      try {
        bytes = await this.fetchOnce(sha, async () => {
          const zip = await this.d.download(pack.url, DOWNLOAD_MAX_BYTES);
          got = zip.byteLength;
          const t1 = this.d.now();
          await this.d.store.install(zip, sha);
          spent = { download_ms: t1 - t0, install_ms: this.d.now() - t1 };
          return zip.byteLength;
        });
      } catch (err) {
        const reason = err instanceof AnimaPackError ? err.code : 'download';
        // Bytes that came over the network and were then refused still cost egress.
        this.once(`failed|${reason}|${characterId}`, { phase: 'failed', reason, trigger: run.trigger, ...(got ? { bytes: got } : {}) });
        this.d.log?.(`[anima] install failed (${reason})`);
        this.setStage(characterId, 'failed', 'install');
        this.settleUi(characterId, run);
        this.finish(characterId, run);
        return;
      }
      if (bytes) this.d.log?.(`[anima] pack ${id} installed (${(bytes / 1e6).toFixed(1)} MB, format ${format}, ${this.d.now() - t0} ms)`);
    }
    if (run.gen !== this.gen) return;
    const entry: AnimaIndexEntry = {
      pack_sha256: sha,
      portrait_hash: reply.portrait_hash ?? null,
      portrait_ref: ref,
      checked_at: this.d.now(),
    };
    await this.d.store.setEntry(characterId, entry);
    // A face set replaces her cut-out (RoomAvatar prefers it anyway); the file goes at the next prune.
    const hadCut = !!(await this.d.store.cutoutEntry(characterId).catch(() => null));
    if (hadCut) await this.d.store.setCutoutEntry(characterId, null).catch(() => {});
    const changed = before?.pack_sha256 !== sha || hadCut;
    this.setUi(characterId, 'ready');
    this.setStage(characterId, 'ready');
    this.once(`ready|${characterId}|${sha}`, {
      phase: 'ready',
      trigger: run.trigger,
      from_cache: !run.waited,
      source: had || !bytes ? 'disk' : run.waited ? 'baked' : 'cloud_cache',
      wait_ms: this.d.now() - run.startedAt,
      // 261124: what came over the network for this look (0: it was on disk, or another run's download), and its encoding.
      bytes,
      pack_format: format,
      ...(bytes ? { pack_mb: Math.round(bytes / 1e5) / 10 } : {}),
      ...this.timings(run),
      ...(bytes && spent ? spent : {}),
    });
    this.finish(characterId, run);
    if (changed) {
      this.notifyReady(characterId, id);
      // Her old pack: removed once the views have moved to the new one.
      if (before) this.d.setTimeout(() => this.d.store.prune().then(() => undefined, () => undefined), PRUNE_DELAY_MS);
    }
  }

  /**
   * 261118: no_pack with a cut-out. Download it unless it is on disk, record
   * it for her, and have the views re-resolve when it changed. Any failure is
   * a plain no_pack for the user (her own cut-out of the picture stays).
   */
  private async installCutout(characterId: string, run: Run, reply: ProxyReply, ref: string | null): Promise<void> {
    const cut = reply.cutout!;
    this.setStage(characterId, 'unavailable');
    const fail = (reason: string): void => {
      this.once(`failed|cutout_${reason}|${characterId}`, { phase: 'failed', reason: `cutout_${reason}`, trigger: run.trigger });
      this.d.log?.(`[anima] cutout failed (${reason})`);
      this.settleUi(characterId, run);
      this.finish(characterId, run);
    };
    if (!/^[0-9a-f]{64}$/.test(cut.sha256) || !/^https:\/\//i.test(cut.url)) return fail('bad_reply');
    const before = await this.d.store.cutoutEntry(characterId).catch(() => null);
    const had = await this.d.store.hasCutout(cut.sha256);
    let bytes = 0;
    let spent: { download_ms: number; install_ms: number } | null = null;
    if (!had) {
      try {
        bytes = await this.fetchOnce(`cutout:${cut.sha256}`, async () => {
          const t0 = this.d.now();
          const png = await this.d.download(cut.url, ANIMA_CUTOUT_MAX_BYTES);
          const t1 = this.d.now();
          await this.d.store.installCutout(png, cut.sha256);
          spent = { download_ms: t1 - t0, install_ms: this.d.now() - t1 };
          return png.byteLength;
        });
      } catch (err) {
        return fail(err instanceof AnimaPackError ? err.code : 'download');
      }
    }
    if (run.gen !== this.gen) return;
    const entry: AnimaCutoutEntry = {
      sha256: cut.sha256,
      portrait_hash: reply.portrait_hash ?? null,
      portrait_ref: ref,
      checked_at: this.d.now(),
    };
    await this.d.store.setCutoutEntry(characterId, entry);
    // A face set for another portrait no longer shows her: the cut-out is her look now.
    const pack = await this.d.store.entry(characterId).catch(() => null);
    const stalePack = !!pack && !!reply.portrait_hash && pack.portrait_hash !== reply.portrait_hash;
    if (stalePack) await this.d.store.setEntry(characterId, null).catch(() => {});
    this.once(`cutout|${characterId}|${cut.sha256}`, {
      phase: 'cutout',
      trigger: run.trigger,
      source: had || !bytes ? 'disk' : run.waited ? 'baked' : 'cloud_cache',
      wait_ms: this.d.now() - run.startedAt,
      bytes,
      ...(bytes ? { cutout_kb: Math.round(bytes / 1024) } : {}),
      ...this.timings(run),
      ...(bytes && spent ? spent : {}),
    });
    this.settleUi(characterId, run);
    this.finish(characterId, run);
    if (stalePack || before?.sha256 !== cut.sha256 || before?.portrait_ref !== ref) {
      this.notifyReady(characterId, '');
      if (before && before.sha256 !== cut.sha256) this.d.setTimeout(() => this.d.store.prune().then(() => undefined, () => undefined), PRUNE_DELAY_MS);
    }
  }
}
