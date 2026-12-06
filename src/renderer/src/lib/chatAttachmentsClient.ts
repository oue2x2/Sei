/**
 * Chat attachments, the composer side (T630, GitHub issue #60). Turns a
 * picked / dropped / pasted File into a ChatAttachmentUpload:
 *   - images are decoded, downscaled to a CHAT_IMAGE_MAX_EDGE long edge and
 *     re-encoded as JPEG (EXIF gone, a PNG screenshot shrinks a lot), with a
 *     small JPEG thumbnail for the bubble and the transcript row;
 *   - text-like files are read as UTF-8 and capped;
 *   - PDFs are read as base64 (sent natively only where the model takes them).
 * The limits and gating rules are pure and live in @shared/chatAttachments;
 * main re-checks everything (src/main/ipc.ts ChatAttachmentUploadsSchema,
 * normalizeUploads).
 */
import {
  CHAT_DOC_MAX_BYTES,
  CHAT_IMAGE_MAX_EDGE,
  CHAT_IMAGE_QUALITY,
  CHAT_THUMB_EDGE,
  CHAT_THUMB_MAX_CHARS,
  CHAT_THUMB_QUALITY,
  capDocText,
  capabilityRejects,
  classifyAttachment,
  cleanAttachmentName,
  fitsMessage,
  mimeGroup,
  planImageResize,
  sizeBucket,
  type AttachCapability,
  type AttachRejectReason,
  type ChatAttachmentKind,
  type ChatAttachmentUpload,
} from '@shared/chatAttachments';
import { sei } from './ipcClient';

export type AttachSource = 'picker' | 'drop' | 'paste';

/** Quality steps tried when a re-encoded image is still over the per-file
 * payload budget (CHAT_DOC_MAX_BYTES, which main's schema enforces). */
const IMAGE_QUALITY_STEPS = [CHAT_IMAGE_QUALITY, 0.7, 0.55];

/** The checks a file must pass before any decoding, in the order a player
 * would want them explained. Pure, for the tests. */
export function screenAttachment(
  file: { name: string; type: string; size: number },
  cap: AttachCapability,
  pendingCount: number,
): { ok: true; kind: ChatAttachmentKind } | { ok: false; reason: AttachRejectReason } {
  const c = classifyAttachment(file.name, file.type, file.size);
  if (!c.ok) return c;
  const blocked = capabilityRejects(c.kind, cap);
  if (blocked) return { ok: false, reason: blocked };
  if (fitsMessage(pendingCount, 0, 0) === 'count') return { ok: false, reason: 'count' };
  return { ok: true, kind: c.kind };
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

async function blobToBase64(blob: Blob): Promise<string> {
  return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
}

function canvasOf(width: number, height: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  return c;
}

/** Draw onto white: JPEG has no alpha, and a transparent PNG would turn black. */
function draw(bitmap: ImageBitmap, width: number, height: number): HTMLCanvasElement {
  const c = canvasOf(width, height);
  const ctx = c.getContext('2d');
  if (!ctx) throw new Error('no 2d context');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, width, height);
  return c;
}

function toJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('encode failed'))), 'image/jpeg', quality);
  });
}

async function prepareImage(file: File): Promise<{ data: string; size: number; thumb?: string }> {
  const bitmap = await createImageBitmap(file);
  try {
    const plan = planImageResize(bitmap.width, bitmap.height, CHAT_IMAGE_MAX_EDGE);
    const full = draw(bitmap, plan.width, plan.height);
    let blob: Blob | null = null;
    for (const q of IMAGE_QUALITY_STEPS) {
      blob = await toJpeg(full, q);
      if (blob.size <= CHAT_DOC_MAX_BYTES) break;
    }
    if (!blob || blob.size > CHAT_DOC_MAX_BYTES) throw new SizeError();
    const t = planImageResize(bitmap.width, bitmap.height, CHAT_THUMB_EDGE);
    const thumbUrl = draw(bitmap, t.width, t.height).toDataURL('image/jpeg', CHAT_THUMB_QUALITY);
    const thumb = thumbUrl.startsWith('data:image/jpeg;base64,') && thumbUrl.length <= CHAT_THUMB_MAX_CHARS ? thumbUrl : undefined;
    return { data: await blobToBase64(blob), size: blob.size, ...(thumb ? { thumb } : {}) };
  } finally {
    bitmap.close();
  }
}

class SizeError extends Error {}

function newId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  }
}

/** Nameless clipboard images get a readable name. */
function nameFor(file: File, kind: ChatAttachmentKind): string {
  const fallback = kind === 'image' ? 'pasted-image.jpg' : 'file';
  return cleanAttachmentName(file.name || fallback, fallback);
}

function track(event: string, props: Record<string, string | number | boolean | null>): void {
  try {
    sei.track(event, props);
  } catch {
    /* analytics never blocks the composer */
  }
}

export interface PrepareResult {
  added: ChatAttachmentUpload[];
  rejected: AttachRejectReason[];
}

/**
 * Prepare files for the composer. `pending` is what is already attached, so
 * the count and total budget hold across several picks. Files are prepared
 * one at a time (an image decode is the heavy part).
 */
export async function prepareAttachments(
  files: readonly File[],
  pending: readonly ChatAttachmentUpload[],
  cap: AttachCapability,
  source: AttachSource,
): Promise<PrepareResult> {
  const added: ChatAttachmentUpload[] = [];
  const rejected: AttachRejectReason[] = [];
  let total = pending.reduce((n, a) => n + a.size, 0);
  const reject = (reason: AttachRejectReason): void => {
    rejected.push(reason);
    track('chat_attachment_rejected', { reason });
  };
  for (const file of files) {
    const screen = screenAttachment(file, cap, pending.length + added.length);
    if (!screen.ok) {
      reject(screen.reason);
      continue;
    }
    const kind = screen.kind;
    let upload: ChatAttachmentUpload;
    try {
      if (kind === 'image') {
        const img = await prepareImage(file);
        upload = { id: newId(), kind, name: nameFor(file, kind), mime: 'image/jpeg', ...img };
      } else if (kind === 'text') {
        const capped = capDocText(await file.text());
        upload = {
          id: newId(),
          kind,
          name: nameFor(file, kind),
          mime: 'text/plain',
          data: capped.text,
          size: new TextEncoder().encode(capped.text).length,
          ...(capped.truncated ? { truncated: true } : {}),
        };
        if (!capped.text.trim()) {
          reject('read_failed');
          continue;
        }
      } else {
        const data = await blobToBase64(file);
        upload = { id: newId(), kind, name: nameFor(file, kind), mime: 'application/pdf', data, size: file.size };
      }
    } catch (err) {
      reject(err instanceof SizeError ? 'size' : 'read_failed');
      continue;
    }
    const fit = fitsMessage(pending.length + added.length, total, upload.size);
    if (fit) {
      reject(fit);
      continue;
    }
    total += upload.size;
    added.push(upload);
    track('chat_attachment_added', {
      kind,
      mime_group: mimeGroup(file.name, file.type),
      size_bucket: sizeBucket(file.size),
      source,
    });
  }
  return { added, rejected };
}

/** Inline copy for a rejected file. One line, the most useful reason first. */
export function rejectReasonOrder(reasons: readonly AttachRejectReason[]): AttachRejectReason | null {
  const order: AttachRejectReason[] = ['no_vision', 'no_pdf', 'count', 'total', 'size', 'type', 'read_failed'];
  return order.find((r) => reasons.includes(r)) ?? null;
}
