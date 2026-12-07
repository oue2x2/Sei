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
  CLEAN_TTL_MS,
  type PersonaCharacter,
} from './personaModeration';
import type { PersonaBlockedEvent } from '../../shared/personaModeration';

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
  __setPersonaModerationDepsForTest({
    fetchImpl: fetchImpl as unknown as typeof fetch,
    getJwt: async () => jwt,
    backendKind: async () => backend,
    getCharacter: async (id) => chars.get(id) ?? null,
    storePath: async () => '/virtual/persona-moderation.json',
    writeFile: async (p, d) => void files.set(p, d),
    track: (e, p) => void tracked.push([e, p]),
    now: () => now,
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

  it('a clean verdict expires; a flagged one does not', async () => {
    await personaCloudAllowed('c1', 'chat');
    now += CLEAN_TTL_MS + 1;
    await personaCloudAllowed('c1', 'chat');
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
