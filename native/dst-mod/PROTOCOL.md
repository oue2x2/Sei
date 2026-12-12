# Sei <-> Don't Starve Together helper: wire protocol

Version 1 (game-adapters M2, 260908). Mirrored in `src/shared/dstIpc.ts`
(main-process zod schemas) and `src/bot/adapter/dontstarve/protocol.js`
(bot-side shapes). `scripts/fake-dst-mod.mjs` is a Node client that speaks
all of it.

## Why it looks like this

The mod runs inside the player's game. Since Klei's 2025 sandbox change the
only way out of the Lua VM is `TheSim:QueryServer(url, cb, method, body)` to
`localhost` / `127.0.0.1`: no sockets, no headers, no content type, and
bodies should stay under ~20 KB (the engine allocates generously per
request). So every channel is the mod making an outbound HTTP request, and
the two Sei processes are HTTP servers:

- **main** keeps a long-lived listener on the first FREE port of the
  DISCOVERY list `27424..27428` (`DST_DISCOVERY_PORTS`; 260909, was one
  fixed, user-settable port) and only ever answers `/hello`. The mod probes
  the whole list every beat until one answers with `app: "sei"`, then sticks
  to it; three misses in a row send it back to probing. Nothing is
  configured on either side.
- **the bot runtime** (one per summoned character) listens on an ephemeral
  loopback port with a per-summon token and serves `/obs`, `/cmd`, `/event`,
  `/error`. It learns of the mod through main: the runtime posts
  `{type:'dst-listen', port, token}` up its port, the supervisor hands it to
  the DST game module, and the next heartbeat's response carries the summon.

All bodies are JSON. The token rides the query string (`?t=`) because it is
the only place a QueryServer request can carry one. Requests without a valid
token get `401` and never reach a handler.

## 1. Discovery (mod -> main)

`GET http://127.0.0.1:<port>/hello?q=<urlencoded json>` every 2 s from
every server simulation: the host's own game process, or, when caves are
enabled, BOTH shard servers (forest master and caves; `TheWorld.ismastersim`
is true on each). Each shard lists only the players on it. `q`:

```json
{
  "session": "<TheNet:GetSessionIdentifier()>",
  "world": "<server name>",
  "day": 3, "season": "autumn", "phase": "day",
  "players": [{ "userid": "KU_xxx", "name": "Steve", "prefab": "wilson" }],
  "ismastersim": true, "caves": false,
  "shard": "1", "mastershard": true,
  "mod": "0.1.0", "build": "<APP_VERSION>",
  "bot": 12345
}
```

`bot` is the GUID of the live companion body when one exists. `shard`
(`TheShard:GetShardId()`) and `mastershard` (`TheWorld.ismastershard`) are
0.3.1+; older helpers send neither and main tells the shards apart by
`caves`. A heartbeat from any shard inside 6 s = the world is `open`
(`WorldState.dontstarve`); nothing for longer = `closed`. Main keeps one
heartbeat per shard and merges them (players from all, world facts from the
shard the first player is on).

Response, idle: `{"ok": true, "app": "sei"}`. The `app` field is what lets
the mod tell Sei from a stranger listening on one of the discovery ports; a
response without it is treated as a miss.

Response carrying a summon (delivered to exactly one heartbeat, then
dropped). It goes only to the shard that lists `nearUserid`; with no player
named, to the first shard with anyone on it; otherwise to the master shard.
It never goes to a cave shard the player is not on (261104: a body spawned
there stood alone in the dark and Charlie killed it 10-20 s later). A 0.3.1+
helper on a secondary shard also refuses such an offer itself with
`spawnfailed`, for a player migrating at that moment:

```json
{ "ok": true, "app": "sei", "summon": {
  "token": "<per-summon token>", "botPort": 51234,
  "name": "Sui", "prefab": "wigfrid", "nearUserid": "KU_xxx", "announce": true } }
```

The mod then configures its link (`sei/net.lua`) with `botPort` + `token`,
spawns `prefab` beside `nearUserid` (or the first player), and starts the
three channels below. A second summon while a body is live re-summons.

Fields added for the follow across shards (helper 0.3.4+, 261212; an older
helper ignores them):

- `shardFollow: true`: the body follows its host to the other shard (see
  section 6). The app sets it on every summon.
- `carry: [...]` (at most 64 records): what the body carried on the shard it
  left, restored into the new body. Record shapes: `{v: {h, u, s, p, k, f}}`
  health, hunger and sanity as fractions, `p: true` when the body was
  paused, `k` the stash key and `f` the shard id it was stashed on (below);
  `{e: <equipslot>, r: <save record>}` an equipped item; `{i: <slot>, r:
  <save record>}` an inventory slot; `{r}` the item in hand. `r` is the
  item's own `GetSaveRecord()` (a backpack's record holds its contents),
  with inf/nan numbers replaced by 0 so the JSON stays valid.

Ghost mode (helper 0.3.6+, 261212): `ghost: true` on a follow offer means
the body that left the other shard was a ghost, so the new one is made a
ghost on arrival (the path the game takes for a player loaded as a ghost);
taking the stairs never revives her.

A follow or respawn offer for a host who is on no shard's list (between
shards) waits for them: main holds it until a heartbeat lists them, and it
goes only to that shard (`strict`, main side only, never sent to the mod).
A follow offer also never goes to the shard the host just left (`avoidShard`
from the runtime's `fromShard`, for 20 s, main side only): during the
game's 13-frame migration fade that shard still lists the host. The helper
itself leaves players mid-fade (`_despawning`) out of the heartbeat and out
of its own player lookup.

## 2. Observations (mod -> bot), `POST /obs?t=`

3 Hz, delta-compressed, cut at 8 KB. Entity positions are RELATIVE to the
body (`x`, `z` = dx, dz, one decimal); the bot stores them absolute.

```json
{
  "seq": 41, "full": false,
  "self": {
    "x": 12.3, "z": -40.1,
    "hp": 120, "hpmax": 150, "hunger": 80, "hungermax": 150, "sanity": 150, "sanitymax": 200,
    "temp": 21.5, "moist": 0, "freezing": false, "overheating": false,
    "inlight": true, "busy": false, "dead": false,
    "target": null, "follow": 100123, "cmd": "<current command id or null>",
    "inv": [{ "g": 3001, "p": "axe", "q": 1, "f": ["equip", "tool"], "s": 0.9 }],
    "equip": { "hands": { "g": 3001, "p": "axe", "q": 1, "f": ["equip", "tool"] } }
  },
  "ents": [{ "g": 100456, "p": "evergreen", "x": 4.2, "z": -1.1, "f": ["chop"], "n": null, "q": null, "h": null }],
  "gone": [100999],
  "world": { "day": 3, "phase": "day", "season": "autumn", "seasondays": 18, "raining": false, "snowing": false, "temp": 20, "dayprogress": 0.4, "caves": false },
  "truncated": false
}
```

- Helper 0.3.5 adds to `self`: `pack` (the worn backpack's items, same
  shape as `inv`; absent without a backpack) and `free` (empty slots left,
  bag and backpack together; 0 = full). An item carries `n`, the game's
  display name, when it reads unlike the prefab id (`"Telltale Heart"` for
  `reviver`). An entity carries `c` (how many ingredients an idle crock pot
  holds) or `pr` (what a finished pot, drying rack or bee box gives); the
  flags gain `cooking`, and `harvest` now also marks a done drying rack and
  a bee box with honey.
- `full: true` replaces the whole entity set. The mod sends a full frame
  first, every 12th tick, and whenever the bot answers `{"full": true}`
  (it does so until it has seen one).
- A delta lists only entities that appeared, moved more than 0.75, or
  changed flags; `gone` lists guids that left the 24 m radius.
- Entity flags (from tags, `sei/perception.lua` TAG_FLAGS): `chop`, `mine`,
  `dig`, `hammer`, `pick`, `harvest`, `stewer`, `cooker`, `cookable`,
  `edible`, `eat` (this survivor can eat it), `equip`, `container`, `chest`,
  `prototyper`, `fire`, `burning`, `hostile`, `monster`, `combat`, `player`,
  `companion`, `sleep`, `fuel`, `structure`, `heavy`, `wall`, `spider`,
  `pickup`. `n` = player name, `q` = stack size, `h` = health fraction
  (combat entities and players).
- Inventory item flags: `equip`, `eat`, `fuel`, `tool`, `weapon`, `armor`;
  `s` = freshness fraction when perishable.
- Mod 0.3.0 adds, per entity: `t` = guid of what a non-player creature is
  fighting; and for players other than the companion `a` (the action they
  are doing, lowercased action id such as `chop`, or a stategraph state),
  `at` (that action's target prefab), `hold` (hands item prefab), `hu` and
  `sa` (hunger and sanity fractions). A delta re-sends the whole entity, so
  an absent field means cleared. `world.seasondays` = days left in the
  season.

Response: `{"full": <bool>}`.

## 3. Commands (bot -> mod), `GET /cmd?since=<seq>&t=`

Bounded long-poll with ONE request in flight: the runtime answers at once
when commands are queued, else holds the response up to `cmd_hold_ms`
(default 400 ms, `CMD_HOLD_MS`) and answers `{"cmds": []}`. `since` is the
highest `seq` the mod has processed; everything up to it is acknowledged
and never re-sent. A transport failure backs the mod's poll off to 1 s.

Response: `{"cmds": [{ "seq": 7, "id": "<uuid>", "kind": "...", ... }]}`.

Command kinds (`sei/commands.lua` dispatch):

| kind | fields | slot | result text (examples) |
|---|---|---|---|
| `say` | `text`, `announce?` | immediate | `said` |
| `stop` | `unfollow?` | immediate | `stopped` |
| `pause` | `paused` | immediate | `paused` / `resumed` |
| `fight` | `enabled` | immediate | `will fight back when hit` |
| `follow` | `guid` or `userid`, `dist?` | immediate | `following Steve` |
| `unfollow` | | immediate | `stopped following` |
| `equip` | `guid` (inventory item) | immediate | `equipped axe` |
| `drop` | `guid` | immediate | `dropped log` |
| `goto` | `guid` or `x`,`z`; `range?` | slotted (goto node) | `arrived (1.8 away)` / `cant_reach: ...` |
| `attack` | `guid`, `label?`, `pvp?` | slotted (ChaseAndAttack) | `killed spider` / `gave up the fight ...` |
| `flee` | `seconds?` | immediate (RunAway for N s) | `running from danger` |
| `action` | `name` (CHOP/MINE/PICK/PICKUP/EAT/COOK/SLEEPIN/...), `target?`, `invobject?`, `pos?`, `recipe?` | slotted (DoAction) | `chop done: evergreen` / `could not pick ...` / (0.3.0, CHOP/MINE/DIG/HAMMER) `cannot chop without an axe: ...` / `too dark to chop here: ...` |
| `gather` | `prefab`, `count`, `source?` (CHOP/MINE/plant prefab) | slotted loop | `gathered 4 twigs` |
| `build` | `recipe`, `pos?` | slotted (learn at a prototyper if needed) | `built campfire` / `missing ingredients for ...` |
| `container` | `op` (store/take), `container`, `item`, `count` | slotted | `stored 2 log` |
| `lightfire` | `recipe?` | slotted (ADDFUEL, else build campfire) | `fed the campfire with log` |
| `stew` (0.3.5) | `container` (crock pot), `item` (prefab) | slotted (walks over, adds one, starts the pot at 4) | `put meat in the cookpot (1 of 4). It starts cooking once it holds 4` / `... is cooking now: ready in about 40 seconds, then pick it to collect the dish` / `the cookpot does not take log: ...` |
| `give` (0.3.0) | `item` (prefab), `count?`, `guid` or `userid` (player) | slotted (walks over, then gives) | `gave 2 berries to Steve` / `no berries in inventory` |
| `revive` (0.3.6) | `source?` (`touchstone` / `effigy` / `amulet` / `portal`), `timeoutS?` (default 240) | slotted: only while a ghost; floats to the best way back she knows and haunts it (an effigy: the remote resurrect action), up to 3 tries | `coming back to life (touchstone)` / `nothing you know of can revive you here: ... A player can give you a telltale heart` / `you are not a ghost` |
| `deathmode` (0.3.6) | `mode` (`ghost` / `respawn`) | immediate; the app sends it on every spawn when ghost mode is on | `ok` |
| `resync` | | immediate | `ok` |
| `despawn` | | immediate; body removed | `despawning`, then `despawned` event |

Results that say why (0.3.5): a full bag ends `gather`, `PICK`, `PICKUP`,
`HARVEST` and a `take` with `... your inventory is full: drop, store, eat or
use something first` (nothing is left on the cursor, see `sei/bag.lua`);
`store` says `the icebox does not take log` or `the treasurechest is full`;
`SLEEPIN` is refused with the game's own reason (`it is day: ...`, `too
hungry to sleep: eat first`, `this survivor never sleeps`, danger close) and
succeeds with `asleep in the tent. ...`; `attack` on a target that leaves
the world alive ends `rabbit got away (...); nothing killed`; `HARVEST`
answers `collected meatballs from the cookpot`; a `build` by the name the
game shows (`thermal stone`) resolves to its recipe id; a gather that ran
out of time in a fight ends `...; a fight with hound got in the way`.

Work actions (CHOP/MINE/DIG/HAMMER) are re-issued until the target's
`*_workable` tag drops. A slotted command replaces the previous one (its
result is `replaced by <kind>`). Every slotted command has a deadline
(`CMD_TIMEOUT_S` 90 s; goto 30 s; attack 25 s; gather scaled by count).

## 4. Events (mod -> bot), `POST /event?t=`

`{ "kind": "...", "t": <GetTime()>, ... }`:

| kind | fields |
|---|---|
| `spawned` | `guid`, `prefab`, `name`, `x`, `z`, `session`, `world`, `near`, `mod` (0.3.0+: the helper's version; absent = older), `caves` (0.3.4+: spawned on a cave shard), `carried` (0.3.4+: items restored from the offer's `carry`), `ghost` (0.3.6+: arrived as a ghost), `ghosts` (0.3.6+: the world makes player ghosts at all; false with ghosts off or a revivable-corpse game mode) |
| `ghost` | 0.3.6+: `x`, `z`, `rez` (`[{k, d}]`, ways back best first, `k` = `touchstone` / `effigy` / `amulet` / `portal`), `spent` / `charging` (touch stones she knows but cannot use), `loading` (made a ghost on arrival, not by a death), `caves`. Posted when the body turns into a ghost (`ms_becameghost`) |
| `revived` | 0.3.6+: `by` (`heart` / `touchstone` / `effigy` / `amulet` / `watch` / `portal` / `other`), `hp`, `hpmax` (with the revive penalty). Posted on `ms_respawnedfromghost` |
| `spawnfailed` | `reason` |
| `despawned` | `reason`; 0.3.4+ on a follow: `migrate` = `{userid, name, worldid, from, ghost?}` (the host and the shard they left for; `ghost` 0.3.6+: she left as a ghost) and `carry` (records, see section 1) |
| `caughtup` | 0.3.4+: `player`, `userid`, `dist`, `why` (`far` / `stuck`): the body was put back near the player it follows (sei/leader.lua). Never while an order, a fight, sleep, a flee or a survival reflex (running away, walking to a light, warming at a fire) holds her. The app starts a brain turn for the first catch-up in 3 minutes only |
| `leaderghost` | 0.3.4+: `player`, `userid`, `ghost` (the player it follows turned into a ghost, or came back) |
| `result` | `id`, `ok`, `text` (answers a command) |
| `chat` | `userid`, `name`, `prefab`, `text`, `whisper` (player chat via `Networking_Say`; the body's own lines are skipped) |
| `attacked` | `attacker` (guid), `label`, `isplayer`, `damage`, `health`, `healthpct` |
| `death` | `x`, `z`, `cause?`, `afflicter?` |
| `enterdark` / `enterlight` | `phase?` |
| `actionfailed` | `action`, `reason` |
| `phase` | `phase`, `day` (world phase change) |
| `survival` | `what` (`retreat` / `dark` / `ate`), `threat?`, `healthpct?`, `phase?`, `item?`, `hunger?` (the safety layer acted). Mod 0.3.0 habits add: `light` + `did` (`prepared` / `crafted` / `equipped` / `built` / `stowed`) + `item`; `fuel` + `item`, `fire`; `equip` + `items[]`, `target?`; `heal` + `item`, `healthpct`; `defend` + `threat`, `guid`, `player`, `userid` |

Response: `{}`.

## 5. Errors (mod -> bot), `POST /error?t=`

`{ "message": "<lua error>", "t": <GetTime()> }`. Logged by the runtime and
surfaced in Sei's log panel. Every mod handler runs in `pcall` and reports
through this.

## 6. Timing and failure semantics

- Bot runtime: no contact by the spawn deadline (sized inside the
  supervisor's 30 s summon watchdog, floor 5 s) = `GAME_NOT_ANSWERING`;
  contact but no `spawned` = `DST_SPAWN_FAILED`; no traffic for 10 s after
  spawn = `GAME_WORLD_NOT_OPEN` (the world closed).
- `death` (app side since 261104, no mod change; any helper version): an
  ownerless survivor has no client to revive it, so the runtime brings her
  back itself. About 4 s after the death it queues `despawn` for the corpse
  (waits up to 2.5 s for `despawned`), mints a NEW token, and reports
  `{type:'dst-listen', port, token, respawn: true, nearUserid}`. Main answers
  `{type:'dst-respawn-offer', ok, reason?, nearUserid?, nearName?}`: a
  respawn offer goes only to the shard listing the original host (else any
  player), and with no world or no player it is refused (`no_world` /
  `no_host`) and the session ends as `DST_BODY_DIED`. The mod sees an
  ordinary summon offer on its next heartbeat: `onSummon` despawns any body
  still standing, configures the new token and spawns beside that player,
  then posts `spawned` as usual. The new token matters: `Despawn` drops the
  link one second later only while `Net.token` is still the one it despawned
  with, so a reused token would cut the new body's link. No `spawned` within
  15 s = `DST_BODY_DIED`. The inventory is not restored (it dropped where
  she fell, as vanilla) and stats are a fresh spawn's. The brain gets ONE
  death turn after the new body is up. At most 3 respawns per session; a
  death within 20 s of a respawn twice in a row is a bad spot. Either one
  gets a final death turn, then `DST_DIED_TOO_OFTEN` / `DST_DANGEROUS_SPOT`.
  The runtime reports `{type:'dst-lives', respawns, deaths, lastDeathCause}`
  after each death and respawn (for `bot_session_ended`), and a stop while
  the respawn offer is still queued sends `{type:'dst-offer-cancel'}`.
- Follow across shards (helper 0.3.4+, 261212): when the player the body
  follows takes stairs or a sinkhole (`ms_playerdespawnandmigrate` on the
  shard's world), the mod packs the inventory, equipment and vitals and
  despawns the body with `despawned {reason: "followed host", migrate,
  carry}`. Irreplaceable items (Eye Bone, Glommer's Flower, sculpture pieces, ...)
  drop where she stood first, as the game does for a migrating player, so a
  second Chester can never appear. Nothing else drops unless packing fails
  (too many or too large records), then everything drops as on a plain
  despawn. Packed items are not deleted: they leave the world into a stash
  on the old shard. The new body, after restoring `carry`, sends the shard
  RPC `sei/carried` (stash key, comma list of the record indexes it
  restored) to shard `f`; that shard removes those items and drops the
  rest. Without a confirmation within 150 s (the offer's lifetime plus
  margin) or at a world shutdown, every stashed item drops where she stood.
  A body that dies in the same tick does not follow (its items drop at the
  corpse), and a paused body stays paused on the other side. The
  runtime rotates the token (a command in flight ends with "interrupted:
  you followed ..."), reports `{type:'dst-listen', port, token, migrate:
  true, nearUserid, fromShard, carry}`, and main queues a strict offer for
  that player that lasts 120 s. The body appears beside them on the shard
  they arrive on, with `carry` restored, and the brain gets one short event
  to react to the move. It is not a death and does not count against the
  respawn cap; `dst-lives` carries `migrations`. A host who never arrives
  (quit during the load) ends the session as `GAME_WORLD_NOT_OPEN` after
  120 s and sends `{type:'dst-offer-cancel'}`. A body that is not following
  (told to stay) does not move. The body itself is
  never migrated by the game: the mod swallows the world's player-despawn
  events for the companion (playerspawner's handler would call her
  missing playercontroller and stop the server).
- Ghost mode (helper 0.3.6+, 261212, UserConfig.dst_death_mode `ghost`):
  the runtime sends `deathmode {mode: "ghost"}` to every body. A death then
  keeps the body: the game turns it into a player ghost (SGwilson's death
  state pushes `makeplayerghost`), the mod posts `ghost`, and the runtime
  gives the brain ONE death turn (`outcome: 'ghost'`, the known ways back)
  with no despawn, no new token and no respawn count. Ways back: a
  telltale heart a player gives her (trader), haunting a touch stone (one
  use per stone per player; the mod keeps the used stone ids for the
  server run so a new body remembers), a Meat Effigy linked to her (the mod
  lets the ownerless body attune: the brain's `linkEffigy` tool sends
  `action {name: "ATTUNE"}` at any effigy, and one she builds links on its
  own; her links, userid "", are left out of the effigy's save), a Life Giving
  Amulet on the ground, or the portal on worlds that revive there. The
  runtime sends `revive` once per kind of source it learns of; the brain
  has a `revive` tool too. While a ghost the mod refuses every slotted
  command but `goto` and `revive` (and the immediate say / stop / follow
  ones), and the adapter refuses the other verbs before they are sent.
  After 10 minutes as a ghost the brain gets one note. `revived` ends it:
  the game applies its own penalties, the brain gets a revival turn, the
  dropped inventory stays where she fell. A ghost follows the host between
  shards and arrives as a ghost (`ghost` on `migrate` and the offer). A
  world reload ends the session as before (the body is never saved), and
  Play again gives a living body. `dst-lives` adds `ghostMode` (`respawn` /
  `ghost` / `ghost_unsupported` / `ghosts_disabled`), `ghostSeconds`, `revivals`, `revivedBy`.
  A helper before 0.3.6, a world with ghosts off, or a death that makes no
  ghost within 10 s falls back to the respawn path (`ghostMode`
  `ghosts_disabled` for a world with ghosts off). Perception `self.effigy`
  (ghost mode only): linked to a Meat Effigy. A host who leaves the shard
  during her death animation is followed once she is a ghost (within 20 s).
- Stop: the runtime queues `despawn`, waits up to 2.5 s for `despawned`,
  stops the brain, closes the listener. The mod drops the inventory on the
  ground before `inst:Remove()` (the body is never saved with the world).
- The QueryServer request timeout is undocumented; the 400 ms hold is the
  day-one measurement item (plan section 5) and is raised only if safe.
