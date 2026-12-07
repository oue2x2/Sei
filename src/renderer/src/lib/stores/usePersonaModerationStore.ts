/**
 * Persona moderation popup state (T643a, 261207). One popup, two modes:
 *
 *   - 'save': the editor's pre-save check flagged the persona (create,
 *     manual persona save, Regenerate). Go back = do not save; I understand =
 *     save it anyway, local only (no cloud expansion). `ask()` resolves with
 *     the choice.
 *   - 'block': main refused a cloud interaction with a flagged character
 *     (moderation:persona-blocked push). I understand closes it; Switch to
 *     local mode opens Playtime on the My keys tab, the same place the credit
 *     wall's own-key option goes.
 *
 * Rendered by components/PersonaFlaggedModal.tsx at the App root. Shape-only
 * analytics: character_moderation_popup_shown {surface} and
 * character_moderation_switch_local_clicked {surface}.
 */
import { create } from 'zustand';
import type { PersonaBlockedEvent, PersonaReasonCode, PersonaSurface } from '@shared/personaModeration';
import { sei } from '../ipcClient';
import { useUiStore } from './useUiStore';

export type PersonaChoice = 'back' | 'understand';

export interface PersonaPrompt {
  mode: 'save' | 'block';
  surface: PersonaSurface;
  characterId: string | null;
  reason_code: PersonaReasonCode | null;
  reason: string | null;
}

interface State {
  prompt: PersonaPrompt | null;
  /** Save mode: show the popup and resolve with the player's choice. */
  ask: (verdict: { reason_code: PersonaReasonCode | null; reason: string | null }) => Promise<PersonaChoice>;
  /** Block mode, off main's push. Repeats for the same character while open are dropped. */
  showBlocked: (ev: PersonaBlockedEvent) => void;
  /** The popup's buttons (and Esc = 'understand' in block mode, 'back' in save mode). */
  answer: (choice: PersonaChoice | 'switch_local') => void;
}

let pendingResolve: ((c: PersonaChoice) => void) | null = null;
/** characterId -> when its block popup last closed (a burst of refusals from one action shows one popup). */
const lastClosed = new Map<string, number>();
const REPEAT_QUIET_MS = 3_000;

function track(event: string, props: Record<string, string | number | boolean | null>): void {
  try {
    sei.track(event, props);
  } catch {
    /* analytics is never load-bearing */
  }
}

/** Pure: should a block push open the popup now? Exported for the unit test. */
export function shouldShowBlocked(
  current: PersonaPrompt | null,
  ev: Pick<PersonaBlockedEvent, 'characterId'>,
  closedAt: number | undefined,
  now: number,
): boolean {
  if (current) return false; // one popup at a time; the open one already says it
  if (closedAt !== undefined && now - closedAt < REPEAT_QUIET_MS) return false;
  return !!ev.characterId;
}

export const usePersonaModerationStore = create<State>((set, get) => ({
  prompt: null,

  ask: (verdict) => {
    // A second ask while one is open answers the first 'back' (never strand a caller).
    pendingResolve?.('back');
    track('character_moderation_popup_shown', { surface: 'save' });
    set({ prompt: { mode: 'save', surface: 'save', characterId: null, ...verdict } });
    return new Promise<PersonaChoice>((resolve) => {
      pendingResolve = resolve;
    });
  },

  showBlocked: (ev) => {
    if (!shouldShowBlocked(get().prompt, ev, lastClosed.get(ev.characterId), Date.now())) return;
    track('character_moderation_popup_shown', { surface: ev.surface });
    set({
      prompt: {
        mode: 'block',
        surface: ev.surface,
        characterId: ev.characterId,
        reason_code: ev.reason_code,
        reason: ev.reason,
      },
    });
  },

  answer: (choice) => {
    const p = get().prompt;
    if (!p) return;
    set({ prompt: null });
    if (p.mode === 'save') {
      const resolve = pendingResolve;
      pendingResolve = null;
      resolve?.(choice === 'understand' ? 'understand' : 'back');
      return;
    }
    if (p.characterId) lastClosed.set(p.characterId, Date.now());
    if (choice === 'switch_local') {
      track('character_moderation_switch_local_clicked', { surface: p.surface });
      useUiStore.getState().navigate({ kind: 'credits', tab: 'mykeys' });
    }
  },
}));
