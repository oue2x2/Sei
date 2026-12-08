#!/usr/bin/env node
/**
 * Screenshots of the persona moderation popup (T643a, 261207), headless, no
 * Electron.
 *
 *   node scripts/persona-mod-shots.mjs [--out persona-mod-shots] [--size 1280x800]
 *                                      [--query '<extra params, e.g. lang=ru&theme=light>']
 *
 * Starts the renderer's Vite dev server and Chrome through playwright, opens
 * `?dashshot=personamod` and writes one PNG per shot:
 *   save          the editor's pre-save popup (Go back / I understand)
 *   save-noreason the same without a reason (no parenthetical)
 *   block         an interaction refused on cloud (I understand / Switch to local mode)
 *   block-minors  the block popup with the longest reason
 *   block-named-call       named (a group call), longest reason
 *   block-named-worldlink  named (WorldLink), no reason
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
const OUT = path.resolve(arg('out', 'persona-mod-shots'));
const [VW, VH] = arg('size', '1280x800').split('x').map(Number);
const QUERY = arg('query', '');
const PREFIX = arg('prefix', '');
const SHOTS = {
  save: 'part=save&reason=explicit',
  'save-noreason': 'part=save&reason=none',
  block: 'part=block&reason=non_consent',
  'block-minors': 'part=block&reason=minors',
  'block-named-call': `part=block&reason=minors&surface=call&name=${encodeURIComponent('Seraphina Moonwhisper')}`,
  'block-named-worldlink': `part=block&reason=none&surface=worldlink&name=${encodeURIComponent('Aria')}`,
};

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
  try {
    await vite.listen();
    const viteUrl = vite.resolvedUrls.local[0].replace(/\/$/, '');
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome' });
    const page = await browser.newPage({ viewport: { width: VW, height: VH }, deviceScaleFactor: 1 });
    page.on('pageerror', (e) => console.log(`[page error] ${e.message.slice(0, 300)}`));
    for (const [name, q] of Object.entries(SHOTS)) {
      await page.goto(`${viteUrl}/?dashshot=personamod&${q}${QUERY ? `&${QUERY}` : ''}`, { waitUntil: 'load' });
      await page.waitForSelector('[data-testid="persona-flagged-line"]', { timeout: 60_000 }).catch(() => console.log(`${name}: no popup`));
      await page.waitForTimeout(1200);
      const file = path.join(OUT, `${PREFIX}${name}.png`);
      await page.screenshot({ path: file });
      console.log(file);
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
