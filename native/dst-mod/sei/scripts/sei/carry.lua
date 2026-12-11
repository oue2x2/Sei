-- scripts/sei/carry.lua: pack the body's inventory, equipment and vitals
-- when it follows its host to the other shard, and unpack them into the new
-- body there (261212).
--
-- The body is never saved (persists=false) and a shard cannot hand an
-- entity to the other shard, so the items travel as the game's own save
-- records (item:GetSaveRecord(), the format the world save uses; a backpack's
-- record holds its contents) through Sei: the `despawned` event carries them
-- to the bot runtime, which hands them back in the summon offer on the other
-- shard. Nothing here trusts the size of a record: a pack that would not fit
-- the link's body limit is refused and the caller drops everything at the
-- body's feet instead, as a plain despawn does.
--
-- No path may delete an item (review 261212): the packed items are not
-- removed but STASHED out of the scene where the body stood. The new body,
-- once it has unpacked, tells this shard (a shard mod RPC, `carried`) which
-- records came back; those items are removed, the rest drop on the ground.
-- No answer within STASH_TTL_S (the move never completed: the host never
-- arrived, the session was stopped, the POST or the spawn failed) drops
-- them all on the ground there. Like the game, `irreplaceable` items (Eye
-- Bone, Glommer's Flower, ...) never travel: the caller drops them first.

local Util = require("sei/util")

local Carry = {}

-- MIRROR: DST_CARRY_MAX_ITEMS in src/shared/dstIpc.ts (the offer schema).
Carry.MAX_ITEMS = 64
-- The runtime reads at most 64 KB per POST (MAX_BODY_BYTES in runtime.js);
-- the rest of the event needs some of it.
Carry.MAX_BYTES = 48000

-- Longer than the follow offer can live in Sei (120 s) plus the spawn.
Carry.DEFAULT_STASH_TTL_S = 150
-- Tests set this to wait less.
Carry.STASH_TTL_S = nil

local stashes = {}   -- key -> { items = { [recIndex] = item }, x, z, task }
local seq = 0

local function pct(c)
    return c ~= nil and c.GetPercent ~= nil and c:GetPercent() or nil
end

-- json.encode_compliant writes inf and nan as bare words, which no JSON
-- parser takes: the runtime would drop the whole event. Make them 0.
local function finite(v, depth)
    if type(v) == "number" then
        if v ~= v or v == math.huge or v == -math.huge then return 0 end
        return v
    end
    if type(v) ~= "table" or depth > 12 then return v end
    for k, x in pairs(v) do v[k] = finite(x, depth + 1) end
    return v
end

local function shardId()
    local ok, id = pcall(function() return TheShard:GetShardId() end)
    return ok and id ~= nil and tostring(id) or ""
end

--- The records for what `inst` holds, and the items they came from.
--- Returns nil, reason when it cannot (the caller drops instead).
--- `items[n]` is the item behind record `idx[n]`. The first record holds
--- the vitals, whether the body was paused, and (Carry.Stash) the stash.
function Carry.Pack(inst)
    local inv = inst.components.inventory
    if inv == nil then return nil, "no inventory" end
    local recs, items, idx = {}, {}, {}
    local h, u, s = pct(inst.components.health), pct(inst.components.hunger), pct(inst.components.sanity)
    recs[#recs + 1] = { v = { h = h, u = u, s = s, p = inst.sei ~= nil and inst.sei.paused == true or nil } }
    local function add(item, rec)
        if item == nil or not item:IsValid() or item.persists == false then return end
        local ok, r = pcall(function() return item:GetSaveRecord() end)
        if ok and type(r) == "table" and type(r.prefab) == "string" then
            rec.r = finite(r, 0)
            recs[#recs + 1] = rec
            items[#items + 1] = item
            idx[#idx + 1] = #recs
        end
    end
    for slot, item in pairs(inv.equipslots or {}) do add(item, { e = slot }) end
    for i = 1, inv.maxslots or 0 do add(inv.itemslots[i], { i = i }) end
    if inv.activeitem ~= nil then add(inv.activeitem, {}) end
    if #recs > Carry.MAX_ITEMS then return nil, "too many items (" .. #recs .. ")" end
    local encoded = Util.JsonEncode(recs)
    if encoded == nil then return nil, "records do not encode" end
    if #encoded > Carry.MAX_BYTES then return nil, "records too large (" .. #encoded .. " bytes)" end
    return recs, items, idx
end

local function dropOne(item, x, z)
    pcall(function()
        if not item:IsValid() then return end
        item.Transform:SetPosition(x, 0, z)
        if item.components.inventoryitem ~= nil then
            item.components.inventoryitem:OnDropped(true)
        else
            item:ReturnToScene()
        end
    end)
end

local function release(key, keep)
    local st = stashes[key]
    if st == nil then return 0, 0 end
    stashes[key] = nil
    if st.task ~= nil then st.task:Cancel() end
    local removed, dropped = 0, 0
    for i, item in pairs(st.items) do
        if keep ~= nil and keep[i] then
            pcall(function() item:Remove() end)
            removed = removed + 1
        else
            dropOne(item, st.x, st.z)
            dropped = dropped + 1
        end
    end
    return removed, dropped
end

--- Take the packed items out of the body and out of the scene, where it
--- stands, until the new body confirms (Carry.Confirm) or the timer drops
--- them there. Marks recs[1] with the stash key and this shard.
function Carry.Stash(inst, recs, items, idx)
    local inv = inst.components.inventory
    local x, _, z = inst.Transform:GetWorldPosition()
    seq = seq + 1
    local key = string.format("%s:%d:%d", shardId(), math.floor(GetTime() * 1000), seq)
    local st = { items = {}, x = x, z = z }
    for n, item in ipairs(items) do
        pcall(function()
            if inv ~= nil then inv:RemoveItem(item, true) end
            item.Transform:SetPosition(x, 0, z)
            if not item:IsInLimbo() then item:RemoveFromScene() end
            st.items[idx[n]] = item
        end)
    end
    stashes[key] = st
    local ttl = Carry.STASH_TTL_S or Carry.DEFAULT_STASH_TTL_S
    st.task = TheWorld:DoTaskInTime(ttl, function()
        local _, dropped = release(key, nil)
        print("[sei] carry: the follow did not complete, " .. tostring(dropped) .. " items dropped where she stood")
    end)
    recs[1].v.k = key
    recs[1].v.f = shardId()
    return key
end

--- The new body unpacked the stash `key`; `okList` = the record indexes it
--- restored ("2,3,5"). Those items are removed here, the rest dropped.
function Carry.Confirm(key, okList)
    if type(key) ~= "string" or stashes[key] == nil then return end
    local keep = {}
    for n in string.gmatch(tostring(okList or ""), "%d+") do keep[tonumber(n)] = true end
    local removed, dropped = release(key, keep)
    print("[sei] carry: the follow completed, " .. tostring(removed) .. " items moved, " .. tostring(dropped) .. " dropped here")
end

--- Drop every stash on the ground now (the world is shutting down).
function Carry.DropAll()
    for key in pairs(stashes) do release(key, nil) end
end

--- Put the records into a freshly spawned body. Returns how many items came
--- back. A record that fails to spawn is skipped (and counted out).
function Carry.Unpack(inst, recs)
    if type(recs) ~= "table" then return 0, 0 end
    local inv = inst.components.inventory
    local restored, failed = 0, 0
    local okIdx, stash, from = {}, nil, nil
    for n, rec in ipairs(recs) do
        if n > Carry.MAX_ITEMS then break end
        if type(rec) == "table" and type(rec.v) == "table" then
            if type(rec.v.k) == "string" then stash = rec.v.k end
            if type(rec.v.f) == "string" then from = rec.v.f end
            if rec.v.p == true and inst.sei ~= nil then inst.sei.paused = true end
            -- Vitals first: a hungry body that went down the stairs is still
            -- hungry. Health never comes back at zero (that was a corpse).
            pcall(function()
                local v = rec.v
                if type(v.h) == "number" and inst.components.health ~= nil then
                    inst.components.health:SetPercent(math.max(0.05, math.min(1, v.h)))
                end
                if type(v.u) == "number" and inst.components.hunger ~= nil then
                    inst.components.hunger:SetPercent(math.max(0, math.min(1, v.u)))
                end
                if type(v.s) == "number" and inst.components.sanity ~= nil then
                    inst.components.sanity:SetPercent(math.max(0, math.min(1, v.s)))
                end
            end)
        elseif type(rec) == "table" and type(rec.r) == "table" and type(rec.r.prefab) == "string" then
            local ok = pcall(function()
                local item = SpawnSaveRecord(rec.r)
                if item == nil then error("no item") end
                -- The record holds the old shard's position: anything that
                -- does not end up held is put at the body's feet.
                local held = false
                if inv ~= nil and rec.e ~= nil and item.components.equippable ~= nil then
                    held = inv:Equip(item) and true or false
                end
                if not held and inv ~= nil then
                    held = inv:GiveItem(item, type(rec.i) == "number" and rec.i or nil) and true or false
                end
                if not held and item:IsValid() and item.components.inventoryitem ~= nil
                    and item.components.inventoryitem.owner == nil then
                    item.Transform:SetPosition(inst.Transform:GetWorldPosition())
                end
            end)
            if ok then
                restored = restored + 1
                okIdx[#okIdx + 1] = tostring(n)
            else
                failed = failed + 1
            end
        end
    end
    -- Tell the shard the body came from which records made it, so it removes
    -- those items and drops the rest (Carry.Confirm there).
    if stash ~= nil and from ~= nil and from ~= "" then
        local ok, err = pcall(function()
            SendModRPCToShard(GetShardModRPC("sei", "carried"), from, stash, table.concat(okIdx, ","))
        end)
        if not ok then print("[sei] carry: could not confirm to shard " .. from .. ": " .. tostring(err)) end
    end
    return restored, failed
end

return Carry
