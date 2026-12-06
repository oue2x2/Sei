/**
 * Composer-side screening of a picked / dropped / pasted file (T630): type
 * and size first, then what the active model can take, then the count.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('./ipcClient', () => ({ sei: { track: () => {} } }));
import { rejectReasonOrder, screenAttachment } from './chatAttachmentsClient';

const all = { images: true, pdf: true };
const file = (name: string, type: string, size = 1000) => ({ name, type, size });

describe('screenAttachment', () => {
  it('passes supported files the model can take', () => {
    expect(screenAttachment(file('a.png', 'image/png'), all, 0)).toEqual({ ok: true, kind: 'image' });
    expect(screenAttachment(file('a.md', ''), all, 3)).toEqual({ ok: true, kind: 'text' });
    expect(screenAttachment(file('a.pdf', 'application/pdf'), all, 0)).toEqual({ ok: true, kind: 'pdf' });
  });

  it('says why a file is turned away', () => {
    expect(screenAttachment(file('a.zip', 'application/zip'), all, 0)).toEqual({ ok: false, reason: 'type' });
    expect(screenAttachment(file('a.png', 'image/png', 11 * 1024 * 1024), all, 0)).toEqual({ ok: false, reason: 'size' });
    expect(screenAttachment(file('a.png', 'image/png'), { images: false, pdf: true }, 0)).toEqual({ ok: false, reason: 'no_vision' });
    expect(screenAttachment(file('a.pdf', 'application/pdf'), { images: true, pdf: false }, 0)).toEqual({ ok: false, reason: 'no_pdf' });
    expect(screenAttachment(file('a.md', ''), all, 4)).toEqual({ ok: false, reason: 'count' });
  });

  it('text docs pass for a model without vision', () => {
    expect(screenAttachment(file('a.txt', 'text/plain'), { images: false, pdf: false }, 0)).toEqual({ ok: true, kind: 'text' });
  });
});

describe('rejectReasonOrder', () => {
  it('shows the most useful reason when several files fail', () => {
    expect(rejectReasonOrder([])).toBeNull();
    expect(rejectReasonOrder(['type', 'no_vision'])).toBe('no_vision');
    expect(rejectReasonOrder(['read_failed', 'size'])).toBe('size');
  });
});
