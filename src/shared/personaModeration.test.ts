// Persona moderation shared helpers (T643a, 261207). Synthetic text only.
import { describe, expect, it } from 'vitest';
import {
  PERSONA_REASON_CODES,
  PERSONA_REASON_TEXT,
  isPersonaReasonCode,
  normalizePersonaText,
  personaModerationText,
  personaReasonCodeFor,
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
