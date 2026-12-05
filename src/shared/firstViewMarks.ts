/**
 * Renderer launch phases for `app_first_view` (261205, T627). `renderer_ms`
 * alone (renderer navigation start to the first view) could not say where
 * the time went, so the renderer stamps each step of its boot as a
 * performance mark (`sei:<phase>`) and the event carries them as
 * `renderer_<phase>_ms`, all on the same clock as `renderer_ms` (ms since
 * the renderer's navigation start). A phase that did not happen before the
 * first view is left out. Shape only.
 *
 * In launch order (from the browser's own timing for the first three):
 *   html_loaded    index.html read (navigation timing responseEnd); before it
 *                  is the renderer process start, the preload, the file read
 *   html_parsed    index.html parsed (navigation timing domInteractive); the
 *                  module scripts start after this
 *   first_paint    the static boot splash painted (paint timing first-paint)
 *   script_start   the entry chunk started running (its chunks are fetched
 *                  and the shared chunk it imports has run)
 *   render_called  every module of the app graph evaluated; root.render(<App/>)
 *   shell_commit   React's first commit of the app shell (the splash view)
 *   ipc_ready      the preload's IPC gate opened (main registered its
 *                  handlers; every call before this waited for it). Not
 *                  ordered: on a fast main it lands before html_parsed
 *   config         the boot's first config read returned
 *   characters     the character list loaded
 *   hydrated       the first profile read finished (library state included)
 *   warnings       the startup-warnings read finished; the auth wait starts
 *   route          the first view was decided (auth wait and re-read done)
 *   navigate       the first view was set (a saved tour step was checked)
 * then renderer_ms: that view's commit.
 */

export const RENDERER_PHASES = [
  'html_loaded',
  'html_parsed',
  'first_paint',
  'script_start',
  'render_called',
  'shell_commit',
  'ipc_ready',
  'config',
  'characters',
  'hydrated',
  'warnings',
  'route',
  'navigate',
] as const;

export type RendererPhase = (typeof RENDERER_PHASES)[number];

/** The phases the browser times itself (read at report time, never stamped). */
export type BrowserTimedPhase = 'html_loaded' | 'html_parsed' | 'first_paint';

/** The phases the app stamps as performance marks. */
export type StampedPhase = Exclude<RendererPhase, BrowserTimedPhase>;

/** The performance mark name of a stamped phase. */
export function rendererMarkName(phase: StampedPhase): string {
  return `sei:${phase}`;
}

/** The app_first_view prop of a phase. */
export function rendererPhaseKey(phase: RendererPhase): string {
  return `renderer_${phase}_ms`;
}
