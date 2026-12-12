-- scripts/sei/ghost.lua: ghost mode (helper 0.3.6). When the app asks for it
-- (`deathmode` command), a dead companion stays in the world as a player
-- ghost the way a real player does, until something revives her.
--
-- The body is an ownerless survivor (companion.lua). Dying already turns it
-- into a ghost: SGwilson's death state pushes "makeplayerghost" because
-- player_common sets ghostenabled, and OnMakePlayerGhost
-- (player_common_extensions) only touches player_classified, which every
-- player entity spawns in master_postinit. SerializeUserSession skips an
-- empty userid. What did not work ownerless, and what this module adds:
--
--   * Meat Effigy: Attunable:CanAttune requires a non-empty userid, so she
--     could never link to an effigy (built or attuned). modmain wraps it for
--     sei_companion bodies (Ghost.PatchAttunable).
--   * Touch stones: each player may use each stone once, tracked by the
--     touchstonetracker on the body. Her bodies are never saved, so a fresh
--     body forgot. The ids live here for the server run and go into every
--     new body (Ghost.Attach).
--   * Telltale Heart, Life Giving Amulet, touch stone haunts and the portal
--     need no owner: trader:AcceptGift and hauntable:DoHaunt push
--     "respawnfromghost" on the doer and OnRespawnFromGhost does the rest.
--
-- She also needs to find a way back on her own: the rez sources she has
-- seen are remembered per shard (Ghost.Scan from the brain tick), and the
-- slotted `revive` command (commands.lua) haunts the best one.

local Util = require("sei/util")
local Events = require("sei/events")

local Ghost = {}

local SCAN_RADIUS = 30
local AMULET_RADIUS = 30
-- A touch stone this close wins over a Meat Effigy (the effigy is used up).
local NEAR_STONE = 120
local MAX_KNOWN = 32
-- The host left during her death animation (a few seconds): follow them
-- once she is a ghost, if that comes within this long.
local FOLLOW_AFTER_DEATH_S = 20

-- Module state survives a re-summon on this shard (the body does not).
local known = {}        -- [ent] = true: touch stones, Meat Effigies and portals she has seen
local knownCount = 0
local usedStones = {}   -- [touchstone id] = true: stones she already used this server run
local lastBy = nil      -- how the current revival started (respawnfromghost source)

local KIND_BY_PREFAB = {
    reviver = "heart",
    wortox_reviver = "heart",
    resurrectionstone = "touchstone",
    resurrectionstatue = "effigy",
    amulet = "amulet",
    pocketwatch_revive = "watch",
    pocketwatch_revive_reviver = "watch",
}

local LABEL = {
    touchstone = "touch stone",
    effigy = "Meat Effigy",
    amulet = "Life Giving Amulet",
    portal = "portal",
}

function Ghost.IsGhost(inst)
    return inst ~= nil and inst:IsValid() and inst:HasTag("playerghost")
end

function Ghost.Label(kind)
    return LABEL[kind] or tostring(kind)
end

--- What brought her back, from the respawnfromghost data. A telltale heart
--- is already removed when the event fires (player_common OnGetItem calls
--- item:Remove() before the push), so go by the prefab name, which a removed
--- entity keeps, and only ask a live entity for tags.
function Ghost.KindOf(source, user)
    if source == nil then return "other" end
    local kind = KIND_BY_PREFAB[source.prefab]
    if kind ~= nil then return kind end
    if source:IsValid() then
        if source:HasTag("reviver") then return "heart" end
        if source:HasTag("multiplayer_portal") then return "portal" end
    elseif user ~= nil then
        -- A removed source handed over by a player: a modded heart.
        return "heart"
    end
    return "other"
end

local function remember(ent)
    if known[ent] then return end
    if knownCount >= MAX_KNOWN then
        for e in pairs(known) do
            if not e:IsValid() then known[e] = nil knownCount = knownCount - 1 end
        end
        if knownCount >= MAX_KNOWN then return end
    end
    known[ent] = true
    knownCount = knownCount + 1
end

local REZ_TAGS = { "resurrector" }
local REZ_CANT = { "INLIMBO" }

--- Note the touch stones and effigies around her. Cheap (one tag query);
--- called from the brain tick every couple of seconds, alive or not.
function Ghost.Scan(inst)
    local x, y, z = inst.Transform:GetWorldPosition()
    for _, v in ipairs(TheSim:FindEntities(x, y, z, SCAN_RADIUS, REZ_TAGS, REZ_CANT)) do
        if v.prefab == "resurrectionstone" or v.prefab == "resurrectionstatue" then remember(v) end
    end
end

local function instantRez(ent)
    local h = ent ~= nil and ent.components.hauntable or nil
    return h ~= nil and h.hauntvalue == TUNING.HAUNT_INSTANT_REZ
end

local function stoneUsable(inst, ent)
    if inst.CanUseTouchStone ~= nil and not inst:CanUseTouchStone(ent) then return false, "spent" end
    if ent._task ~= nil or not instantRez(ent) then return false, "charging" end
    return true
end

--- Every way back she can use right now, best first, plus counts of the
--- known touch stones she cannot (used by her before, or recharging).
--- Options: { k, ent?, d?, label }.
function Ghost.Options(inst)
    local opts = {}
    local spent, charging = 0, 0
    -- An amulet she wore drops where she died; any one on the ground works.
    local x, y, z = inst.Transform:GetWorldPosition()
    for _, v in ipairs(TheSim:FindEntities(x, y, z, AMULET_RADIUS, REZ_TAGS, REZ_CANT)) do
        if v.prefab == "amulet" and instantRez(v) and v.components.inventoryitem ~= nil
            and v.components.inventoryitem.owner == nil then
            opts[#opts + 1] = { k = "amulet", ent = v, d = Util.DistXZ(inst, v) }
            break
        end
    end
    local stones = {}
    for ent in pairs(known) do
        if not ent:IsValid() then
            known[ent] = nil
            knownCount = knownCount - 1
        elseif ent.prefab == "resurrectionstone" then
            local ok, why = stoneUsable(inst, ent)
            if ok then
                stones[#stones + 1] = { k = "touchstone", ent = ent, d = Util.DistXZ(inst, ent) }
            elseif why == "spent" then
                spent = spent + 1
            else
                charging = charging + 1
            end
        end
    end
    table.sort(stones, function(a, b) return a.d < b.d end)
    local attuner = inst.components.attuner
    local effigy = attuner ~= nil and attuner:GetAttunedTarget("remoteresurrector") or nil
    if effigy ~= nil and not effigy:IsValid() then effigy = nil end
    if stones[1] ~= nil and stones[1].d <= NEAR_STONE then opts[#opts + 1] = table.remove(stones, 1) end
    if effigy ~= nil then opts[#opts + 1] = { k = "effigy", d = Util.DistXZ(inst, effigy) } end
    for _, s in ipairs(stones) do opts[#opts + 1] = s end
    -- The portal revives only on worlds set up that way (hauntable rez).
    local portal = TheSim:FindFirstEntityWithTag("multiplayer_portal")
    if portal ~= nil and instantRez(portal) then
        opts[#opts + 1] = { k = "portal", ent = portal, d = Util.DistXZ(inst, portal) }
    end
    for _, o in ipairs(opts) do o.label = LABEL[o.k] end
    return opts, spent, charging
end

--- The wire shape of Options (perception self.rez, the `ghost` event).
function Ghost.Wire(inst)
    local opts, spent, charging = Ghost.Options(inst)
    local out = {}
    for i, o in ipairs(opts) do
        if i > 6 then break end
        out[#out + 1] = { k = o.k, d = o.d ~= nil and Util.Round1(o.d) or nil }
    end
    return { rez = out, spent = spent, charging = charging }
end

--- The option the revive command goes for: `kind` if given and available,
--- else the best one. Returns option or nil, why.
function Ghost.Pick(inst, kind)
    local opts, spent, charging = Ghost.Options(inst)
    for _, o in ipairs(opts) do
        if kind == nil or kind == "" or o.k == kind then return o end
    end
    if kind ~= nil and kind ~= "" then
        return nil, "no " .. Ghost.Label(kind) .. " you can use"
            .. (#opts > 0 and (" (you could use the " .. opts[1].label .. ")") or "")
    end
    local why = "nothing you know of can revive you here: no touch stone you have seen, no Meat Effigy linked to you, no Life Giving Amulet on the ground"
    if spent > 0 then why = why .. "; you already used the " .. spent .. " touch stone" .. (spent == 1 and "" or "s") .. " you know" end
    if charging > 0 then why = why .. "; " .. charging .. " touch stone" .. (charging == 1 and " is" or "s are") .. " recharging" end
    return nil, why .. ". A player can give you a telltale heart"
end

--- On every new body: what this server run remembers about it, and the
--- ghost / revival events.
function Ghost.Attach(inst)
    lastBy = nil
    local tracker = inst.components.touchstonetracker
    if tracker ~= nil then
        for id in pairs(usedStones) do tracker.used[id] = true end
    end
    inst:ListenForEvent("usedtouchstone", function(_, stone)
        Util.Guard("ghost.usedstone", function()
            if stone ~= nil and stone.GetTouchStoneID ~= nil then
                local id = stone:GetTouchStoneID()
                if id ~= nil and id > 0 then usedStones[id] = true end
            end
        end, require("sei/net").ReportError)
    end)
    inst:ListenForEvent("ms_becameghost", function(body)
        Util.Guard("ghost.became", function()
            local x, _, z = body.Transform:GetWorldPosition()
            local w = Ghost.Wire(body)
            if body.sei ~= nil then
                body.sei.rez = w
                body.sei.flee = nil
                -- Whatever she was doing alive ends with the death.
                local cmd = body.sei.cmd
                if cmd ~= nil and cmd.kind ~= "revive" then
                    require("sei/commands").Finish(body, cmd, false, "interrupted: you died")
                end
            end
            Events.Post("ghost", {
                x = Util.Round1(x), z = Util.Round1(z),
                rez = w.rez, spent = w.spent, charging = w.charging,
                loading = body.loading_ghost == true,
                caves = TheWorld:HasTag("cave"),
            })
            -- The host left this shard while she was dying: follow now
            -- (companion.lua OnPlayerMigrating), unless it was long ago.
            local later = body.sei ~= nil and body.sei.followAfterDeath or nil
            if later ~= nil then
                body.sei.followAfterDeath = nil
                if GetTime() - later.at <= FOLLOW_AFTER_DEATH_S then
                    body:DoTaskInTime(0, function()
                        local Companion = require("sei/companion")
                        if Companion.inst ~= body or not body:IsValid() or not body:HasTag("playerghost") then return end
                        print("[sei] the host left while she was dying; the ghost follows to shard " .. later.move.worldid)
                        Companion.Despawn("followed host", { migrate = later.move })
                    end)
                end
            end
        end, require("sei/net").ReportError)
    end)
    inst:ListenForEvent("respawnfromghost", function(body, data)
        Util.Guard("ghost.respawning", function()
            if not body:HasTag("playerghost") then return end
            lastBy = Ghost.KindOf(data ~= nil and data.source or nil, data ~= nil and data.user or nil)
            if body.sei ~= nil then body.sei.followAfterDeath = nil end
            local cmd = body.sei ~= nil and body.sei.cmd or nil
            if cmd ~= nil and cmd.kind == "revive" then
                require("sei/commands").Finish(body, cmd, true, "coming back to life (" .. lastBy .. ")")
            end
        end, require("sei/net").ReportError)
    end)
    inst:ListenForEvent("ms_respawnedfromghost", function(body)
        Util.Guard("ghost.revived", function()
            local h = body.components.health
            if body.sei ~= nil then body.sei.rez = nil end
            Events.Post("revived", {
                by = lastBy or "other",
                hp = h ~= nil and Util.Round1(h.currenthealth) or 0,
                hpmax = h ~= nil and Util.Round1(h:GetMaxWithPenalty()) or 0,
            })
            lastBy = nil
        end, require("sei/net").ReportError)
    end)
end

--- Turn a fresh body into a ghost without a death (a ghost that followed
--- the host to the other shard). The same path the game takes for a player
--- loaded from a save as a ghost (player_common OnLoad).
function Ghost.Become(inst)
    if inst:HasTag("playerghost") then return end
    inst:PushEvent("makeplayerghost", { loading = true })
end

--- Attunable:CanAttune wants a userid, which the ownerless body does not
--- have (it is ""). Let sei_companion bodies attune like a player. Their
--- links are not saved: Attunable:OnSave writes userids, and hers is "",
--- which on load would sit in attuned_userids and link whichever ownerless
--- body (any companion's) turned up next. OnSave and OnLoad drop "".
local function realLinks(links)
    local out = {}
    for _, v in ipairs(links) do
        if type(v) == "string" and v ~= "" then out[#out + 1] = v end
    end
    return out
end

function Ghost.PatchAttunable(self)
    local save = self.OnSave
    self.OnSave = function(s)
        local data = save(s)
        if data ~= nil and data.links ~= nil then
            data.links = realLinks(data.links)
            if #data.links == 0 then return nil end
        end
        return data
    end
    local load = self.OnLoad
    self.OnLoad = function(s, data, ...)
        if data ~= nil and data.links ~= nil then data.links = realLinks(data.links) end
        return load(s, data, ...)
    end
    local can = self.CanAttune
    self.CanAttune = function(s, player)
        if player ~= nil and player:HasTag("sei_companion") then
            return player.components.attuner ~= nil and not s:IsAttuned(player)
        end
        return can(s, player)
    end
    local removed = self.onplayerremoved
    self.onplayerremoved = function(player, ...)
        if player ~= nil and player:HasTag("sei_companion") then
            self.attuned_players[player] = nil
            return
        end
        return removed(player, ...)
    end
end

-- Test seam (sweep probes): forget what this server run remembers.
function Ghost.Reset()
    known, knownCount, usedStones, lastBy = {}, 0, {}, nil
end

return Ghost
