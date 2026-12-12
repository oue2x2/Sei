# Headless Minecraft mechanics sweep

Puts the Minecraft companion through the situations a real world throws at
her (portals and other dimensions, teleports and fast travel, deaths, beds,
water and lava, a world that closes, a second player, chests and a full bag,
stone without a pickaxe) on a local vanilla server, and reports pass / fail
per scenario. No model, no cost, re-runnable with one command.

What is real and what is stubbed:

| Piece | In the sweep |
|---|---|
| Vanilla dedicated server (superflat, offline mode) | real, driven over its console (stdin), answers read from its log |
| The companion (`src/bot/index.js`: connect, behaviors, observers, snapshot, FSM, orchestrator) | real, spawned through `scripts/quality-eval/companion.mjs` under Electron-as-node |
| The LLM | stub: a fake Ollama server (`lib/fakeLlm.mjs`). The bot runs its real Ollama provider against it; each turn answers with scripted tool calls (default `end_loop`) and every turn's input (event, snapshot, tool results) is kept so a check can read what the model would have been told |
| The player | a second mineflayer bot ("Alex", op) with the pathfinder (`lib/player.mjs`) |

Not covered: the integrated LAN server of a real client (the sweep uses a
dedicated server, so "LAN closes" is a server stop), real riding (a horse,
boat or elytra is stood in for by fast `/tp` steps), the renderer and the
Electron main process, and the model's own choices (a scripted turn calls the
tool a good model would call; what the model then does with the answer needs
a real model, see `scripts/quality-eval`).

## Setup (once)

1. Java 21 on PATH.
2. A server jar: `--jar <path>`, or put `server-<version>.jar` in
   `<work>/jars/` (`https://piston-data.mojang.com/...` from the version
   manifest). The sweep hardlinks it into its own server dir.
3. `npm ci` (or a node_modules symlink) in the checkout under test.

## Run

```
node scripts/mc-sweep/sweep.mjs                                  # everything, 1.21.11
node scripts/mc-sweep/sweep.mjs --only nether-portal,tp-far
node scripts/mc-sweep/sweep.mjs --skip server-restart --out /tmp/mc-sweep-out
node scripts/mc-sweep/sweep.mjs --version 1.21.1                 # an older server
node scripts/mc-sweep/sweep.mjs --repo ../sei                    # another checkout (before/after)
node scripts/mc-sweep/sweep.mjs --list                           # scenario ids
```

`MC_SWEEP_WORK` / `--work` (default `~/.cache/sei-mc-sweep`) holds the server
dir, jars and default output. Port 25610 (`--port`). Wrap it in a memory cap
on a shared machine (`systemd-run --user --scope -p MemoryMax=3G ...`): the
server takes about 1.4 GB, the companion about 400 MB. Analytics are off
(empty `POSTHOG_KEY`). Boot is about 25 s; a full run takes about
12 minutes.

Every scenario starts from the same state (`resetWorld` in `sweep.mjs`):
noon, clear weather, no mob spawning, keepInventory off, empty bags, the
player at 0,-60,0 and her 4 blocks east, not following. A scenario passes
when its own checks hold AND the bot logged no uncaught exception,
unhandled rejection or TypeError while it ran AND her process is still
alive. If the server or the companion went down, the next scenario starts
them again.

Output in `<out>/`: `results.md` (the table), `results.json`, `sweep.log`
(checks, notes, every scripted turn), `turns.jsonl` (each turn's input as the
model would see it), `server.log`, `companion-1/raw.log` (the bot's log).
Exit code 1 when any scenario is `broken`.

## Model mode

```
node scripts/mc-sweep/sweep.mjs --model-key <anthropic key file> --character <fixture.json>
```

Runs only the scenarios marked `model: true` (`MODEL_SCENARIOS`), with the
brain on the eval harness's default real model and only the player scripted:
what does a model DO with the text the other scenarios check is there (no
pickaxe, the player in bed)? Pick characters with
`scripts/quality-eval/chars/pick.mjs` and run several, so a result holds on
characters nothing was tuned on. These runs bill the key; the fake
brain sweep skips these scenarios.

## Statuses

- `works`: every check held.
- `broken`: a crash, a stall, or a wrong state (a check of class `broken`).
- `missing`: something a player expects that she does not do yet (a check
  of class `missing`). These are feature gaps, not regressions.

## Scenarios

`scenarios.mjs`, in order: follow-walk, tp-near, tp-far, tp-far-cheats,
ride-away, player-death-far, nether-portal, follow-recall-portal,
follow-hit-mid-catchup, player-death-nether, goto-portal,
tp-cheats-airborne, stone-no-pickaxe,
stone-can-craft, stone-messy-bag, stone-full-bag, stone-pickaxe-given,
stone-pickaxe-in-chest, end-portal, dim-command, companion-death,
companion-death-keepinv, sleep-skip-night, sleep-monsters, deep-water,
lava-trench, hazards-misc, player-relog, world-settings, server-restart,
second-player, inventory-ops; model mode: model-stone-no-pickaxe,
model-sleep. Each has a one-line `what`. To add one, push an
object `{ id, what, timeoutMs?, run(ctx) }`; `ctx` (built in `makeCtx`) has
console commands (`cmd`, `cmds`, `gamerule`, `tp`), the player, the
companion probe (`probe()`: position, dimension, health, food, air,
inventory, held item, follow target), scripted turns (`order(say, calls)`,
`actionResult(name, since)`, `heard(re, since)`), waits (`waitFor`,
`waitNear`) and `check(label, ok, detail, 'broken'|'missing')`.

### Deep gameplay sequences (`scenarios-deep.mjs`)

Longer chains of real tool calls around what a survival player does, each
checked against the world afterwards: house-open-door, house-closed-door,
house-goto-inside, house-door-full-bag, house-no-shortcut, gate-stacked, door-toggle-text, autoeat-valuables, hostile-roster,
bed-nether, protected-dig-place, tool-breaks, mine-lava, mine-gravel, dig-gravel-stack,
build-player-in-spot, chest-edge, smelt-chain, first-night, craft-matrix,
minecart-follow, village-pets, chat-limits, farm-crops, pen-gate,
ladder-tower, bed-thunder, gather-near-house, creeper-build, dig-down-drop,
loose-terms, shelter-player-on-wall, shelter-shared-pit, shelter-too-little-dirt. They run with the rest (`--only <ids>` picks some) and cost
nothing. The house and pen builders at the top of the file are reusable.
Model mode adds `model-pet-and-limits` (the player's dog, fishing, trading):
it prints what she called and said, and the lines are read by hand.
