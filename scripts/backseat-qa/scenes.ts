/**
 * scripts/backseat-qa/scenes.ts — synthetic game screens for the Backseat QA
 * matrix (261213). Every screen is an SVG drawn at 640x360 as a function of
 * time, so a scenario is a deterministic "video" with known ground truth:
 * which scene is on screen at each instant, and when each event banner shows.
 * No real game footage or art is used.
 */

export const W = 640;
export const H = 360;

export interface Hud {
  health?: number;
  ammo?: string;
  kills?: number;
  place?: string;
}

export interface Overlay {
  kind:
    | 'kill'
    | 'loot'
    | 'lowhealth'
    | 'enemy'
    | 'map'
    | 'inventory'
    | 'levelup'
    | 'boss'
    | 'toast'
    | 'buildmenu'
    | 'firealert';
  text?: string;
}

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const txt = (x: number, y: number, s: string, size: number, fill = '#fff', extra = ''): string =>
  `<text x="${x}" y="${y}" font-family="DejaVu Sans, Arial, sans-serif" font-weight="bold" font-size="${size}" fill="${fill}" ${extra}>${esc(s)}</text>`;

// ── shooter (first person) ────────────────────────────────────────────────

function shooterHud(hud: Hud, place: string, t: number): string {
  const hp = hud.health ?? 100;
  const hpCol = hp <= 25 ? '#e02020' : '#3ddc5a';
  return (
    `<rect x="16" y="328" width="164" height="16" fill="#000" opacity="0.55"/>` +
    `<rect x="18" y="330" width="${(160 * hp) / 100}" height="12" fill="${hpCol}"/>` +
    txt(186, 342, String(hp), 15) +
    txt(540, 342, hud.ammo ?? '24 / 120', 15) +
    // minimap with the named location under it
    `<rect x="548" y="12" width="80" height="80" fill="#1c2b1c" stroke="#fff" stroke-width="1.5" opacity="0.9"/>` +
    `<circle cx="${588 + 6 * Math.sin(t)}" cy="${52 + 5 * Math.cos(t * 0.7)}" r="3" fill="#fff"/>` +
    txt(628, 106, place, 11, "#fff", `text-anchor="end"`) +
    txt(16, 24, `KILLS ${hud.kills ?? 0}`, 13) +
    txt(110, 24, hud.place ?? '41 LEFT', 13) +
    // crosshair + held weapon
    `<path d="M320 172v16M312 180h16" stroke="#fff" stroke-width="2"/>` +
    `<path d="M430 360l40-${70 + 4 * Math.sin(t * 5)} 46 8 30 62z" fill="#2b2f36"/>`
  );
}

function trench(t: number): string {
  const dx = 10 * Math.sin(t * 1.3);
  return (
    `<rect width="${W}" height="${H}" fill="#3a2a1c"/>` +
    `<rect x="0" y="0" width="${W}" height="62" fill="#8fb7d9"/>` +
    // two dirt walls closing in, a narrow floor between them
    `<path d="M0 40L${250 + dx} 120L${250 + dx} 250L0 360z" fill="#6b4a2c"/>` +
    `<path d="M${W} 40L${390 + dx} 120L${390 + dx} 250L${W} 360z" fill="#5e4026"/>` +
    `<path d="M${250 + dx} 120h140v130h-140z" fill="#2a1d12"/>` +
    `<path d="M0 360L${250 + dx} 250h140L${W} 360z" fill="#4a3320"/>` +
    // wooden planks and sandbags along the walls
    [0, 1, 2, 3].map((i) => `<path d="M${20 + i * 55 + dx * 0.5} ${70 + i * 14}l14 ${250 - i * 30}" stroke="#a37b45" stroke-width="7"/>`).join('') +
    [0, 1, 2, 3].map((i) => `<path d="M${620 - i * 55 + dx * 0.5} ${70 + i * 14}l-14 ${250 - i * 30}" stroke="#946f3e" stroke-width="7"/>`).join('') +
    [0, 1, 2, 3, 4].map((i) => `<ellipse cx="${40 + i * 44 + dx}" cy="${52 + i * 3}" rx="24" ry="10" fill="#b9a67a"/>`).join('') +
    [0, 1, 2, 3, 4].map((i) => `<ellipse cx="${600 - i * 44 + dx}" cy="${52 + i * 3}" rx="24" ry="10" fill="#ad9a70"/>`).join('')
  );
}

function field(t: number): string {
  const dx = 14 * Math.sin(t * 1.1);
  return (
    `<rect width="${W}" height="190" fill="#7ec0f0"/>` +
    `<rect y="190" width="${W}" height="170" fill="#4ea23c"/>` +
    `<ellipse cx="${140 + dx}" cy="196" rx="220" ry="46" fill="#3f8c31"/>` +
    `<circle cx="${520 + dx * 0.3}" cy="52" r="26" fill="#fff6c2"/>` +
    // red barn, trees, a fence
    `<rect x="${400 + dx}" y="138" width="92" height="58" fill="#b3261e"/>` +
    `<path d="M${392 + dx} 138l54-34 54 34z" fill="#7d1a15"/>` +
    `<rect x="${436 + dx}" y="162" width="20" height="34" fill="#f1e6d0"/>` +
    [60, 130, 250, 560].map((x, i) => `<rect x="${x + dx - 4}" y="${150 + i * 5}" width="8" height="40" fill="#6b4423"/><circle cx="${x + dx}" cy="${140 + i * 5}" r="${24 + i * 2}" fill="#2f7a2a"/>`).join('') +
    [0, 1, 2, 3, 4, 5, 6, 7].map((i) => `<rect x="${i * 84 + dx * 1.6}" y="262" width="6" height="30" fill="#d8c8a0"/>`).join('') +
    `<rect x="0" y="272" width="${W}" height="4" fill="#d8c8a0"/>`
  );
}

function house(t: number): string {
  const dx = 8 * Math.sin(t * 1.2);
  return (
    `<rect width="${W}" height="${H}" fill="#cbbfa8"/>` +
    `<rect y="250" width="${W}" height="110" fill="#8a5a33"/>` +
    [0, 1, 2, 3, 4, 5, 6].map((i) => `<path d="M${i * 100 + dx * 2} 250l-40 110" stroke="#6f4525" stroke-width="2"/>`).join('') +
    // window, door, staircase, a loot chest on the floor
    `<rect x="${70 + dx}" y="70" width="120" height="90" fill="#bfe4ff" stroke="#5b4630" stroke-width="6"/>` +
    `<path d="M${130 + dx} 70v90M${70 + dx} 115h120" stroke="#5b4630" stroke-width="4"/>` +
    `<rect x="${470 + dx}" y="90" width="70" height="160" fill="#5b3d22"/><circle cx="${528 + dx}" cy="172" r="4" fill="#e3c35a"/>` +
    [0, 1, 2, 3, 4].map((i) => `<rect x="${230 + dx + i * 26}" y="${226 - i * 26}" width="${150 - i * 26}" height="26" fill="#9c8a6c" stroke="#5b4630"/>`).join('') +
    `<rect x="${250 + dx}" y="272" width="80" height="46" rx="4" fill="#d9a520" stroke="#6b4a10" stroke-width="4"/>` +
    `<rect x="${250 + dx}" y="286" width="80" height="6" fill="#6b4a10"/><rect x="${284 + dx}" y="282" width="12" height="14" fill="#fff2a8"/>`
  );
}

function lobby(t: number): string {
  return (
    `<rect width="${W}" height="${H}" fill="#2a1f55"/>` +
    `<rect width="${W}" height="44" fill="#1a1338"/>` +
    txt(20, 30, 'LOBBY', 20) +
    txt(120, 30, 'PLAY    LOCKER    SHOP    PASS', 13, '#b9b1e6') +
    `<ellipse cx="320" cy="300" rx="120" ry="18" fill="#17103a"/>` +
    `<circle cx="320" cy="${122 + 2 * Math.sin(t * 2)}" r="26" fill="#f0c9a0"/>` +
    `<rect x="290" y="${150 + 2 * Math.sin(t * 2)}" width="60" height="96" rx="10" fill="#3a7bd5"/>` +
    `<rect x="296" y="244" width="20" height="56" fill="#22304f"/><rect x="324" y="244" width="20" height="56" fill="#22304f"/>` +
    `<rect x="480" y="286" width="140" height="48" rx="6" fill="#f2d21b"/>` +
    txt(498, 318, 'READY UP', 20, '#1a1338') +
    txt(20, 320, 'SOLO · BATTLE ROYALE', 13, '#b9b1e6') +
    [0, 1, 2].map((i) => `<rect x="${20 + i * 56}" y="250" width="46" height="46" rx="6" fill="#3a2d75" stroke="#7d70c9"/>`).join('')
  );
}

function deathScreen(_t: number, text?: string): string {
  return (
    `<rect width="${W}" height="${H}" fill="#3b0d0d"/>` +
    `<rect y="110" width="${W}" height="120" fill="#000" opacity="0.5"/>` +
    txt(320, 160, 'YOU WERE ELIMINATED', 34, '#ff4b3e', 'text-anchor="middle"') +
    txt(320, 198, text ?? 'by xX_Sn1per_Xx  ·  PLACED #37', 18, '#fff', 'text-anchor="middle"') +
    `<rect x="250" y="270" width="140" height="40" rx="6" fill="#555"/>` +
    txt(320, 297, 'RETURN TO LOBBY', 13, '#fff', 'text-anchor="middle"')
  );
}

function victory(t: number): string {
  return (
    `<rect width="${W}" height="${H}" fill="#123a7a"/>` +
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((i) => `<rect x="${(i * 57 + t * 40) % W}" y="${(i * 83 + t * 90) % H}" width="8" height="14" fill="${['#ffd23f', '#ff5e5b', '#7bffb0'][i % 3]}"/>`).join('') +
    txt(320, 150, '#1 VICTORY ROYALE', 44, '#ffd23f', 'text-anchor="middle"') +
    txt(320, 200, '7 ELIMINATIONS  ·  MATCH TIME 18:42', 17, '#fff', 'text-anchor="middle"')
  );
}

// ── third-person RPG ──────────────────────────────────────────────────────

function rpgHud(hud: Hud, place: string): string {
  const hp = hud.health ?? 100;
  return (
    `<rect x="16" y="16" width="204" height="14" fill="#000" opacity="0.6"/><rect x="18" y="18" width="${2 * hp}" height="10" fill="${hp <= 25 ? '#e02020' : '#c0392b'}"/>` +
    `<rect x="16" y="34" width="154" height="10" fill="#000" opacity="0.6"/><rect x="18" y="36" width="120" height="6" fill="#3b82f6"/>` +
    txt(16, 346, place, 12, '#e8e0c8') +
    txt(560, 346, 'Lv ' + (hud.kills ?? 13), 13, '#e8e0c8')
  );
}

function hero(t: number): string {
  const b = 2 * Math.sin(t * 6);
  return (
    `<circle cx="320" cy="${226 + b}" r="13" fill="#d8c9b0"/>` +
    `<path d="M302 ${240 + b}h36l8 70h-52z" fill="#5a6b8c"/>` +
    `<rect x="342" y="${216 + b}" width="5" height="70" fill="#c9d1d9"/>`
  );
}

function forest(t: number): string {
  const dx = 10 * Math.sin(t * 0.9);
  return (
    `<rect width="${W}" height="${H}" fill="#1f3a2a"/>` +
    `<rect width="${W}" height="120" fill="#35604a"/>` +
    `<path d="M240 360L300 150h40l60 210z" fill="#8a7a55"/>` +
    [30, 110, 190, 440, 520, 600].map((x, i) => `<rect x="${x + dx - 9}" y="60" width="18" height="${220 + i * 8}" fill="#3b2a1a"/><circle cx="${x + dx}" cy="${70 + (i % 3) * 14}" r="52" fill="#234d2f"/>`).join('') +
    hero(t)
  );
}

function bossArena(t: number, name: string): string {
  const dx = 16 * Math.sin(t * 1.6);
  return (
    `<rect width="${W}" height="${H}" fill="#241a2e"/>` +
    `<rect y="250" width="${W}" height="110" fill="#3a2f45"/>` +
    [60, 200, 440, 580].map((x) => `<rect x="${x - 14}" y="30" width="28" height="220" fill="#4a3f57"/><circle cx="${x}" cy="60" r="10" fill="#ff9a3c"/>`).join('') +
    // the boss: a huge horned figure with glowing eyes
    `<path d="M${250 + dx} 250l20-150 50-30 50 30 20 150z" fill="#0d0a12"/>` +
    `<path d="M${286 + dx} 82l-30-44 44 26M${354 + dx} 82l30-44-44 26" stroke="#0d0a12" stroke-width="12" fill="none"/>` +
    `<circle cx="${306 + dx}" cy="104" r="6" fill="#ff2b2b"/><circle cx="${334 + dx}" cy="104" r="6" fill="#ff2b2b"/>` +
    `<rect x="${372 + dx}" y="120" width="10" height="150" fill="#9aa3ad"/>` +
    hero(t) +
    `<rect x="120" y="318" width="400" height="12" fill="#000" opacity="0.7"/><rect x="122" y="320" width="${396 - (t % 60) * 2}" height="8" fill="#a3161a"/>` +
    txt(320, 312, name, 15, '#f3e9d2', 'text-anchor="middle"')
  );
}

function youDied(): string {
  return (
    `<rect width="${W}" height="${H}" fill="#0a0a0a"/>` +
    `<rect y="130" width="${W}" height="90" fill="#1a0505"/>` +
    txt(320, 192, 'YOU DIED', 54, '#9c1c1c', 'text-anchor="middle"')
  );
}

// ── city builder (slow, top-down) ─────────────────────────────────────────

function city(t: number, pop: string, money: string, fire: boolean): string {
  const cols = ['#58b368', '#58b368', '#4f8fe0', '#e0c04f', '#58b368', '#4f8fe0'];
  let s = `<rect width="${W}" height="${H}" fill="#6f9c5a"/>`;
  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < 9; c++) {
      const x = 30 + c * 66;
      const y = 60 + r * 56;
      const col = cols[(r * 3 + c) % cols.length];
      const onFire = fire && r === 2 && c === 6;
      s += `<rect x="${x}" y="${y}" width="50" height="40" fill="${onFire ? (Math.floor(t * 4) % 2 ? '#ff5a1f' : '#ffb01f') : col}" stroke="#2c3e2c"/>`;
      if (onFire) s += `<path d="M${x + 25} ${y - 14}l10 18h-20z" fill="#ff3b1f"/>`;
    }
  }
  for (let r = 0; r < 6; r++) s += `<rect x="20" y="${46 + r * 56}" width="600" height="10" fill="#55585e"/>`;
  // one car crawling along a road, the cursor
  s += `<rect x="${(t * 12) % 600 + 20}" y="160" width="10" height="6" fill="#fff"/>`;
  s += `<rect width="${W}" height="34" fill="#20262e"/>` + txt(16, 23, `POP ${pop}`, 14) + txt(180, 23, `$ ${money}`, 14, '#7bffb0') + txt(330, 23, 'YEAR 12  ·  SPEED ▶', 13, '#aab4c0');
  return s;
}

// ── overlays ──────────────────────────────────────────────────────────────

function overlaySvg(o: Overlay, t: number): string {
  switch (o.kind) {
    case 'kill':
      return (
        `<rect x="170" y="232" width="300" height="46" rx="4" fill="#000" opacity="0.7"/>` +
        txt(320, 252, 'ELIMINATED', 15, '#ff4b3e', 'text-anchor="middle"') +
        txt(320, 272, o.text ?? 'Player42', 18, '#fff', 'text-anchor="middle"') +
        `<path d="M300 150l40 60M340 150l-40 60" stroke="#ff4b3e" stroke-width="5"/>`
      );
    case 'loot':
      return `<rect x="170" y="286" width="300" height="30" rx="4" fill="#000" opacity="0.7"/>` + txt(320, 307, o.text ?? '+ Legendary Pump Shotgun', 15, '#ffd23f', 'text-anchor="middle"');
    case 'lowhealth':
      return (
        `<rect width="${W}" height="${H}" fill="none" stroke="#d40000" stroke-width="${70 + 16 * Math.sin(t * 6)}" opacity="0.55"/>` +
        txt(320, 70, 'LOW HEALTH', 20, '#ff3b30', 'text-anchor="middle"')
      );
    case 'enemy':
      return (
        `<circle cx="250" cy="150" r="10" fill="#d11a1a"/><rect x="240" y="160" width="20" height="40" fill="#d11a1a"/>` +
        `<rect x="258" y="166" width="26" height="5" fill="#111"/>` +
        `<path d="M244 128l6 10 6-10z" fill="#ff3b30"/>`
      );
    case 'map':
      return (
        `<rect x="40" y="24" width="560" height="312" fill="#d9c79a" stroke="#3b2f1a" stroke-width="5"/>` +
        txt(60, 52, 'MAP', 20, '#3b2f1a') +
        `<path d="M80 250q120-140 240-60t240-100" stroke="#3a7bd5" stroke-width="10" fill="none"/>` +
        [
          [140, 120, 'Dusty Depot'],
          [330, 220, 'Pleasant Farm'],
          [470, 110, 'Tilted Mills'],
          [220, 290, 'Salty Docks'],
        ]
          .map(([x, y, n]) => `<circle cx="${x}" cy="${y}" r="7" fill="#8a3b1a"/>` + txt((x as number) + 12, (y as number) + 5, n as string, 13, '#3b2f1a'))
          .join('') +
        `<path d="M350 190l10 20-10-6-10 6z" fill="#fff" stroke="#000"/>` +
        `<circle cx="300" cy="170" r="120" fill="none" stroke="#fff" stroke-width="3" stroke-dasharray="8 6"/>`
      );
    case 'inventory':
      return (
        `<rect x="60" y="30" width="520" height="300" fill="#111820" opacity="0.94" stroke="#5a6b7c" stroke-width="3"/>` +
        txt(80, 60, 'INVENTORY', 20) +
        ['Assault Rifle', 'Pump Shotgun', 'Med Kit x2', 'Shield Potion x3', 'Grenade x4']
          .map((n, i) => `<rect x="${80 + i * 98}" y="90" width="86" height="86" fill="#23303d" stroke="${i === 1 ? '#ffd23f' : '#5a6b7c'}" stroke-width="2"/>` + txt(84 + i * 98, 196, n, 10, '#cfd8e3'))
          .join('') +
        txt(80, 250, 'Wood 340   Stone 120   Metal 60', 14, '#cfd8e3') +
        txt(80, 290, 'Light ammo 120   Shells 18', 14, '#cfd8e3')
      );
    case 'levelup':
      return (
        `<rect x="140" y="120" width="360" height="80" fill="#000" opacity="0.65"/>` +
        txt(320, 156, 'LEVEL UP!', 34, '#ffd23f', 'text-anchor="middle"') +
        txt(320, 186, o.text ?? 'You reached Level 14', 16, '#fff', 'text-anchor="middle"')
      );
    case 'toast':
      return `<rect x="120" y="44" width="400" height="34" rx="4" fill="#0e141b" opacity="0.92" stroke="#ffd23f"/>` + txt(320, 67, o.text ?? '', 15, '#fff', 'text-anchor="middle"');
    case 'firealert':
      return `<rect x="120" y="44" width="400" height="34" rx="4" fill="#5c0d0d" opacity="0.95" stroke="#ff5a1f" stroke-width="2"/>` + txt(320, 67, o.text ?? 'FIRE reported in the Industrial District', 15, '#fff', 'text-anchor="middle"');
    case 'buildmenu':
      return (
        `<rect x="0" y="270" width="${W}" height="90" fill="#20262e" opacity="0.96"/>` +
        ['Road', 'Homes', 'Shops', 'Factory', 'Park', 'Power', 'Water'].map((n, i) => `<rect x="${16 + i * 88}" y="284" width="76" height="60" fill="#33404d" stroke="${i === 4 ? '#ffd23f' : '#5a6b7c'}" stroke-width="2"/>` + txt(24 + i * 88, 320, n, 13)).join('')
      );
    default:
      return '';
  }
}

export type SceneName =
  | 'trench'
  | 'field'
  | 'house'
  | 'lobby'
  | 'death'
  | 'victory'
  | 'forest'
  | 'boss'
  | 'youdied'
  | 'city';

export interface FrameState {
  scene: SceneName;
  place?: string;
  hud?: Hud;
  overlays?: Overlay[];
  /** boss name, death text, city numbers */
  text?: string;
  city?: { pop: string; money: string; fire?: boolean };
}

export function renderSvg(f: FrameState, t: number): string {
  let body = '';
  const hud = f.hud ?? {};
  switch (f.scene) {
    case 'trench':
      body = trench(t) + shooterHud(hud, f.place ?? 'THE TRENCHES', t);
      break;
    case 'field':
      body = field(t) + shooterHud(hud, f.place ?? 'PLEASANT FARM', t);
      break;
    case 'house':
      body = house(t) + shooterHud(hud, f.place ?? 'FARMHOUSE', t);
      break;
    case 'lobby':
      body = lobby(t);
      break;
    case 'death':
      body = deathScreen(t, f.text);
      break;
    case 'victory':
      body = victory(t);
      break;
    case 'forest':
      body = forest(t) + rpgHud(hud, f.place ?? 'Whisperwood');
      break;
    case 'boss':
      body = bossArena(t, f.text ?? 'GRAVELORD VARN') + rpgHud(hud, f.place ?? 'Hollow Crypt');
      break;
    case 'youdied':
      body = youDied();
      break;
    case 'city':
      body = city(t, f.city?.pop ?? '8,420', f.city?.money ?? '41,300', f.city?.fire === true);
      break;
  }
  for (const o of f.overlays ?? []) body += overlaySvg(o, t);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${body}</svg>`;
}
