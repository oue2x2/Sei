// DST sweep: the Sei side, as in the app but without Electron or an LLM.
//
// Real main DST module + watcher (discovery on 27424), the supervisor's
// dst-listen / dst-respawn-offer / dst-offer-cancel glue (the same helper
// botSupervisor.ts calls), the REAL bot runtime (createRuntime: link,
// respawn, migration) and a stub brain that attaches the real adapter and
// records every handler call instead of calling a model.
import { createDontStarveGameModule } from '../../src/main/games/dontstarve/index';
import { createDstWatcher } from '../../src/main/games/dontstarve/watcher';
import { createDstLivesReporter } from '../../src/main/games/dontstarve/sessionLives';
import { handleDstPortMessage } from '../../src/main/games/dontstarve/listenGlue';
// @ts-ignore plain JS
import { createRuntime } from '../../src/bot/adapter/dontstarve/runtime.js';

export interface BrainCall { kind: string; evt: any; at: number; prompt?: string }

export class Session {
  rt: any = null;
  modEvents: { kind: string; ev: any; at: number }[] = [];
  brain: BrainCall[] = [];
  ended: { error: string; message: string; endReason?: string } | null = null;
  log: string[] = [];
  adapter: any = null;
  constructor(readonly characterId: string) {}

  waitMod(kind: string, ms: number, pred?: (ev: any) => boolean, since = 0): Promise<any | null> {
    const hit = () => this.modEvents.find((e) => e.kind === kind && e.at >= since && (!pred || pred(e.ev)));
    return waitUntil(() => hit()?.ev ?? null, ms);
  }

  waitBrain(kind: string, ms: number, pred?: (c: BrainCall) => boolean, since = 0): Promise<BrainCall | null> {
    return waitUntil(() => this.brain.find((c) => c.kind === kind && c.at >= since && (!pred || pred(c))) ?? null, ms);
  }

  waitEnded(ms: number) { return waitUntil(() => this.ended, ms); }

  /** A command over the real link (what a registry tool sends). */
  send(cmd: Record<string, unknown>, timeoutMs = 30_000): Promise<string> {
    return this.rt.link.send(cmd, { timeoutMs });
  }

  get self() { return this.rt?.link?.state?.self ?? null; }

  async stop() {
    try { await this.rt?.stop(); } catch { /* already stopped */ }
  }
}

export async function waitUntil<T>(fn: () => T | null | undefined | false, ms: number, step = 100): Promise<T | null> {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v as T;
    if (Date.now() - t0 > ms) return null;
    await new Promise((r) => setTimeout(r, step));
  }
}

export class App {
  prefab = 'wilson';
  watcher = createDstWatcher({ ports: [27424], log: (m) => this.out(`WATCHER ${m}`) });
  mod: ReturnType<typeof createDontStarveGameModule>;
  lives = createDstLivesReporter();
  sessions = new Map<string, Session>();
  started = false;

  constructor(readonly out: (m: string) => void) {
    this.mod = createDontStarveGameModule({
      watcher: this.watcher,
      log: (m) => this.out(`MODULE ${m}`),
      loadConfig: async () => ({ dst_survivor: { c1: { prefab: this.prefab } } }) as never,
      getCharacter: async () => ({ name: 'Sui' }) as never,
      getPackRoot: async () => '/nonexistent',
      detect: (async () => ({ kind: 'not_found' })) as never,
      install: (async () => ({ kind: 'not_found' })) as never,
      enable: (async () => {}) as never,
      isCurrent: async () => true,
      launch: async () => {},
    });
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.mod.watcher.start({ onUpdate: () => {} });
  }

  stop() {
    if (!this.started) return;
    this.started = false;
    this.mod.watcher.stop();
  }

  heartbeat() { return this.watcher.latestHeartbeat(); }

  /** Press Play: a fresh runtime for character c1 next to `nearUserid`. */
  async summon(opts: { nearUserid?: string; nearName?: string; dst?: Record<string, unknown> } = {}): Promise<Session> {
    const s = new Session('c1');
    const hb = this.heartbeat();
    const config = {
      adapter: {
        kind: 'dontstarve',
        dontstarve: {
          username: 'Sui', session: hb?.session ?? '', label: hb?.world ?? 'SeiSweep', day: hb?.day ?? 1, season: hb?.season ?? 'autumn',
          phase: hb?.phase ?? 'day', caves: !!hb?.caves, nearUserid: opts.nearUserid ?? hb?.players?.[0]?.userid ?? '',
          nearName: opts.nearName ?? hb?.players?.[0]?.name ?? '', prefab: this.prefab, survivorBrief: 'You are playing as a survivor.', announce: true,
          respawn_delay_ms: 2000, death_grace_ms: 2000,
          ...(opts.dst ?? {}),
        },
      },
      player_username: opts.nearName ?? 'Steve',
      persona: { name: 'Sui', expanded: 'x' },
      _seiCompanions: [],
    };
    const tag = (m: string) => { s.log.push(m); this.out(`  bot: ${m}`); };
    const hooks = {
      logger: { info: tag, warn: (m: string) => tag(`WARN ${m}`), error: (m: string) => tag(`ERR ${m}`) },
      summonDeadlineAt: Date.now() + 30_000,
      createBrain: async (adapter: any) => {
        s.adapter = adapter;
        const rec = (kind: string) => (evt: any) => {
          const call: BrainCall = { kind, evt, at: Date.now() };
          try {
            if (kind === 'onDeath') call.prompt = adapter.eventAddendum('sei:death', evt);
            if (kind === 'onAttacked') call.prompt = adapter.eventAddendum('sei:attacked', evt);
            if (kind === 'onIdleNudge') call.prompt = adapter.eventAddendum('sei:idle', evt);
          } catch { /* prompt text is evidence only */ }
          s.brain.push(call);
        };
        adapter.attach({
          onChat: rec('onChat'), onAttacked: rec('onAttacked'), onSpawn: rec('onSpawn'), onPlayerJoined: rec('onPlayerJoined'),
          onPlayerLeft: rec('onPlayerLeft'), onDying: rec('onDying'), onDeath: rec('onDeath'), onIdleNudge: rec('onIdleNudge'),
        });
        return { stop: async () => {}, setCompanions: () => {} };
      },
      onBrainReady: () => {}, onBrainLost: () => {},
      onConnected: () => tag('onConnected'),
      onDisconnected: (d: unknown) => tag(`onDisconnected ${JSON.stringify(d)}`),
      onError: (e: any) => { s.ended = e; tag(`onError ${JSON.stringify(e)}`); },
      onDashboard: () => {}, emitVisionCapability: () => {},
      postPortMessage: (msg: any) => {
        if (msg?.type === 'dst-lives') { this.lives.note('c1', msg); return; }
        void handleDstPortMessage({
          module: this.mod,
          characterId: 'c1',
          data: msg,
          reply: (r) => s.rt?.handlePortMessage(r),
          warn: (m) => tag(`GLUE ${m}`),
        });
      },
    };
    s.rt = await createRuntime(config, hooks);
    for (const kind of ['spawned', 'spawnfailed', 'despawned', 'death', 'attacked', 'survival', 'moderror', 'hostmigrating', 'bodymoved', 'bodydied', 'caughtup', 'leaderghost', 'actionfailed', 'result', 'ghost', 'revived', 'bodyrevived', 'ghoststuck']) {
      s.rt.link.events.on(kind, (ev: any) => s.modEvents.push({ kind, ev, at: Date.now() }));
    }
    this.sessions.set('c1', s);
    return s;
  }
}
