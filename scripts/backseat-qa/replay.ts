/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * scripts/backseat-qa/replay.ts — run one QA scenario (scenarios.ts) through
 * the REAL Backseat service in real time (261213). Adapted from
 * scripts/backseat-live-replay.ts: the service half (startBackseat,
 * handleTick, prompts, arbitration, cache layout) is the shipped code, and
 * the renderer half is reproduced from its pure modules. What this adds over
 * the live replay:
 *
 *   - frames come from synthetic scenes with known ground truth, not a video;
 *   - the player is modelled as VOICE: speech onset arms the user grid
 *     (captureController.armUserGrid, with its single-flight guard and the
 *     30 s reuse rule), voice activity drives the real playerFloor, and the
 *     line is dispatched END_SILENCE_MS + --stt-ms after speech ends
 *     (captureController.sendUserTick);
 *   - "phantom" voice activity: an onset that never becomes a line;
 *   - the real staleGate (createStaleGate) decides whether each screen line
 *     would be heard, at arrival and at the playhead;
 *   - --user-grid fresh composites at dispatch instead of using the latch
 *     (a counterfactual arm, not shipped behaviour).
 *
 * No TTS, STT or audio queue runs here. First audio is assumed
 * TTS_FIRST_AUDIO_MS after a line arrives.
 *
 *   npx tsx scripts/backseat-qa/replay.ts prep <scenarioId> <prepDir>
 *   npx tsx scripts/backseat-qa/replay.ts run <scenarioId> <prepDir> <outDir>
 *        --persona sui.json [--seed 7] [--user-grid latched|fresh] [--stt-ms 500]
 */
import { register } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { SCENARIOS, frameAt, truthAt } from './scenarios';
import { renderSvg } from './scenes';

const argv = process.argv.slice(2);
const cmd = argv[0];
function flag(name: string, dflt?: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
}
const FPS = 30;
const SR = 16_000;
/** dictation.ts END_SILENCE_MS: silence that closes an utterance. */
const END_SILENCE_MS = 600;
const TTS_FIRST_AUDIO_MS = 800;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function prep(id: string, dir: string): Promise<void> {
  const sc = SCENARIOS.find((s) => s.id === id);
  if (!sc) throw new Error(`no scenario ${id}`);
  const { CELL_W, CELL_H } = await import('../../src/shared/backseatIpc');
  const { THUMB_W, THUMB_H } = await import('../../src/renderer/src/lib/backseat/signals');
  const sharp = (await import('sharp')).default;
  mkdirSync(path.join(dir, 'cells'), { recursive: true });
  const n = Math.floor(sc.dur * 10);
  const thumbs = Buffer.alloc(n * THUMB_W * THUMB_H * 4);
  for (let i = 0; i < n; i++) {
    const svg = Buffer.from(renderSvg(frameAt(sc, i / 10), i / 10));
    const png = await sharp(svg).png().toBuffer();
    const cell = await sharp(png).resize(CELL_W, CELL_H, { fit: 'contain', background: '#000' }).jpeg({ quality: 72 }).toBuffer();
    writeFileSync(path.join(dir, 'cells', `${i}.jpg`), cell);
    const th = await sharp(png).resize(THUMB_W, THUMB_H, { fit: 'fill' }).ensureAlpha().raw().toBuffer();
    th.copy(thumbs, i * THUMB_W * THUMB_H * 4);
  }
  writeFileSync(path.join(dir, 'thumbs10.rgba'), thumbs);
  // 16 kHz mono: steady game noise plus loud bursts (gunfire, fanfare).
  const rand = mulberry32(99);
  const pcm = new Float32Array(Math.floor(sc.dur * SR));
  const amb = sc.ambient ?? 0.01;
  for (let i = 0; i < pcm.length; i++) {
    const t = i / SR;
    let a = amb;
    for (const b of sc.bursts ?? []) if (t >= b.t && t < b.t + b.dur) a = b.amp ?? 0.4;
    pcm[i] = (rand() * 2 - 1) * a;
  }
  writeFileSync(path.join(dir, 'audio.f32'), Buffer.from(pcm.buffer));
  writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ id, duration: sc.dur, nCells: n }));
  console.log(`prep ${id}: ${n} cells`);
}

async function run(id: string, prepDir: string, outDir: string): Promise<void> {
  const sc = SCENARIOS.find((s) => s.id === id);
  if (!sc) throw new Error(`no scenario ${id}`);
  const model = flag('model', 'claude-haiku-5-5')!;
  const seed = Number(flag('seed', '7'));
  const player = flag('player', 'Ouen')!;
  const userGrid = flag('user-grid', 'latched')!;
  const sttMs = Number(flag('stt-ms', '500'));
  mkdirSync(outDir, { recursive: true });
  const eventsPath = path.join(outDir, 'events.jsonl');
  writeFileSync(eventsPath, '');

  process.env.SEI_PROBE_USERDATA = mkdtempSync(path.join(tmpdir(), 'sei-bsqa-ud-'));
  register('../lib/electronStubHooks.mjs', import.meta.url);
  const keyPath = path.join(homedir(), '.sei-dev', 'anthropic-test-key');
  const realKey = (process.env.ANTHROPIC_API_KEY ?? readFileSync(keyPath, 'utf8')).trim();

  let t0 = 0;
  const vt = (wall = Date.now()): number => Math.round(wall - t0) / 1000;
  const ev = (o: Record<string, unknown>): void => appendFileSync(eventsPath, JSON.stringify({ vt: vt(), ...o }) + '\n');

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = typeof input === 'string' ? input : input?.url ?? String(input);
    if (!/api\.anthropic\.com\/v1\/messages/.test(url)) return origFetch(input, init);
    const headers = new Headers(init.headers ?? {});
    headers.set('x-api-key', realKey);
    headers.delete('authorization');
    let body = init.body;
    let streamed = false;
    try {
      const b = JSON.parse(String(body));
      b.model = model;
      streamed = b.stream === true;
      body = JSON.stringify(b);
    } catch { /* pass through */ }
    const start = Date.now();
    const res = await origFetch(url, { ...init, headers, body });
    void (async () => {
      try {
        const text = await res.clone().text();
        const usage: any = {};
        if (streamed) {
          for (const line of text.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            const d = JSON.parse(line.slice(6));
            if (d.type === 'message_start') Object.assign(usage, d.message?.usage ?? {});
            if (d.type === 'message_delta' && d.usage) Object.assign(usage, d.usage);
          }
        } else Object.assign(usage, JSON.parse(text).usage ?? {});
        ev({ type: 'api', status: res.status, ms: Date.now() - start, usage, ...(res.status !== 200 ? { error: text.slice(0, 300) } : {}) });
      } catch (err) {
        ev({ type: 'api', status: res.status, ms: Date.now() - start, parseError: String(err) });
      }
    })();
    return res;
  }) as typeof fetch;

  const { paths } = await import('../../src/main/paths');
  const { saveConfig, loadConfig } = await import('../../src/main/configStore');
  const { CharacterSchema } = await import('../../src/shared/characterSchema');
  const svc = await import('../../src/main/backseat/backseatService');
  const ipc = await import('../../src/shared/backseatIpc');
  const sig = await import('../../src/renderer/src/lib/backseat/signals');
  const { createSwitchDwell, switchDwellFor } = await import('../../src/renderer/src/lib/backseat/switchDwell');
  const { pickGridSamples, userGridAnchor } = await import('../../src/renderer/src/lib/backseat/gridPick');
  const { createEventLooks } = await import('../../src/renderer/src/lib/backseat/eventLooks');
  const { createHudState, decideHud, HUD_THUMB_W, HUD_THUMB_H } = await import('../../src/renderer/src/lib/backseat/hudSignal');
  const { createFillerHold } = await import('../../src/renderer/src/lib/voice/fillerHold');
  const { createPlayerFloor } = await import('../../src/renderer/src/lib/backseat/playerFloor');
  const { createStaleGate } = await import('../../src/renderer/src/lib/backseat/staleGate');
  const { rmsDb } = await import('../../src/renderer/src/lib/backseat/pcm');
  const sharp = (await import('sharp')).default;

  const cfg = await loadConfig();
  await saveConfig({ ...cfg, preferred_name: player, ai_backend_kind: 'local', provider: 'anthropic', chat_language: 'en' } as any);
  mkdirSync(path.dirname(paths.apiKeyPath()), { recursive: true });
  writeFileSync(paths.apiKeyPath(), 'sk-ant-dummy-replaced-on-the-wire');
  const rowRaw = JSON.parse(readFileSync(flag('persona')!, 'utf8'));
  const row = Array.isArray(rowRaw) ? rowRaw[0] : rowRaw;
  const { description: _d, ...metadata } = (row.metadata ?? {}) as Record<string, unknown>;
  void _d;
  const character = CharacterSchema.parse({
    id: row.id, kind: row.kind ?? 'custom', public_id: row.public_id ?? null, name: row.name, slug: row.slug ?? null,
    persona: { source: row.persona_source ?? '', expanded: row.persona_expanded ?? '' },
    is_default: false, shared: true, created: row.created_at ?? row.updated_at ?? new Date().toISOString(), metadata, username: row.username ?? null,
  });
  mkdirSync(paths.charactersDir(), { recursive: true });
  writeFileSync(paths.characterPath(character.id), JSON.stringify(character, null, 2));

  const meta = JSON.parse(readFileSync(path.join(prepDir, 'meta.json'), 'utf8'));
  const thumbsBuf = readFileSync(path.join(prepDir, 'thumbs10.rgba'));
  const TB = sig.THUMB_W * sig.THUMB_H * 4;
  /** thumbnail of the 30 fps frame i (scenes are rendered at 10 Hz) */
  const thumbAt = (i: number): Uint8ClampedArray => {
    const k = Math.min(meta.nCells - 1, Math.max(0, Math.floor(i / 3)));
    return new Uint8ClampedArray(thumbsBuf.buffer, thumbsBuf.byteOffset + k * TB, TB);
  };
  const pcmBuf = readFileSync(path.join(prepDir, 'audio.f32'));
  const pcm = new Float32Array(pcmBuf.buffer, pcmBuf.byteOffset, Math.floor(pcmBuf.byteLength / 4));
  const GAIN_WIN = 512;
  const gains: number[] = [];
  for (let i = 0; i + GAIN_WIN <= pcm.length; i += GAIN_WIN) gains.push(rmsDb(pcm.subarray(i, i + GAIN_WIN)));
  const gainAt = (sec: number): number => {
    const k = Math.floor((sec * SR) / GAIN_WIN) - 1;
    return k >= 0 && k < gains.length ? gains[k] : -100;
  };
  // The HUD arm's 64x36 thumbnails, made once from the cells and cached.
  const hudPath = path.join(prepDir, 'hud10.rgba');
  const HB = HUD_THUMB_W * HUD_THUMB_H * 4;
  if (!existsSync(hudPath)) {
    const out = Buffer.alloc(meta.nCells * HB);
    for (let k = 0; k < meta.nCells; k++) {
      const th = await sharp(readFileSync(path.join(prepDir, 'cells', `${k}.jpg`))).resize(HUD_THUMB_W, HUD_THUMB_H, { fit: 'fill' }).ensureAlpha().raw().toBuffer();
      th.copy(out, k * HB);
    }
    writeFileSync(hudPath, out);
  }
  const hudBuf = readFileSync(hudPath);
  const hudAt = (i: number): Uint8ClampedArray => {
    const k = Math.min(meta.nCells - 1, Math.max(0, Math.floor(i / 3)));
    return new Uint8ClampedArray(hudBuf.buffer, hudBuf.byteOffset + k * HB, HB);
  };
  const hud = createHudState();
  let lastHudAt = 0;
  const cellJpeg = (i: number): Buffer => readFileSync(path.join(prepDir, 'cells', `${Math.min(i, meta.nCells - 1)}.jpg`));

  interface Sample { at: number; cell: number; thumb: Uint8ClampedArray }
  const ring: Sample[] = [];
  const jolt = sig.createJoltState();
  const TH = { gainDb: ipc.JOLT_GAIN_DB, colorMad: ipc.JOLT_COLOR_MAD, colorFloor: ipc.JOLT_COLOR_FLOOR, refractoryMs: ipc.JOLT_REFRACTORY_MS };
  let frame = 0;
  let lastSampleAt = 0;
  let stopped = false;
  const total = Math.floor(meta.duration * FPS);

  // captureWorker.composite, 261213: gridPick (newest of each duplicate run,
  // oldest cell stretched to the player's start moment, pinned onset frame).
  let pinned: Sample | null = null;
  async function composite(anchorAt: number | null = null): Promise<any> {
    if (!ring.length) return null;
    const now = Date.now();
    const picked = pickGridSamples(ring, now, { anchorAt, pinned });
    if (!picked.length) return null;
    const { cols, w, h } = ipc.gridLayout(picked.length);
    const grid = await sharp({ create: { width: w, height: h, channels: 3, background: '#000' } })
      .composite(picked.map((s, i) => ({ input: cellJpeg(s.cell), left: (i % cols) * ipc.CELL_W, top: Math.floor(i / cols) * ipc.CELL_H })))
      .jpeg({ quality: 82 })
      .toBuffer();
    const small = await sharp(grid).resize(Math.round(w * ipc.PREV_GRID_SCALE), Math.round(h * ipc.PREV_GRID_SCALE)).jpeg({ quality: 82 }).toBuffer();
    const newestAt = picked[picked.length - 1].at;
    return {
      jpeg: grid,
      dataUrl: `data:image/jpeg;base64,${grid.toString('base64')}`,
      smallUrl: `data:image/jpeg;base64,${small.toString('base64')}`,
      ...(picked.length > 1 ? { nowUrl: `data:image/jpeg;base64,${cellJpeg(picked[picked.length - 1].cell).toString('base64')}` } : {}),
      capturedAt: newestAt,
      ages: picked.map((s) => Math.round(newestAt - s.at) / 1000),
      cellsVt: picked.map((s) => s.cell / 10),
    };
  }
  // No game speech in the synthetic audio: the screen transcript is empty.
  const look = async (): Promise<{ grid: any }> => ({ grid: await composite() });

  const characterId = character.id;
  let tickSeq = 0;
  /** newest tick per kind, so a line can be tied back to the grid it was written from */
  const lastTickOfKind = new Map<string, any>();
  async function sendTick(kind: 'start' | 'idle' | 'jolt' | 'user', grid: any, extra: Record<string, unknown> = {}, info: Record<string, unknown> = {}): Promise<void> {
    if (stopped || !grid) return;
    const sentAt = Date.now();
    const n = ++tickSeq;
    const rec = { n, kind, sentVt: vt(sentAt), capturedVt: vt(grid.capturedAt), cellsVt: grid.cellsVt, truthCells: grid.cellsVt.map((c: number) => truthAt(sc!, c)), ...info };
    lastTickOfKind.set(kind, rec);
    ev({ type: 'tick', ...rec, joltReason: extra.joltReason, text: extra.text });
    if (flag('dump-grids')) writeFileSync(path.join(outDir, `grid-${n}-${kind}.jpg`), grid.jpeg);
    let outcome: unknown;
    try {
      outcome = await svc.handleTick({
        characterId, kind, grid: grid.dataUrl, gridSmall: grid.smallUrl, capturedAt: grid.capturedAt, frameAges: grid.ages, shareLabel: sc!.label, ...extra,
      } as any);
    } catch (err) {
      ev({ type: 'tickError', n, kind, error: String(err) });
    }
    ev({ type: 'tickDone', n, kind, outcome, ms: Date.now() - sentAt });
  }

  const rand = mulberry32(seed);
  const floor = createPlayerFloor();
  let idleTimer: NodeJS.Timeout | undefined;
  let idleBusy = false;
  let lastSpokeLocalAt = 0;
  let quietExtra = 0;
  let switchDeferTimer: NodeJS.Timeout | undefined;
  const scheduleIdle = (): void => {
    if (stopped) return;
    clearTimeout(idleTimer);
    const delay = ipc.nextIdleDelayMs(rand) + quietExtra;
    idleTimer = setTimeout(() => {
      scheduleIdle();
      if (stopped || idleBusy) return;
      if (floor.holding()) return void ev({ type: 'skip', what: 'idle', why: 'player talking' });
      idleBusy = true;
      void (async () => {
        try {
          const { grid } = await look();
          if (grid) await sendTick('idle', grid);
        } finally {
          idleBusy = false;
        }
      })();
    }, delay);
  };
  // captureController.fireSwitch, 261204 version
  async function fireSwitch(sinceChangeMs: number, fast = false): Promise<void> {
    if (stopped) return;
    const userAt = floor.lastUserLineAt();
    if (userAt !== null && userAt >= Date.now() - sinceChangeMs) return void ev({ type: 'skip', what: 'switch', why: 'player spoke since the switch' });
    const gapLeft = floor.holding() ? 750 : ipc.MIN_SPEAK_GAP_MS + (fast ? 0 : quietExtra) - (Date.now() - lastSpokeLocalAt);
    if (gapLeft > 0) {
      clearTimeout(switchDeferTimer);
      switchDeferTimer = setTimeout(() => void fireSwitch(sinceChangeMs + gapLeft, fast), gapLeft + 250);
      return;
    }
    const { grid } = await look();
    if (!grid) return;
    await sendTick('jolt', grid, { joltReason: 'switch', sinceSwitchS: Math.round(sinceChangeMs / 100) / 10, ...(fast ? { fastSwitch: true } : {}) });
  }
  let pendingSwitchFast = false;
  let lastSwitchSignalAt = -Infinity;
  const switchDwell = createSwitchDwell({ dwellMs: ipc.SWITCH_DWELL_MS, onFire: (ms) => void fireSwitch(ms, pendingSwitchFast) });
  // captureController event looks (261213): delayed gain, HUD at once, coalesced
  const eventLooks = createEventLooks({
    onLook: (reason) => {
      if (stopped) return false;
      if (floor.holding()) {
        ev({ type: 'skip', what: `${reason} look`, why: 'player talking' });
        return false;
      }
      void (async () => {
        const { grid } = await look();
        if (grid) await sendTick('jolt', grid, { joltReason: reason });
      })();
      return true;
    },
  });
  const noteSpoke = (quietExtraMs = 0): void => {
    lastSpokeLocalAt = Date.now();
    quietExtra = Math.max(0, quietExtraMs);
    scheduleIdle();
  };
  /** captureController.sceneChangeSince over the frame thumbnails */
  const fr = (wall: number): number => Math.min(total - 1, Math.max(0, Math.round(((wall - t0) / 1000) * FPS)));
  const sceneChangeSince = (at: number): number | null => sig.blockMaxDelta(thumbAt(fr(at)), thumbAt(fr(Date.now())));

  const lines: Array<Record<string, unknown>> = [];
  let lastTurn: { kind: string; at: number } | null = null;
  const turnStart = new Map<string, number>();
  svc.initBackseatService({
    pushChatMessage: (_id: string, message: any, speech: any) => {
      if (message.role === 'user') return;
      const kind = lastTurn?.kind ?? '?';
      const tick = lastTickOfKind.get(kind) ?? {};
      const arrivedAt = Date.now();
      const rec: Record<string, unknown> = {
        vt: vt(), text: message.text, kind, tickN: tick.n, capturedVt: tick.capturedVt, truthCells: tick.truthCells,
        utter: tick.utter, speechEndVt: tick.speechEndVt, llmMs: lastTurn ? arrivedAt - lastTurn.at : null,
        heardVt: vt(arrivedAt + TTS_FIRST_AUDIO_MS), truthAtHeard: truthAt(sc!, vt(arrivedAt + TTS_FIRST_AUDIO_MS)),
      };
      const capAt = speech?.ambientCapturedAt as number | undefined;
      if (capAt !== undefined) {
        const logs: string[] = [];
        const gate = createStaleGate(message.text, capAt, { sceneChangeSince, userSpokeAt: () => floor.lastUserLineAt(), log: (l) => logs.push(l) });
        if (gate('arrival')) {
          rec.dropped = logs.join(' ');
        } else {
          setTimeout(() => {
            if (gate('playhead')) {
              rec.dropped = logs.join(' ');
              ev({ type: 'lineDropped', tickN: tick.n, why: rec.dropped });
            }
          }, TTS_FIRST_AUDIO_MS);
        }
      }
      lines.push(rec);
      ev({ type: 'line', ...rec });
    },
    pushState: () => {},
    pushLine: (_id: string, line: any) => {
      if (line.who === 'player') return;
      noteSpoke(line.quietExtraMs ?? 0);
    },
    requestClip: (cid: string, requestId: string) => setTimeout(() => svc.receiveClip(cid, requestId, null), 50),
    isCallActive: () => true,
    pushLog: () => {},
  } as any);
  const origLog = console.log;
  const origWarn = console.warn;
  const tap = (orig: typeof console.log) => (...a: unknown[]): void => {
    const s = a.map(String).join(' ');
    if (s.startsWith('[sei/backseat]')) {
      const msg = s.slice(15);
      const m = msg.match(/^tick (\w+)(?::\w+)? (?:-> turn|preempts)/);
      if (m) {
        lastTurn = { kind: m[1], at: Date.now() };
        turnStart.set(m[1], lastTurn.at);
      }
      const done = msg.match(/^turn (\w+): /);
      if (done && turnStart.has(done[1])) lastTurn = { kind: done[1], at: turnStart.get(done[1])! };
      ev({ type: 'log', msg });
    } else orig(...a);
  };
  console.log = tap(origLog);
  console.warn = tap(origWarn);

  await svc.startBackseat(characterId, 'window:1:0', sc.label, 'voice', undefined);
  ev({ type: 'meta', scenario: id, model, seed, userGrid, sttMs, character: character.name });

  t0 = Date.now();
  const frameLoop = setInterval(() => {
    const nowV = Date.now() - t0;
    while (frame < total && (frame * 1000) / FPS <= nowV) {
      const fwall = t0 + (frame * 1000) / FPS;
      const thumb = thumbAt(frame);
      sig.pushGain(jolt, fwall, gainAt(frame / FPS));
      const lastThumbAt = jolt.thumbTrace.length ? jolt.thumbTrace[jolt.thumbTrace.length - 1][0] : 0;
      if (fwall - lastThumbAt >= 100) sig.pushThumb(jolt, fwall, thumb);
      if (fwall - lastSampleAt >= ipc.SAMPLE_INTERVAL_MS) {
        lastSampleAt = fwall;
        ring.push({ at: fwall, cell: Math.round((frame / FPS) * 10), thumb: new Uint8ClampedArray(thumb) });
        while (ring.length && fwall - ring[0].at > ipc.BUFFER_MS) ring.shift();
      }
      if (fwall - lastHudAt >= 100) {
        lastHudAt = fwall;
        const hit = decideHud(hud, fwall, hudAt(frame));
        if (hit) {
          ev({ type: 'jolt', reason: 'hud', score: hit.score, bar: hit.bar, block: hit.block });
          if (floor.holding()) ev({ type: 'skip', what: 'hud jolt', why: 'player talking' });
          else eventLooks.hud();
        }
      }
      const fired = sig.decideJolt(jolt, fwall, thumb, TH);
      if (fired) {
        ev({ type: 'jolt', reason: fired });
        if (fired === 'color') {
          clearTimeout(switchDeferTimer);
          const cd = sig.colorDelta(jolt, fwall, thumb);
          const thr = sig.colorThreshold(jolt, TH);
          const d = switchDwellFor(cd, thr, fwall - lastSwitchSignalAt, ipc.SWITCH_DWELL_MS);
          lastSwitchSignalAt = fwall;
          pendingSwitchFast = d.fast;
          if (d.fast) ev({ type: 'fastSwitch', colorDelta: cd, thr });
          switchDwell.change(d.dwellMs);
        } else if (floor.holding()) {
          ev({ type: 'skip', what: 'gain jolt', why: 'player talking' });
        } else {
          eventLooks.gain();
        }
      }
      frame++;
    }
  }, 15);

  scheduleIdle();
  setTimeout(() => {
    void (async () => {
      const { grid } = await look();
      if (grid) await sendTick('start', grid);
    })();
  }, ipc.START_LOOK_MS);

  // ── the player's voice (captureController + useVoiceStore, 261213) ──
  let speakingNow = false;
  const utterBySpanT1 = new Map<number, number>();
  const sendUserTick = async (text: string, span: { t0: number; t1: number }): Promise<void> => {
    floor.noteUserLine();
    eventLooks.cancel();
    const idx = utterBySpanT1.get(span.t1) ?? -1;
    const anchorAt = userGrid === 'fresh' ? null : userGridAnchor(span, null, Date.now());
    const grid = await composite(anchorAt);
    pinned = null;
    if (!grid) return;
    const u = sc.utter![idx];
    await sendTick('user', grid, { text, ...(grid.nowUrl ? { gridNow: grid.nowUrl } : {}) }, { utter: idx, speechEndVt: u ? u.at + u.dur : null, gridAgeAtSendS: Math.round((Date.now() - grid.capturedAt) / 100) / 10 });
  };
  const fillerHold = createFillerHold({
    deliver: (text, span) => void sendUserTick(text, span!),
    onDrop: () => {
      pinned = null;
      ev({ type: 'fillerDropped' });
    },
    speaking: () => speakingNow,
    enabled: () => flag('no-filler-hold') === undefined,
  });
  (sc.utter ?? []).forEach((u, idx) => {
    // onSpeechActive(true): armUserGrid('voice') + setPlayerSpeaking(true)
    setTimeout(() => {
      floor.setSpeaking(true);
      speakingNow = true;
      ev({ type: 'speechStart', utter: idx, phantom: u.phantom === true });
      pinned = ring.length ? ring[ring.length - 1] : null;
    }, u.at * 1000);
    // the VAD closes END_SILENCE_MS after the last word
    setTimeout(() => {
      floor.setSpeaking(false);
      speakingNow = false;
    }, (u.at + u.dur) * 1000 + END_SILENCE_MS);
    // a phantom (junk) utterance is discarded: disarmUserGrid
    if (u.phantom) {
      setTimeout(() => {
        pinned = null;
      }, (u.at + u.dur) * 1000 + END_SILENCE_MS + sttMs);
      return;
    }
    // the transcript exists: dispatchUserTurn via the filler hold
    setTimeout(() => {
      const span = { t0: t0 + u.at * 1000, t1: t0 + (u.at + u.dur) * 1000 };
      utterBySpanT1.set(span.t1, idx);
      fillerHold.offer(u.text, span);
    }, (u.at + u.dur) * 1000 + END_SILENCE_MS + sttMs);
  });

  await new Promise((r) => setTimeout(r, (meta.duration + 0.5) * 1000));
  stopped = true;
  clearInterval(frameLoop);
  clearTimeout(idleTimer);
  switchDwell.cancel();
  eventLooks.cancel();
  fillerHold.cancel();
  clearTimeout(switchDeferTimer);
  ev({ type: 'end' });
  await new Promise((r) => setTimeout(r, 7000));
  writeFileSync(path.join(outDir, 'lines.json'), JSON.stringify(lines, null, 1));
  console.log = origLog;
  console.log(`run ${id} done: ${lines.length} lines -> ${outDir}`);
  process.exit(0);
}

if (cmd === 'prep') await prep(argv[1], argv[2]);
else if (cmd === 'run') {
  if (!existsSync(argv[2])) throw new Error(`no prep dir ${argv[2]}`);
  await run(argv[1], argv[2], argv[3]);
} else console.log('usage: prep <scenarioId> <dir> | run <scenarioId> <prepDir> <outDir> --persona sui.json');
