# Companion quality evals (Minecraft)

The harness plays the real bot code against a local Minecraft server and has a
model judge label every response. Entry points:

| script | what |
|---|---|
| `scorecard.mjs` | The scorecard: action micro-benchmarks (`bench/micro.mjs`), scripted conversations (`bench/convo.mjs`, judged by `bench/convoJudge.mjs`), free play with an LLM player (`run.mjs` + `scenarios.mjs`, judged by `judge.mjs`). 95% intervals, one quality index, `--compare <refA> <refB>` for paired deltas. Header comment lists every flag. |
| `chars/pick.mjs` | Picks N random user-made characters (read only) into a private set dir outside the repo, and keeps the ledger of which characters each run or fix used. |
| `chars/brief.mjs` | Writes and caches a short brief per character from its card: how it should talk and act in a session. |
| `persona/` | Persona eval: one turn per situation through the real prompt assembly, no Minecraft server. |
| `pass*-probe.mjs`, `*-repro.mjs` | One-off probes and direct-mode repros from earlier quality passes. |

## Characters: verify fixes on characters they were not tuned on

A fix tuned on one or two cards tends to overfit them. So scripted
conversations and free play rotate over random user-made characters, and a
fix counts only if it holds on characters it never saw.

1. **Pick.** `--chars random:N` picks N characters that are not official, have
   a real card, are spread over temperaments, and (with `--exclude-ledger`)
   were not tuned on and not used in the last 14 days. The set is one per day
   by default (`--seed` for another), and both arms of a `--compare` play the
   same character in the same slot, so the comparison stays paired.
2. **Brief.** Each character first gets a brief written from its card by a
   cheap model (register, energy, line length, quirk intensity, how it treats
   the player, what would not sound like it), cached next to the card.
3. **Judge.** Both judges are character-neutral: they name the character and
   grade voice against that character's card and brief. Failed actions,
   ignored orders and false claims count as off for every character.
4. **Report.** `summary.md` has a per-character table next to the total, and a
   compare shows per-character deltas. Read every character's row: a fix that
   helps one card and hurts another is not done.

Modes:

- `--chars random:3` rotating characters (the default in the private wrapper
  script used on the eval box). Use it for fix verification and the regular
  scorecard.
- `--chars fixed` every session on the anchor card (`QE_CHARACTER`, default
  Sui). Keeps the historical index series comparable and is what `--char-b`
  card edits need. The default when `scorecard.mjs` is run directly.

The action micro-benchmarks always use the anchor card: they read success from
the server, direct mode has no LLM, and fixed benchmarks keep the index's
benchmark parts comparable from run to run.

Workflow for a fix:

```bash
# once: record the characters you looked at while writing the fix
node scripts/quality-eval/chars/pick.mjs --mark-tune <set dir | id,id> --label passNN
# verify on held-out characters
node scripts/quality-eval/scorecard.mjs --compare <base sha> <fix sha> --chars random:3 --exclude-ledger --suites convo
```

Character rows, briefs and transcripts are user content. They stay in the
private eval dir (mode 700, files 600) and the run's output dir, never in this
repo, an issue, or anything public. The picker only ever runs SELECT queries.
