# Velopack on Windows: release and incident runbook

Windows Sei moves from the NSIS installer + electron-updater to Velopack
starting with v0.7.0. macOS stays on electron-updater. Through v0.7.x both
exist side by side:

- the NSIS installer (`Sei-win-x64.exe`) is still the download on sei.gg and
  the electron-updater feed on GitHub Releases;
- every Windows release also carries Velopack files, mirrored to
  `https://dl.sei.gg/velopack/` (R2 bucket `sei-dl`, prefix `velopack`);
- NSIS installs move themselves to Velopack only when
  `migration.<channel>.json` says so (none do by default).

Channels: `win` (stable) and `beta`. Code: `src/main/velopack*.ts`,
`scripts/velopack-*.mjs`, `scripts/lib/velopack*.mjs`. Workflows:
`release.yml` (pack, verify, smoke), `mirror-release.yml` (R2),
`velopack-rollout.yml` (rollout and migration switches),
`velopack-update.yml` (the Windows CI scenarios).

## Before the first Velopack release (once)

1. **Get the workflows onto `main`.** `mirror-release.yml` (with its
   separate `velopack` job) and `velopack-rollout.yml` only exist on `dev` and
   this branch. GitHub only lets you dispatch a workflow it knows from the
   default branch, and `velopack-rollout.yml` has never run, so today the kill
   switch below cannot even be started. Cherry-pick to `main`:
   `.github/workflows/mirror-release.yml`, `.github/workflows/velopack-rollout.yml`,
   `scripts/velopack-mirror.mjs`, `scripts/velopack-rollout.mjs` and
   `scripts/lib/velopack{Feed,Mirror,Rollout,Store}.mjs` (both workflows
   check out their scripts from the ref they run on). Then confirm
   `gh workflow list` shows "Velopack rollout", and run one dry run of each:
   `gh workflow run velopack-rollout.yml -f channel=beta -f kind=migration -f percent=0`
   (dry_run defaults to true).
2. **Signing.** Set the `WIN_PUBLISHER_NAME` repo variable ONLY together with
   working Azure Trusted Signing (all `AZURE_*`). The build bakes it into the
   app as `SEI_WIN_PUBLISHER` (`electron.vite.config.ts`), and from then on
   that build refuses any Velopack package or migration Setup whose
   `Sei.exe`/`Squirrel.exe`/Setup is not Authenticode `Valid` and signed by
   that publisher (same rule as electron-updater: a plain name must equal the
   certificate CN, a DN must match every part it names). An unsigned build
   bakes nothing and skips the check. release.yml fails a signed build whose
   bundle lacks the publisher.

## Releasing

Follow the normal release steps in the workspace CLAUDE.md (bump, tag, watch
`release.yml`, publish the draft). What is different:

1. `release.yml` on Windows packs the app with vpk (`velopack` step), checks
   the Setup and each Full package's `Sei.exe` / `Squirrel.exe` signatures
   with the client's publisher rule (`velopack_verify`), installs the Setup on
   the runner and launches it once (`velopack_smoke`: Velopack boot + main
   window within 180 s). Only when all three pass do the Velopack files join
   the release. On a real release any of them failing is a warning, and the
   release ships WITHOUT Velopack files (NSIS keeps working); the job summary
   says so. Do not publish a release that should carry Velopack files when it
   does not: fix and re-tag.
2. **Asset count for "publish the draft".** Before Velopack the full draft
   had 18 assets (the partial duplicate about 10). Velopack adds per channel
   the Full package, a Delta package when the feed had an earlier version,
   the Setup (`Sei-win-Setup.exe` or `Sei-beta-Setup.exe`),
   `releases.<channel>.json` and `setup.<channel>.json`:
   - a beta: +4 (first Velopack beta, no delta) or +5, so 22 or 23;
   - a stable: the `win` channel's 4-5 plus the `beta` channel's 4-5 (unless
     beta is already at or past it), up to +10, so up to 28.
   The `Collect release assets` log prints "Velopack files: N" and the job
   summary carries the same line. Publish the draft whose count is 18 + N.
3. Publishing the release runs `mirror-release.yml`: the `mirror` job writes
   the electron-updater mirror (`updates/`), then the `velopack` job merges
   the Velopack files into `velopack/` (packages first, then the channel
   index, then `setup.<channel>.json`). Check that both jobs succeeded:
   `gh run list --workflow mirror-release.yml -L 3`.
4. **Re-dispatch a cancelled Velopack mirror.** The `velopack` job sits in a
   concurrency group shared with `velopack-rollout.yml`. GitHub keeps one
   running and ONE waiting run per group; a third one cancels the waiting
   one. So two publishes close together, or a rollout change during a
   mirror, can leave a release out of the Velopack feed (its `velopack` job
   shows "cancelled"). Re-run it:
   `gh workflow run mirror-release.yml -f tag=vX.Y.Z -f dry_run=false`
   (`velopack_only` defaults to true, so the electron-updater mirror is not
   touched; re-mirroring an older tag into `updates/` would roll that feed
   back). Every Velopack write is idempotent, so re-running is always safe.
5. **Staged rollout of an update.** Without a rollout file every Velopack
   install takes the new version. To stage it:
   `gh workflow run velopack-rollout.yml -f channel=win -f kind=update -f version=X.Y.Z -f percent=10 -f dry_run=false`,
   then raise the percent. Clients cache the file for 60 s. A client that
   cannot read the rollout file (network, 5xx, a file that is not a rule)
   holds the update for that check; a 404 means no rule (everyone). The
   GitHub fallback feed (used when `dl.sei.gg/velopack` itself fails) has no
   rule of its own: an update found there is offered only when dl.sei.gg
   answers for its rollout file.
6. **Migration (NSIS to Velopack).** Off until `migration.<channel>.json`
   exists:
   `gh workflow run velopack-rollout.yml -f channel=beta -f kind=migration -f percent=5 -f dry_run=false`.
   NSIS installs in the first N% of buckets download the newest
   `setup.<channel>.json` Setup, check its sha256 AND its signature, install
   it, and hand over. Three failed tries per epoch and an install stops
   trying; `-f epoch=<n+1>` gives them three more.
   Timing (261207, `velopackMigrationPolicy.ts`): the download starts 25 s
   after the window is up (2 min on a fresh install's first launch), into
   `%TEMP%\sei-migration-<sha>`, and a download cut short by a quit resumes
   (HTTP Range) on the next launch; a Setup downloaded in full is reused.
   Setup starts no earlier than 45 s after the window, at below-normal
   priority. Quitting Sei while Setup runs ends Setup with it; that counts as
   an interruption, not one of the three tries (up to 5 per epoch).
   Why an install did not migrate: `velopack_migration` phase `skipped`
   (reason, once per epoch) in analytics.
   Why a try failed: `velopack_migration` phase `failed` with `stage`
   (download, signature, setup). A signature failure also carries `sig_class`
   (261211), shape only: `rejected` (the check ran and said no: not Valid or
   another signer), or why it gave no verdict: `powershell_missing`,
   `spawn_error`, `timeout` (3 min), `exit_<code>` / `exit_signal`,
   `script_error` (the script threw inside, e.g. a policy blocks
   Get-AuthenticodeSignature), `empty_output`; plus `check_ms` and `ps_lang`
   (`FullLanguage`, `ConstrainedLanguage`, ...). `velopack_repair` failed
   and `update_failed` (class `signature`) carry the same fields. After a
   check with no verdict, or a Setup that timed out, the downloaded Setup is
   kept for the next try, which hashes and signature-checks it again before
   Setup starts; a `rejected` check or a Setup that exited with an error
   deletes it.
   ConstrainedLanguage hosts (AppLocker / WDAC) get a real verdict since
   261211: the script avoids everything CLM refuses (.NET calls,
   `[pscustomobject]`, Add-Type) and opens packages with Windows'
   `System32\tar.exe` there (one entry per folder; a missing tar, an entry
   listed twice or an odd name is `script_error`, i.e. fail closed). Before
   that every CLM check ended `exit_1`.
   Proposal, not built: if `sig_class` shows mostly `timeout` / `exit_1` /
   `script_error` with `ConstrainedLanguage`, replace the PowerShell call with
   a small signed native helper that calls WinVerifyTrust and
   CertGetNameString directly (no PowerShell host, no language mode, no
   script-blocking AV rules), keeping the same fail-closed verdict.

## Staged rollout (electron-updater)

This gates the NSIS Windows installs and every Mac, i.e. every 0.6.x client
(Velopack installs use step 5 above instead). electron-updater 6.8.3 reads
`stagingPercentage` from the release's `latest.yml` / `latest-mac.yml` and
offers the update only to devices whose bucket (from the UUID in
`<userData>/.updaterId`) is below that percent. No field = everyone, `0` =
nobody. `.github/workflows/rollout.yml` writes the field on the GitHub release
and on the mirror's flat `updates/*.yml` copies of the same version
(`scripts/set-staging.mjs`); every other byte of the ymls stays as built.
`dry_run` defaults to true: the first run of any change prints the before and
after values and the diff, untick it (`-f dry_run=false`) to write.

Default for a stable, 20 -> 50 -> 100:

1. After `release.yml`, delete the stray partial draft (rollout refuses a tag
   with two releases), then stage the DRAFT so no client ever sees it at
   100%: `gh workflow run rollout.yml -f tag=vX.Y.Z -f percent=20 -f dry_run=false`.
2. Publish the draft. `mirror-release.yml` copies the ymls, field included,
   to dl.sei.gg (it also keeps a same-version value the mirror already has).
   The run summary of each rollout run lists what both feeds now say.
3. After about a day with nothing bad in crash reports or support:
   `gh workflow run rollout.yml -f tag=vX.Y.Z -f percent=50 -f dry_run=false`.
4. Then everyone: `gh workflow run rollout.yml -f tag=vX.Y.Z -f action=promote -f dry_run=false`.

Notes:
- Prerelease tags are refused unless `-f force=true`: betas go to everyone.
- A device's bucket never changes, so raising the percent only adds devices.
- Not staged: new downloads from sei.gg, and Velopack installs.
- A stable publish also writes the mirror's `beta*.yml` names, and beta
  clients on GitHub read the stable's own `latest*.yml`, so beta-channel users
  below the stable are staged with it.
- `gh release upload --clobber` deletes the old asset before uploading the new
  one. A client that checks in that second finds no feed and reports no update.
- rollout.yml and mirror-release.yml run from `main` (dispatch and the
  `release: published` trigger both use the default branch). Keep
  `.github/workflows/rollout.yml`, `.github/workflows/mirror-release.yml`,
  `scripts/set-staging.mjs` and `scripts/lib/stagingYml.mjs` there in step
  with dev.

**Rollback = pause, then roll forward.** `gh workflow run rollout.yml -f tag=vX.Y.Z -f action=pause -f dry_run=false`
stops new installs taking the version (stagingPercentage 0) within one update
check. Installs that already have it, or already downloaded it for the next
quit, keep it: electron-updater does not downgrade. Ship the fix as the next
patch (X.Y.Z+1), staged or at 100%, and the bad installs update to it.

## The kill switch (three parts)

A bad version can reach users three ways, so stopping it takes three moves.
Do all three, in this order:

1. **Velopack update rollout to 0** (stops Velopack installs updating to it):
   `gh workflow run velopack-rollout.yml -f channel=<win|beta> -f kind=update -f version=X.Y.Z -f percent=0 -f dry_run=false`.
   For a stable, also do `channel=beta` if the stable went to beta too.
2. **electron-updater rollout to 0** (stops NSIS installs and Macs updating
   to it, on GitHub and the R2 mirror in one run):
   `gh workflow run rollout.yml -f tag=vX.Y.Z -f action=pause -f dry_run=false`
   (see "Staged rollout" above). If that cannot run, the old way: the GitHub
   release back to draft (`gh release edit vX.Y.Z --draft=true`, which also
   stops the GitHub fallback feed), and re-mirror the previous good tag into
   `updates/`
   (`gh workflow run mirror-release.yml -f tag=<previous> -f dry_run=false -f velopack_only=false`).
3. **Migration to 0** (stops NSIS installs migrating, because the migration
   always installs the newest `setup.<channel>.json`, which cannot move
   backwards):
   `gh workflow run velopack-rollout.yml -f channel=<win|beta> -f kind=migration -f percent=0 -f dry_run=false`.

Each takes effect within about a minute (client cache). Installs that already
took the version keep it.

The self-repair (below) follows step 1: it never installs a version whose
update rollout is 0 for the install, and falls back to an older Setup it has
seen that is still allowed (never below the running version).

## Rollback means roll forward

There is no downgrade. Velopack only moves forward, `setup.<channel>.json`
never moves backwards, and electron-updater does not downgrade either. To
undo a bad version: kill it (above), fix, ship X.Y.(Z+1), and open the
rollout for that. Installs on the bad version update to the fix like any
other update, provided the bad version can still start and check for
updates. If it cannot update, it repairs itself (below).

## A broken Velopack copy: Sei repairs itself

Since product call (261120) a Velopack install that cannot update reinstalls
itself from the newest full Setup, with no action from the user
(`src/main/velopackRepair.ts`, rules in `velopackRepairPolicy.ts`, the
runner in `velopackRepairRunner.ts`). It runs in normal mode and in safe mode.

**When.** State lives in `%APPDATA%\Sei\velopack-repair.json` (written and
fsynced like the boot guard's). Each launch counts at most one failure:

- `update-exe-missing` (Update.exe gone): decisive, the repair is due on that
  launch;
- `not-installed` (Velopack's module or `UpdateManager` throws on this
  layout; the error goes to the log);
- `check`, `download` failures, counted only when the feed answers (the
  releases file or the package), so offline or a broken feed never counts.
  Never counted either: errors on the network path (timeouts, DNS, connect,
  TLS, proxy, HTTP status), failures while the updater is on its GitHub
  fallback, and failures when the system proxy for the feed is not DIRECT
  (Velopack's HTTP client ignores the proxy that the probe follows). A
  reinstall cannot fix a network path;
- `stage-spawn`, `apply-spawn` (Update.exe would not start);
- `apply-no-effect`: Update.exe was started to apply a version and the next
  launch is still on the old one.

Three failing launches in a row make it due; a streak whose first failure
is older than 14 days starts over. A check that finds nothing, or an update
that lands, clears the count. A check that finds an update clears a `check`
streak, a finished download clears `check` and `download`; neither clears
an apply that did not take. A newer version reached by a normal update also
resets the attempts.

**What.** The repair reads `repair.<channel>.json`, `setup.<channel>.json` and
`rollout.<channel>.json`, picks the newest Setup the rollout allows for this
install (never below the running version, never a version whose rollout is
0 for this install's bucket), downloads it to `%TEMP%\sei-repair-<hex>`,
checks size and sha256, then Authenticode (fail closed), and hands off:

- **safe mode:** at once;
- **normal mode:** the "Update Sei" button installs it now, otherwise the
  next launch installs it before the app boots. If that Setup was downloaded
  for a missing Update.exe that is back by then (an antivirus restored it)
  and fewer than 3 launches failed, it is dropped instead.

The hand-off writes a small PowerShell runner and its `runner.json` (ASCII,
non-ASCII path characters escaped as `\uXXXX`, read as UTF-8 so user names
like `José` or `测试` survive Windows PowerShell 5.1) and quits. A safe-mode
hand-off asks for a normal start next, so a same-version repair does not
come back in safe mode. The runner waits for
Sei to exit, checks the sha256 again and runs
`Setup.exe --silent --installto %LOCALAPPDATA%\Sei --log <dir>\setup.log`.
Velopack's Setup stops anything running from that folder, renames it aside,
installs fresh, and deletes the old copy (or renames it back if the install
fails). It never touches `%APPDATA%\Sei`. The runner then starts the
repaired `current\Sei.exe` (without safe mode). The next launch reads the
result, keeps the old `packages\.betaId` (same rollout bucket) and reports.
The update progress window shows while Setup works.

**Guard rails.** At most 3 attempts per epoch; a launch that sees another
repair's runner alive (its pid running `powershell.exe`, within 20 minutes)
leaves at once, as a neutral exit for the boot guard; a failed attempt
releases the updater again and reruns a startup check it held. While a
repair is due or downloaded, the Velopack updater does not check or apply,
and electron-updater never takes over a broken Velopack copy. A due repair
that was already refused in this epoch (switched off, capped, held by the
rollout) does not hold the startup check. A runner that starts after Sei
gave up on it finds its `cancel` file (or no `runner.json`) and exits.
`%TEMP%\sei-repair-<hex>` folders older than a day that no hand-off points
at are removed at startup.

**Kill switch:** `repair.<channel>.json` (`{percent, epoch}`; a 404 means on
at 100%). Off for everyone:
`gh workflow run velopack-rollout.yml -f channel=<win|beta> -f kind=repair -f percent=0 -f dry_run=false`.
A Setup downloaded before the switch went off is dropped at the next launch
(the switch of the channel the decision read, also if the update channel
changed since).
Raising `epoch` gives every install 3 new attempts (after a fix to the
Setup or the repair itself).

**Analytics:** `velopack_repair` with `phase` = `triggered` (attempt,
trigger, streak, mode, to), `repaired` (attempt, recover_ms, trigger, mode,
same_version, from, to), `failed` (stage, class, attempt, mode), `held`
(reason: disabled, rollout-held, rollout-unreadable, no-target, low-disk,
unsupported-layout, ...), `gave_up` (attempts).

**What it cannot fix:** a Sei that crashes before `boot.ts` runs (the boot
guard and safe mode still start), an install outside `%LOCALAPPDATA%\Sei`
(`unsupported-layout`), no network or no reachable feed, a Setup that keeps
failing 3 times in an epoch, and a machine whose policy blocks PowerShell or
running a downloaded Setup (`runner-blocked`). For those, the manual way out:

1. **Install the newest NSIS build from sei.gg.** It writes its shortcuts
   over the Velopack ones and Sei retargets the taskbar pin. An NSIS build
   NEWER than the Velopack copy (`current\sq.version`) never hands off to it
   (`nsis-newer`), and the Velopack copy's cleanup never uninstalls an NSIS
   copy newer than itself (`keep-newer`). App data (`%APPDATA%\Sei`) is
   shared, so nothing is lost.
2. **Or uninstall the Velopack copy:** Settings > Apps > Installed apps >
   "Sei" > Uninstall (the Velopack entry; its folder is `%LOCALAPPDATA%\Sei`
   with `Update.exe` and `current\`). Then install NSIS from sei.gg.
   The uninstall removes that folder only (Sei registers no uninstall hook),
   so app data in `%APPDATA%\Sei` stays. Not yet run in CI.

Set migration to 0 first, or the NSIS copy may migrate again once its bucket
is sampled.

## CI that covers this

`velopack-update.yml` runs on pushes to `dev` and `feat/velopack-windows`
that touch the updater code (and on dispatch):

- **scenarios** (Velopack 0.6.90 to 0.6.91 on a clean runner): restart,
  restart-defender-off, restart-norec, restart-unstaged, rollback-swap1,
  rollback-swap2, launch-during-apply, quit, next-launch, low-disk, rollout,
  sig-reject, sig-accept, restart-spawn-fail, session-end, and the
  self-repair ones: repair-update-missing (and -safe), repair-update-corrupt,
  repair-packages-corrupt, repair-apply-fails (and -safe) (header of
  `scripts/velopack-ci/scenario.ps1`);
- **migrate** (a real older NSIS release to Velopack): peruser-default,
  peruser-custom, peruser-unicode (`C:\游戏\Sei 测试`), permachine,
  setup-killed, sig-reject, nsis-newer, update-exe-missing (a migrated
  copy whose Update.exe is deleted repairs itself instead of handing off to
  the root stub) (`scripts/velopack-ci/migrate.ps1`);
- **authenticode**: the client's signature check against signed, unsigned,
  tampered, someone-else-signed and decoy files and packages, in a folder and
  TEMP with Chinese characters, plus the real CI package as built and
  re-signed, all again under ConstrainedLanguage (`__PSLockdownPolicy=4`)
  (`scripts/velopack-ci/authenticode.ps1`).

- **e2e-signed** (dispatch only, 261126): the beta path on REAL signed
  releases with the real publisher check, nothing built:
  `gh workflow run velopack-update.yml --ref <branch> -f suite=e2e-signed -f e2e_base_tag=v0.7.0 -f e2e_from_tag=<beta N-1> -f e2e_target_tag=<beta N>`.
  NSIS install of the base, `advanced_updates` on, the NSIS update to
  `from` (variant nsis-update) or none (variant delta), migration to the
  `from` Velopack Setup at 100% from a local feed, a Velopack update to
  `target` (Full, or the release's own delta, which is built against the
  live feed's newest version at release time), then Update.exe deleted and a
  launch that must repair itself. github.com and dl.sei.gg are blocked on the
  runner so a publish during the run cannot interfere. Draft releases work
  (the job downloads by asset id). `result.json` and the step summary carry
  the timings (`scripts/velopack-ci/e2e-signed.ps1`).

- **mac-spike** (dispatch only, 261126, measures only): Velopack on macOS
  against two real signed mac releases on an Apple Silicon runner:
  `gh workflow run velopack-update.yml --ref <branch> -f suite=mac-spike -f e2e_base_tag=v0.7.0 -f e2e_target_tag=<newer tag>`.
  Today's Squirrel.Mac differential, unzip and code-sign check vs the vpk
  delta, UpdateMac's rebuild from it and its bundle swap (vpk packs unsigned
  there: no Developer ID on the runner).

Positive signature cases in the other jobs use a throwaway certificate
trusted only on the runner (`testsign.ps1`); e2e-signed covers the real
Azure certificate through the in-app check.

`release.yml` with `-f dry_run=true` runs the Windows leg unsigned, packs
against the live feed, smoke-launches it, and dry-runs the mirror (prints
every write, makes none).
