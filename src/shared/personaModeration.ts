/**
 * Character persona moderation (T643a, 261207): shared types and the pure
 * helpers both main and the renderer use.
 *
 * Product call (261207): only what runs through Sei's keys is moderated, and
 * only the character's persona (never each output line). A custom character
 * whose persona OpenAI's moderation (plus a short minor-framing rule set)
 * flags as sexual content Sei's voice provider prohibits can still be created
 * and used in local mode, but nothing about it is sent to Sei cloud: no cloud
 * LLM turn, no Sei voice. The verdict comes from the proxy
 * (POST /moderation/v1/persona); the proxy also refuses a flagged persona on
 * its LLM routes, so a modified client cannot skip the check.
 *
 * See main/cloud/personaModeration.ts (client gate), the sei-proxy
 * src/moderation/ folder (verdict rules), and docs/agents/persona-moderation.md.
 */

/** Error token for an interaction refused because the persona is flagged. */
export const PERSONA_FLAGGED_TOKEN = 'CLOUD_PERSONA_FLAGGED';

/** The proxy's short reason codes (sei-proxy personaVerdict.ts). */
export const PERSONA_REASON_CODES = ['minors', 'non_consent', 'incest', 'explicit'] as const;
export type PersonaReasonCode = (typeof PERSONA_REASON_CODES)[number];

/** English reason text per code; the renderer translates these (dictionaries). */
export const PERSONA_REASON_TEXT: Record<PersonaReasonCode, string> = {
  minors: 'sexual content involving minors',
  non_consent: 'non-consensual sexual content',
  incest: 'sexual content involving family members',
  explicit: 'explicit sexual content',
};

export function isPersonaReasonCode(v: unknown): v is PersonaReasonCode {
  return typeof v === 'string' && (PERSONA_REASON_CODES as readonly string[]).includes(v);
}

/** The code for a reason text the proxy sent (the bot path only carries text). */
export function personaReasonCodeFor(text: unknown): PersonaReasonCode | null {
  if (typeof text !== 'string') return null;
  for (const code of PERSONA_REASON_CODES) if (PERSONA_REASON_TEXT[code] === text) return code;
  return null;
}

/**
 * Where an interaction was refused, for `character_moderation_popup_shown`
 * and for what the renderer tears down. 'save' is the editor's pre-save check.
 */
export const PERSONA_SURFACES = ['save', 'chat', 'call', 'game', 'minigame', 'backseat', 'worldlink'] as const;
export type PersonaSurface = (typeof PERSONA_SURFACES)[number];

/** A verdict as main hands it to the renderer (no persona text). */
export interface PersonaCheckResult {
  flagged: boolean;
  reason_code: PersonaReasonCode | null;
  /** Plain-words English reason, null when none. */
  reason: string | null;
  /** Shape only: 'sexual', 'sexual/minors', 'lexical:minor_framing', ... */
  categories: string[];
  /** Set when the check could not run (fail open): offline, not_cloud, ... */
  error_class: string | null;
}

/** Push: an interaction with a flagged character was refused on cloud. */
export interface PersonaBlockedEvent {
  characterId: string;
  name: string;
  reason_code: PersonaReasonCode | null;
  reason: string | null;
  surface: PersonaSurface;
}

/** The fields of a character the persona text is built from. */
export interface PersonaFields {
  name: string;
  description?: string | null;
  persona: { source?: string | null; expanded?: string | null };
}

/**
 * The text that is moderated: name, description, the persona source the user
 * wrote and the expanded prompt the companion actually reads (when it is not
 * just the source again). Stable for an unchanged character, so its hash is
 * the verdict's cache key; any edit changes it and the next check runs fresh.
 */
export function personaModerationText(c: PersonaFields): string {
  const name = (c.name ?? '').trim();
  const source = (c.persona?.source ?? '').trim();
  const expanded = (c.persona?.expanded ?? '').trim();
  const description = (c.description ?? '').trim();
  const parts = [`You are ${name}.`];
  if (description) parts.push(description);
  if (source) parts.push(source);
  if (expanded && expanded !== source) parts.push(expanded);
  return normalizePersonaText(parts.join('\n\n'));
}

/** Same normalization as the proxy (NFC, LF line ends, trimmed). */
export function normalizePersonaText(text: string): string {
  return text.normalize('NFC').replace(/\r\n?/g, '\n').trim();
}

// ── World NSFW label (261207) ────────────────────────────────────────────────
//
// Product call 261207 (msgs 3848/3850): a flagged persona stays public in
// World and gets a small orange "NSFW" label next to its name on the profile
// page, for every viewer. The label comes from the cloud row, so everyone sees
// the same thing:
//   characters.moderation_status       'soft_flagged' = labelled (still public;
//                                      only 'flagged' hides a row from World)
//   characters.moderation_text_provider `persona:v1:<hash16>:<verdict>`, the
//                                      verdict for the persona text whose
//                                      sha256 starts with hash16
// The app writes both when a public character is saved or published; the
// proxy's World sweep re-checks every changed public row and writes the same
// stamp, so a client cannot clear the label without the text being clean.

/** Stamp verdicts: a reason code (flagged), 'clean', or 'cleared' (an appeal was accepted). */
export type PersonaStampVerdict = PersonaReasonCode | 'clean' | 'cleared';

export const PERSONA_STAMP_PREFIX = 'persona:v1:';

/** The 16 hex chars of a persona text hash the stamp carries. */
export function personaHash16(hash: string): string {
  return hash.slice(0, 16).toLowerCase();
}

/** `persona:v1:<hash16>:<verdict>` for characters.moderation_text_provider. */
export function formatPersonaProviderStamp(hash: string, verdict: PersonaStampVerdict): string {
  return `${PERSONA_STAMP_PREFIX}${personaHash16(hash)}:${verdict}`;
}

/** The stamp's parts, or null for anything else (an older provider label, junk). */
export function parsePersonaProviderStamp(raw: unknown): { hash16: string; verdict: PersonaStampVerdict } | null {
  if (typeof raw !== 'string' || !raw.startsWith(PERSONA_STAMP_PREFIX)) return null;
  const m = /^([0-9a-f]{16}):([a-z_]+)$/.exec(raw.slice(PERSONA_STAMP_PREFIX.length));
  if (!m) return null;
  const verdict = m[2] as string;
  if (verdict !== 'clean' && verdict !== 'cleared' && !isPersonaReasonCode(verdict)) return null;
  return { hash16: m[1] as string, verdict: verdict as PersonaStampVerdict };
}

/** What the profile header shows (persona:label-state). */
export interface PersonaLabelState {
  flagged: boolean;
  reason_code: PersonaReasonCode | null;
  /** The signed-in user owns this character: the popover offers an appeal. */
  is_owner: boolean;
  /** 'sent' once this device sent an appeal for the current persona text. */
  appeal: 'none' | 'sent';
}

export const NO_PERSONA_LABEL: PersonaLabelState = { flagged: false, reason_code: null, is_owner: false, appeal: 'none' };

/** persona:appeal. `ok: false` codes: not_signed_in, forbidden, not_found, rate_limited, unavailable, network. */
export type PersonaAppealResult =
  | { ok: true; state: 'sent' | 'already' | 'not_flagged' }
  | { ok: false; code: 'not_signed_in' | 'forbidden' | 'not_found' | 'rate_limited' | 'unavailable' | 'network' };
