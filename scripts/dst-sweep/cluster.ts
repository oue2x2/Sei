// DST sweep: the headless two-shard cluster (forest Master + Caves).
//
// Layout (everything under one work root, nothing in ~/.klei):
//   <root>/DoNotStarveTogether/SeiSweep/{cluster.ini, Master/, Caves/}
//   <root>/seed/{Master,Caves}/save    pristine world, restored before every run
//   <out>/{master,caves}.log           server stdout per run
// Both shards run inside ONE `systemd-run --user --scope -p MemoryMax=...`
// (bash starts both and waits), with stdin on a FIFO per shard opened
// read-write so it never hits EOF. The driver writes console Lua into the
// FIFOs and tails the logs for `[sw-<tag>] {json}` lines and Lua errors.
// The mod under test and the probe mod are symlinked into the server's mods/
// as sei-sweep and sei-sweep-probe (never touching mods/sei).
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  appendFileSync, closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readlinkSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync, constants,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The dedicated server install (SteamCMD app 343050). */
export const DST_HOME = process.env.DST_SERVER_DIR ?? path.join(os.homedir(), 'dst-server');
export const CLUSTER = 'SeiSweep';
export const CAVES_ID = '1337137798';
export const MOD_NAME = 'sei-sweep';
export const PROBE_NAME = 'sei-sweep-probe';

export type Shard = 'Master' | 'Caves';

export interface LuaError { shard: Shard; at: number; scenario: string; line: string }

export interface ClusterOpts {
  root: string;
  out: string;
  repo: string;
  memoryMax?: string;
  log?: (m: string) => void;
  /**
   * Workshop mod ids to download (the server's ServerModSetup, at boot)
   * and enable as workshop-<id>.
   */
  workshop?: string[];
  /** Override [GAMEPLAY] pvp. */
  pvp?: boolean;
  /** Helper mod dir to load (default: <repo>/native/dst-mod/sei). */
  modDir?: string;
}

function writeIfChanged(p: string, text: string) {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, text);
}

function link(name: string, target: string) {
  const p = path.join(DST_HOME, 'mods', name);
  try {
    if (lstatSync(p).isSymbolicLink() && readlinkSync(p) === target) return;
    unlinkSync(p);
  } catch { /* absent */ }
  symlinkSync(target, p);
}

/** Write the cluster config, link the mods, seed or restore the world. */
export function prepareCluster(o: ClusterOpts, seedFrom: string | null): 'restored' | 'seeded' | 'fresh' {
  const c = path.join(o.root, 'DoNotStarveTogether', CLUSTER);
  writeIfChanged(path.join(c, 'cluster.ini'), `[GAMEPLAY]
game_mode = survival
max_players = 6
pvp = ${o.pvp ? 'true' : 'false'}
pause_when_empty = false

[NETWORK]
cluster_name = ${CLUSTER}
cluster_description = Sei headless sweep
cluster_intention = cooperative
offline_cluster = true
lan_only_cluster = true
cluster_password = seisweep

[MISC]
console_enabled = true

[SHARD]
shard_enabled = true
bind_ip = 127.0.0.1
master_ip = 127.0.0.1
master_port = 10931
cluster_key = seisweepkey
`);
  writeIfChanged(path.join(c, 'Master', 'server.ini'), `[NETWORK]
server_port = 11014

[SHARD]
is_master = true

[STEAM]
master_server_port = 27061
authentication_port = 8811

[ACCOUNT]
encode_user_path = true
`);
  writeIfChanged(path.join(c, 'Caves', 'server.ini'), `[NETWORK]
server_port = 11015

[SHARD]
is_master = false
name = Caves
id = ${CAVES_ID}

[STEAM]
master_server_port = 27062
authentication_port = 8812

[ACCOUNT]
encode_user_path = true
`);
  writeIfChanged(path.join(c, 'Caves', 'worldgenoverride.lua'), `return {
\toverride_enabled = true,
\tworldgen_preset = "DST_CAVE",
\tsettings_preset = "DST_CAVE",
\toverrides = {},
}
`);
  const mods = [MOD_NAME, PROBE_NAME, ...(o.workshop ?? []).map((id) => `workshop-${id}`)];
  if (o.workshop?.length) {
    const setup = path.join(DST_HOME, 'mods', 'dedicated_server_mods_setup.lua');
    const have = existsSync(setup) ? readFileSync(setup, 'utf8') : '';
    const add = o.workshop.filter((id) => !have.includes(`ServerModSetup("${id}")`)).map((id) => `ServerModSetup("${id}")\n`).join('');
    if (add) appendFileSync(setup, add);
  }
  const overrides = `return {\n${mods.map((m) => `  ["${m}"] = { enabled = true, configuration_options = { announce = true } },`).join('\n')}\n}\n`;
  writeIfChanged(path.join(c, 'Master', 'modoverrides.lua'), overrides);
  writeIfChanged(path.join(c, 'Caves', 'modoverrides.lua'), overrides);
  link(MOD_NAME, o.modDir ?? path.join(o.repo, 'native', 'dst-mod', 'sei'));
  link(PROBE_NAME, path.join(o.repo, 'scripts', 'dst-sweep', 'probe-mod'));

  // World: restore the pristine seed when we have one, else copy from a
  // generated cluster, else let the servers generate (slow, minutes).
  const seed = path.join(o.root, 'seed');
  if (existsSync(path.join(seed, 'Master', 'save'))) {
    for (const s of ['Master', 'Caves']) {
      rmSync(path.join(c, s, 'save'), { recursive: true, force: true });
      rmSync(path.join(c, s, 'backup'), { recursive: true, force: true });
      cpSync(path.join(seed, s, 'save'), path.join(c, s, 'save'), { recursive: true });
    }
    return 'restored';
  }
  if (seedFrom && existsSync(path.join(seedFrom, 'Master', 'save'))) {
    for (const s of ['Master', 'Caves']) {
      cpSync(path.join(seedFrom, s, 'save'), path.join(seed, s, 'save'), { recursive: true });
      rmSync(path.join(c, s, 'save'), { recursive: true, force: true });
      cpSync(path.join(seed, s, 'save'), path.join(c, s, 'save'), { recursive: true });
    }
    return 'seeded';
  }
  return 'fresh';
}

/** After a fresh generation: keep the world as the seed for later runs. */
export function snapshotSeed(o: ClusterOpts) {
  const c = path.join(o.root, 'DoNotStarveTogether', CLUSTER);
  const seed = path.join(o.root, 'seed');
  if (existsSync(path.join(seed, 'Master', 'save'))) return;
  for (const s of ['Master', 'Caves']) cpSync(path.join(c, s, 'save'), path.join(seed, s, 'save'), { recursive: true });
}

const ERROR_RE = /LUA ERROR|SCRIPT ERROR|stack traceback|attempt to (index|call|compare|perform|concatenate)|\[sei\][^\n]*(failed|error|Error)/;

export class Cluster {
  children: Partial<Record<Shard, ChildProcess>> = {};
  alive: Record<Shard, boolean> = { Master: false, Caves: false };
  get exited() { return !this.alive.Master && !this.alive.Caves; }
  unit = `dst-sweep-${process.pid}-${Date.now() % 100000}`;
  fds: Record<Shard, number> = { Master: -1, Caves: -1 };
  offs: Record<Shard, number> = { Master: 0, Caves: 0 };
  bufs: Record<Shard, string> = { Master: '', Caves: '' };
  listeners = new Set<{ shard: Shard | null; tag: string; fn: (o: any, shard: Shard) => void }>();
  lineListeners = new Set<(line: string, shard: Shard) => void>();
  errors: LuaError[] = [];
  scenario = 'boot';
  timer: NodeJS.Timeout | null = null;

  constructor(readonly o: ClusterOpts) {}

  logPath(s: Shard) { return path.join(this.o.out, `${s.toLowerCase()}.log`); }
  fifo(s: Shard) { return path.join(this.o.out, `${s.toLowerCase()}.fifo`); }

  /** `starts`: a restart keeps appending to the same logs. */
  starts = 0;

  async start(): Promise<void> {
    const log = this.o.log ?? (() => {});
    mkdirSync(this.o.out, { recursive: true });
    this.starts += 1;
    for (const s of ['Master', 'Caves'] as Shard[]) {
      try { unlinkSync(this.fifo(s)); } catch { /* none */ }
      spawnSync('mkfifo', [this.fifo(s)]);
      if (this.starts === 1) {
        writeFileSync(this.logPath(s), '');
        this.offs[s] = 0;
      } else {
        appendFileSync(this.logPath(s), `\n==== sweep: shard restarted ====\n`);
        this.offs[s] = statSync(this.logPath(s)).size;
      }
      this.bufs[s] = '';
    }
    const bin = path.join(DST_HOME, 'bin64');
    const common = `./dontstarve_dedicated_server_nullrenderer_x64 -console -persistent_storage_root '${this.o.root}' -conf_dir DoNotStarveTogether -cluster ${CLUSTER}`;
    // One scope per shard process, each capped (a shard is ~1-1.5 GB).
    for (const sh of ['Master', 'Caves'] as Shard[]) {
      const script = `cd '${bin}' && exec ${common} -shard ${sh} <> '${this.fifo(sh)}' >> '${this.logPath(sh)}' 2>&1`;
      const child = spawn('systemd-run', ['--user', '--scope', '--quiet', `--unit=${this.unit}-${this.starts}-${sh.toLowerCase()}`, '-p', `MemoryMax=${this.o.memoryMax ?? '3G'}`, '--', 'bash', '-c', script], { stdio: 'ignore' });
      this.children[sh] = child;
      this.alive[sh] = true;
      child.on('exit', (code) => { this.alive[sh] = false; log(`${sh} shard exited (${code})`); });
    }
    // RDWR never blocks on a FIFO, whether or not the server opened it yet.
    for (const s of ['Master', 'Caves'] as Shard[]) this.fds[s] = openSync(this.fifo(s), constants.O_RDWR);
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => this.pump(), 150);
    const t0 = Date.now();
    const ready: Record<Shard, boolean> = { Master: false, Caves: false };
    while (Date.now() - t0 < 600_000) {
      if (!this.alive.Master || !this.alive.Caves) throw new Error('a shard exited during boot');
      for (const s of ['Master', 'Caves'] as Shard[]) {
        if (ready[s]) continue;
        this.con(s, `if SW ~= nil and TheWorld ~= nil then SW.out("ready", {shard=TheShard:GetShardId(), master=TheWorld.ismastershard}) end`);
      }
      const r = await this.waitTag(null, 'ready', 3000);
      if (r) ready[r._shard as Shard] = true;
      if (ready.Master && ready.Caves) {
        log(`cluster ready in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
        return;
      }
    }
    throw new Error('cluster not ready in 600 s');
  }

  private pump() {
    for (const s of ['Master', 'Caves'] as Shard[]) {
      let fd = -1;
      try {
        const size = statSync(this.logPath(s)).size;
        if (size <= this.offs[s]) continue;
        fd = openSync(this.logPath(s), 'r');
        const b = Buffer.alloc(Math.min(size - this.offs[s], 1 << 20));
        const n = readSync(fd, b, 0, b.length, this.offs[s]);
        this.offs[s] += n;
        this.bufs[s] += b.subarray(0, n).toString('utf8');
      } catch { /* log not there yet */ } finally { if (fd >= 0) closeSync(fd); }
      let i;
      while ((i = this.bufs[s].indexOf('\n')) >= 0) {
        const ln = this.bufs[s].slice(0, i);
        this.bufs[s] = this.bufs[s].slice(i + 1);
        this.onLine(ln, s);
      }
    }
  }

  private onLine(ln: string, s: Shard) {
    // "[sei] removal: skipped a handler" is the helper containing someone else's throw (despawn-throws).
    if (ERROR_RE.test(ln) && !/\[sw-|\[sei\] removal: skipped a handler/.test(ln)) this.errors.push({ shard: s, at: Date.now(), scenario: this.scenario, line: ln.slice(0, 400) });
    for (const f of [...this.lineListeners]) { try { f(ln, s); } catch { /* listener */ } }
    const m = /\[sw-([\w-]+)\] (\{.*\}|\[\])\s*$/.exec(ln);
    if (!m) return;
    let obj: any;
    try { obj = JSON.parse(m[2]); } catch { return; }
    for (const l of [...this.listeners]) if (l.tag === m[1] && (l.shard == null || l.shard === s)) { try { l.fn(obj, s); } catch { /* listener */ } }
  }

  /** One line of console Lua on a shard. */
  con(s: Shard, lua: string) {
    if (this.fds[s] < 0) throw new Error('cluster not started');
    writeSync(this.fds[s], lua.replace(/\s*\n\s*/g, ' ') + '\n');
  }

  onTag(shard: Shard | null, tag: string, fn: (o: any, shard: Shard) => void) {
    const l = { shard, tag, fn };
    this.listeners.add(l);
    return () => { this.listeners.delete(l); };
  }

  waitTag(shard: Shard | null, tag: string, ms: number, pred?: (o: any) => boolean): Promise<any | null> {
    return new Promise((resolve) => {
      const off = this.onTag(shard, tag, (o, s) => {
        if (pred && !pred(o)) return;
        off(); clearTimeout(t); resolve({ ...o, _shard: s });
      });
      const t = setTimeout(() => { off(); resolve(null); }, ms);
    });
  }

  /** Run Lua that prints a `[sw-<tag>]` line and wait for it. */
  async ask(s: Shard, tag: string, lua: string, ms = 5000): Promise<any | null> {
    const p = this.waitTag(s, tag, ms);
    this.con(s, lua);
    return p;
  }

  waitLine(re: RegExp, ms: number, shard: Shard | null = null): Promise<string | null> {
    return new Promise((resolve) => {
      const f = (ln: string, s: Shard) => { if ((shard == null || s === shard) && re.test(ln)) { this.lineListeners.delete(f); clearTimeout(t); resolve(ln); } };
      this.lineListeners.add(f);
      const t = setTimeout(() => { this.lineListeners.delete(f); resolve(null); }, ms);
    });
  }

  errorsSince(at: number) { return this.errors.filter((e) => e.at >= at); }

  async stop(save = false): Promise<void> {
    const log = this.o.log ?? (() => {});
    // The server prints "Shutting down" and then often hangs in its exit
    // path; once the line is there (or after 30 s) the process is killed by
    // PID (the scope's main process is the server: bash exec'd it).
    const down: Record<Shard, boolean> = { Master: !this.alive.Master, Caves: !this.alive.Caves };
    const offLine = (ln: string, s: Shard) => { if (/Shutting down\s*$/.test(ln)) down[s] = true; };
    this.lineListeners.add(offLine);
    for (const s of ['Master', 'Caves'] as Shard[]) {
      if (this.alive[s]) { try { this.con(s, `c_shutdown(${save ? 'true' : 'false'})`); } catch { /* gone */ } }
    }
    const t0 = Date.now();
    while (!(down.Master && down.Caves) && !this.exited && Date.now() - t0 < 30_000) await new Promise((r) => setTimeout(r, 250));
    this.lineListeners.delete(offLine);
    await new Promise((r) => setTimeout(r, 1500));
    for (const s of ['Master', 'Caves'] as Shard[]) {
      const pid = this.children[s]?.pid;
      if (this.alive[s] && pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    }
    const t1 = Date.now();
    while (!this.exited && Date.now() - t1 < 10_000) await new Promise((r) => setTimeout(r, 250));
    if (!this.exited) this.killNow();
    if (this.timer) clearInterval(this.timer);
    this.pump();
    for (const s of ['Master', 'Caves'] as Shard[]) {
      if (this.fds[s] >= 0) { try { closeSync(this.fds[s]); } catch { /* closed */ } this.fds[s] = -1; }
      try { unlinkSync(this.fifo(s)); } catch { /* gone */ }
    }
  }

  /** Synchronous last resort (process exit / signals): stop both scopes. */
  killNow() {
    for (const s of ['Master', 'Caves'] as Shard[]) {
      const pid = this.children[s]?.pid;
      if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    }
  }

  /** Stop whatever is left of the cluster and boot it again (same world save). */
  async restart(): Promise<void> {
    await this.stop(false);
    await this.start();
  }

}
