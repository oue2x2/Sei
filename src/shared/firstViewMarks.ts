/**
 * Renderer launch phases for `app_first_view` (261205, T627). `renderer_ms`
 * alone (renderer navigation start to the first view) could not say where
 * the time went, so the renderer stamps each step of its boot as a
 * performance mark (`sei:<phase>`) and the event carries them as
 * `renderer_<phase>_ms`, all on the same clock as `renderer_ms` (ms since
 * the renderer's navigation start). A phase that did not happen before the
 * first view is left out. Shape only.
 *
 * In launch order (fetch_start, response_start, html_loaded, html_parsed and
 * first_paint are the browser's own timing; the rest are stamped):
 *   fetch_start    261207 (T651): the browser starts the file:// read of
 *                  index.html (navigation timing fetchStart)
 *   response_start 261207 (T651): the read's first bytes are in (navigation
 *                  timing responseStart; under file:// the read is done here)
 *   process_start  261210 (T667): the renderer process was created
 *                  (process.getCreationTime(), stamped by the preload; works
 *                  sandboxed). Left out on Linux (whole-second clock) and
 *                  when before the navigation start
 *   node_init      261207 (T651): Node's per-process init in this renderer
 *                  process (Node's timeOrigin, stamped by the preload), the
 *                  closest cheap stand-in for the process start: on Linux it
 *                  lands ~40-50 ms after the process was forked (checked
 *                  against /proc). Left out if before the navigation start
 *   html_loaded    index.html in the renderer (navigation timing
 *                  responseEnd). The navigation commits through main's UI
 *                  thread, so a long synchronous stretch in main after
 *                  loadFile delays this (measured 261207: a 1 s block in main
 *                  right after window_created moved it by ~1 s). Main's own
 *                  marks in the same event line it up: navigation start on
 *                  main's clock is about ms_since_process_start - renderer_ms
 *   node_env       261207 (T651): the renderer's Node environment is
 *                  created for the preload (sandbox off), after the commit.
 *                  node_init and node_env are gone since 261210 (T667): the
 *                  main window's renderer is sandboxed and has no Node
 *   preload_start  261207 (T651): the preload's first module runs (node_env
 *                  to here is Node's bootstrap, ~120-150 ms on Linux). It
 *                  waits for main's JS thread: Electron fetches the preload
 *                  with a sync IPC main answers (261210: a 600 ms block in
 *                  main after the commit moved this by ~600 ms)
 *   preload_done   261207 (T651): window.sei is exposed, the preload is done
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
  'fetch_start',
  'response_start',
  'process_start',
  'node_init',
  'html_loaded',
  'node_env',
  'preload_start',
  'preload_done',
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
export type BrowserTimedPhase = 'fetch_start' | 'response_start' | 'html_loaded' | 'html_parsed' | 'first_paint';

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
