#!/usr/bin/env node
/**
 * Screenshots of the email + code login (261206), headless, no Electron.
 *
 *   node scripts/email-login-shots.mjs [--out email-login-shots] [--prefix name-]
 *                                      [--shots authchoice,authchoice-code,...]
 *                                      [--scheme dark|light] [--size 1280x800]
 *
 * Same machinery as playtime-shots.mjs: the renderer's Vite dev server and
 * Chrome through playwright, on the `?dashshot=authchoice|signinmodal|onboard`
 * harnesses, and `?dashshot=screen&modal=signin` for SignInModal over the
 * app (devHarnessStubs.ts answers the email-login IPC: code 000000 is
 * wrong, anything else is a new address, which shows the birthday + Terms
 * step). Each shot walks the real UI there: type the address, Continue, type
 * the code. Everything it starts is closed before it exits. CHROME_PATH
 * overrides the browser (default /usr/bin/google-chrome).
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
const OUT = path.resolve(arg('out', 'email-login-shots'));
const [VW, VH] = arg('size', '1280x800').split('x').map(Number);
const PREFIX = arg('prefix', '');
const SCHEME = arg('scheme', 'dark');

/** name -> [harness query, steps] */
const SHOTS = {
  authchoice: ['dashshot=authchoice', []],
  'authchoice-code': ['dashshot=authchoice', ['email']],
  'authchoice-wrong': ['dashshot=authchoice', ['email', 'wrong']],
  'authchoice-profile': ['dashshot=authchoice', ['email', 'code']],
  'authchoice-busy': ['dashshot=authchoice&email=busy', ['email']],
  signinmodal: ['dashshot=signinmodal', []],
  'signinmodal-code': ['dashshot=signinmodal', ['email']],
  'signinmodal-profile': ['dashshot=signinmodal', ['email', 'code']],
  onboard: ['dashshot=onboard&signin=1', []],
  'onboard-code': ['dashshot=onboard&signin=1', ['email']],
  'onboard-profile': ['dashshot=onboard&signin=1', ['email', 'code']],
  'authchoice-code-ru': ['dashshot=authchoice&lang=ru', ['email']],
  'signinmodal-profile-zh': ['dashshot=signinmodal&lang=zh', ['email', 'code']],
  'onboard-code-ja': ['dashshot=onboard&signin=1&lang=ja', ['email']],
  // 261207: SignInModal is the same light blue card, over the app (Home).
  'app-signin': ['dashshot=screen&modal=signin', []],
  'app-signin-code': ['dashshot=screen&modal=signin', ['email']],
  'app-signin-profile': ['dashshot=screen&modal=signin', ['email', 'code']],
  'app-signin-framing': ['dashshot=screen&modal=signin&framing=share%20this%20companion', []],
  'app-signin-code-ja': ['dashshot=screen&modal=signin&lang=ja', ['email']],
  'app-signin-chatgpt-code': ['dashshot=screen&modal=signin', ['chatgpt']],
};
const names = arg('shots', Object.keys(SHOTS).join(',')).split(',');

async function step(page, s) {
  if (s === 'email') {
    const field = page.locator('input[type="email"], input[aria-label="Email"], input[aria-label="邮箱"], input[aria-label="メールアドレス"], input[placeholder="you@example.com"]').first();
    await field.click();
    await field.fill('player@example.com');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(900);
  } else if (s === 'chatgpt') {
    await page.getByRole('button', { name: /ChatGPT/ }).first().click();
    await page.waitForTimeout(1200);
  } else if (s === 'code' || s === 'wrong') {
    await page.keyboard.type(s === 'wrong' ? '000000' : '123456', { delay: 30 });
    await page.waitForTimeout(900);
  }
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
    const ctx = await browser.newContext({ viewport: { width: VW, height: VH }, deviceScaleFactor: 1, colorScheme: SCHEME });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.log(`[page error] ${e.message.slice(0, 300)}`));
    for (const name of names) {
      const shot = SHOTS[name];
      if (!shot) {
        console.log(`unknown shot ${name}`);
        continue;
      }
      const [q, steps] = shot;
      await page.goto(`${viteUrl}/?${q}`, { waitUntil: 'load' });
      await page.waitForTimeout(2500);
      for (const s of steps) await step(page, s).catch((e) => console.log(`${name}: step ${s} failed: ${e.message.slice(0, 160)}`));
      await page.mouse.move(0, 0);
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
  process.exit(1);
});
