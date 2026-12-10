// Runs Authenticode cases through the app's own check (261031): the same
// PowerShell (AUTHENTICODE_SCRIPT), the same runner (runPowerShell: Windows
// PowerShell 5.1, -EncodedCommand, inputs in the environment) and the same
// verdict as src/main/velopackVerify.ts checkSigned. Cases come from
// authenticode.ps1:
//   { name, files?, package?, publisher, ok, reason?, rows?, env? }
// reason is a regex the rejection reason must match; rows is how many entries
// the package must have contributed; lang the language mode the script must
// report (ConstrainedLanguage cases); cls the no-verdict class
// (signatureCheckClass) a rejection must carry. ok left out = report only.
// A run that gave no verdict is rejected as checkSigned does:
// "the signature check did not run (<class>)".
//   node --experimental-strip-types scripts/velopack-ci/authenticode-check.mjs <cases.json>
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  AUTHENTICODE_SCRIPT,
  authenticodeEnv,
  parseSignatureRows,
  signatureCheckClass,
  signatureLanguageMode,
  signatureVerdict,
} from '../../src/main/velopackSignature.ts';
import { powerShellEnv, powerShellExe, runPowerShellDetailed } from '../../src/main/winPowerShell.ts';

// The app's runner drops stderr. When a case exits non-zero, run the same
// script once more with stderr kept, so the log says what PowerShell refused.
function stderrOf(env) {
  const encoded = Buffer.from(AUTHENTICODE_SCRIPT, 'utf16le').toString('base64');
  const r = spawnSync(powerShellExe(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    windowsHide: true,
    env: powerShellEnv(process.env, env),
    encoding: 'utf8',
    timeout: 180_000,
  });
  return `${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim();
}

const raw = readFileSync(process.argv[2], 'utf8').replace(/^﻿/, '');
const cases = [].concat(JSON.parse(raw));
let failed = 0;
for (const c of cases) {
  const files = c.files == null ? [] : [].concat(c.files);
  const env = { ...authenticodeEnv(files, c.package || undefined), ...(c.env ?? {}) };
  const run = await runPowerShellDetailed(AUTHENTICODE_SCRIPT, 180_000, env);
  const cls = signatureCheckClass(run);
  const lang = signatureLanguageMode(run.out);
  let rows = [];
  let verdict;
  let detail = '';
  if (cls) {
    verdict = { ok: false, reason: `the signature check did not run (${cls})` };
    try {
      parseSignatureRows(run.out);
    } catch (err) {
      detail = err.message;
    }
  } else {
    rows = parseSignatureRows(run.out);
    verdict = signatureVerdict(rows, c.publisher, { files: files.length, package: !!c.package });
  }
  const problems = [];
  if (c.ok != null && verdict.ok !== c.ok) problems.push(`expected ${c.ok ? 'accept' : 'reject'}`);
  if (!verdict.ok && c.reason && !new RegExp(c.reason).test(verdict.reason)) problems.push(`reason should match /${c.reason}/`);
  if (c.lang && lang !== c.lang) problems.push(`expected language mode ${c.lang}, got ${lang ?? 'none'}`);
  if (c.cls && cls !== c.cls) problems.push(`expected class ${c.cls}, got ${cls ?? 'none'}`);
  const pkgRows = rows.filter((r) => !/^file\d+$/.test(r.name)).length;
  if (c.rows != null && pkgRows !== c.rows) problems.push(`expected ${c.rows} package entries, got ${pkgRows}`);
  const result = verdict.ok ? 'accepted' : `rejected (${verdict.reason})`;
  const tag = problems.length ? 'FAIL' : c.ok == null ? 'info' : 'ok  ';
  console.log(`${tag} ${c.name}: ${result} in ${run.ms} ms (exit ${run.code}, lang ${lang ?? 'none'})`);
  if (detail) console.log(`       ${detail}`);
  for (const r of rows) console.log(`       ${r.name} ${r.status} ${r.subject}`);
  if (cls && /^exit_/.test(cls)) {
    for (const l of stderrOf(env).split(/\r?\n/).slice(0, 40)) console.log(`       | ${l}`);
  }
  if (problems.length) {
    failed++;
    console.log(`::error::authenticode case "${c.name}": ${problems.join('; ')}; got ${result}`);
  }
}
console.log(`${cases.length - failed}/${cases.length} cases as expected`);
process.exit(failed ? 1 : 0);
