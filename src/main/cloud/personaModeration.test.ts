// Persona moderation client gate (T643a, 261207). Synthetic characters only.
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __setPersonaModerationDepsForTest,
  checkPersonaDraft,
  isPersonaFlaggedProxyError,
  notePersonaFlaggedByProxy,
  personaCloudAllowed,
  personaKnownFlagged,
  setPersonaBlockedHandler,
  personaPublishStamp,
  personaLabelState,
  personaTextHash,
  sendPersonaAppeal,
  CLEAN_TTL_MS,
  FLAGGED_TTL_MS,
  type PersonaCharacter,
  type PersonaCloudRow,
} from './personaModeration';
import { NO_PERSONA_LABEL, personaHash16, personaModerationText, type PersonaBlockedEvent } from '../../shared/personaModeration';

const FLAGGED = { flagged: true, reason_code: 'explicit', reason: 'explicit sexual content', categories: ['sexual'], cached: false, hash: 'h', error_class: null };
const CLEAN = { flagged: false, reason_code: null, reason: null, categories: [], cached: true, hash: 'h', error_class: null };

function char(over: Partial<PersonaCharacter> = {}): PersonaCharacter {
  return { id: 'c1', name: 'Aria', description: null, persona: { source: 'kind and warm', expanded: 'Aria is kind and warm.' }, ...over };
}

let files: Map<string, string>;
let chars: Map<string, PersonaCharacter>;
let backend: 'cloud-proxy' | 'local';
let jwt: string | null;
let now: number;
let reply: (body: { text: string; source: string }) => Response | Promise<Response>;
let fetchImpl: ReturnType<typeof vi.fn>;
let tracked: Array<[string, Record<string, unknown>]>;
let blocked: PersonaBlockedEvent[];
let row: PersonaCloudRow | null;
let uid: string | null;
let appealReply: () => Response | Promise<Response>;

beforeEach(() => {
  files = new Map();
  chars = new Map([['c1', char()]]);
  backend = 'cloud-proxy';
  jwt = 'jwt';
  now = 1_000_000;
  reply = () => new Response(JSON.stringify(CLEAN), { status: 200 });
  fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => reply(JSON.parse(String(init?.body))));
  tracked = [];
  blocked = [];
  row = null;
  uid = null;
  appealReply = () => new Response(JSON.stringify({ ok: true, state: 'sent' }), { status: 200 });
  fetchImpl = vi.fn(async (url: string, init?: RequestInit) =>
    url.endsWith('/moderation/v1/persona/appeal') ? appealReply() : reply(JSON.parse(String(init?.body))),
  );
  __setPersonaModerationDepsForTest({
    fetchImpl: fetchImpl as unknown as typeof fetch,
    getJwt: async () => jwt,
    backendKind: async () => backend,
    getCharacter: async (id) => chars.get(id) ?? null,
    storePath: async () => '/virtual/persona-moderation.json',
    writeFile: async (p, d) => void files.set(p, d),
    track: (e, p) => void tracked.push([e, p]),
    now: () => now,
    fetchCloudRow: async () => row,
    currentUserId: async () => uid,
  });
  setPersonaBlockedHandler((ev) => blocked.push(ev));
});

afterEach(() => {
  setPersonaBlockedHandler(null);
  __setPersonaModerationDepsForTest(null);
});

describe('personaCloudAllowed', () => {
  it('local mode: never checked, always allowed', async () => {
    backend = 'local';
    reply = () => new Response(JSON.stringify(FLAGGED), { status: 200 });
    expect(await personaCloudAllowed('c1', 'chat')).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('bundled defaults are skipped', async () => {
    chars.set('c1', char({ is_default: true }));
    reply = () => new Response(JSON.stringify(FLAGGED), { status: 200 });
    expect(await personaCloudAllowed('c1', 'chat')).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('clean: allowed, checked once per persona version (retro source), proxy call shape', async () => {
    expect(await personaCloudAllowed('c1', 'chat')).toBe(true);
    expect(await personaCloudAllowed('c1', 'call')).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/moderation\/v1\/persona$/);
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer jwt');
    const body = JSON.parse(String(init.body));
    expect(body.source).toBe('retro');
    expect(body.text).toContain('You are Aria.');
    expect(body.text).toContain('Aria is kind and warm.');
    expect(tracked).toEqual([
      ['character_moderation_checked', { source: 'retro', flagged: false, categories: [], cached: true, error_class: null }],
    ]);
    // The store holds a hash, never the persona text.
    const stored = [...files.values()].join('');
    expect(stored).not.toContain('kind and warm');
  });

  it('flagged: refused, popup raised once per refusal with the reason, verdict remembered', async () => {
    reply = () => new Response(JSON.stringify(FLAGGED), { status: 200 });
    expect(await personaCloudAllowed('c1', 'call')).toBe(false);
    expect(blocked).toEqual([{ characterId: 'c1', name: 'Aria', reason_code: 'explicit', reason: 'explicit sexual content', surface: 'call' }]);
    expect(await personaCloudAllowed('c1', 'game', { notify: false })).toBe(false);
    expect(blocked).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('a clean edit restores cloud (new text, new check)', async () => {
    reply = () => new Response(JSON.stringify(FLAGGED), { status: 200 });
    expect(await personaCloudAllowed('c1', 'chat')).toBe(false);
    chars.set('c1', char({ persona: { source: 'a cheerful baker', expanded: 'Aria bakes bread.' } }));
    reply = () => new Response(JSON.stringify(CLEAN), { status: 200 });
    expect(await personaCloudAllowed('c1', 'chat')).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('fails open on every error and does not store it (next interaction asks again)', async () => {
    for (const make of [
      () => new Response('nope', { status: 404 }),
      () => new Response('oops', { status: 500 }),
      () => new Response('not json', { status: 200 }),
      () => {
        throw new Error('ECONNREFUSED');
      },
    ]) {
      reply = make;
      expect(await personaCloudAllowed('c1', 'chat')).toBe(true);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(blocked).toEqual([]);
    expect(tracked.map(([, p]) => p.error_class)).toEqual(['http_404', 'http_500', 'bad_reply', 'network']);
  });

  it('signed out: fails open without a request', async () => {
    jwt = null;
    expect(await personaCloudAllowed('c1', 'chat')).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('a degraded (lexical-only) clean answer is not stored, a degraded flag is', async () => {
    reply = () => new Response(JSON.stringify({ ...CLEAN, error_class: 'timeout' }), { status: 200 });
    await personaCloudAllowed('c1', 'chat');
    await personaCloudAllowed('c1', 'chat');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    reply = () => new Response(JSON.stringify({ ...FLAGGED, reason_code: 'minors', error_class: 'cap' }), { status: 200 });
    expect(await personaCloudAllowed('c1', 'chat')).toBe(false);
    expect(await personaCloudAllowed('c1', 'chat')).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(blocked[0]?.reason).toBe('sexual content involving minors');
  });

  it('a clean verdict expires after its TTL', async () => {
    await personaCloudAllowed('c1', 'chat');
    now += CLEAN_TTL_MS + 1;
    await personaCloudAllowed('c1', 'chat');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('a flagged verdict expires after 24 h (a server-side clear reaches the device by then)', async () => {
    reply = () => new Response(JSON.stringify(FLAGGED), { status: 200 });
    expect(await personaCloudAllowed('c1', 'chat', { notify: false })).toBe(false);
    now += FLAGGED_TTL_MS - 1;
    expect(await personaCloudAllowed('c1', 'chat', { notify: false })).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now += 2;
    reply = () => new Response(JSON.stringify(CLEAN), { status: 200 });
    expect(await personaCloudAllowed('c1', 'chat', { notify: false })).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('concurrent first interactions share one request', async () => {
    await Promise.all([personaCloudAllowed('c1', 'chat'), personaCloudAllowed('c1', 'call')]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('an unknown reason code from the proxy is dropped to null', async () => {
    reply = () => new Response(JSON.stringify({ ...FLAGGED, reason_code: 'weird', reason: 'x'.repeat(500) }), { status: 200 });
    await personaCloudAllowed('c1', 'chat');
    expect(blocked[0]?.reason_code).toBeNull();
    expect(blocked[0]?.reason?.length).toBe(120);
  });
});

describe('checkPersonaDraft', () => {
  it('only on cloud, source save', async () => {
    backend = 'local';
    expect((await checkPersonaDraft(char())).error_class).toBe('not_cloud');
    backend = 'cloud-proxy';
    reply = () => new Response(JSON.stringify(FLAGGED), { status: 200 });
    expect((await checkPersonaDraft(char())).flagged).toBe(true);
    expect(JSON.parse(String((fetchImpl.mock.calls[0] as [string, RequestInit])[1].body)).source).toBe('save');
    // The draft check never raises the interaction popup.
    expect(blocked).toEqual([]);
    // ...but the verdict it stored refuses the next interaction without a call.
    expect(await personaCloudAllowed('c1', 'chat')).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('personaKnownFlagged (TTS defense in depth)', () => {
  it('stored verdict only: never asks the proxy, never raises the popup', async () => {
    reply = () => new Response(JSON.stringify(FLAGGED), { status: 200 });
    // Nothing stored yet: not known, and no request is made.
    expect(await personaKnownFlagged('c1')).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    // A gated turn stores the flagged verdict...
    expect(await personaCloudAllowed('c1', 'call', { notify: false })).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // ...after which TTS for that character is refused, still with no request.
    expect(await personaKnownFlagged('c1')).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(blocked).toEqual([]);
  });

  it('a clean stored verdict, local mode, defaults, unknown ids and errors all allow', async () => {
    expect(await personaCloudAllowed('c1', 'chat')).toBe(true); // stores clean
    expect(await personaKnownFlagged('c1')).toBe(false);

    reply = () => new Response(JSON.stringify(FLAGGED), { status: 200 });
    chars.set('c2', char({ id: 'c2', persona: { source: 'other', expanded: 'other text' } }));
    await personaCloudAllowed('c2', 'chat', { notify: false }); // stores flagged
    expect(await personaKnownFlagged('c2')).toBe(true);
    backend = 'local';
    expect(await personaKnownFlagged('c2')).toBe(false); // own keys: nothing goes through Sei
    backend = 'cloud-proxy';
    chars.set('c2', { ...chars.get('c2')!, is_default: true });
    expect(await personaKnownFlagged('c2')).toBe(false);
    expect(await personaKnownFlagged('missing')).toBe(false);
    __setPersonaModerationDepsForTest({
      backendKind: async () => 'cloud-proxy',
      getCharacter: async () => {
        throw new Error('disk');
      },
    });
    expect(await personaKnownFlagged('c1')).toBe(false); // fails open
  });

  it('an edit to the persona clears it (the verdict is per persona text)', async () => {
    reply = () => new Response(JSON.stringify(FLAGGED), { status: 200 });
    await personaCloudAllowed('c1', 'chat', { notify: false });
    expect(await personaKnownFlagged('c1')).toBe(true);
    chars.set('c1', char({ persona: { source: 'gentle gardener', expanded: 'Aria tends a garden.' } }));
    expect(await personaKnownFlagged('c1')).toBe(false);
  });
});

describe('proxy refusal backstop', () => {
  it('recognizes the 403 persona_flagged SDK error only', () => {
    expect(isPersonaFlaggedProxyError({ status: 403, error: { error: 'persona_flagged' } })).toBe(true);
    expect(isPersonaFlaggedProxyError({ status: 403, error: { error: 'origin' } })).toBe(false);
    expect(isPersonaFlaggedProxyError({ status: 402 })).toBe(false);
    expect(isPersonaFlaggedProxyError(null)).toBe(false);
  });

  it('records the verdict and raises the popup; the next interaction is refused locally', async () => {
    await notePersonaFlaggedByProxy('c1', { reason: 'non-consensual sexual content' }, 'game');
    expect(blocked).toEqual([
      { characterId: 'c1', name: 'Aria', reason_code: 'non_consent', reason: 'non-consensual sexual content', surface: 'game' },
    ]);
    expect(await personaCloudAllowed('c1', 'chat', { notify: false })).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(tracked[0]).toEqual(['character_moderation_checked', { source: 'proxy', flagged: true, categories: [], cached: false, error_class: null }]);
  });
});

describe('verdict store on disk', () => {
  it('a flagged verdict survives a restart (no second proxy call), without persona text', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'persona-mod-'));
    const store = path.join(dir, 'persona-moderation.json');
    const realDeps = {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      getJwt: async () => jwt,
      backendKind: async () => backend,
      getCharacter: async (id: string) => chars.get(id) ?? null,
      storePath: async () => store,
      writeFile: (p: string, d: string) => writeFile(p, d, 'utf8'),
      track: () => {},
      now: () => now,
    };
    __setPersonaModerationDepsForTest(realDeps);
    reply = () => new Response(JSON.stringify(FLAGGED), { status: 200 });
    expect(await personaCloudAllowed('c1', 'chat', { notify: false })).toBe(false);
    await vi.waitFor(async () => expect(await readFile(store, 'utf8')).toContain('"flagged":true'));
    expect(await readFile(store, 'utf8')).not.toContain('kind and warm');
    // Fresh process: in-memory state gone, the file answers.
    __setPersonaModerationDepsForTest(realDeps);
    expect(await personaCloudAllowed('c1', 'chat', { notify: false })).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

const H16 = personaHash16(personaTextHash(personaModerationText(char())));
const stampOf = (verdict: string, h16 = H16): string => `persona:v1:${h16}:${verdict}`;
const proxyCalls = (): number => fetchImpl.mock.calls.filter(([u]) => !String(u).endsWith('/appeal')).length;
const appealCalls = (): number => fetchImpl.mock.calls.filter(([u]) => String(u).endsWith('/appeal')).length;

describe('personaPublishStamp (save / publish path, World NSFW label)', () => {
  it('flagged: soft_flagged + persona:v1:<hash16>:<reason>', async () => {
    reply = () => new Response(JSON.stringify(FLAGGED), { status: 200 });
    expect(await personaPublishStamp(char())).toEqual({ moderation_status: 'soft_flagged', moderation_text_provider: stampOf('explicit') });
    reply = () => new Response(JSON.stringify({ ...FLAGGED, reason_code: 'minors' }), { status: 200 });
    expect(await personaPublishStamp(char({ persona: { source: 'other text', expanded: null } }))).toMatchObject({
      moderation_status: 'soft_flagged',
      moderation_text_provider: expect.stringMatching(/^persona:v1:[0-9a-f]{16}:minors$/),
    });
  });

  it('a flag with an unknown reason still labels (explicit)', async () => {
    reply = () => new Response(JSON.stringify({ ...FLAGGED, reason_code: 'weird' }), { status: 200 });
    expect(await personaPublishStamp(char())).toEqual({ moderation_status: 'soft_flagged', moderation_text_provider: stampOf('explicit') });
  });

  it('clean: clean + :clean stamp', async () => {
    expect(await personaPublishStamp(char())).toEqual({ moderation_status: 'clean', moderation_text_provider: stampOf('clean') });
  });

  it('a check error (or a degraded clean) writes nothing', async () => {
    for (const make of [
      () => new Response('oops', { status: 500 }),
      () => new Response('nope', { status: 404 }),
      () => new Response(JSON.stringify({ ...CLEAN, error_class: 'timeout' }), { status: 200 }),
      () => {
        throw new Error('ECONNREFUSED');
      },
    ]) {
      reply = make;
      expect(await personaPublishStamp(char())).toBeNull();
    }
  });

  it('bundled defaults: nothing, no request', async () => {
    expect(await personaPublishStamp(char({ is_default: true }))).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('asks the proxy in local mode too (publishing is a cloud act)', async () => {
    backend = 'local';
    expect(await personaPublishStamp(char())).toMatchObject({ moderation_status: 'clean' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('a clean edit allows cloud at once (the save-path verdict is reused, no second check)', async () => {
    reply = () => new Response(JSON.stringify(FLAGGED), { status: 200 });
    expect(await personaPublishStamp(char())).toMatchObject({ moderation_status: 'soft_flagged' });
    expect(await personaCloudAllowed('c1', 'chat', { notify: false })).toBe(false);
    const edited = char({ persona: { source: 'a cheerful baker', expanded: 'Aria bakes bread.' } });
    chars.set('c1', edited);
    reply = () => new Response(JSON.stringify(CLEAN), { status: 200 });
    expect(await personaPublishStamp(edited)).toMatchObject({ moderation_status: 'clean' });
    expect(await personaCloudAllowed('c1', 'chat')).toBe(true);
    expect(proxyCalls()).toBe(2);
    expect(blocked).toEqual([]);
  });
});

describe('personaLabelState', () => {
  it('another viewer: the row decides (soft_flagged + stamp reason), never asks the proxy', async () => {
    uid = 'viewer';
    row = { owner: 'someone', moderation_status: 'soft_flagged', moderation_text_provider: stampOf('non_consent') };
    expect(await personaLabelState('c1')).toEqual({ flagged: true, reason_code: 'non_consent', is_owner: false, appeal: 'none' });
    row = { owner: 'someone', moderation_status: 'clean', moderation_text_provider: stampOf('clean') };
    expect(await personaLabelState('c1')).toEqual(NO_PERSONA_LABEL);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('signed out, unknown stamp, admin-hidden row', async () => {
    row = { owner: 'someone', moderation_status: 'soft_flagged', moderation_text_provider: 'moderation-disabled' };
    expect(await personaLabelState('c1')).toEqual({ flagged: true, reason_code: null, is_owner: false, appeal: 'none' });
    uid = 'viewer';
    row = { owner: 'someone', moderation_status: 'flagged', moderation_text_provider: stampOf('explicit') };
    expect((await personaLabelState('c1')).flagged).toBe(false);
  });

  it('a viewer of a character not on this device: the row only', async () => {
    uid = 'viewer';
    chars.clear();
    row = { owner: 'someone', moderation_status: 'soft_flagged', moderation_text_provider: stampOf('incest') };
    expect(await personaLabelState('c1')).toMatchObject({ flagged: true, reason_code: 'incest', is_owner: false });
  });

  it('the owner: a soft_flagged row for this exact text labels', async () => {
    uid = 'me';
    row = { owner: 'me', moderation_status: 'soft_flagged', moderation_text_provider: stampOf('explicit') };
    expect(await personaLabelState('c1')).toEqual({ flagged: true, reason_code: 'explicit', is_owner: true, appeal: 'none' });
  });

  it('the owner: an edit removes the label before the row catches up (row stamp for older text)', async () => {
    uid = 'me';
    row = { owner: 'me', moderation_status: 'soft_flagged', moderation_text_provider: stampOf('explicit', '0123456789abcdef') };
    expect((await personaLabelState('c1')).flagged).toBe(false);
  });

  it('the owner: a local flagged verdict labels at once (row not written yet)', async () => {
    uid = 'me';
    row = { owner: 'me', moderation_status: null, moderation_text_provider: null };
    reply = () => new Response(JSON.stringify({ ...FLAGGED, reason_code: 'minors' }), { status: 200 });
    await personaCloudAllowed('c1', 'chat', { notify: false });
    expect(await personaLabelState('c1')).toEqual({ flagged: true, reason_code: 'minors', is_owner: true, appeal: 'none' });
  });

  it('a local-only character of a signed-in user counts as theirs', async () => {
    uid = 'me';
    reply = () => new Response(JSON.stringify(FLAGGED), { status: 200 });
    await personaCloudAllowed('c1', 'chat', { notify: false });
    expect(await personaLabelState('c1')).toMatchObject({ flagged: true, is_owner: true });
    chars.set('c1', char({ owner: 'someone-else' }));
    expect(await personaLabelState('c1')).toMatchObject({ flagged: false, is_owner: false });
  });

  it('server-cleared: a clean / cleared row for this text drops the stale local flag (cloud works again)', async () => {
    uid = 'me';
    for (const verdict of ['cleared', 'clean']) {
      const c = char({ persona: { source: `appealed text ${verdict}`, expanded: null } });
      chars.set('c1', c);
      reply = () => new Response(JSON.stringify(FLAGGED), { status: 200 });
      expect(await personaCloudAllowed('c1', 'chat', { notify: false })).toBe(false);
      const h16 = personaHash16(personaTextHash(personaModerationText(c)));
      row = { owner: 'me', moderation_status: 'clean', moderation_text_provider: stampOf(verdict, h16) };
      expect((await personaLabelState('c1')).flagged).toBe(false);
      const before = proxyCalls();
      reply = () => new Response(JSON.stringify(CLEAN), { status: 200 });
      expect(await personaCloudAllowed('c1', 'chat', { notify: false })).toBe(true);
      expect(proxyCalls()).toBe(before + 1);
    }
  });

  it('a clean row for OTHER text does not drop the local flag', async () => {
    uid = 'me';
    reply = () => new Response(JSON.stringify(FLAGGED), { status: 200 });
    await personaCloudAllowed('c1', 'chat', { notify: false });
    row = { owner: 'me', moderation_status: 'clean', moderation_text_provider: stampOf('cleared', '0123456789abcdef') };
    expect((await personaLabelState('c1')).flagged).toBe(true);
    expect(await personaCloudAllowed('c1', 'chat', { notify: false })).toBe(false);
  });

  it('defaults and failures: no label', async () => {
    uid = 'me';
    chars.set('c1', char({ is_default: true }));
    row = { owner: 'me', moderation_status: 'soft_flagged', moderation_text_provider: stampOf('explicit') };
    expect(await personaLabelState('c1')).toEqual(NO_PERSONA_LABEL);
    chars.set('c1', char());
    __setPersonaModerationDepsForTest({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      getJwt: async () => jwt,
      backendKind: async () => backend,
      getCharacter: async () => {
        throw new Error('disk');
      },
      storePath: async () => '/virtual/persona-moderation.json',
      writeFile: async () => {},
      track: () => {},
      now: () => now,
      fetchCloudRow: async () => {
        throw new Error('offline');
      },
      currentUserId: async () => 'me',
    });
    expect(await personaLabelState('c1')).toEqual(NO_PERSONA_LABEL);
  });
});

describe('sendPersonaAppeal', () => {
  const flaggedRow = (): void => {
    uid = 'me';
    row = { owner: 'me', moderation_status: 'soft_flagged', moderation_text_provider: stampOf('explicit') };
  };

  it('sent: POST {character_id} with the session, remembered for this text (button reads "Appeal sent")', async () => {
    flaggedRow();
    expect(await sendPersonaAppeal('c1')).toEqual({ ok: true, state: 'sent' });
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/moderation\/v1\/persona\/appeal$/);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer jwt');
    expect(JSON.parse(String(init.body))).toEqual({ character_id: 'c1' });
    expect(await personaLabelState('c1')).toMatchObject({ flagged: true, appeal: 'sent' });
    await vi.waitFor(() => expect(files.get('/virtual/persona-moderation.json')).toContain(`"c1:${H16}"`));
    expect(tracked).toContainEqual(['character_moderation_appeal_sent', { state: 'sent' }]);
  });

  it('already: also reads "Appeal sent"; an edit to the text resets it', async () => {
    flaggedRow();
    appealReply = () => new Response(JSON.stringify({ ok: true, state: 'already' }), { status: 200 });
    expect(await sendPersonaAppeal('c1')).toEqual({ ok: true, state: 'already' });
    expect((await personaLabelState('c1')).appeal).toBe('sent');
    chars.set('c1', char({ persona: { source: 'new words', expanded: null } }));
    expect((await personaLabelState('c1')).appeal).toBe('none');
  });

  it('not_flagged: nothing remembered', async () => {
    flaggedRow();
    appealReply = () => new Response(JSON.stringify({ ok: true, state: 'not_flagged' }), { status: 200 });
    expect(await sendPersonaAppeal('c1')).toEqual({ ok: true, state: 'not_flagged' });
    expect((await personaLabelState('c1')).appeal).toBe('none');
  });

  it('failures map to one code each, shape-only analytics', async () => {
    const cases: Array<[() => Response, string]> = [
      [() => new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 }), 'forbidden'],
      [() => new Response(JSON.stringify({ error: 'not_found' }), { status: 404 }), 'not_found'],
      [() => new Response('Not Found', { status: 404 }), 'unavailable'],
      [() => new Response(JSON.stringify({ error: { code: 'rate_limited' } }), { status: 429 }), 'rate_limited'],
      [() => new Response(JSON.stringify({ error: 'internal_error' }), { status: 500 }), 'unavailable'],
      [() => new Response(JSON.stringify({ error: 'invalid_request' }), { status: 400 }), 'unavailable'],
      [() => new Response('not json', { status: 200 }), 'unavailable'],
      [
        () => {
          throw new Error('ECONNREFUSED');
        },
        'network',
      ],
    ];
    for (const [make, code] of cases) {
      appealReply = make;
      expect(await sendPersonaAppeal('c1')).toEqual({ ok: false, code });
    }
    expect(tracked.filter(([e]) => e === 'character_moderation_appeal_failed').map(([, p]) => p)).toEqual(cases.map(([, code]) => ({ code })));
    expect((await personaLabelState('c1')).appeal).toBe('none');
  });

  it('signed out: no request', async () => {
    jwt = null;
    expect(await sendPersonaAppeal('c1')).toEqual({ ok: false, code: 'not_signed_in' });
    expect(appealCalls()).toBe(0);
  });
});
