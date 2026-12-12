/**
 * 261104: DST deaths and respawns for `bot_session_ended`. The bot posts
 * `{type:'dst-lives', respawns, deaths, lastDeathCause, ...}` at spawn and
 * after every death, respawn and revival (src/bot/adapter/dontstarve/runtime.js postLives); main keeps
 * the newest per character and folds it into the end event once. Shape
 * only: the cause is a game id such as `darkness` or `spider`.
 */
import { DstLivesMessageSchema } from '../../../shared/dstIpc';

export interface DstLivesProps {
  respawns: number;
  deaths: number;
  last_death_cause?: string;
  /** 261212: follows to the other shard (stairs, sinkholes). */
  migrations?: number;
  /** 261212: times the body was put back beside a host it lost. */
  catchups?: number;
  /** 261212: 'respawn' | 'ghost' | 'ghost_unsupported' | 'ghosts_disabled' (the death-mode setting as it ran). */
  ghost_mode?: string;
  /** 261212 ghost mode: seconds as a ghost this session. */
  ghost_seconds?: number;
  /** 261212 ghost mode: revivals this session. */
  revivals?: number;
  /** 261212 ghost mode: what revived her last (heart, touchstone, effigy, amulet, watch, portal, other). */
  revived_by?: string;
}

export interface DstLivesReporter {
  /** A raw port message; invalid ones are ignored. */
  note(characterId: string, raw: unknown): void;
  /** The session's props (zeros when nothing was reported), then forget it. */
  take(characterId: string): DstLivesProps;
}

export function createDstLivesReporter(): DstLivesReporter {
  const lives = new Map<string, DstLivesProps>();
  return {
    note(characterId, raw) {
      const parsed = DstLivesMessageSchema.safeParse(raw);
      if (!parsed.success) return;
      const m = parsed.data;
      lives.set(characterId, {
        respawns: m.respawns,
        deaths: m.deaths,
        ...(m.lastDeathCause ? { last_death_cause: m.lastDeathCause } : {}),
        ...(m.migrations ? { migrations: m.migrations } : {}),
        ...(m.catchups ? { catchups: m.catchups } : {}),
        ...(m.ghostMode ? { ghost_mode: m.ghostMode } : {}),
        ...(m.ghostSeconds != null ? { ghost_seconds: m.ghostSeconds } : {}),
        ...(m.revivals != null ? { revivals: m.revivals } : {}),
        ...(m.revivedBy ? { revived_by: m.revivedBy } : {}),
      });
    },
    take(characterId) {
      const v = lives.get(characterId);
      lives.delete(characterId);
      return v ?? { respawns: 0, deaths: 0 };
    },
  };
}
