import sharp from 'sharp';
import { renderSvg, type FrameState } from './scenes';
const out = process.argv[2];
const fs: FrameState[] = [
  { scene: 'trench' }, { scene: 'field', overlays: [{ kind: 'kill' }], hud: { kills: 1 } }, { scene: 'house', overlays: [{ kind: 'loot' }] },
  { scene: 'lobby' }, { scene: 'death' }, { scene: 'victory' }, { scene: 'field', overlays: [{ kind: 'map' }] }, { scene: 'field', overlays: [{ kind: 'inventory' }] },
  { scene: 'field', overlays: [{ kind: 'lowhealth' }, { kind: 'enemy' }], hud: { health: 12 } }, { scene: 'forest', overlays: [{ kind: 'levelup' }] }, { scene: 'boss' }, { scene: 'youdied' },
  { scene: 'city', overlays: [{ kind: 'firealert' }], city: { pop: '8,420', money: '41,300', fire: true } }, { scene: 'city', overlays: [{ kind: 'buildmenu' }, { kind: 'toast', text: 'Milestone: Big Town (10,000 citizens)' }] },
];
const tiles = await Promise.all(fs.map((f, i) => sharp(Buffer.from(renderSvg(f, 3.3 + i))).resize(602, 336).png().toBuffer()));
const cols = 3, rows = Math.ceil(tiles.length / cols);
await sharp({ create: { width: cols * 602, height: rows * 336, channels: 3, background: '#000' } })
  .composite(tiles.map((b, i) => ({ input: b, left: (i % cols) * 602, top: Math.floor(i / cols) * 336 }))).resize(1500).jpeg({ quality: 80 }).toFile(out + '/sheet.jpg');
console.log('ok');
