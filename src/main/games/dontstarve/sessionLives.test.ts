/** 261104: DST lives counters for bot_session_ended. */
import { describe, it, expect } from 'vitest';
import { createDstLivesReporter } from './sessionLives';

describe('createDstLivesReporter', () => {
  it('keeps the newest valid report per character and hands it over once', () => {
    const r = createDstLivesReporter();
    r.note('c1', { type: 'dst-lives', respawns: 0, deaths: 1, lastDeathCause: 'darkness' });
    r.note('c1', { type: 'dst-lives', respawns: 1, deaths: 1, lastDeathCause: 'darkness' });
    expect(r.take('c1')).toEqual({ respawns: 1, deaths: 1, last_death_cause: 'darkness' });
    expect(r.take('c1')).toEqual({ respawns: 0, deaths: 0 });
  });

  it('261212: carries migrations and catchups when there were any', () => {
    const r = createDstLivesReporter();
    r.note('c1', { type: 'dst-lives', respawns: 0, deaths: 0, migrations: 2, catchups: 1 });
    expect(r.take('c1')).toEqual({ respawns: 0, deaths: 0, migrations: 2, catchups: 1 });
    r.note('c1', { type: 'dst-lives', respawns: 0, deaths: 0, migrations: 0 });
    expect(r.take('c1')).toEqual({ respawns: 0, deaths: 0 });
  });

  it('261212 ghost mode: the mode, seconds as a ghost, revivals and what revived her (enums and counts only)', () => {
    const r = createDstLivesReporter();
    r.note('c1', { type: 'dst-lives', respawns: 0, deaths: 1, lastDeathCause: 'spider', ghostMode: 'ghost', ghostSeconds: 95, revivals: 1, revivedBy: 'touchstone' });
    expect(r.take('c1')).toEqual({ respawns: 0, deaths: 1, last_death_cause: 'spider', ghost_mode: 'ghost', ghost_seconds: 95, revivals: 1, revived_by: 'touchstone' });
    r.note('c1', { type: 'dst-lives', respawns: 1, deaths: 1, ghostMode: 'respawn' });
    expect(r.take('c1')).toEqual({ respawns: 1, deaths: 1, ghost_mode: 'respawn' });
    // Anything off the enums drops the whole report.
    r.note('c2', { type: 'dst-lives', respawns: 0, deaths: 1, ghostMode: 'ghost', revivedBy: 'Steve' });
    r.note('c2', { type: 'dst-lives', respawns: 0, deaths: 1, ghostMode: 'haunted' });
    expect(r.take('c2')).toEqual({ respawns: 0, deaths: 0 });
  });

  it('drops anything that is not shape (a player name as the cause, bad numbers)', () => {
    const r = createDstLivesReporter();
    r.note('c1', { type: 'dst-lives', respawns: 1, deaths: 2, lastDeathCause: 'Steve the Player' });
    r.note('c1', { type: 'dst-lives', respawns: -1, deaths: 2 });
    r.note('c1', { type: 'other' });
    expect(r.take('c1')).toEqual({ respawns: 0, deaths: 0 });
    r.note('c2', { type: 'dst-lives', respawns: 0, deaths: 0, lastDeathCause: null });
    expect(r.take('c2')).toEqual({ respawns: 0, deaths: 0 });
  });
});
