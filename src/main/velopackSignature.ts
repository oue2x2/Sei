/**
 * Authenticode checks for Windows updates on Velopack (261031). Pure, with no
 * imports, so it unit-tests anywhere and CI can load it with plain node
 * (velopack-update.yml, the authenticode job).
 *
 * The feed (dl.sei.gg, an R2 bucket) carries each package's sha256 in the same
 * bucket as the package, so the hash check only proves the download matches
 * the bucket. Before Sei runs a downloaded Setup (the NSIS -> Velopack
 * migration) or applies a downloaded package, it asks Windows whether the
 * binaries are Authenticode signed by the publisher this build was built for
 * (WIN_PUBLISHER_NAME, baked in at build time). A leaked bucket key can then
 * replace the files, but not make Sei run them.
 *
 * What it covers: the Setup.exe itself, and inside a package the Sei.exe and
 * Squirrel.exe (Velopack copies it over Update.exe) that release.yml signs and
 * verifies. What it does not: the unsigned files beside them (app.asar, the
 * bot sources, DLLs and .node files), which the signed Sei.exe loads.
 */

/** One file's result, as the PowerShell script reports it. */
export interface SignatureRow {
  /** File name: the entry name inside a package, `file<i>` for a plain file. */
  name: string;
  /** Get-AuthenticodeSignature's Status: Valid, NotSigned, HashMismatch, UnknownError, ... */
  status: string;
  /** SignerCertificate.Subject ("CN=..., O=..., C=US"), empty when unsigned. */
  subject: string;
}

export type SignatureVerdict = { ok: true } | { ok: false; reason: string };

/** Entries a Velopack package must carry, and that must be signed. */
export const PACKAGE_SIGNED_ENTRIES = ['Sei.exe', 'Squirrel.exe'] as const;

/**
 * The PowerShell that does the check. Its inputs are environment variables,
 * never text pasted into the script, so a path with spaces, quotes or Chinese
 * characters cannot break it:
 *   SEI_SIG_FILES    newline-separated files to check (may be empty)
 *   SEI_SIG_PACKAGE  a .nupkg whose Sei.exe and Squirrel.exe are extracted to
 *                    a temp folder and checked (optional)
 * It first prints {"lang": <language mode>}, then one JSON object per file
 * ({name, status, subject}) and exits 0, or prints {"error": ...} when it
 * could not look.
 *
 * Everything that can throw sits inside the try (261211). The UTF-8 output
 * line used to sit above it: a ConstrainedLanguage host (AppLocker / WDAC
 * policy) refuses to set a .NET static property, so the script died there
 * with exit 1 and nothing on stdout. Now that line is optional; the check
 * itself still has to produce a Valid row per file, so a host that cannot run
 * Get-AuthenticodeSignature still fails closed.
 *
 * ConstrainedLanguage (261211, second pass): such a host also refuses
 * [pscustomobject] casts ("Only core types are supported"), which the rows
 * and the {"error"} line used, so the script threw inside the try and again
 * inside the catch, and exited 1 with no verdict on every such machine. Rows
 * are plain hashtables now (ConvertTo-Json writes the same JSON). The package
 * branch needs Add-Type and ZipFile there, which CLM refuses, so in any mode
 * but FullLanguage it lists and extracts the package with Windows' own
 * tar.exe instead (native commands still run under CLM), one entry per
 * folder, and throws (no verdict) on anything it cannot account for: tar
 * missing or failing, an entry listed twice, a name with wildcard or `..`,
 * a folder that does not hold exactly that one file, or an entry that
 * extracts as a link (it could point the check at some other signed file).
 */
export const AUTHENTICODE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$tmp = $null
try {
  try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
  '{"lang":"' + [string]$ExecutionContext.SessionState.LanguageMode + '"}'
  $items = @()
  $i = 0
  if ($env:SEI_SIG_FILES) {
    foreach ($f in ($env:SEI_SIG_FILES -split "\r?\n")) {
      if ($f) { $items += @{ name = "file$i"; path = $f }; $i++ }
    }
  }
  if ($env:SEI_SIG_PACKAGE -and [string]$ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') {
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('sei-sig-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tmp | Out-Null
    $zip = [System.IO.Compression.ZipFile]::OpenRead($env:SEI_SIG_PACKAGE)
    try {
      $n = 0
      foreach ($e in $zip.Entries) {
        if ($e.FullName -match '(^|/)(Sei\.exe|Squirrel\.exe)$') {
          $dest = Join-Path $tmp ([string]$n + '-' + $e.Name)
          $n++
          [System.IO.Compression.ZipFileExtensions]::ExtractToFile($e, $dest, $true)
          $items += @{ name = $e.Name; path = $dest }
        }
      }
    } finally { $zip.Dispose() }
  } elseif ($env:SEI_SIG_PACKAGE) {
    $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
    if (-not (Test-Path -LiteralPath $tar -PathType Leaf)) { throw 'no tar.exe to open the package with outside FullLanguage' }
    $base = $env:TMP
    if (-not $base) { $base = $env:TEMP }
    $tmp = Join-Path $base ('sei-sig-' + [string]$PID + '-' + [string](Get-Random))
    New-Item -ItemType Directory -Path $tmp | Out-Null
    Copy-Item -LiteralPath $env:SEI_SIG_PACKAGE -Destination (Join-Path $tmp 'p.zip')
    Push-Location -LiteralPath $tmp
    try {
      $names = @(& $tar -tf 'p.zip')
      if ($LASTEXITCODE -ne 0) { throw "tar could not list the package (exit $LASTEXITCODE)" }
      $seen = @{}
      $n = 0
      foreach ($e in $names) {
        if ($e -notmatch '(^|/)(Sei\.exe|Squirrel\.exe)$') { continue }
        if ($e -match '[*?\[\]\\:]|^[-/]|\.\.') { throw "unexpected package entry name: $e" }
        if ($seen[$e]) { throw "the package lists $e twice" }
        $seen[$e] = $true
        $dir = Join-Path $tmp ([string]$n)
        $n++
        New-Item -ItemType Directory -Path $dir | Out-Null
        Push-Location -LiteralPath $dir
        try { & $tar -xf (Join-Path '..' 'p.zip') $e; $code = $LASTEXITCODE } finally { Pop-Location }
        if ($code -ne 0) { throw "tar could not extract $e (exit $code)" }
        $dest = Join-Path $dir $e
        $got = @(Get-ChildItem -LiteralPath $dir -Recurse -File)
        if ($got.Count -ne 1 -or -not (Test-Path -LiteralPath $dest -PathType Leaf)) { throw "tar did not extract exactly $e" }
        if ((Get-Item -LiteralPath $dest -Force).LinkType) { throw "the package entry $e is a link" }
        $items += @{ name = ($e -split '/')[-1]; path = $dest }
      }
    } finally { Pop-Location }
  }
  foreach ($it in $items) {
    $s = Get-AuthenticodeSignature -LiteralPath $it.path
    $subject = ''
    if ($s.SignerCertificate) { $subject = [string]$s.SignerCertificate.Subject }
    @{ name = $it.name; status = [string]$s.Status; subject = $subject } | ConvertTo-Json -Compress
  }
} catch {
  @{ error = [string]$_.Exception.Message } | ConvertTo-Json -Compress
} finally {
  if ($tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
}
exit 0
`;

/** Environment for AUTHENTICODE_SCRIPT. */
export function authenticodeEnv(files: readonly string[], packagePath?: string): Record<string, string> {
  return { SEI_SIG_FILES: files.join('\n'), SEI_SIG_PACKAGE: packagePath ?? '' };
}

/**
 * Why a signature check produced no verdict, as a closed, shape-only class
 * for analytics (no stderr, no paths):
 *   powershell_missing  powershell.exe is not in System32
 *   spawn_error         it would not start
 *   timeout             it ran past the check's timeout and was killed
 *   exit_<code>         it exited non-zero (exit_signal: killed from outside)
 *   script_error        the script ran and reported {"error": ...}
 *   empty_output        it exited 0 but printed no result row
 */
export type SignatureCheckClass =
  | 'powershell_missing'
  | 'spawn_error'
  | 'timeout'
  | `exit_${number}`
  | 'exit_signal'
  | 'script_error'
  | 'empty_output';

/** What signatureCheckClass needs from a PowerShell run (winPowerShell.ts PowerShellRun). */
export interface SignatureRunShape {
  out: string | null;
  code: number | null;
  timedOut: boolean;
  missing: boolean;
  spawnError: boolean;
}

/** The class of a run that gave no verdict, or null when its rows can be judged. */
export function signatureCheckClass(run: SignatureRunShape): SignatureCheckClass | null {
  if (run.missing) return 'powershell_missing';
  if (run.spawnError) return 'spawn_error';
  if (run.timedOut) return 'timeout';
  if (run.code === null) return 'exit_signal';
  if (run.code !== 0) return `exit_${run.code}`;
  let rows = 0;
  for (const line of (run.out ?? '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const j = JSON.parse(t) as Record<string, unknown>;
      if (typeof j.error === 'string') return 'script_error';
      if (typeof j.name === 'string' && typeof j.status === 'string') rows++;
    } catch {
      /* not one of ours */
    }
  }
  return rows > 0 ? null : 'empty_output';
}

const LANGUAGE_MODES = ['FullLanguage', 'ConstrainedLanguage', 'RestrictedLanguage', 'NoLanguage'] as const;

/** The PowerShell language mode the script reported, when it is one of the known names. */
export function signatureLanguageMode(out: string | null): string | undefined {
  for (const line of (out ?? '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('{"lang"')) continue;
    try {
      const v = (JSON.parse(t) as { lang?: unknown }).lang;
      return (LANGUAGE_MODES as readonly unknown[]).includes(v) ? (v as string) : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Parses the script's output. Throws when it reports an error or prints nothing usable. */
export function parseSignatureRows(out: string | null): SignatureRow[] {
  if (out == null) throw new Error('the signature check did not run');
  const rows: SignatureRow[] = [];
  for (const line of out.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(t) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof j.error === 'string') throw new Error(`the signature check failed: ${j.error}`);
    if (typeof j.name === 'string' && typeof j.status === 'string') {
      rows.push({ name: j.name, status: j.status, subject: typeof j.subject === 'string' ? j.subject : '' });
    }
  }
  return rows;
}

/**
 * Splits a distinguished name ("CN=Sei, O=\"Sei, Inc.\", C=US") into its
 * parts. A port of builder-util-runtime's parseDn (MIT), the parser
 * electron-updater checks NSIS updates with, so both updaters read
 * WIN_PUBLISHER_NAME the same way: keys are case-sensitive, a string with no
 * `=` parses to an empty map.
 */
export function parseDn(input: string): Map<string, string> {
  let quoted = false;
  let key: string | null = null;
  let token = '';
  let nextNonSpace = 0;
  const seq = input.trim();
  const result = new Map<string, string>();
  for (let i = 0; i <= seq.length; i++) {
    if (i === seq.length) {
      if (key !== null) result.set(key, token);
      break;
    }
    const ch = seq[i];
    if (quoted) {
      if (ch === '"') {
        quoted = false;
        continue;
      }
    } else {
      if (ch === '"') {
        quoted = true;
        continue;
      }
      if (ch === '\\') {
        i++;
        const ord = parseInt(seq.slice(i, i + 2), 16);
        if (Number.isNaN(ord)) {
          token += seq[i];
        } else {
          i++;
          token += String.fromCharCode(ord);
        }
        continue;
      }
      if (key === null && ch === '=') {
        key = token;
        token = '';
        continue;
      }
      if (ch === ',' || ch === ';' || ch === '+') {
        if (key !== null) result.set(key, token);
        key = null;
        token = '';
        continue;
      }
    }
    if (ch === ' ' && !quoted) {
      if (token.length === 0) continue;
      if (i > nextNonSpace) {
        let j = i;
        while (seq[j] === ' ') j++;
        nextNonSpace = j;
      }
      if (
        nextNonSpace >= seq.length ||
        seq[nextNonSpace] === ',' ||
        seq[nextNonSpace] === ';' ||
        (key === null && seq[nextNonSpace] === '=') ||
        (key !== null && seq[nextNonSpace] === '+')
      ) {
        i = nextNonSpace - 1;
        continue;
      }
    }
    token += ch;
  }
  return result;
}

/**
 * electron-updater's publisher rule (windowsExecutableCodeSignatureVerifier):
 * a DN ("CN=x, O=y") must match every part it names; a plain name must equal
 * the certificate's CN.
 */
export function publisherMatches(subject: string, publisher: string): boolean {
  const want = publisher.trim();
  if (!want) return false;
  const have = parseDn(subject);
  const dn = parseDn(want);
  if (dn.size > 0) return [...dn.keys()].every((k) => dn.get(k) === have.get(k));
  return have.get('CN') === want;
}

/**
 * The decision. `expectFiles` is how many plain files were asked about;
 * `package` says a package was scanned, which then must have contributed its
 * Sei.exe and Squirrel.exe.
 */
export function signatureVerdict(
  rows: readonly SignatureRow[],
  publisher: string,
  expect: { files: number; package: boolean },
): SignatureVerdict {
  const plain = rows.filter((r) => /^file\d+$/.test(r.name));
  if (plain.length !== expect.files) return { ok: false, reason: `checked ${plain.length} of ${expect.files} files` };
  if (expect.package) {
    for (const want of PACKAGE_SIGNED_ENTRIES) {
      if (!rows.some((r) => r.name.toLowerCase() === want.toLowerCase())) {
        return { ok: false, reason: `the package has no ${want}` };
      }
    }
  }
  if (rows.length === 0) return { ok: false, reason: 'nothing was checked' };
  for (const r of rows) {
    if (r.status !== 'Valid') return { ok: false, reason: `${r.name}: ${r.status}` };
    if (!publisherMatches(r.subject, publisher)) return { ok: false, reason: `${r.name}: signed by ${r.subject || 'nobody'}` };
  }
  return { ok: true };
}
