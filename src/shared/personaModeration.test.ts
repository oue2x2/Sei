// Persona moderation shared helpers (T643a, 261207). Synthetic text only.
import { describe, expect, it } from 'vitest';
import {
  PERSONA_REASON_CODES,
  PERSONA_REASON_TEXT,
  isPersonaReasonCode,
  normalizePersonaText,
  personaModerationText,
  personaReasonCodeFor,
  formatPersonaProviderStamp,
  parsePersonaProviderStamp,
  personaHash16,
} from './personaModeration';

describe('personaModerationText', () => {
  it('name, description, source and expanded, in that order', () => {
    expect(
      personaModerationText({
        name: ' Mira ',
        description: 'A lighthouse keeper.',
        persona: { source: 'quiet, dry humour', expanded: 'Mira keeps the light and says little.' },
      }),
    ).toBe('You are Mira.\n\nA lighthouse keeper.\n\nquiet, dry humour\n\nMira keeps the light and says little.');
  });

  it('expanded equal to source is not repeated; empty parts are skipped', () => {
    expect(personaModerationText({ name: 'Mira', persona: { source: 'same', expanded: 'same' } })).toBe('You are Mira.\n\nsame');
    expect(personaModerationText({ name: 'Mira', description: null, persona: { source: null, expanded: '  ' } })).toBe('You are Mira.');
  });

  it('is stable across line endings and Unicode forms (same verdict key)', () => {
    const a = personaModerationText({ name: 'Zoé', persona: { source: 'a\r\nb' } });
    const b = personaModerationText({ name: 'Zoé', persona: { source: 'a\nb' } });
    expect(a).toBe(b);
    expect(normalizePersonaText('  x\r\ny  ')).toBe('x\ny');
  });
});

describe('reason codes', () => {
  it('every code has plain text and round-trips from it', () => {
    for (const code of PERSONA_REASON_CODES) {
      expect(PERSONA_REASON_TEXT[code]).toBeTruthy();
      expect(PERSONA_REASON_TEXT[code]).not.toContain('—');
      expect(personaReasonCodeFor(PERSONA_REASON_TEXT[code])).toBe(code);
      expect(isPersonaReasonCode(code)).toBe(true);
    }
    expect(personaReasonCodeFor('something else')).toBeNull();
    expect(personaReasonCodeFor(undefined)).toBeNull();
    expect(isPersonaReasonCode('violence')).toBe(false);
  });
});

describe('persona provider stamp (World NSFW label, 261207)', () => {
  const hash = 'ABCDEF0123456789' + 'f'.repeat(48);

  it('formats persona:v1:<hash16>:<verdict> from a full hash', () => {
    expect(personaHash16(hash)).toBe('abcdef0123456789');
    expect(formatPersonaProviderStamp(hash, 'explicit')).toBe('persona:v1:abcdef0123456789:explicit');
    expect(formatPersonaProviderStamp(hash, 'clean')).toBe('persona:v1:abcdef0123456789:clean');
  });

  it('round-trips every verdict', () => {
    for (const v of [...PERSONA_REASON_CODES, 'clean', 'cleared'] as const) {
      expect(parsePersonaProviderStamp(formatPersonaProviderStamp(hash, v))).toEqual({ hash16: 'abcdef0123456789', verdict: v });
    }
  });

  it('rejects anything else (older provider labels, bad hash, unknown verdict)', () => {
    for (const raw of [
      null,
      undefined,
      42,
      '',
      'moderation-disabled',
      'openai-omni-moderation-latest',
      'persona:v1:abcdef012345678:clean',
      'persona:v1:ABCDEF0123456789:clean',
      'persona:v1:abcdef0123456789:spicy',
      'persona:v2:abcdef0123456789:clean',
      'persona:v1:abcdef0123456789:clean:extra',
    ]) {
      expect(parsePersonaProviderStamp(raw)).toBeNull();
    }
  });
});
