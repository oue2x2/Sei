import { defineConfig, externalizeDepsPlugin, loadEnv } from 'electron-vite';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import path from 'node:path';

/**
 * 261210 (T667, launch speed): every preload runs sandboxed (the main window
 * since T667, safe mode and the SeiLink host before it). A sandboxed preload
 * is evaluated as one script whose `require` knows only `electron` (and a few
 * polyfills): a shared chunk (`require("./x-hash.cjs")`), an npm package left
 * external or a Node builtin would throw at load, leaving the window with no
 * `window.sei` at all. Fail the build instead. Bundle what the preload needs,
 * keep Node-only code in main.
 */
function sandboxedPreloadGuard(): Plugin {
  return {
    name: 'sei-sandboxed-preload-guard',
    generateBundle(_options, bundle) {
      const problems: string[] = [];
      for (const out of Object.values(bundle)) {
        if (out.type !== 'chunk') continue;
        if (!out.isEntry) problems.push(`${out.fileName} is a shared chunk`);
        for (const dep of [...out.imports, ...out.dynamicImports]) {
          if (dep !== 'electron') problems.push(`${out.fileName} requires "${dep}"`);
        }
      }
      if (problems.length) {
        this.error(`a sandboxed preload must be one file that requires only "electron": ${problems.join('; ')}`);
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  // Pull optional overrides from .env at config load. Empty prefix = read all
  // keys; we whitelist explicitly below so we never expose unrelated shell env
  // vars to the bundle. Since the 260704 anon-key migration ALL of these are
  // optional — with no .env, Supabase access routes through the sei proxy
  // (api.sei.gg/supabase) which injects the anon key server-side (env.ts).
  const env = loadEnv(mode, process.cwd(), '');
  return {
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: 'dist/main',
      rollupOptions: {
        // 261031 (T277): `index` is the boot shim (dist/main/index.js, the
        // package.json main), `app` the app itself, loaded by the shim only
        // in a normal start. Modules that read __dirname (index.ts,
        // botSupervisor.ts) must stay in the app entry chunk: the ESM shim
        // gives each chunk its own __dirname, and shared chunks land in
        // dist/main/chunks/.
        input: { index: path.resolve('src/main/boot.ts'), app: path.resolve('src/main/index.ts') },
      },
    },
    define: {
      // OPTIONAL direct-to-Supabase override (self-hosters). ANON key is
      // public-by-design (RLS is the security gate). See .env.example.
      'import.meta.env.SUPABASE_URL': JSON.stringify(env.SUPABASE_URL ?? ''),
      'import.meta.env.SUPABASE_ANON_KEY': JSON.stringify(env.SUPABASE_ANON_KEY ?? ''),
      // 261031: the publisher Windows updates on Velopack must be Authenticode
      // signed by (velopackVerify.ts). release.yml exports it only when Azure
      // signing is fully configured; unset = an unsigned build, check off.
      'import.meta.env.SEI_WIN_PUBLISHER': JSON.stringify(env.SEI_WIN_PUBLISHER ?? ''),
      // 261031 (T278): the release channel, `sei-channel=stable|beta`, set by
      // release.yml on a tag build only. Any other build (dev, a local
      // dist:*, the spike and dry-run workflows) bakes '' and reads as a
      // dev/test channel, which sends no analytics (analyticsContext.ts).
      'import.meta.env.SEI_RELEASE_CHANNEL': JSON.stringify(env.SEI_RELEASE_CHANNEL ?? ''),
      // Phase 13 — proxy host. Read at main-process module load via
      // process.env.* (proxyClient.ts, botSupervisor.ts). Checkout + portal
      // sessions are minted server-side by the proxy (Polar migration 2026-06),
      // so no product/variant ids are injected into the client bundle anymore.
      //
      // Defined ONLY when set (260704): an unconditional `?? ''` define
      // substituted the literal '' into every `process.env.SEI_PROXY_URL ??
      // 'https://api.sei.gg'` consumer, silently killing the default for
      // .env-less (GitHub from-source) builds. Leaving the key undefined keeps
      // the expression as a real runtime env lookup → undefined → fallback.
      ...(env.SEI_PROXY_URL
        ? { 'process.env.SEI_PROXY_URL': JSON.stringify(env.SEI_PROXY_URL) }
        : {}),
      // KusArt portrait generation moved behind the proxy (260709,
      // /generate/portrait passthrough) — no KUSART_* build-time defines
      // anymore; the key lives ONLY in the proxy's Fly secrets.
      // PostHog product analytics (src/main/analytics.ts). The phc_ project key
      // is public/write-only (safe to embed); the real default is baked into
      // analytics.ts, so this override is only for pointing a build at a
      // different project/host. Same defined-only-when-set rule as above so an
      // unset key leaves the runtime lookup live → baked default.
      ...(env.POSTHOG_KEY
        ? { 'process.env.POSTHOG_KEY': JSON.stringify(env.POSTHOG_KEY) }
        : {}),
      ...(env.POSTHOG_HOST
        ? { 'process.env.POSTHOG_HOST': JSON.stringify(env.POSTHOG_HOST) }
        : {}),
      // Backseat salience gate dev credentials (260728). salienceGate.ts reads
      // process.env.SEI_GATE_DEV_KEY at RUNTIME, and nothing exports .env into
      // the dev process — so before this define existed, the key sat in .env
      // while every dev run logged "no SEI_GATE_DEV_KEY" and gated closed.
      // Injected in DEV ONLY: this is a real DeepInfra secret, and a packaged
      // build must never bake it into the bundle (production is meant to route
      // the gate through the proxy; until then packaged builds run on user and
      // jolt triggers alone, which is the documented state).
      ...(mode !== 'production' && env.SEI_GATE_DEV_KEY
        ? { 'process.env.SEI_GATE_DEV_KEY': JSON.stringify(env.SEI_GATE_DEV_KEY) }
        : {}),
      ...(mode !== 'production' && env.SEI_GATE_MODEL
        ? { 'process.env.SEI_GATE_MODEL': JSON.stringify(env.SEI_GATE_MODEL) }
        : {}),
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin(), sandboxedPreloadGuard()],
    build: {
      outDir: 'dist/preload',
      rollupOptions: {
        // safeMode: the safe-mode screen's preload (imports only electron).
        // seilinkHost: the SeiLink room host page's preload (imports only electron).
        input: {
          index: path.resolve('src/preload/index.ts'),
          safeMode: path.resolve('src/preload/safeMode.ts'),
          seilinkHost: path.resolve('src/preload/seilinkHost.ts'),
        },
        // 261207 (T651, launch speed): the preload reaches shared/ipc.ts for
        // its channel names, which drags in the Stardew / DST zod schemas.
        // The preload never uses them, but rollup kept every `z.object(...)`
        // (it cannot tell zod's builders are side-effect free), so each window
        // load required zod (10 files, ~160 KB) and built ~20 dead schemas
        // before the bridge existed. Marking `z` pure drops the unused
        // schemas, and `no-external` then drops the unused `require("zod")`.
        // A schema the preload really uses is still kept (with its require).
        treeshake: { manualPureFunctions: ['z'], moduleSideEffects: 'no-external' },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs',
          chunkFileNames: '[name]-[hash].cjs',
        },
      },
    },
  },
  renderer: {
    root: path.resolve('src/renderer'),
    // file:// in packaged builds needs relative asset URLs; without this,
    // url('/img/...') in CSS resolves to filesystem root → ERR_FILE_NOT_FOUND.
    base: './',
    build: {
      outDir: path.resolve('dist/renderer'),
      emptyOutDir: true,
      rollupOptions: {
        // seilink-host: the SeiLink room host page (the desktop wallpaper,
        // src/main/seilink/host/hostEntry.ts), its own small bundle.
        input: { index: path.resolve('src/renderer/index.html'), seilinkHost: path.resolve('src/renderer/seilink-host.html') },
      },
    },
    plugins: [react()],
    // Voice dictation (260705): the Whisper STT worker
    // (lib/voice/whisperWorker.ts) imports @huggingface/transformers, which
    // code-splits — Vite's default iife worker format can't hold multiple
    // chunks, so production builds need ES-module workers (dev always uses
    // ESM workers regardless).
    worker: {
      format: 'es' as const,
    },
    // Pre-bundle the Whisper dep at dev-server startup. @huggingface/transformers
    // is imported ONLY inside the whisperWorker Web Worker, and Vite's startup
    // dependency scanner does not crawl `new Worker(new URL(...))` graphs — so on
    // a cold cache the dep is absent from the initial optimize pass. The FIRST
    // voice call then loads the worker, Vite discovers the heavy new dep, re-runs
    // optimization, and issues a full-page reload ("optimized dependencies
    // changed. reloading"). That reload remounts the app and the bootstrap effect
    // routes to Home — i.e. clicking "call" bounced the user to the home screen
    // (dev only; packaged builds are pre-bundled so never hit this). Forcing the
    // dep into `include` makes it part of the startup optimize pass, so the
    // worker's first load finds it already optimized and no reload fires.
    optimizeDeps: {
      include: ['@huggingface/transformers'],
    },
    resolve: {
      alias: {
        '@': path.resolve('src/renderer/src'),
        '@shared': path.resolve('src/shared'),
      },
    },
  },
  };
});
