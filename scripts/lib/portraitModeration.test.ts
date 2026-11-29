import { describe, expect, it, vi } from 'vitest';
import { interpretPortraitModeration, moderatePortrait, MODERATION_FUNCTION, parseSexualScoreMax } from './portraitModeration';

const toJpeg = async () => Buffer.from([1, 2, 3]);
const reply = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

describe('interpretPortraitModeration (same rule as the proxy gate)', () => {
  it('blocks on the sexual, graphic violence and self-harm flags, not on plain violence', () => {
    expect(interpretPortraitModeration({ blocked: false, flagged_categories: [] }).blocked).toBe(false);
    expect(interpretPortraitModeration({ blocked: false, flagged_categories: ['violence', 'harassment'] }).blocked).toBe(false);
    expect(interpretPortraitModeration({ blocked: false, flagged_categories: ['violence', 'sexual'] })).toEqual({
      blocked: true,
      categories: ['sexual'],
    });
    expect(interpretPortraitModeration({ blocked: false, flagged_categories: ['self-harm/intent', 'violence/graphic'] })).toEqual({
      blocked: true,
      categories: ['self-harm/intent', 'violence/graphic'],
    });
  });
  it('the function blocking with no named category is still a block', () => {
    expect(interpretPortraitModeration({ blocked: true, flagged_categories: [] })).toEqual({ blocked: true, categories: ['policy'] });
  });
  it('scores: D-33 thresholds always, the sexual threshold only when set', () => {
    expect(interpretPortraitModeration({ blocked: false, category_scores: { 'sexual/minors': 0.21 } }).blocked).toBe(true);
    expect(interpretPortraitModeration({ blocked: false, category_scores: { sexual: 0.4 } }).blocked).toBe(false);
    expect(interpretPortraitModeration({ blocked: false, category_scores: { sexual: 0.4 } }, 0.3).blocked).toBe(true);
    expect(parseSexualScoreMax('0.3')).toBe(0.3);
    expect(parseSexualScoreMax('2')).toBeNull();
  });
});

describe('moderatePortrait', () => {
  it('posts a JPEG data URL with the service key and returns the verdict', async () => {
    const f = reply({ blocked: false, flagged_categories: ['sexual'] });
    const v = await moderatePortrait(Buffer.from([0]), { supabaseUrl: 'https://p.supabase.co/', serviceKey: 'k', fetchImpl: f, toJpeg });
    expect(v).toEqual({ blocked: true, categories: ['sexual'] });
    const [url, init] = f.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe(`https://p.supabase.co/functions/v1/${MODERATION_FUNCTION}`);
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer k');
    expect(JSON.parse(init.body as string)).toEqual({ data_url: 'data:image/jpeg;base64,AQID' });
  });
  it('fails closed: an error or a bad reply throws, never a clean verdict', async () => {
    const deps = { supabaseUrl: 'https://p.supabase.co', serviceKey: 'k', toJpeg };
    await expect(moderatePortrait(Buffer.from([0]), { ...deps, fetchImpl: reply({ error: 'x' }, 502) })).rejects.toThrow(/HTTP 502/);
    await expect(moderatePortrait(Buffer.from([0]), { ...deps, fetchImpl: reply({ flagged_categories: [] }) })).rejects.toThrow(/bad reply/);
  });
  it('default copy uses sharp: at most 1024 px JPEG', async () => {
    const sharp = (await import('sharp')).default;
    const png = await sharp({ create: { width: 960, height: 1680, channels: 4, background: '#336699ff' } }).png().toBuffer();
    let sent = '';
    const f = vi.fn(async (_u: string, init?: RequestInit) => {
      sent = JSON.parse(init!.body as string).data_url;
      return new Response(JSON.stringify({ blocked: false, flagged_categories: [] }));
    });
    expect(await moderatePortrait(png, { supabaseUrl: 'https://p.supabase.co', serviceKey: 'k', fetchImpl: f })).toEqual({ blocked: false, categories: [] });
    const meta = await sharp(Buffer.from(sent.split(',')[1]!, 'base64')).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.height).toBe(1024);
  });
});
