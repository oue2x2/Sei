-- modmain.lua: the Sei companion helper (server-only).
--
-- Inert unless the Sei desktop app answers on a discovery port: every 2 s
-- the master sim sends GET http://127.0.0.1:<port>/hello?q=<json> carrying
-- the world's session id, name, day, season, phase and players. The reply is
-- `{ok, app="sei"}` (idle) or the same plus `summon={token, botPort, name,
-- prefab, nearUserid, announce}`, and on a summon the body is spawned beside
-- that player and wired to the bot runtime on botPort (see PROTOCOL.md).
--
-- There is no port setting (260909). Sei binds the first free port in PORTS
-- and this side probes ALL of them every beat until one answers with
-- app == "sei", then sticks to it; three misses in a row send it back to
-- probing. A stranger on one of the ports never gets adopted because the
-- app field is required. Cost while Sei is closed: five refused loopback
-- connections every 2 s.
--
-- Chat capture wraps GLOBAL.Networking_Say (the 9-arg signature; the engine
-- calls it on the server for every chat line). The assignment has to happen
-- from THIS environment (mod env) onto GLOBAL, or the game keeps calling the
-- original.
--
-- Everything else lives under scripts/sei/ (loaded with require into the
-- game environment) and scripts/brains/seibrain.lua.

local GLOBAL = GLOBAL
local TheNet = GLOBAL.TheNet
local TheSim = GLOBAL.TheSim
local require = GLOBAL.require
local json = GLOBAL.json
local pcall = GLOBAL.pcall
local tostring = GLOBAL.tostring
local type = GLOBAL.type

-- MIRROR: DST_DISCOVERY_PORTS in src/shared/dstIpc.ts.
local PORTS = { 27424, 27425, 27426, 27427, 27428 }
local ANNOUNCE = GetModConfigData("announce")
if ANNOUNCE == nil then ANNOUNCE = true end
local HEARTBEAT_S = 2
local MOD_VERSION = require("sei/version")
-- A request that has not called back for this long is written off, so one
-- hung QueryServer cannot silence a port forever.
local INFLIGHT_STALE_S = 10
local MISSES_BEFORE_PROBE = 3

local function log(msg)
    print("[sei] " .. tostring(msg))
end

-- ── a body that reaches a client before the world's network entity ─────────
-- (261212) Runs on EVERY instance, before the client return below: the crash
-- it prevents is on the host's own game client, which loads this mod too.
-- A client builds every survivor it receives from the server, and the
-- survivor constructor (player_common) adds frostybreather, whose ctor reads
-- GetLocalTemperature -> GetTemperatureAtXZ, which indexes TheWorld.net. On a
-- client TheWorld.net is the replicated world network entity (forest_network
-- / cave_network), nil until it arrives. A real player never reaches a client
-- before it (the client asks for its own player only once TheWorld.net exists,
-- and sees others only in range of that player), but the companion is an
-- ownerless survivor that never sleeps, and coming back up from the caves to
-- a surface where she stands crashed the game at
-- temperatureoverrider.lua:30 "attempt to index field 'net'". Until the
-- network entity is in, no fumarole data exists on that client either, so
-- the world temperature is the same answer vanilla gives without it.
local function guardTemperatureBeforeWorldNet()
    require("components/temperatureoverrider") -- defines the global (componentutil does the same)
    local orig = GLOBAL.GetTemperatureAtXZ
    if type(orig) ~= "function" then return end
    GLOBAL.GetTemperatureAtXZ = function(x, z)
        local world = GLOBAL.TheWorld
        if world ~= nil and world.net == nil and world.state ~= nil then
            return world.state.temperature
        end
        return orig(x, z)
    end
end
local okGuard, errGuard = pcall(guardTemperatureBeforeWorldNet)
if not okGuard then log("temperature guard not installed: " .. tostring(errGuard)) end

-- Only the master simulation runs bodies and talks to Sei. A pure client
-- (someone who joined a friend's world) does nothing here.
if not (TheNet ~= nil and TheNet:GetIsServer()) then
    log("client instance, helper idle")
    return
end

-- ── chat capture ────────────────────────────────────────────────────────────
-- Installed once, at load: Networking_Say is a plain global, so the wrapper
-- is in place before the first line is said.
local oldSay = GLOBAL.Networking_Say
GLOBAL.Networking_Say = function(guid, userid, name, prefab, message, colour, whisper, isemote, user_vanity)
    if not isemote then
        pcall(function()
            require("sei/events").OnChat(guid, userid, name, prefab, message, whisper)
        end)
    end
    return oldSay(guid, userid, name, prefab, message, colour, whisper, isemote, user_vanity)
end

-- ── heartbeat ───────────────────────────────────────────────────────────────

local activePort = nil      -- the port that last answered as Sei
local misses = 0            -- consecutive failures on activePort
local inflight = {}         -- port -> GetTime() the request left

local function shardId()
    local shard = GLOBAL.TheShard
    if shard == nil or shard.GetShardId == nil then return nil end
    local ok, id = pcall(function() return shard:GetShardId() end)
    return ok and id ~= nil and tostring(id) or nil
end

local function helloBody()
    local TheWorld = GLOBAL.TheWorld
    local ws = TheWorld and TheWorld.state or {}
    local players = {}
    for _, p in ipairs(GLOBAL.AllPlayers or {}) do
        -- A player fading out at the stairs (playerspawner's _despawning,
        -- 13 frames) is leaving: listing them sent a follow back here.
        if p:IsValid() and not p:HasTag("sei_companion") and not p._despawning then
            players[#players + 1] = { userid = p.userid or "", name = p.name or "", prefab = p.prefab }
        end
    end
    local Companion = require("sei/companion")
    return {
        session = TheNet.GetSessionIdentifier ~= nil and TheNet:GetSessionIdentifier() or "",
        world = TheNet.GetServerName ~= nil and TheNet:GetServerName() or "",
        day = (ws.cycles or 0) + 1,
        season = ws.season or "",
        phase = ws.phase or "",
        players = players,
        ismastersim = TheWorld ~= nil and TheWorld.ismastersim or false,
        caves = TheWorld ~= nil and TheWorld:HasTag("cave") or false,
        -- A world with caves runs this helper on BOTH server shards (forest
        -- master + caves), each heartbeating with its own players. Sei hands
        -- a summon only to the shard its player is on (261104).
        shard = shardId(),
        mastershard = TheWorld ~= nil and TheWorld.ismastershard or false,
        mod = MOD_VERSION,
        build = tostring(GLOBAL.APP_VERSION or ""),
        bot = Companion.IsLive() and Companion.inst.GUID or nil,
    }
end

local function onSummon(offer)
    local Net = require("sei/net")
    local Companion = require("sei/companion")
    if type(offer) ~= "table" or type(offer.botPort) ~= "number" or type(offer.token) ~= "string" then
        log("ignoring malformed summon offer")
        return
    end
    -- One body at a time; a second offer while one is live re-summons.
    -- Despawn BEFORE configuring the new link (260909): Despawn posts the
    -- "despawned" event and then drops the link, and with the order the
    -- other way round both landed on the NEW runtime, which reported "the
    -- world removed the companion" and quit while the old one starved of
    -- heartbeats and quit too, leaving a brainless body in the world.
    if Companion.IsLive() then
        Companion.Despawn("re-summon")
    end
    Net.Configure(offer.botPort, offer.token)
    if offer.announce == nil then offer.announce = ANNOUNCE end
    -- Never spawn on a secondary shard (the caves) the player is not on: the
    -- body would stand alone in the dark, and darkness kills a survivor in
    -- 10-20 s (261104, the early DST_BODY_DIED). Sei only offers to the
    -- player's shard; this covers a player migrating at that very moment.
    local TheWorld = GLOBAL.TheWorld
    if TheWorld ~= nil and not TheWorld.ismastershard then
        local Util = require("sei/util")
        if Util.FindPlayer(offer.nearUserid) == nil then
            log("summon offer is for a player who is not on this shard, refusing it")
            require("sei/events").Post("spawnfailed", { reason = "your player is not in this part of the world (caves vs surface); press Play again" })
            return
        end
    end
    local inst, reason = Companion.Summon(offer)
    if inst == nil then
        log("summon failed: " .. tostring(reason))
        require("sei/events").Post("spawnfailed", { reason = tostring(reason) })
    else
        log("summoned " .. tostring(offer.prefab) .. " as " .. tostring(offer.name))
    end
end

local function onHelloResult(port, result, ok, code)
    local Util = require("sei/util")
    inflight[port] = nil
    local resp = (ok and code == 200) and Util.JsonDecode(result) or nil
    if resp == nil or resp.app ~= "sei" then
        if activePort == port then
            misses = misses + 1
            if misses >= MISSES_BEFORE_PROBE then
                log("lost Sei on port " .. tostring(port) .. ", probing again")
                activePort = nil
                misses = 0
            end
        end
        return
    end
    if activePort ~= port then
        log("found Sei on port " .. tostring(port))
        activePort = port
    end
    misses = 0
    if resp.summon ~= nil then
        pcall(onSummon, resp.summon)
    end
end

local function sendHello(port, encoded)
    local now = GLOBAL.GetTime()
    if inflight[port] ~= nil and now - inflight[port] < INFLIGHT_STALE_S then return end
    inflight[port] = now
    local Util = require("sei/util")
    local url = "http://127.0.0.1:" .. tostring(port) .. "/hello?q=" .. Util.UrlEncode(encoded)
    TheSim:QueryServer(url, function(result, ok, code)
        onHelloResult(port, result, ok, code)
    end, "GET")
end

local function heartbeat()
    local Util = require("sei/util")
    local encoded = Util.JsonEncode(helloBody())
    if encoded == nil then return end
    if activePort ~= nil then
        sendHello(activePort, encoded)
    else
        for _, p in ipairs(PORTS) do
            sendHello(p, encoded)
        end
    end
end

-- ── the world's player-despawn events (261212) ─────────────────────────────
-- Stairs, sinkholes, a cave warp, c_despawn and the portal all push one of
-- these on TheWorld for a "player"-tagged entity, and playerspawner's
-- handler then calls player.components.playercontroller:Enable(false). The
-- companion has no playercontroller (Klei adds it in OnSetOwner), so the
-- server crashed if SHE was the one (the headless sweep's self-migrate case). Her
-- own ones are swallowed here and handled as a plain despawn (or ignored,
-- for a migration: she stays where she is). The host's migration is the
-- cue for her to follow them to the other shard.
local DESPAWN_EVENTS = {
    ms_playerdespawn = true,
    ms_playerdespawnanddelete = true,
    ms_playerdespawnandmigrate = true,
}
local function guardPlayerDespawnEvents(world)
    local push = world.PushEvent
    world.PushEvent = function(self, event, data, ...)
        if DESPAWN_EVENTS[event] then
            local who = type(data) == "table" and data.player or data
            local isBody = type(who) == "table" and who.HasTag ~= nil and who:HasTag("sei_companion")
            if isBody then
                log("ignoring " .. tostring(event) .. " for the companion")
                if event ~= "ms_playerdespawnandmigrate" then
                    pcall(function() require("sei/companion").Despawn("removed by the world") end)
                end
                return
            end
            if event == "ms_playerdespawnandmigrate" then
                pcall(function() require("sei/companion").OnPlayerMigrating(data) end)
            end
        end
        return push(self, event, data, ...)
    end
end

-- ── the world closing with her out (261212) ────────────────────────────────
-- The body is never saved (persists=false), and the save skips everything
-- parented to it, so what she carried vanished whenever the host quit (the
-- 0.3.3 listener waited for an "ms_shutdown" event the game never pushes).
-- The shutdown save (Save and Quit, c_shutdown, the server stopping) calls
-- ShardGameIndex:SaveCurrent(cb, true) after despawning the players: despawn
-- her right before it, so her things are saved on the ground where she
-- stood. An ordinary autosave leaves her alone.
local function guardShutdownSave()
    local idx = GLOBAL.ShardGameIndex
    if idx == nil or idx.SaveCurrent == nil or idx._seiGuarded then return end
    idx._seiGuarded = true
    local save = idx.SaveCurrent
    idx.SaveCurrent = function(self, cb, isshutdown, ...)
        if isshutdown then
            local ok, err = pcall(function() require("sei/companion").Despawn("world shutdown") end)
            if not ok then log("shutdown despawn failed: " .. tostring(err)) end
            -- Things stashed for a follow that has not confirmed yet go on
            -- the ground so the save keeps them.
            pcall(function() require("sei/carry").DropAll() end)
        end
        return save(self, cb, isshutdown, ...)
    end
end

-- ── follow confirm between shards (261212) ──────────────────────────────────
-- The new body, after unpacking what it carried, tells the shard it came
-- from which records arrived (sei/carry.lua): that shard removes those
-- stashed items and drops the rest.
AddShardModRPCHandler("sei", "carried", function(_, key, okList)
    pcall(function() require("sei/carry").Confirm(key, okList) end)
end)

-- ── ghost mode (0.3.6) ──────────────────────────────────────────────────────
-- Attunable:CanAttune wants a userid, which the ownerless body has empty, so
-- she could never link to a Meat Effigy (sei/ghost.lua).
AddComponentPostInit("attunable", function(self)
    local ok, err = pcall(function() require("sei/ghost").PatchAttunable(self) end)
    if not ok then log("attunable patch failed: " .. tostring(err)) end
end)

AddSimPostInit(function()
    local TheWorld = GLOBAL.TheWorld
    if TheWorld == nil or not TheWorld.ismastersim then
        log("not the master sim, helper idle")
        return
    end
    log("helper active, probing discovery ports " .. tostring(PORTS[1]) .. "-" .. tostring(PORTS[#PORTS]))
    -- STATIC time (260909): a sim-time task stops whenever the server is
    -- autopaused (the host sitting in the survivor lobby, the pause menu),
    -- and every such pause outlived the watcher's stale window, so Sei showed
    -- the world open/closed/open/closed while nothing had changed. The wall
    -- clock keeps ticking through a pause; the heartbeat rides it.
    TheWorld:DoStaticPeriodicTask(HEARTBEAT_S, function()
        pcall(heartbeat)
    end, 1)
    guardPlayerDespawnEvents(TheWorld)
    guardShutdownSave()
end)

-- Keep the json global referenced so a stripped build cannot drop it before
-- the first heartbeat needs it (harmless otherwise).
local _ = json
