/**
 * scripts/backseat-qa/probe-hud.ts — where the HUD arm (hudSignal.ts) fires,
 * on a QA scenario's synthetic timeline or on a real video. No model calls.
 *
 *   npx tsx scripts/backseat-qa/probe-hud.ts scenario <scenarioId>
 *   npx tsx scripts/backseat-qa/probe-hud.ts video <file.mp4> [--from 0] [--dur 170]
 *
 * Scenario mode prints each fire next to the ground truth and lists the
 * scenario's events, so misses and false fires read off directly. Video mode
 * prints fires per minute and their times (check them against the footage).
 */
import { spawnSync } from 'node:child_process';
import sharp from 'sharp';
import { SCENARIOS, frameAt, truthAt } from './scenarios';
import { renderSvg } from './scenes';
import { createHudState, decideHud, hudReading, HUD_THUMB_W, HUD_THUMB_H } from '../../src/renderer/src/lib/backseat/hudSignal';

const argv = process.argv.slice(2);
const flag = (n: string, d?: string): string | undefined => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : d;
};
const FB = HUD_THUMB_W * HUD_THUMB_H * 4;

async function run(frames: (i: number) => Promise<Uint8ClampedArray | null>, n: number, label: (t: number) => string): Promise<number[]> {
  const st = createHudState();
  const fires: number[] = [];
  let maxScore = 0;
  for (let i = 0; i < n; i++) {
    const th = await frames(i);
    if (!th) break;
    const now = i * 100;
    const peek = hudReading(st, now, th);
    if (peek && peek.score > maxScore) maxScore = peek.score;
    const r = decideHud(st, now, th);
    if (r) {
      fires.push(now / 1000);
      console.log(`fire ${(now / 1000).toFixed(1)}s score ${r.score.toFixed(3)} bar ${r.bar.toFixed(3)} block ${r.block} frac ${r.fraction.toFixed(2)}  ${label(now / 1000)}`);
    }
  }
  console.log(`max score ${maxScore.toFixed(3)}`);
  return fires;
}

const mode = argv[0];
if (mode === 'scenario') {
  const sc = SCENARIOS.find((s) => s.id === argv[1]);
  if (!sc) throw new Error('no scenario');
  const n = Math.floor(sc.dur * 10);
  const fires = await run(
    async (i) =>
      new Uint8ClampedArray(
        await sharp(Buffer.from(renderSvg(frameAt(sc, i / 10), i / 10)))
          .resize(HUD_THUMB_W, HUD_THUMB_H, { fit: 'fill' })
          .ensureAlpha()
          .raw()
          .toBuffer(),
      ),
    n,
    (t) => truthAt(sc, t),
  );
  const changes = [...(sc.ovs ?? []).flatMap((o) => [[o.t0, `+${o.kind}`], [o.t1, `-${o.kind}`]] as Array<[number, string]>), ...sc.segs.map((g) => [g.t0, `scene ${g.scene}`] as [number, string])]
    .sort((a, b) => a[0] - b[0]);
  for (const [t, what] of changes) {
    const hit = fires.find((f) => f >= t && f <= t + 2.5);
    console.log(`  ${String(t).padStart(5)}s ${what.padEnd(16)} ${hit !== undefined ? `fired +${(hit - t).toFixed(1)}s` : '-'}`);
  }
} else if (mode === 'video') {
  const from = flag('from', '0')!;
  const dur = flag('dur', '170')!;
  const ff = spawnSync(
    'ffmpeg',
    ['-v', 'error', '-ss', from, '-t', dur, '-i', argv[1], '-vf', `fps=10,scale=${HUD_THUMB_W}:${HUD_THUMB_H}`, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'],
    { maxBuffer: 1 << 30 },
  );
  const buf = ff.stdout;
  const n = Math.floor(buf.length / FB);
  const fires = await run(async (i) => (i < n ? new Uint8ClampedArray(buf.buffer, buf.byteOffset + i * FB, FB) : null), n, () => '');
  console.log(`${fires.length} fires in ${(n / 10).toFixed(0)} s = ${((fires.length / n) * 600).toFixed(2)}/min`);
} else {
  console.log('usage: scenario <id> | video <file>');
}
