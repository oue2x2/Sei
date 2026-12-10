/**
 * Small helpers for running Windows PowerShell and child processes from main
 * (shared by the Velopack migration and the Velopack updater). Windows only in
 * practice: powerShellExe() is null anywhere else.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

export function powerShellExe(): string | null {
  const root = process.env.SystemRoot ?? 'C:\\Windows';
  const exe = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(exe) ? exe : null;
}

export interface ExitResult {
  code: number | null;
  timedOut: boolean;
  error?: string;
}

export function waitForExit(child: ReturnType<typeof spawn>, timeoutMs: number): Promise<ExitResult> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r: ExitResult): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* gone */
      }
      finish({ code: null, timedOut: true });
    }, timeoutMs);
    child.once('error', (err) => finish({ code: null, timedOut: false, error: err.message }));
    child.once('exit', (code) => finish({ code, timedOut: false }));
  });
}

/**
 * The environment Windows PowerShell 5.1 runs in: this process's, plus
 * `extra`, minus PSModulePath. A Sei started from PowerShell 7 (a terminal,
 * a script, the CI harness) inherits a PSModulePath that lists PowerShell 7's
 * own module folders first, and 5.1 then fails to load even its built-in
 * Microsoft.PowerShell.Security ("the module could not be loaded"), so
 * Get-AuthenticodeSignature never runs and every signed update is rejected
 * (261031 CI, sig-accept). Without the variable 5.1 builds its default path.
 */
export function powerShellEnv(
  base: NodeJS.ProcessEnv,
  extra?: Record<string, string>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...(extra ?? {}) };
  for (const k of Object.keys(env)) if (k.toLowerCase() === 'psmodulepath') delete env[k];
  return env;
}

/** How one PowerShell run went, for callers that have to say why it failed. */
export interface PowerShellRun {
  /** Trimmed stdout (also on a non-zero exit), or null when it never started. */
  out: string | null;
  /** Exit code; null when it did not start, timed out, or was killed. */
  code: number | null;
  timedOut: boolean;
  /** powershell.exe is not where Windows keeps it. */
  missing: boolean;
  /** spawn threw, or the child emitted 'error'. */
  spawnError: boolean;
  /** Wall time from spawn to exit (or timeout). */
  ms: number;
}

/**
 * Runs a script with -EncodedCommand (so nothing in it needs quoting) and
 * says how it went. `env` is added to this process's environment
 * (powerShellEnv): pass paths through it rather than pasting them into the
 * script.
 */
export async function runPowerShellDetailed(
  script: string,
  timeoutMs: number,
  env?: Record<string, string>,
): Promise<PowerShellRun> {
  const t0 = Date.now();
  const none = { out: null, code: null, timedOut: false, missing: false, spawnError: false };
  const exe = powerShellExe();
  if (!exe) return { ...none, missing: true, ms: Date.now() - t0 };
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: powerShellEnv(process.env, env),
    });
  } catch {
    return { ...none, spawnError: true, ms: Date.now() - t0 };
  }
  let out = '';
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (d: string) => (out += d));
  const r = await waitForExit(child, timeoutMs);
  return {
    out: out.trim(),
    code: r.code,
    timedOut: r.timedOut,
    missing: false,
    spawnError: r.error !== undefined,
    ms: Date.now() - t0,
  };
}

/**
 * runPowerShellDetailed's stdout, or null when PowerShell is missing, failed
 * to start, timed out or exited non-zero.
 */
export async function runPowerShell(
  script: string,
  timeoutMs: number,
  env?: Record<string, string>,
): Promise<string | null> {
  const r = await runPowerShellDetailed(script, timeoutMs, env);
  return r.code === 0 ? r.out : null;
}
