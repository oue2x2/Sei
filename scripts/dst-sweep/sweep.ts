#!/usr/bin/env -S npx tsx
// DST sweep (261212): drive Sei's DST helper through the game mechanics a real
// host hits, on a headless two-shard server, and report pass/fail per
// scenario. See scripts/dst-sweep/README.md.
//
//   npx tsx scripts/dst-sweep/sweep.ts [--only id,id] [--skip id,id] [--out dir] [--root dir] [--mod dir] [--workshop id,id]
//
// --workshop id,id: also download and enable these Steam Workshop mods
// (popular server mods, to check they live with the companion).
// --mod: load another copy of the helper (e.g. an older release extracted
// with `git archive`) to compare before/after.
//
// Pass = the scenario's own checks hold AND no Lua error / [sei] failure line
// appeared on either shard while it ran. A JSON + markdown table lands in
// <out>/results.{json,md}; the shard logs in <out>/{master,caves}.log.
// No LLM: the brain is a recording stub. Port 27424 must be free (Sei closed).
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { App, Session, waitUntil } from './app';
import { CAVES_ID, Cluster, prepareCluster, snapshotSeed, type Shard } from './cluster';
import { DEEP_SCENARIOS } from './deep';

const argv = process.argv.slice(2);
const opt = (n: string, d: string | null = null) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const REPO = path.resolve(import.meta.dirname, '..', '..');
// Work dir: the cluster root (world, seed copy) and the default output.
const WORK = process.env.DST_SWEEP_WORK ?? path.join(os.homedir(), '.cache', 'sei-dst-sweep');
const ROOT = opt('root', path.join(WORK, 'root'))!;
const OUT = opt('out', path.join(WORK, `out-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`))!;
const ONLY = opt('only')?.split(',') ?? null;
// --phase day|dusk|night|any: the phase each scenario starts in (default
// day, so a run does not depend on where the clock happens to be).
const PHASE = opt('phase') ?? 'day';
const SKIP = new Set(opt('skip')?.split(',') ?? []);
// A generated forest + caves cluster to copy the world from (first run
// only; later runs restore <root>/seed). Without one the servers generate.
const SEED = opt('seed', process.env.DST_SWEEP_SEED ?? null);

mkdirSync(OUT, { recursive: true });
const t0 = Date.now();
const out = (m: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sei's survivor ids (native/dst-mod/sei/scripts/sei/survivors.lua). */
export const SURVIVORS = ['wilson', 'willow', 'wolfgang', 'wendy', 'wx78', 'wickerbottom', 'waxwell', 'wigfrid', 'webber', 'winona', 'wortox', 'wormwood', 'warly', 'wurt', 'walter'];
/** The game's prefab for a Sei id (Survivors.GAME_PREFAB). */
const gamePrefab = (id: string) => (id === 'wigfrid' ? 'wathgrithr' : id);
const HOST = 'KU_host';

interface Result { id: string; title: string; status: 'pass' | 'fail' | 'skip'; notes: string[]; errors: string[]; secs: number }
interface Ctx {
  c: Cluster; app: App; notes: string[];
  check(ok: unknown, what: string): boolean;
  state(s: Shard): Promise<any>;
  host(s?: Shard, mortal?: boolean): Promise<void>;
  summon(o?: { near?: string; dst?: Record<string, unknown> }): Promise<Session>;
  endSession(): Promise<void>;
  session: Session | null;
  /** The survivor the next summon spawns. */
  setPrefab(prefab: string): void;
}
interface Scenario { id: string; title: string; run(x: Ctx): Promise<void | 'skip'> }

const results: Result[] = [];

async function main() {
  const cluster = new Cluster({ root: ROOT, out: OUT, repo: REPO, log: out, modDir: opt('mod') ?? undefined, workshop: opt('workshop')?.split(',').filter(Boolean) });
  const bail = () => { cluster.killNow(); process.exit(1); };
  process.on('SIGINT', bail);
  process.on('SIGTERM', bail);
  const how = prepareCluster(cluster.o, SEED);
  out(`world: ${how}; out ${OUT}`);
  const app = new App(out);
  try {
    await cluster.start();
    if (how === 'fresh') snapshotSeed(cluster.o);
    app.start();
    const x: Ctx = {
      c: cluster, app, notes: [], session: null,
      setPrefab(p) { app.prefab = p; },
      check(ok, what) { x.notes.push(`${ok ? 'ok' : 'FAIL'}: ${what}`); if (!ok) failed = true; return !!ok; },
      state: (s) => cluster.ask(s, 'state', `SW.state("${s}")`, 5000),
      async host(s = 'Master', mortal = false) {
        const st = await x.state(s);
        if (!st?.players?.some((p: any) => p.userid === HOST)) {
          cluster.con(s, `SW.player("${HOST}","Steve","wendy",nil,nil,${mortal ? 'true' : 'false'})`);
          await cluster.waitTag(s, 'player', 5000);
        }
        await waitUntil(() => app.heartbeat()?.players?.some((p) => p.userid === HOST), 8000);
      },
      async summon(o = {}) {
        if (x.session && !x.session.ended) await x.endSession();
        if (!o.near && !app.heartbeat()?.players?.some((p) => p.userid === HOST)) await x.host('Master');
        const t = Date.now();
        const s = await app.summon({ nearUserid: o.near ?? HOST, nearName: 'Steve', dst: o.dst });
        x.session = s;
        const sp = await s.waitMod('spawned', 30_000, undefined, t);
        x.check(sp, `summoned (spawned event${sp ? ` at ${Math.round(sp.x)},${Math.round(sp.z)}` : ''})`);
        await waitUntil(() => s.rt.link.state.hasFull, 8000);
        return s;
      },
      async endSession() {
        const s = x.session;
        x.session = null;
        if (!s) return;
        await s.stop();
        await sleep(1500);
      },
    };
    let failed = false;
    for (const sc of [...SCENARIOS, ...DEEP_SCENARIOS]) {
      if ((ONLY && !ONLY.includes(sc.id)) || SKIP.has(sc.id)) continue;
      if (!cluster.alive.Master || !cluster.alive.Caves) {
        // An earlier scenario took a shard down (that scenario failed):
        // boot it again from its last save so the rest still run.
        out('a shard is down: restarting the cluster');
        if (x.session) { await x.session.stop().catch(() => undefined); x.session = null; }
        try { await cluster.restart(); } catch (err) {
          results.push({ id: sc.id, title: sc.title, status: 'skip', notes: [`cluster restart failed: ${(err as Error).message}`], errors: [], secs: 0 });
          continue;
        }
        await waitUntil(() => app.watcher.getState().kind === 'open', 15_000);
      }
      if (PHASE !== 'any') {
        cluster.con('Master', `TheWorld:PushEvent("ms_setphase","${PHASE}")`);
        await sleep(300);
      }
      out(`=== ${sc.id}: ${sc.title}`);
      cluster.scenario = sc.id;
      x.notes = [];
      failed = false;
      const ts = Date.now();
      let status: Result['status'] = 'pass';
      try {
        const r = await withTimeout(sc.run(x), 240_000, sc.id);
        if (r === 'skip') status = 'skip';
      } catch (err) {
        x.notes.push(`FAIL: threw ${(err as Error).message}`);
        failed = true;
      }
      await sleep(1000);
      const errs = cluster.errors.filter((e) => e.scenario === sc.id).map((e) => `${e.shard}: ${e.line}`);
      if (status !== 'skip' && (failed || errs.length > 0)) status = 'fail';
      results.push({ id: sc.id, title: sc.title, status, notes: [...x.notes], errors: dedupe(errs).slice(0, 12), secs: Math.round((Date.now() - ts) / 1000) });
      out(`--- ${sc.id}: ${status.toUpperCase()}${errs.length ? ` (${errs.length} error lines)` : ''}`);
      for (const n of x.notes) out(`    ${n}`);
      for (const e of dedupe(errs).slice(0, 6)) out(`    ERR ${e.slice(0, 300)}`);
      writeResults();
    }
    await x.endSession();
  } catch (err) {
    out(`SWEEP ERROR ${(err as Error).stack}`);
  } finally {
    app.stop();
    await cluster.stop(false);
    writeResults();
    out(`done in ${Math.round((Date.now() - t0) / 1000)}s; results in ${OUT}/results.md`);
  }
  process.exit(0);
}

function dedupe(a: string[]) { return [...new Set(a.map((l) => l.replace(/^\w+: \[\d\d:\d\d:\d\d\]: /, (m) => m.split(' ')[0] + ' ')))]; }

function withTimeout<T>(p: Promise<T>, ms: number, id: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`scenario ${id} timed out after ${ms / 1000}s`)), ms))]);
}

function writeResults() {
  writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 2));
  const md = ['| scenario | result | evidence |', '|---|---|---|'];
  for (const r of results) {
    const ev = [...r.notes, ...r.errors.map((e) => `LUA: ${e}`)].join('<br>').replace(/\|/g, '\\|').slice(0, 1500);
    md.push(`| ${r.id}: ${r.title} | ${r.status} | ${ev} |`);
  }
  writeFileSync(path.join(OUT, 'results.md'), md.join('\n') + '\n');
}

// ── scenarios ────────────────────────────────────────────────────────────────

const lua = (s: string) => s;

/** Kill her body on `shard` and wait for the death and the ghost (ghost mode). */
async function ghostDeath(x: Ctx, s: Session, shard: Shard) {
  const t = Date.now();
  x.c.con(shard, body('b.components.health:Kill()'));
  const d = await s.waitMod('death', 15_000, undefined, t);
  const g = await s.waitMod('ghost', 20_000, undefined, t);
  return { t, d, g };
}
const body = (fn: string) => `local b=SW.body(); if b~=nil then ${fn} end`;

const SCENARIOS: Scenario[] = [
  {
    id: 'boot', title: 'both shards load the helper, idle without a summon',
    async run(x) {
      const m = await x.c.waitLine(/\[sei\] helper active/, 1, 'Master');
      void m;
      const st = await x.state('Master');
      const sc = await x.state('Caves');
      x.check(st && sc, 'both shards answer');
      x.check(st?.bodies === 0 && sc?.bodies === 0, 'no body before a summon');
      await waitUntil(() => x.app.watcher.getState().kind === 'open', 10_000);
      x.check(x.app.watcher.getState().kind === 'open', 'the app sees the world open (both shards heartbeat)');
    },
  },
  {
    id: 'client-build', title: 'every survivor built client-side (ismastersim=false), with and without TheWorld.net, host (helper) vs friend (no helper)',
    async run(x) {
      const rows: any[] = [];
      const off = x.c.onTag('Master', 'client', (o) => rows.push(o));
      for (const p of SURVIVORS.map(gamePrefab)) {
        x.c.con('Master', `SW.clientBuild("${p}", false, false)`);
        x.c.con('Master', `SW.clientBuild("${p}", true, false)`);
        x.c.con('Master', `SW.clientBuild("${p}", true, true)`);
        x.c.con('Master', `SW.clientBuildTasks("${p}", true)`);
      }
      await waitUntil(() => rows.length >= SURVIVORS.length * 4, 30_000);
      off();
      const bad = (f: (r: any) => boolean) => rows.filter(f).map((r) => `${r.prefab}${r.err ? ` (${String(r.err).split('\n')[0].slice(0, 140)})` : r.removeerr ? ` remove: ${String(r.removeerr).split('\n')[0].slice(0, 140)}` : ''}`);
      x.check(rows.length >= SURVIVORS.length * 4, `${rows.length} client builds reported`);
      const withNet = bad((r) => !r.tasks && !r.nonet && (!r.ok || r.removeok === false));
      const hostNoNet = bad((r) => !r.tasks && r.nonet && !r.nomod && (!r.ok || r.removeok === false));
      const tasks = bad((r) => r.tasks && !r.ok);
      const friendNoNet = bad((r) => !r.tasks && r.nonet && r.nomod && !r.ok);
      x.check(withNet.length === 0, `client build with TheWorld.net: ${withNet.length ? withNet.join('; ') : 'all 15 ok'}`);
      x.check(hostNoNet.length === 0, `client build before TheWorld.net, host client (helper loaded): ${hostNoNet.length ? hostNoNet.join('; ') : 'all 15 ok'}`);
      x.check(tasks.length === 0, `client build before TheWorld.net + its first-frame tasks: ${tasks.length ? tasks.join('; ') : 'all 15 ok'}`);
      // A friend's client has no helper: reported, not failed (nothing the server can patch).
      x.notes.push(`info: friend client (no helper) before TheWorld.net: ${friendNoNet.length ? `${friendNoNet.length}/15 throw, e.g. ${friendNoNet[0]}` : 'all 15 ok'}`);
    },
  },
  {
    id: 'summon', title: 'summon next to the host on the surface',
    async run(x) {
      await x.host('Master');
      const s = await x.summon();
      const st = await x.state('Master');
      x.check(st?.bodies === 1, `one body (${st?.bodies})`);
      x.check(st?.body && !st.body.dead, 'body alive');
      x.check(s.self, 'runtime has observations');
    },
  },
  {
    id: 'summon-survivors', title: 'Play as every survivor Sei offers: spawns the right prefab, despawns clean',
    async run(x) {
      await x.host('Master');
      const bad: string[] = [];
      for (const id of SURVIVORS) {
        x.app.prefab = id;
        const t = Date.now();
        const s = await x.app.summon({ nearUserid: HOST, nearName: 'Steve' });
        x.session = s;
        const sp = await s.waitMod('spawned', 20_000, undefined, t);
        const st = await x.state('Master');
        if (!sp || st?.body?.prefab !== gamePrefab(id)) {
          const fail = s.modEvents.find((e) => e.kind === 'spawnfailed' && e.at >= t);
          bad.push(`${id}: ${sp ? `body is ${st?.body?.prefab}` : `no spawn${fail ? ` (${fail.ev.reason})` : ''}`}`);
        }
        await x.endSession();
        const after = await x.state('Master');
        if (after?.bodies !== 0) bad.push(`${id}: ${after?.bodies} bodies after despawn`);
        x.c.con('Master', 'SW.cleanup()');
      }
      x.app.prefab = 'wilson';
      x.check(bad.length === 0, `all ${SURVIVORS.length} survivors: ${bad.length ? bad.join('; ') : 'spawn + despawn ok'}`);
    },
  },
  {
    id: 'phases', title: 'day, dusk, night, full moon with the host holding a torch',
    async run(x) {
      if (!x.session) await x.summon();
      x.c.con('Master', `local s=SW.find("${HOST}"); local t=SpawnPrefab("torch"); s.components.inventory:Equip(t)`);
      for (const ph of ['day', 'dusk', 'night']) {
        x.c.con('Master', `TheWorld:PushEvent("ms_setphase","${ph}")`);
        await sleep(6000);
      }
      x.c.con('Master', `TheWorld:PushEvent("ms_setmoonphase",{moonphase="full",iswaxing=false})`);
      await sleep(8000);
      const st = await x.state('Master');
      x.check(st?.body, `body present at full-moon night (hp ${Math.round(st?.body?.hp ?? -1)}, light ${st?.body?.light?.toFixed?.(2)})`);
      x.c.con('Master', `TheWorld:PushEvent("ms_setmoonphase",{moonphase="new",iswaxing=true}); TheWorld:PushEvent("ms_setphase","day")`);
      await sleep(2000);
    },
  },
  {
    id: 'seasons', title: 'winter freezing, summer overheating, spring rain + wetness, lightning on her',
    async run(x) {
      if (!x.session) await x.summon();
      x.c.con('Master', 'TheWorld:PushEvent("ms_setseason","winter")');
      x.c.con('Master', body('b.components.temperature:SetTemperature(-5)'));
      await sleep(8000);
      let st = await x.state('Master');
      x.notes.push(`winter: temp ${st?.body?.temp?.toFixed?.(1)} hp ${Math.round(st?.body?.hp ?? -1)}`);
      x.c.con('Master', 'TheWorld:PushEvent("ms_setseason","summer")');
      x.c.con('Master', body('b.components.temperature:SetTemperature(75)'));
      await sleep(8000);
      st = await x.state('Master');
      x.notes.push(`summer: temp ${st?.body?.temp?.toFixed?.(1)} hp ${Math.round(st?.body?.hp ?? -1)}`);
      x.c.con('Master', 'TheWorld:PushEvent("ms_setseason","spring"); TheWorld:PushEvent("ms_forceprecipitation", true)');
      x.c.con('Master', body('b.components.temperature:SetTemperature(25); b.components.moisture:DoDelta(60)'));
      await sleep(6000);
      x.c.con('Master', body('TheWorld:PushEvent("ms_sendlightningstrike", b:GetPosition())'));
      await sleep(4000);
      st = await x.state('Master');
      x.notes.push(`spring: wet ${st?.body?.wet?.toFixed?.(0)} hp ${Math.round(st?.body?.hp ?? -1)}`);
      x.c.con('Master', 'TheWorld:PushEvent("ms_forceprecipitation", false); TheWorld:PushEvent("ms_setseason","autumn")');
      x.c.con('Master', body('b.components.moisture:SetPercent(0); b.components.temperature:SetTemperature(25)'));
      x.check(true, 'seasons ran');
    },
  },
  {
    id: 'inventory', title: 'full inventory, equip, drop, chest store/take, craft at a science machine, cook, tent',
    async run(x) {
      const s = x.session ?? await x.summon();
      x.c.con('Master', 'TheWorld:PushEvent("ms_setphase","day")');
      const fill = ['log', 'cutgrass', 'twigs', 'rocks', 'flint', 'goldnugget', 'berries', 'carrot', 'meat', 'axe', 'pickaxe', 'torch', 'spear', 'footballhat', 'backpack', 'charcoal', 'nitre', 'petals'];
      for (const p of fill) x.c.con('Master', `SW.give("${p}", ${p === 'log' || p === 'cutgrass' || p === 'twigs' || p === 'rocks' ? 6 : 1})`);
      await sleep(2500);
      let st = await x.state('Master');
      x.check(Object.keys(st?.body?.inv ?? {}).length >= 15, `inventory holds ${Object.keys(st?.body?.inv ?? {}).length} kinds`);
      await waitUntil(() => s.self?.inv?.length, 5000);
      const axe = s.self?.inv?.find((i: any) => i.prefab === 'axe');
      if (axe) x.check(/equipped/.test(await s.send({ kind: 'equip', guid: axe.guid })), 'equip axe');
      const petals = s.self?.inv?.find((i: any) => i.prefab === 'petals');
      if (petals) x.check(/dropped/.test(await s.send({ kind: 'drop', guid: petals.guid })), 'drop petals');
      const chest = await x.c.ask('Master', 'near', 'SW.near("treasurechest", 3, true)', 3000);
      const store = await s.send({ kind: 'container', op: 'store', container: chest?.guid, item: 'rocks', count: 3 }, 30_000);
      x.check(/stored/.test(store), `chest store: ${store}`);
      const take = await s.send({ kind: 'container', op: 'take', container: chest?.guid, item: 'rocks', count: 2 }, 30_000);
      x.check(/took|taken|take/.test(take), `chest take: ${take}`);
      x.c.con('Master', 'SW.near("researchlab", 4, true)');
      await sleep(800);
      const noRope = await s.send({ kind: 'build', recipe: 'spear' }, 40_000);
      x.check(/missing ingredients/.test(noRope), `craft spear without rope says what is missing: ${noRope}`);
      x.c.con('Master', 'SW.give("rope", 1)');
      await sleep(500);
      const craft = await s.send({ kind: 'build', recipe: 'spear' }, 40_000);
      x.check(/built spear/.test(craft), `craft a never-made spear at the science machine: ${craft}`);
      x.c.con('Master', 'local f=SW.near("campfire", 3, true)');
      await sleep(800);
      const meat = (s.self?.inv ?? []).find((i: any) => i.prefab === 'meat');
      const fire = [...s.rt.link.state.ents.values()].find((e: any) => e.prefab === 'campfire');
      if (meat && fire) x.notes.push(`cook meat on a campfire: ${await s.send({ kind: 'action', name: 'COOK', target: fire.guid, invobject: meat.guid }, 30_000)}`);
      x.c.con('Master', 'TheWorld:PushEvent("ms_setphase","night")');
      x.c.con('Master', 'SW.near("tent", 4, true)');
      await sleep(1500);
      const tent = [...s.rt.link.state.ents.values()].find((e: any) => e.prefab === 'tent');
      if (tent) x.notes.push(`sleep in a tent at night: ${await s.send({ kind: 'action', name: 'SLEEPIN', target: tent.guid }, 20_000)}`);
      await sleep(4000);
      st = await x.state('Master');
      x.notes.push(`after tent: sg ${st?.body?.sg}`);
      x.c.con('Master', 'TheWorld:PushEvent("ms_setphase","day")');
      await sleep(2000);
      // Despawn drops everything at her feet.
      const before = st?.body;
      await x.endSession();
      x.c.con('Master', `SW.groundAt(${before?.x ?? 0}, ${before?.z ?? 0}, 6)`);
      const g = await x.c.waitTag('Master', 'ground', 3000);
      x.check(g && (g.log ?? 0) >= 1 && (g.axe ?? 0) >= 1, `inventory dropped where she stood on despawn (${JSON.stringify(g)?.slice(0, 200)})`);
      x.c.con('Master', 'SW.cleanup()');
    },
  },
  {
    id: 'deaths', title: 'killed by a mob, starvation, darkness; corpse removed, respawn beside host, cap',
    async run(x) {
      const s = await x.summon({ dst: { max_respawns: 3, quick_death_ms: 1000 } });
      const kills = [
        ['mob', `local sp=SW.near("spider_warrior",2,true); b.components.health:SetVal(1); sp.components.combat:DoAttack(b)`],
        ['hunger', `b.components.hunger:SetPercent(0); b.components.health:DoDelta(-10000, nil, "hunger")`],
        ['darkness', `b.components.health:DoDelta(-10000, nil, "darkness")`],
      ];
      for (const [cause, code] of kills) {
        const t = Date.now();
        x.c.con('Master', body(code));
        const d = await s.waitMod('death', 30_000, undefined, t);
        x.check(d, `${cause}: death event (cause ${d?.cause})`);
        const sp = await s.waitMod('spawned', 25_000, undefined, t);
        x.check(sp, `${cause}: respawned`);
        await sleep(2500);
        const st = await x.state('Master');
        x.check(st?.bodies === 1 && st?.body && !st.body.dead, `${cause}: one live body after respawn (${st?.bodies})`);
        x.c.con('Master', 'SW.cleanup()');
        await sleep(2000);
      }
      const t = Date.now();
      x.c.con('Master', body('b.components.health:Kill()'));
      const end = await s.waitEnded(20_000);
      x.check(end && /DST_DIED_TOO_OFTEN/.test(end.message), `4th death ends the session (${end?.error})`);
      await sleep(2500);
      const st = await x.state('Master');
      x.check(st?.bodies === 0, `no body left after the final death (${st?.bodies})`);
      void t;
      x.session = null;
    },
  },
  {
    id: 'drowning', title: 'body pushed into the ocean (drownable)',
    async run(x) {
      const s = await x.summon();
      x.c.con('Master', `SW.oceanNear("${HOST}", 600)`);
      const oc = await x.c.waitTag('Master', 'ocean', 5000);
      if (!oc || oc.none) { x.notes.push('no ocean within 600 of the host'); return 'skip'; }
      const t = Date.now();
      x.c.con('Master', body(`b.Physics:Teleport(${oc.x}, 0, ${oc.z})`));
      await sleep(12_000);
      const st = await x.state('Master');
      const died = s.modEvents.find((e) => e.kind === 'death' && e.at >= t);
      x.notes.push(`after the ocean: ${died ? `died (${died.ev.cause})` : `alive at ${Math.round(st?.body?.x)},${Math.round(st?.body?.z)} ocean=${st?.body?.ocean} hp ${Math.round(st?.body?.hp)}`}`);
      x.check(st?.body && !st.body.ocean, 'not left standing in the ocean');
      await x.endSession();
    },
  },
  {
    id: 'bosses', title: 'hound wave and a Deerclops next to her',
    async run(x) {
      const s = await x.summon();
      x.c.con('Master', 'TheWorld.components.hounded:ForceNextWave()');
      await sleep(15_000);
      x.c.con('Master', `local d=SW.near("deerclops", 14, true)`);
      await sleep(20_000);
      const st = await x.state('Master');
      x.notes.push(`after hounds + deerclops: ${st?.body ? `hp ${Math.round(st.body.hp)}` : 'no body'}; deaths ${s.modEvents.filter((e) => e.kind === 'death').length}`);
      x.c.con('Master', 'for _,v in pairs(Ents) do if v:IsValid() and (v.prefab=="deerclops" or v.prefab=="hound" or v.prefab=="icehound" or v.prefab=="firehound") then v:Remove() end end');
      x.check(true, 'ran');
      await x.endSession();
    },
  },
  {
    id: 'ghost-pvp', title: 'host dies (ghost) and haunts her; host hits her with PvP off',
    async run(x) {
      const s = await x.summon();
      x.c.con('Master', `local p=SW.find("${HOST}"); p.components.health:SetInvincible(false); p.components.health:Kill()`);
      await sleep(8000);
      let st = await x.state('Master');
      const host = st?.players?.find((p: any) => p.userid === HOST);
      x.notes.push(`host after death: ghost=${host?.ghost}`);
      x.c.con('Master', `local p=SW.find("${HOST}"); local b=SW.body(); if p and b then p:PushBufferedAction(BufferedAction(p, b, ACTIONS.HAUNT)); ACTIONS.HAUNT.fn(BufferedAction(p, b, ACTIONS.HAUNT)) end`);
      await sleep(3000);
      x.c.con('Master', `local p=SW.find("${HOST}"); p:PushEvent("respawnfromghost", {source=SW.body()})`);
      await sleep(8000);
      x.c.con('Master', `local p=SW.find("${HOST}"); local b=SW.body(); if p and b then p.components.combat:DoAttack(b) end`);
      await sleep(2000);
      st = await x.state('Master');
      x.notes.push(`after revive + hit: host ghost=${st?.players?.find((p: any) => p.userid === HOST)?.ghost}, body hp ${Math.round(st?.body?.hp ?? -1)}`);
      x.c.con('Master', `local p=SW.find("${HOST}"); if p then p.components.health:SetInvincible(true) end`);
      x.check(s.self, 'session alive');
      await x.endSession();
    },
  },
  {
    id: 'players', title: 'second player joins/leaves; host leaves while she is out; empty shard for 60 s',
    async run(x) {
      const s = await x.summon();
      x.c.con('Master', 'SW.player("KU_friend","Friend","wilson")');
      await sleep(4000);
      x.c.con('Master', 'SW.removePlayer("KU_friend","leave")');
      await sleep(3000);
      const t = Date.now();
      x.c.con('Master', `SW.removePlayer("${HOST}","leave")`);
      await sleep(60_000);
      const st = await x.state('Master');
      x.notes.push(`60 s with no player on the shard: bodies ${st?.bodies}, ended ${s.ended?.error ?? 'no'}, follow events ${s.modEvents.filter((e) => e.at >= t).map((e) => e.kind).join(',').slice(0, 120)}`);
      x.check(st?.bodies <= 1, 'no duplicate body');
      await x.endSession();
      await x.host('Master');
    },
  },
  {
    id: 'self-migrate', title: 'the companion herself is sent through the cave entrance (MIGRATE) and a wormhole (JUMPIN)',
    async run(x) {
      await x.summon();
      x.c.con('Master', `local b=SW.body(); local p=SW.cavePortal("${CAVES_ID}"); if b and p then b.Physics:Teleport(p.Transform:GetWorldPosition()); local ok,err=pcall(function() p.components.worldmigrator:Activate(b) end); SW.out("selfmig",{ok=ok,err=tostring(err)}) else SW.out("selfmig",{none=true}) end`);
      const r = await x.c.waitTag('Master', 'selfmig', 5000);
      x.notes.push(`worldmigrator:Activate(body): ${JSON.stringify(r)}`);
      await sleep(3000);
      const st = await x.state('Master');
      x.check(st?.body, `body still in the world after the portal (bodies ${st?.bodies})`);
      x.c.con('Master', `local b=SW.body(); local w=nil; for _,v in pairs(Ents) do if v:IsValid() and v.prefab=="wormhole" then w=v break end end; if b and w then local ok,err=pcall(function() w.components.teleporter:Activate(b) end); SW.out("selfworm",{ok=ok,err=tostring(err)}) else SW.out("selfworm",{none=true}) end`);
      const w = await x.c.waitTag('Master', 'selfworm', 5000);
      x.notes.push(`wormhole teleporter:Activate(body): ${JSON.stringify(w)}`);
      await sleep(5000);
      await x.endSession();
    },
  },
  {
    id: 'migrate-follow', title: 'host goes down a sinkhole and back up: she follows both ways with her inventory, no death counted',
    async run(x) {
      await x.host('Master');
      const s = await x.summon();
      for (const [p, n] of [['log', 6], ['cutgrass', 4], ['torch', 1], ['berries', 3]] as const) x.c.con('Master', `SW.give("${p}", ${n})`);
      await sleep(1500);
      // A backpack (equipped, with rocks inside: its record carries them).
      x.c.con('Master', body('local t=b.components.inventory:FindItem(function(i) return i.prefab=="torch" end); if t then b.components.inventory:Equip(t) end; local k=SpawnPrefab("backpack"); b.components.inventory:Equip(k); local r=SpawnPrefab("rocks"); r.components.stackable:SetStackSize(5); k.components.container:GiveItem(r); b.components.hunger:SetPercent(0.4)'));
      await sleep(1000);
      const before = (await x.state('Master'))?.body;
      x.c.con('Master', `SW.toPortal("${HOST}","${CAVES_ID}")`);
      await sleep(3000);
      // Down.
      const t = Date.now();
      x.c.con('Master', `SW.migrate("${HOST}","${CAVES_ID}")`);
      const gone = await s.waitMod('despawned', 8000, (e) => !!e.migrate, t);
      x.check(gone, `the body leaves with the host (despawned + migrate, ${gone?.carry?.length ?? 0} records)`);
      await sleep(2000);
      let m = await x.state('Master');
      x.check(m?.bodies === 0, `nobody left behind on the surface (${m?.bodies})`);
      x.check(!s.ended, 'session alive while the host is between shards');
      // The host's client takes a while to load the caves.
      await sleep(8000);
      x.check(!s.ended, 'still alive after 10 s in transit');
      x.c.con('Caves', `SW.arrive("${HOST}","Steve","1")`);
      const sp = await s.waitMod('spawned', 15_000, undefined, t);
      let c = await x.state('Caves');
      x.check(sp && c?.bodies === 1, `a new body beside the host in the caves (${c?.bodies}; carried ${sp?.carried})`);
      const inv = c?.body?.inv ?? {};
      x.check((inv.log ?? 0) === 6 && (inv.cutgrass ?? 0) === 4 && (inv.berries ?? 0) === 3, `inventory came along (${JSON.stringify(inv).slice(0, 160)})`);
      x.check(inv.torch >= 1 && inv.backpack >= 1 && inv.rocks === 5, `torch, backpack and what is in it came along (rocks ${inv.rocks})`);
      x.check(Math.abs((c?.body?.hunger ?? 0) - 0.4) < 0.05, `hunger carried over (${c?.body?.hunger?.toFixed?.(2)}, was ${before?.hunger?.toFixed?.(2)})`);
      const moved = await s.waitBrain('onAttacked', 5000, (b) => b.evt?.survivalKind === 'moved', t);
      x.check(moved && /down into the caves/.test(moved.prompt ?? ''), `brain told: ${moved?.prompt?.slice(0, 220)}`);
      x.check(s.brain.filter((b) => b.at >= t && b.kind === 'onDeath').length === 0 && s.rt.lives.deaths === 0, 'no death turn, no death counted');
      x.check(s.brain.filter((b) => b.at >= t && b.kind === 'onSpawn').length <= 1, 'one spawn hook (greeting-guarded in the real brain)');
      await sleep(12_000);
      c = await x.state('Caves');
      x.notes.push(`12 s in the caves: ${c?.body ? `hp ${Math.round(c.body.hp)} light ${c.body.light?.toFixed?.(2)}` : 'no body'}; deaths ${s.rt.lives.deaths}`);
      x.check(c?.body && !c.body.dead, 'alive in the caves');
      // Up.
      const t2 = Date.now();
      x.c.con('Caves', `SW.migrate("${HOST}","1")`);
      const gone2 = await s.waitMod('despawned', 8000, (e) => !!e.migrate, t2);
      x.check(gone2, 'leaves the caves with the host');
      await sleep(5000);
      x.c.con('Master', `SW.arrive("${HOST}","Steve","${CAVES_ID}")`);
      const sp2 = await s.waitMod('spawned', 15_000, undefined, t2);
      m = await x.state('Master'); c = await x.state('Caves');
      x.check(sp2 && m?.bodies === 1 && c?.bodies === 0, `back on the surface beside the host (surface ${m?.bodies}, caves ${c?.bodies})`);
      x.check((m?.body?.inv?.log ?? 0) === 6, 'inventory came back up');
      const moved2 = await s.waitBrain('onAttacked', 5000, (b) => b.evt?.survivalKind === 'moved', t2);
      x.check(/back up to the surface/.test(moved2?.prompt ?? ''), 'brain told she came back up');
      const lives = x.app.lives.take('c1');
      x.check(!s.ended && s.rt.lives.deaths === 0 && lives.migrations === 2, `session live, 0 deaths, 2 migrations reported (${JSON.stringify(lives)})`);
      await x.endSession();
      x.c.con('Master', 'SW.cleanup()');
    },
  },
  {
    id: 'migrate-mid-command', title: 'host takes the stairs while she is walking somewhere on an order',
    async run(x) {
      await x.host('Master');
      const s = await x.summon();
      x.c.con('Master', `SW.toPortal("${HOST}","${CAVES_ID}")`);
      await sleep(2000);
      const st = await x.state('Master');
      const far = s.send({ kind: 'goto', x: (st?.body?.x ?? 0) + 60, z: (st?.body?.z ?? 0) + 60 }, 60_000);
      await sleep(1500);
      const t = Date.now();
      x.c.con('Master', `SW.migrate("${HOST}","${CAVES_ID}")`);
      const res = await far;
      x.check(/interrupted: you followed/.test(res), `the order ends with the move as its reason: ${res}`);
      await sleep(3000);
      x.c.con('Caves', `SW.arrive("${HOST}","Steve","1")`);
      const sp = await s.waitMod('spawned', 15_000, undefined, t);
      x.check(sp, 'follows into the caves');
      const after = await s.send({ kind: 'say', text: 'hi' }, 10_000);
      x.check(/said/.test(after), `takes commands on the new body: ${after}`);
      await x.endSession();
      x.c.con('Caves', `SW.removePlayer("${HOST}")`);
      await sleep(1000);
      await x.host('Master');
    },
  },
  {
    id: 'migrate-while-dead', title: 'host takes the stairs while she is dead and waiting to respawn',
    async run(x) {
      await x.host('Master');
      const s = await x.summon({ dst: { respawn_delay_ms: 4000 } });
      x.c.con('Master', `SW.toPortal("${HOST}","${CAVES_ID}")`);
      await sleep(2000);
      const t = Date.now();
      x.c.con('Master', body('b.components.health:Kill()'));
      await s.waitMod('death', 8000, undefined, t);
      await sleep(500);
      x.c.con('Master', `SW.migrate("${HOST}","${CAVES_ID}")`);
      await sleep(9000);
      x.check(!s.ended, `session waits for the host (${s.ended?.error ?? 'live'})`);
      x.c.con('Caves', `SW.arrive("${HOST}","Steve","1")`);
      const sp = await s.waitMod('spawned', 15_000, undefined, t);
      const m = await x.state('Master'); const c = await x.state('Caves');
      x.check(sp && c?.bodies === 1 && m?.bodies === 0, `respawned beside the host in the caves (surface ${m?.bodies}, caves ${c?.bodies})`);
      const d = await s.waitBrain('onDeath', 5000, undefined, t);
      x.check(d?.evt?.detail?.outcome === 'respawned', 'death turn says she came back');
      await x.endSession();
      x.c.con('Caves', `SW.removePlayer("${HOST}")`);
      await sleep(1000);
      await x.host('Master');
    },
  },
  {
    id: 'migrate-fade', title: 'a heartbeat lands while the host is fading out at the stairs: the follow never comes back to the old shard',
    async run(x) {
      await x.host('Master');
      const s = await x.summon();
      x.c.con('Master', `SW.toPortal("${HOST}","${CAVES_ID}")`);
      await sleep(2500);
      const t = Date.now();
      // A 5 s fade (vanilla 13 frames): two or three master heartbeats land
      // while the host is still in AllPlayers with _despawning set.
      x.c.con('Master', `SW.migrateSlow("${HOST}","${CAVES_ID}", 5)`);
      x.check(await s.waitMod('despawned', 8000, (e) => !!e.migrate, t), 'the body leaves with the host');
      await sleep(6000);
      const m = await x.state('Master');
      const early = s.modEvents.find((e) => e.kind === 'spawned' && e.at >= t);
      x.check(!early && m?.bodies === 0, `no body back on the surface during the fade (bodies ${m?.bodies}, spawned ${early ? `at ${Math.round(early.ev.x)},${Math.round(early.ev.z)} caves=${early.ev.caves}` : 'no'})`);
      x.c.con('Caves', `SW.arrive("${HOST}","Steve","1")`);
      const sp = await s.waitMod('spawned', 15_000, (e) => e.caves === true, t);
      const c = await x.state('Caves');
      x.check(sp && c?.bodies === 1, `she follows into the caves once the host is there (${c?.bodies})`);
      await x.endSession();
      x.c.con('Caves', `SW.removePlayer("${HOST}")`);
    },
  },
  {
    id: 'migrate-irreplaceable', title: 'host takes the stairs while she holds an Eye Bone: it stays on the old shard, as the game does for players',
    async run(x) {
      await x.host('Master');
      const s = await x.summon();
      // The world spawns its own Eye Bone; count on top of it.
      const base = await x.c.ask('Master', 'countall', 'SW.countAll("chester_eyebone")');
      x.c.con('Master', 'SW.give("chester_eyebone", 1)');
      x.c.con('Master', 'SW.give("flint", 3)');
      await sleep(1000);
      x.c.con('Master', `SW.toPortal("${HOST}","${CAVES_ID}")`);
      await sleep(2500);
      const t = Date.now();
      x.c.con('Master', `SW.migrate("${HOST}","${CAVES_ID}")`);
      const gone = await s.waitMod('despawned', 8000, (e) => !!e.migrate, t);
      const packed = JSON.stringify(gone?.carry ?? []);
      x.check(gone && !packed.includes('chester_eyebone'), `the Eye Bone is not packed (${packed.includes('chester_eyebone') ? 'packed' : 'not packed'})`);
      await sleep(4000);
      x.c.con('Caves', `SW.arrive("${HOST}","Steve","1")`);
      await s.waitMod('spawned', 15_000, undefined, t);
      await sleep(2000);
      const mb = await x.c.ask('Master', 'countall', 'SW.countAll("chester_eyebone")');
      const cb = await x.c.ask('Caves', 'countall', 'SW.countAll("chester_eyebone")');
      const c = await x.state('Caves');
      x.check(mb?.ground === (base?.ground ?? 0) + 1 && mb?.n === (base?.n ?? 0) + 1 && (cb?.n ?? 0) === 0,
        `one more Eye Bone, on the surface ground (surface ${mb?.ground}/${mb?.n}, before ${base?.ground}/${base?.n}, caves ${cb?.n})`);
      x.check((c?.body?.inv?.flint ?? 0) === 3, `the rest came along (flint ${c?.body?.inv?.flint})`);
      await x.endSession();
      x.c.con('Caves', `SW.removePlayer("${HOST}")`);
      x.c.con('Master', 'SW.cleanup()');
    },
  },
  {
    id: 'migrate-items-safe', title: 'a follow that never completes (host never arrives; session stopped mid-move) leaves her things on the ground, no stray body later',
    async run(x) {
      // Short stash timer for the test (the helper default covers the
      // offer's whole lifetime).
      x.c.con('Master', 'local C=require("sei/carry"); C.STASH_TTL_S = 25');
      for (const how of ['never-arrives', 'stopped'] as const) {
        await x.host('Master');
        const s = await x.summon({ dst: { migrate_timeout_ms: 12_000 } });
        x.c.con('Master', 'SW.give("flint", 5)');
        await sleep(1000);
        x.c.con('Master', `SW.toPortal("${HOST}","${CAVES_ID}")`);
        await sleep(2500);
        const at = (await x.state('Master'))?.body;
        // Flint already on the ground there (an earlier case dropped some).
        const before = await x.c.ask('Master', 'count', `SW.countAt("flint", ${at?.x ?? 0}, ${at?.z ?? 0}, 6)`);
        const t = Date.now();
        x.c.con('Master', `SW.migrate("${HOST}","${CAVES_ID}")`);
        x.check(await s.waitMod('despawned', 8000, (e) => !!e.migrate, t), `${how}: the body leaves with the host`);
        if (how === 'stopped') {
          await sleep(2000);
          await x.endSession();
        } else {
          const end = await s.waitEnded(20_000);
          x.notes.push(`${how}: session ended ${end ? JSON.stringify(s.ended).slice(0, 80) : 'no'}`);
        }
        // The host shows up on the other shard after Sei gave up.
        x.c.con('Caves', `SW.arrive("${HOST}","Steve","1")`);
        await sleep(5000);
        const c = await x.state('Caves');
        x.check(c?.bodies === 0, `${how}: no stray body when the host arrives late (${c?.bodies})`);
        await sleep(Math.max(0, 30_000 - (Date.now() - t)));
        const all = await x.c.ask('Master', 'countall', 'SW.countAll("flint")');
        const near = await x.c.ask('Master', 'count', `SW.countAt("flint", ${at?.x ?? 0}, ${at?.z ?? 0}, 6)`);
        x.check((near?.n ?? 0) - (before?.n ?? 0) === 5, `${how}: the 5 flint are on the ground where she stood (${near?.n} there, ${before?.n} before; shard ${all?.n})`);
        x.c.con('Caves', `SW.removePlayer("${HOST}")`);
        x.c.con('Master', 'SW.cleanup()');
        await sleep(1000);
      }
      x.c.con('Master', 'local C=require("sei/carry"); C.STASH_TTL_S = nil');
    },
  },
  {
    id: 'migrate-death-tick', title: 'she dies in the same tick the host takes the stairs: her things drop at the corpse, nothing travels',
    async run(x) {
      await x.host('Master');
      const s = await x.summon({ dst: { max_respawns: 0 } });
      x.c.con('Master', 'SW.give("flint", 4)');
      await sleep(1000);
      x.c.con('Master', `SW.toPortal("${HOST}","${CAVES_ID}")`);
      await sleep(2500);
      const at = (await x.state('Master'))?.body;
      const before = await x.c.ask('Master', 'count', `SW.countAt("flint", ${at?.x ?? 0}, ${at?.z ?? 0}, 6)`);
      const t = Date.now();
      x.c.con('Master', `SW.migrate("${HOST}","${CAVES_ID}"); local b=SW.body(); b.components.health:SetInvincible(false); b.components.health:Kill()`);
      await sleep(5000);
      const moved = s.modEvents.find((e) => e.kind === 'despawned' && e.at >= t && e.ev.migrate);
      x.check(!moved, `no follow for a dead body (${moved ? `carry ${moved.ev.carry?.length}` : 'none'})`);
      const near = await x.c.ask('Master', 'count', `SW.countAt("flint", ${at?.x ?? 0}, ${at?.z ?? 0}, 6)`);
      x.check((near?.n ?? 0) - (before?.n ?? 0) === 4, `the 4 flint dropped at the corpse (${near?.n} there, ${before?.n} before)`);
      await x.endSession();
      x.c.con('Master', 'SW.cleanup()');
      x.c.con('Master', 'for _,v in pairs(Ents) do if v:IsValid() and v.prefab=="skeleton_player" then v:Remove() end end');
    },
  },
  {
    id: 'migrate-paused', title: 'paused, then the host takes the stairs: she is still paused on the other side',
    async run(x) {
      await x.host('Master');
      const s = await x.summon();
      s.rt.link.setPaused(true);
      await sleep(1000);
      x.check((await x.state('Master'))?.body?.paused === true, 'paused on the surface');
      x.c.con('Master', `SW.toPortal("${HOST}","${CAVES_ID}")`);
      await sleep(2500);
      const t = Date.now();
      x.c.con('Master', `SW.migrate("${HOST}","${CAVES_ID}")`);
      await s.waitMod('despawned', 8000, (e) => !!e.migrate, t);
      await sleep(3000);
      x.c.con('Caves', `SW.arrive("${HOST}","Steve","1")`);
      const sp = await s.waitMod('spawned', 15_000, undefined, t);
      await sleep(1500);
      const c = await x.state('Caves');
      x.check(sp && c?.body?.paused === true, `still paused in the caves (${c?.body?.paused})`);
      await x.endSession();
      x.c.con('Caves', `SW.removePlayer("${HOST}")`);
    },
  },
  {
    id: 'migrate-stay', title: 'told to stay (unfollow): the host goes down alone and she stays on the surface',
    async run(x) {
      await x.host('Master');
      const s = await x.summon();
      x.check(!!(await s.send({ kind: 'unfollow' })), 'unfollow');
      x.c.con('Master', `SW.migrate("${HOST}","${CAVES_ID}")`);
      await sleep(4000);
      x.c.con('Caves', `SW.arrive("${HOST}","Steve","1")`);
      await sleep(4000);
      const m = await x.state('Master');
      x.check(m?.bodies === 1 && !s.ended, `she stays where she was told (surface ${m?.bodies})`);
      await x.endSession();
      x.c.con('Caves', `SW.removePlayer("${HOST}")`);
      await sleep(1000);
      await x.host('Master');
    },
  },
  {
    id: 'catchup-far', title: 'host jumps far away (wormhole / Lazy Deserter): she reappears near them',
    async run(x) {
      await x.host('Master');
      const s = await x.summon();
      await sleep(2000);
      const t = Date.now();
      x.c.con('Master', `SW.hostFar("${HOST}", 200)`);
      const moved = await x.c.waitTag('Master', 'hostfar', 5000);
      if (!moved?.ok) { x.notes.push('no walkable spot 200 away'); return 'skip'; }
      const cu = await s.waitMod('caughtup', 20_000, undefined, t);
      x.check(cu, `caughtup event (${JSON.stringify(cu)?.slice(0, 120)}) after ${cu ? ((s.modEvents.find((e) => e.kind === 'caughtup')!.at - t) / 1000).toFixed(1) : '-'} s`);
      await sleep(6000);
      const st = await x.state('Master');
      x.check(st?.body && (st.body.followd ?? 999) < 30, `beside the host again (${st?.body?.followd?.toFixed?.(1)} away), alive`);
      const b = await s.waitBrain('onAttacked', 3000, (c) => c.evt?.survivalKind === 'caughtup', t);
      x.check(/fell far behind Steve/.test(b?.prompt ?? ''), `brain told: ${b?.prompt?.slice(0, 120)}`);
      x.check(s.rt.lives.deaths === 0, 'no death');
      await x.endSession();
    },
  },
  {
    id: 'catchup-busy', title: 'no catch-up while she warms up at a fire or flees: the reflex keeps her',
    async run(x) {
      await x.host('Master');
      const s = await x.summon();
      await sleep(1500);
      // Freezing beside a burning campfire, the host 40 away.
      x.c.con('Master', body('local x,y,z=b.Transform:GetWorldPosition(); local f=SpawnPrefab("campfire"); f.sw_spawned=true; f.Transform:SetPosition(x+3,0,z); b.components.temperature:SetTemperature(-30)'));
      await sleep(1500);
      let t = Date.now();
      x.c.con('Master', `SW.hostFar("${HOST}", 40)`);
      // Winter keeps pulling her back below freezing while the fire warms.
      for (let i = 0; i < 7; i++) {
        await sleep(2000);
        x.c.con('Master', body('b.components.temperature:SetTemperature(-20)'));
      }
      const st = await x.state('Master');
      let cu = s.modEvents.find((e) => e.kind === 'caughtup' && e.at >= t);
      x.notes.push(`warming: temp ${st?.body?.temp?.toFixed?.(1)}, host ${st?.body?.followd?.toFixed?.(1)} away`);
      x.check(!cu, `no catch-up while freezing at the fire (${cu ? JSON.stringify(cu.ev).slice(0, 80) : 'none'})`);
      // Fleeing, walled in so walking cannot close the gap (with no hostile
      // in sight the flee node lets Follow walk her in).
      x.c.con('Master', body('b.components.temperature:SetTemperature(30)'));
      x.c.con('Master', 'SW.cleanup()');
      x.c.con('Master', 'SW.wallIn(2.5)');
      await x.c.waitTag('Master', 'wallin', 5000);
      x.c.con('Master', body('b.sei.flee = GetTime() + 30'));
      t = Date.now();
      x.c.con('Master', `SW.hostFar("${HOST}", 80)`);
      await sleep(12_000);
      cu = s.modEvents.find((e) => e.kind === 'caughtup' && e.at >= t);
      x.check(!cu, `no catch-up while fleeing (${cu ? JSON.stringify(cu.ev).slice(0, 80) : 'none'})`);
      x.c.con('Master', body('b.sei.flee = nil'));
      const later = await s.waitMod('caughtup', 15_000, undefined, t);
      x.check(later, 'catches up once the flight is over');
      if (!later) x.notes.push(`diag ${JSON.stringify(await x.c.ask('Master', 'diag', 'SW.diag()'))}`);
      await x.endSession();
      x.c.con('Master', 'SW.cleanup()');
    },
  },
  {
    id: 'catchup-quiet', title: 'repeated catch-ups (a beefalo ride) start one brain turn, not one each',
    async run(x) {
      await x.host('Master');
      const s = await x.summon();
      await sleep(1500);
      const t = Date.now();
      for (let i = 0; i < 3; i++) {
        const ti = Date.now();
        x.c.con('Master', `SW.hostFar("${HOST}", 120)`);
        x.check(await s.waitMod('caughtup', 20_000, undefined, ti), `catch-up ${i + 1}`);
        await sleep(3000);
      }
      const turns = s.brain.filter((b) => b.at >= t && b.kind === 'onAttacked' && b.evt?.survivalKind === 'caughtup').length;
      x.check(turns === 1, `one brain turn for 3 catch-ups (${turns})`);
      await x.endSession();
    },
  },
  {
    id: 'catchup-walled', title: 'she is walled in and the host walks off: she reappears near them; an order holds her',
    async run(x) {
      await x.host('Master');
      const s = await x.summon();
      await sleep(1500);
      // Busy on an order: no catch-up while it runs.
      const st0 = await x.state('Master');
      x.c.con('Master', 'SW.wallIn(2.5)');
      await x.c.waitTag('Master', 'wallin', 5000);
      let doneAt = 0;
      const order = s.send({ kind: 'goto', x: (st0?.body?.x ?? 0) + 3, z: (st0?.body?.z ?? 0) + 40 }, 20_000).catch((e) => String(e))
        .then((r) => { doneAt = Date.now(); return r; });
      const t = Date.now();
      x.c.con('Master', `SW.hostFar("${HOST}", 40)`);
      await sleep(10_000);
      if (!doneAt) await s.send({ kind: 'stop' }).catch(() => undefined);
      const res = await order;
      x.notes.push(`the order: ${String(res).slice(0, 100)} after ${((doneAt - t) / 1000).toFixed(1)} s`);
      x.check(!s.modEvents.some((e) => e.kind === 'caughtup' && e.at >= t && e.at < doneAt), 'no catch-up while she works on an order');
      const cu = await s.waitMod('caughtup', 25_000, undefined, t);
      x.check(cu?.why === 'stuck', `caughtup once she is free (${JSON.stringify(cu)?.slice(0, 120)})`);
      await sleep(5000);
      const st = await x.state('Master');
      x.check(st?.body && (st.body.followd ?? 999) < 30, `out of the walls, near the host (${st?.body?.followd?.toFixed?.(1)} away)`);
      x.c.con('Master', 'SW.cleanup()');
      await x.endSession();
    },
  },
  {
    id: 'boat', title: 'host sails off on a boat: she waits on land (never drowns), catches up when they land',
    async run(x) {
      await x.host('Master');
      const s = await x.summon();
      x.c.con('Master', `SW.oceanNear("${HOST}", 600)`);
      const oc = await x.c.waitTag('Master', 'ocean', 5000);
      if (!oc || oc.none) { x.notes.push('no ocean within 600 of the host'); return 'skip'; }
      const home = (await x.state('Master'))?.players?.find((p: any) => p.userid === HOST);
      // Host to the shore, then onto a boat 12 out to sea.
      x.c.con('Master', `local p=SW.find("${HOST}"); p.Physics:Teleport(${oc.sx}, 0, ${oc.sz})`);
      await sleep(6000);
      const bx = oc.x + 12 * Math.cos(oc.a); const bz = oc.z + 12 * Math.sin(oc.a);
      const t = Date.now();
      x.c.con('Master', `SW.boatAt("${HOST}", ${bx}, ${bz})`);
      await x.c.waitTag('Master', 'boat', 5000);
      await sleep(15_000);
      let st = await x.state('Master');
      x.notes.push(`host at sea 15 s: body ${st?.body ? `hp ${Math.round(st.body.hp)}, on boat ${st.body.onboat}, ocean ${st.body.ocean}, ${st.body.followd?.toFixed?.(1)} away` : 'none'}`);
      x.check(st?.body && !st.body.ocean && !s.modEvents.some((e) => e.kind === 'death' && e.at >= t), 'not in the water, no death');
      x.check(!s.modEvents.some((e) => e.kind === 'caughtup' && e.at >= t), 'no teleport onto the boat');
      // The host lands far from where they set off (back where they started).
      const t2 = Date.now();
      x.c.con('Master', `local p=SW.find("${HOST}"); p.Physics:Teleport(${home?.x ?? oc.sx}, 0, ${home?.z ?? oc.sz})`);
      x.notes.push(`host lands ${Math.round(Math.hypot((home?.x ?? oc.sx) - oc.sx, (home?.z ?? oc.sz) - oc.sz))} from the shore`);
      const cu = await s.waitMod('caughtup', 20_000, undefined, t2);
      x.notes.push(cu ? `caught up once the host landed (${cu.dist} away)` : 'walked to the host (no catch-up needed)');
      await sleep(4000);
      st = await x.state('Master');
      x.check(st?.body && !st.body.ocean && (st.body.followd ?? 999) < 30, `with the host on land (${st?.body?.followd?.toFixed?.(1)} away)`);
      x.c.con('Master', 'SW.cleanup()');
      await x.endSession();
    },
  },
  {
    id: 'host-ghost', title: 'host dies: the brain hears it, she revives them with a telltale heart',
    async run(x) {
      await x.host('Master');
      const s = await x.summon();
      await sleep(1500);
      const t = Date.now();
      x.c.con('Master', `local p=SW.find("${HOST}"); p.components.health:SetInvincible(false); p.components.health:Kill()`);
      const g = await s.waitMod('leaderghost', 15_000, (e) => e.ghost === true, t);
      x.check(g, 'leaderghost event (ghost)');
      const b = await s.waitBrain('onAttacked', 3000, (c) => c.evt?.survivalKind === 'hostghost', t);
      x.check(/ghost.*telltale heart/.test(b?.prompt ?? ''), `brain told: ${b?.prompt?.slice(0, 100)}`);
      x.c.con('Master', 'SW.give("log", 1)');
      await sleep(500);
      const notHeart = await s.send({ kind: 'give', item: 'log', count: 1, userid: HOST }, 15_000).catch((e) => String(e));
      x.notes.push(`give a log to the ghost: ${notHeart}`);
      x.c.con('Master', 'SW.give("reviver", 1)');
      await sleep(1000);
      const r = await s.send({ kind: 'give', item: 'reviver', count: 1, userid: HOST }, 30_000).catch((e) => String(e));
      x.check(/coming back to life/.test(r), `give the heart: ${r}`);
      const back = await s.waitMod('leaderghost', 20_000, (e) => e.ghost === false, t);
      const st = await x.state('Master');
      x.check(back && !st?.players?.find((p: any) => p.userid === HOST)?.ghost, 'host alive again (leaderghost ghost=false)');
      x.c.con('Master', `local p=SW.find("${HOST}"); if p then p.components.health:SetInvincible(true) end`);
      await x.endSession();
    },
  },
  {
    id: 'host-ghost-night', title: 'host dies at night, no light: she does not camp by the glowing ghost, orders still run',
    async run(x) {
      await x.host('Master');
      const s = await x.summon();
      // Invincible: this is about the light habit, not Charlie.
      x.c.con('Master', body('b.components.health:SetInvincible(true)'));
      x.c.con('Master', 'TheWorld:PushEvent("ms_setphase","night")');
      await sleep(1500);
      const t = Date.now();
      x.c.con('Master', `local p=SW.find("${HOST}"); p.components.health:SetInvincible(false); p.components.health:Kill()`);
      x.check(await s.waitMod('leaderghost', 15_000, (e) => e.ghost === true, t), 'leaderghost event (ghost)');
      await sleep(4000);
      x.c.con('Master', 'SW.give("log", 1)');
      await sleep(500);
      const t1 = Date.now();
      const notHeart = await s.send({ kind: 'give', item: 'log', count: 1, userid: HOST }, 15_000).catch((e) => String(e));
      x.check(/only take a telltale heart/.test(notHeart), `an order answers at night beside the ghost (${((Date.now() - t1) / 1000).toFixed(1)} s): ${notHeart}`);
      x.c.con('Master', 'SW.give("reviver", 1)');
      await sleep(1000);
      const r = await s.send({ kind: 'give', item: 'reviver', count: 1, userid: HOST }, 30_000).catch((e) => String(e));
      x.check(/coming back to life/.test(r), `give the heart: ${r}`);
      x.c.con('Master', `local p=SW.find("${HOST}"); if p then p.components.health:SetInvincible(true) end`);
      x.c.con('Master', body('b.components.health:SetInvincible(false)'));
      await x.endSession();
    },
  },
  {
    id: 'auto-eat', title: 'hunger reflex: eats what suits the survivor, once per need, no loop; Wigfrid will not eat berries',
    async run(x) {
      await x.host('Master');
      for (const who of ['wilson', 'wigfrid']) {
        x.app.prefab = who;
        const s = await x.summon();
        const t = Date.now();
        x.c.con('Master', 'SW.give("berries", 4)');
        x.c.con('Master', 'SW.give("meat", 1)');
        await sleep(1000);
        x.c.con('Master', body('b.components.hunger:SetPercent(0.15)'));
        await sleep(12_000);
        const st = await x.state('Master');
        const ate = s.modEvents.filter((e) => e.kind === 'survival' && e.ev.what === 'ate' && e.at >= t).map((e) => e.ev.item);
        const fails = s.modEvents.filter((e) => e.kind === 'actionfailed' && e.at >= t).length;
        x.notes.push(`${who}: ate ${ate.join(',') || 'nothing'}; hunger ${st?.body?.hunger?.toFixed?.(2)}; berries left ${st?.body?.inv?.berries ?? 0}, meat ${st?.body?.inv?.meat ?? 0}; actionfailed ${fails}`);
        x.check(ate.length >= 1 && ate.length <= 4 && (st?.body?.hunger ?? 0) > 0.15, `${who} ate (${ate.length}x) and is less hungry`);
        x.check(fails <= 2, `${who}: no failed-eat loop (${fails})`);
        if (who === 'wigfrid') x.check(!ate.includes('berries'), 'Wigfrid ate no berries');
        await x.endSession();
      }
      x.app.prefab = 'wilson';
    },
  },
  {
    id: 'summon-in-caves', title: 'host is in the caves when Play is pressed',
    async run(x) {
      const st = await x.state('Caves');
      if (!st?.players?.some((p: any) => p.userid === HOST)) {
        x.c.con('Master', `SW.removePlayer("${HOST}")`);
        x.c.con('Caves', `SW.arrive("${HOST}","Steve","1")`);
        await sleep(5000);
      }
      const s = await x.summon();
      const c = await x.state('Caves');
      x.check(c?.bodies === 1, `body spawned in the caves next to the host (${c?.bodies})`);
      await sleep(15_000);
      const c2 = await x.state('Caves');
      x.notes.push(`15 s in the caves: ${c2?.body ? `alive hp ${Math.round(c2.body.hp)} light ${c2.body.light?.toFixed?.(2)}` : 'no body'}; deaths ${s.modEvents.filter((e) => e.kind === 'death').length}`);
      await x.endSession();
      x.c.con('Caves', `SW.removePlayer("${HOST}")`);
      await sleep(1000);
      await x.host('Master');
    },
  },
  {
    id: 'summon-race-migration', title: 'Play pressed while the host is mid-migration',
    async run(x) {
      await x.host('Master');
      x.c.con('Master', `SW.toPortal("${HOST}","${CAVES_ID}")`);
      await sleep(1000);
      const p = x.summon();
      await sleep(300);
      x.c.con('Master', `SW.migrate("${HOST}","${CAVES_ID}")`);
      await sleep(4000);
      x.c.con('Caves', `SW.arrive("${HOST}","Steve","1")`);
      await p.catch(() => undefined);
      await sleep(8000);
      const m = await x.state('Master'); const c = await x.state('Caves');
      x.notes.push(`body: surface ${m?.bodies}, caves ${c?.bodies}; session ${x.session?.ended ? 'ended ' + x.session.ended.error : 'live'}`);
      x.check(m?.bodies + c?.bodies <= 1, 'never two bodies');
      await x.endSession();
      x.c.con('Caves', `SW.removePlayer("${HOST}")`);
      await sleep(1000);
      await x.host('Master');
    },
  },
  {
    id: 'app-gone', title: 'Sei quits mid-session (no despawn): the mod removes the body; the mod idles without the app',
    async run(x) {
      const s = await x.summon();
      // Kill the runtime's link without a despawn: what a crashed bot looks like.
      await s.rt.link.close();
      x.session = null;
      await sleep(25_000);
      let st = await x.state('Master');
      x.check(st?.bodies === 0, `body removed after the runtime went away (${st?.bodies})`);
      x.app.stop();
      await sleep(15_000);
      st = await x.state('Master');
      x.check(st?.bodies === 0, 'mod idle with the app closed');
      x.app.start();
      await waitUntil(() => x.app.heartbeat(), 10_000);
      x.check(x.app.heartbeat(), 'app finds the world again');
    },
  },
  {
    id: 'host-quits', title: 'the host saves and quits with her out: her things are saved on the ground, Play again works',
    async run(x) {
      await x.host('Master');
      const s = await x.summon();
      x.c.con('Master', 'SW.give("flint", 7)');
      await sleep(1500);
      const st = await x.state('Master');
      const bx = st?.body?.x ?? 0; const bz = st?.body?.z ?? 0;
      x.check((st?.body?.inv?.flint ?? 0) === 7, 'she carries 7 flint');
      // Save and quit (both shards), then host the world again.
      await x.c.stop(true);
      const end = await s.waitEnded(30_000);
      x.notes.push(`session after the quit: ${end ? end.error : 'still live'}`);
      x.session = null;
      await x.c.start();
      await waitUntil(() => x.app.heartbeat(), 15_000);
      x.c.con('Master', `SW.countAt("flint", ${bx}, ${bz}, 8)`);
      const c = await x.c.waitTag('Master', 'count', 5000);
      x.check(c?.n === 7, `7 flint saved on the ground where she stood (${c?.n})`);
      const st2 = await x.state('Master');
      x.check(st2?.bodies === 0, `no body after the reload (${st2?.bodies})`);
      await x.host('Master');
      await x.summon();
      const st3 = await x.state('Master');
      x.check(st3?.bodies === 1, 'Play again gives one body');
      await x.endSession();
    },
  },
  {
    id: 'save-reload', title: 'c_save + c_reset (reload) with her out, then Play again',
    async run(x) {
      const s = await x.summon();
      x.c.con('Master', 'c_save()');
      await sleep(5000);
      x.c.con('Master', 'c_reset()');
      const end = await s.waitEnded(45_000);
      x.notes.push(`session after reload: ${end ? end.error : 'still live'}`);
      const back = await waitUntil(() => x.app.heartbeat()?.players !== undefined && x.c.alive.Master, 60_000);
      void back;
      await sleep(20_000);
      x.session = null;
      // The reload dropped the console stand-in too.
      const st = await x.state('Master');
      x.check(st && st.bodies === 0, `no leftover body after the reload (${st?.bodies})`);
      await x.host('Master');
      await x.summon();
      const st2 = await x.state('Master');
      x.check(st2?.bodies === 1, 'Play again after the reload gives one body');
      await x.endSession();
    },
  },
  // ── ghost mode (261212, helper 0.3.6) ────────────────────────────────────
  {
    id: 'ghost-default', title: 'ghost mode off (the default): a death still despawns the corpse and respawns her beside the host',
    async run(x) {
      await x.host('Master');
      const s = await x.summon();
      await sleep(1500);
      const gi = await x.c.ask('Master', 'ghostinfo', 'SW.ghostinfo()');
      x.check(gi?.ok && gi.ghostMode === false, `the body is not in ghost mode (${gi?.ghostMode})`);
      const t = Date.now();
      x.c.con('Master', body('b.components.health:Kill()'));
      const sp = await s.waitMod('spawned', 30_000, undefined, t);
      x.check(sp, 'respawned (a fresh body)');
      await sleep(2500);
      const st = await x.state('Master');
      x.check(st?.bodies === 1 && st.body && !st.body.ghost, `one living body (${st?.bodies}, ghost ${st?.body?.ghost})`);
      const turn = await s.waitBrain('onDeath', 5000, undefined, t);
      x.check(turn?.evt?.detail?.outcome === 'respawned', `death turn outcome ${turn?.evt?.detail?.outcome}`);
      await x.endSession();
      const lives = x.app.lives.take('c1');
      x.check(lives.ghost_mode === 'respawn' && lives.respawns === 1 && lives.ghost_seconds === undefined, `analytics: ${JSON.stringify(lives)}`);
    },
  },
  {
    id: 'ghost-death', title: 'ghost mode: she dies and stays a ghost (no despawn, no respawn), her things stay where she fell, she follows, work is refused, one long-ghost note',
    async run(x) {
      await x.host('Master');
      const s = await x.summon({ dst: { death_mode: 'ghost', ghost_stuck_ms: 30_000 } });
      x.c.con('Master', 'SW.rezScan(false)');
      x.c.con('Master', 'SW.give("log", 5)');
      await sleep(1500);
      const gi = await x.c.ask('Master', 'ghostinfo', 'SW.ghostinfo()');
      x.check(gi?.ok && gi.ghostMode === true, `the body heard the death mode (${gi?.ghostMode})`);
      // Earlier scenarios may have left logs on this spot: count before and after.
      const st0 = await x.state('Master');
      const near = st0?.body ? `SW.groundAt(${st0.body.x}, ${st0.body.z}, 8)` : null;
      const gr0 = near ? await x.c.ask('Master', 'ground', near) : null;
      const { t, d, g } = await ghostDeath(x, s, 'Master');
      x.check(d, `death event (${d?.cause})`);
      x.check(g, `ghost event (rez ${JSON.stringify(g?.rez)}, spent ${g?.spent})`);
      const turn = await s.waitBrain('onDeath', 8000, (c) => c.evt?.detail?.outcome === 'ghost', t);
      x.check(/You are a ghost now/.test(turn?.prompt ?? ''), `ghost death turn: ${turn?.prompt?.slice(0, 260)}`);
      await sleep(8000);
      const st = await x.state('Master');
      x.check(st?.bodies === 1 && st.body?.ghost === true, `still one body, a ghost, 8 s later (${st?.bodies}, ghost ${st?.body?.ghost}, sg ${st?.body?.sg})`);
      x.check(!s.modEvents.some((e) => (e.kind === 'despawned' || e.kind === 'spawned') && e.at >= t), 'no despawn, no respawn');
      x.check(s.brain.filter((c) => c.kind === 'onDeath' && c.at >= t).length === 1, 'one death turn');
      const gr = near ? await x.c.ask('Master', 'ground', near) : null;
      x.check((gr?.log ?? 0) - (gr0?.log ?? 0) === 5, `her things stay where she fell (${gr0?.log ?? 0} logs before, ${JSON.stringify(gr)})`);
      const r1 = await s.adapter.executeAction('gather', { item: 'twigs', count: 1 }, { signal: new AbortController().signal });
      x.check(/you are a ghost/.test(String(r1)), `the adapter refuses work: ${String(r1).slice(0, 80)}`);
      const r2 = await s.send({ kind: 'gather', prefab: 'twigs', count: 1 }, 10_000).catch((e) => String(e));
      x.check(/you are a ghost/.test(String(r2)), `the helper refuses work too: ${String(r2).slice(0, 80)}`);
      const r3 = await s.send({ kind: 'revive', timeoutS: 10 }, 15_000).catch((e) => String(e));
      x.check(/nothing you know of can revive you.*telltale heart/.test(String(r3)), `revive with nothing known: ${String(r3).slice(0, 140)}`);
      x.c.con('Master', `local p=SW.find("${HOST}"); local x0,_,z0=p.Transform:GetWorldPosition(); p.Transform:SetPosition(x0+22,0,z0)`);
      // Follow (behaviours/follow.lua) only closes in past max_dist 14.
      await sleep(8000);
      const st2 = await x.state('Master');
      const gi2 = await x.c.ask('Master', 'ghostinfo', 'SW.ghostinfo()');
      x.check(st2?.body?.ghost && (st2.body.followd ?? 99) < 8, `the ghost follows the host (${st2?.body?.followd?.toFixed?.(1)} away; ${JSON.stringify({ follow: gi2?.follow, cmd: gi2?.cmd, paused: gi2?.paused, sg: gi2?.sg, moving: gi2?.moving, brain: gi2?.brain })})`);
      const stuck = await s.waitBrain('onAttacked', 40_000, (c) => c.evt?.survivalKind === 'ghoststuck', t);
      x.check(/ghost for about/.test(stuck?.prompt ?? ''), `long-ghost turn: ${stuck?.prompt?.slice(0, 160)}`);
      await sleep(12_000);
      x.check(s.brain.filter((c) => c.at >= t && c.evt?.survivalKind === 'ghoststuck').length === 1, 'the long-ghost note comes once');
      x.check(s.rt.lives.deaths === 1 && s.rt.lives.respawns === 0 && s.rt.lives.ghost === true, `lives ${JSON.stringify(s.rt.lives)}`);
      await x.endSession();
      const st3 = await x.state('Master');
      x.check(st3?.bodies === 0, `stop removes the ghost (${st3?.bodies})`);
      const lives = x.app.lives.take('c1');
      x.check(lives.ghost_mode === 'ghost' && (lives.ghost_seconds ?? 0) >= 30 && lives.revivals === 0 && lives.deaths === 1, `analytics: ${JSON.stringify(lives)}`);
      x.c.con('Master', 'SW.rezScan(true)');
      x.c.con('Master', 'SW.cleanup()');
    },
  },
  {
    id: 'ghost-heart', title: 'ghost mode: the host gives her a telltale heart; she comes back with the penalty, the brain resumes, her things stay on the ground',
    async run(x) {
      await x.host('Master');
      const s = await x.summon({ dst: { death_mode: 'ghost' } });
      x.c.con('Master', 'SW.rezScan(false)');
      x.c.con('Master', 'SW.give("cutgrass", 4)');
      await sleep(1500);
      const { t, d, g } = await ghostDeath(x, s, 'Master');
      x.check(g, 'ghost');
      await sleep(3000);
      const h = await x.c.ask('Master', 'heart', `SW.heart("${HOST}")`);
      x.check(h?.ok, `the heart is accepted (${JSON.stringify(h)})`);
      const rv = await s.waitMod('revived', 20_000, undefined, t);
      x.check(rv?.by === 'heart', `revived event (by ${rv?.by}, hp ${rv?.hp}/${rv?.hpmax})`);
      await sleep(3000);
      const gi = await x.c.ask('Master', 'ghostinfo', 'SW.ghostinfo()');
      x.check(gi?.ok && !gi.ghost && gi.hp > 0 && (gi.penalty ?? 0) > 0, `alive with the revive penalty (hp ${gi?.hp}, max ${gi?.maxhp}, penalty ${gi?.penalty})`);
      const turn = await s.waitBrain('onAttacked', 5000, (c) => c.evt?.survivalKind === 'revived', t);
      x.check(/ALIVE again: a telltale heart/.test(turn?.prompt ?? ''), `revival turn: ${turn?.prompt?.slice(0, 200)}`);
      const gr = d ? await x.c.ask('Master', 'ground', `SW.groundAt(${d.x}, ${d.z}, 5)`) : null;
      x.check((gr?.cutgrass ?? 0) === 4, `her things are still on the ground (${JSON.stringify(gr)})`);
      x.c.con('Master', 'SW.give("log", 1)');
      await sleep(800);
      await waitUntil(() => s.self?.inv?.some((i: any) => i.prefab === 'log'), 5000);
      const r = await s.adapter.executeAction('drop', { item: 'log' }, { signal: new AbortController().signal }).catch((e: unknown) => String(e));
      x.check(!/you are a ghost/.test(String(r)), `commands work again: ${String(r).slice(0, 80)}`);
      x.check(s.rt.lives.revivals === 1 && s.rt.lives.revivedBy === 'heart' && s.rt.lives.ghost === false, `lives ${JSON.stringify(s.rt.lives)}`);
      await x.endSession();
      const lives = x.app.lives.take('c1');
      x.check(lives.revived_by === 'heart' && lives.revivals === 1, `analytics: ${JSON.stringify(lives)}`);
      x.c.con('Master', 'SW.rezScan(true)');
      x.c.con('Master', 'SW.cleanup()');
    },
  },
  {
    id: 'ghost-touchstone', title: 'ghost mode: she floats to a touch stone she saw and haunts it; dead again, that stone is spent for her, also in a new body',
    async run(x) {
      await x.host('Master');
      const s = await x.summon({ dst: { death_mode: 'ghost' } });
      x.c.con('Master', 'SW.rezScan(true)');
      const stone = await x.c.ask('Master', 'near', 'SW.near("resurrectionstone", 10)');
      x.check(stone?.ok, 'a touch stone 10 away');
      await sleep(4000);
      const { t, g } = await ghostDeath(x, s, 'Master');
      x.check(g?.rez?.[0]?.k === 'touchstone', `ghost event knows the stone (${JSON.stringify(g?.rez)})`);
      const turn = await s.waitBrain('onDeath', 8000, (c) => c.evt?.detail?.outcome === 'ghost', t);
      x.check(/floating to a touch stone/.test(turn?.prompt ?? ''), `death turn: ${turn?.prompt?.slice(0, 220)}`);
      const rv = await s.waitMod('revived', 60_000, undefined, t);
      x.check(rv?.by === 'touchstone', `revived by the touch stone (${rv?.by}, hp ${rv?.hp}/${rv?.hpmax})`);
      await sleep(3000);
      let st = await x.state('Master');
      x.check(st?.bodies === 1 && st.body && !st.body.ghost, 'alive, one body');
      // Dead again: the stone is spent for her (one use per player per stone).
      await sleep(22_000);
      const d2 = await ghostDeath(x, s, 'Master');
      x.check(d2.g && !d2.g.rez?.some((o: any) => o.k === 'touchstone') && (d2.g.spent ?? 0) + (d2.g.charging ?? 0) >= 1, `second ghost: stone not offered (rez ${JSON.stringify(d2.g?.rez)}, spent ${d2.g?.spent}, charging ${d2.g?.charging})`);
      const again = await s.waitMod('revived', 15_000, undefined, d2.t);
      x.check(!again, 'no second revival from the same stone');
      const r = await s.send({ kind: 'revive', source: 'touchstone', timeoutS: 10 }, 15_000).catch((e) => String(e));
      x.check(/no touch stone you can use/.test(String(r)), `revive at the spent stone: ${String(r).slice(0, 120)}`);
      await x.endSession();
      const lives = x.app.lives.take('c1');
      x.check(lives.revived_by === 'touchstone' && lives.revivals === 1 && lives.deaths === 2, `analytics: ${JSON.stringify(lives)}`);
      // A new body (Play again) remembers the stone too.
      const s2 = await x.summon({ dst: { death_mode: 'ghost' } });
      await sleep(4000);
      const d3 = await ghostDeath(x, s2, 'Master');
      x.check(d3.g && !d3.g.rez?.some((o: any) => o.k === 'touchstone') && (d3.g.spent ?? 0) >= 1, `new body: still spent (spent ${d3.g?.spent}, rez ${JSON.stringify(d3.g?.rez)})`);
      await x.endSession();
      x.app.lives.take('c1');
      x.c.con('Master', 'SW.rezScan(true)');
      x.c.con('Master', 'SW.cleanup()');
    },
  },
  {
    id: 'ghost-effigy', title: 'ghost mode: she links herself (linkEffigy, ownerless attune) to a Meat Effigy someone else placed; it brings her back there',
    async run(x) {
      await x.host('Master');
      const s = await x.summon({ dst: { death_mode: 'ghost' } });
      x.c.con('Master', 'SW.rezScan(false)');
      // An effigy she did not build (nobody is linked to it).
      const placed = await x.c.ask('Master', 'near', 'SW.near("resurrectionstatue", 5, true)');
      x.check(placed?.ok, `an unlinked Meat Effigy 5 away (${JSON.stringify(placed)})`);
      await waitUntil(() => [...s.rt.link.state.ents.values()].some((e: any) => e.prefab === 'resurrectionstatue'), 8000);
      const hp0 = s.self?.hp;
      const lk = await s.adapter.executeAction('linkEffigy', {}, { signal: new AbortController().signal }).catch((e: unknown) => String(e));
      x.check(/attune done/.test(String(lk)), `linkEffigy: ${String(lk).slice(0, 100)}`);
      await sleep(1500);
      const gi0 = await x.c.ask('Master', 'ghostinfo', 'SW.ghostinfo()');
      x.check(gi0?.effigies === 1, `one effigy holds her (${gi0?.effigies}; hp ${hp0} -> ${gi0?.hp})`);
      x.check(s.self?.effigy === true, `perception says she is linked (${s.self?.effigy})`);
      const { t, g } = await ghostDeath(x, s, 'Master');
      x.check(g?.rez?.some((o: any) => o.k === 'effigy'), `ghost event knows the effigy (${JSON.stringify(g?.rez)})`);
      const rv = await s.waitMod('revived', 60_000, undefined, t);
      x.check(rv?.by === 'effigy', `revived by the effigy (${rv?.by}, hp ${rv?.hp}/${rv?.hpmax})`);
      await sleep(4000);
      const gi = await x.c.ask('Master', 'ghostinfo', 'SW.ghostinfo()');
      x.check(gi?.ok && !gi.ghost && gi.effigies === 0, `alive, the effigy is used up (ghost ${gi?.ghost}, effigies ${gi?.effigies})`);
      const turn = await s.waitBrain('onAttacked', 5000, (c) => c.evt?.survivalKind === 'revived', t);
      x.check(/your Meat Effigy brought you back/.test(turn?.prompt ?? ''), 'revival turn names the effigy');
      await x.endSession();
      const lives = x.app.lives.take('c1');
      x.check(lives.revived_by === 'effigy', `analytics: ${JSON.stringify(lives)}`);
      x.c.con('Master', 'SW.rezScan(true)');
      x.c.con('Master', 'SW.cleanup()');
    },
  },
  {
    id: 'ghost-amulet', title: 'ghost mode: a Life Giving Amulet on the ground next to her ghost revives her',
    async run(x) {
      await x.host('Master');
      const s = await x.summon({ dst: { death_mode: 'ghost' } });
      x.c.con('Master', 'SW.rezScan(false)');
      await sleep(1000);
      const { t, g } = await ghostDeath(x, s, 'Master');
      x.check(g, 'ghost');
      x.c.con('Master', 'SW.near("amulet", 5)');
      const rv = await s.waitMod('revived', 60_000, undefined, t);
      x.check(rv?.by === 'amulet', `revived by the amulet (${rv?.by})`);
      await x.endSession();
      const lives = x.app.lives.take('c1');
      x.check(lives.revived_by === 'amulet', `analytics: ${JSON.stringify(lives)}`);
      x.c.con('Master', 'SW.rezScan(true)');
      x.c.con('Master', 'SW.cleanup()');
    },
  },
  {
    id: 'ghost-host-ghost', title: 'ghost mode: she is a ghost and the host dies too; the brain hears both are ghosts; both come back',
    async run(x) {
      await x.host('Master', true);
      const s = await x.summon({ dst: { death_mode: 'ghost' } });
      x.c.con('Master', 'SW.rezScan(false)');
      await sleep(1500);
      const { t, g } = await ghostDeath(x, s, 'Master');
      x.check(g, 'she is a ghost');
      await sleep(3000);
      x.c.con('Master', `local p=SW.find("${HOST}"); p.components.health:SetInvincible(false); p.components.health:Kill()`);
      const lg = await s.waitMod('leaderghost', 20_000, (e) => e.ghost === true, t);
      x.check(lg, 'leaderghost (host died)');
      const turn = await s.waitBrain('onAttacked', 5000, (c) => c.evt?.survivalKind === 'hostghost', t);
      x.check(/you are both ghosts now/.test(turn?.prompt ?? ''), `both-ghosts turn: ${turn?.prompt?.slice(0, 160)}`);
      await sleep(4000);
      const st = await x.state('Master');
      x.check(st?.body?.ghost && st.players.find((p: any) => p.userid === HOST)?.ghost, 'both ghosts in the world');
      x.c.con('Master', `SW.reviveHost("${HOST}")`);
      const back = await s.waitMod('leaderghost', 20_000, (e) => e.ghost === false, t);
      x.check(back, 'host alive again');
      await sleep(3000);
      const h = await x.c.ask('Master', 'heart', `SW.heart("${HOST}")`);
      const rv = await s.waitMod('revived', 20_000, undefined, t);
      x.check(h?.ok && rv?.by === 'heart', `she is back too (${rv?.by})`);
      x.c.con('Master', `local p=SW.find("${HOST}"); if p then p.components.health:SetInvincible(true) end`);
      await x.endSession();
      x.app.lives.take('c1');
      x.c.con('Master', 'SW.rezScan(true)');
    },
  },
  {
    id: 'ghost-caves', title: 'ghost mode: the host takes the stairs while she is a ghost; she follows as a ghost and is revived in the caves',
    async run(x) {
      await x.host('Master');
      const s = await x.summon({ dst: { death_mode: 'ghost' } });
      x.c.con('Master', 'SW.rezScan(false)');
      await sleep(1500);
      const { t, g } = await ghostDeath(x, s, 'Master');
      x.check(g, 'ghost');
      await sleep(3000);
      x.c.con('Master', `SW.toPortal("${HOST}","${CAVES_ID}")`);
      await sleep(5000);
      const t2 = Date.now();
      x.c.con('Master', `SW.migrate("${HOST}","${CAVES_ID}")`);
      const gone = await s.waitMod('despawned', 10_000, (e) => !!e.migrate, t2);
      x.check(gone?.migrate?.ghost === true, `the ghost leaves with the host (migrate.ghost ${gone?.migrate?.ghost})`);
      await sleep(4000);
      x.c.con('Caves', `SW.arrive("${HOST}","Steve","1")`);
      const sp = await s.waitMod('spawned', 20_000, undefined, t2);
      x.check(sp, `a body beside the host in the caves (spawned ghost ${sp?.ghost})`);
      await sleep(4000);
      x.c.con('Caves', 'SW.rezScan(false)');
      const c = await x.state('Caves');
      const m = await x.state('Master');
      x.check(c?.bodies === 1 && c.body?.ghost === true && m?.bodies === 0, `still a ghost in the caves (caves ${c?.bodies}, ghost ${c?.body?.ghost}; surface ${m?.bodies})`);
      const moved = await s.waitBrain('onAttacked', 5000, (b) => b.evt?.survivalKind === 'moved', t2);
      x.check(/You are still a ghost/.test(moved?.prompt ?? ''), `moved turn: ${moved?.prompt?.slice(0, 200)}`);
      x.check(s.rt.lives.deaths === 1 && s.brain.filter((b) => b.kind === 'onDeath' && b.at >= t).length === 1, 'no second death, one death turn');
      const h = await x.c.ask('Caves', 'heart', `SW.heart("${HOST}")`);
      const rv = await s.waitMod('revived', 20_000, undefined, t2);
      x.check(h?.ok && rv?.by === 'heart', `revived in the caves (${rv?.by})`);
      await x.endSession();
      const lives = x.app.lives.take('c1');
      x.check(lives.migrations === 1 && lives.revivals === 1, `analytics: ${JSON.stringify(lives)}`);
      // Back to the surface for the next scenarios.
      x.c.con('Caves', `SW.removePlayer("${HOST}")`);
      await sleep(2000);
      x.c.con('Master', 'SW.rezScan(true)');
    },
  },
  {
    id: 'ghost-dying-follow', title: 'ghost mode: the host takes the stairs during her death animation; she follows once she is a ghost',
    async run(x) {
      await x.host('Master');
      const s = await x.summon({ dst: { death_mode: 'ghost' } });
      x.c.con('Master', 'SW.rezScan(false)');
      await sleep(1500);
      x.c.con('Master', `SW.toPortal("${HOST}","${CAVES_ID}")`);
      await sleep(5000);
      const t = Date.now();
      // Same tick: she dies (health 0, the death animation runs) and the host leaves.
      x.c.con('Master', `${body('b.components.health:Kill()')}; SW.migrate("${HOST}","${CAVES_ID}")`);
      const g = await s.waitMod('ghost', 20_000, undefined, t);
      x.check(g, 'she becomes a ghost on the shard the host left');
      const gone = await s.waitMod('despawned', 10_000, (e) => !!e.migrate, t);
      x.check(gone?.migrate?.ghost === true, `then the ghost leaves after the host (migrate.ghost ${gone?.migrate?.ghost})`);
      await sleep(4000);
      x.c.con('Caves', `SW.arrive("${HOST}","Steve","1")`);
      const sp = await s.waitMod('spawned', 20_000, undefined, t);
      x.check(sp?.ghost === true, `a ghost beside the host in the caves (spawned ghost ${sp?.ghost})`);
      await sleep(3000);
      const c = await x.state('Caves');
      const m = await x.state('Master');
      x.check(c?.bodies === 1 && c.body?.ghost === true && m?.bodies === 0, `still a ghost in the caves (caves ${c?.bodies}, ghost ${c?.body?.ghost}; surface ${m?.bodies})`);
      x.check(s.rt.link.body.ghost === true && s.rt.lives.deaths === 1, `the runtime agrees (ghost ${s.rt.link.body.ghost}, deaths ${s.rt.lives.deaths})`);
      await x.endSession();
      // Back to the surface for the next scenarios.
      x.c.con('Caves', `SW.removePlayer("${HOST}")`);
      await sleep(2000);
      x.c.con('Master', 'SW.rezScan(true)');
    },
  },
  {
    id: 'ghost-save-reload', title: 'ghost mode: c_save + c_reset while she is a ghost; Play again gives one living body',
    async run(x) {
      await x.host('Master');
      const s = await x.summon({ dst: { death_mode: 'ghost' } });
      x.c.con('Master', 'SW.rezScan(false)');
      await sleep(1500);
      const { g } = await ghostDeath(x, s, 'Master');
      x.check(g, 'ghost');
      await sleep(2000);
      x.c.con('Master', 'c_save()');
      await sleep(5000);
      x.c.con('Master', 'c_reset()');
      const end = await s.waitEnded(45_000);
      x.notes.push(`session after reload: ${end ? end.error : 'still live'}`);
      await waitUntil(() => x.app.heartbeat()?.players !== undefined && x.c.alive.Master, 60_000);
      await sleep(20_000);
      x.session = null;
      const st = await x.state('Master');
      x.check(st && st.bodies === 0, `no leftover body or ghost after the reload (${st?.bodies})`);
      await x.host('Master');
      await x.summon({ dst: { death_mode: 'ghost' } });
      await sleep(2000);
      const st2 = await x.state('Master');
      x.check(st2?.bodies === 1 && st2.body && !st2.body.ghost, `Play again: one living body (${st2?.bodies}, ghost ${st2?.body?.ghost})`);
      await x.endSession();
      x.app.lives.take('c1');
    },
  },
];

void main();
