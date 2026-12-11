#!/usr/bin/env node
/**
 * Screenshots of the chat composer's attachments and "Read replies aloud"
 * toggle (T630), headless, no Electron.
 *
 *   node scripts/chat-media-shots.mjs [--out chat-media-shots] [--size 1280x800]
 *                                     [--shots idle,chips,...] [--query 'theme=light&lang=ja']
 *
 * Starts the renderer's Vite dev server and Chrome through playwright, opens
 * the `?dashshot=screen&screen=chat` harness (DevScreenShot) and writes one
 * PNG per shot:
 *   idle       the composer at rest: paperclip, input, speaker (off)
 *   on         read aloud on, with its quiet failure notice
 *   chips      an image and a text file picked through the real file input
 *              (real downscale + thumbnail), plus a typed line
 *   reject     a picked .zip: the inline rejection line
 *   novision   a model that cannot see images: the image is refused
 *   drop       the drop overlay while files are dragged over the chat
 *   bubbles    a sent message carrying an image and a file
 * CHROME_PATH overrides the browser (default /usr/bin/google-chrome).
 */
import fs from 'node:fs';
import os from 'node:os';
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
const OUT = path.resolve(arg('out', 'chat-media-shots'));
const [VW, VH] = arg('size', '1280x800').split('x').map(Number);
const QUERY = arg('query', '');
const ALL = ['idle', 'on', 'chips', 'reject', 'novision', 'drop', 'bubbles'];
const names = arg('shots', ALL.join(',')).split(',');

/** A real PNG to pick: a 2400x1600 gradient, drawn by the page itself. */
async function fixtures(page) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-media-'));
  const png = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 2400;
    c.height = 1600;
    const g = c.getContext('2d');
    const grad = g.createLinearGradient(0, 0, 2400, 1600);
    grad.addColorStop(0, '#3a7bd5');
    grad.addColorStop(1, '#f4d03f');
    g.fillStyle = grad;
    g.fillRect(0, 0, 2400, 1600);
    g.fillStyle = '#ffffff';
    g.font = 'bold 220px sans-serif';
    g.fillText('base', 700, 900);
    return c.toDataURL('image/png').split(',')[1];
  });
  const files = {
    png: path.join(dir, 'base-screenshot.png'),
    md: path.join(dir, 'roof-plan.md'),
    zip: path.join(dir, 'world-backup.zip'),
  };
  fs.writeFileSync(files.png, Buffer.from(png, 'base64'));
  fs.writeFileSync(files.md, '# Roof\n\n- spruce planks, 3 stacks\n- west side first\n');
  fs.writeFileSync(files.zip, Buffer.from('PK\u0003\u0004not really a zip'));
  return { dir, files };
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
  let fx;
  try {
    await vite.listen();
    const viteUrl = vite.resolvedUrls.local[0].replace(/\/$/, '');
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome' });
    const page = await browser.newPage({ viewport: { width: VW, height: VH }, deviceScaleFactor: 1 });
    page.on('console', (m) => {
      if (m.type() === 'error') console.log(`[page ${m.type()}] ${m.text().slice(0, 240)}`);
    });
    page.on('pageerror', (e) => console.log(`[page error] ${e.message.slice(0, 300)}`));
    const open = async (extra) => {
      await page.goto(`${viteUrl}/?dashshot=screen&screen=chat${extra ? `&${extra}` : ''}${QUERY ? `&${QUERY}` : ''}`, {
        waitUntil: 'load',
      });
      await page.waitForSelector('[data-chat-composer] textarea', { timeout: 60_000 });
      await page.waitForTimeout(1500);
    };
    const pick = async (paths) => {
      await page.setInputFiles('[data-chat-composer] input[type=file]', paths);
      await page.waitForTimeout(1200);
    };
    for (const name of names) {
      if (!ALL.includes(name)) {
        console.log(`unknown shot ${name}`);
        continue;
      }
      if (name === 'idle') await open('');
      if (name === 'on') await open('readaloud=1&readaloudnotice=1');
      if (name === 'chips' || name === 'reject' || name === 'novision') {
        await open(name === 'novision' ? 'novision=1' : '');
        fx ??= await fixtures(page);
        if (name === 'chips') {
          await pick([fx.files.png, fx.files.md]);
          await page.fill('[data-chat-composer] textarea', 'here is the base, roof plan attached');
        }
        if (name === 'reject') await pick([fx.files.zip]);
        if (name === 'novision') {
          await page.hover('[data-chat-composer] button[aria-label="Attach files"]').catch(() => {});
          await pick([fx.files.png, fx.files.md]);
        }
      }
      if (name === 'drop') {
        await open('');
        // A synthetic dragover with Files, as the OS sends while dragging in.
        await page.evaluate(() => {
          const target = document.querySelector('[data-chat-composer]')?.parentElement;
          const dt = new DataTransfer();
          dt.items.add(new File(['x'], 'a.png', { type: 'image/png' }));
          target?.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
        });
        await page.waitForTimeout(400);
      }
      if (name === 'bubbles') await open('attach=1');
      await page.mouse.move(0, 0);
      const file = path.join(OUT, `${name}.png`);
      await page.screenshot({ path: file });
      console.log(file);
    }
  } finally {
    await browser?.close().catch(() => {});
    await vite.close().catch(() => {});
    if (fx) fs.rmSync(fx.dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
