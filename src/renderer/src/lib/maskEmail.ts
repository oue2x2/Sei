/**
 * Mask an address for display on the email-code step (261206).
 *
 * Enough of it to recognise which inbox to open, not enough to read the whole
 * address off a screenshot or a stream: the first two characters of the local
 * part, then `**`, then the domain. A one- or two-character local part keeps
 * only its first character, so the mask never shows the entire local part.
 *
 *   player@example.com -> pl**@example.com
 *   ab@example.com     -> a**@example.com
 *
 * The ChatGPT code step does not use this: its hint arrives already masked
 * from the proxy (`email_hint`) and is shown as given.
 */
export function maskEmail(email: string): string {
  const trimmed = email.trim();
  const at = trimmed.lastIndexOf('@');
  if (at <= 0) return trimmed;
  // Code points, not UTF-16 units, so a non-Latin local part is not cut mid-character.
  const local = Array.from(trimmed.slice(0, at));
  const keep = local.length <= 2 ? 1 : 2;
  return `${local.slice(0, keep).join('')}**${trimmed.slice(at)}`;
}
