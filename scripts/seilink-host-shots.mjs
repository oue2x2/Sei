#!/usr/bin/env node
/**
 * Screenshots of SeiLink M4 (261104): the wallpaper page with its dock and
 * speech bubble, the move-in sheet and the companion menu; 261107 the "Open on
 * login" setup step (`?seilinkflow=1&phase=login`, DevFirstRoomFlow) and its
 * Settings row.
 * Headless, no Electron.
 *
 *   node scripts/seilink-host-shots.mjs [--packs resources/seilink-packs] [--preset cozy]
 *                                       [--out seilink-host-shots] [--shots a,b,...]
 *                                       [--portrait <png>] [--name <her name>]
 *                                       [--facepacks <dir> --facepack-id <an-...>]
 *                                       [--portraits <dir or a.png,b.jpg,...>]
 *                                       [--cutouts <dir>]
 *
 * With --portraits (261116), every host shot is taken once per portrait (no
 * face set, so the cut-out path), written as <portrait basename>-<shot>.png:
 * a gallery of how uploaded images look in the room. With --cutouts (261118),
 * a portrait whose basename has a <dir>/<basename>.png there gets that PNG as
 * her cloud cut-out (anima no_pack + cutout, `&cutout=`), as the app would
 * after the bake: the room shows it instead of cutting the picture itself.
 *
 * With --facepacks (a dir holding <facepack-id>/facepack.json, e.g. an anima
 * client's <userData>/anima/packs), the `host-crossfade` shot is a sequence:
 * her portrait first, then her face set "arrives" 1.5 s after the room first
 * draws (an avatar-manifest push, like the anima client's) and RoomAvatar
 * crossfades to it. `host-expression` / `host-expression-surprised` (261105,
 * also --facepacks) show her face for a line: before, while the bubble is up,
 * and back to neutral after (data-avatar-face is printed with each frame).
 *
 * Starts the renderer's Vite dev server on its own, a CORS static server for
 * <packs>, and Chrome through playwright. Wallpaper shots open
 * `?seilinkhost=1&pack=<url>` (DevHostPreview, a fake host bridge); app shots
 * open `?dashshot=screen` (DevScreenShot) with `&seilink=` and `&modal=movein`.
 * Everything it starts is closed before it exits. CHROME_PATH overrides the
 * browser (default /usr/bin/google-chrome).
 */
import http from 'node:http';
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
const PACKS = path.resolve(arg('packs', path.join(REPO, 'resources/seilink-packs')));
const PRESET = arg('preset', 'cozy');
const OUT = path.resolve(arg('out', 'seilink-host-shots'));

const LINE = 'oh hey. I was just rearranging the shelf again, it never looks right';
const LINE_HAPPY = 'haha you found me. I was just rearranging the shelf again';
const LINE_SURPRISED = 'wait, really?? you moved the lamp?';
const LINE_JA = 'あ、おかえり。棚の並べ方、まだしっくりこないんだよね';
// 261105 (T335): her reaction after an edit (pink curtains, the plant moved left); a line from the live probe.
const REACT_STATE = JSON.stringify({
  slots: { curtains: { id: 'linen_curtains', tint: '#e070a0' } },
  items: [{ id: 'monstera', x: 250, y: 1320 }, { id: 'cushion', x: 1500, y: 1300 }],
});
const LINE_REACT = "pink curtains?? ok that's a bold choice and i'm kind of into it";

/**
 * name -> { kind: 'host' | 'app', q: query, size?, wait?, act? }.
 * Host shots: day reads as the light room, night as the dark one.
 */
const SHOTS = {
  'host-day': { kind: 'host', q: 'time=day' },
  'host-day-line': { kind: 'host', q: `time=day&line=${encodeURIComponent(LINE)}` },
  'host-night-line': { kind: 'host', q: `time=night&line=${encodeURIComponent(LINE)}` },
  'host-night-confirm': { kind: 'host', q: 'time=night&confirm=1' },
  'host-day-deafen-caption': { kind: 'host', q: 'time=day&press=deafen' },
  'host-night-deafened-caption': { kind: 'host', q: 'time=night&deafened=1&press=deafen' },
  'host-dusk-edit-caption': { kind: 'host', q: 'time=dusk&press=edit' },
  // 261120: pin on top. Pressing pin (she leaves the room), pinned (room without her, pin lit), unpinning.
  'host-day-pin-caption': { kind: 'host', q: 'time=day&press=pin', seq: [400, 1200, 2000, 2800] },
  'host-day-pinned': { kind: 'host', q: 'time=day&pinned=1' },
  // 261207: the dock awake (pointer over it), pin off and on.
  'dock-pin-off': { kind: 'host', q: 'time=day&hover=1' },
  'dock-pin-on': { kind: 'host', q: 'time=day&hover=1&pinned=1' },
  'dock-pin-on-night': { kind: 'host', q: 'time=night&hover=1&pinned=1' },
  'host-day-unpin-caption': { kind: 'host', q: 'time=day&pinned=1&press=pin', seq: [400, 1200, 2000, 2800] },
  'host-ru-pin-caption': { kind: 'host', q: 'time=day&lang=ru&press=pin', seq: [2000] },
  'host-ja-confirm-line': { kind: 'host', q: `time=day&lang=ja&confirm=1&line=${encodeURIComponent(LINE_JA)}` },
  'host-react-line': { kind: 'host', q: `time=day&state=${encodeURIComponent(REACT_STATE)}&line=${encodeURIComponent(LINE_REACT)}` },
  'host-taskbar0-line': { kind: 'host', q: `time=day&taskbar=0&line=${encodeURIComponent(LINE)}`, size: { width: 1000, height: 800 } },
  'movein-light': { kind: 'app', q: 'screen=home&modal=movein&theme=light', act: 'thumb' },
  // 261206 (T631): the display picker before a launch (fake displays, DEV_FAKE_DISPLAYS).
  'display-dark': { kind: 'app', q: 'screen=home&modal=display&displays=2&theme=dark', act: 'none' },
  'display-light': { kind: 'app', q: 'screen=home&modal=display&displays=2&theme=light', act: 'none' },
  'display3-remembered-dark': { kind: 'app', q: 'screen=home&modal=display&displays=3&remembered=102&theme=dark', act: 'none' },
  'display3-ru-light': { kind: 'app', q: 'screen=home&modal=display&displays=3&theme=light&lang=ru', act: 'none' },
  'movein-dark': { kind: 'app', q: 'screen=home&modal=movein&theme=dark', act: 'thumb' },
  'movein-swap-dark': { kind: 'app', q: 'screen=home&modal=movein&swap=1&theme=dark', act: 'thumb' },
  'movein-ru-light': { kind: 'app', q: 'screen=home&modal=movein&theme=light&lang=ru', act: 'thumb' },
  // 261116: WORLDLINK_UPLOADED_LOOKS kept her uploaded look out (one line, Move in off).
  'movein-look-light': { kind: 'app', q: 'screen=home&modal=movein&theme=light&look=busy_background&name=Aria', act: 'thumb' },
  'movein-look-dark': { kind: 'app', q: 'screen=home&modal=movein&theme=dark&look=uploaded&name=Aria', act: 'thumb' },
  // 261118: a custom uploaded picture: the custom-image line, Move in on.
  'movein-custom-light': { kind: 'app', q: 'screen=home&modal=movein&theme=light&custom=1&name=Aria', act: 'thumb' },
  'movein-custom-dark': { kind: 'app', q: 'screen=home&modal=movein&theme=dark&custom=1&name=Aria', act: 'thumb' },
  'movein-custom-ja-light': { kind: 'app', q: 'screen=home&modal=movein&theme=light&custom=1&name=Aria&lang=ja', act: 'thumb' },
  // 261107: "Open on login": the step after the guided room setup's Done (the room's own tone: day = light
  // glass, night = dark), its macOS approval and refusal lines, and the Settings > Appearance row.
  'setup-login-light': { kind: 'flow', q: 'phase=login&time=day', act: 'login-step' },
  'setup-login-dark': { kind: 'flow', q: 'phase=login&time=night', scheme: 'dark', act: 'login-step' },
  'setup-login-ja-light': { kind: 'flow', q: 'phase=login&time=day&lang=ja', act: 'login-step' },
  'setup-login-ru-dark': { kind: 'flow', q: 'phase=login&time=night&lang=ru', scheme: 'dark', act: 'login-step' },
  'setup-login-approval-dark': { kind: 'flow', q: 'phase=login&time=night&loginitem=approval', scheme: 'dark', act: 'login-turn-on' },
  'setup-login-failed-light': { kind: 'flow', q: 'phase=login&time=day&loginitem=fail', act: 'login-turn-on' },
  'settings-login-light': { kind: 'app', q: 'screen=settings&seilink=on&loginitem=on&theme=light', act: 'login-row' },
  'settings-login-dark': { kind: 'app', q: 'screen=settings&seilink=on&loginitem=on&theme=dark', act: 'login-row' },
  'settings-login-approval-dark': { kind: 'app', q: 'screen=settings&seilink=on&loginitem=approval&theme=dark', act: 'login-row' },
  // 261207 (T641): Float on top: the Settings > Appearance row, and the pin on the call bar (off, and lit while she floats).
  'settings-float-light': { kind: 'app', q: 'screen=settings&seilink=on&movedin=1&float=calls&theme=light', act: 'float-row' },
  'settings-float-dark': { kind: 'app', q: 'screen=settings&seilink=on&movedin=1&float=always&theme=dark', act: 'float-row' },
  'settings-float-ru-light': { kind: 'app', q: 'screen=settings&seilink=on&movedin=1&float=calls&theme=light&lang=ru', act: 'float-row' },
  'call-pin-off-dark': { kind: 'app', q: 'screen=call&seilink=on&movedin=1&float=off&theme=dark', act: 'none' },
  'call-pin-on-light': { kind: 'app', q: 'screen=call&seilink=on&movedin=1&float=calls&theme=light', act: 'none' },
  'character-menu-dark': { kind: 'app', q: 'screen=character&seilink=on&theme=dark', act: 'menu' },
  'character-menu-light': { kind: 'app', q: 'screen=character&seilink=on&theme=light', act: 'menu' },
  // 261105: her face for a line (needs --facepacks): neutral, the line's face while the bubble is up, neutral again.
  'host-expression': { kind: 'host', q: `time=day&lineat=6000&line=${encodeURIComponent(LINE_HAPPY)}`, seq: [4000, 6500, 8000, 14000] },
  'host-expression-surprised': { kind: 'host', q: `time=dusk&lineat=6000&line=${encodeURIComponent(LINE_SURPRISED)}`, seq: [4000, 6500] },
  'host-crossfade': { kind: 'host', q: 'time=day', seq: [1200, 1700, 1900, 2100, 2300, 2500, 2800, 3200, 4500] },
};
const FACEPACKS = arg('facepacks', null) ? path.resolve(arg('facepacks')) : null;
const FACEPACK_ID = arg('facepack-id', null);
const PORTRAIT = arg('portrait', null) ? path.resolve(arg('portrait')) : null;
const NAME = arg('name', null);
const CUTOUTS = arg('cutouts', null) ? path.resolve(arg('cutouts')) : null;
const PORTRAITS = (() => {
  const v = arg('portraits', null);
  if (!v) return null;
  const abs = path.resolve(v);
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
    return fs.readdirSync(abs).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).sort().map((f) => path.join(abs, f));
  }
  return v.split(',').map((f) => path.resolve(f));
})();
const names = arg('shots', Object.keys(SHOTS).filter((n) => !['host-crossfade', 'host-expression', 'host-expression-surprised'].includes(n) || FACEPACKS).join(',')).split(',');

function packServer(root) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const p = path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
      const headers = { 'Access-Control-Allow-Origin': '*' };
      if (!p.startsWith(root + path.sep)) {
        res.writeHead(403, headers);
        return res.end();
      }
      fs.readFile(p, (err, buf) => {
        if (err) {
          res.writeHead(404, headers);
          return res.end();
        }
        const type = p.endsWith('.json') ? 'application/json' : p.endsWith('.webp') ? 'image/webp' : p.endsWith('.jpg') ? 'image/jpeg' : 'image/png';
        res.writeHead(200, { ...headers, 'Content-Type': type });
        res.end(buf);
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

async function act(page, what) {
  if (what === 'none') {
    /* nothing */
  } else if (what === 'thumb') {
    await page.waitForSelector('img', { timeout: 15_000 }).catch(() => console.log('  no thumbnail'));
    await page.waitForTimeout(800);
  } else if (what === 'login-row') {
    const row = page.locator('[role="switch"][aria-label="Open on login"]').first();
    await row.scrollIntoViewIfNeeded({ timeout: 10_000 }).catch(() => console.log('  no open-at-login row'));
    await page.evaluate(() => {
      const el = document.querySelector('[role="switch"][aria-label="Open on login"]');
      el?.scrollIntoView({ block: 'center' });
    });
    await page.waitForTimeout(400);
  } else if (what === 'login-step' || what === 'login-turn-on') {
    await page.waitForSelector('[data-setup-step="login"]', { timeout: 30_000 }).catch(() => console.log('  no login step'));
    if (what === 'login-turn-on') {
      // The hot button (last in the step's footer), whatever the language.
      await page.locator('[data-setup-step="login"] footer button').last().click({ timeout: 10_000 });
      await page.waitForSelector('[data-setup-step="login"] [role="status"]', { timeout: 10_000 }).catch(() => console.log('  no login note'));
    }
    await page.waitForTimeout(900);
  } else if (what === 'float-row') {
    await page.waitForSelector('[data-testid="settings-float-on-top"]', { timeout: 15_000 }).catch(() => console.log('  no float row'));
    await page.evaluate(() => document.querySelector('[data-testid="settings-float-on-top"]')?.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(400);
  } else if (what === 'menu') {
    const gear = page.getByRole('button', { name: 'Companion settings', exact: true }).first();
    await gear.click({ timeout: 10_000 }).catch(() => console.log('  no gear menu button'));
    await page.waitForTimeout(400);
  }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const packs = await packServer(PACKS);
  const faces = FACEPACKS ? await packServer(FACEPACKS) : null;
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
    const packUrl = `http://127.0.0.1:${packs.address().port}/${PRESET}/`;
    const runs = PORTRAITS ?? [PORTRAIT ?? `${REPO}/vendor/skin-gen/examples/sui-input.png`];
    const extra =
      (NAME ? `&name=${encodeURIComponent(NAME)}` : '') +
      (faces && FACEPACK_ID
        ? `&facepacks=${encodeURIComponent(`http://127.0.0.1:${faces.address().port}/`)}&facepackid=${encodeURIComponent(FACEPACK_ID)}&facepackat=1500`
        : '');
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome' });
    for (const file of runs) {
    const portrait = `${viteUrl}/@fs${file}`;
    const prefix = PORTRAITS ? `${path.basename(file).replace(/\.[^.]+$/, '')}-` : '';
    const cutFile = CUTOUTS ? path.join(CUTOUTS, `${path.basename(file).replace(/\.[^.]+$/, '')}.png`) : null;
    const cutQ = cutFile && fs.existsSync(cutFile) ? `&cutout=${encodeURIComponent(`${viteUrl}/@fs${cutFile}`)}` : '';
    for (const name of names) {
      const shot = SHOTS[name];
      if (!shot) {
        console.log(`unknown shot ${name}`);
        continue;
      }
      const page = await browser.newPage({ viewport: shot.size ?? { width: 1280, height: 720 }, deviceScaleFactor: 1, colorScheme: shot.scheme ?? 'light' });
      page.on('console', (m) => {
        if (m.type() === 'error') console.log(`  [page error] ${m.text().slice(0, 240)}`);
      });
      page.on('pageerror', (e) => console.log(`  [page error] ${e.message.slice(0, 300)}`));
      page.on('response', (r) => {
        if (r.status() >= 400) console.log(`  [${r.status()}] ${r.url().slice(0, 200)}`);
      });
      const url =
        shot.kind === 'host'
          ? `${viteUrl}/?seilinkhost=1&pack=${encodeURIComponent(packUrl)}&portrait=${encodeURIComponent(portrait)}${extra}${cutQ}&${shot.q}`
          : shot.kind === 'flow'
            ? `${viteUrl}/?seilinkflow=1&pack=${encodeURIComponent(packUrl)}&portrait=${encodeURIComponent(portrait)}&name=${encodeURIComponent(NAME ?? 'Sui')}&${shot.q}`
            : `${viteUrl}/?dashshot=screen&pack=${encodeURIComponent(packUrl)}&${shot.q}`;
      await page.goto(url, { waitUntil: 'load' });
      if (shot.seq) {
        // Timed from the room's first frame; the face set lands 1.5 s after it (facepackat).
        await page.waitForSelector('[data-room-ready="1"]', { timeout: 60_000 }).catch(() => console.log(`  ${name}: room never reported ready`));
        const t0 = Date.now();
        for (const at of shot.seq) {
          await page.waitForTimeout(Math.max(0, at - (Date.now() - t0)));
          const file = path.join(OUT, `${prefix}${name}-${String(at).padStart(5, '0')}.png`);
          await page.screenshot({ path: file });
          const face = await page.evaluate(() => document.querySelector('[data-avatar-face]')?.getAttribute('data-avatar-face') ?? '-');
          console.log(`${file} face=${face}`);
        }
        await page.close();
        continue;
      }
      if (shot.kind === 'host') {
        await page.waitForSelector('[data-room-ready="1"]', { timeout: 60_000 }).catch(() => console.log(`  ${name}: room never reported ready`));
        // The fake bridge shows the line at 1.8 s and presses at 2.6 s.
        await page.waitForTimeout(3200);
      } else {
        await page.waitForTimeout(1500);
        await act(page, shot.act);
      }
      const out = path.join(OUT, `${prefix}${name}.png`);
      await page.screenshot({ path: out });
      const cut = await page.evaluate(() => document.querySelector('[data-cutout]')?.getAttribute('data-cutout') ?? '-');
      console.log(`${out} cutout=${cut}`);
      await page.close();
    }
    }
  } finally {
    await browser?.close().catch(() => {});
    await vite.close().catch(() => {});
    packs.close();
    faces?.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
