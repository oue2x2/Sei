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
 * 261207 follow-up: the quiet window after a close is per character AND
 * surface (a Call pressed right after the chat popup still explains itself),
 * and the popup names the character when it is raised away from that
 * character's own screen (group call, WorldLink, another page).
 *
 * Rendered by components/PersonaFlaggedModal.tsx at the App root. Shape-only
 * analytics: character_moderation_popup_shown {surface} and
 * character_moderation_switch_local_clicked {surface}.
 */
import { create } from 'zustand';
import type { PersonaBlockedEvent, PersonaReasonCode, PersonaSurface } from '@shared/personaModeration';
import { sei } from '../ipcClient';
import { useUiStore, type View } from './useUiStore';

export type PersonaChoice = 'back' | 'understand';

export interface PersonaPrompt {
  mode: 'save' | 'block';
  surface: PersonaSurface;
  characterId: string | null;
  reason_code: PersonaReasonCode | null;
  reason: string | null;
  /** The character's name when the popup is raised away from its own screen; null = "this character". */
  name?: string | null;
}

interface State {
  prompt: PersonaPrompt | null;
  /** Save mode: show the popup and resolve with the player's choice. */
  ask: (verdict: { reason_code: PersonaReasonCode | null; reason: string | null }) => Promise<PersonaChoice>;
  /**
   * Block mode, off main's push. Dropped while a popup is open, and for
   * REPEAT_QUIET_MS after one for the same character and surface closed.
   * `named`: say the character's name instead of "this character"
   * (see personaPopupNamesCharacter).
   */
  showBlocked: (ev: PersonaBlockedEvent, opts?: { named?: boolean }) => void;
  /** The popup's buttons (and Esc = 'understand' in block mode, 'back' in save mode). */
  answer: (choice: PersonaChoice | 'switch_local') => void;
}

let pendingResolve: ((c: PersonaChoice) => void) | null = null;
/**
 * `characterId|surface` -> when its block popup last closed. A burst of
 * refusals from one action (the call start and its greeting, say) shows one
 * popup; a different surface is a new action and always explains itself.
 */
const lastClosed = new Map<string, number>();
const REPEAT_QUIET_MS = 3_000;

function quietKey(ev: Pick<PersonaBlockedEvent, 'characterId' | 'surface'>): string {
  return `${ev.characterId}|${ev.surface}`;
}

function track(event: string, props: Record<string, string | number | boolean | null>): void {
  try {
    sei.track(event, props);
  } catch {
    /* analytics is never load-bearing */
  }
}

/**
 * Pure: should a block push open the popup now? `closedAt` is when the popup
 * for this same character AND surface last closed. Exported for the unit test.
 */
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

/**
 * Pure: should the popup name the character ("Our system flagged Aria ...")
 * rather than say "this character"? It names it unless the player is on that
 * character's own screen (its chat, call, Draw! page or character page) with
 * nobody else on the call. WorldLink lines come from the desktop room, so
 * they always name it. `callParticipants` may or may not still hold the
 * flagged character (the voice store drops it off the same push); any OTHER
 * participant means it was a group call.
 */
export function personaPopupNamesCharacter(
  ev: Pick<PersonaBlockedEvent, 'characterId' | 'surface'>,
  view: View,
  callParticipants: readonly string[],
): boolean {
  if (ev.surface === 'worldlink') return true;
  if (callParticipants.some((id) => id !== ev.characterId)) return true;
  const own =
    ((view.kind === 'chat' || view.kind === 'voice-call' || view.kind === 'draw') && view.characterId === ev.characterId) ||
    (view.kind === 'character' && view.id === ev.characterId);
  return !own;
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

  showBlocked: (ev, opts) => {
    if (!shouldShowBlocked(get().prompt, ev, lastClosed.get(quietKey(ev)), Date.now())) return;
    track('character_moderation_popup_shown', { surface: ev.surface });
    set({
      prompt: {
        mode: 'block',
        surface: ev.surface,
        characterId: ev.characterId,
        reason_code: ev.reason_code,
        reason: ev.reason,
        name: opts?.named && ev.name.trim() ? ev.name.trim() : null,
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
    if (p.characterId) lastClosed.set(quietKey({ characterId: p.characterId, surface: p.surface }), Date.now());
    if (choice === 'switch_local') {
      track('character_moderation_switch_local_clicked', { surface: p.surface });
      useUiStore.getState().navigate({ kind: 'credits', tab: 'mykeys' });
    }
  },
}));
