/**
 * Chat attachments (T630, issue #60): the limits, the capability gate, the
 * downscale plan, main's own pass over uploads, and what reaches the model
 * and the transcript.
 */
import { describe, it, expect } from 'vitest';
import {
  CHAT_ATTACH_MAX_COUNT,
  CHAT_ATTACH_MAX_TOTAL_BYTES,
  CHAT_DOC_MAX_BYTES,
  CHAT_IMAGE_MAX_EDGE,
  CHAT_IMAGE_MAX_INPUT_BYTES,
  CHAT_TEXT_DOC_MAX_CHARS,
  CLOUD_PDF_ENABLED,
  attachCapability,
  attachmentBlocks,
  attachmentNote,
  capabilityRejects,
  capDocText,
  classifyAttachment,
  cleanAttachmentName,
  fitsMessage,
  mimeGroup,
  normalizeUploads,
  payloadBytes,
  planImageResize,
  refOf,
  sizeBucket,
  textDocBlockText,
  type ChatAttachmentUpload,
} from './chatAttachments';

const b64 = (n: number): string => Buffer.alloc(n, 7).toString('base64');

const img = (over: Partial<ChatAttachmentUpload> = {}): ChatAttachmentUpload => ({
  id: 'i1',
  kind: 'image',
  name: 'shot.jpg',
  mime: 'image/jpeg',
  size: 3,
  data: b64(3),
  thumb: 'data:image/jpeg;base64,AAAA',
  ...over,
});
const txt = (over: Partial<ChatAttachmentUpload> = {}): ChatAttachmentUpload => ({
  id: 't1',
  kind: 'text',
  name: 'notes.md',
  mime: 'text/plain',
  size: 5,
  data: 'hello',
  ...over,
});
const pdf = (over: Partial<ChatAttachmentUpload> = {}): ChatAttachmentUpload => ({
  id: 'p1',
  kind: 'pdf',
  name: 'guide.pdf',
  mime: 'application/pdf',
  size: 6,
  data: b64(6),
  ...over,
});

describe('classifyAttachment', () => {
  it('accepts the image types up to 10 MB', () => {
    for (const name of ['a.png', 'a.jpg', 'a.JPEG', 'a.webp', 'a.gif']) {
      expect(classifyAttachment(name, '', 1000)).toEqual({ ok: true, kind: 'image' });
    }
    expect(classifyAttachment('a.png', 'image/png', CHAT_IMAGE_MAX_INPUT_BYTES)).toEqual({ ok: true, kind: 'image' });
    expect(classifyAttachment('a.png', 'image/png', CHAT_IMAGE_MAX_INPUT_BYTES + 1)).toEqual({ ok: false, reason: 'size' });
  });

  it('takes a nameless clipboard image by its MIME', () => {
    expect(classifyAttachment('', 'image/png', 5000)).toEqual({ ok: true, kind: 'image' });
  });

  it('accepts text-like docs and PDFs up to 2 MB', () => {
    expect(classifyAttachment('readme.md', '', 10)).toEqual({ ok: true, kind: 'text' });
    expect(classifyAttachment('main.py', 'text/x-python', 10)).toEqual({ ok: true, kind: 'text' });
    expect(classifyAttachment('notes', 'text/plain', 10)).toEqual({ ok: true, kind: 'text' });
    expect(classifyAttachment('guide.pdf', 'application/pdf', CHAT_DOC_MAX_BYTES)).toEqual({ ok: true, kind: 'pdf' });
    expect(classifyAttachment('guide.pdf', 'application/pdf', CHAT_DOC_MAX_BYTES + 1)).toEqual({ ok: false, reason: 'size' });
    expect(classifyAttachment('big.txt', 'text/plain', CHAT_DOC_MAX_BYTES + 1)).toEqual({ ok: false, reason: 'size' });
  });

  it('rejects other types, svg, rtf and empty files', () => {
    expect(classifyAttachment('a.exe', 'application/octet-stream', 10)).toEqual({ ok: false, reason: 'type' });
    expect(classifyAttachment('a.svg', 'image/svg+xml', 10)).toEqual({ ok: false, reason: 'type' });
    expect(classifyAttachment('a.docx', '', 10)).toEqual({ ok: false, reason: 'type' });
    expect(classifyAttachment('a.rtf', 'text/rtf', 10)).toEqual({ ok: false, reason: 'type' });
    expect(classifyAttachment('a.txt', 'text/plain', 0)).toEqual({ ok: false, reason: 'size' });
  });
});

describe('capability gating (same source as Backseat)', () => {
  it('locks images out only on a confident no', () => {
    expect(attachCapability({ vision: 'yes', provider: 'openai' }).images).toBe(true);
    expect(attachCapability({ vision: 'unknown', provider: 'ollama' }).images).toBe(true);
    expect(attachCapability({ vision: 'no', provider: 'ollama' }).images).toBe(false);
  });

  it('takes PDFs natively only on Anthropic; cloud waits for the proxy flag', () => {
    expect(attachCapability({ vision: 'yes', provider: 'anthropic' }).pdf).toBe(true);
    expect(attachCapability({ vision: 'yes', provider: 'openai' }).pdf).toBe(false);
    expect(attachCapability({ vision: 'yes', provider: 'chatgpt' }).pdf).toBe(false);
    expect(attachCapability({ vision: 'yes', provider: 'gemini' }).pdf).toBe(false);
    expect(attachCapability({ vision: 'yes', provider: null }).pdf).toBe(CLOUD_PDF_ENABLED);
    expect(attachCapability({ vision: 'yes', provider: null }, true).pdf).toBe(true);
  });

  it('text docs go to every model', () => {
    const none = { images: false, pdf: false };
    expect(capabilityRejects('text', none)).toBeNull();
    expect(capabilityRejects('image', none)).toBe('no_vision');
    expect(capabilityRejects('pdf', none)).toBe('no_pdf');
    expect(capabilityRejects('image', { images: true, pdf: false })).toBeNull();
  });
});

describe('fitsMessage', () => {
  it('caps the count at 4', () => {
    expect(CHAT_ATTACH_MAX_COUNT).toBe(4);
    expect(fitsMessage(3, 0, 1)).toBeNull();
    expect(fitsMessage(4, 0, 1)).toBe('count');
  });

  it('caps the total encoded bytes', () => {
    expect(fitsMessage(1, CHAT_ATTACH_MAX_TOTAL_BYTES - 10, 10)).toBeNull();
    expect(fitsMessage(1, CHAT_ATTACH_MAX_TOTAL_BYTES - 10, 11)).toBe('total');
  });
});

describe('planImageResize', () => {
  it('caps the long edge at 1568 keeping the aspect', () => {
    expect(CHAT_IMAGE_MAX_EDGE).toBe(1568);
    expect(planImageResize(3136, 1764)).toEqual({ width: 1568, height: 882, resize: true });
    expect(planImageResize(1000, 4000)).toEqual({ width: 392, height: 1568, resize: true });
  });

  it('never upscales and keeps small images as they are', () => {
    expect(planImageResize(1568, 1000)).toEqual({ width: 1568, height: 1000, resize: false });
    expect(planImageResize(300, 200)).toEqual({ width: 300, height: 200, resize: false });
  });

  it('survives degenerate sizes', () => {
    expect(planImageResize(0, 0)).toEqual({ width: 1, height: 1, resize: false });
    expect(planImageResize(100000, 1)).toEqual({ width: 1568, height: 1, resize: true });
  });

  it('makes thumbnails with the same rule', () => {
    expect(planImageResize(1920, 1080, 160)).toEqual({ width: 160, height: 90, resize: true });
  });
});

describe('text helpers', () => {
  it('caps doc text and says so', () => {
    const long = 'x'.repeat(CHAT_TEXT_DOC_MAX_CHARS + 5);
    expect(capDocText(long)).toEqual({ text: 'x'.repeat(CHAT_TEXT_DOC_MAX_CHARS), truncated: true });
    expect(capDocText('short')).toEqual({ text: 'short', truncated: false });
  });

  it('cleans names to a bare, capped filename', () => {
    expect(cleanAttachmentName('C:\\Users\\me\\Desktop\\a.txt')).toBe('a.txt');
    expect(cleanAttachmentName('/home/me/b.md')).toBe('b.md');
    expect(cleanAttachmentName('bad\u0000name.txt')).toBe('badname.txt');
    expect(cleanAttachmentName('')).toBe('file');
    expect(cleanAttachmentName('a'.repeat(500) + '.txt').length).toBeLessThanOrEqual(120);
  });

  it('buckets sizes and groups MIME types without the name', () => {
    expect(sizeBucket(10)).toBe('lt100k');
    expect(sizeBucket(500_000)).toBe('100k_1m');
    expect(sizeBucket(2_000_000)).toBe('1m_5m');
    expect(sizeBucket(9_000_000)).toBe('gte5m');
    expect(mimeGroup('a.png', 'image/png')).toBe('png');
    expect(mimeGroup('a.JPEG', '')).toBe('jpg');
    expect(mimeGroup('a.pdf', '')).toBe('pdf');
    expect(mimeGroup('notes.md', '')).toBe('prose');
    expect(mimeGroup('main.py', '')).toBe('code');
  });

  it('notes attachments by kind and name for history and memory', () => {
    expect(attachmentNote([{ kind: 'image', name: 'a.jpg' }, { kind: 'text', name: 'b.md' }])).toBe(
      '[attached image "a.jpg", file "b.md"]',
    );
    expect(attachmentNote([])).toBe('');
    expect(attachmentNote(undefined)).toBe('');
  });

  it('delimits a text doc for the model', () => {
    const block = textDocBlockText('b.md', 'body', true);
    expect(block).toContain('b.md');
    expect(block).toContain('body');
    expect(block.indexOf('begins')).toBeLessThan(block.indexOf('body'));
    expect(block.indexOf('body')).toBeLessThan(block.lastIndexOf('ends'));
  });
});

describe('attachmentBlocks', () => {
  const all = { images: true, pdf: true };

  it('sends images as base64 image blocks, PDFs as documents, text as delimited text', () => {
    const blocks = attachmentBlocks([img(), pdf(), txt()], all);
    expect(blocks[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64(3) } });
    expect(blocks[1]).toMatchObject({
      type: 'document',
      source: { type: 'base64', media_type: 'application/pdf', data: b64(6) },
    });
    expect(blocks[2]).toMatchObject({ type: 'text' });
    expect((blocks[2] as { text: string }).text).toContain('hello');
  });

  it('turns what the model cannot open into a plain note, never a payload', () => {
    const blocks = attachmentBlocks([img(), pdf(), txt()], { images: false, pdf: false });
    const json = JSON.stringify(blocks);
    expect(json).not.toContain(b64(3));
    expect(json).not.toContain(b64(6));
    expect(json).toContain('shot.jpg');
    expect(json).toContain('guide.pdf');
    expect(json).toContain('cannot open');
    expect(json).toContain('hello');
  });
});

describe('normalizeUploads (main re-checks everything)', () => {
  it('re-measures sizes from the payload, not the claim', () => {
    const [u] = normalizeUploads([img({ size: 1 })]);
    expect(u.size).toBe(payloadBytes(img()));
    expect(u.size).toBe(3);
  });

  it('drops malformed base64 and over-size payloads', () => {
    expect(normalizeUploads([img({ data: 'not base64!' })])).toEqual([]);
    expect(normalizeUploads([pdf({ data: b64(CHAT_DOC_MAX_BYTES + 3) })])).toEqual([]);
  });

  it('caps text and keeps the count and total budget', () => {
    const [t] = normalizeUploads([txt({ data: 'y'.repeat(CHAT_TEXT_DOC_MAX_CHARS + 10) })]);
    expect(t.data.length).toBe(CHAT_TEXT_DOC_MAX_CHARS);
    expect(t.truncated).toBe(true);
    const five = Array.from({ length: 5 }, (_, i) => txt({ id: `t${i}` }));
    expect(normalizeUploads(five)).toHaveLength(4);
    const big = (id: string) => pdf({ id, data: b64(CHAT_DOC_MAX_BYTES - 10) });
    // Three ~2 MB PDFs fit the 6 MB total; a fourth image does not.
    const kept = normalizeUploads([big('a'), big('b'), big('c'), img({ id: 'd', data: b64(100) })]);
    expect(kept.map((k) => k.id)).toEqual(['a', 'b', 'c']);
  });

  it('strips paths from names', () => {
    expect(normalizeUploads([txt({ name: '/etc/x/../secret.txt' })])[0].name).toBe('secret.txt');
  });
});

describe('refOf (what a transcript row keeps)', () => {
  it('drops the payload and keeps the thumbnail only for images', () => {
    const r = refOf(img());
    expect(r).not.toHaveProperty('data');
    expect(r.thumb).toBe('data:image/jpeg;base64,AAAA');
    const d = refOf(txt({ thumb: 'data:image/jpeg;base64,AAAA', truncated: true }));
    expect(d).not.toHaveProperty('data');
    expect(d).not.toHaveProperty('thumb');
    expect(d.truncated).toBe(true);
  });
});
