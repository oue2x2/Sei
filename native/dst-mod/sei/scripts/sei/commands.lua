-- scripts/sei/commands.lua: the command channel (GET /cmd long-poll) and the
-- executor the behaviour tree drives.
--
-- One request is in flight at a time. The runtime holds the response up to
-- 400 ms when it has nothing queued, so an idle body costs ~2.5 req/s and a
-- command lands within 100-400 ms of the brain issuing it (plan section 3).
-- A transport failure backs the poll off to 1 s.
--
-- Every command is either IMMEDIATE (say, stop, follow, equip, drop, fight)
-- and answered from the dispatcher, or SLOTTED: it becomes inst.sei.cmd and
-- the brain's command slot (brains/seibrain.lua) executes it through
-- Commands.NextAction, which returns the next BufferedAction for it or nil.
-- The DoAction / KeepWorking shape follows FAtiMA-DST (MIT, hineios): a work
-- action is re-issued until the target's *_workable tag drops.
--
-- Results go back as {kind:'result', id, ok, text} on /event; `text` is the
-- string the brain hands the model ("chopped 3 evergreen", "cant_reach ...").

local Net = require("sei/net")
local Util = require("sei/util")
local Speak = require("sei/speak")
local Events = require("sei/events")
local Survivors = require("sei/survivors")
local Reflexes = require("sei/reflexes")
local Ghost = require("sei/ghost")

local Commands = {}
local Bag = require("sei/bag")

local POLL_RETRY_S = 1
local CMD_TIMEOUT_S = 90
-- A ghost may float a long way to a touch stone she saw (0.3.6).
local REVIVE_TIMEOUT_S = 240
-- Haunts in a row that did not bring her back before revive gives up.
local REVIVE_TRIES = 3
-- What a ghost can still do (0.3.6): move, follow, talk and haunt her way
-- back. Everything else is answered with GHOST_TEXT.
local GHOST_OK = {
    say = true, stop = true, despawn = true, pause = true, fight = true, follow = true, unfollow = true,
    ["goto"] = true, revive = true, resync = true, deathmode = true,
}
local GHOST_TEXT = "you are a ghost: until something revives you, you can only move, follow, talk and haunt (revive)"
-- How far gather looks for loose items, plants and work targets (mod 0.3.0;
-- was 20/24, and "none left nearby" came back while a grass field sat just
-- past the edge).
local GATHER_RADIUS = 40
local LIGHTFIRE_RADIUS = 12
local GIVE_RANGE = 3
local WALK_TIMEOUT_S = 30
-- A walk for the slotted command that has not moved for this many brain
-- ticks (0.5 s each) is blocked: water, a wall, a cliff edge (0.3.2).
local BLOCKED_TICKS = 6
-- How long gather keeps away from a target it could not walk to.
local UNREACHABLE_S = 60
-- Gather gives up after walking into this many blocked targets in a row.
local MAX_BLOCKED = 3
local WORK_ACTIONS = { CHOP = true, MINE = true, DIG = true, HAMMER = true }
local WORK_TAG = { CHOP = "CHOP_workable", MINE = "MINE_workable", DIG = "DIG_workable", HAMMER = "HAMMER_workable" }
local WORK_TOOL = { CHOP = "an axe", MINE = "a pickaxe", DIG = "a shovel", HAMMER = "a hammer" }
-- In the dark the body walks to the work with its light in hand and only
-- then decides torch or tool, by the light where it will stand.
local WORK_JUDGE_DIST = 3

--- Why a work action cannot start (Reflexes.EquipTool's reason), as the
--- result text the LLM reads.
local function noToolText(name, why)
    local verb = string.lower(name)
    if why == "dark" then
        return "too dark to " .. verb .. " here: keeping the torch in hand, nothing else lights this spot. Work next to a fire or wait for day"
    end
    return "cannot " .. verb .. " without " .. (WORK_TOOL[name] or "a tool") .. ": craft one or carry one"
end

local state = { inst = nil, since = 0, polling = false, task = nil, stopped = true }

-- ── results ─────────────────────────────────────────────────────────────────

local function result(id, ok, text)
    if id == nil then return end
    Events.Post("result", { id = id, ok = ok and true or false, text = tostring(text or "") })
end

--- Finish the slotted command (if it is the one given) with a result.
function Commands.Finish(inst, cmd, ok, text)
    if inst.sei == nil or inst.sei.cmd ~= cmd then return end
    inst.sei.cmd = nil
    inst.sei.lastResult = text
    if cmd.state ~= nil and cmd.state.onDeath ~= nil then
        local target = cmd.state.deathTarget
        if target ~= nil and target:IsValid() then pcall(function() inst:RemoveEventCallback("death", cmd.state.onDeath, target) end) end
        cmd.state.onDeath = nil
    end
    result(cmd.id, ok, text)
end

--- While the body walks to its target the action sits on the locomotor, not
--- on the entity, so ClearBufferedAction misses it and Stop keeps it. The
--- DoAction node then stays RUNNING on the old action and never asks for the
--- next command: a gather replaced mid-walk left the body standing until the
--- app's 96 s timeout (quality eval, 0.3.2). Clear fails it, which ends the node.
local function cancelCurrent(inst, why)
    local cur = inst.sei and inst.sei.cmd or nil
    local old = cur ~= nil and cur.state ~= nil and cur.state.action or nil
    if cur ~= nil then
        Commands.Finish(inst, cur, false, why or "cancelled")
    end
    pcall(function() inst:ClearBufferedAction() end)
    local loco = inst.components.locomotor
    if loco ~= nil then
        pcall(function() loco:Stop() end)
        if old ~= nil and loco.bufferedaction == old then pcall(function() loco:Clear() end) end
    end
end

-- ── helpers ─────────────────────────────────────────────────────────────────

local function invItem(inst, guid)
    local item = Util.Ent(guid)
    if item == nil then return nil end
    if item.components.inventoryitem ~= nil and item.components.inventoryitem:GetGrandOwner() == inst then return item end
    return nil
end

local function findInvItem(inst, pred)
    if inst.components.inventory == nil then return nil end
    return inst.components.inventory:FindItem(pred)
end

local function nearestWith(inst, radius, pred, canttags)
    local x, y, z = inst.Transform:GetWorldPosition()
    local ents = TheSim:FindEntities(x, y, z, radius, nil, canttags or { "INLIMBO", "NOCLICK", "CLASSIFIED", "FX" })
    local best, bestd = nil, math.huge
    for _, v in ipairs(ents) do
        if v ~= inst and pred(v) then
            local d = Util.DistXZ(inst, v)
            if d < bestd then best, bestd = v, d end
        end
    end
    return best
end

--- How many she carries in slots. Inventory:Has also counts the cursor
--- item, where a full bag parks what it cannot hold until it drops: gather
--- reported "gathered 3 twigs" with none in the bag (deep sweep 261212).
local function countOf(inst, prefab)
    return Bag.Count(inst, prefab)
end

local FULL_TEXT = "your inventory is full: drop, store, eat or use something first"

--- What taking `target` puts in the bag (the item itself, a plant's
--- product, a finished dish), or nil when unknown.
local function yieldOf(target)
    if target == nil then return nil end
    if target.components.inventoryitem ~= nil then return target.prefab end
    if target.components.pickable ~= nil then return target.components.pickable.product end
    if target.components.stewer ~= nil then return target.components.stewer.product end
    if target.components.dryer ~= nil then return target.components.dryer.product end
    if target.components.harvestable ~= nil then return target.components.harvestable.product end
    return nil
end

--- A tool for `act` lying near her feet (a wet tool slips out of the hand in
--- the rain, and "cannot chop without an axe" with the axe on the ground a
--- step away read as nonsense).
local function looseTool(inst, act)
    return nearestWith(inst, 10, function(v)
        return v.components.tool ~= nil and v.components.tool:CanDoAction(act)
            and v.components.inventoryitem ~= nil and v.components.inventoryitem.canbepickedup
            and v.components.inventoryitem:GetGrandOwner() == nil and v.components.equippable ~= nil
    end)
end

local function unreachable(inst, ent)
    local u = inst.sei and inst.sei.unreachable or nil
    local t = u ~= nil and u[ent] or nil
    if t == nil then return false end
    if GetTime() > t then u[ent] = nil return false end
    return true
end

local function markUnreachable(inst, ent)
    if inst.sei == nil or ent == nil then return end
    inst.sei.unreachable = inst.sei.unreachable or {}
    for e, t in pairs(inst.sei.unreachable) do
        if GetTime() > t or not e:IsValid() then inst.sei.unreachable[e] = nil end
    end
    inst.sei.unreachable[ent] = GetTime() + UNREACHABLE_S
end

--- Walk to `target` through a WALKTO action (the locomotor reports arrival).
--- Returns (action, arrived). A body that has not arrived by the deadline
--- finishes the command with cant_reach.
local function walkTo(inst, cmd, target, range, what)
    if Util.DistXZ(inst, target) <= range then return nil, true end
    if cmd.state.walkDeadline == nil then cmd.state.walkDeadline = GetTime() + WALK_TIMEOUT_S end
    if GetTime() > cmd.state.walkDeadline then
        Commands.Finish(inst, cmd, false, "cant_reach " .. what .. " (" .. Util.Round1(Util.DistXZ(inst, target)) .. " away)")
        return nil, false
    end
    return BufferedAction(inst, target, ACTIONS.WALKTO), false
end

local function keepWorking(name, target)
    local tag = WORK_TAG[name]
    return tag ~= nil and target ~= nil and target:IsValid() and target:HasTag(tag)
end

-- ── the executor: next BufferedAction for the slotted command ───────────────

local function actionFor(inst, cmd)
    local name = cmd.name
    local act = ACTIONS[name]
    if act == nil then
        Commands.Finish(inst, cmd, false, "unknown action " .. tostring(name))
        return nil
    end
    local target = cmd.target ~= nil and Util.Ent(cmd.target) or nil
    if cmd.target ~= nil and target == nil then
        Commands.Finish(inst, cmd, cmd.state.done == true, cmd.state.done and cmd.state.text or "target is gone")
        return nil
    end
    local invobject = cmd.invobject ~= nil and Util.Ent(cmd.invobject) or nil
    if invobject == nil and WORK_ACTIONS[name] then
        if target ~= nil and Reflexes.IsDark() and not cmd.state.started then
            local walk, arrived = walkTo(inst, cmd, target, WORK_JUDGE_DIST, target.prefab)
            if not arrived then return walk end
        end
        local why
        invobject, why = Reflexes.EquipTool(inst, act)
        if invobject == nil then
            local loose = why ~= "dark" and not cmd.state.pickedTool and looseTool(inst, act) or nil
            if loose ~= nil then
                cmd.state.pickedTool = true
                return BufferedAction(inst, loose, ACTIONS.PICKUP)
            end
            Commands.Finish(inst, cmd, false, noToolText(name, why))
            return nil
        end
    end
    local takes = (name == "PICK" or name == "PICKUP" or name == "HARVEST") and yieldOf(target) or nil
    -- (A heavy thing, a boulder or a statue, is carried on the body, not in a slot.)
    if takes ~= nil and not cmd.state.started and not (target ~= nil and target:HasTag("heavy")) and not Bag.RoomFor(inst, takes) then
        Commands.Finish(inst, cmd, false, "no room for " .. takes .. ": " .. FULL_TEXT)
        return nil
    end
    if name == "SLEEPIN" and not cmd.state.started then
        local why = Reflexes.CannotSleep(inst, target or invobject)
        if why ~= nil then
            Commands.Finish(inst, cmd, false, why)
            return nil
        end
    end
    local pos = cmd.pos ~= nil and Vector3(cmd.pos.x or 0, 0, cmd.pos.z or 0) or nil
    if WORK_ACTIONS[name] and cmd.state.started and not keepWorking(name, target) then
        Commands.Finish(inst, cmd, true, string.lower(name) .. " done: " .. (target and target.prefab or "target"))
        return nil
    end
    local b = BufferedAction(inst, target, act, invobject, pos, cmd.recipe)
    -- An action that is invalid from the start (a plant already picked, an
    -- item someone else took) is refused in PushBufferedAction with only an
    -- "actionfailed" event: its fail callbacks never run, DoAction fails the
    -- node, and this function builds the same dead action again every tick
    -- until the command deadline (a stale "pickable" flag kept a pick in the
    -- slot for 90 s). End the command here instead.
    if not b:IsValid() then
        local pickable = target ~= nil and target.components.pickable or nil
        local why = (pickable ~= nil and not pickable:CanBePicked() and ("nothing left to pick on the " .. target.prefab))
            or ("can't " .. string.lower(name) .. (target and (" the " .. target.prefab) or "") .. " right now")
        Commands.Finish(inst, cmd, false, why)
        return nil
    end
    cmd.state.started = true
    b:AddFailAction(function()
        if WORK_ACTIONS[name] and keepWorking(name, target) then return end
        Commands.Finish(inst, cmd, false, (cmd.state.failreason or "could not " .. string.lower(name)) .. (target and (" " .. target.prefab) or ""))
    end)
    b:AddSuccessAction(function()
        if WORK_ACTIONS[name] then
            if not keepWorking(name, target) then
                Commands.Finish(inst, cmd, true, string.lower(name) .. " done: " .. (target and target.prefab or "target"))
            end
            return
        end
        local label = target and target.prefab or nil
        if name == "SLEEPIN" then
            Commands.Finish(inst, cmd, true, "asleep in the " .. (label or (invobject and invobject.prefab) or "bed") .. ". You wake at daybreak, when hurt or starving, or when you do anything else")
            return
        end
        -- What did not fit went to the cursor: put it down and say so.
        local spilled = Bag.Settle(inst)
        if spilled ~= nil then
            Commands.Finish(inst, cmd, false, string.lower(name) .. " done, but " .. spilled .. " did not fit and is on the ground: " .. FULL_TEXT)
            return
        end
        if name == "HARVEST" and takes ~= nil then
            Commands.Finish(inst, cmd, true, "collected " .. takes .. " from the " .. (label or "station"))
            return
        end
        Commands.Finish(inst, cmd, true, string.lower(name) .. " done" .. (label and (": " .. label) or ""))
    end)
    return b
end

--- " (N out of reach: blocked by water or walls)" when gather walked into
--- blocked targets, so the LLM does not send the same gather back there.
local function blockedText(st)
    local n = st.blockedTotal or 0
    if n == 0 then return "" end
    return " (" .. n .. " out of reach: blocked by water or walls)"
end

--- Gather's deadline, shared by gatherNext and Commands.Tick (the brain only
--- asks gatherNext between actions, so a walk that never ends would
--- otherwise hold the command past it).
function Commands.GatherGiveUp(inst, cmd)
    local st = cmd.state
    local have = countOf(inst, cmd.prefab) - (st.start or countOf(inst, cmd.prefab))
    -- Time lost to a fight is the usual reason a gather runs out of it; say
    -- so, or the LLM sends the same gather back into the same fight.
    -- Only a fight that took real time, and not one long over.
    local fight = st.fought ~= nil and (st.foughtS or 0) >= 5 and GetTime() - (st.foughtAt or 0) < 15
        and ("; a fight with " .. st.fought .. " got in the way") or ""
    Commands.Finish(inst, cmd, have > 0, "gathered " .. have .. " of " .. (cmd.count or 1) .. " " .. cmd.prefab .. " before giving up" .. blockedText(st) .. fight)
end

local function gatherNext(inst, cmd)
    local st = cmd.state
    if st.start == nil then
        st.start = countOf(inst, cmd.prefab)
        st.deadline = GetTime() + math.min(CMD_TIMEOUT_S, 20 + 15 * (cmd.count or 1))
    end
    local have = countOf(inst, cmd.prefab) - st.start
    if have >= (cmd.count or 1) then
        Commands.Finish(inst, cmd, true, "gathered " .. have .. " " .. cmd.prefab)
        return nil
    end
    if GetTime() > st.deadline then
        Commands.GatherGiveUp(inst, cmd)
        return nil
    end
    if (st.blockedTotal or 0) >= MAX_BLOCKED then
        Commands.Finish(inst, cmd, have > 0, "gathered " .. have .. " " .. cmd.prefab .. "; could not reach the rest" .. blockedText(st))
        return nil
    end
    -- A full bag takes nothing more: the game would park each pickup on the
    -- cursor and drop it at the next one, so the gather walked in circles
    -- and reported items it did not hold.
    local spilled = Bag.Settle(inst)
    if spilled == cmd.prefab or not Bag.RoomFor(inst, cmd.prefab) then
        have = countOf(inst, cmd.prefab) - st.start
        Commands.Finish(inst, cmd, have > 0, "gathered " .. math.max(have, 0) .. " " .. cmd.prefab .. "; " .. FULL_TEXT)
        return nil
    end
    -- Loose items on the ground first, then pickable plants, then work targets
    -- whose product is what we want (a tree for logs, a boulder for rocks).
    local wantFlag = cmd.source
    local ground = nearestWith(inst, GATHER_RADIUS, function(v)
        return v.prefab == cmd.prefab and not unreachable(inst, v) and v.components.inventoryitem ~= nil and v.components.inventoryitem.canbepickedup
            and v.components.inventoryitem:GetGrandOwner() == nil and not v:HasTag("heavy")
    end)
    if ground ~= nil then return BufferedAction(inst, ground, ACTIONS.PICKUP) end
    local pick = nearestWith(inst, GATHER_RADIUS, function(v)
        return v:HasTag("pickable") and not unreachable(inst, v) and (v.prefab == cmd.prefab or (wantFlag ~= nil and v.prefab == wantFlag)
            or (v.components.pickable ~= nil and v.components.pickable.product == cmd.prefab))
    end)
    if pick ~= nil then return BufferedAction(inst, pick, ACTIONS.PICK) end
    if wantFlag ~= nil and WORK_TAG[wantFlag] ~= nil then
        local plant = inst.sei and Survivors.Get(inst.sei.prefab).plantFriend and wantFlag == "CHOP"
        if not plant then
            local w = nearestWith(inst, GATHER_RADIUS, function(v) return v:HasTag(WORK_TAG[wantFlag]) and not v:HasTag("burnt") and not unreachable(inst, v) end)
            if w ~= nil then
                if Reflexes.IsDark() and Util.DistXZ(inst, w) > WORK_JUDGE_DIST then
                    return BufferedAction(inst, w, ACTIONS.WALKTO)
                end
                local tool, why = Reflexes.EquipTool(inst, ACTIONS[wantFlag])
                if tool == nil and why ~= "dark" and not st.pickedTool then
                    local loose = looseTool(inst, ACTIONS[wantFlag])
                    if loose ~= nil then
                        st.pickedTool = true
                        return BufferedAction(inst, loose, ACTIONS.PICKUP)
                    end
                end
                if tool == nil then
                    Commands.Finish(inst, cmd, have > 0, "gathered " .. have .. " " .. cmd.prefab .. "; " .. noToolText(wantFlag, why))
                    return nil
                end
                return BufferedAction(inst, w, ACTIONS[wantFlag], tool)
            end
        end
    end
    -- A survivor who will not fell trees (Wormwood) with trees standing right
    -- there: "none left nearby" sent the LLM looking for another forest.
    local spared = wantFlag == "CHOP" and inst.sei ~= nil and Survivors.Get(inst.sei.prefab).plantFriend
        and nearestWith(inst, GATHER_RADIUS, function(v) return v:HasTag(WORK_TAG.CHOP) and not v:HasTag("burnt") end) ~= nil
    local why = spared and "; none lying around, and this survivor does not chop living trees (it costs him sanity). Ask the player for logs, or chop one yourself with chop() if it is worth it"
        or "; none left nearby"
    Commands.Finish(inst, cmd, have > 0, "gathered " .. have .. " " .. cmd.prefab .. why .. blockedText(st))
    return nil
end

local function buildNext(inst, cmd)
    local builder = inst.components.builder
    if builder == nil then
        Commands.Finish(inst, cmd, false, "cannot build")
        return nil
    end
    local recipe = GetValidRecipe and GetValidRecipe(cmd.recipe) or nil
    if recipe == nil then
        -- The name the game shows ("thermal stone", "healing salve",
        -- "telltale heart") rather than the recipe id (0.3.5).
        local id = Util.RecipeByName(cmd.recipe)
        recipe = id ~= nil and GetValidRecipe(id) or nil
        if recipe ~= nil then cmd.recipe = id end
    end
    if recipe == nil then
        Commands.Finish(inst, cmd, false, "no such recipe: " .. tostring(cmd.recipe))
        return nil
    end
    if not builder:KnowsRecipe(recipe) then
        if not builder:CanLearn(cmd.recipe) then
            Commands.Finish(inst, cmd, false, "this survivor cannot learn " .. cmd.recipe)
            return nil
        end
        local proto = nearestWith(inst, 24, function(v) return v:HasTag("prototyper") end)
        if proto == nil then
            Commands.Finish(inst, cmd, false, "need a science machine (or better) nearby to learn " .. cmd.recipe)
            return nil
        end
        local walk, arrived = walkTo(inst, cmd, proto, 3, proto.prefab)
        if not arrived then return walk end
        -- A player learns a recipe by crafting it at the machine (the menu's
        -- MakeRecipe unlocks it once built); KnowsRecipe stays false until
        -- then. The old check asked KnowsRecipe right after UsePrototyper, so
        -- every recipe she had not made before failed with "could not learn"
        -- even with all the ingredients (found by the headless DST sweep, 261212).
        builder:UsePrototyper(proto, true)
        pcall(function() builder:EvaluateTechTrees() end)
        if CanPrototypeRecipe ~= nil and not CanPrototypeRecipe(recipe.level, builder.accessible_tech_trees) then
            Commands.Finish(inst, cmd, false, "the " .. proto.prefab .. " cannot make " .. cmd.recipe .. "; it needs a better machine")
            return nil
        end
        cmd.state.learn = true
    end
    if not builder:HasIngredients(recipe) then
        local need = {}
        for _, ing in ipairs(recipe.ingredients or {}) do
            local _, have = inst.components.inventory:Has(ing.type, ing.amount)
            if (have or 0) < ing.amount then need[#need + 1] = ing.amount .. " " .. ing.type .. " (have " .. (have or 0) .. ")" end
        end
        Commands.Finish(inst, cmd, false, "missing ingredients for " .. cmd.recipe .. ": " .. table.concat(need, ", "))
        return nil
    end
    local pt = nil
    if recipe.placer ~= nil then
        -- A placed structure needs a clear, buildable spot (mod 0.3.0; the
        -- old random point 2.5 away often landed in a tree or on water and the
        -- build failed with no reason).
        if cmd.pos ~= nil then
            local want = Vector3(cmd.pos.x, 0, cmd.pos.z)
            local ok = TheWorld.Map.CanDeployRecipeAtPoint == nil
                or TheWorld.Map:CanDeployRecipeAtPoint(want, recipe, 0, inst)
            if ok then pt = want end
        end
        if pt == nil and cmd.state.pt ~= nil then pt = cmd.state.pt end
        if pt == nil then pt = Reflexes.PlacementPoint(inst, recipe, nil, 2, 7) end
        if pt == nil then
            Commands.Finish(inst, cmd, false, "no clear spot to place " .. cmd.recipe .. " here; move to open ground")
            return nil
        end
        cmd.state.pt = pt
    elseif cmd.pos ~= nil then
        pt = Vector3(cmd.pos.x, 0, cmd.pos.z)
    end
    local b = BufferedAction(inst, nil, ACTIONS.BUILD, nil, pt or inst:GetPosition(), cmd.recipe, recipe.build_distance)
    b:AddSuccessAction(function()
        if cmd.state.learn then
            pcall(function()
                builder:ActivateCurrentResearchMachine(recipe)
                builder:UnlockRecipe(recipe.name)
            end)
        end
        local spilled = Bag.Settle(inst)
        if spilled ~= nil then
            Commands.Finish(inst, cmd, true, "built " .. cmd.recipe .. ", but your inventory is full so it is on the ground at your feet")
            return
        end
        Commands.Finish(inst, cmd, true, "built " .. cmd.recipe)
    end)
    b:AddFailAction(function() Commands.Finish(inst, cmd, false, "could not build " .. cmd.recipe .. (cmd.state.failreason and (": " .. cmd.state.failreason) or "")) end)
    return b
end

local function containerNext(inst, cmd)
    local box = Util.Ent(cmd.container)
    if box == nil or box.components.container == nil then
        Commands.Finish(inst, cmd, false, "no container there")
        return nil
    end
    local walk, arrived = walkTo(inst, cmd, box, 2.5, "the container")
    if not arrived then return walk end
    local inv, cont = inst.components.inventory, box.components.container
    local moved = 0
    local want = cmd.count or 1
    local refused, full = false, false
    if cmd.op == "store" then
        for _ = 1, want do
            local item = inv:FindItem(function(i) return i.prefab == cmd.item end)
            if item == nil then break end
            local one = item.components.stackable ~= nil and item.components.stackable:StackSize() > 1 and item.components.stackable:Get(1) or inv:RemoveItem(item)
            if one == nil then break end
            if not cont:GiveItem(one) then
                inv:GiveItem(one)
                refused = true
                break
            end
            moved = moved + 1
        end
        Bag.Settle(inst)
        local short = ""
        if moved < want and refused then
            short = cont:IsFull() and "; the " .. box.prefab .. " is full" or "; the " .. box.prefab .. " does not take " .. cmd.item
        elseif moved < want and moved > 0 then
            short = "; that was all the " .. cmd.item .. " you had"
        end
        if moved > 0 then
            Commands.Finish(inst, cmd, true, "stored " .. moved .. " " .. cmd.item .. short)
        elseif refused then
            Commands.Finish(inst, cmd, false, "stored nothing" .. short)
        else
            Commands.Finish(inst, cmd, false, "no " .. cmd.item .. " in your inventory to store")
        end
    else
        for _ = 1, want do
            local item = cont:FindItem(function(i) return i.prefab == cmd.item end)
            if item == nil then break end
            local one = item.components.stackable ~= nil and item.components.stackable:StackSize() > 1 and item.components.stackable:Get(1) or cont:RemoveItem(item)
            if one == nil then break end
            -- No room: the game would drop it at her feet and the result
            -- said "took 1" (deep sweep 261212). Put it back instead.
            if inv:CanAcceptCount(one, 1) < 1 then
                cont:GiveItem(one)
                full = true
                break
            end
            inv:GiveItem(one)
            moved = moved + 1
        end
        Bag.Settle(inst)
        if full then
            Commands.Finish(inst, cmd, moved > 0, (moved > 0 and ("took " .. moved .. " " .. cmd.item) or ("took nothing, the " .. cmd.item .. " is still in there")) .. "; " .. FULL_TEXT)
        elseif moved > 0 then
            Commands.Finish(inst, cmd, true, "took " .. moved .. " " .. cmd.item .. (moved < want and "; that was all of it in there" or ""))
        else
            Commands.Finish(inst, cmd, false, "no " .. cmd.item .. " in that container")
        end
    end
    return nil
end

local function lightFireNext(inst, cmd)
    local fire = nearestWith(inst, LIGHTFIRE_RADIUS, function(v) return v.components.fueled ~= nil and (v:HasTag("campfire") or v.prefab == "firepit" or v.prefab == "campfire") end)
    if fire ~= nil then
        local fuel = findInvItem(inst, function(i) return i:HasTag("BURNABLE_fuel") and fire.components.fueled:CanAcceptFuelItem(i) end)
        if fuel == nil then
            Commands.Finish(inst, cmd, false, "no fuel in inventory to feed the fire (logs, twigs, grass)")
            return nil
        end
        local b = BufferedAction(inst, fire, ACTIONS.ADDFUEL, fuel)
        b:AddSuccessAction(function() Commands.Finish(inst, cmd, true, "fed the " .. fire.prefab .. " with " .. fuel.prefab) end)
        b:AddFailAction(function() Commands.Finish(inst, cmd, false, "could not add fuel to the " .. fire.prefab) end)
        return b
    end
    cmd.kind = "build"
    cmd.recipe = cmd.recipe or "campfire"
    return buildNext(inst, cmd)
end

--- Cook in a crock pot (0.3.5): each command adds one ingredient from the
--- bag, and the pot starts once it holds four. The app's cook() sends this
--- when its cooker is a pot; ACTIONS.COOK on a pot needs it full already.
local function stewNext(inst, cmd)
    local pot = Util.Ent(cmd.container)
    local stewer = pot ~= nil and pot.components.stewer or nil
    local cont = pot ~= nil and pot.components.container or nil
    if stewer == nil or cont == nil or pot:HasTag("burnt") then
        Commands.Finish(inst, cmd, false, "no usable crock pot there")
        return nil
    end
    if stewer:IsDone() then
        Commands.Finish(inst, cmd, false, "the " .. pot.prefab .. " holds a finished " .. tostring(stewer.product) .. ": pick it to collect the dish first")
        return nil
    end
    if stewer:IsCooking() then
        Commands.Finish(inst, cmd, false, "the " .. pot.prefab .. " is already cooking, ready in about " .. math.ceil(stewer:GetTimeToCook()) .. " seconds")
        return nil
    end
    local walk, arrived = walkTo(inst, cmd, pot, 2.5, "the " .. pot.prefab)
    if not arrived then return walk end
    local inv = inst.components.inventory
    local slots = cont.numslots or 4
    local added = false
    if cmd.item ~= nil and not cont:IsFull() then
        local item = inv:FindItem(function(i) return i.prefab == cmd.item end)
        if item == nil then
            Commands.Finish(inst, cmd, false, "no " .. cmd.item .. " in your inventory")
            return nil
        end
        local one = item.components.stackable ~= nil and item.components.stackable:StackSize() > 1 and item.components.stackable:Get(1) or inv:RemoveItem(item)
        if one == nil or not cont:GiveItem(one) then
            if one ~= nil then inv:GiveItem(one) end
            Bag.Settle(inst)
            Commands.Finish(inst, cmd, false, "the " .. pot.prefab .. " does not take " .. cmd.item .. ": it cooks food ingredients only (meat, vegetables, fruit, eggs, honey, twigs as filler)")
            return nil
        end
        added = true
    end
    local n = cont:NumItems()
    local put = added and ("put " .. cmd.item .. " in the " .. pot.prefab) or ("the " .. pot.prefab .. " was already full")
    if stewer:CanCook() then
        stewer:StartCooking(inst)
        Commands.Finish(inst, cmd, true, put .. ". It holds " .. slots .. " and is cooking now: ready in about "
            .. math.ceil(stewer:GetTimeToCook()) .. " seconds, then pick it to collect the dish")
    else
        Commands.Finish(inst, cmd, true, put .. " (" .. n .. " of " .. slots .. "). It starts cooking once it holds " .. slots)
    end
    return nil
end

--- Hand items to a player (mod 0.3.0). Walks over, then moves the items
--- straight into their inventory: ACTIONS.GIVETOPLAYER needs the giver's
--- inventory to be opened by the receiver, which an ownerless body never is.
--- A receiver with no room gets the rest dropped at their feet.
local function takeOne(inv, item, n)
    if item.components.stackable ~= nil and item.components.stackable:StackSize() > n then
        return item.components.stackable:Get(n), n
    end
    local size = item.components.stackable ~= nil and item.components.stackable:StackSize() or 1
    return inv:RemoveItem(item, true), size
end

local function giveNext(inst, cmd)
    local target = nil
    if cmd.guid ~= nil then target = Util.Ent(cmd.guid) end
    if target == nil then target = Util.FindPlayer(cmd.userid, inst) end
    if target == nil then
        Commands.Finish(inst, cmd, false, "nobody to give it to")
        return nil
    end
    local inv = inst.components.inventory
    local want = math.max(1, math.floor(cmd.count or 1))
    local has = countOf(inst, cmd.item)
    local worn = nil
    -- countOf includes what she wears; the worn one is handed over only when
    -- no loose one is carried (an axe in the hand, the backpack on her back).
    if inv:FindItem(function(i) return i.prefab == cmd.item end) == nil then
        for _, it in pairs(inv.equipslots) do
            if it.prefab == cmd.item then worn = it end
        end
        if worn == nil then
            Commands.Finish(inst, cmd, false, "no " .. cmd.item .. " in inventory")
            return nil
        end
    end
    local who = target.name or target.prefab
    -- 261212: a ghost takes only a reviver (Telltale Heart), and taking it
    -- brings them back, the way a player gives one.
    local ghost = target:HasTag("playerghost")
    if ghost then
        local heart = worn == nil and inv:FindItem(function(i) return i.prefab == cmd.item end) or nil
        if heart == nil or not heart:HasTag("reviver") then
            Commands.Finish(inst, cmd, false, who .. " is a ghost and can only take a telltale heart (or another reviver)")
            return nil
        end
    end
    local walk, arrived = walkTo(inst, cmd, target, GIVE_RANGE, who)
    if not arrived then return walk end
    if ghost then
        local heart = inv:FindItem(function(i) return i.prefab == cmd.item end)
        local trader = target.components.trader
        local ok = heart ~= nil and trader ~= nil and trader:AcceptGift(inst, heart, 1)
        if ok then
            Commands.Finish(inst, cmd, true, "gave " .. cmd.item .. " to " .. who .. ": they are coming back to life")
        else
            Commands.Finish(inst, cmd, false, who .. " could not take the " .. cmd.item .. " here (a ghost has to be over land)")
        end
        return nil
    end
    local given, dropped, laid = 0, 0, 0
    local function hand(one, n)
        local tinv = target.components.inventory
        if tinv == nil then
            one.Transform:SetPosition(target.Transform:GetWorldPosition())
            dropped = dropped + n
            return
        end
        -- A backpack (or anything else that goes in no slot) is put on when
        -- that place is free, else it lies at their feet: not "inventory full".
        local ii = one.components.inventoryitem
        if ii ~= nil and ii.cangoincontainer == false then
            local eq = one.components.equippable
            if eq ~= nil and tinv:GetEquippedItem(eq.equipslot) == nil then
                tinv:Equip(one)
                given = given + n
            else
                one.Transform:SetPosition(target.Transform:GetWorldPosition())
                laid = laid + n
            end
            return
        end
        -- A full inventory drops the item at the receiver's feet by itself.
        tinv:GiveItem(one, nil, inst:GetPosition())
        if one:IsValid() and one.components.inventoryitem ~= nil and one.components.inventoryitem.owner == nil then
            dropped = dropped + n
        else
            given = given + n
        end
    end
    if worn ~= nil then
        local slotName = worn.components.equippable ~= nil and worn.components.equippable.equipslot or nil
        local item = slotName ~= nil and inv:Unequip(slotName) or nil
        if item ~= nil then hand(item, 1) end
    else
        local left = math.min(want, has)
        while left > 0 do
            local item = inv:FindItem(function(i) return i.prefab == cmd.item end)
            if item == nil then break end
            local one, n = takeOne(inv, item, left)
            if one == nil then break end
            hand(one, n)
            left = left - n
        end
    end
    local total = given + dropped + laid
    if total == 0 then
        Commands.Finish(inst, cmd, false, "could not hand over " .. cmd.item)
        return nil
    end
    local text = "gave " .. total .. " " .. cmd.item .. " to " .. who
    if laid > 0 then text = text .. " (it is on the ground at their feet: they already wear one)" end
    if dropped > 0 then text = text .. " (" .. dropped .. " dropped at their feet: their inventory is full)" end
    if total < want then text = text .. "; only had " .. total end
    Commands.Finish(inst, cmd, true, text)
    return nil
end

--- 0.3.6 ghost mode: haunt the best way back (sei/ghost.lua). The game's
--- own respawnfromghost listener ends the command (Ghost.Attach) when the
--- haunt takes; a haunt that does not (a touch stone she already used, one
--- that just went out) ends it here.
local function reviveNext(inst, cmd)
    if not inst:HasTag("playerghost") then
        Commands.Finish(inst, cmd, true, "you are not a ghost")
        return nil
    end
    if inst:HasTag("reviving") then return nil end
    local st = cmd.state
    st.tries = (st.tries or 0) + 1
    if st.opt ~= nil and st.tries > REVIVE_TRIES then
        Commands.Finish(inst, cmd, false, "haunting the " .. st.opt.label .. " did not bring you back")
        return nil
    end
    if st.opt == nil then
        local opt, why = Ghost.Pick(inst, cmd.source)
        if opt == nil then
            Commands.Finish(inst, cmd, false, why)
            return nil
        end
        st.opt = opt
    end
    local opt = st.opt
    if opt.k == "effigy" then
        return BufferedAction(inst, nil, ACTIONS.REMOTERESURRECT)
    end
    local target = opt.ent
    if target == nil or not target:IsValid() or target.components.hauntable == nil then
        Commands.Finish(inst, cmd, false, "the " .. opt.label .. " is gone or not ready")
        return nil
    end
    return BufferedAction(inst, target, ACTIONS.HAUNT)
end

--- The command slot's getactionfn (brains/seibrain.lua). Returns a
--- BufferedAction or nil (nil also when the command just finished).
function Commands.NextAction(inst)
    local cmd = inst.sei and inst.sei.cmd or nil
    if cmd == nil then return nil end
    if inst.sg ~= nil and inst.sg:HasStateTag("busy") and cmd.kind ~= "container" and cmd.kind ~= "stew" then return nil end
    if inst:HasTag("playerghost") and not GHOST_OK[cmd.kind] then
        Commands.Finish(inst, cmd, false, GHOST_TEXT)
        return nil
    end
    if cmd.state.deadline ~= nil and cmd.kind ~= "gather" and cmd.kind ~= "container" and cmd.kind ~= "stew" and cmd.kind ~= "give" and GetTime() > cmd.state.deadline then
        Commands.Finish(inst, cmd, false, "timeout: " .. cmd.kind .. " took too long")
        return nil
    end
    local action = nil
    Util.Guard("commands." .. tostring(cmd.kind), function()
        if cmd.kind == "action" then action = actionFor(inst, cmd)
        elseif cmd.kind == "gather" then action = gatherNext(inst, cmd)
        elseif cmd.kind == "build" then action = buildNext(inst, cmd)
        elseif cmd.kind == "container" then action = containerNext(inst, cmd)
        elseif cmd.kind == "lightfire" then action = lightFireNext(inst, cmd)
        elseif cmd.kind == "stew" then action = stewNext(inst, cmd)
        elseif cmd.kind == "give" then action = giveNext(inst, cmd)
        elseif cmd.kind == "revive" then action = reviveNext(inst, cmd)
        end
    end, function(msg)
        Net.ReportError(msg)
        Commands.Finish(inst, cmd, false, "error: " .. tostring(msg))
    end)
    if action ~= nil and inst.sei.cmd == cmd then cmd.state.action = action end
    return action
end

--- Is the slotted command one the DoAction slot runs (vs goto/attack/flee,
--- which the brain runs with dedicated nodes)?
function Commands.IsActionSlot(cmd)
    return cmd ~= nil and (cmd.kind == "action" or cmd.kind == "gather" or cmd.kind == "build" or cmd.kind == "container"
        or cmd.kind == "lightfire" or cmd.kind == "give" or cmd.kind == "stew" or cmd.kind == "revive")
end

-- ── dispatch ────────────────────────────────────────────────────────────────

local function slot(inst, cmd)
    cancelCurrent(inst, "replaced by " .. tostring(cmd.kind))
    -- An order gets her out of bed first (0.3.5: the tree lets her sleep).
    Reflexes.WakeUp(inst)
    cmd.state = {}
    cmd.startedAt = GetTime()
    cmd.state.deadline = GetTime() + (cmd.timeoutS or CMD_TIMEOUT_S)
    inst.sei.cmd = cmd
end

local function dispatch(inst, cmd)
    local kind = cmd.kind
    if inst:HasTag("playerghost") and not GHOST_OK[kind] then
        result(cmd.id, false, GHOST_TEXT)
        return
    end
    if kind == "say" then
        Speak.Say(inst, cmd.text, cmd.announce ~= false and inst.sei.announce)
        result(cmd.id, true, "said")
    elseif kind == "stop" then
        cancelCurrent(inst, "stopped")
        inst.sei.flee = nil
        if cmd.unfollow then inst.sei.follow = nil end
        result(cmd.id, true, "stopped")
    elseif kind == "despawn" then
        result(cmd.id, true, "despawning")
        require("sei/companion").Despawn("bot stop")
    elseif kind == "pause" then
        -- 260725 play/pause: hold the body like a player away from keyboard.
        local paused = cmd.paused and true or false
        if paused and not inst.sei.paused then cancelCurrent(inst, "paused") end
        inst.sei.paused = paused
        if paused and inst.components.combat ~= nil then pcall(function() inst.components.combat:SetTarget(nil) end) end
        result(cmd.id, true, paused and "paused" or "resumed")
    elseif kind == "fight" then
        inst.sei.fight = cmd.enabled and true or false
        result(cmd.id, true, inst.sei.fight and "will fight back when hit" or "will not fight back")
    elseif kind == "follow" then
        local target = cmd.guid ~= nil and Util.Ent(cmd.guid) or Util.FindPlayer(cmd.userid, inst)
        if target == nil then
            result(cmd.id, false, "nobody to follow")
        else
            inst.sei.follow = target
            inst.sei.followDist = cmd.dist or 4
            result(cmd.id, true, "following " .. (target.name or target.prefab))
        end
    elseif kind == "unfollow" then
        inst.sei.follow = nil
        result(cmd.id, true, "stopped following")
    elseif kind == "equip" then
        local item = invItem(inst, cmd.guid)
        if item == nil then
            result(cmd.id, false, "that item is not in the inventory")
        elseif not item:HasTag("_equippable") then
            result(cmd.id, false, item.prefab .. " cannot be equipped")
        else
            local ok = inst.components.inventory:Equip(item)
            -- The habits leave an item the LLM equipped where it is
            -- (Reflexes.CommandHeld) until it equips something else.
            if ok then Reflexes.Hold(inst, item) end
            result(cmd.id, ok and true or false, ok and ("equipped " .. item.prefab) or ("could not equip " .. item.prefab))
        end
    elseif kind == "drop" then
        local item = invItem(inst, cmd.guid)
        if item == nil then
            result(cmd.id, false, "that item is not in the inventory")
        else
            inst.components.inventory:DropItem(item, true, true)
            result(cmd.id, true, "dropped " .. item.prefab)
        end
    elseif kind == "goto" then
        -- A player may be walked to by userid as well as by guid (260909):
        -- the runtime only knows guids inside the 24-unit perception sweep,
        -- and "come here" is asked most often once the body has wandered
        -- OUT of it. userid "" means the nearest player, like follow.
        local target = nil
        if cmd.guid ~= nil then
            target = Util.Ent(cmd.guid)
        elseif cmd.userid ~= nil then
            target = Util.FindPlayer(cmd.userid, inst)
        end
        if cmd.guid ~= nil and target == nil then
            result(cmd.id, false, "that target is gone")
        elseif cmd.userid ~= nil and target == nil then
            result(cmd.id, false, "nobody to walk to")
        else
            slot(inst, cmd)
            cmd.timeoutS = cmd.timeoutS or 30
            cmd.state.deadline = GetTime() + cmd.timeoutS
            cmd.targetEnt = target
        end
    elseif kind == "attack" then
        local target = Util.Ent(cmd.guid)
        if target == nil or target.components.combat == nil then
            result(cmd.id, false, "nothing to attack there")
        elseif target:HasTag("player") and not cmd.pvp then
            result(cmd.id, false, "will not attack a player")
        else
            slot(inst, cmd)
            cmd.timeoutS = 25
            cmd.state.deadline = GetTime() + cmd.timeoutS
            cmd.label = cmd.label or target.prefab
            -- A target that leaves the world alive (a bird flying off, a
            -- rabbit down its hole) is not a kill: only its death is.
            cmd.state.onDeath = function() cmd.state.killed = true end
            cmd.state.deathTarget = target
            inst:ListenForEvent("death", cmd.state.onDeath, target)
            inst.components.combat:SetTarget(target)
        end
    elseif kind == "flee" then
        cancelCurrent(inst, "fleeing")
        inst.sei.flee = GetTime() + (cmd.seconds or 6)
        result(cmd.id, true, "running from danger")
    elseif kind == "action" and cmd.name == "SLEEPIN" and Reflexes.Asleep(inst) then
        result(cmd.id, true, "already asleep")
    elseif kind == "action" or kind == "gather" or kind == "build" or kind == "container" or kind == "lightfire" or kind == "give"
        or kind == "stew" then
        slot(inst, cmd)
    elseif kind == "revive" then
        if not inst:HasTag("playerghost") then
            result(cmd.id, false, "you are not a ghost")
        else
            slot(inst, cmd)
            cmd.timeoutS = cmd.timeoutS or REVIVE_TIMEOUT_S
            cmd.state.deadline = GetTime() + cmd.timeoutS
        end
    elseif kind == "deathmode" then
        -- 0.3.6: the app keeps a dead body as a ghost (it decides; an app
        -- that never says so despawns the corpse and respawns her itself).
        inst.sei.ghostMode = cmd.mode == "ghost"
        result(cmd.id, true, inst.sei.ghostMode and "ghost mode" or "respawn mode")
    elseif kind == "resync" then
        require("sei/perception").RequestFull()
        result(cmd.id, true, "ok")
    else
        result(cmd.id, false, "unknown command " .. tostring(kind))
    end
end

--- The DoAction slot only asks NextAction again once its action ends, and a
--- walk into water or a wall never ends: the locomotor keeps pushing, the
--- action stays valid, and the command (and every command after it) sat
--- there until the app's 96 s timeout, with gather's own deadline never
--- read (0.3.2, seen in the quality eval). So the brain tick watches the
--- walk: a command's own action that has not moved the body for
--- BLOCKED_TICKS is cleared. Gather marks that target out of reach and goes
--- for the next one; every other command ends with cant_reach.
local function superviseWalk(inst, cmd)
    local st = cmd.state
    if cmd.kind == "gather" and st.start ~= nil and GetTime() > st.deadline then
        Commands.GatherGiveUp(inst, cmd)
        pcall(function() inst:ClearBufferedAction() end)
        if inst.components.locomotor ~= nil then pcall(function() inst.components.locomotor:Stop() end) end
        return
    end
    local loco = inst.components.locomotor
    local ba = loco ~= nil and loco.bufferedaction or nil
    if ba == nil or ba ~= st.action or loco.dest == nil or (inst.sg ~= nil and inst.sg:HasStateTag("busy")) then
        st.stillTicks, st.walkX, st.walkZ = 0, nil, nil
        return
    end
    local x, _, z = inst.Transform:GetWorldPosition()
    if st.walkX ~= nil and math.abs(st.walkX - x) < 0.05 and math.abs(st.walkZ - z) < 0.05 then
        st.stillTicks = (st.stillTicks or 0) + 1
    else
        st.stillTicks = 0
    end
    st.walkX, st.walkZ = x, z
    if st.stillTicks < BLOCKED_TICKS then return end
    st.stillTicks, st.walkX, st.walkZ = 0, nil, nil
    local target = ba.target
    local what = target ~= nil and target.prefab or "there"
    local d = target ~= nil and target:IsValid() and (" (" .. Util.Round1(Util.DistXZ(inst, target)) .. " away)") or ""
    print("[sei] blocked walk: " .. cmd.kind .. " to " .. what .. d .. " in " .. tostring(inst.sg ~= nil and inst.sg.currentstate.name))
    if cmd.kind == "gather" then
        markUnreachable(inst, target)
        st.blockedTotal = (st.blockedTotal or 0) + 1
    else
        Commands.Finish(inst, cmd, false, "cant_reach " .. what .. ": blocked by water or walls" .. d)
    end
    -- Clearing the locomotor fails the action, which ends the DoAction node.
    loco:Stop()
    loco:Clear()
end

--- Periodic supervision for the non-DoAction slots (goto arrival, attack
--- outcome, flee expiry). Called from the brain's tick.
function Commands.Tick(inst)
    local sei = inst.sei
    if sei == nil then return end
    if sei.flee ~= nil and GetTime() > sei.flee then sei.flee = nil end
    -- Nothing may sit on the cursor of a body with no hands on a mouse.
    Bag.Settle(inst)
    local cmd = sei.cmd
    if cmd == nil then return end
    if cmd.kind == "goto" then
        local tx, tz
        if cmd.targetEnt ~= nil then
            if not cmd.targetEnt:IsValid() then Commands.Finish(inst, cmd, false, "target is gone") return end
            local _
            tx, _, tz = cmd.targetEnt.Transform:GetWorldPosition()
        else
            tx, tz = cmd.x, cmd.z
        end
        local d = Util.DistXZ(inst, tx, tz)
        if d <= (cmd.range or 2.5) then
            inst.components.locomotor:Stop()
            Commands.Finish(inst, cmd, true, "arrived (" .. Util.Round1(d) .. " away)")
            return
        end
        if GetTime() > cmd.state.deadline then
            inst.components.locomotor:Stop()
            Commands.Finish(inst, cmd, false, "cant_reach: still " .. Util.Round1(d) .. " away after " .. (cmd.timeoutS or 30) .. "s")
            return
        end
        local x, _, z = inst.Transform:GetWorldPosition()
        if inst.sg ~= nil and inst.sg:HasStateTag("waking") then
            cmd.state.still = 0
        elseif cmd.state.lastX ~= nil and math.abs(cmd.state.lastX - x) < 0.05 and math.abs(cmd.state.lastZ - z) < 0.05 then
            cmd.state.still = (cmd.state.still or 0) + 1
            if cmd.state.still > 8 then
                inst.components.locomotor:Stop()
                Commands.Finish(inst, cmd, false, "cant_reach: no path (" .. Util.Round1(d) .. " away, blocked by water or walls)")
                return
            end
        else
            cmd.state.still = 0
        end
        cmd.state.lastX, cmd.state.lastZ = x, z
    elseif cmd.kind == "attack" then
        local target = Util.Ent(cmd.guid)
        local dead = cmd.state.killed or (target ~= nil and target.components.health ~= nil and target.components.health:IsDead())
        if dead then
            inst.components.combat:SetTarget(nil)
            Commands.Finish(inst, cmd, true, "killed " .. (cmd.label or "the target"))
        elseif target == nil or target:IsInLimbo() then
            inst.components.combat:SetTarget(nil)
            Commands.Finish(inst, cmd, false, (cmd.label or "the target") .. " got away (it flew off, hid or left); nothing killed")
        elseif GetTime() > cmd.state.deadline then
            inst.components.combat:SetTarget(nil)
            local left = Util.Round1(target.components.health and target.components.health:GetPercent() * 100 or 0)
            Commands.Finish(inst, cmd, false, "gave up the fight against " .. (target.prefab or "the target") .. " (" .. left .. "% health left)")
        elseif inst.components.combat.target ~= target and not (inst.sg ~= nil and inst.sg:HasStateTag("attack")) then
            inst.components.combat:SetTarget(target)
        end
    elseif Commands.IsActionSlot(cmd) then
        local foe = inst.components.combat ~= nil and inst.components.combat.target or nil
        if foe ~= nil and foe:IsValid() then
            local st, now = cmd.state, GetTime()
            if st.foughtAt ~= nil and now - st.foughtAt < 2 then st.foughtS = (st.foughtS or 0) + (now - st.foughtAt) end
            st.fought, st.foughtAt = foe.prefab, now
        end
        superviseWalk(inst, cmd)
    end
end

-- ── poll loop ───────────────────────────────────────────────────────────────

local function schedule(delay)
    if state.stopped or state.inst == nil then return end
    if state.task ~= nil then state.task:Cancel() end
    state.task = state.inst:DoTaskInTime(delay, function()
        state.task = nil
        Commands.Poll()
    end)
end

function Commands.Poll()
    if state.stopped or state.polling or state.inst == nil or not state.inst:IsValid() then return end
    if not Net.IsConfigured() then schedule(POLL_RETRY_S) return end
    state.polling = true
    Net.Get("/cmd", { since = state.since }, function(resp, ok)
        state.polling = false
        if state.stopped then return end
        if not ok or resp == nil then
            schedule(POLL_RETRY_S)
            return
        end
        for _, cmd in ipairs(resp.cmds or {}) do
            if type(cmd) == "table" then
                if cmd.seq ~= nil and cmd.seq > state.since then state.since = cmd.seq end
                Util.Guard("commands.dispatch", function() dispatch(state.inst, cmd) end, function(msg)
                    Net.ReportError(msg)
                    result(cmd.id, false, "error: " .. tostring(msg))
                end)
            end
        end
        schedule(0)
    end)
end

function Commands.Start(inst)
    Commands.Stop()
    state.inst = inst
    state.since = 0
    state.polling = false
    state.stopped = false
    schedule(0.1)
end

function Commands.Stop()
    state.stopped = true
    if state.task ~= nil then
        state.task:Cancel()
        state.task = nil
    end
    state.inst = nil
    state.polling = false
end

return Commands
