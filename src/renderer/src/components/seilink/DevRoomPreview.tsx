/**
 * Dev-only SeiLink room preview (261104). Mounted by main.tsx when
 * `import.meta.env.DEV` and the URL carries `?seilink=1`:
 *   - in the app: main's dev window (unpackaged + SEI_SEILINK_PACKS; open it
 *     at boot with SEI_SEILINK_PREVIEW=1), packs over sei-room://;
 *   - in a plain browser tab: add `&pack=<http url of a pack dir>` (served
 *     with CORS), e.g. the shot script's static server.
 *
 * Params (for screenshots): time=auto|day|dusk|night, items=1, hud=0,
 * fit=cover|contain, fps=30|15|0, tint.<slot>=<hex without #>; 261105:
 * part.<slot>=<component id|none>, pattern.<slot>=<id|plain>,
 * accent.<slot>=<hex without #>, cycle.<slot>=1.
 *
 * The HUD is tinted by the room (roomOverlay), not by the app theme: that is
 * the rule the editor overlay follows.
 *
 * Her avatar (RoomAvatar, 261104): char=<character id> (in the app: her
 * imported model or dev facepack), faces=<url of a dir of packs> +
 * face=<pack id, default sui> for a baked face set over HTTP (not
 * `facepack=`, which main.tsx routes to the facepack preview), portrait=<url>
 * for the portrait cut-out, rig=<url of a rig dir> for an imported rig (the
 * browser stub answers it), use=auto|sei|imported, busy=1, speak=1 (a fake
 * voice level), motion=0 (no idle motion), walk=<s> (force a walk-off that
 * many seconds after the room is ready), away=<s> (how long it keeps her
 * away). The HUD "walk" button forces one now.
 *
 * `&editor=1` opens the room editor (RoomEditor) instead, over an in-memory
 * source (saves last until reload). Every `&pack=<url>` is one preset, so
 * several give the room type picker something to switch to. Editor params:
 * panel=<avatar|room|furniture|items|slot id> (a slot opens its group at
 * that section), selected=<item index>, items=1, time=,
 * tint.<slot>=, lang=<ui language>.
 *
 * 261119, wallpaper widgets and lighting (both views): widgets=demo (a clock
 * with its date, a date line, a text line, day progress), widget=<id> selects
 * one in the editor (demo ids: clock, date, text, progress), and
 * light.brightness=, light.dim=, light.warmth= (numbers), light.char=1.
 *
 * 261121: with portrait=<url> the editor draws her from it too (as the
 * desktop editor does), so its seat fit shows; without it, the glass figure.
 *
 * 261121: stage=desktop frames the room the way the desktop wallpaper does
 * (DESKTOP_STAGE, stageViewport: her slot 70% of the height, floor line on
 * the bottom edge). Without it the preview is a plain cover fit, where she is
 * only her slot's share of the canvas (about half the height in cozy).
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { defaultRoomState, type RoomPresetManifest, type RoomSlotId, type RoomState } from '@shared/seilinkRoom';
import { parseRoomManifest } from '@shared/seilinkValidate';
import { DESKTOP_STAGE, type RoomFit, type RoomOverlay } from '@shared/seilinkDraw';
import { seilinkResolver, type RoomUrlResolver, type SeilinkPack } from '@shared/seilinkPack';
import { RoomCanvas } from './RoomCanvas';
import { clearRoomImageCache } from '../../lib/seilink/roomImages';
import { RoomEditor, type RoomTogetherCtx } from './RoomEditor';
import { RoomTogether } from './RoomTogether';
import { useVoiceStore } from '../../lib/stores/useVoiceStore';
import { useCreditsStore } from '../../lib/stores/useCreditsStore';
import { useChatStore } from '../../lib/stores/useChatStore';
import { addItem } from '@shared/seilinkEdit';
import { clampSpot, withSpot } from '@shared/seilinkSpot';
import { newWidget, sanitizeLighting, type RoomWidget } from '@shared/seilinkWidgets';
import { settleItems } from '@shared/seilinkPlace';
import { memoryRoomEditorSource, type EditorPack, type RoomEditorSource } from './roomEditorSource';
import { useLangStore, type UiLanguage } from '../../lib/i18n';
import { RoomAvatar, type RoomAvatarKind, type RoomAvatarUse } from './RoomAvatar';
import { urlPackSource } from '../../lib/facepack/facepackSource';
import type { IdlePhase } from '../../lib/seilink/idleMotion';

const params = new URLSearchParams(window.location.search);
const TIMES = ['auto', 'day', 'dusk', 'night'] as const;

interface Loaded {
  manifest: RoomPresetManifest;
  resolve: RoomUrlResolver;
  label: string;
}

async function loadFromUrl(base: string): Promise<Loaded> {
  const root = base.replace(/\/?$/, '/');
  const res = await fetch(`${root}manifest.json`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`manifest HTTP ${res.status}`);
  const manifest = parseRoomManifest(await res.json());
  if (!manifest) throw new Error('manifest failed validation');
  const rev = Date.now();
  // A pack's _shared/ files sit beside the packs (resources/seilink-packs/_shared), as main serves them.
  return { manifest, resolve: (rel) => `${rel.startsWith('_shared/') ? `${root}../` : root}${rel}?v=${rev}`, label: root };
}

function initialState(manifest: RoomPresetManifest): RoomState {
  const s = defaultRoomState(manifest.id);
  const t = params.get('time');
  if (t && (TIMES as readonly string[]).includes(t)) s.time = t as RoomState['time'];
  for (const [k, v] of params) {
    const dot = k.indexOf('.');
    if (dot < 0) continue;
    const what = k.slice(0, dot);
    const slot = k.slice(dot + 1) as RoomSlotId;
    const def = manifest.slots[slot];
    if (!def || !['tint', 'pattern', 'accent', 'cycle', 'part'].includes(what)) continue;
    const entry = { ...(s.slots[slot] ?? { id: def.options[0] }) };
    if (what === 'part') entry.id = v === 'none' ? null : def.options.includes(v) ? v : entry.id;
    else if (what === 'tint' && /^[0-9a-f]{6}$/i.test(v)) entry.tint = `#${v.toLowerCase()}`;
    else if (what === 'accent' && /^[0-9a-f]{6}$/i.test(v)) entry.accent = `#${v.toLowerCase()}`;
    else if (what === 'pattern') entry.pattern = v;
    else if (what === 'cycle') entry.cycle = v === '1';
    s.slots[slot] = entry;
  }
  if (params.get('widgets') === 'demo') s.widgets = demoWidgets();
  const light = sanitizeLighting({
    brightness: Number(params.get('light.brightness') ?? 0),
    dim: Number(params.get('light.dim') ?? 0),
    warmth: Number(params.get('light.warmth') ?? 0),
    character: params.get('light.char') === '1',
  });
  if (light) s.lighting = light;
  // Settled onto the pack's floor, walls and shelves where it labels them.
  if (params.get('items') === '1') s.items = settleItems(manifest, { ...s, items: sampleItems(manifest) }).items;
  return s;
}

/** widgets=demo: one of each, laid out the way a person might. */
function demoWidgets(): RoomWidget[] {
  return [
    { ...newWidget('clock', 'clock'), x: 0.56, y: 0.26, date: 'long' },
    { ...newWidget('date', 'date'), x: 0.84, y: 0.1, align: 'right', date: 'medium', size: 24 },
    { ...newWidget('text', 'text'), x: 0.95, y: 0.93, align: 'right', text: 'one thing at a time', size: 24 },
    { ...newWidget('progress', 'progress'), x: 0.84, y: 0.18, align: 'right' },
  ];
}

/** A few items at plausible spots, from whatever item components the pack has. */
function sampleItems(manifest: RoomPresetManifest): RoomState['items'] {
  const [w, h] = manifest.canvas;
  const floorY = manifest.floor ? manifest.floor[1] + manifest.floor[3] * 0.55 : h * 0.86;
  const spots = { floor: [[w * 0.62, floorY + h * 0.03], [w * 0.42, floorY + h * 0.06]], wall: [[w * 0.56, h * 0.44]], surface: [[w * 0.5, h * 0.7]] };
  const used = { floor: 0, wall: 0, surface: 0 };
  const out: RoomState['items'] = [];
  for (const c of manifest.components) {
    if (c.slot !== 'item') continue;
    const where = c.placement ?? 'floor';
    const spot = spots[where][used[where]++];
    if (!spot) continue;
    out.push({ id: c.id, x: Math.round(spot[0]), y: Math.round(spot[1]) });
  }
  return out;
}

/** stage=desktop: the desktop wallpaper's framing (see the header). */
const STAGE = params.get('stage') === 'desktop' ? DESKTOP_STAGE : null;

/** RoomAvatar from the preview params (see the header). */
const AVATAR = {
  characterId: params.get('char') ?? 'dev-preview',
  use: (['auto', 'sei', 'imported'].includes(params.get('use') ?? '') ? params.get('use') : 'auto') as RoomAvatarUse,
  portrait: params.get('portrait'),
  facepack: params.get('faces') ? urlPackSource(params.get('face') ?? 'sui', params.get('faces')!) : undefined,
  busy: params.get('busy') === '1',
  speak: params.get('speak') === '1',
  motion: params.get('motion') === '0' ? (false as const) : {},
  walkAt: params.get('walk') ? Number(params.get('walk')) * 1000 : null,
  awayMs: params.get('away') ? Number(params.get('away')) * 1000 : undefined,
};

/** A fake voice level for speak=1: syllables at about 5 a second. */
function useFakeLevel(on: boolean): React.MutableRefObject<number> {
  const ref = React.useRef(0);
  useEffect(() => {
    if (!on) return;
    const t0 = performance.now();
    const id = setInterval(() => {
      const t = (performance.now() - t0) / 1000;
      ref.current = Math.max(0, Math.sin(t * 2 * Math.PI * 2.6) * 0.6 + 0.25 * Math.sin(t * 7.1));
    }, 40);
    return () => clearInterval(id);
  }, [on]);
  return ref;
}

/** The editor over URL packs (browser tab) or main's dev packs (the dev window), saving in memory. */
function DevRoomEditor({ onClose }: { onClose(): void }): React.ReactElement {
  const [source, setSource] = useState<RoomEditorSource | null>(null);
  // 261207: &float=off|calls|always shows the Float on top tile (as for the companion who lives in WorldLink).
  const [floatMode, setFloatMode] = useState<'off' | 'calls' | 'always' | null>(() => {
    const f = params.get('float');
    return f === 'off' || f === 'calls' || f === 'always' ? f : null;
  });
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const lang = params.get('lang');
    if (lang) useLangStore.getState().setLang(lang as UiLanguage);
    void (async () => {
      try {
        const urls = params.getAll('pack');
        const packs: EditorPack[] = urls.length
          ? await Promise.all(
              urls.map(async (u) => {
                const l = await loadFromUrl(u);
                return { id: l.manifest.id, manifest: l.manifest, resolve: l.resolve, rev: u };
              }),
            )
          : ((await window.sei?.seilinkPacks?.()) ?? []).map((p) => ({ id: p.id, manifest: p.manifest, resolve: seilinkResolver(p), rev: p.rev }));
        const first = packs[0];
        let start = first ? initialState(first.manifest) : null;
        if (first && start && params.get('items') === '1') {
          // The pack's own spots for each item (addItem), not the canvas preview's sample spots.
          start = { ...start, items: [] };
          for (const c of first.manifest.components) if (c.slot === 'item') start = addItem(first.manifest, start, c.id).state;
        }
        // 261207: &spot=dx,dy,zoom: her moved and scaled in the first room (shots).
        const spot = params.get('spot')?.split(',').map(Number);
        if (first && start && spot && spot.length === 3 && spot.every(Number.isFinite)) {
          start = withSpot(start, first.manifest.id, clampSpot(first.manifest.avatar, first.manifest.canvas, { dx: spot[0], dy: spot[1], zoom: spot[2] }));
        }
        setSource(memoryRoomEditorSource(packs, start));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
  }, []);
  if (error) return <div style={{ padding: 24, color: '#f4f1ee', background: '#14161c', height: '100vh', font: '14px var(--sans)' }}>SeiLink editor: {error}</div>;
  if (!source) return <div style={{ height: '100vh', background: '#14161c' }} />;
  const sel = params.get('selected');
  return (
    <RoomEditor
      source={source}
      onClose={onClose}
      fps={Number(params.get('fps') ?? 30) || 0}
      initial={{ panel: (params.get('panel') as never) ?? null, selected: sel !== null ? Number(sel) : null, widget: params.get('widget'), her: params.get('her') === '1' }}
      together={params.has('together') ? devTogether : undefined}
      float={floatMode ? { mode: floatMode, onChange: setFloatMode } : null}
      {...(AVATAR.portrait ? { characterId: AVATAR.characterId, portrait: AVATAR.portrait, name: 'Sui' } : {})}
    />
  );
}

/**
 * &together=<name> (261105, T336): the editor shared with her, over the dev
 * bridge (devHarnessStubs: window.__seiTogether). The call and credit stores
 * are on window.__seiTogetherStores so a shot can put her on a call or over
 * the limit.
 */
function devTogether(ctx: RoomTogetherCtx): React.ReactNode {
  const w = window as unknown as { __seiTogetherStores?: unknown; __seiTogetherCtx?: RoomTogetherCtx };
  w.__seiTogetherStores ??= { voice: useVoiceStore, credits: useCreditsStore, chat: useChatStore };
  w.__seiTogetherCtx = ctx;
  return <RoomTogether ctx={ctx} token="dev" characterId={params.get('char') ?? 'dev-preview'} name={params.get('together') || 'Sui'} />;
}

export function DevRoomPreview(): React.ReactElement {
  const [editing, setEditing] = useState(params.has('editor'));
  if (editing) return <DevRoomEditor onClose={() => setEditing(false)} />;
  return <DevRoomPreviewCanvas onEdit={() => setEditing(true)} />;
}

function DevRoomPreviewCanvas({ onEdit }: { onEdit(): void }): React.ReactElement {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [packs, setPacks] = useState<SeilinkPack[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [state, setState] = useState<RoomState | null>(null);
  const [fit, setFit] = useState<RoomFit>((params.get('fit') as RoomFit) === 'contain' ? 'contain' : 'cover');
  const [fps, setFps] = useState<number>(Number(params.get('fps') ?? 30) || 0);
  const [overlay, setOverlay] = useState<RoomOverlay | null>(null);
  const [ready, setReady] = useState(false);
  const hud = params.get('hud') !== '0';
  const [walkSignal, setWalkSignal] = useState(0);
  const [phase, setPhase] = useState<IdlePhase>('seated');
  const [kind, setKind] = useState<RoomAvatarKind | null>(null);
  const levelRef = useFakeLevel(AVATAR.speak);
  useEffect(() => {
    if (AVATAR.walkAt === null || !ready) return;
    const id = setTimeout(() => setWalkSignal((n) => n + 1), AVATAR.walkAt);
    return () => clearTimeout(id);
  }, [ready]);

  const pickPack = useCallback((p: SeilinkPack) => {
    setLoaded({ manifest: p.manifest, resolve: seilinkResolver(p), label: `${p.id} (${p.source})` });
    setState(initialState(p.manifest));
  }, []);

  const load = useCallback(async () => {
    setError(null);
    setReady(false);
    clearRoomImageCache();
    try {
      const url = params.getAll('pack')[0];
      if (url) {
        const l = await loadFromUrl(url);
        setLoaded(l);
        setState(initialState(l.manifest));
        return;
      }
      const list = (await window.sei?.seilinkPacks?.()) ?? [];
      setPacks(list);
      if (list.length === 0) throw new Error('No SeiLink packs. Set SEI_SEILINK_PACKS (see scripts/seilink-dev-pack.mjs) or pass ?pack=<url>.');
      pickPack(list[0]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [pickPack]);

  useEffect(() => {
    void load();
  }, [load]);

  const tintables = useMemo(() => {
    if (!loaded || !state) return [];
    const byId = new Map(loaded.manifest.components.map((c) => [c.id, c]));
    return (Object.keys(loaded.manifest.slots) as RoomSlotId[])
      .map((slot) => {
        const def = loaded.manifest.slots[slot]!;
        const chosen = state.slots[slot]?.id;
        const c = byId.get(chosen ?? def.options[0]);
        return c?.tintable ? { slot, value: state.slots[slot]?.tint ?? c.defaultTint ?? '#ffffff' } : null;
      })
      .filter((x): x is { slot: RoomSlotId; value: string } => x !== null);
  }, [loaded, state]);

  const panel: React.CSSProperties = {
    position: 'absolute',
    top: 12,
    left: 12,
    display: 'flex',
    flexWrap: 'wrap',
    gap: 8,
    alignItems: 'center',
    maxWidth: 'calc(100% - 24px)',
    padding: '8px 12px',
    borderRadius: 'var(--radius)',
    background: overlay ? `${overlay.color}cc` : 'rgba(20,22,28,0.8)',
    color: overlay?.ink ?? '#f4f1ee',
    backdropFilter: 'blur(10px)',
    font: '13px var(--sans)',
  };
  const btn = (on: boolean): React.CSSProperties => ({
    font: 'inherit',
    color: 'inherit',
    border: 'none',
    borderRadius: 'var(--radius-sm)',
    padding: '4px 10px',
    cursor: 'pointer',
    background: on ? (overlay?.light ? 'rgba(0,0,0,0.16)' : 'rgba(255,255,255,0.22)') : 'transparent',
  });

  if (error) {
    return <div style={{ padding: 24, color: '#f4f1ee', background: '#14161c', height: '100vh', font: '14px var(--sans)' }}>SeiLink preview: {error}</div>;
  }
  if (!loaded || !state) return <div style={{ height: '100vh', background: '#14161c' }} />;

  return (
    <div style={{ position: 'fixed', inset: 0, background: '#000' }} data-room-ready={ready ? '1' : '0'} data-avatar-kind={kind ?? ''} data-avatar-phase={phase}>
      <RoomCanvas
        manifest={loaded.manifest}
        state={state}
        resolveUrl={loaded.resolve}
        fit={fit}
        stage={STAGE}
        fps={fps}
        avatar={(slot) => (
          <RoomAvatar
            slot={slot}
            characterId={AVATAR.characterId}
            use={AVATAR.use}
            portrait={AVATAR.portrait}
            facepack={AVATAR.facepack}
            busy={AVATAR.busy}
            speaking={AVATAR.speak}
            levelRef={levelRef}
            motion={AVATAR.motion}
            walkOffSignal={walkSignal}
            walkOffAwayMs={AVATAR.awayMs}
            onPhase={setPhase}
            onKind={setKind}
          />
        )}
        onOverlay={setOverlay}
        onReady={() => setReady(true)}
        onError={(e) => console.warn(`[seilink preview] ${e.file}: ${e.message}`)}
      >
        {hud && (
          <div style={panel}>
            <strong style={{ marginRight: 4 }}>{loaded.label}</strong>
            {packs.length > 1 &&
              packs.map((p) => (
                <button key={p.id} type="button" style={btn(loaded.manifest.id === p.id)} onClick={() => pickPack(p)}>
                  {p.id}
                </button>
              ))}
            {TIMES.map((t) => (
              <button key={t} type="button" style={btn(state.time === t)} onClick={() => setState({ ...state, time: t })}>
                {t}
              </button>
            ))}
            {tintables.map(({ slot, value }) => (
              <label key={slot} style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                {slot}
                <input
                  type="color"
                  value={value}
                  onChange={(e) => setState({ ...state, slots: { ...state.slots, [slot]: { id: state.slots[slot]?.id ?? loaded.manifest.slots[slot]!.options[0], tint: e.target.value } } })}
                />
              </label>
            ))}
            <button type="button" style={btn(state.items.length > 0)} onClick={() => setState({ ...state, items: state.items.length ? [] : sampleItems(loaded.manifest) })}>
              items
            </button>
            <button type="button" style={btn(fit === 'contain')} onClick={() => setFit(fit === 'cover' ? 'contain' : 'cover')}>
              {fit}
            </button>
            {[30, 15, 0].map((f) => (
              <button key={f} type="button" style={btn(fps === f)} onClick={() => setFps(f)}>
                {f} fps
              </button>
            ))}
            <button type="button" style={btn(phase !== 'seated')} onClick={() => setWalkSignal((n) => n + 1)}>
              walk ({kind ?? '...'}: {phase})
            </button>
            <button type="button" style={btn(false)} onClick={() => void load()}>
              reload
            </button>
            <button type="button" style={btn(false)} onClick={onEdit}>
              edit
            </button>
          </div>
        )}
      </RoomCanvas>
    </div>
  );
}
