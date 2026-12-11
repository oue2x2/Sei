-- scripts/sei/leader.lua: keep up with the player the body follows (261212).
--
-- A real player keeps up with a friend by hand: jumps into the wormhole
-- after them, hops onto their boat, runs along after a Lazy Deserter or a
-- beefalo ride. The body only has Follow, which walks, so it used to stay
-- behind for good. Two jobs here, run from the brain tick:
--
--   catch-up   the leader is far (FAR) and walking has not brought the body
--              closer for a while (STUCK_S), or the leader is very far
--              (VERY_FAR, a wormhole or teleport). Then the body reappears
--              on walkable ground near the leader, out of their view when
--              there is room (it walks the last stretch in by Follow). Only
--              while nothing else runs: no order, no fight, not asleep, not
--              fleeing, no survival reflex (light, warmth, run away).
--              Never onto a boat: while the leader is at sea the body waits
--              where it is and catches up once they land.
--   ghost      the leader died and is a ghost now, or came back: one event
--              each way, so the brain knows (and can offer a Telltale Heart).
--
-- Events (PROTOCOL.md): `caughtup` {player, userid, dist, why}, and
-- `leaderghost` {player, userid, ghost}.

local Events = require("sei/events")
local Util = require("sei/util")

local Leader = {}

-- Distances are world units (a tile is 4).
Leader.FAR = 30
Leader.VERY_FAR = 64
Leader.STUCK_S = 8
Leader.VERY_FAR_S = 2
-- Closer by this much since the last check counts as walking in.
Leader.PROGRESS = 3
Leader.COOLDOWN_S = 10
-- Out of the leader's view first (the screen shows about 20 units around
-- them), nearer when there is no clear spot that far.
local RADII = { 22, 16, 11, 7, 4 }

local function landed(p)
    if p:IsInLimbo() or p:GetCurrentPlatform() ~= nil then return false end
    local x, _, z = p.Transform:GetWorldPosition()
    return TheWorld.Map:IsPassableAtPoint(x, 0, z, false, true)
end

local function busy(inst, reflex)
    local sei = inst.sei
    if sei.paused or sei.cmd ~= nil then return true end
    if sei.flee ~= nil and GetTime() < sei.flee then return true end
    -- A survival reflex holds the body (running from a fight on low health,
    -- walking to a light, warming at a fire): a teleport would undo it and
    -- the reflex would walk back, every cooldown (review 261212).
    if reflex ~= nil and reflex(inst) then return true end
    if inst.components.health ~= nil and inst.components.health:IsDead() then return true end
    local c = inst.components.combat
    if c ~= nil and c.target ~= nil then return true end
    if inst.sg ~= nil and (inst.sg:HasStateTag("sleeping") or inst.sg:HasStateTag("dead") or inst.sg:HasStateTag("jumping")) then
        return true
    end
    return false
end

--- A spot near `leader` the body can stand on with a clear walk to them.
function Leader.SpotNear(leader)
    local pos = leader:GetPosition()
    local behind = (leader.Transform:GetRotation() + 180) * DEGREES
    for _, r in ipairs(RADII) do
        local off = FindWalkableOffset(pos, behind, r, 12, true, false, nil, false, false)
        if off ~= nil then return pos + off end
    end
    return nil
end

--- Put the body at `spot` the way a teleport does (no fall, no animation).
local function moveTo(inst, spot)
    if inst.components.locomotor ~= nil then inst.components.locomotor:Stop() end
    inst:ClearBufferedAction()
    if inst.Physics ~= nil then
        inst.Physics:Teleport(spot.x, 0, spot.z)
    else
        inst.Transform:SetPosition(spot.x, 0, spot.z)
    end
    if inst.sg ~= nil and not inst.sg:HasStateTag("idle") then inst.sg:GoToState("idle") end
end

local function catchUp(inst, st, leader, now, reflex)
    if busy(inst, reflex) or not landed(leader) then
        st.farSince, st.best = nil, nil
        return
    end
    local d = math.sqrt(inst:GetDistanceSqToInst(leader))
    if d < Leader.FAR then
        st.farSince, st.best = nil, nil
        return
    end
    if st.farSince == nil then
        st.farSince, st.best, st.bestAt = now, d, now
        return
    end
    -- Walking in: give it time.
    if d < st.best - Leader.PROGRESS then
        st.best, st.bestAt = d, now
    end
    local wait = d >= Leader.VERY_FAR and Leader.VERY_FAR_S or Leader.STUCK_S
    if now - st.bestAt < wait and now - st.farSince < wait * 4 then return end
    if st.lastAt ~= nil and now - st.lastAt < Leader.COOLDOWN_S then return end
    local spot = Leader.SpotNear(leader)
    if spot == nil then return end
    st.lastAt = now
    st.farSince, st.best = nil, nil
    moveTo(inst, spot)
    print("[sei] caught up with " .. tostring(leader.name) .. " from " .. tostring(Util.Round1(d)) .. " away")
    Events.Post("caughtup", {
        player = leader.name or "", userid = leader.userid or "", dist = Util.Round1(d),
        why = d >= Leader.VERY_FAR and "far" or "stuck",
    })
end

local function watchGhost(st, leader)
    local ghost = leader:HasTag("playerghost")
    if st.ghostOf == leader and st.ghost == ghost then return end
    local first = st.ghostOf ~= leader
    st.ghostOf, st.ghost = leader, ghost
    -- A new leader who is already alive is not news.
    if first and not ghost then return end
    Events.Post("leaderghost", { player = leader.name or "", userid = leader.userid or "", ghost = ghost })
end

--- One brain tick. `st` is the brain's own table (kept across ticks);
--- `reflex(inst)` says a survival reflex is holding the body.
function Leader.Tick(inst, st, now, reflex)
    local sei = inst.sei
    local leader = sei ~= nil and sei.follow or nil
    if leader == nil or not leader:IsValid() or leader == inst then
        st.farSince, st.best = nil, nil
        return
    end
    watchGhost(st, leader)
    catchUp(inst, st, leader, now, reflex)
end

return Leader
