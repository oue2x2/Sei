#!/usr/bin/env bash
# scripts/backseat-qa/run-matrix.sh — prep and run a list of QA runs, 3 at a time.
# Each line of the list file: <scenarioId> <character> <seed> [extra replay flags]
# usage: run-matrix.sh <workDir> <listFile> <charactersDir>
set -u
W="$1"; LIST="$2"; CHARS="$3"
cd "$(dirname "$0")/../.."
mkdir -p "$W/prep" "$W/runs"
cut -d' ' -f1 "$LIST" | sort -u | xargs -P 3 -I{} sh -c \
  "[ -f '$W/prep/{}/meta.json' ] || timeout 600 npx tsx scripts/backseat-qa/replay.ts prep {} '$W/prep/{}' 2>&1 | tail -1"
one() {
  W="$1"; CHARS="$2"; shift 2
  id="$1"; ch="$2"; seed="$3"; shift 3
  tag=""; [ "$#" -gt 0 ] && tag=".$(echo "$*" | tr -d ' -' )"
  out="$W/runs/$id.$ch.s$seed$tag"
  [ -f "$out/lines.json" ] && { echo "skip $out"; return; }
  env -u POSTHOG_KEY -u POSTHOG_HOST timeout 400 systemd-run --user --scope -q -p MemoryMax=1500M \
    npx tsx scripts/backseat-qa/replay.ts run "$id" "$W/prep/$id" "$out" --persona "$CHARS/$ch.json" --seed "$seed" "$@" 2>&1 | tail -1
}
export -f one
grep -v '^#' "$LIST" | grep . | xargs -P 3 -L 1 bash -c 'one "$0" "$1" ${@:2}' "$W" "$CHARS"
