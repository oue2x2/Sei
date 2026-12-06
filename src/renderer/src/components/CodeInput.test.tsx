/**
 * CodeInput (261206): the attributes the OS and keyboard rely on, and the
 * wiring that keeps focus moving. The keystroke behaviour itself is tested on
 * the pure transforms in lib/codeEntry.test.ts; project convention has no DOM
 * test harness, so the component is rendered statically and its handlers are
 * held by the source contract.
 */
import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { CodeInput } from './CodeInput';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(resolve(here, 'CodeInput.tsx'), 'utf-8');

const html = renderToStaticMarkup(
  React.createElement(CodeInput, { value: '123', onChange: () => undefined, 'aria-label': 'Code' }),
);
const cells = html.match(/<input[^>]*>/g) ?? [];

describe('CodeInput', () => {
  it('renders one numeric cell per digit, each a view of the one value', () => {
    expect(cells).toHaveLength(6);
    for (const c of cells) expect(c).toContain('inputMode="numeric"');
    expect(cells.map((c) => /value="(\d?)"/.exec(c)?.[1])).toEqual(['1', '2', '3', '', '', '']);
  });

  it('lets the OS offer the emailed code on the first cell only', () => {
    expect(cells[0]).toContain('autoComplete="one-time-code"');
    for (const c of cells.slice(1)) expect(c).toContain('autoComplete="off"');
  });

  it('routes typing, Backspace, arrows and paste through the transforms', () => {
    expect(src).toContain('apply(writeAt(value, i, typedInto(value[i], raw), length))');
    expect(src).toContain('apply(backspaceAt(value, i, length))');
    expect(src).toContain("e.key === 'ArrowLeft'");
    expect(src).toContain("e.key === 'ArrowRight'");
    expect(src).toContain("apply(writeAt(value, i, digitsOnly(e.clipboardData.getData('text')), length))");
  });

  it('moves focus after every edit and never parks it past the next digit', () => {
    expect(src).toMatch(/onChange\(edit\.next\);\s*focusCell\(edit\.focus\);/);
    // The redirect reads the value as of the edit, not the stale render.
    expect(src).toContain('latest.current = edit.next;');
    expect(src).toContain('entryCell(latest.current, i, length)');
  });

  it('hands focus back to the first cell after a refused code re-enables the field', () => {
    expect(src).toMatch(/if \(!was \|\| disabled\) return;/);
    expect(src).toContain('cells.current[entryCell(latest.current, length, length)]?.focus()');
  });

  it('auto-submits once when the last digit arrives', () => {
    expect(src).toMatch(/value\.length === length && firedFor\.current !== value/);
  });
});
