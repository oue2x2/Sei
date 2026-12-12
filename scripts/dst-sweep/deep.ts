// DST sweep, gameplay sequences (261212): the things a real world does to a
// companion between day 1 and a long-running base. Every step goes through
// her REAL tool verbs (the adapter's executeAction, as the brain calls them)
// and is checked in world state from the console, not by the result string
// alone. See README.md for the list.
import type { Session } from './app';
import { waitUntil } from './app';
import { CAVES_ID } from './cluster';
import type { Cluster, Shard } from './cluster';

export interface DeepCtx {
  c: Cluster; notes: string[];
  check(ok: unknown, what: string): boolean;
  state(s: Shard): Promise<any>;
  summon(o?: { near?: string; dst?: Record<string, unknown> }): Promise<Session>;
  endSession(): Promise<void>;
  session: Session | null;
  setPrefab(prefab: string): void;
}
export interface DeepScenario { id: string; title: string; run(x: DeepCtx): Promise<void | 'skip'> }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const HOST = 'KU_host';

let qn = 0;
/** Run console Lua whose `return` value comes back as JSON. */
export function q(x: DeepCtx, lua: string, shard: Shard = 'Master', ms = 5000): Promise<any | null> {
  const tag = `q${++qn}`;
  return x.c.ask(shard, tag, `SW.out("${tag}", (function() ${lua} end)())`, ms);
}

/** One of her tool verbs, the way the brain calls it. */
export async function tool(s: Session, name: string, args: Record<string, unknown> = {}, ms = 100_000): Promise<string> {
  try {
    return String(await s.adapter.executeAction(name, args, { timeoutMs: ms }));
  } catch (err) {
    return `THREW ${(err as Error).message}`;
  }
}

const put = (x: DeepCtx, prefab: string, dx: number, dz: number, stack?: number) =>
  x.c.ask('Master', 'put', `SW.put("${prefab}", ${dx}, ${dz}${stack != null ? `, ${stack}` : ''})`, 3000);
const give = (x: DeepCtx, prefab: string, n = 1) => x.c.ask('Master', 'give', `SW.give("${prefab}", ${n})`, 3000);
const inv = async (x: DeepCtx): Promise<Record<string, number>> => (await x.state('Master'))?.body?.inv ?? {};
const phase = (x: DeepCtx, p: string) => x.c.con('Master', `TheWorld:PushEvent("ms_setphase","${p}")`);
const snap = (s: Session): string => s.adapter.createSnapshotComposer().next();
/** Wait for the 3 Hz observation to carry what the console just changed. */
const settle = () => sleep(1200);

/** A clean stage: a fresh body, nothing around, daytime, empty bag. */
async function stage(x: DeepCtx, o: { prefab?: string; keep?: boolean } = {}): Promise<Session> {
  x.setPrefab(o.prefab ?? 'wilson');
  const s = await x.summon();
  phase(x, 'day');
  if (!o.keep) await x.c.ask('Master', 'clear', 'SW.clear(28)', 4000);
  await x.c.ask('Master', 'reset', 'SW.reset()', 3000);
  // Hold still: the follow would walk her off the stage.
  await tool(s, 'unfollow');
  await settle();
  return s;
}

async function finish(x: DeepCtx) {
  await x.endSession();
  x.c.con('Master', 'SW.clear(28)');
  x.c.con('Master', 'SW.cleanup()');
  x.setPrefab('wilson');
  await sleep(500);
}

export const DEEP_SCENARIOS: DeepScenario[] = [
  {
    id: 'seq-day1', title: 'day 1 in order: twigs, grass, flint, axe, logs, pickaxe, rocks, campfire, cook, chest',
    async run(x) {
      const s = await stage(x);
      for (let i = 0; i < 6; i++) { await put(x, 'sapling', 6 + i, 4); await put(x, 'grass', 6 + i, -4); }
      for (let i = 0; i < 4; i++) await put(x, 'flint', -5 - i, 3);
      for (let i = 0; i < 3; i++) await put(x, 'evergreen_normal', -8, -6 + 4 * i);
      await put(x, 'rock1', 4, 10);
      await put(x, 'rock1', 7, 11);
      const chest = await put(x, 'treasurechest', 3, -8);
      await settle();
      let r = await tool(s, 'gather', { item: 'twigs', count: 4 });
      let i = await inv(x);
      x.check(/gathered 4 twigs/.test(r) && i.twigs === 4, `gather twigs 4: "${r}" (bag ${i.twigs ?? 0})`);
      r = await tool(s, 'gather', { item: 'grass', count: 4 });
      i = await inv(x);
      x.check(/gathered 4/.test(r) && i.cutgrass === 4, `gather grass 4: "${r}" (bag ${i.cutgrass ?? 0})`);
      r = await tool(s, 'gather', { item: 'flint', count: 3 });
      i = await inv(x);
      x.check(i.flint === 3, `gather flint 3: "${r}" (bag ${i.flint ?? 0})`);
      r = await tool(s, 'craft', { recipe: 'axe' });
      i = await inv(x);
      x.check(i.axe === 1, `craft axe: "${r}"`);
      r = await tool(s, 'gather', { item: 'wood', count: 4 }, 120_000);
      i = await inv(x);
      x.check((i.log ?? 0) >= 4, `gather wood 4 (chops): "${r}" (bag ${i.log ?? 0})`);
      r = await tool(s, 'craft', { recipe: 'pickaxe' });
      i = await inv(x);
      x.check(i.pickaxe === 1, `craft pickaxe: "${r}"`);
      r = await tool(s, 'gather', { item: 'rocks', count: 3 }, 120_000);
      i = await inv(x);
      x.check((i.rocks ?? 0) >= 3, `gather rocks 3 (mines): "${r}" (bag ${i.rocks ?? 0})`);
      // 2 twigs and 2 grass went into nothing yet: 4 grass, 1 twig left.
      r = await tool(s, 'lightFire');
      const fire = await q(x, 'local b=SW.body(); local x,y,z=b.Transform:GetWorldPosition(); local f=TheSim:FindEntities(x,0,z,12,{"campfire"}); return {n=#f, burning=f[1] ~= nil and f[1].components.burnable:IsBurning() or false}');
      x.check(fire?.n === 1 && fire?.burning, `lightFire builds a burning campfire: "${r}" (${JSON.stringify(fire)})`);
      await give(x, 'smallmeat', 2);
      await settle();
      r = await tool(s, 'cook', { item: 'morsel' });
      i = await inv(x);
      x.check((i.cookedsmallmeat ?? 0) >= 1, `cook morsel on the fire: "${r}" (bag cooked ${i.cookedsmallmeat ?? 0}, raw ${i.smallmeat ?? 0})`);
      await settle();
      r = await tool(s, 'store', { container: 'chest', item: 'logs', count: 2 });
      const box = await x.c.ask('Master', 'contents', `SW.contents(${chest?.guid})`, 3000);
      x.check(box?.log === 2, `store 2 logs in the chest by name: "${r}" (chest ${JSON.stringify(box)})`);
      r = await tool(s, 'take', { container: 'chest', item: 'wood', count: 1 });
      const box2 = await x.c.ask('Master', 'contents', `SW.contents(${chest?.guid})`, 3000);
      x.check(box2?.log === 1, `take 1 back: "${r}" (chest ${JSON.stringify(box2)})`);
      await finish(x);
    },
  },
  {
    id: 'full-inventory', title: 'a full bag: gather, pick, pickup, craft and take say so and do not loop',
    async run(x) {
      const s = await stage(x);
      // 15 slots of things that do not stack with what she is sent for.
      for (const p of ['axe', 'pickaxe', 'spear', 'shovel', 'hammer', 'pitchfork', 'razor', 'bugnet', 'fishingrod', 'umbrella', 'compass', 'trap', 'birdtrap', 'featherpencil', 'sewing_kit']) await give(x, p);
      for (let i = 0; i < 5; i++) await put(x, 'sapling', 5 + i, 3);
      await put(x, 'flint', -4, 2);
      const chest = await put(x, 'treasurechest', 3, -6);
      x.c.con('Master', `local c=Ents[${chest?.guid}]; c.components.container:GiveItem(SpawnPrefab("goldnugget"))`);
      await settle();
      const full = await q(x, 'return {full=SW.body().components.inventory:IsFull(), n=SW.body().components.inventory:NumItems()}');
      x.check(full?.full, `bag is full (${full?.n} items)`);
      const text = snap(s);
      x.check(/full/i.test(text.split('\n').find((l) => l.startsWith('inventory')) ?? ''), `snapshot inventory line says the bag is full: "${(text.split('\n').find((l) => l.startsWith('inventory')) ?? '').slice(0, 80)}..."`);
      let t = Date.now();
      let r = await tool(s, 'gather', { item: 'twigs', count: 3 });
      let secs = Math.round((Date.now() - t) / 1000);
      let i = await inv(x);
      x.check(/full/i.test(r) && secs < 30, `gather with a full bag ends fast and says why: "${r}" in ${secs}s (bag twigs ${i.twigs ?? 0})`);
      t = Date.now();
      r = await tool(s, 'pickup', { target: 'flint' });
      secs = Math.round((Date.now() - t) / 1000);
      i = await inv(x);
      x.check(/full/i.test(r) && !i.flint, `pickup with a full bag: "${r}" in ${secs}s`);
      r = await tool(s, 'take', { container: 'chest', item: 'gold', count: 1 });
      i = await inv(x);
      const box = await x.c.ask('Master', 'contents', `SW.contents(${chest?.guid})`, 3000);
      const g = await x.c.ask('Master', 'ground', 'SW.ground(6)', 3000);
      x.check((!/^took \d/.test(r) || i.goldnugget === 1) && !(g?.goldnugget), `take with a full bag does not claim an item that fell on the ground: "${r}" (bag ${i.goldnugget ?? 0}, chest ${box?.goldnugget ?? 0}, ground ${g?.goldnugget ?? 0})`);
      await finish(x);
    },
  },
  {
    id: 'backpack', title: 'things in her backpack: the brain sees them, and eat, equip, drop, cook, store, give work on them',
    async run(x) {
      const s = await stage(x);
      // A crafted backpack goes straight onto her back (it cannot sit in a slot).
      x.c.con('Master', 'SW.body().components.inventory:Equip(SpawnPrefab("backpack"))');
      await sleep(500);
      let r = '';
      // Straight into the pack, the way an overflowing bag fills it.
      x.c.con('Master', 'local b=SW.body(); local c=b.components.inventory:GetOverflowContainer(); for _,p in ipairs({"carrot","spear","meat","log","goldnugget","footballhat"}) do c:GiveItem(SpawnPrefab(p)) end');
      await put(x, 'campfire', 3, 0);
      const chest = await put(x, 'treasurechest', -3, 0);
      await settle();
      const text = snap(s);
      x.check(/carrot/.test(text) && /spear/.test(text), `snapshot lists what is in the backpack: ${JSON.stringify(text.split('\n').filter((l) => /^(inventory|backpack|equipped)/.test(l)).map((l) => l.slice(0, 110)))}`);
      r = await tool(s, 'eat', { item: 'carrot' });
      let i = await inv(x);
      x.check(!i.carrot, `eat a carrot from the pack: "${r}"`);
      r = await tool(s, 'equip', { item: 'spear' });
      const hand = await q(x, 'local h=SW.body().components.inventory:GetEquippedItem(EQUIPSLOTS.HANDS); return {p=h and h.prefab or nil}');
      x.check(hand?.p === 'spear', `equip the spear from the pack: "${r}"`);
      await settle();
      r = await tool(s, 'cook', { item: 'meat' });
      i = await inv(x);
      x.check(i.cookedmeat === 1, `cook meat from the pack: "${r}"`);
      r = await tool(s, 'store', { container: 'chest', item: 'log', count: 1 });
      const box = await x.c.ask('Master', 'contents', `SW.contents(${chest?.guid})`, 3000);
      x.check(box?.log === 1, `store a log from the pack: "${r}"`);
      r = await tool(s, 'drop', { item: 'gold' });
      const g = await x.c.ask('Master', 'ground', 'SW.ground(5)', 3000);
      x.check(g?.goldnugget === 1, `drop gold from the pack: "${r}"`);
      r = await tool(s, 'give', { item: 'football helmet' });
      const hostHas = await q(x, `local p=SW.find("${HOST}"); return {n=select(2, p.components.inventory:Has("footballhat", 1))}`);
      x.check(hostHas?.n === 1, `give the helmet from the pack: "${r}"`);
      // The reflexes read the pack too: a weapon and food only in there.
      x.c.con('Master', 'local b=SW.body(); local c=b.components.inventory:GetOverflowContainer(); c:GiveItem(SpawnPrefab("berries")); c:GiveItem(SpawnPrefab("torch")); b.components.hunger:SetPercent(0.1)');
      await sleep(5000);
      i = await inv(x);
      const fed = await q(x, 'return {h=SW.body().components.hunger:GetPercent()}');
      x.check(fed?.h > 0.12, `the eat reflex finds food in the pack when hungry (hunger ${Math.round((fed?.h ?? 0) * 100)}%, berries ${i.berries ?? 0}, cooked meat ${i.cookedmeat ?? 0})`);
      await finish(x);
    },
  },
  {
    id: 'host-gives', title: "the host's own Give, Feed and Heal on her (what a player clicks)",
    async run(x) {
      const s = await stage(x);
      const act = (action: string, prefab: string) => q(x, `local p=SW.find("${HOST}"); local b=SW.body(); local it=SpawnPrefab("${prefab}"); p.components.inventory:GiveItem(it); local a=BufferedAction(p, b, ACTIONS.${action}, it); local ok, why=a.action.fn(a); if it:IsValid() and it.components.inventoryitem:GetGrandOwner()==p then it:Remove() end; return {ok=ok and true or false, why=why}`);
      const g = await act('GIVETOPLAYER', 'spear');
      let i = await inv(x);
      x.check(g?.ok && i.spear === 1, `host gives her a spear (GIVETOPLAYER): ok=${g?.ok} why=${g?.why ?? ''} (bag ${i.spear ?? 0})`);
      const ga = await act('GIVEALLTOPLAYER', 'log');
      i = await inv(x);
      x.check(ga?.ok && i.log === 1, `host gives her a stack (GIVEALLTOPLAYER): ok=${ga?.ok} why=${ga?.why ?? ''}`);
      x.c.con('Master', 'SW.body().components.hunger:SetPercent(0.5)');
      const f = await act('FEEDPLAYER', 'meatballs');
      const st = await x.state('Master');
      x.notes.push(`host feeds her meatballs (FEEDPLAYER): ok=${f?.ok} why=${f?.why ?? ''} hunger ${Math.round((st?.body?.hunger ?? 0) * 100)}%`);
      x.c.con('Master', 'SW.body().components.health:SetPercent(0.5)');
      const h = await act('HEAL', 'healingsalve');
      const st2 = await x.state('Master');
      x.check(h?.ok && st2?.body?.hp > 75, `host heals her with a salve (HEAL): ok=${h?.ok} hp ${Math.round(st2?.body?.hp ?? 0)}`);
      await settle();
      x.check(s.self?.inv?.some((it: any) => it.prefab === 'spear'), 'the brain sees the spear she was handed');
      await finish(x);
    },
  },
  {
    id: 'crockpot', title: 'crock pot: fill it with cook(), it starts at four, collect the dish with pick()',
    async run(x) {
      const s = await stage(x);
      const pot = await put(x, 'cookpot', 4, 0);
      await give(x, 'meat', 2);
      await give(x, 'berries', 6);
      await give(x, 'log', 1);
      await settle();
      const potLine = () => snap(s).split('\n').filter((l) => /cookpot/.test(l)).map((l) => l.trim().slice(0, 150)).join(' | ');
      const stew = () => q(x, `local p=Ents[${pot?.guid}]; return {cooking=p.components.stewer:IsCooking(), done=p.components.stewer:IsDone(), product=p.components.stewer.product, n=p.components.container:NumItems()}`);
      x.check(/stations:.*cookpot/.test(potLine()) && /holds 0 of 4/.test(potLine()), `an empty pot is a station with its fill: "${potLine()}"`);
      // The way the model says it: cook each ingredient at the crock pot.
      const out: string[] = [];
      out.push(await tool(s, 'cook', { item: 'meat', cooker: 'crock pot' }));
      out.push(await tool(s, 'cook', { item: 'berries', cooker: 'crock pot' }));
      let st = await stew();
      await settle();
      x.check(st?.n === 2 && !st?.cooking && /2 of 4/.test(out[1]) && /holds 2 of 4/.test(potLine()), `two ingredients in, not cooking yet: "${out[1]}" (snapshot "${potLine()}")`);
      let r = await tool(s, 'cook', { item: 'log', cooker: 'crock pot' });
      let i = await inv(x);
      x.check(/does not take/.test(r) && i.log === 1, `a log is refused and stays in the bag: "${r}"`);
      r = await tool(s, 'pick', { target: 'crock pot' });
      x.check(/nothing ready/.test(r), `pick on a pot that is not done: "${r}"`);
      out.push(await tool(s, 'cook', { item: 'berries', cooker: 'crock pot' }));
      out.push(await tool(s, 'cook', { item: 'berries', cooker: 'crock pot' }));
      st = await stew();
      x.check(st?.cooking === true && /cooking now/.test(out[3]), `the fourth ingredient starts the pot: "${out[3]}" (${JSON.stringify(st)})`);
      await settle();
      r = await tool(s, 'cook', { item: 'berries', cooker: 'crock pot' });
      i = await inv(x);
      x.check(/already cooking/.test(r) && i.berries === 3, `a pot that is cooking takes no more: "${r}" (snapshot "${potLine()}")`);
      // Finish the dish now (a real pot takes 40 s).
      x.c.con('Master', `local p=Ents[${pot?.guid}]; if p.components.stewer:IsCooking() then p.components.stewer:LongUpdate(200) end`);
      await sleep(2500);
      st = await stew();
      x.check(/ready: meatballs/.test(potLine()), `the finished pot reads as ready: "${potLine()}"`);
      const errs = x.c.errors.length;
      r = await tool(s, 'pick', { target: 'crock pot' });
      i = await inv(x);
      x.check(i.meatballs === 1 && /collected meatballs/.test(r) && x.c.errors.length === errs, `collect the dish (${st?.product}): "${r}" (bag meatballs ${i.meatballs ?? 0})`);
      // The other way round: fill it with store(), then one cook() starts it.
      r = await tool(s, 'store', { container: 'crock pot', item: 'berries', count: 3 });
      const r2 = await tool(s, 'store', { container: 'cookpot', item: 'meat', count: 1 });
      await settle();
      const r3 = await tool(s, 'cook', { item: 'meatballs', cooker: 'crock pot' });
      st = await stew();
      i = await inv(x);
      x.check(st?.cooking === true && i.meatballs === 1, `a pot filled with store() starts on cook(): "${r}" / "${r2}" / "${r3}"`);
      // With no fire around, a bare cook() points at the pot.
      x.c.con('Master', `Ents[${pot?.guid}]:Remove()`);
      await put(x, 'cookpot', -4, 0);
      await settle();
      r = await tool(s, 'cook', { item: 'meatballs' });
      x.check(/crock pot/.test(r), `cook() with only a pot nearby says how to use it: "${r}"`);
      await finish(x);
    },
  },
  {
    id: 'chest-edge', title: 'chests: what she lacks, more than she has, an ice box, a burnt chest',
    async run(x) {
      const s = await stage(x);
      const chest = await put(x, 'treasurechest', 3, 0);
      const ice = await put(x, 'icebox', -3, 0);
      await give(x, 'log', 3);
      await give(x, 'meat', 2);
      await settle();
      let r = await tool(s, 'store', { container: 'chest', item: 'rocks', count: 2 });
      x.check(/no rocks/.test(r), `store what she does not have: "${r}"`);
      r = await tool(s, 'store', { container: 'chest', item: 'log', count: 10 });
      let box = await x.c.ask('Master', 'contents', `SW.contents(${chest?.guid})`, 3000);
      x.check(box?.log === 3 && /3/.test(r), `store 10 of 3 logs moves 3 and says 3: "${r}"`);
      r = await tool(s, 'take', { container: 'chest', item: 'log', count: 40 });
      let i = await inv(x);
      x.check(i.log === 3 && /3/.test(r), `take 40 of 3: "${r}"`);
      r = await tool(s, 'store', { container: 'ice box', item: 'meat', count: 2 });
      box = await x.c.ask('Master', 'contents', `SW.contents(${ice?.guid})`, 3000);
      x.check(box?.meat === 2, `store meat in the ice box by its name: "${r}" (${JSON.stringify(box)})`);
      r = await tool(s, 'store', { container: 'icebox', item: 'log', count: 1 });
      box = await x.c.ask('Master', 'contents', `SW.contents(${ice?.guid})`, 3000);
      i = await inv(x);
      x.check(!box?.log && i.log === 3 && /does not take log/.test(r), `an ice box refuses logs and says so: "${r}" (bag logs ${i.log ?? 0})`);
      r = await tool(s, 'take', { container: 'chest', item: 'meat', count: 1 });
      x.check(/no meat/.test(r), `take what the chest lacks: "${r}"`);
      // A chest someone has open.
      x.c.con('Master', `local p=SW.find("${HOST}"); Ents[${chest?.guid}].components.container:Open(p)`);
      await sleep(500);
      r = await tool(s, 'store', { container: 'chest', item: 'log', count: 1 });
      box = await x.c.ask('Master', 'contents', `SW.contents(${chest?.guid})`, 3000);
      x.notes.push(`store while the host has the chest open: "${r}" (chest ${JSON.stringify(box)})`);
      x.c.con('Master', `local p=SW.find("${HOST}"); Ents[${chest?.guid}].components.container:Close(p)`);
      // Burnt: the container is gone.
      x.c.con('Master', `local c=Ents[${chest?.guid}]; c.components.burnable:Ignite(true); c.components.burnable.onburnt(c)`);
      await settle();
      r = await tool(s, 'store', { container: 'chest', item: 'log', count: 1 });
      i = await inv(x);
      x.check(!/^stored/.test(r) && i.log >= 2, `a burnt chest takes nothing: "${r}" (bag logs ${i.log ?? 0})`);
      await finish(x);
    },
  },
  {
    id: 'hunt-moving', title: 'hunting things that leave: a rabbit to its hole, a bird into the sky',
    async run(x) {
      const s = await stage(x);
      await give(x, 'spear');
      const hole = await put(x, 'rabbithole', 9, 0);
      await sleep(500);
      // The hole's own rabbit, out and near her; it runs home when chased.
      const rb = await q(x, `local h=Ents[${hole?.guid}]; local r=h.components.spawner ~= nil and h.components.spawner:ReleaseChild() or nil; if r == nil then r=SpawnPrefab("rabbit"); r.Transform:SetPosition(h.Transform:GetWorldPosition()) end; r.entity:SetCanSleep(false); r.sw_spawned=true; return {guid=r.GUID}`);
      await settle();
      await x.c.ask('Master', 'q0', `for _,v in pairs(Ents) do if v.prefab=="rabbit" and v.GUID ~= ${rb?.guid} then v:Remove() end end SW.out("q0", {})`, 3000);
      await settle();
      let r = await tool(s, 'attack', { target: s.rt.link.handles.handleFor(rb?.guid) }, 40_000);
      let alive = await q(x, `local r=Ents[${rb?.guid}]; return {exists=r ~= nil, valid=r ~= nil and r:IsValid(), dead=r ~= nil and r.components.health:IsDead(), limbo=r ~= nil and r:IsInLimbo()}`);
      const killed = /^killed/.test(r);
      const reallyDead = !alive?.exists || alive?.dead;
      x.check(killed === !!reallyDead, `attack(rabbit) reports the truth: "${r}" (rabbit ${JSON.stringify(alive)})`);
      const bird = await put(x, 'crow', 6, 3);
      await settle();
      const before = await x.c.ask('Master', 'ground', 'SW.ground(14)', 3000);
      r = await tool(s, 'attack', { target: s.rt.link.handles.handleFor(bird?.guid) }, 40_000);
      alive = await q(x, `local r=Ents[${bird?.guid}]; return {exists=r ~= nil}`);
      const g = await x.c.ask('Master', 'ground', 'SW.ground(14)', 3000);
      const gotBird = (g?.feather_crow ?? 0) > (before?.feather_crow ?? 0) || (g?.smallmeat ?? 0) > (before?.smallmeat ?? 0);
      x.check(!/^killed/.test(r) || gotBird, `attack(crow) does not say killed when the bird flew off: "${r}" (drops ${JSON.stringify(g)})`);
      // The same without luck: the target leaves the world alive mid-fight
      // (what a bird flying off or a mole digging in does to the entity).
      const pig = await put(x, 'pigman', 14, 0);
      await settle();
      const fight = tool(s, 'attack', { target: s.rt.link.handles.handleFor(pig?.guid) }, 40_000);
      await sleep(1200);
      x.c.con('Master', `local e=Ents[${pig?.guid}]; if e ~= nil then e:Remove() end`);
      r = await fight;
      x.check(/got away/.test(r) && !/^killed/.test(r), `a target that leaves alive is not reported killed: "${r}"`);
      await finish(x);
    },
  },
  {
    id: 'sleep', title: 'a tent at night with no light, a bedroll by day, Wickerbottom',
    async run(x) {
      let s = await stage(x);
      const tent = await put(x, 'tent', 3, 0);
      phase(x, 'night');
      // No torch makings: only the tent keeps Charlie off her.
      await sleep(1500);
      let r = await tool(s, 'sleep', {}, 20_000);
      const trace: string[] = [];
      for (let k = 0; k < 12; k++) {
        await sleep(1000);
        const t = await q(x, 'local b=SW.body(); return {sg=b.sg.currentstate.name, inv=b.components.health:IsInvincible(), ba=b.bufferedaction ~= nil and b.bufferedaction.action.id or nil}');
        const line = `${t?.sg}${t?.inv ? '' : '!'}${t?.ba ? `/${t.ba}` : ''}`;
        if (trace[trace.length - 1] !== line) trace.push(line);
      }
      x.notes.push(`tent trace: ${trace.join(' > ')}`);
      let st = await x.state('Master');
      const deaths = s.modEvents.filter((e) => e.kind === 'death').length;
      const hits = s.modEvents.filter((e) => e.kind === 'attacked').length;
      x.check(/tent|bedroll/.test(String(st?.body?.sg)) && deaths === 0 && hits === 0, `sleeps through the dark in a tent: "${r}" (state ${st?.body?.sg}, hits ${hits}, deaths ${deaths}, tent ${tent?.guid ? 'ok' : 'none'})`);
      // With a torch in the bag the light habit must leave her asleep too.
      await give(x, 'torch');
      await sleep(8000);
      st = await x.state('Master');
      x.check(/tent|bedroll/.test(String(st?.body?.sg)), `stays asleep with a torch in the bag (state ${st?.body?.sg})`);
      // An order gets her up.
      const here = st?.body;
      // Away from the tent, which stands at +3 on x.
      const going = tool(s, 'goTo', { x: here.x - 5, z: here.z }, 20_000);
      const wtrace: string[] = [];
      for (let k = 0; k < 8; k++) {
        await sleep(700);
        const t = await q(x, 'local b=SW.body(); local l=b.components.locomotor; local x,_,z=b.Transform:GetWorldPosition(); return {sg=b.sg.currentstate.name, cmd=b.sei.cmd and b.sei.cmd.kind, dest=l.dest ~= nil, bag=b.sleepingbag ~= nil, x=math.floor(x), z=math.floor(z), ba=b.bufferedaction ~= nil and b.bufferedaction.action.id or nil, vis=b.entity:IsVisible()}');
        const line = `${t?.sg}/${t?.cmd}/${t?.dest ? 'dest' : 'nodest'}${t?.bag ? '/bag' : ''}${t?.ba ? `/${t.ba}` : ''}${t?.vis ? '' : '/hidden'}@${t?.x},${t?.z}`;
        if (wtrace[wtrace.length - 1] !== line) wtrace.push(line);
      }
      r = await going;
      x.notes.push(`wake trace from ${Math.floor(here.x)},${Math.floor(here.z)}: ${wtrace.join(' > ')}`);
      x.check(/arrived/.test(r), `a command wakes her and runs: "${r}"`);
      r = await tool(s, 'sleep', {}, 20_000);
      await sleep(3000);
      st = await x.state('Master');
      x.check(/tent|bedroll/.test(String(st?.body?.sg)) && /asleep/.test(r), `back to bed: "${r}" (state ${st?.body?.sg})`);
      phase(x, 'day');
      await sleep(4000);
      st = await x.state('Master');
      x.check(!/tent|bedroll/.test(String(st?.body?.sg)), `wakes at daybreak (state ${st?.body?.sg})`);
      r = await tool(s, 'sleep', {}, 20_000);
      x.check(/it is day/.test(r), `sleep by day says why not: "${r}"`);
      // A straw roll in the bag, no tent: the day-2 way to sleep.
      x.c.con('Master', `local t=Ents[${tent?.guid}]; if t ~= nil then t:Remove() end`);
      await give(x, 'bedroll_straw');
      await give(x, 'bedroll_straw');
      phase(x, 'night');
      await sleep(1500);
      r = await tool(s, 'sleep', {}, 20_000);
      await sleep(5000);
      st = await x.state('Master');
      const hits2 = s.modEvents.filter((e) => e.kind === 'attacked').length;
      x.check(/asleep in the bedroll_straw/.test(r) && /bedroll/.test(String(st?.body?.sg)) && hits2 === hits, `sleeps in a straw roll from her bag: "${r}" (state ${st?.body?.sg}, hits ${hits2})`);
      x.check(/ASLEEP/.test(snap(s)) && !/IN THE DARK/.test(snap(s)), `the snapshot says she is asleep, not "in the dark"`);
      x.c.con('Master', 'SW.body().components.hunger:SetPercent(0.1)');
      phase(x, 'day');
      await sleep(3000);
      phase(x, 'night');
      await sleep(1500);
      r = await tool(s, 'sleep', {}, 20_000);
      x.check(/too hungry/.test(r), `starving, sleep says why not: "${r}"`);
      phase(x, 'day');
      await finish(x);
      s = await stage(x, { prefab: 'wickerbottom' });
      await put(x, 'tent', 3, 0);
      phase(x, 'night');
      await give(x, 'torch');
      await sleep(1500);
      r = await tool(s, 'sleep', {}, 20_000);
      x.check(/never sleeps/.test(r), `Wickerbottom cannot sleep and the result says so: "${r}"`);
      phase(x, 'day');
      await finish(x);
    },
  },

  {
    id: 'build-place', title: 'building: a taken spot, a far spot, wall items, names the model uses',
    async run(x) {
      const s = await stage(x);
      await give(x, 'log', 8);
      await give(x, 'rocks', 40);
      const here = (await x.state('Master'))?.body;
      await put(x, 'treasurechest', 3, 0);
      await settle();
      let r = await tool(s, 'build', { recipe: 'fire pit', x: here.x + 3, z: here.z });
      let pits = await q(x, 'local b=SW.body(); local x,y,z=b.Transform:GetWorldPosition(); local o={}; for _,f in ipairs(TheSim:FindEntities(x,0,z,40,{"campfire"})) do if f.prefab=="firepit" then local fx,_,fz=f.Transform:GetWorldPosition(); o[#o+1]={x=fx,z=fz} end end; return {pits=o}');
      const p1 = pits?.pits?.[0];
      x.check(p1 && Math.hypot(p1.x - (here.x + 3), p1.z - here.z) > 0.9, `fire pit asked for on top of a chest lands beside it: "${r}" (${p1 ? `${Math.hypot(p1.x - (here.x + 3), p1.z - here.z).toFixed(1)}m from the asked spot` : 'none built'})`);
      r = await tool(s, 'build', { recipe: 'firepit', x: here.x + 22, z: here.z + 4 }, 60_000);
      pits = await q(x, 'local b=SW.body(); local x,y,z=b.Transform:GetWorldPosition(); local o={}; for _,f in ipairs(TheSim:FindEntities(x,0,z,60,{"campfire"})) do if f.prefab=="firepit" then local fx,_,fz=f.Transform:GetWorldPosition(); o[#o+1]={x=fx,z=fz} end end; return {pits=o}');
      const far = (pits?.pits ?? []).map((p: any) => Math.hypot(p.x - (here.x + 22), p.z - (here.z + 4))).sort((a: number, b: number) => a - b)[0];
      x.check(/^built/.test(r) ? far < 2 : true, `fire pit 22m away is built where asked, or the result says it was not: "${r}" (nearest pit to the asked spot ${far?.toFixed(1)}m)`);
      await put(x, 'researchlab2', -3, 3);
      await give(x, 'cutgrass', 8);
      await give(x, 'twigs', 4);
      await settle();
      r = await tool(s, 'craft', { recipe: 'wall' });
      let i = await inv(x);
      x.check(i.wall_hay_item === 4 && /place|item|deploy|inventory/i.test(r), `craft(wall) says it made wall pieces to carry, not a wall: "${r}" (bag ${i.wall_hay_item ?? 0})`);
      for (const [name, prefab, mats] of [['thermal stone', 'heatrock', { rocks: 10, pickaxe: 1, flint: 3 }], ['healing salve', 'healingsalve', { ash: 2, rocks: 1, spidergland: 1 }], ['telltale heart', 'reviver', { cutgrass: 3, spidergland: 1 }], ['straw roll', 'bedroll_straw', { cutgrass: 6, rope: 1 }], ['Science Machine', 'researchlab', { goldnugget: 1, log: 4, rocks: 4 }]] as const) {
        for (const [m, n] of Object.entries(mats)) await give(x, m, n as number);
        await settle();
        r = await tool(s, name === 'Science Machine' ? 'build' : 'craft', { recipe: name });
        x.check(/^built/.test(r), `"${name}" is understood as ${prefab}: "${r}"`);
      }
      r = await tool(s, 'craft', { recipe: 'lightsaber' });
      x.check(/no such recipe/.test(r), `an unknown recipe: "${r}"`);
      await finish(x);
    },
  },
  {
    id: 'rain-tools', title: 'soaked: the axe slips out of her hands mid-chop',
    async run(x) {
      const s = await stage(x);
      await give(x, 'axe');
      for (let k = 0; k < 4; k++) await put(x, 'evergreen_tall', 5 + 3 * k, 2);
      x.c.con('Master', 'local b=SW.body(); b.components.moisture:SetPercent(1); b.components.moisture.GetMoistureRate=function() return 0 end');
      await settle();
      const out: string[] = [];
      let slipped = false;
      for (let k = 0; k < 4 && !slipped; k++) {
        const r = await tool(s, 'gather', { item: 'log', count: 6 }, 100_000);
        out.push(r);
        const i = await inv(x);
        const g = await x.c.ask('Master', 'ground', 'SW.ground(30)', 3000);
        slipped = !i.axe && (g?.axe ?? 0) > 0;
        if (slipped) x.check(/slip|wet|ground|dropped|pick/i.test(r), `the axe slipped out of her wet hands; the result says where it went: "${r}" (axe on the ground ${g?.axe})`);
        if ((i.log ?? 0) >= 6 && !slipped) x.c.con('Master', 'local b=SW.body(); for _,it in pairs(b.components.inventory:FindItems(function(i) return i.prefab=="log" end)) do it:Remove() end');
      }
      if (!slipped) x.notes.push(`no slip in ${out.length} gathers: ${JSON.stringify(out)}`);
      await finish(x);
    },
  },
  {
    id: 'tool-on-ground', title: 'her axe lies on the ground (a wet tool slips): chopping picks it up instead of asking for a new one',
    async run(x) {
      const s = await stage(x);
      await put(x, 'evergreen_tall', 6, 0);
      await put(x, 'axe', 2, 2);
      await settle();
      let r = await tool(s, 'chop', { target: 'evergreen' }, 60_000);
      let i = await inv(x);
      const hand = await q(x, 'local h=SW.body().components.inventory:GetEquippedItem(EQUIPSLOTS.HANDS); return {p=h and h.prefab or nil}');
      x.check(/chop done/.test(r) && hand?.p === 'axe', `chop with the axe at her feet: "${r}" (holding ${hand?.p})`);
      x.c.con('Master', 'local b=SW.body(); local h=b.components.inventory:GetEquippedItem(EQUIPSLOTS.HANDS); if h ~= nil then b.components.inventory:DropItem(h) end');
      await put(x, 'evergreen_tall', -6, 0);
      await settle();
      r = await tool(s, 'gather', { item: 'log', count: 4 }, 90_000);
      i = await inv(x);
      x.check((i.log ?? 0) >= 4, `gather logs with the axe dropped beside her: "${r}" (logs ${i.log ?? 0})`);
      await finish(x);
    },
  },
  {
    id: 'night-mid-task', title: 'night falls while she chops: torch out, no hit from the dark, a result that says why she stopped',
    async run(x) {
      const s = await stage(x);
      await give(x, 'axe');
      await give(x, 'cutgrass', 2);
      await give(x, 'twigs', 2);
      for (let k = 0; k < 6; k++) await put(x, 'evergreen_tall', 6 + 3 * (k % 3), -3 + 5 * Math.floor(k / 3));
      await settle();
      const job = tool(s, 'gather', { item: 'log', count: 20 }, 100_000);
      await sleep(6000);
      phase(x, 'dusk');
      await sleep(4000);
      phase(x, 'night');
      const r = await job;
      await sleep(3000);
      const st = await x.state('Master');
      const hand = await q(x, 'local h=SW.body().components.inventory:GetEquippedItem(EQUIPSLOTS.HANDS); return {p=h and h.prefab or nil}');
      const hits = s.modEvents.filter((e) => e.kind === 'attacked').length;
      x.check(hits === 0 && hand?.p === 'torch', `no hit from the dark, torch in hand (hits ${hits}, holding ${hand?.p}, light ${st?.body?.light?.toFixed?.(2)})`);
      x.check(/dark|night|torch/i.test(r), `the gather result says night stopped it: "${r}"`);
      phase(x, 'day');
      await finish(x);
    },
  },
  {
    id: 'hounds-mid-task', title: 'two hounds arrive mid-gather: the gather ends on time, with the item or with the fight named',
    async run(x) {
      const s = await stage(x);
      await give(x, 'spear');
      await give(x, 'armorwood');
      await put(x, 'sapling', 16, 2);
      await settle();
      x.c.con('Master', 'local h=SW.body().components.health; h:SetMaxHealth(5000); h:SetPercent(1)');
      // Hounds she cannot finish in time: the fight outlasts the gather's own deadline (35 s for one item).
      x.c.con('Master', 'for k=1,2 do local h=SW.put("hound", -4, k*2); h.components.health:SetMaxHealth(20000); h.components.combat:SetTarget(SW.body()); if k == 1 then SW.body().components.combat:SetTarget(h) end end');
      await sleep(600);
      const t = Date.now();
      const r = await tool(s, 'gather', { item: 'twigs', count: 1 }, 110_000);
      const secs = Math.round((Date.now() - t) / 1000);
      const i = await inv(x);
      const hand = await q(x, 'local b=SW.body(); local h=b.components.inventory:GetEquippedItem(EQUIPSLOTS.HANDS); return {p=h and h.prefab or nil, t=b.components.combat.target ~= nil and b.components.combat.target.prefab or nil}');
      x.notes.push(`gather with hounds on her: "${r}" in ${secs}s, twigs ${i.twigs ?? 0}, holding ${hand?.p}, fighting ${hand?.t}`);
      x.check(secs < 60, `the gather does not hang past its deadline (${secs}s)`);
      // She usually grabs the twig between swings; when the fight does eat the time, the result must name it.
      x.check((i.twigs ?? 0) >= 1 || /fight with hound/.test(r), `the gather finishes, or says the fight cut it short: "${r}"`);
      x.c.con('Master', 'local b=SW.body(); for _,e in pairs(Ents) do if e.prefab == "hound" then e:Remove() end end');
      await finish(x);
    },
  },
  ...gauntlet('giants', 'giants on her, one at a time: no Lua error, she still answers', ['bearger', 'moose', 'dragonfly', 'antlion', 'beequeen', 'klaus', 'toadstool', 'minotaur', 'spiderqueen', 'leif', 'warg', 'eyeofterror', 'stalker', 'daywalker', 'crabking', 'malbatross'], 1, 9000),
  ...gauntlet('mobs', 'mobs with special attacks on her', ['frog', 'mosquito', 'tentacle', 'ghost', 'krampus', 'slurper', 'bat', 'worm', 'monkey', 'walrus', 'little_walrus', 'spider_spitter', 'spider_dropper', 'spider_hider', 'spider_healer', 'spider_moon', 'tallbird', 'merm', 'pigguard', 'bunnyman', 'beefalo', 'lightninggoat', 'catcoon', 'killerbee', 'beeguard', 'firehound', 'icehound', 'mutatedhound', 'knight', 'bishop', 'rook', 'penguin', 'buzzard', 'mole', 'slurtle', 'snurtle', 'rocky', 'lavae', 'squid', 'cookiecutter', 'gnarwail', 'shark', 'gestalt', 'crawlinghorror', 'terrorbeak', 'nightmarebeak', 'crawlingnightmare', 'birchnutdrake', 'deciduoustree', 'lureplant', 'eyeplant', 'mushgnome', 'fruitfly', 'lordfruitfly', 'grassgator', 'powder_monkey', 'prime_mate', 'molebat', 'spat', 'deer_red', 'deer_blue', 'perd', 'koalefant_summer', 'shadow_knight', 'shadow_bishop', 'shadow_rook', 'bird_mutant', 'bird_mutant_spitter', 'mutated_penguin', 'moonpig', 'pigman', 'werepig_placeholder'], 4, 7000),
  {
    id: 'world-events', title: 'lightning, a meteor, a sinkhole, fire under her, a full moon with pigs, Krampus, an earthquake',
    async run(x) {
      const s = await stage(x);
      x.c.con('Master', 'SW.body().components.health:SetMinHealth(1)');
      const at = 'local b=SW.body(); local x,y,z=b.Transform:GetWorldPosition();';
      const steps: [string, string, number][] = [
        ['lightning strike', `${at} TheWorld:PushEvent("ms_sendlightningstrike", Vector3(x,0,z)); local l=SpawnPrefab("lightning"); l.Transform:SetPosition(x,0,z); b:PushEvent("lightningstrike")`, 3000],
        ['meteor', `${at} local m=SpawnPrefab("shadowmeteor"); m.Transform:SetPosition(x,0,z); m:SetSize("large", 1)`, 5000],
        ['sinkhole', `${at} local h=SpawnPrefab("antlion_sinkhole"); h.Transform:SetPosition(x,0,z); h:PushEvent("startcollapse")`, 7000],
        ['antlion targets players', `if TheWorld.components.sinkholespawner ~= nil then TheWorld.components.sinkholespawner:StartSinkholes() end`, 6000],
        ['fire at her feet', `${at} local f=SpawnPrefab("houndfire"); f.Transform:SetPosition(x,0,z); b.components.burnable:Ignite(true)`, 6000],
        ['freeze', `local b=SW.body(); if b.components.freezable ~= nil then b.components.freezable:Freeze(3) end`, 5000],
        ['knocked out (sleep dart)', `local b=SW.body(); b:PushEvent("knockedout")`, 6000],
        ['grogginess', `local b=SW.body(); if b.components.grogginess ~= nil then b.components.grogginess:AddGrogginess(5, 4) end`, 6000],
        ['pinned by goo', `local b=SW.body(); if b.components.pinnable ~= nil then b.components.pinnable:Stick() end`, 5000],
        ['full moon night, a pig beside her', `${at} TheWorld:PushEvent("ms_setmoonphase", {moonphase="full", iswaxing=false}); TheWorld:PushEvent("ms_setphase","night"); local p=SW.put("pigman", 3, 0)`, 9000],
        ['day again', `TheWorld:PushEvent("ms_setmoonphase", {moonphase="new", iswaxing=true}); TheWorld:PushEvent("ms_setphase","day")`, 2000],
        ['earthquake', `local b=SW.body(); if TheWorld.components.quaker ~= nil then TheWorld:PushEvent("ms_miniquake", {rad=6, num=12, duration=3, target=b}) else TheWorld:PushEvent("ms_forcequake") end`, 6000],
        ['wet and struck dry', `local b=SW.body(); b.components.moisture:SetPercent(1)`, 2000],
        ['sanity zero', `local b=SW.body(); b.components.sanity:SetPercent(0)`, 8000],
        ['teleported by a staff', `local b=SW.body(); local st=SpawnPrefab("telestaff"); st.components.spellcaster:CastSpell(b)`, 6000],
        ['shrunk hunger (starving tick)', `local b=SW.body(); b.components.hunger:SetPercent(0)`, 5000],
      ];
      for (const [name, code, wait] of steps) {
        const before = x.c.errors.length;
        x.c.con('Master', code);
        await sleep(wait);
        const errs = x.c.errors.slice(before);
        const st = await x.state('Master');
        x.check(errs.length === 0 && st?.body && !st.body.dead, `${name}: ${errs.length ? `LUA ${errs[0].line.slice(0, 160)}` : `ok (state ${st?.body?.sg}, hp ${Math.round(st?.body?.hp ?? -1)})`}`);
        x.c.con('Master', 'local b=SW.body(); if b ~= nil then b.components.health:SetPercent(1); b.components.hunger:SetPercent(1) end');
      }
      x.c.con('Master', 'SW.clear(30)');
      await settle();
      const r = await tool(s, 'goTo', { x: (await x.state('Master'))?.body?.x + 3, z: (await x.state('Master'))?.body?.z }, 20_000);
      x.check(/arrived/.test(r), `she still takes orders afterwards: "${r}"`);
      await finish(x);
    },
  },
  {
    id: 'sleep-dismiss', title: 'dismissed, or taken down the stairs, while asleep: the tent is free again',
    async run(x) {
      const bedState = (guid: number, shard: 'Master' | 'Caves' = 'Master') => q(x, `local t=Ents[${guid}]; if t == nil then return {gone=true} end; local sb=t.components.sleepingbag; return {has=t:HasTag([[hassleeper]]), sleeper=sb ~= nil and sb.sleeper ~= nil, uses=t.components.finiteuses ~= nil and t.components.finiteuses:GetUses() or nil}`, shard);
      // 1. Dismissed in bed.
      let s = await stage(x);
      let tent = await put(x, 'tent', 3, 0);
      phase(x, 'night');
      await sleep(1500);
      let r = await tool(s, 'sleep', {}, 20_000);
      await sleep(2000);
      let b = await bedState(tent?.guid);
      x.check(/asleep in the tent/.test(r) && b?.has === true, `asleep, tent taken: "${r}" (${JSON.stringify(b)})`);
      await x.endSession();
      await sleep(1500);
      b = await bedState(tent?.guid);
      x.check(b?.has === false && b?.sleeper === false, `after the dismiss the tent is free (${JSON.stringify(b)})`);
      // Fire on the tent wakes its sleeper: with a stale one this threw.
      x.c.con('Master', `local t=Ents[${tent?.guid}]; if t ~= nil and t.components.burnable ~= nil then t.components.burnable:Ignite() end`);
      await sleep(1500);
      x.c.con('Master', 'SW.clear(28)');
      phase(x, 'day');
      // 2. The host takes the stairs while she sleeps beside them.
      s = await x.summon();
      x.c.con('Master', `SW.toPortal("${HOST}","${CAVES_ID}")`);
      await sleep(800);
      r = await tool(s, 'come', {}, 30_000);
      tent = await put(x, 'tent', 3, 0);
      phase(x, 'night');
      await sleep(1500);
      r = await tool(s, 'sleep', {}, 20_000);
      await sleep(2000);
      b = await bedState(tent?.guid);
      x.check(/asleep in the tent/.test(r) && b?.has === true, `asleep by the stairs: "${r}" (${JSON.stringify(b)})`);
      const t = Date.now();
      x.c.con('Master', `SW.migrate("${HOST}","${CAVES_ID}")`);
      const gone = await s.waitMod('despawned', 10_000, (e: any) => !!e.migrate, t);
      await sleep(1500);
      b = await bedState(tent?.guid);
      x.check(gone && b?.has === false && b?.sleeper === false, `she left with the host and the tent is free (despawned ${!!gone}, ${JSON.stringify(b)})`);
      await sleep(6000);
      x.c.con('Caves', `SW.arrive("${HOST}","Steve","1")`);
      const sp = await s.waitMod('spawned', 15_000, undefined, t);
      const c = await x.state('Caves');
      x.check(sp && c?.bodies === 1 && !/tent|bedroll/.test(String(c?.body?.sg)), `a new body in the caves, awake (${c?.bodies}, state ${c?.body?.sg})`);
      // Back up, so the next scenario finds the host on the surface.
      const t2 = Date.now();
      x.c.con('Caves', `SW.migrate("${HOST}","1")`);
      await s.waitMod('despawned', 10_000, (e: any) => !!e.migrate, t2);
      await sleep(5000);
      x.c.con('Master', `SW.arrive("${HOST}","Steve","${CAVES_ID}")`);
      const sp2 = await s.waitMod('spawned', 15_000, undefined, t2);
      x.check(sp2, 'back on the surface');
      phase(x, 'day');
      await finish(x);
    },
  },
  {
    id: 'give-worn', title: 'give what she only wears: the axe in her hand, a lit torch, the backpack on her back',
    async run(x) {
      const s = await stage(x);
      const hostHas = async (p: string) => (await q(x, `local p=SW.find("${HOST}"); local n=select(2, p.components.inventory:Has("${p}", 1)); for _,it in pairs(p.components.inventory.equipslots) do if it.prefab == "${p}" then n=n+1 end end; return {n=n}`))?.n ?? 0;
      for (const p of ['axe', 'torch', 'backpack']) {
        const before = await hostHas(p);
        x.c.con('Master', `local b=SW.body(); local it=SpawnPrefab("${p}"); b.components.inventory:Equip(it)`);
        await settle();
        const r = await tool(s, 'give', { item: p });
        await sleep(500);
        const after = await hostHas(p);
        x.check(/^gave 1/.test(r) && after === before + 1, `gives the ${p} she wears: "${r}" (host ${before} -> ${after})`);
      }
      // The host wears a backpack now: a second one cannot be worn or bagged.
      x.c.con('Master', 'SW.body().components.inventory:Equip(SpawnPrefab("backpack"))');
      await settle();
      const r2 = await tool(s, 'give', { item: 'backpack' });
      x.check(/on the ground at their feet/.test(r2) && !/inventory is full/.test(r2), `a second backpack is laid down, and the result says so: "${r2}"`);
      // One in the hand and one in the bag: the loose one goes, the worn one stays.
      x.c.con('Master', 'local b=SW.body(); b.components.inventory:Equip(SpawnPrefab("spear")); b.components.inventory:GiveItem(SpawnPrefab("spear"))');
      await settle();
      const r = await tool(s, 'give', { item: 'spear' });
      const hand = await q(x, 'local h=SW.body().components.inventory:GetEquippedItem(EQUIPSLOTS.HANDS); return {p=h and h.prefab or nil}');
      x.check(/^gave 1/.test(r) && hand?.p === 'spear', `with a spare in the bag she keeps the one in her hand: "${r}" (holding ${hand?.p})`);
      await finish(x);
    },
  },
  {
    id: 'despawn-throws', title: 'something listening for her removal throws: she is still removed, and the next summon works',
    async run(x) {
      await stage(x);
      // What a boss that left the world mid-fight leaves behind: a handler on
      // her "onremove" that errors (seen from the giants scenario).
      x.c.con('Master', 'local b=SW.body(); local e=CreateEntity(); e:ListenForEvent("onremove", function() error("sweep: onremove handler throws") end, b)');
      await sleep(300);
      await x.endSession();
      await sleep(1500);
      const st = await x.state('Master');
      // A removal stopped half way leaves no body in the entity list but can
      // leave one in the player list; ask with the error captured.
      const left = await q(x, 'local ok,r=pcall(function() local n=0; for _,p in ipairs(AllPlayers) do if p:HasTag([[sei_companion]]) then n=n+1 end end; return n end); return {ok=ok, n=ok and r or nil, err=(not ok) and tostring(r) or nil, players=#AllPlayers}', 'Master', 8000);
      x.notes.push(`player-list probe: ${JSON.stringify(left)}`);
      x.check(st?.bodies === 0 && left?.n === 0, `no body left behind (${st?.bodies} in the world, ${left?.n} in the player list)`);
      const s = await x.summon();
      const at = (await x.state('Master'))?.body;
      const r = await tool(s, 'goTo', { x: at.x + 3, z: at.z }, 20_000);
      x.check(/arrived/.test(r), `the next summon takes orders: "${r}"`);
      await finish(x);
    },
  },
  {
    id: 'survivors-kit', title: 'every survivor: what she spawns with, and the rules of that survivor through real verbs',
    async run(x) {
      const kits: string[] = [];
      for (const id of ['wilson', 'willow', 'wolfgang', 'wendy', 'wx78', 'wickerbottom', 'waxwell', 'wigfrid', 'webber', 'winona', 'wortox', 'wormwood', 'warly', 'wurt', 'walter']) {
        x.setPrefab(id);
        const s = await x.summon();
        await sleep(800);
        const st = await x.state('Master');
        const want = await q(x, 'local b=SW.body(); local o={}; for _,p in ipairs(b.starting_inventory or {}) do o[#o+1]=p end; return {kit=o, pets=b.components.petleash ~= nil and b.components.petleash:GetNumPets() or 0, woby=b.woby ~= nil}');
        kits.push(`${id}: has ${JSON.stringify(st?.body?.inv ?? {})} / game kit ${JSON.stringify(want?.kit ?? [])}${id === 'walter' ? ` woby=${want?.woby}` : ''}`);
        if (id === 'wormwood') {
          await tool(s, 'unfollow');
          x.c.con('Master', 'SW.clear(28)');
          await give(x, 'axe');
          for (let k = 0; k < 2; k++) await put(x, 'evergreen_normal', 5 + 3 * k, 0);
          await settle();
          const r = await tool(s, 'gather', { item: 'log', count: 2 }, 60_000);
          const i = await inv(x);
          x.check((i.log ?? 0) >= 2 || /does not chop/.test(r), `Wormwood sent for logs beside two trees is not told "none left nearby": "${r}" (logs ${i.log ?? 0})`);
        }
        if (id === 'wigfrid' || id === 'wurt') {
          await give(x, id === 'wigfrid' ? 'berries' : 'meat');
          await settle();
          const r = await tool(s, 'eat', { item: id === 'wigfrid' ? 'berries' : 'meat' });
          x.check(/not something you can eat|cannot eat|can't eat/.test(r), `${id} told to eat what the survivor refuses: "${r}"`);
        }
        await x.endSession();
      }
      for (const k of kits) x.notes.push(k);
      x.setPrefab('wilson');
      x.c.con('Master', 'SW.clear(28)');
    },
  },
];

/** Mobs set on her a few at a time; she cannot die (min health 1). */
function gauntlet(id: string, title: string, prefabs: string[], per: number, waitMs: number): DeepScenario[] {
  const chunk = 28;
  const out: DeepScenario[] = [];
  for (let c = 0; c * chunk < prefabs.length; c++) {
    const part = prefabs.slice(c * chunk, (c + 1) * chunk);
    out.push({
      id: c === 0 ? id : `${id}-${c + 1}`, title,
      async run(x) {
        const s = await stage(x);
        x.c.con('Master', 'SW.body().components.health:SetMinHealth(1)');
        const bad: string[] = [];
        const missing: string[] = [];
        for (let k = 0; k < part.length; k += per) {
          const group = part.slice(k, k + per);
          const before = x.c.errors.length;
          for (const [n, p] of group.entries()) {
            const e = await x.c.ask('Master', 'put', `local e=SW.put("${p}", ${3 + n}, ${n % 2 === 0 ? 2 : -2}); if e ~= nil and e.components.combat ~= nil then e.components.combat:SetTarget(SW.body()) end`, 3000);
            if (!e?.ok) missing.push(p);
          }
          await sleep(waitMs);
          const errs = x.c.errors.slice(before);
          if (errs.length) bad.push(`${group.join('+')}: ${errs[0].line.slice(0, 200)}`);
          const st = await x.state('Master');
          if (!st?.body) { bad.push(`${group.join('+')}: the body is gone`); break; }
          x.c.con('Master', 'local b=SW.body(); for _,e in pairs(Ents) do local c=e.components ~= nil and e.components.combat or nil; if c ~= nil and c.target == b and e:IsValid() then c:DropTarget() end end');
          x.c.con('Master', 'SW.clear(34); local b=SW.body(); if b ~= nil then b.components.health:SetPercent(1); b.components.hunger:SetPercent(1); b.components.sanity:SetPercent(1); if b.components.burnable ~= nil then b.components.burnable:Extinguish() end end');
          await sleep(400);
        }
        x.check(bad.length === 0, `${part.length - missing.length} kinds attacked her with no Lua error${bad.length ? `; errors: ${bad.join(' | ')}` : ''}`);
        if (missing.length) x.notes.push(`not in this build: ${missing.join(', ')}`);
        await settle();
        const here = (await x.state('Master'))?.body;
        const r = here ? await tool(s, 'goTo', { x: here.x + 3, z: here.z }, 20_000) : 'no body';
        x.check(/arrived|cant_reach/.test(r), `she still takes orders afterwards: "${r}"`);
        await finish(x);
      },
    });
  }
  return out;
}

void waitUntil;
