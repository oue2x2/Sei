/**
 * 261123 launch timing: phase marks (first stamp wins) and the renderer's
 * app_first_view props rebuilt in main (shape only).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { firstViewProps, markStartup, resetStartupMarksForTest, startupMark, startupMarkProps } from './startupMarks';

beforeEach(() => {
  resetStartupMarksForTest();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('markStartup', () => {
  it('keeps the first stamp of a phase', () => {
    markStartup('window_created');
    const first = startupMark('window_created');
    expect(typeof first).toBe('number');
    markStartup('window_created');
    expect(startupMark('window_created')).toBe(first);
  });

  it('flattens the stamps into <phase>_ms props', () => {
    markStartup('ready');
    markStartup('ipc_ready');
    const props = startupMarkProps();
    expect(Object.keys(props).sort()).toEqual(['ipc_ready_ms', 'ready_ms']);
    expect(Number.isInteger(props.ready_ms)).toBe(true);
  });
});

describe('firstViewProps', () => {
  it('keeps known view kinds and stamps main time on arrival', () => {
    markStartup('window_created');
    const p = firstViewProps({ view_kind: 'home', waited_auth_ms: 12.4, renderer_ms: 900.6 }, 2345.6);
    expect(p).toMatchObject({
      view_kind: 'home',
      ms_since_process_start: 2346,
      waited_auth_ms: 12,
      renderer_ms: 901,
      first_of_process: true,
    });
    expect(p).toHaveProperty('window_created_ms');
  });

  it('maps unknown kinds to other and drops bad numbers', () => {
    const p = firstViewProps({ view_kind: 'user@example.com', waited_auth_ms: -1, renderer_ms: 'x' }, 10);
    expect(p.view_kind).toBe('other');
    expect(p).not.toHaveProperty('waited_auth_ms');
    expect(p).not.toHaveProperty('renderer_ms');
  });

  it('bounds huge timings and marks later reports as not the launch', () => {
    firstViewProps({ view_kind: 'home' }, 1);
    const p = firstViewProps({ view_kind: 'signin', waited_auth_ms: 1e12 }, 1);
    expect(p.first_of_process).toBe(false);
    expect(p.waited_auth_ms).toBe(30 * 60_000);
  });

  it('keeps the renderer boot phases bounded and drops anything else (T627)', () => {
    const p = firstViewProps(
      {
        view_kind: 'home',
        renderer_ms: 1500,
        renderer_script_start_ms: 120.4,
        renderer_ipc_ready_ms: 800.6,
        renderer_node_init_ms: 48.2,
        renderer_process_start_ms: 21.7,
        renderer_preload_done_ms: 1702,
        renderer_route_ms: 1e12,
        renderer_config_ms: -3,
        renderer_bogus_ms: 5,
        email: 'user@example.com',
      },
      3000,
    );
    expect(p).toMatchObject({ renderer_script_start_ms: 120, renderer_ipc_ready_ms: 801, renderer_route_ms: 30 * 60_000 });
    // 261207 (T651): the preload's phases pass through too.
    expect(p).toMatchObject({ renderer_node_init_ms: 48, renderer_preload_done_ms: 1702 });
    // 261210 (T667): and the sandboxed preload's process start.
    expect(p).toMatchObject({ renderer_process_start_ms: 22 });
    expect(p).not.toHaveProperty('renderer_config_ms');
    expect(p).not.toHaveProperty('renderer_bogus_ms');
    expect(p).not.toHaveProperty('email');
  });

  it('accepts a malformed payload', () => {
    expect(firstViewProps(null, 5)).toMatchObject({ view_kind: 'other', ms_since_process_start: 5 });
  });
});

describe('ipc_ready watchdog props (261123 review)', () => {
  it('names the last phase reached while ipc_ready is missing, and nothing once it happened', async () => {
    const m = await import('./startupMarks');
    m.resetStartupMarksForTest();
    expect(m.lastStartupPhase()).toBe('none');
    m.markStartup('bootstrap_start');
    m.markStartup('window_created');
    const props = m.ipcReadySlowProps(61_000);
    expect(props).toMatchObject({ ms_since_process_start: 61_000, last_phase: 'window_created' });
    expect(Object.keys(props ?? {}).every((k) => !/user|email|path/i.test(k))).toBe(true);
    m.markStartup('ipc_ready');
    expect(m.ipcReadySlowProps(62_000)).toBeNull();
    m.resetStartupMarksForTest();
  });
});

describe('bootstrap pre-window path (261201 launch speed)', () => {
  // bootstrap() must reach createMainWindow without yielding: any await there
  // lets work queued at ready (the system-proxy undici import, ~80 ms here and
  // far more on a cold Windows start) run in front of the window.
  it('has no await between bootstrap_start and createMainWindow', () => {
    const src = readFileSync(resolve(__dirname, 'index.ts'), 'utf-8');
    const start = src.indexOf("markStartup('bootstrap_start');");
    const end = src.indexOf('mainWindow = createMainWindow(', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const code = src
      .slice(start, end)
      .split('\n')
      .filter((l) => !l.trim().startsWith('//'))
      .join('\n');
    expect(code).not.toMatch(/\bawait\b/);
    expect(code).toContain("markStartup('window_create_start');");
  });
});

describe('main static import graph (261204 launch speed, T623)', () => {
  // Electron holds `ready` until the ESM entry's top-level await (the app
  // import) settles, so every static import of boot.ts and index.ts loads in
  // front of the window. These two are only needed later.
  const staticImports = (file: string) =>
    readFileSync(resolve(__dirname, file), 'utf-8')
      .split('\n')
      .filter((l) => /^import\s(?!type\b)/.test(l) || /^\s*}\s*from\s/.test(l) || /^import\s+'/.test(l))
      .join('\n');

  it('boot.ts loads the safe-mode screen only in safe mode', () => {
    expect(staticImports('boot.ts')).not.toMatch(/safeMode\//);
    expect(readFileSync(resolve(__dirname, 'boot.ts'), 'utf-8')).toContain("import('./safeMode/safeModeWindow')");
  });

  it('analytics.ts loads posthog-node inside init, not statically', () => {
    const src = readFileSync(resolve(__dirname, 'analytics.ts'), 'utf-8');
    expect(src).not.toMatch(/^import\s+\{[^}]*\bPostHog\b[^}]*\}\s+from\s+'posthog-node'/m);
    expect(src).toContain("await import('posthog-node')");
  });

  it('remoteDebugGuard.ts stamps entry_graph_loaded before its own work', () => {
    const src = readFileSync(resolve(__dirname, 'remoteDebugGuard.ts'), 'utf-8');
    expect(src.indexOf("markStartup('entry_graph_loaded')")).toBeGreaterThan(0);
    expect(src.indexOf("markStartup('entry_graph_loaded')")).toBeLessThan(src.indexOf('remoteDebuggingVerdict({'));
  });
});
