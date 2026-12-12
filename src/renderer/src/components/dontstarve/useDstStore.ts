/**
 * useDstStore — renderer mirror of the Don't Starve Together install state
 * and per-character survivor picks (game adapters M2, 260908). Main owns the
 * truth (src/main/games/dontstarve); this store caches what the launch panel,
 * the setup modal body and the settings section show, and forwards the
 * install / launch / pick actions over the dst:* channels.
 *
 * 261212: also the "When a companion dies" pick (UserConfig.dst_death_mode),
 * shown on the game page (launch panel + dashboard). It lives in the user
 * config, not a dst:* channel: main reads it when Launch starts a session.
 */
import { create } from 'zustand';
import type { DstInstallState, DstSurvivorPick } from '@shared/dstIpc';
import type { UserConfig } from '@shared/characterSchema';
import { sei } from '../../lib/ipcClient';

interface DstApi {
  dstInstallState(): Promise<DstInstallState>;
  dstInstall(): Promise<DstInstallState>;
  dstLaunch(): Promise<void>;
  dstOpenAppManagement(): Promise<void>;
  dstSurvivorGet(characterId: string): Promise<DstSurvivorPick>;
  dstSurvivorSet(characterId: string, prefab: string | null): Promise<DstSurvivorPick>;
  onDstInstallProgress(cb: (s: DstInstallState) => void): () => void;
  getConfig(): Promise<UserConfig>;
  saveConfig(c: UserConfig): Promise<unknown>;
}

export type DstDeathMode = 'respawn' | 'ghost';

/** The preload members may not exist in an older build; one narrow cast. */
function api(): Partial<DstApi> {
  return sei as unknown as Partial<DstApi>;
}

interface DstStoreState {
  install: DstInstallState | null;
  installBusy: boolean;
  launching: boolean;
  /** characterId -> pick (absent = not asked yet). */
  survivors: Record<string, DstSurvivorPick | undefined>;
  survivorBusy: Record<string, boolean | undefined>;
  refreshInstall: () => Promise<DstInstallState | null>;
  runInstall: () => Promise<DstInstallState | null>;
  launchGame: () => Promise<void>;
  /** macOS: open the App Management privacy pane (the install's EPERM fix). */
  openAppManagement: () => Promise<void>;
  loadSurvivor: (characterId: string) => Promise<DstSurvivorPick | null>;
  setSurvivor: (characterId: string, prefab: string | null) => Promise<void>;
  /** null until loaded. Unset in the config = 'respawn' (the default). */
  deathMode: DstDeathMode | null;
  loadDeathMode: () => Promise<DstDeathMode | null>;
  /** Optimistic; rolls back when the save fails. */
  setDeathMode: (mode: DstDeathMode) => Promise<void>;
}

let offProgress: (() => void) | null = null;

/**
 * What a detection pass may do to the state on screen (260925). Detection
 * never reports an install error (it only reads the disk), so before this the
 * 3 s poll in useDstSetupSteps replaced a failed install's error with a plain
 * "found, helper missing" within 3 s: on the v0.6.5-beta.2 playtest the macOS
 * App Management explanation flashed and the step went back to "Add Sei's
 * helper" before it could be read. An error now stays until the helper is
 * actually in the game (the player fixed it some other way), the game is no
 * longer found, or the player presses Try again (runInstall). A pass that
 * lands while an install runs is dropped for the same reason.
 */
export function mergeDetected(current: DstInstallState | null, detected: DstInstallState, installBusy: boolean): DstInstallState | null {
  if (installBusy) return current;
  if (current?.kind === 'error') {
    // "In the game" = what the helper step counts as done (260925): an older
    // helper waiting on the macOS grant, or a disabled one, has not resolved
    // a refused Update helper / Turn the helper back on click.
    const resolved =
      detected.kind === 'not_found' ||
      (detected.kind === 'found' && detected.modInstalled && detected.enabled && !detected.grantNeeded);
    if (!resolved) return current;
  }
  return detected;
}

export const useDstStore = create<DstStoreState>((set, get) => {
  try {
    offProgress = api().onDstInstallProgress?.((s) => set({ install: s })) ?? null;
  } catch {
    /* preload without the bridge */
  }
  return {
    install: null,
    installBusy: false,
    launching: false,
    survivors: {},
    survivorBusy: {},
    deathMode: null,

    refreshInstall: async () => {
      const fn = api().dstInstallState;
      if (!fn) return null;
      // An install in flight owns `install` (its progress pushes and its
      // result); a detection pass racing it would flash the plain button.
      if (get().installBusy) return get().install;
      try {
        const s = await fn();
        const next = mergeDetected(get().install, s, get().installBusy);
        if (next !== get().install) set({ install: next });
        return next;
      } catch {
        return null;
      }
    },

    runInstall: async () => {
      const fn = api().dstInstall;
      if (!fn || get().installBusy) return null;
      set({ installBusy: true, install: { kind: 'installing', step: 'copying' } });
      try {
        const s = await fn();
        set({ install: s });
        return s;
      } catch (err) {
        const s: DstInstallState = { kind: 'error', error: 'GAME_INSTALL_FAILED', message: (err as Error).message };
        set({ install: s });
        return s;
      } finally {
        set({ installBusy: false });
      }
    },

    launchGame: async () => {
      const fn = api().dstLaunch;
      if (!fn || get().launching) return;
      set({ launching: true });
      try {
        await fn();
      } catch {
        /* Steam is not installed or refused the URL; the panel copy covers it */
      } finally {
        setTimeout(() => set({ launching: false }), 1500);
      }
    },

    openAppManagement: async () => {
      try {
        await api().dstOpenAppManagement?.();
      } catch {
        /* nothing to show; the step already names the pane */
      }
    },

    loadSurvivor: async (characterId) => {
      const fn = api().dstSurvivorGet;
      if (!fn) return null;
      if (get().survivorBusy[characterId]) return get().survivors[characterId] ?? null;
      set((s) => ({ survivorBusy: { ...s.survivorBusy, [characterId]: true } }));
      try {
        const pick = await fn(characterId);
        set((s) => ({ survivors: { ...s.survivors, [characterId]: pick } }));
        return pick;
      } catch {
        return null;
      } finally {
        set((s) => ({ survivorBusy: { ...s.survivorBusy, [characterId]: false } }));
      }
    },

    setSurvivor: async (characterId, prefab) => {
      const fn = api().dstSurvivorSet;
      if (!fn) return;
      set((s) => ({ survivorBusy: { ...s.survivorBusy, [characterId]: true } }));
      try {
        const pick = await fn(characterId, prefab);
        set((s) => ({ survivors: { ...s.survivors, [characterId]: pick } }));
      } catch {
        /* keep the previous pick */
      } finally {
        set((s) => ({ survivorBusy: { ...s.survivorBusy, [characterId]: false } }));
      }
    },

    loadDeathMode: async () => {
      const fn = api().getConfig;
      if (!fn) return null;
      try {
        const cfg = await fn();
        const mode: DstDeathMode = cfg?.dst_death_mode === 'ghost' ? 'ghost' : 'respawn';
        set({ deathMode: mode });
        return mode;
      } catch {
        return null;
      }
    },

    setDeathMode: async (mode) => {
      const { getConfig, saveConfig } = api();
      const prev = get().deathMode;
      if (!getConfig || !saveConfig || mode === prev) return;
      set({ deathMode: mode });
      try {
        // Read-merge-write the whole config, as every other renderer writer does.
        const cfg = await getConfig();
        await saveConfig({ ...cfg, dst_death_mode: mode });
      } catch {
        if (get().deathMode === mode) set({ deathMode: prev });
      }
    },
  };
});

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    offProgress?.();
    offProgress = null;
  });
}
