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
