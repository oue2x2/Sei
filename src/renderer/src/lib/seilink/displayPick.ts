/**
 * The room display picker's flow (261206, T631, GitHub issue #61).
 *
 * `askRoomDisplay` runs before every host start from the app (seilinkFlow
 * `moveIn` and MoveInSheet `confirm`, the two callers of startSeilinkHost),
 * so the choice comes before the host, her entrance and the first-link intro. With one display it asks nothing. With
 * more it puts the picker up (SeilinkFlowHost renders DisplayPickerView from
 * `useDisplayPickStore`) and waits: a pick is remembered by main
 * (main/seilink/roomDisplay.ts) and the start goes on; Esc or Cancel stops it.
 * Starts main makes on its own (app start, account switch, a login launch)
 * never come here, so they never ask.
 */
import { create } from 'zustand';
import { displayPickerNeeded, type RoomDisplayChoices } from '@shared/seilinkDisplay';
import { sei } from '../ipcClient';

export interface DisplayPickRequest {
  seq: number;
  characterId: string;
  choices: RoomDisplayChoices;
}

interface DisplayPickState {
  request: DisplayPickRequest | null;
}

export const useDisplayPickStore = create<DisplayPickState>(() => ({ request: null }));

let seq = 0;
let pending: { seq: number; resolve: (key: string | null) => void } | null = null;

/** The picker's answer: a key, or null when it was dismissed. Stale answers are ignored. */
export function answerDisplayPick(requestSeq: number, key: string | null): void {
  if (!pending || pending.seq !== requestSeq) return;
  const p = pending;
  pending = null;
  useDisplayPickStore.setState({ request: null });
  p.resolve(key);
}

/**
 * Before a host start from the app: 'go' (one display, the picker answered, or no bridge) or
 * 'cancel' (the picker was dismissed). Never throws; a failed read goes on with the
 * remembered display, which is what main uses anyway.
 */
export async function askRoomDisplay(characterId: string): Promise<'go' | 'cancel'> {
  if (!sei.seilinkDisplayChoices) return 'go';
  let choices: RoomDisplayChoices;
  try {
    choices = await sei.seilinkDisplayChoices();
  } catch {
    return 'go';
  }
  if (!displayPickerNeeded({ displayCount: choices.options.length, interactive: true })) return 'go';
  // A picker still up from an earlier start is dismissed by the new one.
  if (pending) answerDisplayPick(pending.seq, null);
  const mine = ++seq;
  const key = await new Promise<string | null>((resolve) => {
    pending = { seq: mine, resolve };
    useDisplayPickStore.setState({ request: { seq: mine, characterId, choices } });
    try {
      sei.seilinkDisplayPickerShown?.();
    } catch {
      /* analytics only */
    }
  });
  try {
    // False for a display that went away while the picker was up: main keeps the old choice.
    await sei.seilinkDisplayChoose?.(key);
  } catch {
    /* the start still goes on with whatever main has */
  }
  return key === null ? 'cancel' : 'go';
}
