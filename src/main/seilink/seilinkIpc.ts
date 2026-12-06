/**
 * SeiLink IPC (261104, host pass): packs, per-companion room get/set, the
 * room-changed push, the dev preview window (dev flag only), and the desktop
 * host's start/stop/status (host/seilinkHost.ts).
 */
import { BrowserWindow, ipcMain } from 'electron';
import { IpcChannel } from '../../shared/ipc';
import { listPacks, publicPack, seilinkDevEnabled, seilinkDevInfo } from './packs';
import { seilinkAvailability, seilinkEnabled } from './gate';
import { getRoomPayload, isRoomCharacterId, onRoomChange, setRoomState } from './roomStore';
import { seilinkHostStatus, sendSeilinkVoice, pressSeilinkPin, setSeilinkActivity, setSeilinkFloatMode, setSeilinkIdleLines, startSeilinkHost, stopSeilinkHost } from './host/seilinkHost';
import { isFloatMode, isFloatSource } from '../../shared/seilinkPin';
import { ANIMA_TRIGGERS, isAnimaShownKind, type AnimaTrigger } from '../../shared/anima';
import { live2dManifestShape } from '../../shared/live2dParams';
import { anima, readAnimaCutout } from '../anima/animaRuntime';
import { isEditorSessionToken, onRoomEditorClosed, onRoomEditorOpened } from './roomReaction';
import { onTogetherClosed, onTogetherOpened, onTogetherSync } from './decorateTogether';
import { setTogetherSink } from './editorTogether';
import { openAtLoginState, setOpenAtLogin } from './openAtLogin';
import type { OpenAtLoginUiSurface } from '../../shared/openAtLogin';
import { chooseRoomDisplay, notePickerShown, roomDisplayChoices } from './roomDisplay';

let previewWin: BrowserWindow | null = null;
let registered = false;

/** Once per process (ipcMain.handle throws on a second handler for a channel). */
export function registerSeilinkIpc(opts: { preloadPath: string; rendererTarget: () => string }): void {
  if (registered) return;
  registered = true;
  // 261105 (T336): her edits and the session counters, to the editor (it filters by its token).
  setTogetherSink((ev) => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send(IpcChannel.seilink.editorEvent, ev);
    }
  });
  onRoomChange((characterId) => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send(IpcChannel.seilink.roomChanged, characterId);
    }
  });

  ipcMain.handle(IpcChannel.seilink.devInfo, async () => seilinkDevInfo());

  ipcMain.handle(IpcChannel.seilink.packs, async () => (await listPacks()).map(publicPack));

  ipcMain.handle(IpcChannel.seilink.roomGet, async (_e, characterId: unknown) => {
    if (!isRoomCharacterId(characterId)) throw new Error('SEILINK_BAD_ID');
    return getRoomPayload(characterId);
  });

  ipcMain.handle(IpcChannel.seilink.roomSet, async (_e, args: unknown) => {
    const a = args as { characterId?: unknown; state?: unknown } | null;
    if (!isRoomCharacterId(a?.characterId)) throw new Error('SEILINK_BAD_ID');
    await setRoomState(a.characterId, a.state);
    return getRoomPayload(a.characterId);
  });

  // Desktop host. Start throws SEILINK_DISABLED while SeiLink is off (gate.ts).
  ipcMain.handle(IpcChannel.seilink.hostStart, async (_e, characterId: unknown, opts: unknown) => {
    if (!isRoomCharacterId(characterId)) throw new Error('SEILINK_BAD_ID');
    const o = typeof opts === 'object' && opts !== null ? (opts as { firstRoom?: unknown; entrance?: unknown }) : {};
    return startSeilinkHost(characterId, { firstRoom: o.firstRoom === true, ...(o.entrance === 'first_link' ? { entrance: 'first_link' as const } : {}) });
  });
  // 261106: the WorldLink intro's failure path stops with `link_failed` (the move-in is cleared the same way).
  ipcMain.handle(IpcChannel.seilink.hostStop, async (_e, opts: unknown) =>
    stopSeilinkHost((opts as { reason?: unknown } | null)?.reason === 'link_failed' ? 'link_failed' : 'user_stop'),
  );
  ipcMain.handle(IpcChannel.seilink.hostStatus, async () => seilinkHostStatus());
  // 261107: the profile's Idle lines toggle (the dock's deafen flag, inverted).
  ipcMain.handle(IpcChannel.seilink.setIdleLines, async (_e, on: unknown) => {
    if (typeof on !== 'boolean') throw new Error('SEILINK_BAD_ARG');
    return setSeilinkIdleLines(on);
  });
  // 261120 / 261207: a pin press (the overlay's "Back to the room", the call bar's pin; the dock's goes through the host).
  ipcMain.handle(IpcChannel.seilink.pinPress, async (_e, args: unknown) => {
    const via = (args as { via?: unknown } | null)?.via;
    return pressSeilinkPin(via === 'call' ? 'call' : 'overlay');
  });
  // 261207: Float on top from a list (Settings, the room editor).
  ipcMain.handle(IpcChannel.seilink.floatSet, async (_e, args: unknown) => {
    const a = args as { mode?: unknown; via?: unknown } | null;
    if (!isFloatMode(a?.mode)) throw new Error('SEILINK_BAD_ARG');
    return setSeilinkFloatMode(a.mode, isFloatSource(a?.via) && (a.via === 'settings' || a.via === 'editor') ? a.via : 'settings');
  });
  // 261207: a call, share or game is live with her (CallOverlayPusher).
  ipcMain.on(IpcChannel.seilink.activity, (_e, args: unknown) => {
    const a = args as { characterId?: unknown; active?: unknown } | null;
    const id = typeof a?.characterId === 'string' && isRoomCharacterId(a.characterId) ? a.characterId : null;
    setSeilinkActivity(id, a?.active === true);
  });
  ipcMain.handle(IpcChannel.seilink.availability, async () => seilinkAvailability());
  // 261107: "Open on login" (openAtLogin.ts). Main sends the analytics.
  ipcMain.handle(IpcChannel.seilink.loginItemGet, async () => openAtLoginState());
  ipcMain.handle(IpcChannel.seilink.loginItemSet, async (_e, args: unknown) => {
    const a = args as { enabled?: unknown; surface?: unknown } | null;
    if (typeof a?.enabled !== 'boolean') throw new Error('SEILINK_BAD_ARGS');
    const surface: OpenAtLoginUiSurface = a.surface === 'setup' ? 'setup' : 'settings';
    return setOpenAtLogin(a.enabled, surface);
  });
  // 261206 (T631): the room display picker (roomDisplay.ts). Main sends the analytics.
  ipcMain.handle(IpcChannel.seilink.displayChoices, async () => roomDisplayChoices());
  ipcMain.handle(IpcChannel.seilink.displayChoose, async (_e, key: unknown) => {
    if (key !== null && (typeof key !== 'string' || key.length > 64)) throw new Error('SEILINK_BAD_ARGS');
    return chooseRoomDisplay(key);
  });
  ipcMain.on(IpcChannel.seilink.displayPickerShown, () => notePickerShown());

  // 261105 Anima: her face set. Only while SeiLink is on: nobody else starts a bake.
  ipcMain.handle(IpcChannel.seilink.animaPrepare, async (_e, args: unknown) => {
    const a = args as { characterId?: unknown; trigger?: unknown } | null;
    if (!isRoomCharacterId(a?.characterId)) throw new Error('SEILINK_BAD_ID');
    const trigger = ANIMA_TRIGGERS.includes(a.trigger as AnimaTrigger) ? (a.trigger as AnimaTrigger) : 'editor';
    if (!seilinkEnabled()) return anima.status(a.characterId);
    // Answer at once; the bake and the download run in the background (status pushes follow).
    void anima.prepare(a.characterId, trigger);
    return anima.status(a.characterId);
  });
  ipcMain.handle(IpcChannel.seilink.animaStatus, async (_e, characterId: unknown) => {
    if (!isRoomCharacterId(characterId)) throw new Error('SEILINK_BAD_ID');
    return anima.status(characterId);
  });
  // 261110: her voice in this window started or stopped; her mouth moves on the desktop too.
  ipcMain.on(IpcChannel.seilink.voice, (_e, args: unknown) => {
    const a = args as { characterId?: unknown; speaking?: unknown } | null;
    if (isRoomCharacterId(a?.characterId)) sendSeilinkVoice(a.characterId, a.speaking === true);
  });
  // 261118: her cloud cut-out (no face to animate), while it is still of her current picture.
  ipcMain.handle(IpcChannel.seilink.animaCutout, async (_e, characterId: unknown) => {
    if (!isRoomCharacterId(characterId)) return null;
    return readAnimaCutout(characterId);
  });
  ipcMain.on(IpcChannel.seilink.animaShown, (_e, args: unknown) => {
    const a = args as { characterId?: unknown; kind?: unknown } | null;
    if (!isRoomCharacterId(a?.characterId) || !isAnimaShownKind(a?.kind)) return;
    const id = a.characterId;
    const kind = a.kind;
    if (kind !== 'live2d') {
      anima.noteShown(id, kind, 'editor');
      return;
    }
    // 261122: a Live2D model's resolved parameters (shape only).
    void import('../avatar/avatarStore')
      .then((m) => m.getAvatarManifest(id))
      .catch(() => null)
      .then((manifest) => anima.noteShown(id, kind, 'editor', live2dManifestShape(manifest)));
  });

  // 261105 (T335): the companion editor's session, for her one reaction line to the edits.
  ipcMain.on(IpcChannel.seilink.editorSession, (_e, args: unknown) => {
    const a = args as { phase?: unknown; token?: unknown; characterId?: unknown } | null;
    if (!isEditorSessionToken(a?.token)) return;
    if (a.phase === 'open' && isRoomCharacterId(a.characterId)) {
      onRoomEditorOpened(a.token, a.characterId);
      void onTogetherOpened(a.token, a.characterId).catch((err) => console.warn(`[seilink] editor open: ${(err as Error).message}`));
    } else if (a.phase === 'close') {
      const together = onTogetherClosed(a.token);
      onRoomEditorClosed(a.token, together);
    }
  });

  // 261105 (T336): the editor's unsaved room, so her turns and live lines see what the player sees.
  ipcMain.on(IpcChannel.seilink.editorSync, (_e, args: unknown) => {
    const a = args as { token?: unknown; characterId?: unknown; state?: unknown } | null;
    if (!isEditorSessionToken(a?.token) || !isRoomCharacterId(a?.characterId)) return;
    void onTogetherSync(a.token, a.characterId, a.state).catch((err) => console.warn(`[seilink] editor sync: ${(err as Error).message}`));
  });

  ipcMain.handle(IpcChannel.seilink.openPreview, async () => {
    if (!seilinkDevEnabled()) return false;
    openSeilinkPreview(opts);
    return true;
  });
}

/** The dev preview window (RoomCanvas full size with a time switch and tint picker). */
export function openSeilinkPreview(opts: { preloadPath: string; rendererTarget: () => string }): BrowserWindow | null {
  if (!seilinkDevEnabled()) return null;
  if (previewWin && !previewWin.isDestroyed()) {
    previewWin.focus();
    return previewWin;
  }
  previewWin = new BrowserWindow({
    width: 1280,
    height: 760,
    title: 'SeiLink room preview (dev)',
    backgroundColor: '#14161c',
    webPreferences: { preload: opts.preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  previewWin.on('closed', () => {
    previewWin = null;
  });
  const t = opts.rendererTarget();
  if (/^(https?|file):\/\//.test(t)) void previewWin.loadURL(`${t}${t.includes('?') ? '&' : '?'}seilink=1`);
  else void previewWin.loadFile(t, { search: 'seilink=1' });
  return previewWin;
}
