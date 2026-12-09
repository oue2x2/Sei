#!/usr/bin/env node
/**
 * Screenshots of the World NSFW label and its popover (261207), headless, no
 * Electron. Uses DevWorldShot's profile view (`?dashshot=screen&screen=worldprofile`)
 * with its `&nsfw=` / `&mine=` / `&appeal=` / `&nsfwpop=` params.
 *
 *   node scripts/nsfw-label-shots.mjs [--out nsfw-label-shots] [--size 1280x800]
 *
 * Shots, per language and theme in the matrix below:
 *   label-owner       the owner's own character page with the label
 *   label-viewer      someone else's companion (World Overview) with the label
 *   pop-owner         the popover for the owner: reason + "I believe there's a mistake"
 *   pop-viewer        the popover for anyone else: the reason only
 *   pop-owner-sent    the owner after pressing the button: "Appeal sent" + thanks line
 * CHROME_PATH overrides the browser (default /usr/bin/google-chrome).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { chromium } from 'playwright';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
};
const OUT = path.resolve(arg('out', 'nsfw-label-shots'));
const [VW, VH] = arg('size', '1280x800').split('x').map(Number);

const BASE = 'dashshot=screen&screen=worldprofile&who=Aria&delay=0';
const SHOTS = {
  'label-owner': { q: 'nsfw=explicit&mine=1' },
  'label-viewer': { q: 'nsfw=explicit' },
  'pop-owner': { q: 'nsfw=explicit&mine=1&nsfwpop=1', pop: true },
  'pop-viewer': { q: 'nsfw=non_consent&nsfwpop=1', pop: true },
  'pop-owner-sent': { q: 'nsfw=explicit&mine=1&nsfwpop=1', pop: true, click: true },
};
/** [lang, theme, shots] */
const MATRIX = [
  ['en', 'light', Object.keys(SHOTS)],
  ['en', 'dark', Object.keys(SHOTS)],
  ['ja', 'light', ['label-owner', 'label-viewer', 'pop-owner-sent']],
  ['ja', 'dark', ['label-owner', 'label-viewer', 'pop-viewer']],
  ['ru', 'light', ['label-owner', 'label-viewer', 'pop-viewer']],
  ['ru', 'dark', ['label-owner', 'label-viewer', 'pop-owner-sent']],
];

async function main() {
  fs.mkdirSync(OUT, { recursive: true, mode: 0o700 });
  const vite = await createServer({
    configFile: false,
    root: path.join(REPO, 'src/renderer'),
    plugins: [react()],
    resolve: { alias: { '@': path.join(REPO, 'src/renderer/src'), '@shared': path.join(REPO, 'src/shared') } },
    server: { host: '127.0.0.1', port: 0, fs: { strict: false } },
    logLevel: 'warn',
  });
  let browser;
  try {
    await vite.listen();
    const viteUrl = vite.resolvedUrls.local[0].replace(/\/$/, '');
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome' });
    const page = await browser.newPage({ viewport: { width: VW, height: VH }, deviceScaleFactor: 1 });
    page.on('pageerror', (e) => console.log(`[page error] ${e.message.slice(0, 300)}`));
    for (const [lang, theme, names] of MATRIX) {
      for (const name of names) {
        const shot = SHOTS[name];
        await page.goto(`${viteUrl}/?${BASE}&${shot.q}&lang=${lang}&theme=${theme}`, { waitUntil: 'load' });
        await page.waitForSelector('[data-nsfw="label"]', { timeout: 60_000 }).catch(() => console.log(`${name}: no label`));
        if (shot.pop) await page.waitForSelector('[data-nsfw="pop"]', { timeout: 10_000 }).catch(() => console.log(`${name}: no popover`));
        if (shot.click) {
          await page.click('[data-nsfw="appeal"]').catch(() => console.log(`${name}: no appeal button`));
          await page.waitForSelector('[data-nsfw="thanks"]', { timeout: 10_000 }).catch(() => console.log(`${name}: no thanks line`));
        }
        await page.waitForTimeout(900);
        const file = path.join(OUT, `${lang}-${theme}-${name}.png`);
        await page.screenshot({ path: file });
        fs.chmodSync(file, 0o600);
        console.log(file);
      }
    }
  } finally {
    await browser?.close().catch(() => {});
    await vite.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
