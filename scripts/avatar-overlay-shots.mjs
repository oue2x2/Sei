#!/usr/bin/env node
/**
 * Screenshots of the avatar overlay window (261207, T641): the WorldLink
 * companion floating on top (`?overlay=1`, CallOverlay) as a figure tile, in
 * view mode, hovered (its buttons) and in edit mode ("Back to the room").
 * Headless, no Electron: `window.sei` is a stub that records the overlay's
 * callbacks, and the harness pushes the state main would push.
 *
 *   node scripts/avatar-overlay-shots.mjs [--out avatar-overlay-shots] [--portrait <png>]
 *                                         [--size 300] [--width 200] [--lang en] [--call 1]
 *
 * The page is transparent (omitBackground), so a shot can be composited onto
 * a desktop or room shot. --size / --width are the tile height and width (the
 * window is the tile plus PAD_X 14 each side and PAD_TOP 16, as in
 * main/callOverlay.ts). Everything it starts is closed before it exits.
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
const OUT = path.resolve(arg('out', 'avatar-overlay-shots'));
const PORTRAIT = path.resolve(arg('portrait', path.join(REPO, 'vendor/skin-gen/examples/sui-input.png')));
const SIZE = Number(arg('size', '300'));
const WIDTH = Number(arg('width', '200'));
const LANG = arg('lang', 'en');
const ON_CALL = arg('call', '1') === '1';
const PAD_X = 14;
const PAD_TOP = 16;

/** Stubs window.sei: on* store the callback (window.__seiOn[name]), the rest resolve undefined. */
function stubSei() {
  window.__seiOn = {};
  window.sei = new Proxy(
    {},
    {
      get(_t, key) {
        if (typeof key !== 'string') return undefined;
        if (key.startsWith('on')) {
          return (cb) => {
            window.__seiOn[key] = cb;
            return () => {};
          };
        }
        return () => Promise.resolve(undefined);
      },
    },
  );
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
  try {
    await vite.listen();
    const viteUrl = vite.resolvedUrls.local[0].replace(/\/$/, '');
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome' });
    const page = await browser.newPage({
      viewport: { width: WIDTH + PAD_X * 2, height: SIZE + PAD_TOP },
      deviceScaleFactor: 1,
    });
    page.on('pageerror', (e) => console.log(`[page error] ${e.message}`));
    await page.addInitScript(stubSei);
    await page.goto(`${viteUrl}/?overlay=1`, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof window.__seiOn?.onVoiceOverlayState === 'function', null, { timeout: 30000 });
    const state = {
      enabled: true,
      participants: [
        { id: '0b9e7a62-3c1f-4d7e-9a55-2f4c8d1e6b10', name: 'Sui', portrait: `${viteUrl}/@fs${PORTRAIT}`, speaking: false, figure: 'sei' },
      ],
      onCall: ON_CALL,
      lang: LANG,
      // The tile size main lays the window out for: the stage reads it from the window.
    };
    await page.evaluate((s) => window.__seiOn.onVoiceOverlayState(s), state);
    await page.waitForTimeout(2500);
    const shot = async (name) => {
      const file = path.join(OUT, `${name}.png`);
      await page.screenshot({ path: file, omitBackground: true });
      console.log(file);
    };
    await shot('overlay-view');
    await page.mouse.move(WIDTH + PAD_X - 10, SIZE - 20);
    await page.waitForTimeout(400);
    await shot('overlay-hover');
    const edit = page.locator('button[aria-label="Edit"], button[aria-pressed]').first();
    await edit.click();
    await page.waitForTimeout(400);
    await shot('overlay-edit');
    await page.close();
  } finally {
    await browser?.close().catch(() => {});
    await vite.close().catch(() => {});
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
