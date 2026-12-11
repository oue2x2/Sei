/**
 * 261207 (T651): stamps the preload's first launch phases (launchMarks.ts).
 * index.ts imports it before anything else so it runs ahead of the rest of
 * the preload. Side effect only.
 */
import { markPreloadStart } from './launchMarks';

markPreloadStart();
