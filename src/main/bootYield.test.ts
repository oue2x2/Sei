import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { yieldToMainLoop } from './bootYield';

describe('yieldToMainLoop (261211, T671)', () => {
  it('resolves only after already-queued macrotasks have run', async () => {
    const order: string[] = [];
    setTimeout(() => order.push('timer'), 0);
    setImmediate(() => order.push('immediate'));
    await yieldToMainLoop();
    order.push('after-yield');
    expect(order).toContain('timer');
    expect(order.indexOf('after-yield')).toBe(order.length - 1);
  });

  it('is not a microtask-only await (a plain resolved promise would not let a timer run)', async () => {
    let ran = false;
    setTimeout(() => {
      ran = true;
    }, 0);
    await Promise.resolve();
    expect(ran).toBe(false);
    await yieldToMainLoop();
    expect(ran).toBe(true);
  });
});

describe('bootstrap yields between the post-window steps (261211, T671)', () => {
  const src = readFileSync(resolve(__dirname, 'index.ts'), 'utf-8');
  const between = (from: string, to: string): string => {
    const a = src.indexOf(from);
    const b = src.indexOf(to, a);
    expect(a).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(a);
    return src.slice(a, b);
  };

  it('yields after the window is made and before the IPC handlers, never before the window', () => {
    expect(between("markStartup('window_created');", "await import('./auth/bootScope')")).toContain(
      'await yieldToMainLoop()',
    );
    const services = between("markStartup('migrations');", 'registerIpcHandlers({');
    expect(services.match(/await yieldToMainLoop\(\)/g)?.length ?? 0).toBeGreaterThanOrEqual(5);
    expect(services).toContain("markStartup('services');");
    expect(between("markStartup('bootstrap_start');", 'mainWindow = createMainWindow(')).not.toContain(
      'yieldToMainLoop',
    );
  });

  it('registers the handlers and opens the IPC gate with no yield after the dashboards', () => {
    const tail = between('initMcDashboardService({', 'openIpcGate();');
    expect(tail).not.toContain('yieldToMainLoop');
    expect(tail).toContain("markStartup('ipc_ready');");
  });

  it('keeps auth_ready right behind the gate, and yields only after it', () => {
    expect(between("markStartup('ipc_ready');", "markStartup('auth_ready');")).not.toContain('yieldToMainLoop');
    const after = between("markStartup('auth_ready');", "markStartup('bootstrap_done');");
    expect(after.match(/await yieldToMainLoop\(\)/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  });
});
