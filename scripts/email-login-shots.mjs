#!/usr/bin/env node
/**
 * Screenshots of the email + code login (261206), headless, no Electron.
 *
 *   node scripts/email-login-shots.mjs [--out email-login-shots] [--prefix name-]
 *                                      [--shots onboard,onboard-code,...]
 *                                      [--scheme dark|light] [--size 1280x800]
 *
 * Same machinery as playtime-shots.mjs: the renderer's Vite dev server and
 * Chrome through playwright, on the `?dashshot=signinmodal|onboard`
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
  signinmodal: ['dashshot=signinmodal', []],
  'signinmodal-code': ['dashshot=signinmodal', ['email']],
  'signinmodal-profile': ['dashshot=signinmodal', ['email', 'code']],
  onboard: ['dashshot=onboard&signin=1', []],
  'onboard-code': ['dashshot=onboard&signin=1', ['email']],
  'onboard-profile': ['dashshot=onboard&signin=1', ['email', 'code']],
  'signinmodal-profile-zh': ['dashshot=signinmodal&lang=zh', ['email', 'code']],
  'onboard-code-ja': ['dashshot=onboard&signin=1&lang=ja', ['email']],
  // 261207: SignInModal is the same light blue card, over the app (Home).
  'app-signin': ['dashshot=screen&modal=signin', []],
  'app-signin-code': ['dashshot=screen&modal=signin', ['email']],
  'app-signin-profile': ['dashshot=screen&modal=signin', ['email', 'code']],
  'app-signin-framing': ['dashshot=screen&modal=signin&framing=share%20this%20companion', []],
  'app-signin-code-ja': ['dashshot=screen&modal=signin&lang=ja', ['email']],
  'app-signin-chatgpt-code': ['dashshot=screen&modal=signin', ['chatgpt']],
  // 261206: the code step with a code part-typed (cell 4 active).
  'onboard-code-3': ['dashshot=onboard&signin=1', ['email', 'digits3']],
  // Not a picture: walks the code field by keyboard and paste and prints where
  // focus and value end up after each move (the "never click a box" check).
  'code-probe': ['dashshot=onboard&signin=1', ['email', 'probe']],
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
  } else if (s === 'digits3') {
    await page.keyboard.type('123', { delay: 30 });
    await page.waitForTimeout(300);
  } else if (s === 'probe') {
    await probe(page);
  } else if (s === 'code' || s === 'wrong') {
    await page.keyboard.type(s === 'wrong' ? '000000' : '123456', { delay: 30 });
    await page.waitForTimeout(900);
  }
}

/** Focused cell (1-based, from its aria-label) and the digits in the row. */
async function fieldState(page) {
  return page.evaluate(() => {
    const cells = [...document.querySelectorAll('[role="group"] input')];
    const at = cells.indexOf(document.activeElement);
    return { focus: at === -1 ? null : at + 1, value: cells.map((c) => c.value || '_').join('') };
  });
}

async function probe(page) {
  const log = async (what) => console.log(`probe: ${what.padEnd(34)} ${JSON.stringify(await fieldState(page))}`);
  const cell = (n) => page.locator('[role="group"] input').nth(n - 1);
  const paste = (text) =>
    page.evaluate((t) => {
      const dt = new DataTransfer();
      dt.setData('text', t);
      document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, text);
  await log('autofocus');
  for (const d of '123') await page.keyboard.press(d);
  await log('typed 1 2 3');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await log('ArrowLeft x2');
  await page.keyboard.press('9');
  await log('typed 9 over the filled cell');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await log('ArrowRight x2 (stops at next empty)');
  await page.keyboard.press('Backspace');
  await log('Backspace on empty cell 4');
  await cell(6).click();
  await log('clicked empty cell 6');
  await cell(1).click();
  await log('clicked filled cell 1');
  await page.keyboard.press('7');
  await log('typed 7 over cell 1');
  await cell(2).click();
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await log('cleared');
  await paste('000-000');
  await log('pasted "000-000" (wrong code)');
  await page.waitForTimeout(1200);
  await log('after the wrong code is refused');
  await page.keyboard.press('4');
  await log('typed 4 straight away');
  await page.keyboard.press('Backspace');
  await paste('987 654');
  await log('pasted "987 654"');
  await page.waitForTimeout(1200);
  await log('after auto-submit (new account)');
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
