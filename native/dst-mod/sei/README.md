# Sei companion helper for Don't Starve Together

A server-only mod that lets a [Sei](https://sei.gg) companion join the
world you host as a real survivor: it walks beside you, gathers, builds,
fights and talks through the game's chat, driven by Sei's brain running on
your computer. Friends who join your world need nothing installed.

The mod does nothing on its own. Every two seconds the master simulation
sends a small heartbeat to the Sei app on `127.0.0.1:<port>` (default
`27424`); when Sei asks, the mod spawns a vanilla survivor prefab, gives it
the companion's name, and connects it to the brain over localhost HTTP
(`../PROTOCOL.md`). Stop the companion in Sei, or close the world, and the
body drops its inventory and disappears. Nothing about it is written to your
save.

## Install

Sei installs this for you: it copies the folder into the game's local mods
directory and force-enables it through `mods/modsettings.lua`, re-applying
that on every launch because game updates and Steam's "verify files"
rewrite the file.

By hand, for development:

1. Copy this folder to `<Don't Starve Together>/mods/sei/` (macOS:
   `dontstarve_steam.app/Contents/mods/sei/`).
2. Add `ForceEnableMod("sei")` and `DisableLocalModWarning()` to
   `<Don't Starve Together>/mods/modsettings.lua`, or enable "Sei companion"
   from the Mods tab of the Host Game screen.
3. Host a world. The game log prints `[sei] helper active, discovery port
   27424`.

Options (Mods tab): `Sei discovery port` must match the port in Sei's
settings; `Chat announcements` also prints the companion's lines into the
chat log, not only as a speech bubble.

## Layout

```
modinfo.lua                 api_version 10, dst_compatible, all_clients_require_mod = false
modmain.lua                 server-only guard, Networking_Say chat capture, the /hello heartbeat, summon
scripts/brains/seibrain.lua the behaviour tree: safety layer, habits, flee, attack, goto, command slot, follow
scripts/sei/reflexes.lua    survival habits (0.3.0): dusk torch, night light, fire tending, gear, defend, heal, food choice
scripts/sei/version.lua     the helper's version, reported in /hello and `spawned` (keep in step with modinfo.lua)
scripts/sei/companion.lua   spawn / despawn of the survivor body, the follow to the other shard
scripts/sei/carry.lua       packs inventory, equipment and vitals for that follow (save records)
scripts/sei/leader.lua      keeps up with the player she follows (wormholes, boats, rides) and notices them turn ghost
scripts/sei/ghost.lua       ghost mode (0.3.6): ways back she has seen, Meat Effigy attunement and touch stone memory for the ownerless body
scripts/sei/perception.lua  3 Hz delta-compressed observations (POST /obs, <= 8 KB)
scripts/sei/commands.lua    the GET /cmd long-poll and the command executor (gather, build, containers, ...)
scripts/sei/events.lua      chat / attacked / death / dark / phase / actionfailed -> POST /event
scripts/sei/speak.lua       talker:Say + optional TheNet:Announce
scripts/sei/bag.lua         the bag and the worn backpack read as one; puts down what a full bag left on the cursor (0.3.5)
scripts/sei/survivors.lua   per-survivor mechanics as data (diet, wetness, frailty, ...)
scripts/sei/net.lua         TheSim:QueryServer wrappers, token, error reporting
scripts/sei/util.lua        JSON / URL helpers
```

`luacheck` (config in `../.luacheckrc`) runs over the mod in CI:
`luacheck native/dst-mod/sei`.

Bump `version` in `modinfo.lua` and `scripts/sei/version.lua` together with
every behaviour change. The app installs a newer helper on the next launch,
but a world that is already running keeps the helper it started with, so
anything in the app that depends on new helper behaviour checks the version
the helper reports (`src/bot/adapter/dontstarve/modVersion.js`).

## Headless testing

The real mod can be driven on Linux inside the free dedicated server
(Steam app 343050, anonymous login), offline, with no Klei account or
cluster token:

1. Cluster `SeiTest` with `[GAMEPLAY] pause_when_empty = false`,
   `[NETWORK] offline_cluster = true` and `lan_only_cluster = true`,
   `[SHARD] shard_enabled = false`, and the mod enabled for the shard
   (symlink this folder to the server's `mods/sei`).
2. Start `dontstarve_dedicated_server_nullrenderer_x64 -console -cluster
   SeiTest -shard Master` with stdin on a FIFO, so console Lua can be sent.
3. Spawn a stand-in player from the console (`SpawnPrefab("wendy")` with a
   `userid`, `SetCanSleep(false)`, invincible so the world does not reset).
4. `node scripts/dst-headless-harness.mjs --console <fifo> --near <userid>`
   with a scenario on stdin (`tool`, `tool&` to run a verb without waiting
   for it, `snap`, `obs`, `lua`, `wait`, `events`).
   Scenarios for the 0.3.0 habits are in `scripts/dst-headless-scenarios/`
   (chop near a fire at night, a night alone, holds/defend/give).
5. Respawn after death (261104) needs a cluster with caves (`shard_enabled =
   true`, a Master and a Caves shard, the mod enabled in both) and the
   stand-in on Master: `DST_MASTER_FIFO=<fifo> npx tsx
   scripts/dst-respawn-headless.ts cap|badspot` drives the real bot runtime
   and main's DST module, kills the body from the console and prints where
   each new body stood, the death-turn prompt and how the session ended.

6. Quality eval with the real brain (claude-haiku-5-5, test key):
   `npx tsx scripts/quality-eval/dst/run.ts --arm <name> --repo <checkout>
   --out <dir>` runs the night, hostile, follow, errand and hunger
   scenarios and decides pass or fail from game state (console probes).
   It starts and stops its own SeiTest server and repoints `mods/sei` at
   the checkout under test for the run. The server saves the world every
   day, so plants a run left behind stay; the first arm copies the save to
   `<out>/world-snapshot` (`--world`) and later arms start from that copy.
   `scripts/quality-eval/dst/rejudge-chat.mjs <out>/<arm>.run.out` re-scores
   the chat scenario (majority of 3 judge calls).

What a server with no real client cannot show: entities away from a real
player are asleep, and a sleeping light does not light anything (the same
happens in the real game when the body is far from the host). Setting
`SetCanSleep(false)` does not wake an entity that is already asleep, only
one set in the frame it spawns, so the mod keeps the light entities of what
the body equips awake from the equip event, and respawns the flame of a
burning fire near the body awake (`Reflexes.KeepFiresAwake`). Fire heat did
not change the body's temperature on the test server, so warming up is
checked only as walking to the fire.

### A world with caves (two shards)

A caves world runs two server processes, and the helper loads and
heartbeats in both (`TheWorld.ismastersim` is true on each). Each beat lists
only the players on that shard, and the cave shard reports `phase` "night"
at any time of day. Helpers before 0.3.1 sent no shard id, and the app gave
the summon to whichever shard asked first, so about half the summons spawned
the body in the caves, alone and in the dark, where Charlie killed it about
16 s later (DST_BODY_DIED). To reproduce it: set `shard_enabled = true`,
`master_port` and `cluster_key` in `cluster.ini`, add a `Caves` shard folder
(`is_master = false`, a `worldgenoverride.lua` with `preset = "DST_CAVE"`,
its own `server_port`), enable the mod on both shards, start both with
`-shard Master` / `-shard Caves`, and watch which shard takes the offer.
Since 0.3.1 the helper sends `shard` and `mastershard`, the app gives the
offer only to the shard that lists the player (else the master), and a
secondary shard refuses an offer for a player it does not have.

### Coming back from the caves crashed the game (0.3.3)

Before 0.3.4 the body stayed on the shard it was summoned on. Coming back
up to the surface where she stood crashed the host's GAME CLIENT with
`temperatureoverrider.lua:30: attempt to index field 'net'`: the client built
the replicated survivor before the world's network entity (`TheWorld.net`)
had arrived, and frostybreather's ctor reads `GetTemperatureAtXZ`, which
indexes `TheWorld.net`. The traceback ends at `SpawnPrefabFromSim` with no
Lua caller, so the engine's network replication built it, not the mod.
Since 0.3.3 the helper (which the host's client loads too) answers the world
temperature while `TheWorld.net` is nil. No DST client runs on Linux; the
client-side build can be reproduced on the server console by spawning a
survivor with `TheWorld.net = nil` and `TheWorld.ismastersim = false`
(restore both after): 0.3.2 throws the same traceback, 0.3.3 builds it.
Friends joining without the mod are not covered by this guard: their
client has no helper, so a body that reaches them before `TheWorld.net`
can still throw there (the sweep's client-build scenario simulates it; it
needs a real friend client to confirm how often that order happens).

### Following the host between shards (0.3.4)

When the player she follows takes stairs or a sinkhole, the body leaves
with them: the helper packs her inventory, equipment and health / hunger /
sanity as the game's own save records, despawns her, and the app hands the
records back in a summon offer that waits for that player on the shard they
arrive on (up to 120 s). She is not killed. Irreplaceable items (Eye Bone
and the like) stay on the ground where she stood, as the game does for a
player. The rest is not deleted on the old shard until the new body
confirms it restored them (shard RPC `sei/carried`); if no confirmation
comes (the host never arrives, Sei stops mid-move, the spawn fails) the
items drop where she stood after 150 s, or at a world shutdown. A body that
dies in the same tick does not follow, and a paused body arrives paused.
A body told to stay where she is does not follow. The game never
migrates the body itself: the helper swallows the world's player-despawn
events for her (playerspawner's handler calls a `playercontroller` an
ownerless body does not have, which stopped the server). Wire details are
in `../PROTOCOL.md`, section 6.

### Keeping up with the player (0.3.4)

The body only walks after the player it follows, so a wormhole, a boat, a
beefalo ride or a wall used to leave it behind for good. When the player is
far and walking does not bring her closer (8 s, or 2 s when they are very
far), and she is not on an order, in a fight, asleep, fleeing, running
from a fight on low health, walking to a light or warming at a fire, she
reappears on walkable ground near them, out of their view when there is
room, and walks the rest. Only the first catch-up in 3 minutes starts a
brain turn; the rest (a long beefalo ride) are silent. Never onto a boat: she waits on land and catches up when they
land. When the player dies she knows they are a ghost, and giving a ghost a
telltale heart revives them as a player's give does.

### Everyday sequences (0.3.5)

Found by driving her real verbs through day-1-to-base sequences in the
headless sweep (`deep.ts`):

- **Backpack.** The helper read `inventory.itemslots` only, so nothing in a
  worn backpack reached the brain or the food / gear / heal habits. The
  observation now carries `pack` and `free`, and the habits walk both.
- **Full bag.** A pickup that fits nowhere lands on the cursor of a body
  with no mouse; the game's own count includes it, so results claimed items
  she did not hold and the next pickup dropped them. Nothing stays on the
  cursor now (`Bag.Settle`), and gather / pick / pickup / take end at once
  with "your inventory is full".
- **Crock pot.** `stew` adds one ingredient per command and starts the pot
  at four; a finished pot (drying rack, bee box) is collected with HARVEST.
- **Sleep.** Any move of the behaviour tree woke her the tick after she lay
  down (the game wakes a sleeper on `locomote`). The tree now does nothing
  while she sleeps; a command, a fight or the player walking 20 away gets
  her up. A refused sleep says the game's reason, and Wickerbottom is told
  she never sleeps.
  With no tent near, SLEEPIN takes a straw roll or fur roll she carries as
  `invobject`.
- **Honest results.** A hunted animal that leaves alive is "got away", a
  chest that refuses an item says so, a recipe is found by the name the game
  shows, and a tool lying at her feet is picked up before "cannot chop
  without an axe".
- **Removal.** `Companion.Despawn` runs every `onremove` handler guarded
  before `inst:Remove()`. One handler that throws (a giant that left the
  world with her as its target) used to stop the removal half way and the
  shard stopped answering summons.

### Ghost mode (0.3.6)

With the app's "Stay a ghost until revived" setting (the `deathmode`
command), a dead body stays in the world as a player ghost instead of
being removed and respawned. The ownerless body already turns into a ghost
the way a player does (SGwilson's death state, `OnMakePlayerGhost`), and a
telltale heart, a Life Giving Amulet, a touch stone or the portal revive it
through the game's own `respawnfromghost`. Two things needed an owner and
are patched for `sei_companion` bodies only: a Meat Effigy
(`Attunable:CanAttune` wants a userid; she links through the game's own
ATTUNE action or by building one, and her "" link is left out of the
effigy's save) and the
one-use-per-stone touch stone memory (kept for the server run, so a fresh
body still cannot reuse a stone). The ghost remembers touch stones and
effigies it has seen, refuses every order but moving, following, talking
and `revive` (float to the best way back and haunt it), and follows the
host between shards as a ghost.

### Headless sweep

`scripts/dst-sweep/` (see its README) boots a forest + caves cluster with
this helper and a probe mod, drives the real app module and bot runtime
without a model, and runs scripted scenarios: shard moves, deaths, seasons,
inventory, client-side construction of every survivor, world reloads.

## Credits

Adapted from FAtiMA-DST (MIT, hineios), DST-AICompanion (MIT, Hansae) and
the Chat Announcements mod (CC0, gyroplast); see `../THIRD_PARTY_NOTICES.md`.
Don't Starve Together is a trademark of Klei Entertainment; this mod is not
affiliated with Klei.

## License

MIT, see `LICENSE`.
