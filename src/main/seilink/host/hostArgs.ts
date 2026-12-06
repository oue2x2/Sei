/**
 * SeiLink room host launch arguments (261104). No imports on purpose: boot.ts,
 * velopackBoot.ts and velopackMigration.ts read this before anything else, to
 * keep a host launch out of the single-instance lock, the boot guard and the
 * Velopack hooks.
 *
 * Main spawns the same Sei binary as `<exe> [appPath] --seilink-host
 * --seilink-ipc=<pipe> --seilink-userdata=<dir> [--seilink-display=<id>]
 * [--seilink-test]`; the pipe token travels in the SEI_SEILINK_TOKEN
 * environment variable, not argv. 261206: `--seilink-display` is the Electron
 * display id of the monitor her room lives on (none = the primary display).
 */
export const SEILINK_HOST_FLAG = '--seilink-host';

export function isSeilinkHostLaunch(argv: readonly string[]): boolean {
  return argv.includes(SEILINK_HOST_FLAG);
}

export interface SeilinkHostArgs {
  ipc: string;
  userData: string;
  /** CI self-test host: honours test-only commands (test-hang). */
  test: boolean;
  /** 261206: the room's display (Electron display id); null = the primary display. */
  display: number | null;
}

function value(argv: readonly string[], name: string): string | null {
  const prefix = `--${name}=`;
  const hit = argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}

/** null when the launch is not a usable host launch. */
export function parseSeilinkHostArgs(argv: readonly string[]): SeilinkHostArgs | null {
  if (!isSeilinkHostLaunch(argv)) return null;
  const ipc = value(argv, 'seilink-ipc');
  const userData = value(argv, 'seilink-userdata');
  if (!ipc || !userData) return null;
  const display = value(argv, 'seilink-display');
  const id = display !== null && /^-?\d+$/.test(display) ? Number(display) : null;
  return { ipc, userData, test: argv.includes('--seilink-test'), display: id !== null && Number.isSafeInteger(id) ? id : null };
}

export function seilinkHostArgv(opts: { ipc: string; userData: string; test: boolean; display?: number | null }): string[] {
  return [
    SEILINK_HOST_FLAG,
    `--seilink-ipc=${opts.ipc}`,
    `--seilink-userdata=${opts.userData}`,
    ...(typeof opts.display === 'number' && Number.isSafeInteger(opts.display) ? [`--seilink-display=${opts.display}`] : []),
    ...(opts.test ? ['--seilink-test'] : []),
  ];
}
