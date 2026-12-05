/**
 * 261205 (T627): stamps `script_start`, the entry chunk starting to run
 * (lib/rendererMarks.ts). main.tsx imports it right after devHarnessStubs so
 * it runs ahead of React and the app graph. Side effect only.
 */
import { markRenderer } from './rendererMarks';

markRenderer('script_start');
