import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  AUTHENTICODE_SCRIPT,
  authenticodeEnv,
  parseDn,
  parseSignatureRows,
  publisherMatches,
  signatureCheckClass,
  signatureLanguageMode,
  signatureVerdict,
  type SignatureRow,
} from './velopackSignature';

const SUBJECT = 'CN=Sei Studio Inc., O=Sei Studio Inc., L=San Francisco, S=California, C=US';

function row(over: Partial<SignatureRow>): SignatureRow {
  return { name: 'file0', status: 'Valid', subject: SUBJECT, ...over };
}

describe('publisherMatches (electron-updater rule)', () => {
  it('a plain name must equal the CN exactly', () => {
    expect(publisherMatches(SUBJECT, 'Sei Studio Inc.')).toBe(true);
    expect(publisherMatches(SUBJECT, 'Sei Studio')).toBe(false);
    expect(publisherMatches(SUBJECT, 'sei studio inc.')).toBe(false);
    expect(publisherMatches('CN=Evil, O=Sei Studio Inc.', 'Sei Studio Inc.')).toBe(false);
    // the old release.yml substring check would have passed this one
    expect(publisherMatches('CN=Not Sei Studio Inc., C=US', 'Sei Studio Inc.')).toBe(false);
  });

  it('a DN must match every part it names', () => {
    expect(publisherMatches(SUBJECT, 'CN=Sei Studio Inc., O=Sei Studio Inc., C=US')).toBe(true);
    expect(publisherMatches(SUBJECT, 'CN=Sei Studio Inc., C=JP')).toBe(false);
    expect(publisherMatches('CN="Sei, Inc.", C=US', 'CN="Sei, Inc."')).toBe(true);
  });

  it('nothing matches an empty publisher or an unsigned file', () => {
    expect(publisherMatches(SUBJECT, '')).toBe(false);
    expect(publisherMatches('', 'Sei Studio Inc.')).toBe(false);
  });

  it('parses quoted, escaped and spaced DNs like builder-util-runtime', () => {
    const dn = parseDn('CN = "Sei, Inc." ,  O=Sei\\2C Studio, C=US');
    expect(dn.get('CN')).toBe('Sei, Inc.');
    expect(dn.get('O')).toBe('Sei, Studio');
    expect(dn.get('C')).toBe('US');
    expect(parseDn('Sei Studio').size).toBe(0);
  });
});

describe('parseSignatureRows', () => {
  it('reads one JSON row per file and ignores noise', () => {
    const out = [
      'WARNING: something',
      JSON.stringify({ name: 'file0', status: 'Valid', subject: SUBJECT }),
      JSON.stringify({ name: 'Sei.exe', status: 'NotSigned', subject: '' }),
      '{broken',
    ].join('\r\n');
    expect(parseSignatureRows(out)).toEqual([
      { name: 'file0', status: 'Valid', subject: SUBJECT },
      { name: 'Sei.exe', status: 'NotSigned', subject: '' },
    ]);
  });

  it('throws when the script did not run or reported an error', () => {
    expect(() => parseSignatureRows(null)).toThrow(/did not run/);
    expect(() => parseSignatureRows(JSON.stringify({ error: 'zip is corrupt' }))).toThrow(/zip is corrupt/);
  });
});

describe('signatureVerdict', () => {
  const pub = 'Sei Studio Inc.';
  const pkgRows = [row({ name: 'Sei.exe' }), row({ name: 'Squirrel.exe' })];

  it('passes a Setup and a package signed by the publisher', () => {
    expect(signatureVerdict([row({})], pub, { files: 1, package: false })).toEqual({ ok: true });
    expect(signatureVerdict(pkgRows, pub, { files: 0, package: true })).toEqual({ ok: true });
    expect(signatureVerdict([row({}), ...pkgRows], pub, { files: 1, package: true })).toEqual({ ok: true });
  });

  it('rejects unsigned, tampered or foreign-signed files', () => {
    expect(signatureVerdict([row({ status: 'NotSigned', subject: '' })], pub, { files: 1, package: false }).ok).toBe(false);
    expect(signatureVerdict([row({ status: 'HashMismatch' })], pub, { files: 1, package: false }).ok).toBe(false);
    expect(signatureVerdict([row({ subject: 'CN=Someone Else' })], pub, { files: 1, package: false }).ok).toBe(false);
    expect(signatureVerdict([pkgRows[0], row({ name: 'Squirrel.exe', status: 'UnknownError' })], pub, { files: 0, package: true }).ok).toBe(false);
  });

  it('rejects a package missing Sei.exe or Squirrel.exe, and a missing file row', () => {
    expect(signatureVerdict([pkgRows[0]], pub, { files: 0, package: true })).toEqual({ ok: false, reason: 'the package has no Squirrel.exe' });
    expect(signatureVerdict([], pub, { files: 1, package: false }).ok).toBe(false);
    expect(signatureVerdict([], pub, { files: 0, package: false }).ok).toBe(false);
  });
});

describe('AUTHENTICODE_SCRIPT', () => {
  it('takes its inputs from the environment, never from pasted text', () => {
    expect(AUTHENTICODE_SCRIPT).toContain('$env:SEI_SIG_FILES');
    expect(AUTHENTICODE_SCRIPT).toContain('$env:SEI_SIG_PACKAGE');
    expect(AUTHENTICODE_SCRIPT).toContain('-LiteralPath');
    expect(authenticodeEnv(['C:\\游戏\\Sei 测试\\a.exe', 'b.exe'], 'p.nupkg')).toEqual({
      SEI_SIG_FILES: 'C:\\游戏\\Sei 测试\\a.exe\nb.exe',
      SEI_SIG_PACKAGE: 'p.nupkg',
    });
    expect(authenticodeEnv([])).toEqual({ SEI_SIG_FILES: '', SEI_SIG_PACKAGE: '' });
  });
});

describe('AUTHENTICODE_SCRIPT under a locked-down host (261211)', () => {
  const lines = AUTHENTICODE_SCRIPT.split('\n').map((l) => l.trim());
  const outerTry = lines.indexOf('try {');
  const outerCatch = lines.indexOf('} catch {');

  it('sets the output encoding only inside the try, guarded by its own catch', () => {
    // A ConstrainedLanguage host refuses static property sets; above the try
    // that killed the script (exit 1, no output) before the check ran.
    const enc = lines.findIndex((l) => l.includes('[Console]::OutputEncoding'));
    expect(outerTry).toBeGreaterThan(-1);
    expect(enc).toBeGreaterThan(outerTry);
    expect(enc).toBeLessThan(outerCatch);
    expect(lines[enc]).toMatch(/^try \{ \[Console\]::OutputEncoding = .* \} catch \{ \}$/);
    // Nothing but the two setup lines runs before the try.
    expect(lines.slice(0, outerTry).filter(Boolean)).toEqual(["$ErrorActionPreference = 'Stop'", '$tmp = $null']);
  });

  it('still fails closed: errors stay terminating and the check itself is not swallowed', () => {
    expect(lines[lines.findIndex(Boolean)]).toBe("$ErrorActionPreference = 'Stop'");
    const sig = lines.findIndex((l) => l.includes('Get-AuthenticodeSignature'));
    expect(sig).toBeGreaterThan(outerTry);
    expect(sig).toBeLessThan(outerCatch);
    expect(lines[sig]).not.toMatch(/SilentlyContinue|catch/);
    // The only other catch reports the failure as {"error": ...}, which parses as a rejection.
    expect(lines[outerCatch + 1]).toContain('error = ');
    expect(AUTHENTICODE_SCRIPT.match(/catch \{/g)).toHaveLength(2);
  });

  it('reports its language mode first', () => {
    expect(lines[outerTry + 2]).toBe(`'{"lang":"' + [string]$ExecutionContext.SessionState.LanguageMode + '"}'`);
  });
});

describe('AUTHENTICODE_SCRIPT under ConstrainedLanguage (261211, second pass)', () => {
  const lines = AUTHENTICODE_SCRIPT.split('\n').map((l) => l.trim());
  const fullStart = lines.findIndex((l) => l.includes("-eq 'FullLanguage'"));
  const clmStart = lines.indexOf('} elseif ($env:SEI_SIG_PACKAGE) {');

  it('never casts to [pscustomobject], which CLM refuses (rows and the error line used it)', () => {
    expect(AUTHENTICODE_SCRIPT).not.toMatch(/pscustomobject/i);
  });

  it('keeps .NET calls and Add-Type inside the FullLanguage-only package branch', () => {
    expect(fullStart).toBeGreaterThan(-1);
    expect(clmStart).toBeGreaterThan(fullStart);
    lines.forEach((l, i) => {
      if (i > fullStart && i < clmStart) return;
      if (l.startsWith('try { [Console]::OutputEncoding')) return; // optional, guarded
      expect(l).not.toMatch(/::|Add-Type|New-Object/);
    });
  });
});

// A real run of the script in PowerShell 7's ConstrainedLanguage, with
// Get-AuthenticodeSignature stubbed (it is Windows-only) and bsdtar standing
// in for Windows' tar.exe. Skipped where either is missing; the Windows CI
// job (authenticode.ps1) runs the real thing under __PSLockdownPolicy.
const PWSH = process.env.SEI_TEST_PWSH || 'pwsh';
const BSDTAR = ['/usr/bin/bsdtar', '/opt/homebrew/bin/bsdtar', '/usr/local/bin/bsdtar'].find((p) => {
  try {
    execFileSync(p, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
});
const hasPwsh = process.platform !== 'win32' && spawnSync(PWSH, ['-NoProfile', '-Command', 'exit 0']).status === 0;

describe.skipIf(!hasPwsh || !BSDTAR)('AUTHENTICODE_SCRIPT run in emulated ConstrainedLanguage', { timeout: 60_000 }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sei-clm-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'root', 'System32'), { recursive: true });
  if (BSDTAR) symlinkSync(BSDTAR, path.join(dir, 'root', 'System32', 'tar.exe'));
  const temp = path.join(dir, 'temp 临时');
  mkdirSync(temp);
  const stub = [
    "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'",
    'function Get-AuthenticodeSignature([string]$LiteralPath) {',
    '  $c = Get-Content -LiteralPath $LiteralPath -Raw',
    "  if ($c -eq 'SIGNED') { @{ Status = 'Valid'; SignerCertificate = @{ Subject = 'CN=Sei' } } }",
    "  else { @{ Status = 'NotSigned'; SignerCertificate = $null } }",
    '}',
  ].join('\n');
  const script = path.join(dir, 'check.ps1');
  writeFileSync(script, `${stub}\n${AUTHENTICODE_SCRIPT}`);

  function pkg(name: string, entries: Record<string, string>): string {
    const src = path.join(dir, `src-${name}`);
    for (const [k, v] of Object.entries(entries)) {
      mkdirSync(path.dirname(path.join(src, k)), { recursive: true });
      writeFileSync(path.join(src, k), v);
    }
    const out = path.join(dir, `${name}.nupkg`);
    execFileSync(BSDTAR as string, ['--format', 'zip', '-cf', out, '-C', src, ...Object.keys(entries)]);
    return out;
  }
  function run(files: string[], packagePath?: string): string {
    const r = spawnSync(PWSH, ['-NoProfile', '-NonInteractive', '-File', script], {
      env: { ...process.env, ...authenticodeEnv(files, packagePath), SystemRoot: path.join(dir, 'root'), TMP: temp, TEMP: temp },
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(r.status).toBe(0);
    return r.stdout;
  }

  it('checks plain files and reports the language mode', () => {
    writeFileSync(path.join(dir, 'a.exe'), 'SIGNED');
    const out = run([path.join(dir, 'a.exe')]);
    expect(signatureLanguageMode(out)).toBe('ConstrainedLanguage');
    expect(parseSignatureRows(out)).toEqual([{ name: 'file0', status: 'Valid', subject: 'CN=Sei' }]);
  });

  it('a missing file is an error row (no verdict), not an exit 1', () => {
    const out = run([path.join(dir, 'nope.exe')]);
    expect(signatureCheckClass({ out, code: 0, timedOut: false, missing: false, spawnError: false })).toBe('script_error');
  });

  it('opens a package with tar: every Sei.exe / Squirrel.exe is checked, temp is cleaned', () => {
    const good = pkg('good', { 'lib/app/Sei.exe': 'SIGNED', 'lib/app/Squirrel.exe': 'SIGNED', 'lib/app/x.dll': 'x' });
    const rows = parseSignatureRows(run([], good));
    expect(signatureVerdict(rows, 'Sei', { files: 0, package: true })).toEqual({ ok: true });
    expect(rows.map((r) => r.name)).toEqual(['Sei.exe', 'Squirrel.exe']);
    const decoy = pkg('decoy', { 'lib/app/Sei.exe': 'UNSIGNED', 'lib/app/extra/Sei.exe': 'SIGNED', 'lib/app/Squirrel.exe': 'SIGNED' });
    const drows = parseSignatureRows(run([], decoy));
    expect(drows).toHaveLength(3);
    expect(signatureVerdict(drows, 'Sei', { files: 0, package: true }).ok).toBe(false);
    expect(readdirSync(temp)).toEqual([]);
  });

  it('refuses entry names it cannot extract exactly, and non-zips', () => {
    const wild = pkg('wild', { 'lib/a*p/Sei.exe': 'SIGNED', 'lib/app/Squirrel.exe': 'SIGNED' });
    expect(() => parseSignatureRows(run([], wild))).toThrow(/unexpected package entry name/);
    writeFileSync(path.join(dir, 'not.nupkg'), 'hello');
    expect(() => parseSignatureRows(run([], path.join(dir, 'not.nupkg')))).toThrow(/tar could not list/);
    expect(readdirSync(temp)).toEqual([]);
  });
});

describe('signatureCheckClass', () => {
  const ran = { out: '', code: 0, timedOut: false, missing: false, spawnError: false };
  const good = ['{"lang":"FullLanguage"}', JSON.stringify({ name: 'file0', status: 'Valid', subject: SUBJECT })].join('\r\n');

  it('classes runs that gave no verdict, shape only', () => {
    expect(signatureCheckClass({ ...ran, out: null, missing: true, code: null })).toBe('powershell_missing');
    expect(signatureCheckClass({ ...ran, out: null, spawnError: true, code: null })).toBe('spawn_error');
    expect(signatureCheckClass({ ...ran, out: '', spawnError: true, code: null })).toBe('spawn_error');
    expect(signatureCheckClass({ ...ran, timedOut: true, code: null })).toBe('timeout');
    expect(signatureCheckClass({ ...ran, code: 1 })).toBe('exit_1');
    expect(signatureCheckClass({ ...ran, code: 3221225477 })).toBe('exit_3221225477');
    expect(signatureCheckClass({ ...ran, code: null })).toBe('exit_signal');
    expect(signatureCheckClass({ ...ran, out: '' })).toBe('empty_output');
    expect(signatureCheckClass({ ...ran, out: '{"lang":"ConstrainedLanguage"}' })).toBe('empty_output');
    expect(signatureCheckClass({ ...ran, out: `{"lang":"FullLanguage"}\n${JSON.stringify({ error: 'C:\\Users\\someone\\x' })}` })).toBe('script_error');
  });

  it('a non-zero exit wins over rows it printed (the run is not trusted)', () => {
    expect(signatureCheckClass({ ...ran, out: good, code: 1 })).toBe('exit_1');
    expect(signatureCheckClass({ ...ran, out: good, timedOut: true, code: null })).toBe('timeout');
  });

  it('is null when there are rows to judge, whatever they say', () => {
    expect(signatureCheckClass({ ...ran, out: good })).toBeNull();
    expect(signatureCheckClass({ ...ran, out: JSON.stringify({ name: 'file0', status: 'NotSigned', subject: '' }) })).toBeNull();
  });

  it('a row then an error is still a script error', () => {
    expect(signatureCheckClass({ ...ran, out: `${good}\n{"error":"boom"}` })).toBe('script_error');
  });
});

describe('signatureLanguageMode', () => {
  it('reads the reported mode, only from the known names', () => {
    expect(signatureLanguageMode('{"lang":"ConstrainedLanguage"}\r\n{"name":"file0"}')).toBe('ConstrainedLanguage');
    expect(signatureLanguageMode('{"lang":"FullLanguage"}')).toBe('FullLanguage');
    expect(signatureLanguageMode(JSON.stringify({ lang: 'C:\\Users\\someone' }))).toBeUndefined();
    expect(signatureLanguageMode('')).toBeUndefined();
    expect(signatureLanguageMode(null)).toBeUndefined();
  });
});
