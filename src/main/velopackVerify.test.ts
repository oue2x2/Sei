/**
 * checkSigned's result for each way the PowerShell run can go (261211): a run
 * that gave no verdict is a rejection that says why (notRun, shape-only
 * class, duration); rows that came back are judged as before.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PowerShellRun } from './winPowerShell';

const h = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('./winPowerShell', () => ({ runPowerShellDetailed: h.run }));

const { checkSigned, signatureFailureProps } = await import('./velopackVerify');

const PUBLISHER = 'Sei Studio Inc.';
const SUBJECT = 'CN=Sei Studio Inc., O=Sei Studio Inc., C=US';
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const saved = { ci: process.env.SEI_VELOPACK_CI, pub: process.env.SEI_VELOPACK_CI_PUBLISHER };
let dir = '';
let file = '';

function run(over: Partial<PowerShellRun>): PowerShellRun {
  return { out: '', code: 0, timedOut: false, missing: false, spawnError: false, ms: 1234, ...over };
}

function rows(...r: object[]): string {
  return ['{"lang":"FullLanguage"}', ...r.map((x) => JSON.stringify(x))].join('\r\n');
}

beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  process.env.SEI_VELOPACK_CI = '1';
  process.env.SEI_VELOPACK_CI_PUBLISHER = PUBLISHER;
  dir = mkdtempSync(path.join(os.tmpdir(), 'sei-verify-test-'));
  file = path.join(dir, 'setup.exe');
  writeFileSync(file, 'x');
  h.run.mockReset();
});

afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  if (saved.ci === undefined) delete process.env.SEI_VELOPACK_CI;
  else process.env.SEI_VELOPACK_CI = saved.ci;
  if (saved.pub === undefined) delete process.env.SEI_VELOPACK_CI_PUBLISHER;
  else process.env.SEI_VELOPACK_CI_PUBLISHER = saved.pub;
  rmSync(dir, { recursive: true, force: true });
});

describe('checkSigned: a check that gave no verdict', () => {
  it.each([
    [run({ out: null, code: null, missing: true, ms: 0 }), 'powershell_missing', undefined],
    [run({ out: null, code: null, spawnError: true, ms: 3 }), 'spawn_error', 3],
    [run({ out: '', code: null, timedOut: true, ms: 180_000 }), 'timeout', 180_000],
    [run({ out: '', code: 1, ms: 4100 }), 'exit_1', 4100],
    [run({ out: '{"lang":"FullLanguage"}', code: 0, ms: 900 }), 'empty_output', 900],
  ])('%#: fails closed with class %s', async (r, cls, ms) => {
    h.run.mockResolvedValue(r);
    const res = await checkSigned([file]);
    expect(res).toMatchObject({ ok: false, notRun: cls, reason: `the signature check did not run (${cls})` });
    expect(signatureFailureProps(res)).toEqual({ sig_class: cls, check_ms: ms, ps_lang: r.out?.includes('lang') ? 'FullLanguage' : undefined });
  });

  it('a script error keeps the message out of the reason (it can hold a user path)', async () => {
    h.run.mockResolvedValue(
      run({ out: `{"lang":"ConstrainedLanguage"}\n${JSON.stringify({ error: 'Cannot open C:\\Users\\someone\\x' })}` }),
    );
    const res = await checkSigned([file]);
    expect(res).toMatchObject({ ok: false, notRun: 'script_error', lang: 'ConstrainedLanguage' });
    if (res.ok) throw new Error('unreachable');
    expect(res.reason).not.toContain('someone');
    expect(JSON.stringify(signatureFailureProps(res))).not.toContain('someone');
    expect(res.detail).toContain('someone'); // for the local log only
  });
});

describe('checkSigned: a check that ran', () => {
  it('passes a Valid file from the publisher, with its duration', async () => {
    h.run.mockResolvedValue(run({ out: rows({ name: 'file0', status: 'Valid', subject: SUBJECT }), ms: 2500 }));
    expect(await checkSigned([file])).toEqual({ ok: true, checkMs: 2500 });
  });

  it('a definite rejection has no notRun (the caller deletes the file)', async () => {
    for (const row of [
      { name: 'file0', status: 'NotSigned', subject: '' },
      { name: 'file0', status: 'HashMismatch', subject: SUBJECT },
      { name: 'file0', status: 'Valid', subject: 'CN=Someone Else' },
    ]) {
      h.run.mockResolvedValue(run({ out: rows(row) }));
      const res = await checkSigned([file]);
      expect(res.ok).toBe(false);
      expect(res).not.toHaveProperty('notRun');
      expect(signatureFailureProps(res)).toMatchObject({ sig_class: 'rejected', check_ms: 1234 });
    }
  });

  it('a missing file is rejected without starting PowerShell', async () => {
    const res = await checkSigned([path.join(dir, 'gone.exe')]);
    expect(res).toEqual({ ok: false, reason: 'gone.exe is missing' });
    expect(h.run).not.toHaveBeenCalled();
  });
});
