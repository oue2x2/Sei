-- scripts/sei/bag.lua: what the body carries in slots, the bag and the
-- backpack it wears, read as one (0.3.5).
--
-- The game treats a worn backpack as overflow for the 15 bag slots: picked up
-- items land in it once the bag is full, and crafting, eating and fuelling
-- already look inside. The helper's own scans read `inventory.itemslots`
-- only, so everything in the backpack was invisible to the brain and to the
-- reflexes (deep sweep 261212). These helpers are the one way to walk both.
--
-- A full bag is its own trap on a body with no client: Inventory:GiveItem
-- parks an item that fits nowhere on the cursor (`activeitem`), which
-- nothing ever puts down. Has() counts it, the slots do not show it, and it
-- is dropped on the next pickup. Bag.Settle puts it away or on the ground.

local Bag = {}

local function inv(inst)
    return inst ~= nil and inst.components ~= nil and inst.components.inventory or nil
end

--- The worn backpack's container, or nil.
function Bag.Pack(inst)
    local i = inv(inst)
    if i == nil then return nil end
    local ok, c = pcall(function() return i:GetOverflowContainer() end)
    return ok and c or nil
end

--- Items in the bag slots, in slot order.
function Bag.Slots(inst)
    local out = {}
    local i = inv(inst)
    if i == nil then return out end
    for k = 1, i.maxslots or 0 do
        if i.itemslots[k] ~= nil then out[#out + 1] = i.itemslots[k] end
    end
    return out
end

--- Items in the worn backpack, in slot order (empty without one).
function Bag.PackItems(inst)
    local out = {}
    local c = Bag.Pack(inst)
    if c == nil then return out end
    for k = 1, c.numslots or 0 do
        if c.slots[k] ~= nil then out[#out + 1] = c.slots[k] end
    end
    return out
end

--- Everything carried in slots: the bag, then the backpack.
function Bag.Items(inst)
    local out = Bag.Slots(inst)
    for _, it in ipairs(Bag.PackItems(inst)) do out[#out + 1] = it end
    return out
end

--- Empty slots left, bag and backpack together.
function Bag.Free(inst)
    local i = inv(inst)
    if i == nil then return 0 end
    local n = 0
    for k = 1, i.maxslots or 0 do
        if i.itemslots[k] == nil then n = n + 1 end
    end
    local c = Bag.Pack(inst)
    if c ~= nil then
        for k = 1, c.numslots or 0 do
            if c.slots[k] == nil then n = n + 1 end
        end
    end
    return n
end

--- Can one more `prefab` be carried: an empty slot, or a stack of it that
--- is not full yet?
function Bag.RoomFor(inst, prefab)
    if Bag.Free(inst) > 0 then return true end
    if prefab == nil then return false end
    for _, it in ipairs(Bag.Items(inst)) do
        if it.prefab == prefab and it.components.stackable ~= nil and not it.components.stackable:IsFull() then return true end
    end
    return false
end

--- How many of `prefab` sit in slots (bag + backpack + worn). Unlike
--- Inventory:Has this leaves out the cursor item, which is about to drop.
function Bag.Count(inst, prefab)
    local i = inv(inst)
    if i == nil then return 0 end
    local n = 0
    local function add(it)
        if it.prefab == prefab then
            n = n + (it.components.stackable ~= nil and it.components.stackable:StackSize() or 1)
        end
    end
    for _, it in ipairs(Bag.Items(inst)) do add(it) end
    for _, it in pairs(i.equipslots) do add(it) end
    return n
end

--- Put the cursor item into a slot, or on the ground when nothing takes it.
--- Returns the prefab that had to be dropped (the bag is full), else nil.
function Bag.Settle(inst)
    local i = inv(inst)
    if i == nil or i.activeitem == nil then return nil end
    local item = i.activeitem
    local prefab = item.prefab
    pcall(function() i:ReturnActiveItem() end)
    if i.activeitem == item then
        pcall(function() i:DropItem(item, true, true) end)
        if i.activeitem == item then pcall(function() i:SetActiveItem(nil) end) end
    end
    if item:IsValid() and item.components.inventoryitem ~= nil and item.components.inventoryitem:GetGrandOwner() == inst then
        return nil
    end
    return prefab
end

return Bag
