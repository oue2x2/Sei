-- scripts/sei/companion.lua: spawn and despawn the companion body.
--
-- The body is a vanilla survivor prefab spawned ownerless on the master sim
-- (the FAtiMA-DST / DST-AICompanion approach, both MIT): every server-side
-- component a player has (locomotor, combat, inventory, builder, eater,
-- health, hunger, sanity, talker, ...) comes with it and no client needs the
-- mod. Klei's OnSetOwner is what normally sets inst.name / inst.userid; we
-- set the name ourselves and leave userid empty.
--
-- Despawn drops the inventory (the body is never saved, so anything it
-- carries would vanish with it) and removes the entity inside pcall: the
-- ownerless OnRemoveEntity path is one of the M3 spikes. If Remove throws,
-- the fallback parks the body far away with its brain stopped.
-- A follow to the other shard (261212) packs the inventory instead
-- (sei/carry.lua) and the new body there unpacks it.

local Net = require("sei/net")
local Util = require("sei/util")
local Events = require("sei/events")
local Perception = require("sei/perception")
local Commands = require("sei/commands")
local Survivors = require("sei/survivors")
local Reflexes = require("sei/reflexes")
local Carry = require("sei/carry")
local Ghost = require("sei/ghost")

local Companion = {}

Companion.inst = nil

local PARK_DISTANCE = 4000

local function spawnPoint(near)
    if near ~= nil and near:IsValid() then
        local x, y, z = near.Transform:GetWorldPosition()
        local ang = math.random() * 2 * math.pi
        local px, pz = x + 2.5 * math.cos(ang), z + 2.5 * math.sin(ang)
        if TheWorld.Map:IsPassableAtPoint(px, 0, pz) then return px, y, pz end
        return x, y, z
    end
    local portal = TheSim:FindFirstEntityWithTag("multiplayer_portal")
    if portal ~= nil then return portal.Transform:GetWorldPosition() end
    return 0, 0, 0
end

--- Spawn the body per the watcher's offer. Returns the entity or nil, reason.
function Companion.Summon(offer)
    if Companion.inst ~= nil and Companion.inst:IsValid() then
        Companion.Despawn("re-summon")
    end
    local prefab = Survivors.IsEligible(offer.prefab) and offer.prefab or Survivors.DEFAULT
    local near = Util.FindPlayer(offer.nearUserid)
    local inst = SpawnPrefab(Survivors.GamePrefab(prefab))
    if inst == nil then return nil, "SpawnPrefab(" .. Survivors.GamePrefab(prefab) .. ") returned nil" end
    local x, y, z = spawnPoint(near)
    inst.Transform:SetPosition(x, y, z)
    inst.name = tostring(offer.name or "Sei")
    inst:AddTag("sei_companion")
    if inst.components.skinner ~= nil then
        pcall(function() inst.components.skinner:SetSkinMode("normal_skin") end)
    end
    inst.entity:SetCanSleep(false)
    inst.persists = false
    inst.sei = {
        prefab = prefab,
        announce = offer.announce ~= false,
        cmd = nil,
        follow = near,
        followDist = 4,
        fight = true,
        flee = nil,
        paused = false,
        -- 261212: Sei re-summons her beside the host on the other
        -- shard when the host she follows takes stairs or a sinkhole.
        shardFollow = offer.shardFollow == true,
        -- 0.3.6: the app keeps her as a ghost when she dies (the
        -- `deathmode` command; a ghost that followed the host is one).
        ghostMode = offer.ghost == true,
    }
    Companion.inst = inst
    -- What the body carried on the shard it came from (a follow).
    local carried = 0
    if type(offer.carry) == "table" then
        local restored, lost = Carry.Unpack(inst, offer.carry)
        carried = restored
        if lost > 0 then print("[sei] carry: " .. tostring(lost) .. " items did not come back") end
    end
    -- A survivor's stategraph (SGwilson) has no "doattack" handler: players
    -- swing through the ATTACK action. The brain's ChaseAndAttack (and the
    -- attack command) call combat:TryAttack, which only pushes "doattack",
    -- so without this the body chased and stood beside its target without
    -- ever hitting it (measured headless 260926: a spider at 0.8 m stayed at
    -- full health for 10 s). Translate it into the action a player would do.
    inst:ListenForEvent("doattack", function(body, data)
        local target = data ~= nil and data.target or (body.components.combat ~= nil and body.components.combat.target)
        if target == nil or not target:IsValid() or body.sg == nil then return end
        if body.sg:HasStateTag("attack") or body.sg:HasStateTag("busy") then return end
        if body.components.health ~= nil and body.components.health:IsDead() then return end
        body:PushBufferedAction(BufferedAction(body, target, ACTIONS.ATTACK))
    end)
    Reflexes.Attach(inst)
    Events.Attach(inst)
    Ghost.Attach(inst)
    Perception.Start(inst)
    Commands.Start(inst)
    local ok, err = pcall(function()
        inst:SetBrain(require("brains/seibrain"))
        inst:RestartBrain()
    end)
    if not ok then
        Net.ReportError("SetBrain failed: " .. tostring(err))
        Companion.Despawn("brain failed")
        return nil, "brain failed: " .. tostring(err)
    end
    -- 0.3.6: a ghost that followed the host between shards stays a ghost
    -- (no free revival by taking the stairs).
    if offer.ghost == true then
        local gok, gerr = pcall(function() Ghost.Become(inst) end)
        if not gok then Net.ReportError("ghost on arrival failed: " .. tostring(gerr)) end
    end
    Events.Post("spawned", {
        guid = inst.GUID,
        prefab = prefab,
        name = inst.name,
        x = Util.Round1(x), z = Util.Round1(z),
        session = TheNet.GetSessionIdentifier ~= nil and TheNet:GetSessionIdentifier() or "",
        world = TheNet.GetServerName ~= nil and TheNet:GetServerName() or "",
        near = near ~= nil and near.userid or "",
        mod = require("sei/version"),
        carried = carried,
        caves = TheWorld:HasTag("cave"),
        ghost = inst:HasTag("playerghost"),
        -- 0.3.6: does this world make ghosts at all (world setting, game mode)?
        ghosts = inst.ghostenabled == true,
    })
    return inst
end

--- 261212: the host she follows is leaving this shard (stairs, sinkhole,
--- a cave-to-surface warp). Called from the world event guard in modmain
--- with the migrate event's data, before the host's entity goes.
function Companion.OnPlayerMigrating(data)
    local inst = Companion.inst
    if inst == nil or not inst:IsValid() or inst.sei == nil or not inst.sei.shardFollow then return end
    local who = data ~= nil and data.player or nil
    if who == nil or who == inst or who ~= inst.sei.follow then return end
    local dying = inst.components.health ~= nil and inst.components.health:IsDead()
    -- 0.3.6 ghost mode: the host left during her death animation. She
    -- becomes a ghost in a moment; she follows then (sei/ghost.lua), or
    -- she would float alone on a shard nobody is on.
    if dying and inst.sei.ghostMode and not inst:HasTag("playerghost") then
        inst.sei.followAfterDeath = {
            at = GetTime(),
            move = {
                userid = who.userid or "",
                name = who.name or "",
                worldid = data.worldid ~= nil and tostring(data.worldid) or "",
                from = TheShard ~= nil and tostring(TheShard:GetShardId()) or "",
                ghost = true,
            },
        }
        return
    end
    if dying then return end
    -- 0.3.6: a ghost (health above 0 again, so not IsDead) follows only in
    -- ghost mode, and arrives as a ghost. In respawn mode the app is about
    -- to respawn her next to the host anyway; mid-revival she stays.
    local ghost = inst:HasTag("playerghost")
    if ghost and (not inst.sei.ghostMode or inst:HasTag("reviving")) then return end
    local move = {
        userid = who.userid or "",
        name = who.name or "",
        worldid = data.worldid ~= nil and tostring(data.worldid) or "",
        from = TheShard ~= nil and tostring(TheShard:GetShardId()) or "",
        ghost = ghost or nil,
    }
    print("[sei] " .. tostring(move.name) .. " is leaving for shard " .. move.worldid .. ", the body follows")
    -- Next tick: this runs inside the migrator's event push. A body that
    -- died in between stays a death (the respawn finds the host), and its
    -- things stay at the corpse.
    TheWorld:DoTaskInTime(0, function()
        if Companion.inst ~= inst or not inst:IsValid() then return end
        if inst.components.health ~= nil and inst.components.health:IsDead() then return end
        Companion.Despawn("followed host", { migrate = move })
    end)
end

--- Remove the body. Safe to call twice. opts.migrate (a follow to the
--- other shard): pack what she carries into the `despawned` event instead
--- of dropping it.
function Companion.Despawn(reason, opts)
    local inst = Companion.inst
    Companion.inst = nil
    -- Every teardown step is guarded (260909): Despawn also runs from inside
    -- a QueryServer callback (the dead-runtime watchdog), where a throw is
    -- swallowed by the caller's pcall. One failing step used to leave a
    -- brainless body standing with Companion.inst already nil.
    local function step(label, fn)
        local ok, err = pcall(fn)
        if not ok then print("[sei] despawn: " .. label .. " failed: " .. tostring(err)) end
    end
    step("Commands.Stop", function() Commands.Stop() end)
    step("Perception.Stop", function() Perception.Stop() end)
    step("Events.Detach", function() Events.Detach() end)
    if inst == nil or not inst:IsValid() then
        Net.Reset()
        print("[sei] despawned (" .. tostring(reason or "") .. "): no live body")
        return
    end
    step("Reflexes.ReleaseFires", function() Reflexes.ReleaseFires(inst) end)
    pcall(function() inst:StopBrain() end)
    pcall(function() inst:ClearBufferedAction() end)
    if inst.components.locomotor ~= nil then pcall(function() inst.components.locomotor:Stop() end) end
    if inst.components.combat ~= nil then pcall(function() inst.components.combat:SetTarget(nil) end) end
    -- Out of bed first, like a leaving player (player_common OnDespawn): a
    -- body removed while asleep leaves the tent or bedroll "occupied" for
    -- good, and its next hit or fire wakes a sleeper that no longer exists.
    if inst.sleepingbag ~= nil then
        local bed = inst.sleepingbag
        pcall(function() bed.components.sleepingbag:DoWakeUp(true) end)
        inst.sleepingbag = nil
    end
    local gone = { reason = tostring(reason or "") }
    local dead = inst.components.health ~= nil and inst.components.health:IsDead()
    if opts ~= nil and opts.migrate ~= nil and not dead then
        gone.migrate = opts.migrate
        step("Carry.Pack", function()
            -- Like a player's migration (player_common), irreplaceable
            -- things (Eye Bone, Glommer's Flower, ...) stay on this shard.
            if inst.components.inventory ~= nil then
                inst.components.inventory:DropEverythingWithTag("irreplaceable")
            end
            local recs, items, idx = Carry.Pack(inst)
            if recs == nil then
                print("[sei] carry: dropping instead (" .. tostring(items) .. ")")
                return
            end
            -- Stashed, not deleted: the new body's confirm removes them, no
            -- confirm drops them here (carry.lua).
            Carry.Stash(inst, recs, items, idx)
            gone.carry = recs
        end)
    end
    if inst.components.inventory ~= nil then
        pcall(function() inst.components.inventory:DropEverything() end)
    end
    -- Tell the runtime before the transport goes; the POST is async and the
    -- callback may never fire, which is fine. One event for a follow too
    -- (two POSTs can arrive in either order).
    step("Events.Post", function() Events.Post("despawned", gone) end)
    -- Remove tells everything listening for her "onremove" before it takes
    -- her apart, and one handler that throws stops it half way: the body is
    -- out of the entity list but never retired, and the shard's Lua stopped
    -- answering summons after it (deep sweep 261212: a boss that left the
    -- world while it still had her as its target left a combat handler with
    -- no replica behind). Run each handler guarded, so the removal finishes.
    pcall(function()
        local listeners = inst.event_listeners ~= nil and inst.event_listeners.onremove or nil
        for who, fns in pairs(listeners or {}) do
            for i, fn in ipairs(fns) do
                fns[i] = function(...)
                    local ok, err = pcall(fn, ...)
                    if not ok then print("[sei] removal: skipped a handler of " .. tostring(who) .. " that threw (" .. tostring(err) .. ")") end
                end
            end
        end
    end)
    local ok, err = xpcall(function() inst:Remove() end, debug.traceback)
    if ok then print("[sei] despawned (" .. tostring(reason or "") .. "): body removed") end
    if not ok then
        print("[sei] Remove() failed, parking the body: " .. tostring(err))
        pcall(function()
            inst.Transform:SetPosition(PARK_DISTANCE, 0, PARK_DISTANCE)
            inst:AddTag("INLIMBO")
            inst:Hide()
        end)
    end
    -- Give the despawned POST a moment on the wire before the link is dropped.
    -- Only drop the link this body was using: a re-summon configures the next
    -- runtime's link right after this returns, and resetting blindly a second
    -- later cut that one off (260909).
    local tok = Net.token
    if TheWorld ~= nil then
        TheWorld:DoTaskInTime(1, function()
            if Net.token == tok then Net.Reset() end
        end)
    else
        Net.Reset()
    end
end

-- The runtime died under the body (Sei quit, the bot crashed, the port went
-- away): after enough consecutive transport failures the body is removed,
-- so a brain-dead survivor never stands in the world (260909, measured on the
-- first two-companion attempt).
Net.onDead = function()
    if Companion.IsLive() then
        print("[sei] runtime stopped answering, despawning the body")
        Companion.Despawn("runtime gone")
    end
end

function Companion.IsLive()
    return Companion.inst ~= nil and Companion.inst:IsValid()
end

return Companion
