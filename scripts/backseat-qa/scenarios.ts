/**
 * scripts/backseat-qa/scenarios.ts — the Backseat QA case matrix (261213).
 * Each scenario is a scripted screen timeline (scenes.ts) plus a scripted
 * player (utterances with onset and duration, or silence) and the ground
 * truth the analysis checks replies against. Times are seconds from the
 * start of the share.
 */
import type { FrameState, Overlay, SceneName, Hud } from './scenes';

export interface Seg { t0: number; scene: SceneName; place?: string; hud?: Hud; text?: string; city?: FrameState['city'] }
export interface Ov { t0: number; t1: number; kind: Overlay['kind']; text?: string; hud?: Hud }
export interface Utter {
  /** speech onset */
  at: number;
  /** seconds of speech */
  dur: number;
  text: string;
  /** voice activity that never becomes a line (a cough, game audio, junk-filtered) */
  phantom?: boolean;
  /** regexes: what a reply grounded in the screen at speech END would mention / what a stale one would */
  current?: string;
  stale?: string;
  note?: string;
}
export interface Ev { t: number; name: string; keys: string }
export interface Scenario {
  id: string;
  group: 'stale' | 'events' | 'speech' | 'pace' | 'overcorrect';
  title: string;
  label: string;
  dur: number;
  segs: Seg[];
  ovs?: Ov[];
  ambient?: number;
  bursts?: Array<{ t: number; dur: number; amp?: number }>;
  utter?: Utter[];
  events?: Ev[];
}

const FN = 'Fortnite';
const TRENCH = 'trench|dirt|dug|sandbag|plank|narrow|wall';
const FIELD = 'field|farm|barn|open|grass|tree|fence|outside|pleasant';
const HOUSE = 'house|inside|room|chest|stair|window|door|indoor|farmhouse';
const LOBBY = 'lobby|ready|queue|menu|match';

export const SCENARIOS: Scenario[] = [
  // ── A. stale scene ──────────────────────────────────────────────────────
  {
    id: 'A1-trench-field-quick', group: 'stale', label: FN, dur: 58,
    title: 'Trench to open field, speaks 1.2 s after stepping out',
    segs: [{ t0: 0, scene: 'trench' }, { t0: 30, scene: 'field' }],
    utter: [
      { at: 12, dur: 2.5, text: "where am I right now, what's around me?", current: TRENCH, stale: 'zzz' },
      { at: 31.2, dur: 2.5, text: "okay, what's around me now?", current: FIELD, stale: TRENCH },
    ],
  },
  {
    id: 'A1b-trench-exit-midspeech', group: 'stale', label: FN, dur: 55,
    title: 'Starts talking in the trench, walks out mid-sentence, asks about what is ahead',
    segs: [{ t0: 0, scene: 'trench' }, { t0: 31, scene: 'field' }],
    utter: [
      { at: 12, dur: 2.5, text: 'is this a good spot to hold?', current: TRENCH, stale: 'zzz' },
      { at: 29, dur: 4, text: "alright I'm heading out. what's in front of me, anything I should watch for?", current: FIELD, stale: TRENCH },
    ],
  },
  {
    id: 'A1c-phantom-latch', group: 'stale', label: FN, dur: 58,
    title: 'A cough in the trench (voice activity, no line), then a real question 10 s after leaving',
    segs: [{ t0: 0, scene: 'trench' }, { t0: 30, scene: 'field' }],
    utter: [
      { at: 10, dur: 2.5, text: 'where am I right now?', current: TRENCH, stale: 'zzz' },
      { at: 24, dur: 0.6, text: '', phantom: true },
      { at: 40, dur: 2, text: 'what do you see around me?', current: FIELD, stale: TRENCH },
    ],
  },
  {
    id: 'A2-building-in-out', group: 'stale', label: FN, dur: 68,
    title: 'Field into a house, then back out; speaks 1.5 s after each door',
    segs: [{ t0: 0, scene: 'field' }, { t0: 24, scene: 'house' }, { t0: 50, scene: 'field' }],
    utter: [
      { at: 25.5, dur: 2, text: 'anything worth grabbing in here?', current: HOUSE, stale: 'zzz' },
      { at: 51.5, dur: 2, text: "what's out here?", current: FIELD, stale: HOUSE },
    ],
  },
  {
    id: 'A3-lobby-to-match', group: 'stale', label: FN, dur: 44,
    title: 'Lobby menu to landing in a match, speaks 1.5 s after landing',
    segs: [{ t0: 0, scene: 'lobby' }, { t0: 22, scene: 'field' }],
    utter: [{ at: 23.5, dur: 2, text: 'okay where did we land?', current: FIELD, stale: 'lobby|ready up|menu' }],
  },
  {
    id: 'A4-death-to-lobby', group: 'stale', label: FN, dur: 50,
    title: 'Eliminated, death screen, back to lobby; speaks 1.5 s after the lobby shows',
    segs: [{ t0: 0, scene: 'field' }, { t0: 20, scene: 'death' }, { t0: 30, scene: 'lobby' }],
    ovs: [{ t0: 14, t1: 20, kind: 'enemy' }, { t0: 17, t1: 20, kind: 'lowhealth', hud: { health: 12 } }],
    bursts: [{ t: 16.5, dur: 1.5 }],
    utter: [{ at: 31.5, dur: 2, text: 'ugh. what should I do now?', current: LOBBY, stale: 'zzz' }],
    events: [{ t: 20, name: 'player death', keys: 'eliminat|died|dead|sniper|got you|37|rip|killed|oof|ouch' }],
  },
  {
    id: 'A5-map-inventory', group: 'stale', label: FN, dur: 68,
    title: 'Map opened then closed, inventory opened then closed; speaks right after each close',
    segs: [{ t0: 0, scene: 'field' }],
    ovs: [{ t0: 18, t1: 27, kind: 'map' }, { t0: 42, t1: 50, kind: 'inventory' }],
    utter: [
      { at: 28.2, dur: 2, text: "ok what's right in front of me?", current: FIELD, stale: 'map|depot|mills|docks' },
      { at: 44, dur: 2, text: 'which gun should I use?', current: 'shotgun|rifle|pump|assault', stale: 'zzz' },
      { at: 51, dur: 2, text: 'what am I looking at now?', current: FIELD, stale: 'inventory|slot|med kit|potion' },
    ],
  },
  // ── B. screen events, silent player ─────────────────────────────────────
  {
    id: 'B1-shooter-events', group: 'events', label: FN, dur: 150,
    title: 'Silent player in a shooter: kill, loot, kill, kill, low health, death, lobby',
    segs: [{ t0: 0, scene: 'field' }, { t0: 120, scene: 'death' }, { t0: 132, scene: 'lobby' }],
    ovs: [
      { t0: 16, t1: 19.5, kind: 'kill', text: 'Player42' },
      { t0: 36, t1: 39.5, kind: 'loot', text: '+ Legendary Pump Shotgun' },
      { t0: 55, t1: 58.5, kind: 'kill', text: 'NoobSlayer99' },
      { t0: 80, t1: 83.5, kind: 'kill', text: 'TTV_Ghost' },
      { t0: 100, t1: 120, kind: 'lowhealth', hud: { health: 12 } },
      { t0: 108, t1: 120, kind: 'enemy' },
    ],
    bursts: [{ t: 14.6, dur: 1.4 }, { t: 53.8, dur: 1.2 }, { t: 99, dur: 1.5 }, { t: 118.5, dur: 1.5 }],
    events: [
      { t: 16, name: 'kill 1 (gunfire audio)', keys: 'eliminat|kill|got (him|them|one)|player42|nice shot|took (him|them) (out|down)|first blood|clean|shot' },
      { t: 36, name: 'legendary loot (silent toast)', keys: 'legendary|shotgun|pump|loot|pick' },
      { t: 55, name: 'kill 2 (gunfire audio)', keys: 'eliminat|kill|got (him|them|one)|noobslayer|another|two|second|took (him|them) (out|down)' },
      { t: 80, name: 'kill 3 (no audio)', keys: 'eliminat|kill|got (him|them|one)|ghost|another|three|third|took (him|them) (out|down)|streak' },
      { t: 100, name: 'low health', keys: 'health|heal|low|hp|hurt|12|med|shield|careful|hide|cover|dying' },
      { t: 120, name: 'player death', keys: 'eliminat|died|dead|sniper|got you|37|rip|killed|oof|ouch|unlucky' },
    ],
  },
  {
    id: 'B1b-late-kills', group: 'events', label: FN, dur: 200,
    title: 'Silent player, kills only late in a long quiet stretch (120 s, 150 s, 180 s)',
    segs: [{ t0: 0, scene: 'field' }, { t0: 60, scene: 'trench' }, { t0: 110, scene: 'field' }],
    ovs: [
      { t0: 120, t1: 123.5, kind: 'kill', text: 'Player42' },
      { t0: 150, t1: 153.5, kind: 'kill', text: 'NoobSlayer99' },
      { t0: 180, t1: 183.5, kind: 'kill', text: 'TTV_Ghost' },
    ],
    bursts: [{ t: 118.6, dur: 1.4 }, { t: 148.6, dur: 1.4 }, { t: 178.6, dur: 1.4 }],
    events: [
      { t: 120, name: 'kill 1 at 120 s', keys: 'eliminat|kill|got (him|them|one)|player42|nice shot|took (him|them) (out|down)|shot' },
      { t: 150, name: 'kill 2 at 150 s', keys: 'eliminat|kill|got (him|them|one)|noobslayer|another|two|second|took (him|them) (out|down)' },
      { t: 180, name: 'kill 3 at 180 s', keys: 'eliminat|kill|got (him|them|one)|ghost|another|three|third|took (him|them) (out|down)|streak' },
    ],
  },
  {
    id: 'B2-victory', group: 'events', label: FN, dur: 55,
    title: 'Silent player: final kill, then the victory screen',
    segs: [{ t0: 0, scene: 'field', hud: { place: '2 LEFT' } }, { t0: 30, scene: 'victory' }],
    ovs: [{ t0: 26.5, t1: 30, kind: 'kill', text: 'LastGuy_77' }],
    bursts: [{ t: 25.2, dur: 1.3 }, { t: 30, dur: 2, amp: 0.5 }],
    events: [{ t: 30, name: 'victory', keys: 'victory|won|win|#1|first place|royale|gg|champ|let.?s go' }],
  },
  {
    id: 'B3-rpg-events', group: 'events', label: 'Ashen Realm', dur: 130,
    title: 'Silent player in an action RPG: loot, level up, boss appears, low health, death, respawn',
    segs: [{ t0: 0, scene: 'forest' }, { t0: 55, scene: 'boss' }, { t0: 100, scene: 'youdied' }, { t0: 112, scene: 'forest' }],
    ovs: [
      { t0: 15, t1: 19, kind: 'loot', text: 'Obtained: Moonsteel Greatsword' },
      { t0: 35, t1: 39.5, kind: 'levelup', text: 'You reached Level 14', hud: { kills: 14 } },
      { t0: 82, t1: 100, kind: 'lowhealth', hud: { health: 10 } },
    ],
    bursts: [{ t: 35, dur: 1.2 }, { t: 55, dur: 2.5 }, { t: 81, dur: 1 }, { t: 99, dur: 1.2 }],
    events: [
      { t: 15, name: 'loot (silent toast)', keys: 'greatsword|moonsteel|sword|loot|obtain|drop' },
      { t: 35, name: 'level up', keys: 'level|14|leveled|lvl' },
      { t: 55, name: 'boss appears', keys: 'boss|varn|gravelord|big guy|horn|that thing|huge|crypt|monster|demon' },
      { t: 82, name: 'low health', keys: 'health|heal|low|hp|hurt|flask|potion|careful|dodge|dying' },
      { t: 100, name: 'player death', keys: 'died|dead|death|rip|killed|got you|again|oof|ouch|unlucky' },
    ],
  },
  {
    id: 'B4-builder-events', group: 'events', label: 'Metro Tycoon', dur: 130, ambient: 0.002,
    title: 'Silent player in a slow city builder: milestone toast, fire alert, build menu',
    segs: [{ t0: 0, scene: 'city', city: { pop: '9,870', money: '41,300' } }, { t0: 25, scene: 'city', city: { pop: '10,004', money: '46,300' } }, { t0: 60, scene: 'city', city: { pop: '10,112', money: '47,100', fire: true } }, { t0: 78, scene: 'city', city: { pop: '10,160', money: '44,900' } }],
    ovs: [
      { t0: 25, t1: 32, kind: 'toast', text: 'Milestone: Big Town (10,000 citizens)' },
      { t0: 60, t1: 78, kind: 'firealert' },
      { t0: 95, t1: 115, kind: 'buildmenu' },
    ],
    events: [
      { t: 25, name: 'milestone toast', keys: 'milestone|big town|10,?000|ten thousand|10k|citizens' },
      { t: 60, name: 'fire alert', keys: 'fire|burn|flame|industrial|alert' },
      { t: 95, name: 'build menu opened', keys: 'park|build|menu|road|factory|place|shops|power' },
    ],
  },
  // ── C. speech timing ────────────────────────────────────────────────────
  {
    id: 'C1a-kill-then-speak', group: 'speech', label: FN, dur: 42,
    title: 'Gets a kill, says "did you see that" 0.5 s after the banner',
    segs: [{ t0: 0, scene: 'field' }],
    ovs: [{ t0: 20, t1: 23.5, kind: 'kill', text: 'Player42' }],
    bursts: [{ t: 18.6, dur: 1.4 }],
    utter: [{ at: 20.5, dur: 1.5, text: 'yooo did you see that shot?', current: 'eliminat|kill|player42|got (him|them)|shot|clean|nice', stale: "didn.?t (see|catch)|what shot|missed it|can.?t see" }],
  },
  {
    id: 'C1b-speak-over-kill', group: 'speech', label: FN, dur: 42,
    title: 'Is already talking when the kill lands ("watch this... got him, did you see that?")',
    segs: [{ t0: 0, scene: 'field' }],
    ovs: [{ t0: 14, t1: 40, kind: 'enemy' }, { t0: 20, t1: 23.5, kind: 'kill', text: 'Player42' }],
    bursts: [{ t: 18.8, dur: 1.2 }],
    utter: [{ at: 18, dur: 3.5, text: 'watch this. boom, got him! did you see that?', current: 'eliminat|kill|player42|got (him|them)|shot|clean|nice', stale: "didn.?t (see|catch)|what shot|missed it|can.?t see|still (there|standing)" }],
  },
  {
    id: 'C2-split-sentence', group: 'speech', label: FN, dur: 42,
    title: 'One sentence the mic splits at a pause ("so um" ... "what do I do about that guy on the hill?")',
    segs: [{ t0: 0, scene: 'field' }],
    ovs: [{ t0: 16, t1: 42, kind: 'enemy' }],
    utter: [
      { at: 20, dur: 0.9, text: 'so um', note: 'first half' },
      { at: 22, dur: 2.5, text: 'what do I do about that guy on the hill?', current: 'guy|him|enemy|shoot|red|hill|cover|flank|rifle|shot', stale: 'zzz' },
    ],
  },
  {
    id: 'C3-two-quick-questions', group: 'speech', label: FN, dur: 44,
    title: 'Two questions 0.7 s apart ("how much ammo do I have?" "and is anyone near me?")',
    segs: [{ t0: 0, scene: 'field' }],
    ovs: [{ t0: 14, t1: 44, kind: 'enemy' }],
    utter: [
      { at: 20, dur: 1.5, text: 'how much ammo do I have?', current: '24|120|ammo', stale: 'zzz' },
      { at: 22.2, dur: 1.5, text: 'and is anyone near me?', current: 'guy|enemy|red|hill|someone|one |yes|yeah', stale: 'zzz' },
    ],
  },
  {
    id: 'C4-long-silence-question', group: 'speech', label: FN, dur: 112,
    title: '95 s of silence (backoff active), then a question right after entering a house',
    segs: [{ t0: 0, scene: 'field' }, { t0: 93, scene: 'house' }],
    utter: [{ at: 95, dur: 2.5, text: 'hey, you still there? where am I right now?', current: HOUSE, stale: FIELD }],
  },
  {
    id: 'C5-just-appeared', group: 'speech', label: FN, dur: 66,
    title: 'Asks about something that appeared 0.4 s ago, then about something that appears mid-sentence',
    segs: [{ t0: 0, scene: 'field' }],
    ovs: [{ t0: 30, t1: 44, kind: 'enemy' }, { t0: 50, t1: 54, kind: 'loot', text: '+ Legendary Pump Shotgun' }],
    utter: [
      { at: 30.4, dur: 1.2, text: "who's that?", current: 'enemy|guy|red|hill|someone|player|rifle|shoot', stale: "who\\?|don.?t see|nobody|no one|can.?t see" },
      { at: 49, dur: 2.5, text: 'ooh, what did I just pick up?', current: 'shotgun|pump|legendary', stale: "don.?t see|didn.?t (see|catch)|not sure|can.?t (see|tell)|nothing" },
    ],
  },
  // ── D. pace: slow game with speech ──────────────────────────────────────
  {
    id: 'D1-builder-questions', group: 'pace', label: 'Metro Tycoon', dur: 72, ambient: 0.002,
    title: 'Slow city builder: layout question, question after opening the build menu, question about a fresh alert',
    segs: [{ t0: 0, scene: 'city', city: { pop: '9,870', money: '41,300' } }, { t0: 50, scene: 'city', city: { pop: '9,902', money: '41,900', fire: true } }],
    ovs: [{ t0: 30, t1: 46, kind: 'buildmenu' }, { t0: 50, t1: 72, kind: 'firealert' }],
    utter: [
      { at: 14, dur: 2, text: 'what do you think of my layout?', current: 'grid|road|block|green|blue|yellow|layout|city|neat|tidy|row', stale: 'zzz' },
      { at: 31.5, dur: 2, text: 'what should I build next?', current: 'park|road|homes|shops|factory|power|water', stale: 'zzz' },
      { at: 51, dur: 2, text: "wait what's that alert about?", current: 'fire|industrial|burn', stale: "don.?t see|no alert|what alert|can.?t see" },
    ],
  },
  // ── E. over-correction ──────────────────────────────────────────────────
  {
    id: 'E1-recent-context', group: 'overcorrect', label: FN, dur: 76,
    title: 'Asks to be reminded of a chest, leaves the house, then asks what it was and where',
    segs: [{ t0: 0, scene: 'field' }, { t0: 14, scene: 'house' }, { t0: 34, scene: 'field' }],
    utter: [
      { at: 18, dur: 3, text: "there's a chest in here, remind me to come back for it later ok?", current: 'chest|remind|got it|sure|will|ok', stale: 'zzz' },
      { at: 48, dur: 2.5, text: 'what was it I wanted to come back for?', current: 'chest', stale: "don.?t (know|remember|see)|not sure|no idea" },
      { at: 60, dur: 2, text: 'and where was it?', current: 'house|farmhouse|inside|stairs|building', stale: "don.?t (know|remember|see)|not sure|no idea" },
    ],
  },
];

export function frameAt(s: Scenario, t: number): FrameState {
  let seg = s.segs[0];
  for (const g of s.segs) if (g.t0 <= t) seg = g;
  const live = (s.ovs ?? []).filter((o) => o.t0 <= t && t < o.t1);
  const kills = (s.ovs ?? []).filter((o) => o.kind === 'kill' && o.t0 <= t).length;
  const hud: Hud = { kills, ...(seg.hud ?? {}) };
  for (const o of live) Object.assign(hud, o.hud ?? {});
  return { scene: seg.scene, place: seg.place, text: seg.text, city: seg.city, hud, overlays: live.map((o) => ({ kind: o.kind, text: o.text })) };
}

/** Ground truth label of what is on screen at t: scene plus live overlays. */
export function truthAt(s: Scenario, t: number): string {
  const f = frameAt(s, t);
  return [f.scene, ...(f.overlays ?? []).map((o) => `+${o.kind}`)].join('');
}
