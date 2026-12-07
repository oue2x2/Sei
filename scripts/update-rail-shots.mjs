#!/usr/bin/env node
/**
 * Stills of the rail's "Update Sei" button (UpdateRailButton) in every state
 * and every theme, plus a contrast readout of its label and icon against the
 * gradient behind them (261207). Headless, no Electron, no IPC: the
 * ?dashshot=chatui harness stubs window.sei and sets the update store, so
 * nothing reaches analytics.
 *
 *   node scripts/update-rail-shots.mjs --out <dir> [--tag before|after] [--themes ice,midnight,acorn,mint]
 *
 * Writes, per theme T and state S (downloading, ready, hover, pressed, focus,
 * restarting):
 *   <tag>-T-S-rail.png   the rail's lower half with the button in place (2x)
 *   <tag>-T-S-close.png  a tight crop of the button (2x)
 *   <tag>-sheet.png      every close-up in one grid (rows = themes)
 * and prints the minimum contrast of the label and icon strokes over the
 * background right under them.
 * The periodic sheen sweep is paused before it enters, so shots are stable.
 * CHROME_PATH overrides the browser (default /usr/bin/google-chrome).
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { chromium } from 'playwright';
import sharp from 'sharp';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
};
const OUT = path.resolve(arg('out', 'update-rail-shots'));
const TAG = arg('tag', 'shot');
const THEMES = arg('themes', 'ice,midnight,acorn,mint').split(',');
const STATES = ['downloading', 'ready', 'hover', 'pressed', 'focus', 'restarting'];
const SIZE = { width: 1280, height: 800 };
const BTN = 'nav button[aria-label^="Update Sei"], nav button[aria-label^="Restarting"]';

/** WCAG relative luminance of an sRGB triple (0..255). */
function lum([r, g, b]) {
  const f = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
const contrast = (a, b) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

/**
 * Min contrast of `fg` over the background, only where the glyphs actually
 * draw (pixels that change when the content is hidden) inside `box`
 * (button-local CSS px). The 10% least-covered edge pixels are skipped as
 * antialiasing, so this is the contrast of the strokes, not of their halos.
 */
async function glyphContrast(withContent, bgOnly, scale, box, fg) {
  const a = await sharp(withContent).raw().toBuffer({ resolveWithObject: true });
  const b = await sharp(bgOnly).raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = b.info;
  const hits = [];
  for (let y = Math.floor(box.y * scale); y < Math.ceil((box.y + box.height) * scale); y++) {
    for (let x = Math.floor(box.x * scale); x < Math.ceil((box.x + box.width) * scale); x++) {
      if (x < 0 || y < 0 || x >= width || y >= height) continue;
      const i = (y * width + x) * channels;
      const bg = [b.data[i], b.data[i + 1], b.data[i + 2]];
      const px = [a.data[i], a.data[i + 1], a.data[i + 2]];
      const span = Math.max(...fg.map((c, k) => Math.abs(c - bg[k])));
      const moved = Math.max(...px.map((c, k) => Math.abs(c - bg[k])));
      if (span > 0) hits.push({ cover: moved / span, c: contrast(fg, bg) });
    }
  }
  const strokes = hits.filter((h) => h.cover > 0.5);
  if (strokes.length === 0) return NaN;
  return Math.min(...strokes.map((h) => h.c));
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const vite = await createServer({
    configFile: false,
    root: path.join(REPO, 'src/renderer'),
    plugins: [react()],
    resolve: { alias: { '@': path.join(REPO, 'src/renderer/src'), '@shared': path.join(REPO, 'src/shared') } },
    server: { host: '127.0.0.1', port: 0, fs: { strict: false } },
    logLevel: 'warn',
  });
  let browser;
  const closes = [];
  try {
    await vite.listen();
    const url = vite.resolvedUrls.local[0].replace(/\/$/, '');
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome' });
    const ctx = await browser.newContext({ viewport: SIZE, deviceScaleFactor: 2 });
    for (const theme of THEMES) {
      for (const state of STATES) {
        const page = await ctx.newPage();
        page.on('pageerror', (e) => console.error('pageerror', e.message));
        // Pin the theme: the app applies the configured one ('system') after
        // mount, so hold <html>'s data-theme / data-scheme on ours throughout.
        await page.addInitScript((t) => {
          const pin = () => {
            const h = document.documentElement;
            if (h.getAttribute('data-theme') !== t) h.setAttribute('data-theme', t);
            const sc = t === 'midnight' ? 'dark' : 'light';
            if (h.getAttribute('data-scheme') !== sc) h.setAttribute('data-scheme', sc);
          };
          const watch = () => {
            pin();
            new MutationObserver(pin).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-scheme'] });
          };
          if (document.documentElement) watch();
          else document.addEventListener('DOMContentLoaded', watch);
        }, theme);
        const update = state === 'downloading' || state === 'restarting' ? state : 'ready';
        await page.goto(`${url}/?dashshot=chatui&part=chat&update=${update}`, { waitUntil: 'load', timeout: 180_000 });
        // Hold the sheen sweep off-stage (its first frame sits outside the button).
        await page.addStyleTag({ content: '*, *::before, *::after { animation-play-state: paused !important; }' });
        const target = state === 'downloading' ? 'nav [role="progressbar"]' : BTN;
        await page.waitForSelector(target, { timeout: 30_000 });
        await page.mouse.move(700, 400);
        await page.waitForTimeout(700);
        const el = page.locator(target);
        const b = await el.boundingBox();
        if (state === 'hover' || state === 'pressed') {
          await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
          await page.waitForTimeout(600);
          if (state === 'pressed') await page.mouse.down();
          await page.waitForTimeout(250);
          // The rail tooltip floats over the content; keep it out of the crops.
        }
        if (state === 'focus') {
          await page.evaluate((sel) => document.querySelector(sel)?.focus({ focusVisible: true }), BTN);
          await page.keyboard.press('Shift');
          await page.waitForTimeout(250);
        }
        const rail = await page.locator('nav').first().boundingBox();
        const railClip = { x: 0, y: SIZE.height - 320, width: Math.round(rail.width) + 40, height: 320 };
        const close = { x: Math.max(0, b.x - 10), y: Math.max(0, b.y - 10), width: b.width + 20, height: Math.min(SIZE.height - (b.y - 10), b.height + 20) };
        const railFile = path.join(OUT, `${TAG}-${theme}-${state}-rail.png`);
        const closeFile = path.join(OUT, `${TAG}-${theme}-${state}-close.png`);
        await page.screenshot({ path: railFile, clip: railClip });
        await page.screenshot({ path: closeFile, clip: close });
        closes.push({ theme, state, file: closeFile });

        if (state !== 'downloading') {
          // Contrast: read the label/icon boxes and the text color, then hide
          // the content and sample the background under those boxes.
          const m = await page.evaluate((sel) => {
            const btn = document.querySelector(sel);
            const r = btn.getBoundingClientRect();
            const rel = (n) => {
              const q = n.getBoundingClientRect();
              return { x: q.x - r.x, y: q.y - r.y, width: q.width, height: q.height };
            };
            const [icon, label] = btn.children;
            const c = getComputedStyle(btn).color.match(/\d+/g).slice(0, 3).map(Number);
            return { icon: rel(icon), label: rel(label), color: c };
          }, BTN);
          const full = await page.screenshot({ clip: b });
          await page.addStyleTag({ content: `${BTN.split(',')[0]} > *, ${BTN.split(',')[1]} > * { visibility: hidden !important; }` });
          await page.waitForTimeout(100);
          const bg = await page.screenshot({ clip: b });
          const icon = await glyphContrast(full, bg, 2, m.icon, m.color);
          const label = await glyphContrast(full, bg, 2, m.label, m.color);
          console.log(`${TAG} ${theme.padEnd(8)} ${state.padEnd(10)} text rgb(${m.color}) min contrast: label ${label.toFixed(2)}  icon ${icon.toFixed(2)}`);
        }
        if (state === 'pressed') await page.mouse.up().catch(() => undefined);
        await page.close();
      }
    }
    await ctx.close();

    // One sheet of every close-up: a row per theme, a column per state.
    const metas = await Promise.all(closes.map((c) => sharp(c.file).metadata()));
    const cw = Math.max(...metas.map((m) => m.width)) + 16;
    const ch = Math.max(...metas.map((m) => m.height)) + 16;
    const composite = closes.map((c) => ({
      input: c.file,
      left: STATES.indexOf(c.state) * cw + 8,
      top: THEMES.indexOf(c.theme) * ch + 8,
    }));
    const sheet = path.join(OUT, `${TAG}-sheet.png`);
    await sharp({ create: { width: cw * STATES.length, height: ch * THEMES.length, channels: 3, background: '#808080' } })
      .composite(composite)
      .png()
      .toFile(sheet);
    console.log(sheet);
  } finally {
    await browser?.close();
    await vite.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
