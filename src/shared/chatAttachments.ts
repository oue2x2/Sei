/**
 * Chat attachments (T630, product call (261206), GitHub issue #60): images and
 * small documents the player attaches to a typed chat message. PURE: shared by
 * the renderer (picker / drop / paste, limits, downscale plan, capability
 * gating) and main (validation, model blocks, transcript notes), so both sides
 * of the bridge agree on every limit.
 *
 * Flow: the renderer classifies each file (classifyAttachment), downscales an
 * image to CHAT_IMAGE_MAX_EDGE and re-encodes it as JPEG (planImageResize), and
 * reads a text doc as UTF-8 capped at CHAT_TEXT_DOC_MAX_CHARS. chat:send then
 * carries the uploads (ChatAttachmentUpload). Main stores only the light
 * reference (ChatAttachmentRef: name, kind, size, a small JPEG thumbnail for
 * images) on the transcript row, never the payload, and turns the uploads into
 * model content blocks for THAT turn only (attachmentBlocks). Later turns,
 * folds and memory read the row's text plus attachmentNote(), so no base64
 * ever reaches the summary, MEMORY.md or a replayed prompt.
 *
 * Cost: every block rides the normal chat turn (cloud: the proxy's
 * /v1/messages, metered like any turn; BYOK: the user's own key). No new
 * route.
 */

/** Max attachments on one message. */
export const CHAT_ATTACH_MAX_COUNT = 4;
/** Largest image file accepted from disk / clipboard, before downscaling. */
export const CHAT_IMAGE_MAX_INPUT_BYTES = 10 * 1024 * 1024;
/** Long edge an image is downscaled to before sending (Anthropic's own
 * recommended max; larger images are resized server side anyway, at our cost
 * in upload size and nothing gained). */
export const CHAT_IMAGE_MAX_EDGE = 1568;
/** JPEG quality of the sent image. */
export const CHAT_IMAGE_QUALITY = 0.85;
/** Long edge of the thumbnail stored on the transcript row. */
export const CHAT_THUMB_EDGE = 160;
export const CHAT_THUMB_QUALITY = 0.7;
/** Max length of a stored thumbnail data URL (a 160px JPEG is ~4-10 KB). */
export const CHAT_THUMB_MAX_CHARS = 48_000;
/** Largest document file (text-like or PDF). */
export const CHAT_DOC_MAX_BYTES = 2 * 1024 * 1024;
/** A text doc is sent as at most this many characters (about 15k tokens);
 * the rest is cut and the model is told so. */
export const CHAT_TEXT_DOC_MAX_CHARS = 60_000;
/** Sum of the encoded payload bytes on one message. Keeps the request well
 * under the proxy's 10 MB body ceiling once base64 adds its third. */
export const CHAT_ATTACH_MAX_TOTAL_BYTES = 6 * 1024 * 1024;
/** Max length of one upload's `data` string over IPC (base64 of the largest
 * doc, with headroom). Main rejects anything longer. */
export const CHAT_ATTACH_MAX_DATA_CHARS = Math.ceil((CHAT_DOC_MAX_BYTES * 4) / 3) + 1024;
/** Max filename length kept (display + model note). */
export const CHAT_ATTACH_NAME_MAX = 120;

/**
 * Native PDF input through the Sei proxy. OFF until the proxy's input-token
 * estimate understands `document` blocks (it estimates image blocks
 * specially, but would read a PDF's base64 as text and badly over-reserve).
 * Anthropic BYOK talks to Anthropic directly and is not affected. Flip to
 * true only after that proxy change is deployed.
 */
export const CLOUD_PDF_ENABLED = false;

export type ChatAttachmentKind = 'image' | 'text' | 'pdf';

/** What a transcript row keeps about one attachment. Never the payload. */
export interface ChatAttachmentRef {
  id: string;
  kind: ChatAttachmentKind;
  /** Display filename (sanitized, capped at CHAT_ATTACH_NAME_MAX). */
  name: string;
  /** MIME of what was SENT (an image is always image/jpeg after re-encode). */
  mime: string;
  /** Bytes of the sent payload (after downscale / text cap). */
  size: number;
  /** Images only: a small `data:image/jpeg;base64,` thumbnail for the bubble. */
  thumb?: string;
  /** Text docs only: the text was cut at CHAT_TEXT_DOC_MAX_CHARS. */
  truncated?: boolean;
}

/** One attachment as chat:send carries it. */
export interface ChatAttachmentUpload extends ChatAttachmentRef {
  /** image / pdf: bare base64 (no data: prefix). text: the UTF-8 text itself. */
  data: string;
}

export type AttachRejectReason = 'type' | 'size' | 'count' | 'total' | 'no_vision' | 'no_pdf' | 'read_failed';

const IMAGE_MIMES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

/** Text-like extensions read as UTF-8 and sent as delimited text. */
export const TEXT_DOC_EXTENSIONS: readonly string[] = [
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'log', 'xml', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf',
  'html', 'htm', 'css', 'scss', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts',
  'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'swift', 'php', 'lua', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'sql', 'r', 'dart',
  'vue', 'svelte', 'gradle', 'properties', 'env.example', 'srt', 'vtt', 'tex', 'rst', 'mcfunction',
];

function extOf(name: string): string {
  const base = String(name ?? '').toLowerCase().trim();
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(dot + 1) : '';
}

/**
 * Which kind a picked / dropped / pasted file is, and whether its size is in
 * bounds. Extension first (the OS MIME for code files is unreliable), then the
 * MIME for nameless clipboard images.
 */
export function classifyAttachment(
  name: string,
  mime: string,
  size: number,
): { ok: true; kind: ChatAttachmentKind } | { ok: false; reason: 'type' | 'size' } {
  const ext = extOf(name);
  const m = String(mime ?? '').toLowerCase();
  let kind: ChatAttachmentKind | null = null;
  if (IMAGE_MIMES[ext] || /^image\/(png|jpe?g|webp|gif)$/.test(m)) kind = 'image';
  else if (ext === 'pdf' || m === 'application/pdf') kind = 'pdf';
  else if (TEXT_DOC_EXTENSIONS.includes(ext) || (m.startsWith('text/') && ext !== 'rtf')) kind = 'text';
  if (!kind) return { ok: false, reason: 'type' };
  const max = kind === 'image' ? CHAT_IMAGE_MAX_INPUT_BYTES : CHAT_DOC_MAX_BYTES;
  if (!Number.isFinite(size) || size <= 0 || size > max) return { ok: false, reason: 'size' };
  return { ok: true, kind };
}

/** What the ACTIVE model can take, from the same capability source Backseat
 * and Draw! gate on (main's llm:capability push: vision verdict + local
 * provider kind, null on the Sei cloud backend). */
export interface AttachCapability {
  images: boolean;
  pdf: boolean;
}

export function attachCapability(
  cap: { vision: 'yes' | 'no' | 'unknown'; provider: string | null | undefined },
  cloudPdfEnabled: boolean = CLOUD_PDF_ENABLED,
): AttachCapability {
  // Backseat/Draw! rule: only a confident 'no' locks vision out ('unknown' is
  // let through and fails visibly if wrong).
  const images = cap.vision !== 'no';
  // Native PDF input is an Anthropic API feature. Cloud (provider null) goes
  // through the proxy, gated until its estimate handles document blocks.
  const provider = cap.provider ?? null;
  const pdf = provider === null ? cloudPdfEnabled : provider === 'anthropic';
  return { images, pdf };
}

/** Null when `kind` can go to the active model, else why not. Text docs go to
 * every model (as text). */
export function capabilityRejects(kind: ChatAttachmentKind, cap: AttachCapability): 'no_vision' | 'no_pdf' | null {
  if (kind === 'image' && !cap.images) return 'no_vision';
  if (kind === 'pdf' && !cap.pdf) return 'no_pdf';
  return null;
}

/**
 * Whether one more attachment fits on the message. `pendingBytes` is the sum
 * already attached; `nextBytes` the new one's encoded size.
 */
export function fitsMessage(count: number, pendingBytes: number, nextBytes: number): 'count' | 'total' | null {
  if (count >= CHAT_ATTACH_MAX_COUNT) return 'count';
  if (pendingBytes + nextBytes > CHAT_ATTACH_MAX_TOTAL_BYTES) return 'total';
  return null;
}

/**
 * Target size for a downscaled image: the long edge capped at `maxEdge`,
 * aspect kept, never upscaled, at least 1px. `resize` is false when the
 * source already fits (it is still re-encoded, which strips EXIF and turns a
 * PNG screenshot into a much smaller JPEG).
 */
export function planImageResize(
  width: number,
  height: number,
  maxEdge: number = CHAT_IMAGE_MAX_EDGE,
): { width: number; height: number; resize: boolean } {
  const w = Math.max(1, Math.round(width) || 1);
  const h = Math.max(1, Math.round(height) || 1);
  const long = Math.max(w, h);
  if (long <= maxEdge) return { width: w, height: h, resize: false };
  const scale = maxEdge / long;
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)), resize: true };
}

/** Cap a text doc at CHAT_TEXT_DOC_MAX_CHARS. */
export function capDocText(text: string, max: number = CHAT_TEXT_DOC_MAX_CHARS): { text: string; truncated: boolean } {
  const s = String(text ?? '');
  return s.length > max ? { text: s.slice(0, max), truncated: true } : { text: s, truncated: false };
}

/** A display-safe filename: no path, no control chars, capped. */
export function cleanAttachmentName(name: string, fallback = 'file'): string {
  const base = String(name ?? '').split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const s = cleaned || fallback;
  return s.length > CHAT_ATTACH_NAME_MAX ? `${s.slice(0, CHAT_ATTACH_NAME_MAX - 3)}...` : s;
}

// ── Analytics shape helpers (shape only, never content) ────────────────────

export function sizeBucket(bytes: number): 'lt100k' | '100k_1m' | '1m_5m' | 'gte5m' {
  if (bytes < 100 * 1024) return 'lt100k';
  if (bytes < 1024 * 1024) return '100k_1m';
  if (bytes < 5 * 1024 * 1024) return '1m_5m';
  return 'gte5m';
}

export function mimeGroup(name: string, mime: string): string {
  const ext = extOf(name);
  const m = String(mime ?? '').toLowerCase();
  if (m.startsWith('image/')) return m.slice(6).replace('jpeg', 'jpg');
  if (IMAGE_MIMES[ext]) return ext === 'jpeg' ? 'jpg' : ext;
  if (ext === 'pdf' || m === 'application/pdf') return 'pdf';
  if (['md', 'markdown', 'txt', 'rst', 'tex'].includes(ext)) return 'prose';
  if (['csv', 'tsv', 'json', 'jsonl', 'xml', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'properties'].includes(ext)) return 'data';
  if (ext === 'log') return 'log';
  if (TEXT_DOC_EXTENSIONS.includes(ext)) return 'code';
  return 'other';
}

// ── Model-facing text (prompt text: plain, no flourish) ────────────────────

function kindWord(kind: ChatAttachmentKind): string {
  return kind === 'image' ? 'image' : kind === 'pdf' ? 'PDF' : 'file';
}

/**
 * The bracketed note a transcript row's attachments become in history, folds
 * and summaries: names only, never contents. The full content rides only the
 * turn it was sent on (attachmentBlocks).
 */
export function attachmentNote(refs: readonly Pick<ChatAttachmentRef, 'kind' | 'name'>[] | undefined): string {
  if (!refs || refs.length === 0) return '';
  const parts = refs.map((r) => `${kindWord(r.kind)} "${r.name}"`);
  return `[attached ${parts.join(', ')}]`;
}

/** Text docs are sent as one delimited text block. */
export function textDocBlockText(name: string, text: string, truncated: boolean): string {
  const cut = truncated ? `\n[the file continues, only the first ${CHAT_TEXT_DOC_MAX_CHARS} characters were attached]` : '';
  return `[attached file "${name}" begins]\n${text}${cut}\n[attached file "${name}" ends]`;
}

/** An Anthropic-shaped content block (the shape every provider adapter maps). */
export type AttachmentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
  | { type: 'document'; source: { type: 'base64'; media_type: 'application/pdf'; data: string }; title?: string };

/**
 * The model content blocks for this turn's uploads. Anything the active model
 * cannot take is left out and named in a short note instead, so the reply can
 * say so rather than pretend it saw it. Main calls this with the capability it
 * computed itself (never the renderer's claim).
 */
export function attachmentBlocks(uploads: readonly ChatAttachmentUpload[], cap: AttachCapability): AttachmentBlock[] {
  const blocks: AttachmentBlock[] = [];
  const skipped: string[] = [];
  for (const u of uploads) {
    if (capabilityRejects(u.kind, cap)) {
      skipped.push(`${kindWord(u.kind)} "${u.name}"`);
      continue;
    }
    if (u.kind === 'image') {
      blocks.push({ type: 'image', source: { type: 'base64', media_type: u.mime, data: u.data } });
    } else if (u.kind === 'pdf') {
      blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: u.data }, title: u.name });
    } else {
      blocks.push({ type: 'text', text: textDocBlockText(u.name, u.data, u.truncated === true) });
    }
  }
  if (skipped.length) {
    blocks.push({ type: 'text', text: `[the player attached ${skipped.join(', ')}, but you cannot open it with the current model]` });
  }
  return blocks;
}

/** Real byte size of an upload's payload (never the renderer's claim). */
export function payloadBytes(u: Pick<ChatAttachmentUpload, 'kind' | 'data'>): number {
  if (u.kind === 'text') return new TextEncoder().encode(u.data).length;
  const pad = u.data.endsWith('==') ? 2 : u.data.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((u.data.length * 3) / 4) - pad);
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Main's own pass over the uploads: drops malformed payloads (bad base64,
 * over-size), re-measures sizes, caps text, enforces the count and total
 * budget in order. What survives is safe to persist and send.
 */
export function normalizeUploads(uploads: readonly ChatAttachmentUpload[] | undefined): ChatAttachmentUpload[] {
  const out: ChatAttachmentUpload[] = [];
  let total = 0;
  for (const raw of uploads ?? []) {
    if (out.length >= CHAT_ATTACH_MAX_COUNT) break;
    let u: ChatAttachmentUpload = { ...raw, name: cleanAttachmentName(raw.name) };
    if (u.kind === 'text') {
      const capped = capDocText(u.data);
      u = { ...u, data: capped.text, ...(capped.truncated || u.truncated ? { truncated: true } : {}) };
    } else if (!BASE64_RE.test(u.data)) {
      continue;
    }
    const size = payloadBytes(u);
    const max = u.kind === 'image' ? CHAT_IMAGE_MAX_INPUT_BYTES : CHAT_DOC_MAX_BYTES;
    if (size <= 0 || size > max || total + size > CHAT_ATTACH_MAX_TOTAL_BYTES) continue;
    total += size;
    out.push({ ...u, size });
  }
  return out;
}

/** The light reference a row keeps (drops the payload). */
export function refOf(u: ChatAttachmentUpload): ChatAttachmentRef {
  return {
    id: u.id,
    kind: u.kind,
    name: u.name,
    mime: u.mime,
    size: u.size,
    ...(u.kind === 'image' && u.thumb ? { thumb: u.thumb } : {}),
    ...(u.truncated ? { truncated: true } : {}),
  };
}
