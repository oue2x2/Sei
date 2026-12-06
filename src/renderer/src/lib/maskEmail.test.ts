import { describe, it, expect } from 'vitest';
import { maskEmail } from './maskEmail';

describe('maskEmail', () => {
  it('keeps the first two characters of the local part and the domain', () => {
    expect(maskEmail('player@example.com')).toBe('pl**@example.com');
    expect(maskEmail('abc@mail.co')).toBe('ab**@mail.co');
  });

  it('keeps only the first character of a one- or two-character local part', () => {
    expect(maskEmail('ab@example.com')).toBe('a**@example.com');
    expect(maskEmail('a@example.com')).toBe('a**@example.com');
  });

  it('trims what the user typed', () => {
    expect(maskEmail('  player@example.com ')).toBe('pl**@example.com');
  });

  it('splits on the last @ and never cuts a character in half', () => {
    expect(maskEmail('"a@b"@example.com')).toBe('"a**@example.com');
    expect(maskEmail('😀😀x@example.com')).toBe('😀😀**@example.com');
  });

  it('passes through something that is not an address', () => {
    expect(maskEmail('player')).toBe('player');
    expect(maskEmail('@example.com')).toBe('@example.com');
  });
});
