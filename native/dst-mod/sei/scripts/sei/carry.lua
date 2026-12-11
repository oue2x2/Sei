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

local Util = require("sei/util")

local Carry = {}

-- MIRROR: DST_CARRY_MAX_ITEMS in src/shared/dstIpc.ts (the offer schema).
Carry.MAX_ITEMS = 64
-- The runtime reads at most 64 KB per POST (MAX_BODY_BYTES in runtime.js);
-- the rest of the event needs some of it.
Carry.MAX_BYTES = 48000

local function pct(c)
    return c ~= nil and c.GetPercent ~= nil and c:GetPercent() or nil
end

--- The records for what `inst` holds, and the items they came from.
--- Returns nil, reason when it cannot (the caller drops instead).
function Carry.Pack(inst)
    local inv = inst.components.inventory
    if inv == nil then return nil, "no inventory" end
    local recs, items = {}, {}
    local h, u, s = pct(inst.components.health), pct(inst.components.hunger), pct(inst.components.sanity)
    recs[#recs + 1] = { v = { h = h, u = u, s = s } }
    local function add(item, rec)
        if item == nil or not item:IsValid() or item.persists == false then return end
        local ok, r = pcall(function() return item:GetSaveRecord() end)
        if ok and type(r) == "table" and type(r.prefab) == "string" then
            rec.r = r
            recs[#recs + 1] = rec
            items[#items + 1] = item
        end
    end
    for slot, item in pairs(inv.equipslots or {}) do add(item, { e = slot }) end
    for i = 1, inv.maxslots or 0 do add(inv.itemslots[i], { i = i }) end
    if inv.activeitem ~= nil then add(inv.activeitem, {}) end
    if #recs > Carry.MAX_ITEMS then return nil, "too many items (" .. #recs .. ")" end
    local encoded = Util.JsonEncode(recs)
    if encoded == nil then return nil, "records do not encode" end
    if #encoded > Carry.MAX_BYTES then return nil, "records too large (" .. #encoded .. " bytes)" end
    return recs, items
end

--- Take the packed items out of the world (they live on in the records).
function Carry.Remove(inst, items)
    local inv = inst.components.inventory
    for _, item in ipairs(items) do
        pcall(function()
            if inv ~= nil then inv:RemoveItem(item, true) end
            item:Remove()
        end)
    end
end

--- Put the records into a freshly spawned body. Returns how many items came
--- back. A record that fails to spawn is skipped (and counted out).
function Carry.Unpack(inst, recs)
    if type(recs) ~= "table" then return 0, 0 end
    local inv = inst.components.inventory
    local restored, failed = 0, 0
    for n, rec in ipairs(recs) do
        if n > Carry.MAX_ITEMS then break end
        if type(rec) == "table" and type(rec.v) == "table" then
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
                if inv == nil then
                    item.Transform:SetPosition(inst.Transform:GetWorldPosition())
                elseif rec.e ~= nil and item.components.equippable ~= nil then
                    inv:Equip(item)
                elseif not inv:GiveItem(item, type(rec.i) == "number" and rec.i or nil) then
                    item.Transform:SetPosition(inst.Transform:GetWorldPosition())
                end
            end)
            if ok then restored = restored + 1 else failed = failed + 1 end
        end
    end
    return restored, failed
end

return Carry
