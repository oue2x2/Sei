/**
 * Preload — typed RendererApi bridge.
 * Sources: RESEARCH §Pattern 2, PATTERNS §src/preload/index.ts, CONTEXT D-17.
 *
 * Exposes skin + wizard channels alongside bot / chars / config. The
 * wizardCancel binding is the IPC-crossing abort path for in-flight installs
 * — a renderer-local AbortController can't reach the child process running
 * fabric-installer.
 */
// 261207 (T651): first, so the preload_start launch phase is stamped before
// the rest of the preload evaluates (preloadStart.ts).
import './preloadStart';
import { markPreloadDone } from './launchMarks';
import { contextBridge, ipcRenderer as rawIpcRenderer } from 'electron';
import type { FaceCue } from '../shared/facepack';
import {
  IpcChannel,
  type RendererApi,
  type BotStatus,
  type VisionCapability,
  type LlmCapability,
  type LanState,
  type LogBatch,
  type WizardProgressEvent,
  type ExpansionProgressEvent,
  type UpdateAvailableEvent,
  type UpdateProgressEvent,
  type UpdateDownloadedEvent,
  type WhatsNewEvent,
  type StartupPopupInfo,
  type ScopeChangedEvent,
  type AuthState,
  type SyncStatusPushEvent,
  type CreditsStatus,
  type CreditsHardStopEvent,
  type SpendAlertPush,
  type ChatMessagePush,
  type CallOverlayState,
  type AvatarManifest,
  type BotActionPush,
  type GenProgressEvent,
  type WorldState,
  type GameDashboardSnapshot,
} from '../shared/ipc';
import type { ChatgptStatus } from '../shared/chatgptPlan';
import type { OverlayPointerSample } from '../shared/overlayPointer';
import type { PopupAction } from '../shared/popupActions';
import type { SeilinkAvailability, SeilinkHostStatus, SeilinkOpenEditor } from '../shared/seilinkHost';
import type { SeilinkEditorEvent } from '../shared/seilinkTogether';
import type { AnimaStatus } from '../shared/anima';
import type { AvatarLibraryView } from '../shared/avatarLibrary';
import type { PersonaBlockedEvent } from '../shared/personaModeration';
import { unwrapIpcRejection } from '../shared/ipcError';
import { createGatedIpc } from './mainReadyGate';
import { rendererMarkName } from '../shared/firstViewMarks';

// 261123: calls wait until main has registered its handlers (mainReadyGate.ts).
// 261205 (T627): the gate opening is the renderer's ipc_ready launch phase, a
// performance mark on the page's timeline (the renderer reads it for
// app_first_view, renderer lib/rendererMarks.ts).
const ipcRenderer = createGatedIpc(rawIpcRenderer, IpcChannel.app.ipcReady, () => {
  try {
    performance.mark(rendererMarkName('ipc_ready'));
  } catch {
    /* timing only */
  }
});

/** 261123: main's process start (epoch ms) for the boot splash, from `--sei-process-start=` (windowChrome.ts). */
function launchStartedAtFromArgv(argv: readonly string[]): number | undefined {
  const arg = argv.find((a) => a.startsWith('--sei-process-start='));
  const n = arg ? Number(arg.slice('--sei-process-start='.length)) : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

const api: RendererApi = {
  // Game adapters (M0): {characterId, game} (main also still accepts a bare id).
  summon: (id, game) => ipcRenderer.invoke(IpcChannel.bot.summon, { characterId: id, game: game ?? 'minecraft' }),
  onWorldState(cb: (state: WorldState) => void) {
    const handler = (_e: Electron.IpcRendererEvent, state: WorldState): void => cb(state);
    ipcRenderer.on(IpcChannel.world.state, handler);
    return () => ipcRenderer.off(IpcChannel.world.state, handler);
  },
  getWorldStates: () => ipcRenderer.invoke(IpcChannel.world.get),
  worldCheckNow: (game) => ipcRenderer.invoke(IpcChannel.world.checkNow, game),
  gameDashboardGet: (characterId) => ipcRenderer.invoke(IpcChannel.gamedash.get, characterId),
  gameDashboardSetWatching: (characterId, watching) =>
    ipcRenderer.invoke(IpcChannel.gamedash.setWatching, { characterId, watching }),
  onGameDashboardSnapshot(cb: (s: GameDashboardSnapshot) => void) {
    const handler = (_e: Electron.IpcRendererEvent, s: GameDashboardSnapshot): void => cb(s);
    ipcRenderer.on(IpcChannel.gamedash.snapshot, handler);
    return () => ipcRenderer.off(IpcChannel.gamedash.snapshot, handler);
  },
  gameSetPaused: (characterId, paused) =>
    ipcRenderer.invoke(IpcChannel.gamedash.setPaused, { characterId, paused }),
  gameSetMode: (characterId, mode) =>
    ipcRenderer.invoke(IpcChannel.gamedash.setMode, { characterId, mode }),
  stop: (id) => ipcRenderer.invoke(IpcChannel.bot.stop, id),

  listCharacters: () => ipcRenderer.invoke(IpcChannel.chars.list),
  getCharacter: (id) => ipcRenderer.invoke(IpcChannel.chars.get, id),
  saveCharacter: (c, opts) => ipcRenderer.invoke(IpcChannel.chars.save, c, opts),
  deleteCharacter: (id) => ipcRenderer.invoke(IpcChannel.chars.delete, id),
  resetMemory: (id) => ipcRenderer.invoke(IpcChannel.chars.resetMemory, id),

  // 260725 Knowledge — per-character user-provided reference files.
  knowledgeExtract: (args) => ipcRenderer.invoke(IpcChannel.knowledge.extract, args),
  knowledgeList: (characterId) => ipcRenderer.invoke(IpcChannel.knowledge.list, characterId),
  knowledgeRead: (characterId, entryId) => ipcRenderer.invoke(IpcChannel.knowledge.read, characterId, entryId),
  knowledgeAdd: (characterId, entry) => ipcRenderer.invoke(IpcChannel.knowledge.add, characterId, entry),
  knowledgeUpdate: (characterId, entryId, patch) =>
    ipcRenderer.invoke(IpcChannel.knowledge.update, characterId, entryId, patch),
  knowledgeDelete: (characterId, entryId) => ipcRenderer.invoke(IpcChannel.knowledge.delete, characterId, entryId),
  knowledgeCompact: (characterId) => ipcRenderer.invoke(IpcChannel.knowledge.compact, characterId),

  // 260810 — phantom-call recovery (scan / repair / dismiss).
  recoveryScan: () => ipcRenderer.invoke(IpcChannel.recovery.scan),
  recoveryRepair: (characterId, windows) =>
    ipcRenderer.invoke(IpcChannel.recovery.repair, characterId, windows),
  recoveryDismiss: (keys) => ipcRenderer.invoke(IpcChannel.recovery.dismiss, keys),

  // Phase 11 D-28 portrait pipeline.
  charsApplyPortrait: (args) => ipcRenderer.invoke(IpcChannel.chars.applyPortrait, args),
  charsRemovePortrait: (id) => ipcRenderer.invoke(IpcChannel.chars.removePortrait, id),
  // 260909 — card-image versions + regeneration.
  charsPortraitVersions: (id) => ipcRenderer.invoke(IpcChannel.chars.portraitVersions, id),
  charsOverviewInfo: (id) => ipcRenderer.invoke(IpcChannel.chars.overviewInfo, id),
  charsPortraitRegenerate: (id) => ipcRenderer.invoke(IpcChannel.chars.portraitRegenerate, id),
  charsPortraitSelect: (args) => ipcRenderer.invoke(IpcChannel.chars.portraitSelect, args),

  // Phase 11 D-16 — public/private toggle.
  charsSetShared: (args) => ipcRenderer.invoke(IpcChannel.chars.setShared, args),

  // 260729 — save full portrait art to disk (native save dialog).
  charsExportPortrait: (id) => ipcRenderer.invoke(IpcChannel.chars.exportPortrait, id),

  // Pre-flight daily character-creation quota check (MAX_CREATIONS_PER_DAY).
  checkCreateQuota: () => ipcRenderer.invoke(IpcChannel.chars.checkCreateQuota),

  // Phase 11 plan 17 — cloud-character id set for the LOCAL ONLY chip.
  charsListCloud: () => ipcRenderer.invoke(IpcChannel.chars.listCloud),

  // Phase 11 plan 19 — cache-on-demand sync surface.
  charsOpenPrepare: (uuid: string) => ipcRenderer.invoke(IpcChannel.chars.openPrepare, uuid),
  charsListMerged: () => ipcRenderer.invoke(IpcChannel.chars.listMerged),
  charsRestoreDefault: (id: string) => ipcRenderer.invoke(IpcChannel.chars.restoreDefault, id),
  charsAddToLibrary: (id: string) => ipcRenderer.invoke(IpcChannel.chars.addToLibrary, id),
  charsRemoveFromLibrary: (id: string) =>
    ipcRenderer.invoke(IpcChannel.chars.removeFromLibrary, id),

  // Phase 11 — cloud-sync queue surface.
  syncStatus: () => ipcRenderer.invoke(IpcChannel.sync.status),
  syncRetry: (uuid) => ipcRenderer.invoke(IpcChannel.sync.retry, uuid),
  onSyncStatusUpdate(cb: (status: SyncStatusPushEvent) => void) {
    const handler = (_e: Electron.IpcRendererEvent, status: SyncStatusPushEvent) => cb(status);
    ipcRenderer.on(IpcChannel.sync.statusUpdate, handler);
    return () => ipcRenderer.off(IpcChannel.sync.statusUpdate, handler);
  },

  getConfig: () => ipcRenderer.invoke(IpcChannel.config.get),
  configProfileState: () => ipcRenderer.invoke(IpcChannel.config.profileState),
  saveConfig: (c) => ipcRenderer.invoke(IpcChannel.config.save, c),
  saveApiKey: (plaintext) => ipcRenderer.invoke(IpcChannel.config.saveApiKey, plaintext),
  hasApiKey: () => ipcRenderer.invoke(IpcChannel.config.hasApiKey),

  // Product analytics (260707) — track is fire-and-forget (send, not invoke).
  track: (event, props) => ipcRenderer.send(IpcChannel.analytics.track, { event, props }),
  getAnalyticsOptOut: () => ipcRenderer.invoke(IpcChannel.analytics.getOptOut),
  setAnalyticsOptOut: (optOut) => ipcRenderer.invoke(IpcChannel.analytics.setOptOut, optOut),

  // In-app chat (Phase 18/19)
  chatHistory: (characterId) => ipcRenderer.invoke(IpcChannel.chat.history, characterId),
  chatHistoryBefore: (characterId, beforeId) =>
    ipcRenderer.invoke(IpcChannel.chat.historyBefore, { characterId, beforeId }),
  chatSend: (args) => ipcRenderer.invoke(IpcChannel.chat.send, args),
  chatPrewarm: () => ipcRenderer.invoke(IpcChannel.chat.prewarm),
  chatOpened: (characterId, opts) => ipcRenderer.invoke(IpcChannel.chat.opened, characterId, opts),
  chatPreviews: () => ipcRenderer.invoke(IpcChannel.chat.previews),
  homeNextSteps: (characterIds) => ipcRenderer.invoke(IpcChannel.home.nextSteps, characterIds),
  onHomeNextStepChanged(cb: (push: { characterId: string }) => void) {
    const handler = (_e: Electron.IpcRendererEvent, push: { characterId: string }) => cb(push);
    ipcRenderer.on(IpcChannel.home.nextStepChanged, handler);
    return () => ipcRenderer.off(IpcChannel.home.nextStepChanged, handler);
  },
  onChatMessage(cb: (push: ChatMessagePush) => void) {
    const handler = (_e: Electron.IpcRendererEvent, push: ChatMessagePush) => cb(push);
    ipcRenderer.on(IpcChannel.chat.message, handler);
    return () => ipcRenderer.off(IpcChannel.chat.message, handler);
  },

  // Chess minigame (260710)
  chessStart: (characterId, opts) =>
    ipcRenderer.invoke(IpcChannel.chess.start, { characterId, playerColor: opts?.playerColor }),
  chessGetState: (characterId) => ipcRenderer.invoke(IpcChannel.chess.getState, characterId),
  chessMove: (characterId, uci) => ipcRenderer.invoke(IpcChannel.chess.move, { characterId, uci }),
  chessResign: (characterId) => ipcRenderer.invoke(IpcChannel.chess.resign, characterId),
  chessOfferDraw: (characterId) => ipcRenderer.invoke(IpcChannel.chess.offerDraw, characterId),
  chessRespondDraw: (characterId, accept) =>
    ipcRenderer.invoke(IpcChannel.chess.respondDraw, { characterId, accept }),
  chessRematch: (characterId) => ipcRenderer.invoke(IpcChannel.chess.rematch, characterId),
  chessEnd: (characterId) => ipcRenderer.invoke(IpcChannel.chess.end, characterId),
  chessAckReveal: (characterId, uci) =>
    ipcRenderer.invoke(IpcChannel.chess.ackReveal, { characterId, uci }),

  // Draw! minigame (260727) — see src/shared/drawIpc.ts.
  drawOpen: (characterId) => ipcRenderer.invoke(IpcChannel.draw.open, characterId),
  drawStart: (characterId, rounds) =>
    ipcRenderer.invoke(IpcChannel.draw.start, { characterId, rounds }),
  drawNewGame: (characterId) => ipcRenderer.invoke(IpcChannel.draw.newGame, characterId),
  drawPickWord: (characterId, word) =>
    ipcRenderer.invoke(IpcChannel.draw.pickWord, { characterId, word }),
  drawGetState: (characterId) => ipcRenderer.invoke(IpcChannel.draw.getState, characterId),
  drawStroke: (characterId, stroke) =>
    ipcRenderer.invoke(IpcChannel.draw.stroke, { characterId, stroke }),
  drawErase: (characterId, strokeId) =>
    ipcRenderer.invoke(IpcChannel.draw.erase, { characterId, strokeId }),
  drawChat: (characterId, text) => ipcRenderer.invoke(IpcChannel.draw.chat, { characterId, text }),
  drawSnapshot: (requestId, dataUrl) =>
    ipcRenderer.invoke(IpcChannel.draw.snapshot, { requestId, dataUrl }),
  drawSaveGallery: (characterId, pngDataUrl) =>
    ipcRenderer.invoke(IpcChannel.draw.saveGallery, { characterId, pngDataUrl }),
  drawEnd: (characterId) => ipcRenderer.invoke(IpcChannel.draw.end, characterId),
  drawResume: (characterId) => ipcRenderer.invoke(IpcChannel.draw.resume, characterId),
  drawFinish: (characterId) => ipcRenderer.invoke(IpcChannel.draw.finish, characterId),


  // OS permission flows (260929) — see src/shared/permissionsIpc.ts.
  permissionsStatus: (kind) => ipcRenderer.invoke(IpcChannel.permissions.status, kind),
  permissionsRequestMic: () => ipcRenderer.invoke(IpcChannel.permissions.requestMic),
  permissionsOpenSettings: (kind) => ipcRenderer.invoke(IpcChannel.permissions.openSettings, kind),
  permissionsProbeScreen: () => ipcRenderer.invoke(IpcChannel.permissions.probeScreen),
  permissionsArmResume: (resume) => ipcRenderer.invoke(IpcChannel.permissions.armResume, resume),
  permissionsClearResume: () => ipcRenderer.invoke(IpcChannel.permissions.clearResume),
  permissionsTakeResume: () => ipcRenderer.invoke(IpcChannel.permissions.takeResume),
  permissionsRelaunch: (resume) => ipcRenderer.invoke(IpcChannel.permissions.relaunch, resume),

  // Backseat (260728) — see src/shared/backseatIpc.ts.
  backseatSources: (opts?: { thumbnails?: boolean }) =>
    ipcRenderer.invoke(IpcChannel.backseat.sources, opts),
  backseatStart: (characterId, sourceId, sourceName, mode, game, trigger) =>
    ipcRenderer.invoke(IpcChannel.backseat.start, {
      characterId,
      sourceId,
      sourceName,
      mode,
      ...(game ? { game } : {}),
      ...(trigger ? { trigger } : {}),
    }),
  backseatGameResolve: (gameId, input) =>
    ipcRenderer.invoke(IpcChannel.backseat.gameResolve, { gameId, input }),
  backseatGamePopular: (gameId) => ipcRenderer.invoke(IpcChannel.backseat.gamePopular, gameId),
  backseatGameDetails: (gameId, universeId) =>
    ipcRenderer.invoke(IpcChannel.backseat.gameDetails, { gameId, universeId }),
  backseatGetState: (characterId) =>
    ipcRenderer.invoke(IpcChannel.backseat.getState, characterId),
  backseatTick: (tick) => ipcRenderer.invoke(IpcChannel.backseat.tick, tick),
  backseatAudioStart: () => ipcRenderer.invoke(IpcChannel.backseat.audioStart),
  backseatAudioStop: () => ipcRenderer.invoke(IpcChannel.backseat.audioStop),
  backseatShareLabel: (sourceId) =>
    ipcRenderer.invoke(IpcChannel.backseat.shareLabel, sourceId),
  backseatInterrupt: (characterId) =>
    ipcRenderer.invoke(IpcChannel.backseat.interrupt, characterId),
  backseatLineHeard: (args) => ipcRenderer.invoke(IpcChannel.backseat.lineHeard, args),
  backseatSetPaused: (characterId, paused) =>
    ipcRenderer.invoke(IpcChannel.backseat.setPaused, { characterId, paused }),
  backseatSaveClip: (characterId, requestId, webmBase64) =>
    ipcRenderer.invoke(IpcChannel.backseat.saveClip, { characterId, requestId, webmBase64 }),
  backseatRevealClip: (clipPath) =>
    ipcRenderer.invoke(IpcChannel.backseat.revealClip, clipPath),
  backseatWindowMinimized: (sourceId) => ipcRenderer.invoke(IpcChannel.backseat.windowMinimized, sourceId),
  backseatEnd: (characterId, reason, captureDetail) =>
    ipcRenderer.invoke(IpcChannel.backseat.end, characterId, reason, captureDetail),
  onBackseatState(cb) {
    const handler = (_e: Electron.IpcRendererEvent, s: Parameters<typeof cb>[0]) => cb(s);
    ipcRenderer.on(IpcChannel.backseat.state, handler);
    return () => ipcRenderer.off(IpcChannel.backseat.state, handler);
  },
  onBackseatLine(cb) {
    const handler = (_e: Electron.IpcRendererEvent, l: Parameters<typeof cb>[0]) => cb(l);
    ipcRenderer.on(IpcChannel.backseat.line, handler);
    return () => ipcRenderer.off(IpcChannel.backseat.line, handler);
  },
  onBackseatClipRequest(cb) {
    const handler = (_e: Electron.IpcRendererEvent, r: Parameters<typeof cb>[0]) => cb(r);
    ipcRenderer.on(IpcChannel.backseat.clipRequest, handler);
    return () => ipcRenderer.off(IpcChannel.backseat.clipRequest, handler);
  },
  onBackseatPcm(cb) {
    const handler = (_e: Electron.IpcRendererEvent, chunk: ArrayBuffer) => cb(chunk);
    ipcRenderer.on(IpcChannel.backseat.pcm, handler);
    return () => ipcRenderer.off(IpcChannel.backseat.pcm, handler);
  },
  onChessState(cb) {
    const handler = (_e: Electron.IpcRendererEvent, state: Parameters<typeof cb>[0]) => cb(state);
    ipcRenderer.on(IpcChannel.chess.state, handler);
    return () => ipcRenderer.off(IpcChannel.chess.state, handler);
  },
  onChessDownload(cb) {
    const handler = (_e: Electron.IpcRendererEvent, p: Parameters<typeof cb>[0]) => cb(p);
    ipcRenderer.on(IpcChannel.chess.download, handler);
    return () => ipcRenderer.off(IpcChannel.chess.download, handler);
  },
  onDrawState(cb) {
    const handler = (_e: Electron.IpcRendererEvent, s: Parameters<typeof cb>[0]) => cb(s);
    ipcRenderer.on(IpcChannel.draw.state, handler);
    return () => ipcRenderer.off(IpcChannel.draw.state, handler);
  },
  onDrawAiStroke(cb) {
    const handler = (_e: Electron.IpcRendererEvent, s: Parameters<typeof cb>[0]) => cb(s);
    ipcRenderer.on(IpcChannel.draw.aiStroke, handler);
    return () => ipcRenderer.off(IpcChannel.draw.aiStroke, handler);
  },
  onDrawSnapshotRequest(cb) {
    const handler = (_e: Electron.IpcRendererEvent, r: Parameters<typeof cb>[0]) => cb(r);
    ipcRenderer.on(IpcChannel.draw.snapshotRequest, handler);
    return () => ipcRenderer.off(IpcChannel.draw.snapshotRequest, handler);
  },

  // Minecraft dashboard (260721)
  mcDashboardGet: (characterId) => ipcRenderer.invoke(IpcChannel.mcdash.get, characterId),
  mcDashboardSetWatching: (characterId, watching) =>
    ipcRenderer.invoke(IpcChannel.mcdash.setWatching, { characterId, watching }),
  onMcDashboardSnapshot(cb) {
    const handler = (_e: Electron.IpcRendererEvent, s: Parameters<typeof cb>[0]) => cb(s);
    ipcRenderer.on(IpcChannel.mcdash.snapshot, handler);
    return () => ipcRenderer.off(IpcChannel.mcdash.snapshot, handler);
  },
  mcSetPaused: (characterId, paused) =>
    ipcRenderer.invoke(IpcChannel.mcdash.setPaused, { characterId, paused }),
  mcSetMode: (characterId, mode) =>
    ipcRenderer.invoke(IpcChannel.mcdash.setMode, { characterId, mode }),

  // Voice calls (260705)
  voiceTts: (args) => ipcRenderer.invoke(IpcChannel.voice.tts, args),
  voiceChatTts: (args) => ipcRenderer.invoke(IpcChannel.voice.chatTts, args),
  voiceChatReadAloudRoute: (args) => ipcRenderer.invoke(IpcChannel.voice.chatReadAloudRoute, args),
  voiceTtsStream: (args) => ipcRenderer.invoke(IpcChannel.voice.ttsStream, args),
  onVoiceTtsChunk(cb) {
    const handler = (_e: Electron.IpcRendererEvent, push: Parameters<typeof cb>[0]) => cb(push);
    ipcRenderer.on(IpcChannel.voice.ttsChunk, handler);
    return () => ipcRenderer.off(IpcChannel.voice.ttsChunk, handler);
  },
  onVoiceTtsNotice(cb) {
    const handler = (_e: Electron.IpcRendererEvent, push: Parameters<typeof cb>[0]) => cb(push);
    ipcRenderer.on(IpcChannel.voice.ttsNotice, handler);
    return () => ipcRenderer.off(IpcChannel.voice.ttsNotice, handler);
  },
  voiceStt: (args) => ipcRenderer.invoke(IpcChannel.voice.stt, args),
  // Stardew Valley (game-adapters M1, src/main/games/stardew)
  stardewInstallState: () => ipcRenderer.invoke(IpcChannel.stardew.installState),
  stardewInstall: () => ipcRenderer.invoke(IpcChannel.stardew.install),
  stardewLaunch: () => ipcRenderer.invoke(IpcChannel.stardew.launch),
  stardewChooseFolder: () => ipcRenderer.invoke(IpcChannel.stardew.chooseFolder),
  stardewGameRunning: () => ipcRenderer.invoke(IpcChannel.stardew.gameRunning),
  onStardewInstallProgress(cb) {
    const handler = (_e: Electron.IpcRendererEvent, ev: Parameters<typeof cb>[0]) => cb(ev);
    ipcRenderer.on(IpcChannel.stardew.installProgress, handler);
    return () => ipcRenderer.off(IpcChannel.stardew.installProgress, handler);
  },
  // Game packs (260908, src/main/games/packs.ts)
  gamePackState: (game) => ipcRenderer.invoke(IpcChannel.game.packState, { game }),
  gamePackEnsure: (game) => ipcRenderer.invoke(IpcChannel.game.packEnsure, { game }),
  onGamePackProgress(cb) {
    const handler = (_e: Electron.IpcRendererEvent, push: Parameters<typeof cb>[0]) => cb(push);
    ipcRenderer.on(IpcChannel.game.packProgress, handler);
    return () => ipcRenderer.off(IpcChannel.game.packProgress, handler);
  },
  // Don't Starve Together (game-adapters M2, 260908; src/shared/dstIpc.ts)
  dstInstallState: () => ipcRenderer.invoke(IpcChannel.dst.installState),
  dstInstall: () => ipcRenderer.invoke(IpcChannel.dst.install),
  dstLaunch: () => ipcRenderer.invoke(IpcChannel.dst.launch),
  dstOpenAppManagement: () => ipcRenderer.invoke(IpcChannel.dst.openAppManagement),
  dstSurvivorGet: (characterId) => ipcRenderer.invoke(IpcChannel.dst.survivorGet, characterId),
  dstSurvivorSet: (characterId, prefab) => ipcRenderer.invoke(IpcChannel.dst.survivorSet, { characterId, prefab }),
  onDstInstallProgress(cb) {
    const handler = (_e: Electron.IpcRendererEvent, state: Parameters<typeof cb>[0]) => cb(state);
    ipcRenderer.on(IpcChannel.dst.installProgress, handler);
    return () => ipcRenderer.off(IpcChannel.dst.installProgress, handler);
  },
  // Local speech packs + SenseVoice STT (260816, china-compat W3+W4)
  speechPackStatus: () => ipcRenderer.invoke(IpcChannel.speech.packStatus),
  speechPackDownload: (args) => ipcRenderer.invoke(IpcChannel.speech.packDownload, args),
  speechPackRemove: (args) => ipcRenderer.invoke(IpcChannel.speech.packRemove, args),
  onSpeechPackState(cb) {
    const handler = (_e: Electron.IpcRendererEvent, push: Parameters<typeof cb>[0]) => cb(push);
    ipcRenderer.on(IpcChannel.speech.packState, handler);
    return () => ipcRenderer.off(IpcChannel.speech.packState, handler);
  },
  speechSttTranscribe: (args) => ipcRenderer.invoke(IpcChannel.speech.sttTranscribe, args),
  voiceSttPrewarm: () => ipcRenderer.invoke(IpcChannel.voice.sttPrewarm),
  voiceCallSetActive: (args) => ipcRenderer.invoke(IpcChannel.voice.callState, args),
  voiceGreet: (characterId, peers) => ipcRenderer.invoke(IpcChannel.voice.greet, { characterId, peers: peers ?? [] }),
  voiceCompanionTurn: (args) => ipcRenderer.invoke(IpcChannel.voice.companionTurn, args),
  voiceIdleNudge: (args) => ipcRenderer.invoke(IpcChannel.voice.idleNudge, args),
  voiceObserve: (args) => ipcRenderer.invoke(IpcChannel.voice.observe, args),
  voiceOverlaySet: (state) => ipcRenderer.invoke(IpcChannel.voice.overlaySet, state),
  onVoiceOverlayState(cb: (state: CallOverlayState) => void) {
    const handler = (_e: Electron.IpcRendererEvent, state: CallOverlayState) => cb(state);
    ipcRenderer.on(IpcChannel.voice.overlayState, handler);
    return () => ipcRenderer.off(IpcChannel.voice.overlayState, handler);
  },
  voiceOverlayGetState: () => ipcRenderer.invoke(IpcChannel.voice.overlayGet),
  // Live2D avatar store + overlay window controls (260804)
  avatarImport: (characterId, zipBytes) =>
    ipcRenderer.invoke(IpcChannel.avatar.import, characterId, zipBytes),
  avatarDownload: (characterId) => ipcRenderer.invoke(IpcChannel.avatar.download, characterId),
  avatarGet: (characterId) => ipcRenderer.invoke(IpcChannel.avatar.get, characterId),
  avatarRemove: (characterId) => ipcRenderer.invoke(IpcChannel.avatar.remove, characterId),
  avatarModelFiles: (characterId) => ipcRenderer.invoke(IpcChannel.avatar.modelFiles, characterId),
  avatarSetAccessory: (characterId, name, on) =>
    ipcRenderer.invoke(IpcChannel.avatar.setAccessory, { characterId, name, on }),
  // Avatar library (261106)
  avatarLibraryList: (characterId, opts) =>
    ipcRenderer.invoke(IpcChannel.avatarLibrary.list, { characterId, sync: opts?.sync === true, fresh: opts?.fresh === true }),
  avatarLibraryAddImage: (characterId, bytes, name) =>
    ipcRenderer.invoke(IpcChannel.avatarLibrary.addImage, { characterId, bytes, name }),
  avatarLibraryAddModel: (characterId, zip) => ipcRenderer.invoke(IpcChannel.avatarLibrary.addModel, { characterId, zip }),
  avatarLibrarySetFlags: (characterId, avatarId, flags) =>
    ipcRenderer.invoke(IpcChannel.avatarLibrary.setFlags, { characterId, avatarId, ...flags }),
  avatarLibraryRemove: (characterId, avatarId) =>
    ipcRenderer.invoke(IpcChannel.avatarLibrary.remove, { characterId, avatarId }),
  avatarLibraryPick: (characterId, avatarId) => ipcRenderer.invoke(IpcChannel.avatarLibrary.pick, { characterId, avatarId }),
  onAvatarLibrary(cb) {
    const handler = (_e: Electron.IpcRendererEvent, update: { characterId: string; view: AvatarLibraryView }) => cb(update);
    ipcRenderer.on(IpcChannel.avatarLibrary.changed, handler);
    return () => ipcRenderer.off(IpcChannel.avatarLibrary.changed, handler);
  },
  onAvatarManifest(cb) {
    const handler = (
      _e: Electron.IpcRendererEvent,
      update: { characterId: string; manifest: AvatarManifest | null },
    ) => cb(update);
    ipcRenderer.on(IpcChannel.avatar.manifestState, handler);
    return () => ipcRenderer.off(IpcChannel.avatar.manifestState, handler);
  },
  avatarOverlayLevel: (characterId, level) =>
    ipcRenderer.invoke(IpcChannel.avatar.overlayLevel, { id: characterId, level }),
  onAvatarOverlayLevel(cb: (sample: { id: string; level: number }) => void) {
    const handler = (_e: Electron.IpcRendererEvent, sample: { id: string; level: number }) =>
      cb(sample);
    ipcRenderer.on(IpcChannel.avatar.overlayLevelState, handler);
    return () => ipcRenderer.off(IpcChannel.avatar.overlayLevelState, handler);
  },
  avatarOverlayInteractive: (interactive) =>
    ipcRenderer.invoke(IpcChannel.avatar.overlayInteractive, interactive),
  avatarOverlayResize: (args) => ipcRenderer.invoke(IpcChannel.avatar.overlayResize, args),
  avatarOverlayMove: (args) => ipcRenderer.invoke(IpcChannel.avatar.overlayMove, args),
  onAvatarOverlayCursor(cb: (pt: { x: number; y: number }) => void) {
    const handler = (_e: Electron.IpcRendererEvent, pt: { x: number; y: number }) => cb(pt);
    ipcRenderer.on(IpcChannel.avatar.overlayCursorState, handler);
    return () => ipcRenderer.off(IpcChannel.avatar.overlayCursorState, handler);
  },
  onAvatarOverlayPointer(cb: (sample: OverlayPointerSample) => void) {
    const handler = (_e: Electron.IpcRendererEvent, sample: OverlayPointerSample) => cb(sample);
    ipcRenderer.on(IpcChannel.avatar.overlayPointerState, handler);
    return () => ipcRenderer.off(IpcChannel.avatar.overlayPointerState, handler);
  },
  // Facepack pilot (261028): main answers "disabled" unless the dev flag is on.
  facepackInfo: () => ipcRenderer.invoke(IpcChannel.facepack.info),
  facepackManifest: (id) => ipcRenderer.invoke(IpcChannel.facepack.manifest, id),
  facepackFile: (id, path) => ipcRenderer.invoke(IpcChannel.facepack.file, { id, path }),
  facepackForCharacter: (characterId) => ipcRenderer.invoke(IpcChannel.facepack.forCharacter, characterId),
  facepackOpenPreview: () => ipcRenderer.invoke(IpcChannel.facepack.openPreview),
  onFaceCue(cb) {
    const handler = (_e: Electron.IpcRendererEvent, cue: FaceCue) => cb(cue);
    ipcRenderer.on(IpcChannel.facepack.cue, handler);
    return () => ipcRenderer.off(IpcChannel.facepack.cue, handler);
  },
  // SeiLink room (261104).
  seilinkDevInfo: () => ipcRenderer.invoke(IpcChannel.seilink.devInfo),
  seilinkPacks: () => ipcRenderer.invoke(IpcChannel.seilink.packs),
  seilinkRoomGet: (characterId) => ipcRenderer.invoke(IpcChannel.seilink.roomGet, characterId),
  seilinkRoomSet: (characterId, state) => ipcRenderer.invoke(IpcChannel.seilink.roomSet, { characterId, state }),
  onSeilinkRoomChanged(cb) {
    const handler = (_e: Electron.IpcRendererEvent, characterId: string) => cb(characterId);
    ipcRenderer.on(IpcChannel.seilink.roomChanged, handler);
    return () => ipcRenderer.off(IpcChannel.seilink.roomChanged, handler);
  },
  seilinkOpenPreview: () => ipcRenderer.invoke(IpcChannel.seilink.openPreview),
  seilinkHostStart: (characterId, opts) => ipcRenderer.invoke(IpcChannel.seilink.hostStart, characterId, opts),
  seilinkHostStop: (opts) => ipcRenderer.invoke(IpcChannel.seilink.hostStop, opts ?? null),
  seilinkHostStatus: () => ipcRenderer.invoke(IpcChannel.seilink.hostStatus),
  seilinkSetIdleLines: (on) => ipcRenderer.invoke(IpcChannel.seilink.setIdleLines, on),
  onSeilinkHostStatus: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, status: SeilinkHostStatus) => cb(status);
    ipcRenderer.on(IpcChannel.seilink.hostStatusChanged, handler);
    return () => ipcRenderer.off(IpcChannel.seilink.hostStatusChanged, handler);
  },
  onSeilinkOpenChat: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, characterId: string) => cb(characterId);
    ipcRenderer.on(IpcChannel.seilink.openChat, handler);
    return () => ipcRenderer.off(IpcChannel.seilink.openChat, handler);
  },
  seilinkAvailability: () => ipcRenderer.invoke(IpcChannel.seilink.availability),
  seilinkLoginItemGet: () => ipcRenderer.invoke(IpcChannel.seilink.loginItemGet),
  seilinkLoginItemSet: (enabled, surface) => ipcRenderer.invoke(IpcChannel.seilink.loginItemSet, { enabled, surface }),
  seilinkDisplayChoices: () => ipcRenderer.invoke(IpcChannel.seilink.displayChoices),
  seilinkDisplayChoose: (key) => ipcRenderer.invoke(IpcChannel.seilink.displayChoose, key),
  seilinkDisplayPickerShown: () => ipcRenderer.send(IpcChannel.seilink.displayPickerShown),
  onSeilinkAvailability: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, a: SeilinkAvailability) => cb(a);
    ipcRenderer.on(IpcChannel.seilink.availabilityChanged, handler);
    return () => ipcRenderer.off(IpcChannel.seilink.availabilityChanged, handler);
  },
  onSeilinkOpenRoomEditor: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, req: SeilinkOpenEditor) => cb(req);
    ipcRenderer.on(IpcChannel.seilink.openRoomEditor, handler);
    return () => ipcRenderer.off(IpcChannel.seilink.openRoomEditor, handler);
  },
  seilinkStage: (req) => ipcRenderer.invoke(IpcChannel.seilink.stage, req),
  seilinkOffer: (characterId, via) => ipcRenderer.invoke(IpcChannel.seilink.offer, { characterId, via }),
  seilinkAnimaPrepare: (characterId, trigger) => ipcRenderer.invoke(IpcChannel.seilink.animaPrepare, { characterId, trigger }),
  seilinkAnimaStatus: (characterId) => ipcRenderer.invoke(IpcChannel.seilink.animaStatus, characterId),
  onSeilinkAnima: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, status: AnimaStatus) => cb(status);
    ipcRenderer.on(IpcChannel.seilink.animaChanged, handler);
    return () => ipcRenderer.off(IpcChannel.seilink.animaChanged, handler);
  },
  seilinkAnimaShown: (characterId, kind) => ipcRenderer.send(IpcChannel.seilink.animaShown, { characterId, kind }),
  seilinkAnimaCutout: (characterId) => ipcRenderer.invoke(IpcChannel.seilink.animaCutout, characterId),
  seilinkVoice: (characterId, speaking) => ipcRenderer.send(IpcChannel.seilink.voice, { characterId, speaking: speaking === true }),
  seilinkEditorSession: (phase, token, characterId) => ipcRenderer.send(IpcChannel.seilink.editorSession, { phase, token, characterId }),
  seilinkEditorSync: (sync) => ipcRenderer.send(IpcChannel.seilink.editorSync, sync),
  onSeilinkEditorEvent: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, ev: SeilinkEditorEvent) => cb(ev);
    ipcRenderer.on(IpcChannel.seilink.editorEvent, handler);
    return () => ipcRenderer.off(IpcChannel.seilink.editorEvent, handler);
  },
  avatarOverlayCamera: (args) => ipcRenderer.invoke(IpcChannel.avatar.overlayCamera, args),
  avatarOverlayEditing: (editing) => ipcRenderer.invoke(IpcChannel.avatar.overlayEditing, editing),
  avatarOverlayMuteToggle: () => ipcRenderer.invoke(IpcChannel.avatar.overlayMute),
  onAvatarMuteRequest(cb: () => void) {
    const handler = () => cb();
    ipcRenderer.on(IpcChannel.avatar.muteRequest, handler);
    return () => ipcRenderer.off(IpcChannel.avatar.muteRequest, handler);
  },
  avatarOverlayInterrupt: () => ipcRenderer.invoke(IpcChannel.avatar.overlayInterrupt),
  onAvatarInterruptRequest(cb: () => void) {
    const handler = () => cb();
    ipcRenderer.on(IpcChannel.avatar.interruptRequest, handler);
    return () => ipcRenderer.off(IpcChannel.avatar.interruptRequest, handler);
  },
  avatarOverlayCaptionsToggle: () => ipcRenderer.invoke(IpcChannel.avatar.overlayCaptions),
  avatarCaptionResize: (args) => ipcRenderer.invoke(IpcChannel.avatar.captionResize, args),
  avatarCaptionMove: (args) => ipcRenderer.invoke(IpcChannel.avatar.captionMove, args),
  avatarCaptionFont: (delta) => ipcRenderer.invoke(IpcChannel.avatar.captionFont, delta),
  onAvatarCaptionEditState(cb: (editing: boolean) => void) {
    const handler = (_e: Electron.IpcRendererEvent, editing: boolean) => cb(editing);
    ipcRenderer.on(IpcChannel.avatar.captionEditState, handler);
    return () => ipcRenderer.off(IpcChannel.avatar.captionEditState, handler);
  },
  avatarCaptionGet: () => ipcRenderer.invoke(IpcChannel.avatar.captionGet),
  voiceListVoices: () => ipcRenderer.invoke(IpcChannel.voice.list),
  voiceListOwnVoices: (args) => ipcRenderer.invoke(IpcChannel.voice.ownList, args ?? {}),
  voiceOwnPreview: (args) => ipcRenderer.invoke(IpcChannel.voice.ownPreview, args),
  voiceLibraryLookup: (args) => ipcRenderer.invoke(IpcChannel.voice.libraryLookup, args),
  voiceLibraryAdd: (args) => ipcRenderer.invoke(IpcChannel.voice.libraryAdd, args),
  voiceLibraryStatus: (args) => ipcRenderer.invoke(IpcChannel.voice.libraryStatus, args),
  voiceLibraryPreview: (args) => ipcRenderer.invoke(IpcChannel.voice.libraryPreview, args),
  voiceSharedDefault: (args) => ipcRenderer.invoke(IpcChannel.voice.sharedDefault, args),
  voicePreview: (args) => ipcRenderer.invoke(IpcChannel.voice.preview, args),
  voicePreviewAvailable: () => ipcRenderer.invoke(IpcChannel.voice.previewAvailable),
  voiceElevenKeySet: (args) => ipcRenderer.invoke(IpcChannel.voice.elevenKeySet, args),
  voiceElevenKeyStatus: () => ipcRenderer.invoke(IpcChannel.voice.elevenKeyStatus),
  voiceFishKeySet: (args) => ipcRenderer.invoke(IpcChannel.voice.fishKeySet, args),
  voiceFishKeyStatus: () => ipcRenderer.invoke(IpcChannel.voice.fishKeyStatus),
  voiceFishTest: () => ipcRenderer.invoke(IpcChannel.voice.fishTest),
  voiceFishOverrideSet: (args) => ipcRenderer.invoke(IpcChannel.voice.fishOverrideSet, args),
  voiceFishVoicePreview: (args) => ipcRenderer.invoke(IpcChannel.voice.fishVoicePreview, args),
  onVoiceCallEnded(cb: (push: { characterId: string }) => void) {
    const handler = (_e: Electron.IpcRendererEvent, push: { characterId: string }) => cb(push);
    ipcRenderer.on(IpcChannel.voice.callEnded, handler);
    return () => ipcRenderer.off(IpcChannel.voice.callEnded, handler);
  },

  // User profile (Phase 19)
  userGetProfile: () => ipcRenderer.invoke(IpcChannel.user.getProfile),
  userApplyProfilePicture: (args) => ipcRenderer.invoke(IpcChannel.user.applyProfilePicture, args),
  userRemoveProfilePicture: () => ipcRenderer.invoke(IpcChannel.user.removeProfilePicture),
  userApplyBackground: (args) => ipcRenderer.invoke(IpcChannel.user.applyBackground, args),
  userRemoveBackground: () => ipcRenderer.invoke(IpcChannel.user.removeBackground),

  getStartupWarnings: () => ipcRenderer.invoke(IpcChannel.app.warnings),

  // --- Skin pipeline ---
  applySkin: (args) => ipcRenderer.invoke(IpcChannel.skin.apply, args),
  removeSkin: (id) => ipcRenderer.invoke(IpcChannel.skin.remove, id),
  generateSkin: (id) => ipcRenderer.invoke(IpcChannel.skin.generate, id),
  ensureSkin: (id) => ipcRenderer.invoke(IpcChannel.skin.ensure, id),
  uploadSkinPng: () => ipcRenderer.invoke(IpcChannel.skin.uploadPng),
  searchMojangSkin: (u) => ipcRenderer.invoke(IpcChannel.skin.searchMojang, u),
  getSkinServerUrl: () => ipcRenderer.invoke(IpcChannel.skin.getServerUrl),

  // --- Setup wizard ---
  detectMcInstalls: () => ipcRenderer.invoke(IpcChannel.wizard.detectInstalls),
  runWizardInstall: (args) => ipcRenderer.invoke(IpcChannel.wizard.install, args),
  wizardCancel: (sessionId) => ipcRenderer.invoke(IpcChannel.wizard.cancel, sessionId),
  startMinecraft: (args) => ipcRenderer.invoke(IpcChannel.wizard.startMinecraft, args ?? {}),
  openMinecraftLauncher: () => ipcRenderer.invoke(IpcChannel.wizard.openLauncher),
  minecraftRunning: () => ipcRenderer.invoke(IpcChannel.wizard.minecraftRunning),
  getWizardState: () => ipcRenderer.invoke(IpcChannel.wizard.getState),
  wizardPromptShown: (action: 'get' | 'set') => ipcRenderer.invoke(IpcChannel.wizard.promptShown, action),

  // --- Auth (Phase 10) ---
  signInPassword: (args) => ipcRenderer.invoke(IpcChannel.auth.signinPassword, args),
  signUpPassword: (args) => ipcRenderer.invoke(IpcChannel.auth.signupPassword, args),
  signInGoogle: () => ipcRenderer.invoke(IpcChannel.auth.signinGoogle),
  cancelGoogle: () => ipcRenderer.invoke(IpcChannel.auth.cancelGoogle),
  signInChatgpt: () => ipcRenderer.invoke(IpcChannel.auth.signinChatgpt),
  chatgptLoginVerifyCode: (code: string) => ipcRenderer.invoke(IpcChannel.auth.chatgptVerifyCode, code),
  chatgptLoginResendCode: () => ipcRenderer.invoke(IpcChannel.auth.chatgptResendCode),
  cancelChatgptLogin: () => ipcRenderer.invoke(IpcChannel.auth.cancelChatgpt),
  linkChatgptAccount: () => ipcRenderer.invoke(IpcChannel.auth.linkChatgpt),
  unlinkChatgptAccount: () => ipcRenderer.invoke(IpcChannel.auth.unlinkChatgpt),
  chatgptLoginStatus: () => ipcRenderer.invoke(IpcChannel.auth.chatgptLoginStatus),
  takeChatgptPlanOffer: () => ipcRenderer.invoke(IpcChannel.auth.chatgptTakePlanOffer),
  regionStatus: () => ipcRenderer.invoke(IpcChannel.region.status),
  signOut: () => ipcRenderer.invoke(IpcChannel.auth.signout),
  deleteAccount: () => ipcRenderer.invoke(IpcChannel.auth.deleteAccount),
  exportData: () => ipcRenderer.invoke(IpcChannel.auth.exportData),
  resendVerification: (args) => ipcRenderer.invoke(IpcChannel.auth.resendVerification, args),
  verifyEmailCode: (args) => ipcRenderer.invoke(IpcChannel.auth.verifyEmailCode, args),
  requestEmailCode: (args) => ipcRenderer.invoke(IpcChannel.auth.emailCodeRequest, args),
  verifyEmailLogin: (args) => ipcRenderer.invoke(IpcChannel.auth.emailCodeVerify, args),
  completeEmailSignup: (args) => ipcRenderer.invoke(IpcChannel.auth.emailSignupComplete, args),
  cancelEmailSignup: () => ipcRenderer.invoke(IpcChannel.auth.emailSignupCancel),
  sendPasswordReset: (args) => ipcRenderer.invoke(IpcChannel.auth.sendPasswordReset, args),
  updatePassword: (args) => ipcRenderer.invoke(IpcChannel.auth.updatePassword, args),
  setCaptchaToken: (token: string | null) =>
    ipcRenderer.invoke(IpcChannel.auth.setCaptchaToken, token),

  authSnapshot: () => ipcRenderer.invoke(IpcChannel.auth.snapshot),

  onAuthState(cb: (state: AuthState) => void) {
    const handler = (_e: Electron.IpcRendererEvent, state: AuthState) => cb(state);
    ipcRenderer.on(IpcChannel.auth.state, handler);
    return () => ipcRenderer.off(IpcChannel.auth.state, handler);
  },

  onPasswordRecovery(cb: () => void) {
    const handler = (): void => cb();
    ipcRenderer.on(IpcChannel.auth.passwordRecovery, handler);
    return () => ipcRenderer.off(IpcChannel.auth.passwordRecovery, handler);
  },

  // --- ToS / Privacy gate (Phase 11 plan 12) ---
  tosStatus: () => ipcRenderer.invoke(IpcChannel.tos.status),
  tosAccept: () => ipcRenderer.invoke(IpcChannel.tos.accept),
  openExternal: (url: string) => ipcRenderer.invoke(IpcChannel.app.openExternal, url),

  // --- Migration prompt (Phase 11 plan 18) ---
  migrationListLocal: () => ipcRenderer.invoke(IpcChannel.migration.listLocal),
  migrationUpload: (uuids: string[]) => ipcRenderer.invoke(IpcChannel.migration.upload, uuids),
  migrationShown: (action: 'get' | 'set') => ipcRenderer.invoke(IpcChannel.migration.shown, action),
  profilePeekLocal: () => ipcRenderer.invoke(IpcChannel.profile.peekLocal),
  profileImportFromLocal: (characterIds?: string[]) =>
    ipcRenderer.invoke(IpcChannel.profile.importFromLocal, characterIds),
  profileImportOffered: (action: 'get' | 'set') => ipcRenderer.invoke(IpcChannel.profile.importOffered, action),

  // --- Browse + moderation (Phase 12) ---
  browseList: (args) => ipcRenderer.invoke(IpcChannel.browse.list, args),

  // --- Proxy + billing + plan ---
  proxyConfigure: (kind) => ipcRenderer.invoke(IpcChannel.proxy.configure, { kind }),
  creditsGet: () => ipcRenderer.invoke(IpcChannel.credits.get),
  usageSummary: () => ipcRenderer.invoke(IpcChannel.usage.summary),
  onSpendAlert(cb: (e: SpendAlertPush) => void) {
    const handler = (_e: Electron.IpcRendererEvent, ev: SpendAlertPush): void => cb(ev);
    ipcRenderer.on(IpcChannel.usage.spendAlert, handler);
    return () => ipcRenderer.off(IpcChannel.usage.spendAlert, handler);
  },
  usageSpendAlertPending: () => ipcRenderer.invoke(IpcChannel.usage.spendAlertPending),
  usageSpendAlertAck: () => ipcRenderer.invoke(IpcChannel.usage.spendAlertAck),
  creditsCatalog: () => ipcRenderer.invoke(IpcChannel.credits.catalog),
  creditsOpenCheckout: (kind, source) =>
    ipcRenderer.invoke(IpcChannel.credits.openCheckout, source ? { kind, source } : { kind }),
  creditsChangePlan: (tier) => ipcRenderer.invoke(IpcChannel.credits.changePlan, { tier }),
  subscriptionStatus: () => ipcRenderer.invoke(IpcChannel.subscription.status),
  subscriptionCancel: () => ipcRenderer.invoke(IpcChannel.subscription.cancel),
  // quick/260525-sbo Task 3 — auto-renewal consent INSERT before checkout.
  recordSubscriptionConsent: (args) =>
    ipcRenderer.invoke(IpcChannel.subscription.recordConsent, args),
  // 260706 — in-app feedback + companion reports.
  feedbackSubmit: (args) => ipcRenderer.invoke(IpcChannel.feedback.submit, args),
  reportSubmit: (args) => ipcRenderer.invoke(IpcChannel.feedback.report, args),
  onCreditsStatusUpdate(cb: (status: CreditsStatus) => void) {
    const handler = (_e: Electron.IpcRendererEvent, status: CreditsStatus): void => cb(status);
    ipcRenderer.on(IpcChannel.credits.statusUpdate, handler);
    return () => ipcRenderer.off(IpcChannel.credits.statusUpdate, handler);
  },
  onCreditsHardStop(cb: (info: CreditsHardStopEvent) => void) {
    const handler = (_e: Electron.IpcRendererEvent, info: CreditsHardStopEvent): void => cb(info);
    ipcRenderer.on(IpcChannel.credits.hardStop, handler);
    return () => ipcRenderer.off(IpcChannel.credits.hardStop, handler);
  },
  checkPersonaDraft: (draft) => ipcRenderer.invoke(IpcChannel.moderation.checkPersona, draft),
  personaLabelState: (id) => ipcRenderer.invoke(IpcChannel.moderation.labelState, id),
  personaAppeal: (id) => ipcRenderer.invoke(IpcChannel.moderation.appeal, id),
  onPersonaBlocked(cb: (ev: PersonaBlockedEvent) => void) {
    const handler = (_e: Electron.IpcRendererEvent, ev: PersonaBlockedEvent): void => cb(ev);
    ipcRenderer.on(IpcChannel.moderation.personaBlocked, handler);
    return () => ipcRenderer.off(IpcChannel.moderation.personaBlocked, handler);
  },
  creditsHardStopPending: () => ipcRenderer.invoke(IpcChannel.credits.hardStopPending),
  creditsHardStopAck: () => ipcRenderer.invoke(IpcChannel.credits.hardStopAck),
  onAiBackendKindChanged(cb: (ev: { kind: CreditsStatus['ai_backend_kind'] }) => void) {
    const handler = (
      _e: Electron.IpcRendererEvent,
      ev: { kind: CreditsStatus['ai_backend_kind'] },
    ): void => cb(ev);
    ipcRenderer.on(IpcChannel.proxy.kindChanged, handler);
    return () => ipcRenderer.off(IpcChannel.proxy.kindChanged, handler);
  },

  onStatus(cb: (status: BotStatus) => void) {
    const handler = (_e: Electron.IpcRendererEvent, status: BotStatus) => cb(status);
    ipcRenderer.on(IpcChannel.bot.status, handler);
    return () => ipcRenderer.off(IpcChannel.bot.status, handler);
  },
  getBotStatuses: () => ipcRenderer.invoke(IpcChannel.bot.getStatuses),
  onBotAction(cb: (push: BotActionPush) => void) {
    const handler = (_e: Electron.IpcRendererEvent, push: BotActionPush) => cb(push);
    ipcRenderer.on(IpcChannel.bot.action, handler);
    return () => ipcRenderer.off(IpcChannel.bot.action, handler);
  },
  onVisionCapability(cb: (cap: VisionCapability) => void) {
    const handler = (_e: Electron.IpcRendererEvent, cap: VisionCapability) => cb(cap);
    ipcRenderer.on(IpcChannel.vision.capability, handler);
    return () => ipcRenderer.off(IpcChannel.vision.capability, handler);
  },
  chatgptStatus: () => ipcRenderer.invoke(IpcChannel.chatgpt.status),
  chatgptSignIn: (opts?: { accountId?: string | null; enablePlan?: boolean }) =>
    ipcRenderer.invoke(IpcChannel.chatgpt.signIn, opts ?? {}),
  chatgptCancelSignIn: () => ipcRenderer.invoke(IpcChannel.chatgpt.cancelSignIn),
  chatgptSignOut: (accountId?: string) => ipcRenderer.invoke(IpcChannel.chatgpt.signOut, { accountId }),
  chatgptSwitchAccount: (accountId: string) => ipcRenderer.invoke(IpcChannel.chatgpt.switchAccount, { accountId }),
  chatgptDismissWelcome: () => ipcRenderer.invoke(IpcChannel.chatgpt.dismissWelcome),
  chatgptClearLimit: () => ipcRenderer.invoke(IpcChannel.chatgpt.clearLimit),
  onChatgptStatus(cb: (s: ChatgptStatus) => void) {
    const handler = (_e: Electron.IpcRendererEvent, st: ChatgptStatus) => cb(st);
    ipcRenderer.on(IpcChannel.chatgpt.statusChanged, handler);
    return () => ipcRenderer.off(IpcChannel.chatgpt.statusChanged, handler);
  },
  llmListModels: (provider: string) => ipcRenderer.invoke(IpcChannel.llm.listModels, { provider }),
  llmTest: (provider: string, model: string) =>
    ipcRenderer.invoke(IpcChannel.llm.test, { provider, model }),
  getLlmCapability: () => ipcRenderer.invoke(IpcChannel.llm.capabilityGet),
  onLlmCapability(cb: (cap: LlmCapability) => void) {
    const handler = (_e: Electron.IpcRendererEvent, cap: LlmCapability) => cb(cap);
    ipcRenderer.on(IpcChannel.llm.capability, handler);
    return () => ipcRenderer.off(IpcChannel.llm.capability, handler);
  },
  onLog(cb: (batch: LogBatch) => void) {
    const handler = (_e: Electron.IpcRendererEvent, batch: LogBatch) => cb(batch);
    ipcRenderer.on(IpcChannel.bot.logBatch, handler);
    return () => ipcRenderer.off(IpcChannel.bot.logBatch, handler);
  },
  onLan(cb: (state: LanState) => void) {
    const handler = (_e: Electron.IpcRendererEvent, state: LanState) => cb(state);
    ipcRenderer.on(IpcChannel.lan.state, handler);
    return () => ipcRenderer.off(IpcChannel.lan.state, handler);
  },
  getLanState: () => ipcRenderer.invoke(IpcChannel.lan.get),
  lanCheckNow: () => ipcRenderer.invoke(IpcChannel.lan.checkNow),
  onWizardProgress(cb: (ev: WizardProgressEvent) => void) {
    const handler = (_e: Electron.IpcRendererEvent, ev: WizardProgressEvent) => cb(ev);
    ipcRenderer.on(IpcChannel.wizard.progress, handler);
    return () => ipcRenderer.off(IpcChannel.wizard.progress, handler);
  },
  onExpansionProgress(cb: (ev: ExpansionProgressEvent) => void) {
    const handler = (_e: Electron.IpcRendererEvent, ev: ExpansionProgressEvent) => cb(ev);
    ipcRenderer.on(IpcChannel.chars.expansionProgress, handler);
    return () => ipcRenderer.off(IpcChannel.chars.expansionProgress, handler);
  },

  // 260703 procgen — unique-companion generation + questionnaire prefs.
  generateUnique: (input) => ipcRenderer.invoke(IpcChannel.gen.start, input),
  onGenProgress(cb: (ev: GenProgressEvent) => void) {
    const handler = (_e: Electron.IpcRendererEvent, ev: GenProgressEvent) => cb(ev);
    ipcRenderer.on(IpcChannel.gen.progress, handler);
    return () => ipcRenderer.off(IpcChannel.gen.progress, handler);
  },
  prefsGet: () => ipcRenderer.invoke(IpcChannel.prefs.get),
  prefsSave: (profile) => ipcRenderer.invoke(IpcChannel.prefs.save, profile),
  onUpdateAvailable(cb: (info: UpdateAvailableEvent) => void) {
    const handler = (_e: Electron.IpcRendererEvent, info: UpdateAvailableEvent) => cb(info);
    ipcRenderer.on(IpcChannel.app.updateAvailable, handler);
    return () => ipcRenderer.off(IpcChannel.app.updateAvailable, handler);
  },
  rendererReady() {
    ipcRenderer.send(IpcChannel.app.rendererReady);
  },
  onUpdateChecking(cb: () => void) {
    const handler = () => cb();
    ipcRenderer.on(IpcChannel.app.updateChecking, handler);
    return () => ipcRenderer.off(IpcChannel.app.updateChecking, handler);
  },
  onUpdateNotAvailable(cb: () => void) {
    const handler = () => cb();
    ipcRenderer.on(IpcChannel.app.updateNotAvailable, handler);
    return () => ipcRenderer.off(IpcChannel.app.updateNotAvailable, handler);
  },
  onUpdateProgress(cb: (ev: UpdateProgressEvent) => void) {
    const handler = (_e: Electron.IpcRendererEvent, ev: UpdateProgressEvent) => cb(ev);
    ipcRenderer.on(IpcChannel.app.updateProgress, handler);
    return () => ipcRenderer.off(IpcChannel.app.updateProgress, handler);
  },
  onUpdateDownloaded(cb: (ev: UpdateDownloadedEvent) => void) {
    const handler = (_e: Electron.IpcRendererEvent, ev: UpdateDownloadedEvent) => cb(ev);
    ipcRenderer.on(IpcChannel.app.updateDownloaded, handler);
    return () => ipcRenderer.off(IpcChannel.app.updateDownloaded, handler);
  },
  onUpdateError(cb: (message: string) => void) {
    const handler = (_e: Electron.IpcRendererEvent, message: string) => cb(message);
    ipcRenderer.on(IpcChannel.app.updateError, handler);
    return () => ipcRenderer.off(IpcChannel.app.updateError, handler);
  },
  onWhatsNew(cb: (ev: WhatsNewEvent) => void) {
    const handler = (_e: Electron.IpcRendererEvent, ev: WhatsNewEvent) => cb(ev);
    ipcRenderer.on(IpcChannel.app.whatsNew, handler);
    return () => ipcRenderer.off(IpcChannel.app.whatsNew, handler);
  },
  getWhatsNew: () => ipcRenderer.invoke(IpcChannel.app.whatsNewGet),
  checkForUpdates: () => ipcRenderer.invoke(IpcChannel.app.updateCheck),
  setUpdateChannel: (advanced: boolean) =>
    ipcRenderer.invoke(IpcChannel.app.updateSetChannel, advanced),
  downloadUpdate: () => ipcRenderer.invoke(IpcChannel.app.updateDownload),
  installUpdate: () => ipcRenderer.invoke(IpcChannel.app.updateInstall),
  getVersion: () => ipcRenderer.invoke(IpcChannel.app.version),

  // --- Startup popup (261027) ---
  onStartupPopup(cb: (popup: StartupPopupInfo | null) => void) {
    const handler = (_e: Electron.IpcRendererEvent, popup: StartupPopupInfo | null) => cb(popup);
    ipcRenderer.on(IpcChannel.app.startupPopup, handler);
    return () => ipcRenderer.off(IpcChannel.app.startupPopup, handler);
  },
  getStartupPopup: () => ipcRenderer.invoke(IpcChannel.app.startupPopupGet),
  startupPopupLoaded: (id: string) => ipcRenderer.invoke(IpcChannel.app.startupPopupLoaded, id),
  onStartupPopupEscape(cb: () => void) {
    const handler = (): void => cb();
    ipcRenderer.on(IpcChannel.app.startupPopupEscape, handler);
    return () => ipcRenderer.off(IpcChannel.app.startupPopupEscape, handler);
  },
  onStartupPopupAction(cb: (action: PopupAction) => void) {
    const handler = (_e: Electron.IpcRendererEvent, action: PopupAction) => cb(action);
    ipcRenderer.on(IpcChannel.app.startupPopupAction, handler);
    return () => ipcRenderer.off(IpcChannel.app.startupPopupAction, handler);
  },

  // --- Window chrome (frameless custom titlebar on Windows/Linux) ---
  platform: process.platform,
  launchStartedAt: launchStartedAtFromArgv(process.argv),
  windowMinimize: () => ipcRenderer.invoke(IpcChannel.window.minimize),
  windowMaximizeToggle: () => ipcRenderer.invoke(IpcChannel.window.maximizeToggle),
  windowClose: () => ipcRenderer.invoke(IpcChannel.window.close),
  appQuit: () => ipcRenderer.invoke(IpcChannel.app.quit),
  windowIsMaximized: () => ipcRenderer.invoke(IpcChannel.window.isMaximized),
  windowFullscreenToggle: () => ipcRenderer.invoke(IpcChannel.window.fullscreenToggle),
  windowIsFullscreen: () => ipcRenderer.invoke(IpcChannel.window.isFullscreen),
  onWindowMaximizedChanged(cb: (isMaximized: boolean) => void) {
    const handler = (_e: Electron.IpcRendererEvent, isMaximized: boolean) => cb(isMaximized);
    ipcRenderer.on(IpcChannel.window.maximizedChanged, handler);
    return () => ipcRenderer.off(IpcChannel.window.maximizedChanged, handler);
  },
  onScopeChanged(cb: (ev: ScopeChangedEvent) => void) {
    const handler = (_e: Electron.IpcRendererEvent, ev: ScopeChangedEvent) => cb(ev);
    ipcRenderer.on(IpcChannel.app.scopeChanged, handler);
    return () => ipcRenderer.off(IpcChannel.app.scopeChanged, handler);
  },
  onScopeEnding(cb: () => void) {
    const handler = () => cb();
    ipcRenderer.on(IpcChannel.app.scopeEnding, handler);
    return () => ipcRenderer.off(IpcChannel.app.scopeEnding, handler);
  },

  // --- Onboarding chrome toggle (260728) ---
  windowSetButtonsVisible: (visible: boolean) =>
    ipcRenderer.invoke(IpcChannel.window.setButtonsVisible, visible),

  // --- Factory reset (260728) ---
  factoryReset: () => ipcRenderer.invoke(IpcChannel.app.factoryReset),
};

/**
 * Every bridge method that returns a promise rejects with main's own message
 * (261119). Electron rejects a failed `ipcRenderer.invoke` with "Error
 * invoking remote method '<channel>': Error: <message>", and screens that
 * showed `err.message` printed that wrapper to users ("... 'chars:add-to-
 * library': Error: You can only have 4 companions ..."). Wrapping the api
 * once here covers every invoke, including ones added later, without
 * touching each method. Main's console still logs the full error ("Error
 * occurred in handler for ..."), and the renderer turns technical messages
 * into plain copy with `userFacingError` (lib/errors.ts).
 */
function withCleanRejections<T extends object>(target: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(target)) {
    if (typeof value !== 'function') {
      out[key] = value;
      continue;
    }
    out[key] = (...args: unknown[]): unknown => {
      const result: unknown = (value as (...a: unknown[]) => unknown).apply(target, args);
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        return Promise.resolve(result).catch((err: unknown) => {
          throw unwrapIpcRejection(err);
        });
      }
      return result;
    };
  }
  return out as T;
}

contextBridge.exposeInMainWorld('sei', withCleanRejections(api));
// 261207 (T651): launch timing, the bridge is exposed (launchMarks.ts).
markPreloadDone();
