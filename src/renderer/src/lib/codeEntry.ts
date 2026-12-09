/**
 * Pure transforms behind CodeInput (260804).
 *
 * The segmented code field looks like six inputs but is ONE string, and every
 * edit is "produce the next string, and say which cell should hold focus".
 * Splitting that out is what makes it testable: the renderer has no DOM test
 * harness (no jsdom, no @testing-library — see IconRail.test.tsx), so logic
 * left inside the component can only ever be asserted by grepping its source.
 *
 * The value is always a prefix with no holes. A hole is not representable in a
 * string, and pretending otherwise (an array of six slots) would mean deciding
 * what a code with a gap in the middle submits.
 */

/** Codes are pasted out of mail clients as "123 456" or "123-456". */
export function digitsOnly(s: string): string {
  return s.replace(/\D/g, '');
}

export interface CodeEdit {
  /** The new value. */
  next: string;
  /** Cell that should take focus, already clamped to [0, length - 1]. */
  focus: number;
}

function clamp(i: number, length: number): number {
  return Math.max(0, Math.min(length - 1, i));
}

/**
 * Write `digits` starting at cell `at`, over whatever those cells held.
 * Overtyping rather than inserting is what makes a paste onto a half-typed
 * code do the obvious thing, and it is also correct for the one-digit case:
 * typing over a filled cell replaces that digit and leaves the rest alone, so
 * fixing the second digit of a full code does not throw away the other four.
 *
 * Two corrections keep it feeling like one input (261206):
 *  - `at` never lands past the end of the value. The value has no holes, so a
 *    digit typed into an empty cell further along goes to the first empty one,
 *    and focus follows it rather than staying where the click was.
 *  - A whole code (as many digits as there are cells) is the code, wherever it
 *    arrives. Pasting "123 456" while cell 3 has focus fills all six from the
 *    start instead of keeping the first three typed digits and dropping half
 *    of the pasted ones.
 */
export function writeAt(value: string, at: number, digits: string, length: number): CodeEdit {
  const clean = digitsOnly(digits);
  if (clean.length === 0) return { next: value, focus: clamp(at, length) };
  const start = clean.length >= length ? 0 : Math.min(at, value.length);
  const next = (value.slice(0, start) + clean + value.slice(start + clean.length)).slice(0, length);
  return { next, focus: clamp(start + clean.length, length) };
}

/**
 * The cell that should take focus when the user lands on cell `at` (click,
 * Tab, arrow). Filled cells are fair game so a digit can be corrected; an empty
 * cell past the first empty one is not, because typing there would leave a
 * hole. This is how a click anywhere on an empty row puts the caret at the
 * first digit, like a single text input would.
 */
export function entryCell(value: string, at: number, length: number): number {
  return clamp(Math.min(at, value.length), length);
}

/**
 * Backspace at cell `at`. A filled cell clears itself and keeps focus; an empty
 * one deletes the character before it and steps back. This is the behaviour of
 * a single text input, which is what the field is pretending to be.
 */
export function backspaceAt(value: string, at: number, length: number): CodeEdit {
  if (value[at]) {
    return { next: value.slice(0, at) + value.slice(at + 1), focus: clamp(at, length) };
  }
  return {
    next: value.slice(0, Math.max(0, at - 1)) + value.slice(at),
    focus: clamp(at - 1, length),
  };
}

/**
 * A cell already holding a digit hands back "old+new" on change, because the
 * browser appends to the existing value before firing. Take what was just
 * typed. Anything else passes through, so a real multi-digit arrival
 * (autofill of the whole code, some IMEs) still fills forward, even onto a
 * cell that already held a digit.
 */
export function typedInto(cellValue: string | undefined, raw: string): string {
  const clean = digitsOnly(raw);
  if (!cellValue || clean.length !== 2) return clean;
  // One old digit plus one new one. Normally the cell's content is selected on
  // focus and the new digit simply replaces it, but if a click left the caret
  // before the old digit the browser hands back "new+old", not "old+new".
  // Dropping the old digit wherever it sits is right in both orders.
  const old = clean.indexOf(cellValue);
  return old === -1 ? clean.slice(-1) : clean.slice(0, old) + clean.slice(old + 1);
}
