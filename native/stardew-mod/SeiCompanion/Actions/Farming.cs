using System;
using System.Collections.Generic;
using System.Linq;
using Microsoft.Xna.Framework;
using StardewValley;
using StardewValley.GameData.Crops;
using StardewValley.TerrainFeatures;
using SeiCompanion.Body;
using SObject = StardewValley.Object;

namespace SeiCompanion.Actions
{
    /// <summary>plant / harvest. Crop.harvest hands the item to Game1.player and freezes their animation, so harvesting is re-implemented here for the shadow.</summary>
    public static class Farming
    {
        public static bool IsSeed(Item item)
        {
            if (!(item is SObject o)) return false;
            if (o.Category == SObject.SeedsCategory || o.Category == SObject.fertilizerCategory) return true;
            string n = (o.Name ?? "").ToLowerInvariant();
            return n.EndsWith("seeds") || n.EndsWith("sapling") || n.EndsWith("starter") || n.EndsWith("bulb") || n.EndsWith("tuber") || n.Contains("bean starter");
        }

        public static IEnumerable<object> Plant(ActionContext ctx)
        {
            SeiBody body = ctx.Body;
            GameLocation loc = body.Npc.currentLocation;
            string query = ctx.Str("seed") ?? ctx.Str("item");
            Item seed = query != null ? body.FindItem(query) : body.Shadow.Items.FirstOrDefault(IsSeed);
            if (seed == null || !IsSeed(seed))
            {
                yield return Result.Fail(query != null ? $"no seeds matching {query} in the inventory" : "no seeds in the inventory; buy some at Pierre's (SeedShop) first");
                yield break;
            }
            bool fertilizer = (seed as SObject)?.Category == SObject.fertilizerCategory;
            int count = Math.Clamp(ctx.Int("count") ?? 1, 1, 20);
            var tiles = new List<Point>();
            Target t = Targets.Resolve(ctx, out _);
            if (t != null && t.HasTile)
                tiles.Add(t.Tile);
            else
                tiles.AddRange(EmptySoilNear(body, count));
            if (tiles.Count == 0)
            {
                yield return Result.Fail("no empty tilled soil nearby; till(x,y) some ground first");
                yield break;
            }
            int planted = 0;
            string seedName = seed.DisplayName;
            foreach (Point tile in tiles)
            {
                if (ctx.Cancelled) yield break;
                if (seed.Stack <= 0) break;
                if (!(loc.terrainFeatures.TryGetValue(new Vector2(tile.X, tile.Y), out TerrainFeature tf) && tf is HoeDirt dirt))
                {
                    if (tiles.Count == 1) { yield return Result.Fail($"{Targets.Fmt(tile)} is not tilled soil; till it first"); yield break; }
                    continue;
                }
                if (!fertilizer && dirt.crop != null)
                {
                    if (tiles.Count == 1) { yield return Result.Fail($"{Targets.Fmt(tile)} already has a crop"); yield break; }
                    continue;
                }
                var walk = new Outcome();
                yield return Movement.WalkTo(ctx, tile, true, walk);
                if (!walk.Ok) { if (tiles.Count == 1) { yield return Result.Fail(walk.Detail); yield break; } continue; }
                body.SyncShadow();
                bool ok;
                string plantError = null;
                try { ok = dirt.plant(seed.ItemId, body.Shadow, fertilizer); }
                catch (Exception ex) { ok = false; plantError = ex.Message; }
                if (plantError != null) { yield return Result.Fail($"planting failed: {plantError}"); yield break; }
                if (!ok)
                {
                    if (!fertilizer && !Crop.IsInSeason(loc, Crop.ResolveSeedId(seed.ItemId, loc)))
                    {
                        yield return Result.Fail($"{seedName} cannot be planted in {Game1.currentSeason} here");
                        yield break;
                    }
                    if (tiles.Count == 1) { yield return Result.Fail($"could not plant {seedName} at {Targets.Fmt(tile)}"); yield break; }
                    continue;
                }
                seed.Stack--;
                if (seed.Stack <= 0)
                {
                    int slot = body.SlotOf(seed);
                    if (slot >= 0) body.Shadow.Items[slot] = null;
                }
                planted++;
                yield return WaitTicks.Ms(250);
                if (planted >= count) break;
            }
            yield return planted > 0
                ? Result.Success(fertilizer ? $"applied {seedName} to {planted} tiles" : $"planted {planted} {seedName}")
                : Result.Fail($"planted nothing; no usable tile for {seedName}");
        }

        public static List<Point> EmptySoilNear(SeiBody body, int max)
        {
            GameLocation loc = body.Npc.currentLocation;
            Vector2 me = body.Npc.Tile;
            return loc.terrainFeatures.Pairs
                .Where(p => p.Value is HoeDirt d && d.crop == null && Vector2.Distance(p.Key, me) <= Tools.ScanRadius)
                .OrderBy(p => Vector2.Distance(p.Key, me))
                .Take(max)
                .Select(p => p.Key.ToPoint())
                .ToList();
        }

        /*********
        ** harvest
        *********/
        public static IEnumerable<object> Harvest(ActionContext ctx)
        {
            SeiBody body = ctx.Body;
            Target t = Targets.Resolve(ctx, out _);
            if (t != null && t.HasTile)
            {
                var o = new Outcome();
                yield return HarvestAt(ctx, t.Tile, o);
                yield return o.Ok ? Result.Success(o.Detail) : Result.Fail(o.Detail);
                yield break;
            }
            // scope "farm" (mod 0.1.3): walk to the Farm and take every ready
            // crop on it, not only those within 20 tiles (see Tools.Water).
            bool farmWide = Tools.FarmScope(ctx);
            if (farmWide)
            {
                var go = new Outcome();
                yield return Tools.ToFarm(ctx, go);
                if (!go.Ok) { yield return Result.Fail(go.Detail); yield break; }
            }
            int reach = farmWide ? Tools.WholeMap : Tools.ScanRadius;
            int limit = Math.Clamp(ctx.Int("count") ?? (farmWide ? 120 : 30), 1, farmWide ? 200 : 60);
            int done = 0;
            var names = new List<string>();
            var skipped = new HashSet<Point>();
            string lastSkip = null;
            for (int i = 0; i < limit + Tools.MaxSkips; i++)
            {
                if (ctx.Cancelled) yield break;
                if (done >= limit) break;
                Point? next = NearestReadyCrop(body, reach, skipped);
                if (next == null) break;
                var o = new Outcome();
                yield return HarvestAt(ctx, next.Value, o);
                if (!o.Ok && o.Detail == BagFull)
                {
                    string got = done > 0 ? $"harvested {done} crops: {string.Join(", ", names.Distinct().Take(4))}; " : "";
                    string full = $"{got}stopped: {BagFull}, the rest is still in the ground (ship() the produce or put things in a chest, then harvest again)";
                    yield return done > 0 ? Result.Success(full) : Result.Fail(full);
                    yield break;
                }
                if (!o.Ok)
                {
                    // An unreachable crop is stepped over; anything else ends the round.
                    if (!Tools.IsWalkFailure(o.Detail) || skipped.Count >= Tools.MaxSkips) { yield return Result.Fail(done > 0 ? $"harvested {done}, then: {o.Detail}" : o.Detail); yield break; }
                    skipped.Add(next.Value);
                    lastSkip = o.Detail;
                    continue;
                }
                done++;
                names.Add(o.Detail);
                ctx.Progress($"harvested {done}");
            }
            // 0.1.4: then cut the dead crops in reach (a season change leaves
            // the whole field dead and unplantable until they are cleared).
            int cleared = 0;
            for (int i = 0; i < limit + Tools.MaxSkips && done + cleared < limit; i++)
            {
                if (ctx.Cancelled) yield break;
                Point? dead = NearestDeadCrop(body, reach, skipped);
                if (dead == null) break;
                var cut = new Outcome();
                yield return HarvestAt(ctx, dead.Value, cut);
                if (!cut.Ok)
                {
                    if (!Tools.IsWalkFailure(cut.Detail) || skipped.Count >= Tools.MaxSkips) break;
                    skipped.Add(dead.Value);
                    lastSkip = cut.Detail;
                    continue;
                }
                cleared++;
                if (cleared % 5 == 0) ctx.Progress($"cleared {cleared} dead crops");
            }
            string where = farmWide ? " on the farm" : " nearby";
            string skips = skipped.Count > 0 ? $"; skipped {skipped.Count} it could not reach ({lastSkip})" : "";
            string deadText = cleared > 0 ? $"cleared {cleared} dead crop{(cleared == 1 ? "" : "s")}{where}" : "";
            if (done > 0)
                yield return Result.Success($"harvested {done} crops: {string.Join(", ", names.Distinct().Take(4))}{(cleared > 0 ? "; " + deadText : "")}{skips}");
            else if (cleared > 0)
                yield return Result.Success($"{deadText}; nothing was ready to harvest{skips}");
            else
                yield return Result.Fail(skipped.Count > 0 ? $"could not reach the ready crops{where}: {lastSkip}" : $"nothing is ready to harvest{where}");
        }

        /// <summary>How a HarvestAt result starts when the tile held a dead crop.</summary>
        public const string ClearedDead = "cleared the dead";

        /// <summary>The nearest dead crop (killed by a season change) within reach, or null.</summary>
        public static Point? NearestDeadCrop(SeiBody body, int reach = Tools.ScanRadius, HashSet<Point> skip = null)
        {
            GameLocation loc = body.Npc.currentLocation;
            Vector2 me = body.Npc.Tile;
            Point? best = null;
            float bestDist = float.MaxValue;
            foreach (KeyValuePair<Vector2, TerrainFeature> pair in loc.terrainFeatures.Pairs)
            {
                if (!(pair.Value is HoeDirt dirt) || dirt.crop == null || !dirt.crop.dead.Value)
                    continue;
                if (skip != null && skip.Contains(pair.Key.ToPoint()))
                    continue;
                float d = Vector2.Distance(pair.Key, me);
                if (d <= reach && d < bestDist) { bestDist = d; best = pair.Key.ToPoint(); }
            }
            return best;
        }

        public static Point? NearestReadyCrop(SeiBody body, int reach = Tools.ScanRadius, HashSet<Point> skip = null)
        {
            GameLocation loc = body.Npc.currentLocation;
            Vector2 me = body.Npc.Tile;
            Point? best = null;
            float bestDist = float.MaxValue;
            foreach (KeyValuePair<Vector2, TerrainFeature> pair in loc.terrainFeatures.Pairs)
            {
                if (!(pair.Value is HoeDirt dirt) || dirt.crop == null || !dirt.readyForHarvest())
                    continue;
                if (skip != null && skip.Contains(pair.Key.ToPoint()))
                    continue;
                float d = Vector2.Distance(pair.Key, me);
                if (d <= reach && d < bestDist) { bestDist = d; best = pair.Key.ToPoint(); }
            }
            return best;
        }

        public static IEnumerable<object> HarvestAt(ActionContext ctx, Point tile, Outcome o)
        {
            SeiBody body = ctx.Body;
            GameLocation loc = body.Npc.currentLocation;
            var v = new Vector2(tile.X, tile.Y);
            if (loc.terrainFeatures.TryGetValue(v, out TerrainFeature tf))
            {
                if (tf is HoeDirt dirt)
                {
                    if (dirt.crop == null) { o.Fail($"no crop at {Targets.Fmt(tile)}"); yield break; }
                    // 0.1.4: a dead crop (out of season) is cut and cleared. It
                    // used to answer "not ready yet", which it never would be,
                    // and nothing could be planted on the tile.
                    if (dirt.crop.dead.Value)
                    {
                        string deadName = CropName(dirt.crop);
                        var toDead = new Outcome();
                        yield return Movement.WalkTo(ctx, tile, true, toDead);
                        if (!toDead.Ok) { o.Fail(toDead.Detail); yield break; }
                        if (dirt.crop != null) dirt.destroyCrop(false);
                        try { loc.playSound("cut", v); } catch { }
                        o.Pass($"{ClearedDead} {deadName} at {Targets.Fmt(tile)}");
                        yield break;
                    }
                    if (!dirt.readyForHarvest()) { o.Fail($"the {CropName(dirt.crop)} at {Targets.Fmt(tile)} is not ready yet"); yield break; }
                    var walk = new Outcome();
                    yield return Movement.WalkTo(ctx, tile, true, walk);
                    if (!walk.Ok) { o.Fail(walk.Detail); yield break; }
                    string result = HarvestCrop(body, dirt, tile, out bool bagFull);
                    if (bagFull) { o.Fail(BagFull); yield break; }
                    if (result == null) { o.Fail("harvest failed"); yield break; }
                    o.Pass(result);
                    yield break;
                }
                if (tf is FruitTree fruitTree)
                {
                    if (fruitTree.fruit.Count == 0) { o.Fail("that fruit tree has no fruit right now"); yield break; }
                    var walk = new Outcome();
                    yield return Movement.WalkTo(ctx, tile, true, walk);
                    if (!walk.Ok) { o.Fail(walk.Detail); yield break; }
                    int n = fruitTree.fruit.Count;
                    string shakeError = null;
                    try { fruitTree.shake(v, false); } catch (Exception ex) { shakeError = ex.Message; }
                    if (shakeError != null) { o.Fail($"could not shake the tree: {shakeError}"); yield break; }
                    yield return WaitTicks.Ms(900);
                    body.CollectDebris(3);
                    o.Pass($"shook {n} fruit down and picked them up");
                    yield break;
                }
            }
            if (loc.objects.TryGetValue(v, out SObject obj))
            {
                if (obj.IsSpawnedObject || obj.isForage())
                {
                    yield return Tools.PickUp(ctx, tile, o);
                    yield break;
                }
                if (obj.bigCraftable.Value && obj.readyForHarvest.Value)
                {
                    var walk = new Outcome();
                    yield return Movement.WalkTo(ctx, tile, true, walk);
                    if (!walk.Ok) { o.Fail(walk.Detail); yield break; }
                    if (EmptyMachine(body, obj, out string taken)) o.Pass(taken);
                    else o.Fail(taken);
                    yield break;
                }
            }
            o.Fail($"nothing harvestable at {Targets.Fmt(tile)}");
        }

        public static string CropName(Crop crop)
        {
            try
            {
                Item item = ItemRegistry.Create(crop.indexOfHarvest.Value, 1, 0, allowNull: true);
                return item?.DisplayName ?? "crop";
            }
            catch { return "crop"; }
        }

        /// <summary>Take a ready crop into the shadow's inventory: one stack per CropData, regrow or destroy, farming XP.</summary>
        /// <summary>The HarvestAt failure for a full bag; the harvest loop stops on it.</summary>
        public const string BagFull = "your bag is full";

        public static string HarvestCrop(SeiBody body, HoeDirt dirt, Point tile, out bool bagFull)
        {
            bagFull = false;
            Crop crop = dirt.crop;
            CropData data = null;
            try { data = crop.GetData(); } catch { }
            int min = Math.Max(1, data?.HarvestMinStack ?? 1);
            int max = Math.Max(min, data?.HarvestMaxStack ?? min);
            int count = Game1.random.Next(min, max + 1);
            if (data != null && data.ExtraHarvestChance > 0 && Game1.random.NextDouble() < data.ExtraHarvestChance) count++;
            Item item;
            try { item = ItemRegistry.Create(crop.indexOfHarvest.Value, count, 0, allowNull: true); }
            catch { item = null; }
            if (item == null) return null;
            // 0.1.3: a full bag leaves the crop in the ground. TakeItem would
            // drop it at the body's feet and the round would still count it.
            if (!body.HasRoomFor(item)) { bagFull = true; return null; }
            string name = item.DisplayName;
            body.TakeItem(item);
            try { body.Shadow.gainExperience(0, 8); } catch { }
            try { body.Npc.currentLocation.playSound("harvest", new Vector2(tile.X, tile.Y)); } catch { }
            int regrow = data?.RegrowDays ?? -1;
            if (regrow > 0)
            {
                crop.fullyGrown.Value = true;
                crop.dayOfCurrentPhase.Value = regrow;
            }
            else
            {
                dirt.destroyCrop(false);
            }
            return count > 1 ? $"{count} {name}" : name;
        }

        /// <summary>
        /// Empty a ready machine (keg, furnace, preserves jar...) the way a
        /// click would, without a menu. True when the product is in the bag;
        /// `detail` is the result line either way.
        ///
        /// 0.1.4: the product is counted into the bag HERE. The game's own
        /// hand-off inside checkForAction is written for the local player; for
        /// any other farmer it may reset the machine without giving anything
        /// and still answer true, which read as "took Wine from the Keg" with
        /// no wine anywhere. Whatever the game did, a product that did not
        /// land in the bag is put there by hand, and a full bag leaves the
        /// machine untouched.
        /// </summary>
        public static bool EmptyMachine(SeiBody body, SObject machine, out string detail)
        {
            SObject held = machine.heldObject.Value;
            if (held == null)
            {
                detail = $"the {machine.DisplayName} has nothing ready";
                return false;
            }
            string name = held.DisplayName;
            if (!body.HasRoomFor(held))
            {
                detail = $"{BagFull}; the {name} stays in the {machine.DisplayName} (ship() or store something first)";
                return false;
            }
            body.SyncShadow();
            int before = Tools.InventoryCount(body);
            try { machine.checkForAction(body.Shadow); } catch { }
            if (Tools.InventoryCount(body) <= before)
            {
                // The game did not hand it over. If the product is still in the
                // machine, take it out and reset the machine as a click does;
                // if the game already cleared or replaced it, only bag it.
                if (ReferenceEquals(machine.heldObject.Value, held))
                {
                    machine.heldObject.Value = null;
                    machine.readyForHarvest.Value = false;
                    machine.showNextIndex.Value = false;
                }
                body.TakeItem(held);
            }
            detail = $"took {name} from the {machine.DisplayName}";
            return true;
        }
    }
}
