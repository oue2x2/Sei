/**
 * Source-contract tests for OnboardApp's W6 local-mode onboarding
 * (260817, china-compat). Repo convention (no @testing-library/react):
 * grep-style checks over the source.
 *
 * Invariants under test:
 *   1. CLOUD PATH UNTOUCHED — runCloudSetup still saves the cloud config,
 *      persists the questionnaire (prefsSave), and generates the companion,
 *      and the cloud branch of the setup dispatch runs it exactly when no
 *      local choices are armed.
 *   2. LOCAL PATH RESTORED — runLocalSetup mirrors the full cloud arc:
 *      config save with the picked provider + model (provider_config, where
 *      the llm layer reads it), prefsSave, BYOK generateUnique, and the
 *      'return' scene so a generated companion reaches the FULL tutorial.
 *   3. Voice engine choices are OPTIONAL and only written when made
 *      (absent = Whisper-fallback STT / ElevenLabs TTS semantics).
 *   4. The wizard uses the scene's native panel vocabulary, not ModalShell.
 *   5. Provider step upgrade: live model list + Test through llm:list-models
 *      / llm:test, the DeepSeek up-to-a-minute pending copy, and the
 *      non-vision hint naming the two vision surfaces.
 *   6. Pack downloads confirm with exact sizes from speech:pack-status and
 *      show live progress from speech:pack-state.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(resolve(__dirname, 'OnboardApp.tsx'), 'utf-8');

describe('OnboardApp W6: cloud path untouched', () => {
  it('runCloudSetup keeps its exact save/prefs/generate arc', () => {
    const cloud = src.slice(src.indexOf('runCloudSetup = useCallback'), src.indexOf('}, [buildConfig, trackCompleted]);'));
    expect(cloud).toContain("saveConfig(buildConfig('cloud-proxy'))");
    expect(cloud).toContain('prefsSave');
    expect(cloud).toContain('generateUnique');
    // 261005: counted at the config save, not after generation.
    expect(cloud).toContain("trackCompleted(a.skipCreation ? 'skip' : 'new')");
    expect(cloud.indexOf('trackCompleted(')).toBeLessThan(cloud.indexOf('generateUnique'));
    expect(cloud).toContain("setPhase({ k: 'return' })");
  });
  it('the setup phase dispatches to the cloud path when no local choices are armed', () => {
    expect(src).toContain(
      "if (phase.k === 'setup') void (localChoicesRef.current ? runLocalSetup() : runCloudSetup());",
    );
  });
});

describe('OnboardApp W6: local path restored (full onboarding)', () => {
  const local = src.slice(src.indexOf('const runLocalSetup'), src.indexOf('useEffect(() => {\n    if (phase.k === \'setup\')'));

  it('saves the local config with the picked provider and model where the llm layer reads it', () => {
    expect(local).toContain("buildConfig('local', choices.provider");
    expect(local).toContain('provider_config: { [choices.provider]: { model: choices.model } }');
  });
  it('persists the questionnaire (prefsSave) exactly like the cloud path', () => {
    expect(local).toContain('prefsSave');
    expect(local).toContain('companion_age_range');
    expect(local).toContain('companion_dynamics');
  });
  it('runs BYOK generation and routes the result into the return scene (full tutorial)', () => {
    expect(local).toContain('generateUnique');
    expect(local).toContain('genCharacterIdRef.current = characterId');
    expect(local).toContain("setPhase({ k: 'return' })");
  });
  it('writes stt/tts engines only when chosen — absent keys keep default semantics', () => {
    expect(local).toContain('...(choices.stt ? { stt_engine: choices.stt } : {})');
    expect(local).toContain('...(choices.tts ? { tts_engine: choices.tts } : {})');
  });
  it('still tracks onboarding_completed and honors skipCreation', () => {
    expect(local).toContain("trackCompleted('byok')");
    expect(local.indexOf('trackCompleted(')).toBeLessThan(local.indexOf('generateUnique'));
    expect(local).toContain('skipCreation');
  });
});

describe('OnboardApp W6: local wizard steps', () => {
  it('is a four-step wizard in the panel idiom (no ModalShell)', () => {
    expect(src).toContain("'key' | 'model' | 'stt' | 'tts'");
    expect(src).not.toContain('ModalShell');
    expect(src).toContain('styles.panel');
  });
  it('model step lists live models and tests through the layer', () => {
    expect(src).toContain('llmListModels');
    expect(src).toContain('llmTest');
    expect(src).toContain('DEFAULT_MODELS');
  });
  it('carries the DeepSeek up-to-a-minute pending copy', () => {
    expect(src).toContain('Testing... DeepSeek can take up to a minute to answer.');
  });
  it('marks non-vision models with the two vision surfaces by name', () => {
    expect(src).toContain('This model cannot see images. Screen sharing and Draw! need a vision model.');
  });
  it('both voice steps offer a decide-later path', () => {
    expect((src.match(/Decide later/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });
  it('local options drop the decorative (free) badge and confirm the download in MB', () => {
    expect(src).not.toContain('Whisper (free)');
    expect(src).toContain('SenseVoice (best for Chinese)');
    expect(src).toContain("'Local voices'");
    expect(src).toContain('Download? ({mb} MB)');
  });
  it('pack sizes come from speech:pack-status and progress from speech:pack-state', () => {
    expect(src).toContain('speechPackStatus');
    expect(src).toContain('onSpeechPackState');
    expect(src).toContain('speechPackDownload');
    // No hardcoded pack byte counts in the component.
    expect(src).not.toMatch(/82_?038_?311|165_?783_?878/);
  });
  it('ollama may proceed without an API key; every other provider requires one', () => {
    expect(src).toContain("key.trim() !== '' || provider === 'ollama'");
  });
  it('ollama hides the key field and any pasted key is cleared on switching to it (260915)', () => {
    // The password input renders only on the non-ollama branch, replaced by
    // the keyless note; the heading no longer asks for a key.
    expect(src).toContain("if (next === 'ollama') setKey('')");
    expect(src).toContain("? tt('Pick your model provider.')");
    const keyStep = src.slice(src.indexOf("if (step === 'key') {"), src.indexOf("if (step === 'model') {"));
    expect(keyStep).toMatch(/provider === 'ollama' \? \(\s*<p[^]*?needs no API key[^]*?\) : \(\s*<input/);
  });
});

describe('OnboardApp: key-step probe (260817)', () => {
  it('Continue on the key step probes the key before advancing', () => {
    // submitKey saves the key, then asks the probe; only an 'ok' verdict
    // advances to the model step.
    expect(src).toContain('const verdict = await probeKey()');
    expect(src).toContain("if (verdict === 'ok')");
    expect(src).toContain('setProbe(verdict)');
  });
  it('the probe rides the transport helper (openrouter tests, others list)', () => {
    expect(src).toContain('keyProbeTransport(provider)');
    expect(src).toContain('keyProbeVerdict(provider,');
  });
  it('a definite failure interrupts with Back and Continue anyway', () => {
    expect(src).toContain('keyProbeLine(provider, probe)');
    expect(src).toContain('keyProbeConsequence(probe)');
    expect(src).toContain('Continue anyway');
  });
  it('Continue anyway on a REJECTED key skips generation; a re-submitted key un-skips it', () => {
    expect(src).toContain("if (probe === 'rejected' || probe === 'region') skipGenRef.current = true;");
    expect(src).toContain('skipGenRef.current = false;');
    expect(src).toContain('...(skipGenRef.current ? { skipGeneration: true } : {})');
  });
  it('runLocalSetup honors skipGeneration (reduced tutorial, no wasted timeout)', () => {
    expect(src).toContain('if (!a.skipCreation && !choices.skipGeneration)');
  });
  it('the probe shows a busy note while checking', () => {
    expect(src).toContain('Checking your key...');
  });
});

describe('OnboardApp: attribution question (261001)', () => {
  it('is its own line, asked after the name and only when this machine has not been asked', () => {
    expect(src).toContain("heardQ: 'Quick one before we start. Where did you hear about Sei?'");
    expect(src).toContain("goLine(shouldAskAttribution() ? 'heardQ' : 'job')");
  });
  it('is marked as asked when shown, not when answered', () => {
    expect(src).toContain("if (line === 'heardQ') markAttributionAsked();");
  });
  it('never blocks: every option and Skip go on to job, and a background click does not skip it', () => {
    const ctl = src.slice(src.indexOf("case 'heardQ': {"), src.indexOf("case 'job':\n      return ("));
    expect(ctl).toContain('ATTRIBUTION_OPTIONS.map');
    expect(ctl).toContain('sei.track(ev.event, ev.props)');
    expect(ctl).toContain("goLine('job')");
    expect(ctl).toContain("onClick={() => answer(null)}");
    expect(ctl).toContain("tt('Skip')");
    expect(src).toMatch(/!\['newQ', 'nameQ', 'heardQ',/);
  });
});

describe('OnboardApp: attribution follow-up (261012)', () => {
  it('AI and Google search go to their follow-up line; everything else straight to job', () => {
    const ctl = src.slice(src.indexOf("case 'heardQ': {"), src.indexOf("case 'heardAi':"));
    expect(ctl).toContain("goLine(hasAttributionDetail(source) ? DETAIL_LINE[source] : 'job')");
    expect(src).toContain("ai_assistant: 'heardAi',");
    expect(src).toContain("google_search: 'heardGoogle',");
    expect(src).toContain("heardAi: 'Ooh, another AI! Which one?'");
    expect(src).toContain("heardGoogle: 'Nice! What did you search for?'");
  });
  it('is one tap or Skip, both on to job, and a background click does not skip it', () => {
    const ctl = src.slice(src.indexOf("case 'heardAi':\n    case 'heardGoogle': {"), src.indexOf("case 'job':\n      return ("));
    expect(ctl).toContain('ATTRIBUTION_DETAIL_OPTIONS[source].map');
    expect(ctl).toContain('attributionDetailEvent(source, detail)');
    expect(ctl).toContain('sei.track(ev.event, ev.props)');
    expect(ctl).toContain("goLine('job')");
    expect(ctl).toContain('onClick={() => answerDetail(null)}');
    expect(ctl).toContain("tt('Skip')");
    // The main question was answered, so the shared step is not marked skipped.
    expect(ctl).not.toContain('markStep(');
    expect(src).toMatch(/!\['newQ', 'nameQ', 'heardQ', 'heardAi', 'heardGoogle',/);
  });
});

describe('OnboardApp 261005: onboarding_completed fires on every completion', () => {
  it('is sent from one helper, once, and never for the boot sign-in variant', () => {
    const helper = src.slice(src.indexOf('const trackCompleted = useCallback'), src.indexOf('/** Fade + hand off to App.'));
    expect(helper).toContain("sei.track('onboarding_completed'");
    expect(helper).toContain('if (startAtSignIn || completedTrackedRef.current) return;');
    expect(src.match(/sei\.track\('onboarding_completed'/g)).toHaveLength(1);
  });
  it('welcome-existing and both returning completions report it', () => {
    expect(src).toContain("trackCompleted('existing');\n        complete(false, null);");
    expect(src.match(/trackCompleted\('returning'\);\n\s*complete\(false, null\);/g)).toHaveLength(2);
  });
  it('every complete(false, null) in the scene is preceded by a trackCompleted', () => {
    const calls = src.split('complete(false, null)').length - 1;
    const tracked = (src.match(/trackCompleted\('(existing|returning)'\);\n\s*complete\(false, null\)/g) ?? []).length;
    expect(tracked).toBe(calls);
  });
});

describe('OnboardApp 261005: step analytics', () => {
  it('feeds the phase-derived step key to the tracker', () => {
    expect(src).toContain('stepTrackerRef.current?.enter(stepKey);');
    expect(src).toContain("stepTrackerRef.current?.finish('complete');");
    expect(src).toContain("stepTrackerRef.current?.abandon('left_view')");
  });
  it('marks the skip buttons', () => {
    const ctl = src.slice(src.indexOf('function LineControls('), src.indexOf('/* ── Auth panel'));
    expect(ctl.match(/markStep\('skip'\)/g)).toHaveLength(3);
  });
  it('the boot sign-in variant is not tracked', () => {
    expect(src).toContain('if (!startAtSignIn && stepTrackerRef.current === null)');
  });
});

describe('OnboardApp 261007: returning-panel local mode on an unset-up computer', () => {
  const onLocal = src.slice(src.indexOf('onLocal={() => {'), src.indexOf("setPhase({ k: 'local-setup' });"));
  it('checks the local profile before completing as a returning player', () => {
    expect(onLocal).toContain("if (returningLocalRoute(await accountHasProfile()) === 'set-up') {");
    expect(onLocal.indexOf("resumeAsNew('noProfile')")).toBeLessThan(onLocal.indexOf('complete(false, null)'));
  });
  it('Sui comes back with the noProfile line and goes straight to the name', () => {
    expect(src).toContain("if (p.k === 'no-account') return { k: 'line', id: p.line };");
    const adv = src.slice(src.indexOf("case 'noProfile':"), src.indexOf("case 'nameQ':"));
    expect(adv).toContain('answersRef.current.returning = false;');
    expect(adv).toContain("goLine('nameQ');");
  });
  it('the new line advances on click and gets the continue hint', () => {
    const hints = src.slice(src.indexOf('const HINT_LINES'), src.indexOf('/* ── Machine'));
    expect(hints).toContain("'noProfile'");
  });
});

describe('OnboardApp: the scene never waits on transitionend alone (261012)', () => {
  const scene = readFileSync(resolve(__dirname, 'OnboardScene.tsx'), 'utf-8');

  it('transitionend handlers only feed the stage gates', () => {
    const handlers = scene.slice(scene.indexOf('const onGroundEnd'), scene.indexOf('const suiClass'));
    expect(handlers).toContain('groundGate.current?.transitionEnded()');
    expect(handlers).toContain('suiGate.current?.transitionEnded()');
    expect(handlers).not.toMatch(/cbs\.current\.on(GroundIn|GroundOut|SuiEntered|SuiLeft)/);
  });

  it('every stage callback is fired from a gate (transition, watchdog, skip or reduced motion)', () => {
    for (const cb of ['onGroundIn', 'onGroundOut', 'onSuiEntered', 'onSuiLeft']) {
      const uses = scene.split(`cbs.current.${cb}?.(by)`).length - 1;
      expect(uses, cb).toBe(1);
    }
    expect(scene.match(/armTransitionGate\(/g)).toHaveLength(2);
  });

  it('the intro starts when the window can show it, can be skipped, and honours reduced motion', () => {
    expect(src).toContain('const cancel = whenVisible(() => {');
    expect(src).toContain("phase.k === 'intro'\n            ? skipIntro");
    expect(src).toContain('instant={sceneInstant}');
    expect(src).toContain('(prefers-reduced-motion: reduce)');
  });

  it('how the intro advanced rides the intro step event, not a new event', () => {
    expect(src).toContain('intro_advanced_by: summarizeAdvance(');
    expect(src).not.toMatch(/sei\.track\('onboarding_intro/);
  });
});

describe('OnboardApp 261029: the sign-in panel never waits on a push it missed', () => {
  it('starts from the store, not from a hard-coded local', () => {
    expect(src).toContain('useRef<AuthState>(useAuthStore.getState().state)');
    expect(src).not.toContain("useRef<AuthState>({ kind: 'local' })");
  });
  // The rules themselves (which push or snapshot counts for which account)
  // are behavior-tested in lib/signInScopeGate.test.ts; OnboardApp cannot be
  // mounted with effects here (no DOM in this test setup). These pin the
  // wiring: every signal goes through the gate, and nothing else marks the
  // profile ready.
  it('routes both pushes and the mount-time check through the sign-in scope gate', () => {
    const plumbing = src.slice(src.indexOf('const scopeGateRef = useRef'), src.indexOf('// ── Scene choreography'));
    expect(plumbing).toContain('createSignInScopeGate({');
    expect(plumbing).toContain('readSnapshot: readAuthSnapshot');
    expect(plumbing).toContain('sei.onAuthState((s) => gate.onAuth(s))');
    expect(plumbing).toContain('sei.onScopeChanged((ev) => gate.onScopeChanged(ev))');
    expect(plumbing).toContain('gate.confirm();');
    expect(plumbing).toContain('gate.dispose();');
  });
  it('only the gate sets the profile ready (review 261029: a move onto A is not a sign-in as B)', () => {
    expect(src).not.toContain("ev.reason !== 'sign-out'");
    expect(src).not.toMatch(/scopeReadyRef\.current = true/);
  });
  it('a session restored at boot asks the gate instead of proceeding on the auth state alone', () => {
    const effect = src.slice(src.indexOf("if (authRef.current.kind === 'signed_in' && phase.mode === 'new') {"));
    const body = effect.slice(0, effect.indexOf('}, [phase.k]);'));
    expect(body).toContain('scopeGateRef.current?.confirm();');
    expect(body).not.toContain('proceedAfterAuth');
    // The sign-in watch proceeds once the gate says ready.
    expect(src).toContain("if (authRef.current.kind === 'signed_in' && scopeReadyRef.current) {");
  });
});
