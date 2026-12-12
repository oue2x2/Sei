/**
 * Don't Starve Together adapter: shared contracts (game-adapters M2, 260908).
 *
 * Three parties talk here and this file names every shape that crosses a
 * process boundary main validates:
 *
 *   mod (Lua, native/dst-mod/sei)  --heartbeat-->  main watcher (fixed port)
 *   mod                           <--obs/cmd/event-->  bot runtime (ephemeral port)
 *   bot runtime  --{type:'dst-listen'}-->  main supervisor  -->  watcher.setSummonOffer
 *   main  <--dst:* IPC-->  renderer
 *
 * The wire protocol itself is documented in native/dst-mod/PROTOCOL.md; the
 * zod schemas below are the main-process side of it (heartbeat query, summon
 * offer, the dst-listen port message). The bot side is plain JS and mirrors
 * these shapes in src/bot/adapter/dontstarve/protocol.js.
 */
import { z } from 'zod';

/**
 * Discovery ports (260909): main binds the FIRST FREE one of these and the
 * mod probes all of them until one answers as Sei, so neither side carries a
 * setting. Before this the port was a fixed 27424 with a Settings row and a
 * mod option that had to agree, which is exactly the kind of setup a player
 * cannot be asked to do. Five is enough headroom for a stray program on the
 * default; the mod's probe cost is five refused connections every 2 s while
 * Sei is not running, and one request once it is.
 */
export const DST_DISCOVERY_PORTS: readonly number[] = [27424, 27425, 27426, 27427, 27428];
/** The first candidate (kept for copy and older callers). */
export const DST_DEFAULT_PORT = DST_DISCOVERY_PORTS[0];
/** The /hello response names the app so the mod never adopts a stranger on the port. */
export const DST_HELLO_APP = 'sei';
/** Heartbeat cadence the mod uses (seconds); the watcher's stale window is 3x. */
export const DST_HEARTBEAT_S = 2;
export const DST_HEARTBEAT_STALE_MS = 6_000;
/** Steam app id of Don't Starve Together. */
export const DST_STEAM_APP_ID = 322330;

/* ── Heartbeat (mod → main watcher, GET /hello?q=<json>) ────────────────── */

export const DstHeartbeatPlayerSchema = z.object({
  userid: z.string().max(64).default(''),
  name: z.string().max(64).default(''),
  prefab: z.string().max(32).optional(),
});

export const DstHeartbeatSchema = z.object({
  /** TheNet:GetSessionIdentifier(); the world fingerprint. */
  session: z.string().max(64).default(''),
  /** World name (cluster name). */
  world: z.string().max(80).default(''),
  day: z.number().int().nonnegative().default(1),
  season: z.string().max(16).default(''),
  phase: z.string().max(16).default(''),
  players: z.array(DstHeartbeatPlayerSchema).max(64).default([]),
  ismastersim: z.boolean().default(true),
  caves: z.boolean().default(false),
  /**
   * A world with caves runs TWO server shards (forest + caves) and the helper
   * heartbeats from both, each listing only the players on ITS shard (261104).
   * `shard` is TheShard:GetShardId() and `mastershard` is
   * TheWorld.ismastershard (helper 0.3.1+). Older helpers send neither, and
   * the watcher falls back to `caves` (the cave shard is never the master).
   */
  shard: z.string().max(32).optional(),
  mastershard: z.boolean().optional(),
  /** Mod version string (modinfo.lua). */
  mod: z.string().max(32).optional(),
  /** Game build, when the mod can read it. */
  build: z.string().max(32).optional(),
  /** GUID of the live companion body, when one is spawned. */
  bot: z.number().optional(),
});
export type DstHeartbeat = z.infer<typeof DstHeartbeatSchema>;

/* ── Summon offer (main watcher → mod, the /hello response) ─────────────── */

/** 261212: at most this many item records ride a shard move (inventory + equipment). */
export const DST_CARRY_MAX_ITEMS = 64;

/**
 * What the watcher hands the mod once the bot runtime is listening: where to
 * POST observations, the per-summon token, and who to spawn next to.
 */
export const DstSummonOfferSchema = z.object({
  token: z.string().min(8).max(128),
  botPort: z.number().int().min(1).max(65535),
  /** The companion's display name (inst.name). */
  name: z.string().min(1).max(32),
  /** Survivor prefab id (validated against the roster by the module). */
  prefab: z.string().min(1).max(32),
  /**
   * Spawn next to this player (userid); '' = the first player found. The
   * watcher hands the offer only to the shard that lists this player (else
   * the master shard), never to a cave shard the player is not on.
   */
  nearUserid: z.string().max(64).default(''),
  /** Announce say() lines into the chat log as well as the speech bubble. */
  announce: z.boolean().default(true),
  /**
   * 261212: hand the offer ONLY to the shard that lists `nearUserid`, never
   * to the master as a fallback. A body following its host between shards
   * (or respawning while the host is mid-migration) waits for the host to
   * arrive instead of standing alone where the host just left.
   */
  strict: z.boolean().optional(),
  /**
   * 261212: this Sei follows the host between shards, so the helper (0.3.4+)
   * may despawn the body with its inventory packed when the host it follows
   * takes stairs or a sinkhole (`despawned` with `migrate` + `carry`). An
   * older Sei leaves it out and the body stays where it is, as before.
   */
  shardFollow: z.boolean().optional(),
  /**
   * 261212 review: a follow is never handed back to the shard the host just
   * left (that shard can still list the host while they fade out at the
   * stairs). Main only, stripped from the wire like `strict`; honoured until
   * `avoidUntil` (epoch ms).
   */
  avoidShard: z.string().max(64).optional(),
  avoidUntil: z.number().optional(),
  /**
   * 261212: what the body carried when it left the other shard (helper
   * 0.3.4+), restored into the new body. The mod's own save records,
   * opaque to Sei.
   */
  carry: z.array(z.unknown()).max(DST_CARRY_MAX_ITEMS).optional(),
  /**
   * 261212 ghost mode (helper 0.3.5+): the body that left the other shard
   * was a ghost, so the new one arrives as a ghost (no revival by stairs).
   */
  ghost: z.boolean().optional(),
  /** Epoch ms after which the offer is stale and must not be delivered. */
  expiresAt: z.number().finite(),
});
export type DstSummonOffer = z.infer<typeof DstSummonOfferSchema>;

/** The /hello response body. Idle = `{ok, app}`; `app` is DST_HELLO_APP. */
export interface DstHelloResponse {
  ok: true;
  app: typeof DST_HELLO_APP;
  summon?: Omit<DstSummonOffer, 'expiresAt'>;
}

/* ── dst-listen (bot runtime → supervisor → watcher) ────────────────────── */

export const DstListenMessageSchema = z.object({
  type: z.literal('dst-listen'),
  port: z.number().int().min(1).max(65535),
  token: z.string().min(8).max(128),
  /**
   * 261104: the body died and the runtime wants a fresh one (a new token on
   * the same port). Main answers with a DstRespawnOfferReply; the offer is
   * queued only when a host player is in the world.
   */
  respawn: z.boolean().optional(),
  /** The host to respawn beside (the original summon's player); '' = any. */
  nearUserid: z.string().max(64).optional(),
  /**
   * 261212: the host took stairs or a sinkhole and the body followed: the
   * old body is gone and a new one goes beside the host on the shard they
   * arrive on (a strict offer, answered like a respawn). Not a death.
   */
  migrate: z.boolean().optional(),
  /** 261212: the shard id the host left (the despawned event's migrate.from). */
  fromShard: z.string().max(64).optional(),
  /** 261212: the inventory the old body carried (DstSummonOffer.carry). */
  carry: z.array(z.unknown()).max(DST_CARRY_MAX_ITEMS).optional(),
  /** 261212: the body that moved was a ghost (DstSummonOffer.ghost). */
  ghost: z.boolean().optional(),
});
export type DstListenMessage = z.infer<typeof DstListenMessageSchema>;

/**
 * 261104: main -> bot, the answer to a respawn `dst-listen`. Not ok =
 * `no_world` (no heartbeat) or `no_host` (nobody in the world to stand
 * beside); the runtime then ends the session as DST_BODY_DIED.
 */
export interface DstRespawnOfferReply {
  type: 'dst-respawn-offer';
  ok: boolean;
  reason?: 'no_world' | 'no_host';
  nearUserid?: string;
  nearName?: string;
  /** 261212: the host is between shards; the body waits for them (a longer deadline). */
  waiting?: boolean;
}

/**
 * 261104: bot -> main after every death and respawn, shape only, for
 * bot_session_ended (respawns, deaths, last_death_cause). The cause is a
 * game id (`darkness`, `hunger`, `spider`), never a player's name.
 */
/** MIRROR of REVIVED_BY in src/bot/adapter/dontstarve/runtime.js. */
export const DST_REVIVED_BY = ['heart', 'touchstone', 'effigy', 'amulet', 'watch', 'portal', 'other'] as const;
export const DST_GHOST_MODES = ['respawn', 'ghost', 'ghost_unsupported', 'ghosts_disabled'] as const;

export const DstLivesMessageSchema = z.object({
  type: z.literal('dst-lives'),
  respawns: z.number().int().min(0).max(1000),
  deaths: z.number().int().min(0).max(1000),
  lastDeathCause: z.string().regex(/^[a-z0-9_]{1,32}$/).nullable().optional(),
  /** 261212: times the body followed the host to the other shard. */
  migrations: z.number().int().min(0).max(1000).optional(),
  /** 261212: times the body was put back beside a host it lost (wormhole, boat, walls). */
  catchups: z.number().int().min(0).max(1000).optional(),
  /**
   * 261212: the death mode this session ran: 'respawn', 'ghost',
   * 'ghost_unsupported' (ghost picked, the world runs a helper before 0.3.5)
   * or 'ghosts_disabled' (ghost picked, the world makes no ghosts).
   */
  ghostMode: z.enum(DST_GHOST_MODES).optional(),
  /** 261212 ghost mode: seconds spent as a ghost this session. */
  ghostSeconds: z.number().int().min(0).max(1_000_000).optional(),
  /** 261212 ghost mode: times she was revived this session. */
  revivals: z.number().int().min(0).max(1000).optional(),
  /** 261212 ghost mode: what revived her last. */
  revivedBy: z.enum(DST_REVIVED_BY).optional(),
});
export type DstLivesMessage = z.infer<typeof DstLivesMessageSchema>;

/* ── Join target (main → bot init payload) ──────────────────────────────── */

export interface DstJoinTarget {
  /** The world's session identifier (fingerprint) and label. */
  session: string;
  label: string;
  day: number;
  season: string;
  phase: string;
  caves: boolean;
  /** Player to spawn beside. */
  nearUserid: string;
  nearName: string;
  /**
   * Every character's stored survivor pick (UserConfig.dst_survivor) with its
   * primer paragraph. The supervisor's join context carries no character id,
   * so the bot picks its own row by character.id (adapterConfigFrom) and
   * falls back to the default when the pick was never made.
   */
  survivors: Record<string, { prefab: string; brief: string }>;
  defaultPrefab: string;
  defaultBrief: string;
  announce: boolean;
  /**
   * 261212: UserConfig.dst_death_mode. 'ghost' = she stays a ghost until
   * revived in game (helper 0.3.5+; an older helper keeps 'respawn').
   */
  deathMode?: 'respawn' | 'ghost';
}

/* ── World state (main → renderer, world:state) ─────────────────────────── */

export type DstWorldState =
  | {
      game: 'dontstarve';
      kind: 'open';
      /** Generic consumers read `label`; it is the world name. */
      label: string;
      worldName: string;
      day: number;
      season: string;
      phase: string;
      caves: boolean;
      players: { userid: string; name: string }[];
      lastSeenAt: number;
    }
  | { game: 'dontstarve'; kind: 'closed' }
  | { game: 'dontstarve'; kind: 'not_installed' }
  /** None of DST_DISCOVERY_PORTS could be bound (DST_PORT_IN_USE). */
  | { game: 'dontstarve'; kind: 'unavailable'; reason?: string };

/* ── Dashboard snapshot (bot → main → renderer, gamedash:snapshot) ──────── */

export interface DstDashboardItem {
  prefab: string;
  count: number;
}

export interface DstDashboardSnapshot {
  game: 'dontstarve';
  characterId: string;
  ts: number;
  activity: string;
  actionName: string | null;
  x: number;
  z: number;
  health: number;
  healthMax: number;
  hunger: number;
  hungerMax: number;
  sanity: number;
  sanityMax: number;
  temperature: number;
  held: string | null;
  items: DstDashboardItem[];
  day: number;
  season: string;
  phase: string;
  prefab: string;
}

/* ── Install (main ↔ renderer, dst:* channels) ──────────────────────────── */

export type DstInstallState =
  | { kind: 'not_found'; searched: string[] }
  | {
      kind: 'found';
      installPath: string;
      modsDir: string;
      modInstalled: boolean;
      modVersion: string | null;
      enabled: boolean;
      /** The game process is running right now (260909). */
      gameRunning: boolean;
      /**
       * The game was started BEFORE the helper was copied in or enabled, so
       * it has not loaded it: mods are indexed once at game start
       * (modindex.lua), and a running game will never see the folder that
       * appeared under it. The launch panel turns this into the "quit the
       * game and open it again" step. A live heartbeat clears it.
       */
      needsRestart: boolean;
      /**
       * macOS (260925): a game launch needed to write the helper (a newer
       * version, or modsettings.lua after a game update) and macOS refused.
       * A launch never shows a dialog, so the helper step asks for the click
       * instead. Absent = nothing pending.
       */
      grantNeeded?: boolean;
    }
  /**
   * `step`: 'replacing' | 'copying' | 'enabling', plus on macOS (260925)
   * 'asking' (the Open panel is up, waiting for the player) and 'finder'
   * (Finder is copying the helper in, maybe behind its Automation prompt).
   */
  | { kind: 'installing'; step: string }
  | {
      kind: 'error';
      error: 'GAME_INSTALL_FAILED';
      message: string;
      /**
       * macOS refused the write (260909): the game's mods folder lives INSIDE
       * dontstarve_steam.app, and since macOS 13 changing another app's
       * bundle is gated (EPERM from every process without a grant). Since
       * 260925 a clicked install first tries the Open panel grant and the
       * Finder copy (install.ts installMod); this is what is left when both
       * failed. The step shows one line and "Try again".
       */
      permission?: boolean;
    };

export interface DstSurvivorPick {
  prefab: string;
  /** 'auto' = the character chose (LLM); 'user' = overridden in the panel. */
  source: 'auto' | 'user';
  reason: string;
}

export const DstSurvivorSetSchema = z.object({
  characterId: z.string().min(1),
  /** null = forget the override and let the character pick again. */
  prefab: z.string().min(1).max(32).nullable(),
});

export const DstChannel = {
  /** Invoke: () → DstInstallState (no writes). */
  installState: 'dst:install-state',
  /**
   * Invoke: () → DstInstallState after copying the mod + enabling it. A
   * user click by contract: on macOS it may show the Open panel and fall
   * back to a Finder copy when the game bundle refuses the write (260925).
   */
  install: 'dst:install',
  /** Invoke: () → void; opens steam://rungameid/322330. */
  launch: 'dst:launch',
  /** Invoke: (characterId) → DstSurvivorPick (derives + persists on first use). */
  survivorGet: 'dst:survivor-get',
  /** Invoke: ({characterId, prefab|null}) → DstSurvivorPick. */
  survivorSet: 'dst:survivor-set',
  /** Push: DstInstallState while an install runs. */
  installProgress: 'dst:install-progress',
  /**
   * Invoke: () → void; macOS only, opens Privacy & Security > App Management.
   * Unused since 260925 (the install asks through the Open panel instead).
   */
  openAppManagement: 'dst:open-app-management',
} as const;
