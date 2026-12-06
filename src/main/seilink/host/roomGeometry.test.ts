import { describe, expect, it } from 'vitest';
import { cssPerDip, dipToPage, nativeToPage, pageSize, pageToPhysical, physicalPlaced, pickRoomDisplay, roomGeometry, workAreaInPage } from './roomGeometry';

const rect = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

describe('roomGeometry: the primary at the origin (the pre-261206 case)', () => {
  // 1920x1080 DIP at 150% = 2880x1620 physical; taskbar 48 DIP at the bottom.
  const d = { bounds: rect(0, 0, 1920, 1080), workArea: rect(0, 0, 1920, 1032), scaleFactor: 1.5 };
  const g = roomGeometry(d, rect(0, 0, 2880, 1620), null);

  it('matches the old x * scale and x / scale math', () => {
    expect(g.physical).toEqual({ x: 0, y: 0, w: 2880, h: 1620 });
    expect(g.dpr).toBe(1.5);
    expect(nativeToPage({ x: 1500, y: 750 }, g, 'physical')).toEqual({ x: 1000, y: 500 });
    expect(pageToPhysical({ x: 100, y: 200, w: 300, h: 400 }, g)).toEqual({ x: 150, y: 300, w: 450, h: 600 });
    expect(dipToPage({ x: 10, y: 20 }, g, 'physical')).toEqual({ x: 10, y: 20 });
    expect(workAreaInPage(g, 'physical')).toEqual({ x: 0, y: 0, w: 1920, h: 1032 });
    expect(pageSize(g, 'physical')).toEqual({ w: 1920, h: 1080 });
  });

  it('without dipToScreenRect (macOS, or it threw) the physical rect is bounds x scale', () => {
    expect(roomGeometry(d, null, null).physical).toEqual({ x: 0, y: 0, w: 2880, h: 1620 });
  });
});

describe('roomGeometry: a display LEFT of a 150% primary, at 100% (mixed DPI, negative coordinates)', () => {
  // Windows: the primary is 3840x2160 physical at 150% (2560x1440 DIP). The left monitor is
  // 1920x1080 physical at 100%, physically at x = -1920. Its DIP origin is -1920 too here, but its
  // physical origin is NOT DIP x its scale in general; dipToScreenRect says where it is.
  const d = { bounds: rect(-1920, 180, 1920, 1080), workArea: rect(-1920, 180, 1920, 1040), scaleFactor: 1 };
  const g = roomGeometry(d, rect(-1920, 270, 1920, 1080), null);

  it('maps a raw-input press on it into page px from its own physical origin', () => {
    expect(nativeToPage({ x: -1920, y: 270 }, g, 'physical')).toEqual({ x: 0, y: 0 });
    expect(nativeToPage({ x: -960, y: 810 }, g, 'physical')).toEqual({ x: 960, y: 540 });
  });

  it('puts the hit rect on it in physical px (bounds x scale would land on the primary)', () => {
    expect(pageToPhysical({ x: 960, y: 540, w: 100, h: 200 }, g)).toEqual({ x: -960, y: 810, w: 100, h: 200 });
  });

  it('reads the cursor and the work area relative to it', () => {
    expect(dipToPage({ x: -1000, y: 280 }, g, 'physical')).toEqual({ x: 920, y: 100 });
    expect(workAreaInPage(g, 'physical')).toEqual({ x: 0, y: 0, w: 1920, h: 1040 });
  });

  it('checks the window landed there', () => {
    expect(physicalPlaced({ x: -1920, y: 270 }, g)).toBe(true);
    expect(physicalPlaced({ x: 0, y: 0 }, g)).toBe(false);
    expect(physicalPlaced(undefined, g)).toBe(true);
  });
});

describe('roomGeometry: a display ABOVE at 200% when the page took another scale', () => {
  // 1280x720 DIP at 200% = 2560x1440 physical, physically above the primary. Chromium scaled the
  // page (a child of the desktop window spanning every monitor) by 1.5, the primary's factor.
  const d = { bounds: rect(320, -720, 1280, 720), workArea: rect(320, -720, 1280, 720), scaleFactor: 2 };
  const g = roomGeometry(d, rect(480, -1440, 2560, 1440), 1.5);

  it('uses the page dpr for page px, the display scale for DIP', () => {
    expect(cssPerDip(g, 'physical')).toBeCloseTo(4 / 3);
    expect(pageSize(g, 'physical')).toEqual({ w: 2560 / 1.5, h: 1440 / 1.5 });
    // The physical centre of the display is the page centre.
    const c = nativeToPage({ x: 480 + 1280, y: -1440 + 720 }, g, 'physical');
    expect(c.x).toBeCloseTo(2560 / 1.5 / 2);
    expect(c.y).toBeCloseTo(1440 / 1.5 / 2);
    // The DIP centre of the display is the same point.
    const dc = dipToPage({ x: 320 + 640, y: -720 + 360 }, g, 'physical');
    expect(dc.x).toBeCloseTo(c.x);
    expect(dc.y).toBeCloseTo(c.y);
    // And a page box goes back to the physical px it came from.
    expect(pageToPhysical({ x: c.x, y: c.y, w: 10, h: 10 }, g)).toEqual({ x: 1760, y: -720, w: 15, h: 15 });
  });

  it('macOS points need no scaling', () => {
    const mac = roomGeometry(d, null, null);
    expect(nativeToPage({ x: 330, y: -700 }, mac, 'points')).toEqual({ x: 10, y: 20 });
    expect(dipToPage({ x: 330, y: -700 }, mac, 'points')).toEqual({ x: 10, y: 20 });
    expect(pageSize(mac, 'points')).toEqual({ w: 1280, h: 720 });
    expect(cssPerDip(mac, 'points')).toBe(1);
  });

  it('ignores a nonsense dpr or scale', () => {
    expect(roomGeometry(d, null, 0).dpr).toBe(2);
    expect(roomGeometry({ ...d, scaleFactor: 0 }, null, null).scale).toBe(1);
  });
});

describe('pickRoomDisplay (the host)', () => {
  const p = { id: 1 };
  const other = { id: 2 };
  it('takes the named display while it is connected, else the primary', () => {
    expect(pickRoomDisplay([p, other], p, null)).toEqual({ display: p, onTarget: true });
    expect(pickRoomDisplay([p, other], p, 2)).toEqual({ display: other, onTarget: true });
    expect(pickRoomDisplay([p], p, 2)).toEqual({ display: p, onTarget: false });
  });
});
