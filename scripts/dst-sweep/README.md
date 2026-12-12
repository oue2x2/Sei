# Headless DST sweep

Runs Sei's Don't Starve Together helper through the situations a real host
puts a player in (stairs and sinkholes, deaths, seasons, bosses, world
reloads, an app that goes away) on a headless forest + caves cluster, and
reports pass / fail per scenario. Built after the 0.3.3 caves crash: the
companion is an ownerless survivor, and the bugs live where the game
assumes every survivor has a client.

What is real and what is stubbed:

| Piece | In the sweep |
|---|---|
| DST dedicated server, two shards (Master + Caves) | real, `-console`, stdin on a FIFO |
| The helper mod (`native/dst-mod/sei`) | real (symlinked, or `--mod <dir>`) |
| `probe-mod/` | test-only console helpers (`SW.*`): stand-in players, state dumps, client-side builds |
| Main's DST module, watcher, dst-listen glue | real (`src/main/games/dontstarve`) |
| Bot runtime (link, respawn, follow) | real (`src/bot/adapter/dontstarve/runtime.js`) |
| Brain / LLM | stub: records every handler call and the prompt text it would get. No model, no cost |
| Players | stand-ins: a survivor entity with a userid and no client (`SW.player`) |

## Setup (once)

1. The dedicated server: `steamcmd +force_install_dir ~/dst-server +login
   anonymous +app_update 343050 validate +quit` (or set `DST_SERVER_DIR`).
2. Optional: a generated forest + caves cluster to start from
   (`DST_SWEEP_SEED=<cluster dir>` or `--seed`). Without one the first run
   generates a world (several minutes) and keeps it as the seed.
3. Close Sei: the sweep listens on discovery port 27424.

## Run

```
npx tsx scripts/dst-sweep/sweep.ts                       # everything
npx tsx scripts/dst-sweep/sweep.ts --only migrate-follow,deaths
npx tsx scripts/dst-sweep/sweep.ts --skip client-build --out /tmp/sweep-out
npx tsx scripts/dst-sweep/sweep.ts --mod /path/to/older/helper   # before/after
npx tsx scripts/dst-sweep/sweep.ts --phase night --only host-ghost
npx tsx scripts/dst-sweep/sweep.ts --workshop 378160973,2189004162 # with Workshop mods
```

Every scenario starts in daytime (`--phase day`, the default; `dusk`,
`night`, or `any` to leave the clock alone), so a result does not depend on
where the day happened to be. `--workshop <id,...>` appends `ServerModSetup`
lines to the server's `mods/dedicated_server_mods_setup.lua` (the server
downloads them at boot into `ugc_mods/<cluster>`) and enables them next to
the helper. The lines stay in that file; remove them (and `ugc_mods/`) by
hand when done. Tested 261212 with Insight, Geometric Placement, Combined
Status, Global Positions and Show Me: no errors, same results.

`DST_SWEEP_WORK` (default `~/.cache/sei-dst-sweep`) holds the cluster root
and the default output. Each shard runs in its own `systemd-run --user
--scope -p MemoryMax=3G` scope (a shard uses 1 to 1.5 GB). A full run takes
about 15 minutes (28 scenarios, 842 s on 261212); boot is about 35 s. Ctrl-C kills both shards.

Output in `<out>/`: `results.md` (the table), `results.json`,
`master.log` / `caves.log` (full server logs). A scenario passes when its
own checks hold AND no `LUA ERROR`, traceback or `[sei] ... failed` line
appeared on either shard while it ran. If a scenario takes a shard down, the
next one restarts the cluster from its last save.

## Scenarios

| id | what |
|---|---|
| `boot` | both shards load the helper and idle without a summon |
| `client-build` | every survivor built the way a game client builds it (`ismastersim` false), with and without `TheWorld.net`, with the helper (host) and without it (a friend) |
| `summon`, `summon-survivors` | Play beside the host; every survivor Sei offers spawns the right prefab and despawns clean |
| `phases`, `seasons`, `bosses`, `drowning` | dusk / night / full moon, winter, summer, spring rain and lightning, a hound wave and Deerclops, the ocean |
| `inventory` | full inventory, equip, chest, craft at a science machine, cook, tent, drop on despawn |
| `deaths` | mob, hunger, darkness: corpse removed, respawn beside the host, the respawn cap |
| `ghost-pvp` | the host dies and haunts her; PvP off |
| `players` | a second player joins and leaves; the host leaves; she is alone for a minute |
| `self-migrate` | the game tries to send HER through the cave entrance or a wormhole |
| `migrate-follow` | the host goes down and back up: she follows both ways with her inventory and vitals, no death counted, the brain is told |
| `migrate-mid-command`, `migrate-while-dead`, `migrate-stay` | the host moves while she walks on an order, while she waits to respawn, and after she was told to stay |
| `migrate-fade` | the leaving shard still lists the host for a slow (5 s) migration fade: she never respawns there, she follows once they arrive |
| `migrate-irreplaceable` | she holds an Eye Bone when the host leaves: it stays on the old shard's ground, the rest comes along |
| `migrate-items-safe` | the follow never completes (host never arrives; Sei stopped mid-move): her things drop where she stood, no stray body later |
| `migrate-death-tick` | she dies in the same tick the host leaves: no follow, items at the corpse |
| `migrate-paused` | paused when the host leaves: still paused on the other side |
| `summon-in-caves`, `summon-race-migration` | Play while the host is in the caves, or while they are taking the stairs |
| `app-gone` | Sei quits without a despawn; the helper idles without the app |
| `save-reload` | `c_save` + `c_reset` with her out, then Play again |
| `catchup-far`, `catchup-walled` | the host jumps 200 away (wormhole) / walks off while she is walled in: she reappears near them, never during an order |
| `catchup-busy` | freezing at a fire or fleeing while the host is far: no catch-up until the reflex is done |
| `catchup-quiet` | three catch-ups in a row (a beefalo ride) start one brain turn |
| `boat` | the host sails off: she waits on land (never in the water, never onto the boat) and rejoins when they land |
| `host-ghost`, `host-ghost-night` | the host dies: the brain hears it, a give to the ghost takes only a telltale heart, the heart revives them; at night with no light too |
| `auto-eat` | the hunger reflex eats once, no failed-eat loop, Wigfrid skips berries |
| `seq-day1` | day 1 through her real verbs in order: twigs, grass, flint, axe, logs, pickaxe, rocks, campfire, cook, chest |
| `full-inventory` | 15 full slots: the snapshot says FULL; gather, pickup and take end at once and say why, nothing is lost or claimed |
| `backpack` | things in a worn backpack: in the snapshot, and eat / equip / cook / drop / give / the hunger reflex find them |
| `host-gives` | the host's own Give, Feed and Heal on her |
| `crockpot` | fill the pot with cook(), it starts at four, pick() collects the dish; refusals say why |
| `chest-edge` | what she lacks, more than she has, an ice box (by name, refusing logs), a chest the host has open, a burnt chest |
| `hunt-moving` | a rabbit that runs, a bird that flies off, a target that leaves alive: never "killed" |
| `sleep` | a tent at night with no light, staying asleep, waking on an order and at daybreak, by day, Wickerbottom |
| `build-place` | a taken spot, a spot 22 away, wall pieces, recipes by the name the game shows |
| `rain-tools`, `tool-on-ground` | soaked hands and an axe on the ground: she picks it back up |
| `night-mid-task`, `hounds-mid-task` | night or two hounds land in the middle of a gather |
| `giants`, `mobs`, `mobs-2`, `mobs-3` | 16 giants and ~70 mobs set on her a few at a time (she cannot die): no Lua error, she still takes orders |
| `world-events` | lightning, meteor, sinkhole, fire, freeze, knock-out, goo, full moon, earthquake, teleport staff, zero sanity and hunger |
| `sleep-dismiss` | dismissed, or taken down the stairs by the host, while asleep in a tent: the tent is free again, the new body is awake |
| `give-worn` | give the axe in her hand, a torch, the backpack she wears; a spare in the bag goes before the worn one |
| `despawn-throws` | a handler on her removal throws (a boss that left mid-fight): the body is still removed and the next summon works |
| `survivors-kit` | every survivor: what she spawns with against the game's starting kit, Wormwood and logs, Wigfrid and Wurt diets |
| `host-quits` | the host saves and quits with her out: what she carried is saved on the ground; Play again gives one body |
| `ghost-default` | ghost mode off (the default): a death still respawns her, analytics say `respawn` |
| `ghost-death` | ghost mode: she stays a ghost (no despawn, no respawn), her things stay where she fell, she follows the host, work is refused, one long-ghost note (`ghost_stuck_ms` shortened) |
| `ghost-heart`, `ghost-touchstone`, `ghost-effigy`, `ghost-amulet` | revived by a telltale heart from the host, a touch stone she saw (then spent for her, also for a new body), a Meat Effigy someone else placed that she links herself to (`linkEffigy`), a Life Giving Amulet on the ground |
| `ghost-host-ghost` | she is a ghost and the host dies too; both come back |
| `ghost-caves` | the host takes the stairs while she is a ghost: she arrives as a ghost and is revived in the caves |
| `ghost-dying-follow` | the host takes the stairs while she is still in her death animation: she follows once she is a ghost and arrives in the caves as one |
| `ghost-save-reload` | `c_save` + `c_reset` while she is a ghost; Play again gives one living body |

## Limits

- No DST client runs on Linux. Client-side construction is simulated on the
  server by flipping `TheWorld.ismastersim` (and clearing `TheWorld.net`)
  around a `SpawnPrefab`; a real Mac or Windows client is still the final
  check for anything replicated.
- Stand-in players have no client, so a real migration (the engine moving a
  user between shards) cannot happen: `SW.migrate` pushes the same world
  event the game pushes and `SW.arrive` puts the stand-in on the other shard.
- Port 27424 only: with Sei open on the same machine the app answers the
  heartbeats instead of the sweep.
