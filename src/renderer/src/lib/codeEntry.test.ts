/**
 * Tests for the segmented email-code entry transforms (260804).
 *
 * These cover the cases that are invisible in a screenshot and are where a
 * hand-rolled code field actually goes wrong: pasting into a partly-typed
 * value, deleting from the middle, and the browser's "old+new" change payload.
 */
import { describe, it, expect } from 'vitest';
import { backspaceAt, digitsOnly, entryCell, typedInto, writeAt } from './codeEntry';

const LEN = 6;

describe('digitsOnly', () => {
  it('keeps only digits, so a pasted "123-456" is a code', () => {
    expect(digitsOnly(' 123-456 ')).toBe('123456');
    expect(digitsOnly('abc')).toBe('');
  });
});

describe('writeAt', () => {
  it('appends a digit and advances', () => {
    expect(writeAt('12', 2, '3', LEN)).toEqual({ next: '123', focus: 3 });
  });

  it('overtypes at the target cell rather than inserting or truncating', () => {
    // Focus cell 1 on "123456" and type 9 → "193456", not "192345" or "19".
    expect(writeAt('123456', 1, '9', LEN)).toEqual({ next: '193456', focus: 2 });
    expect(writeAt('1234', 1, '98', LEN)).toEqual({ next: '1984', focus: 3 });
  });

  it('fills forward from the pasted cell and truncates at length', () => {
    expect(writeAt('', 0, '123456789', LEN)).toEqual({ next: '123456', focus: 5 });
    expect(writeAt('12', 2, '9999', LEN)).toEqual({ next: '129999', focus: 5 });
  });

  it('clamps focus to the last cell when the code is full', () => {
    // Nowhere to advance to; focus must not run off the end of the row.
    expect(writeAt('12345', 5, '6', LEN).focus).toBe(5);
  });

  it('is a no-op for input with no digits in it', () => {
    expect(writeAt('12', 2, 'x', LEN)).toEqual({ next: '12', focus: 2 });
  });

  it('never leaves a hole: a digit typed past the end lands on the first empty cell', () => {
    expect(writeAt('12', 4, '9', LEN)).toEqual({ next: '129', focus: 3 });
  });

  it('a whole pasted code fills every cell, whichever cell had focus', () => {
    expect(writeAt('123', 3, '987 654', LEN)).toEqual({ next: '987654', focus: 5 });
    expect(writeAt('', 2, '987-654', LEN)).toEqual({ next: '987654', focus: 5 });
  });
});

describe('entryCell', () => {
  it('sends a click on an empty row to the first cell', () => {
    expect(entryCell('', 4, LEN)).toBe(0);
  });

  it('sends a click past the typed digits to the next one to type', () => {
    expect(entryCell('12', 5, LEN)).toBe(2);
  });

  it('lets a filled cell take focus so its digit can be corrected', () => {
    expect(entryCell('1234', 1, LEN)).toBe(1);
    expect(entryCell('123456', 5, LEN)).toBe(5);
  });
});

describe('backspaceAt', () => {
  it('clears a filled cell and stays put', () => {
    expect(backspaceAt('123', 2, LEN)).toEqual({ next: '12', focus: 2 });
  });

  it('steps back and deletes when the cell is already empty', () => {
    expect(backspaceAt('12', 2, LEN)).toEqual({ next: '1', focus: 1 });
  });

  it('closes the gap when deleting from the middle', () => {
    // The value is a string: a hole is not representable, so the tail shifts.
    expect(backspaceAt('123456', 2, LEN)).toEqual({ next: '12456', focus: 2 });
  });

  it('does nothing at the start of an empty value', () => {
    expect(backspaceAt('', 0, LEN)).toEqual({ next: '', focus: 0 });
  });
});

describe('typedInto', () => {
  it('takes the last digit when the browser appends to a filled cell', () => {
    // Cell held "1", user typed "9" → the input reports "19".
    expect(typedInto('1', '19')).toBe('9');
  });

  it('passes a multi-digit arrival through on an empty cell', () => {
    // Autofill delivering the whole code must not be truncated to one digit.
    expect(typedInto(undefined, '123456')).toBe('123456');
  });

  it('drops non-digits', () => {
    expect(typedInto(undefined, 'a')).toBe('');
  });

  it('takes the new digit when the caret sat before the old one', () => {
    // Cell held "1", caret before it, user typed "9" → the input reports "91".
    expect(typedInto('1', '91')).toBe('9');
    expect(typedInto('4', '44')).toBe('4');
  });

  it('lets autofill of a whole code through on a filled cell', () => {
    expect(typedInto('1', '654321')).toBe('654321');
  });
});

/**
 * The field as the user meets it: CodeInput's handlers, minus the DOM. Each
 * step is exactly what the component does with a keystroke or paste, and the
 * focus it reports is what moves the caret, so these walk the "never click a
 * box" promise end to end.
 */
describe('a code typed into the field', () => {
  interface Field { value: string; focus: number }
  const start: Field = { value: '', focus: 0 };
  // With the cell's content selected on focus, a digit replaces it; the input
  // reports just the digit. `appended` models a caret left after the old one.
  const type = (f: Field, d: string, appended = false): Field => {
    const raw = appended ? (f.value[f.focus] ?? '') + d : d;
    const e = writeAt(f.value, f.focus, typedInto(f.value[f.focus], raw), LEN);
    return { value: e.next, focus: e.focus };
  };
  const backspace = (f: Field): Field => {
    const e = backspaceAt(f.value, f.focus, LEN);
    return { value: e.next, focus: e.focus };
  };
  const paste = (f: Field, text: string): Field => {
    const e = writeAt(f.value, f.focus, digitsOnly(text), LEN);
    return { value: e.next, focus: e.focus };
  };
  const moveTo = (f: Field, i: number): Field => ({ ...f, focus: entryCell(f.value, i, LEN) });
  const typeAll = (f: Field, digits: string): Field => [...digits].reduce((acc, d) => type(acc, d), f);

  it('advances one cell per digit', () => {
    expect(typeAll(start, '123')).toEqual({ value: '123', focus: 3 });
    expect(typeAll(start, '123456')).toEqual({ value: '123456', focus: 5 });
  });

  it('backspace on an empty cell clears the previous digit and moves onto it', () => {
    const f = backspace(typeAll(start, '123'));
    expect(f).toEqual({ value: '12', focus: 2 });
    expect(backspace(f)).toEqual({ value: '1', focus: 1 });
  });

  it('backspace on the last digit of a full code clears it, then steps back', () => {
    const full = typeAll(start, '123456');
    expect(backspace(full)).toEqual({ value: '12345', focus: 5 });
    expect(backspace(backspace(full))).toEqual({ value: '1234', focus: 4 });
  });

  it('typing over a filled cell replaces it and advances', () => {
    const f = moveTo(typeAll(start, '1234'), 1);
    expect(type(f, '9')).toEqual({ value: '1934', focus: 2 });
    expect(type(f, '9', true)).toEqual({ value: '1934', focus: 2 });
    // Correcting a digit of a full code keeps the code full (and submits it).
    expect(type(moveTo(typeAll(start, '123456'), 4), '0')).toEqual({ value: '123406', focus: 5 });
  });

  it('arrows move without editing, and stop at the next digit to type', () => {
    const f = typeAll(start, '123');
    expect(moveTo(f, 1)).toEqual({ value: '123', focus: 1 });
    expect(moveTo(f, 5)).toEqual({ value: '123', focus: 3 });
    expect(moveTo(f, -1)).toEqual({ value: '123', focus: 0 });
  });

  it.each(['123456', '123 456', '123-456', ' 12 34 56 ', 'Your code: 123456'])(
    'pasting %j fills all six from any cell',
    (text) => {
      expect(paste(start, text)).toEqual({ value: '123456', focus: 5 });
      expect(paste(typeAll(start, '98'), text)).toEqual({ value: '123456', focus: 5 });
    },
  );

  it('pasting part of a code continues from the focused cell', () => {
    expect(paste(typeAll(start, '12'), '34')).toEqual({ value: '1234', focus: 4 });
  });
});
