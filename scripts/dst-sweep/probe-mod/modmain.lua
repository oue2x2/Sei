-- Test-only console probes for scripts/dst-sweep (see sweep.ts). Every probe
-- prints one `[sw-<tag>] {json}` line the driver parses. Lives in GLOBAL.SW.
local G = GLOBAL
local json = G.json
local SW = {}
G.rawset(G, "SW", SW)

local function out(tag, o)
    -- encode_compliant: plain encode() writes \' and other non-JSON escapes.
    local ok, s = G.pcall(json.encode_compliant, o)
    if not ok then s = json.encode_compliant({ encode_error = G.tostring(s) }) end
    G.print("[sw-" .. tag .. "] " .. s)
end
SW.out = out

function SW.body()
    for _, v in G.pairs(G.Ents) do
        if v:IsValid() and v:HasTag("sei_companion") then return v end
    end
end

local function inv(inst)
    local o = {}
    local c = inst.components.inventory
    if c == nil then return o end
    local function add(it)
        if it ~= nil then o[it.prefab] = (o[it.prefab] or 0) + (it.components.stackable ~= nil and it.components.stackable:StackSize() or 1) end
    end
    for _, it in G.pairs(c.itemslots) do add(it) end
    for _, it in G.pairs(c.equipslots) do add(it) end
    local bp = c:GetOverflowContainer()
    if bp ~= nil then for _, it in G.pairs(bp.slots) do add(it) end end
    return o
end
SW.inv = inv

-- A console-made stand-in player (no client): wendy with a userid, awake,
-- invincible unless mortal=true. A stub playercontroller lets vanilla code
-- that disables a despawning player's controls run (playerspawner).
function SW.player(userid, name, prefab, x, z, mortal)
    local s = G.SpawnPrefab(prefab or "wendy")
    if x == nil then
        local portal = G.TheSim:FindFirstEntityWithTag("multiplayer_portal")
        if portal ~= nil then
            local px, _, pz = portal.Transform:GetWorldPosition()
            x, z = px + 3, pz
        else
            x, z = 0, 0
        end
    end
    s.Transform:SetPosition(x, 0, z)
    s.name = name
    s.userid = userid
    s:AddTag("player_" .. userid)
    s:AddTag("sw_standin")
    s.persists = false
    s.entity:SetCanSleep(false)
    if not mortal then s.components.health:SetInvincible(true) end
    if s.components.playercontroller == nil then
        -- Every other method (RemotePausePrediction, ...) is a no-op.
        s.components.playercontroller = G.setmetatable({ IsEnabled = function() return true end },
            { __index = function() return function() end end })
    end
    out("player", { userid = userid, guid = s.GUID, x = x, z = z })
    return s
end

function SW.find(userid)
    for _, p in G.ipairs(G.AllPlayers) do
        if p.userid == userid then return p end
    end
end

function SW.removePlayer(userid, how)
    local p = SW.find(userid)
    if p == nil then out("removed", { userid = userid, found = false }) return end
    if how == "leave" then
        G.TheWorld:PushEvent("ms_playerdespawnanddelete", p)
    else
        p:Remove()
    end
    out("removed", { userid = userid, found = true, how = how or "remove" })
end

-- The cave portals (stairs / sinkholes): a cave_entrance* on the forest,
-- a cave_exit in the caves. `fromworld` = the shard the portal links to.
local function cavePortal(linked)
    local best
    for _, v in G.pairs(G.Ents) do
        local wm = v:IsValid() and v.components.worldmigrator or nil
        if wm ~= nil and (linked == nil or wm.linkedWorld == linked) and v.prefab ~= nil and v.prefab:find("cave") ~= nil then
            if best == nil or (v.prefab == "cave_entrance_open" and best.prefab ~= "cave_entrance_open") then best = v end
        end
    end
    return best
end
SW.cavePortal = cavePortal

-- The server side of a real player taking stairs or a sinkhole: playerspawner
-- fades the player out, serializes the session, removes it and asks the
-- shard to migrate (the engine does nothing for a userid with no client).
function SW.migrate(userid, worldid)
    local p = SW.find(userid)
    if p == nil then out("migrate", { ok = false }) return end
    local portal = cavePortal(worldid)
    local portalid = portal ~= nil and portal.components.worldmigrator.id or nil
    G.TheWorld:PushEvent("ms_playerdespawnandmigrate", { player = p, portalid = portalid, worldid = worldid })
    out("migrate", { ok = true, portalid = portalid })
end


-- The same, with the fade stretched to `secs` (vanilla: 13 frames) so the
-- helper's heartbeat surely lands while the leaving player is still listed
-- in AllPlayers (`_despawning`).
function SW.migrateSlow(userid, worldid, secs)
    local p = SW.find(userid)
    if p == nil then out("migrate", { ok = false }) return end
    local ct = p.components.colourtweener
    local start = ct.StartTween
    ct.StartTween = function(self, colour, _, cb, ...)
        return start(self, colour, secs or 4, cb, ...)
    end
    SW.migrate(userid, worldid)
end

-- Every `prefab` on this shard: on the ground, carried, in limbo (stacks
-- counted). For duplicate and loss checks across shards.
function SW.countAll(prefab)
    local n, ground, limbo = 0, 0, 0
    for _, v in G.pairs(G.Ents) do
        if v:IsValid() and v.prefab == prefab and v.components.inventoryitem ~= nil then
            local k = v.components.stackable ~= nil and v.components.stackable:StackSize() or 1
            n = n + k
            if v.components.inventoryitem.owner == nil then
                if v:IsInLimbo() then limbo = limbo + k else ground = ground + k end
            end
        end
    end
    out("countall", { prefab = prefab, n = n, ground = ground, limbo = limbo })
end

function SW.portalPos(linked)
    local v = cavePortal(linked)
    if v == nil then out("portal", { none = true }) return end
    local x, _, z = v.Transform:GetWorldPosition()
    out("portal", { prefab = v.prefab, x = x, z = z, id = v.components.worldmigrator.id, linked = v.components.worldmigrator.linkedWorld, status = v.components.worldmigrator:GetStatusString() })
    return x, z, v
end

function SW.arrive(userid, name, fromworld)
    local x, z = SW.portalPos(fromworld)
    if x == nil then return end
    return SW.player(userid, name, "wendy", x + 2, z)
end

-- Put a player next to the cave portal (the spot they would take it from).
function SW.toPortal(userid, linked)
    local p = SW.find(userid)
    local x, z = SW.portalPos(linked)
    if p == nil or x == nil then return end
    p.Physics:Teleport(x + 2, 0, z + 1)
end

function SW.state(tag)
    local o = { tag = tag, shard = G.TheShard:GetShardId(), master = G.TheWorld.ismastershard, phase = G.TheWorld.state.phase,
        season = G.TheWorld.state.season, cave = G.TheWorld:HasTag("cave"), players = {} }
    for _, p in G.ipairs(G.AllPlayers) do
        local x, _, z = p.Transform:GetWorldPosition()
        o.players[#o.players + 1] = { userid = p.userid or "", name = p.name, companion = p:HasTag("sei_companion"), x = x, z = z,
            ghost = p:HasTag("playerghost"), valid = p:IsValid() }
    end
    local b = SW.body()
    if b ~= nil then
        local x, _, z = b.Transform:GetWorldPosition()
        local h = b.components.health
        o.body = { guid = b.GUID, prefab = b.prefab, x = x, z = z, hp = h and h.currenthealth, dead = h and h:IsDead(),
            hunger = b.components.hunger and b.components.hunger:GetPercent(), sanity = b.components.sanity and b.components.sanity:GetPercent(),
            temp = b.components.temperature and b.components.temperature:GetCurrent(),
            wet = b.components.moisture and b.components.moisture:GetMoisture(),
            inv = inv(b), ghost = b:HasTag("playerghost"), sg = b.sg and b.sg.currentstate and b.sg.currentstate.name,
            asleep = b:IsAsleep(), inlimbo = b:IsInLimbo(), light = G.TheSim:GetLightAtPoint(x, 0, z),
            onboat = b:GetCurrentPlatform() ~= nil, ocean = G.TheWorld.Map:IsOceanAtPoint(x, 0, z),
            paused = b.sei ~= nil and b.sei.paused == true }
        local p = b.sei and b.sei.follow
        if p ~= nil and p:IsValid() then o.body.followd = G.math.sqrt(b:GetDistanceSqToInst(p)) end
    end
    local n = 0
    for _, v in G.pairs(G.Ents) do if v:IsValid() and v:HasTag("sei_companion") then n = n + 1 end end
    o.bodies = n
    out("state", o)
end

-- ── client-side construction (the 0.3.3 cave-return crash class) ──────────
-- Build a prefab the way a game CLIENT does: TheWorld.ismastersim false, and
-- with net=false also TheWorld.net nil (a body that arrives before the world
-- network entity). Restores both, removes what it built (also client-side).
local function asClient(nonet, fn)
    local w = G.TheWorld
    local n, ms = w.net, w.ismastersim
    w.ismastersim = false
    if nonet then w.net = nil end
    -- Plain message handler: debug.traceback output carries "LUA ERROR",
    -- which the harness counts as a real error.
    local ok, res = G.xpcall(fn, function(e) return G.tostring(e) end)
    w.net, w.ismastersim = n, ms
    return ok, res
end

-- A friend's client does not load the helper, so it has no guard around
-- GetTemperatureAtXZ. `nomod` swaps in the vanilla body (temperatureoverrider
-- .lua) for the build: overriders first, then TheWorld.net, then the state.
local function vanillaTemperatureAtXZ(x, z)
    return G.TheWorld.net.components.fumarolelocaltemperature
        and G.TheWorld.net.components.fumarolelocaltemperature:GetTemperatureAtXZ(x, z)
        or G.TheWorld.state.temperature
end

function SW.clientBuild(prefab, nonet, nomod)
    local o = { prefab = prefab, nonet = nonet and true or false, nomod = nomod and true or false }
    if nomod then
        -- Building for real with the vanilla function errors INSIDE the
        -- engine's SpawnPrefab, which leaves the server's Lua state broken
        -- (every later console command fails). So: the body's ctor reaches
        -- frostybreather (checked by the build with the helper), and the
        -- vanilla function throws without TheWorld.net. Both true = a
        -- friend's client crashes on this survivor.
        local okb, ent = asClient(false, function() return G.SpawnPrefab(prefab) end)
        local breath = okb and ent ~= nil and ent.components.frostybreather ~= nil
        if okb and ent ~= nil then G.pcall(function() ent:Remove() end) end
        local okt, err = asClient(nonet, function() return vanillaTemperatureAtXZ(0, 0) end)
        o.breath = breath
        o.ok = not (breath and not okt)
        o.built = o.ok
        if not o.ok then o.err = "frostybreather ctor -> GetTemperatureAtXZ: " .. G.tostring(err):match("[^\n]*"):sub(1, 200) end
        out("client", o)
        return
    end
    local ent
    local ok, err = asClient(nonet, function() ent = G.SpawnPrefab(prefab) end)
    -- The engine's SpawnPrefab catches a ctor error itself (prints LUA
    -- ERROR, returns nil), so a nil entity is the failure signal.
    o.ok = ok and ent ~= nil
    o.built = ent ~= nil
    if not ok then o.err = G.tostring(err):sub(1, 900) elseif ent == nil then o.err = "SpawnPrefab returned nil (ctor error, see LUA ERROR)" end
    if ent ~= nil then
        o.breath = ent.components.frostybreather ~= nil
        local okr, errr = asClient(nonet, function() ent:Remove() end)
        o.removeok = okr
        if not okr then o.removeerr = G.tostring(errr):sub(1, 600); G.pcall(function() ent:Remove() end) end
    end
    out("client", o)
end

-- What vanilla does with a client-built entity's deferred tasks: run every
-- pending DoTaskInTime(0) of the entity while still "client".
function SW.clientBuildTasks(prefab, nonet)
    local ent
    local ok, err = asClient(nonet, function()
        ent = G.SpawnPrefab(prefab)
        -- Run the zero-delay tasks the ctor scheduled, as the client would
        -- on its next frame (still before the network entity in the nonet case).
        if ent ~= nil and ent.pendingtasks ~= nil then
            local list = {}
            for task in G.pairs(ent.pendingtasks) do list[#list + 1] = task end
            for _, task in G.ipairs(list) do
                local fn, arg = task.fn, task.arg
                -- Not jointask: its "playerentered" push reaches the SERVER
                -- world's listeners here (a client's are different ones) and
                -- leaves them holding a removed entity; it broke the console.
                if fn ~= nil and task ~= ent.jointask and task.limit == 1 and (task.period or 0) <= 0.5 then
                    task:Cancel()
                    fn(G.unpack(arg or {}))
                end
            end
        end
    end)
    local o = { prefab = prefab, nonet = nonet and true or false, ok = ok, tasks = true }
    if not ok then o.err = G.tostring(err):sub(1, 900) end
    if ent ~= nil then G.pcall(function() ent:Remove() end) end
    out("client", o)
end

-- ── world pokes ─────────────────────────────────────────────────────────────
function SW.near(prefab, dist, awake)
    local b = SW.body()
    local ref = b or G.AllPlayers[1]
    if ref == nil then out("near", { ok = false }) return end
    local x, _, z = ref.Transform:GetWorldPosition()
    local e = G.SpawnPrefab(prefab)
    if e == nil then out("near", { ok = false, prefab = prefab }) return end
    local a = G.math.random() * 2 * G.math.pi
    e.Transform:SetPosition(x + (dist or 3) * G.math.cos(a), 0, z + (dist or 3) * G.math.sin(a))
    if awake then e.entity:SetCanSleep(false) end
    e.sw_spawned = true
    out("near", { ok = true, prefab = prefab, guid = e.GUID })
    return e
end

function SW.give(prefab, n)
    local b = SW.body()
    if b == nil then out("give", { ok = false }) return end
    for _ = 1, n or 1 do
        local it = G.SpawnPrefab(prefab)
        if it ~= nil then b.components.inventory:GiveItem(it) end
    end
    out("give", { ok = true, prefab = prefab, n = n or 1, inv = inv(b) })
end

function SW.ground(r)
    local b = SW.body()
    local ref = b or G.AllPlayers[1]
    local x, _, z
    if ref ~= nil then x, _, z = ref.Transform:GetWorldPosition() else x, z = SW.lastx or 0, SW.lastz or 0 end
    local o = {}
    for _, e in G.ipairs(G.TheSim:FindEntities(x, 0, z, r or 6, { "_inventoryitem" }, { "INLIMBO" })) do
        o[e.prefab] = (o[e.prefab] or 0) + (e.components.stackable ~= nil and e.components.stackable:StackSize() or 1)
    end
    out("ground", o)
end

function SW.groundAt(x, z, r)
    local o = {}
    for _, e in G.ipairs(G.TheSim:FindEntities(x, 0, z, r or 6, { "_inventoryitem" }, { "INLIMBO" })) do
        o[e.prefab] = (o[e.prefab] or 0) + (e.components.stackable ~= nil and e.components.stackable:StackSize() or 1)
    end
    out("ground", o)
end

function SW.cleanup()
    local n = 0
    for _, v in G.pairs(G.Ents) do
        if v:IsValid() and v.sw_spawned then v:Remove(); n = n + 1 end
    end
    out("cleanup", { removed = n })
end

-- ── deep sweep (gameplay sequences) ─────────────────────────────────────────
-- Spawn `prefab` at an offset from the body (or the first player), awake.
function SW.put(prefab, dx, dz, stack)
    local ref = SW.body() or G.AllPlayers[1]
    if ref == nil then out("put", { ok = false }) return end
    local x, _, z = ref.Transform:GetWorldPosition()
    local e = G.SpawnPrefab(prefab)
    if e == nil then out("put", { ok = false, prefab = prefab }) return end
    e.Transform:SetPosition(x + (dx or 0), 0, z + (dz or 0))
    e.entity:SetCanSleep(false)
    e.sw_spawned = true
    if stack ~= nil and e.components.stackable ~= nil then e.components.stackable:SetStackSize(stack) end
    out("put", { ok = true, prefab = prefab, guid = e.GUID })
    return e
end

-- Clear the ground around the body: everything that is not a player, so a
-- scenario's counts only see what it placed.
function SW.clear(r)
    local ref = SW.body() or G.AllPlayers[1]
    if ref == nil then return end
    local x, _, z = ref.Transform:GetWorldPosition()
    local n = 0
    for _, e in G.ipairs(G.TheSim:FindEntities(x, 0, z, r or 30, nil, { "player", "INLIMBO", "multiplayer_portal", "FX", "CLASSIFIED" })) do
        if e:IsValid() and e.prefab ~= nil and e.entity:GetParent() == nil and e.Transform ~= nil and e ~= G.TheWorld then
            e:Remove(); n = n + 1
        end
    end
    out("clear", { removed = n })
end

-- Empty the body's inventory (deleting it) and reset its vitals.
function SW.reset()
    local b = SW.body()
    if b == nil then out("reset", { ok = false }) return end
    local c = b.components.inventory
    for _, it in G.pairs(c:FindItems(function() return true end)) do it:Remove() end
    for _, it in G.pairs(c.equipslots) do it:Remove() end
    b.components.health:SetPercent(1)
    b.components.hunger:SetPercent(1)
    b.components.sanity:SetPercent(1)
    if b.components.moisture ~= nil then b.components.moisture:SetPercent(0) end
    if b.components.temperature ~= nil then b.components.temperature:SetTemperature(25) end
    out("reset", { ok = true })
end

-- What a container holds, by prefab.
function SW.contents(guid)
    local e = G.Ents[guid]
    local o = {}
    if e ~= nil and e.components.container ~= nil then
        for _, it in G.pairs(e.components.container.slots) do
            o[it.prefab] = (o[it.prefab] or 0) + (it.components.stackable ~= nil and it.components.stackable:StackSize() or 1)
        end
    end
    out("contents", o)
end

-- Move a player to walkable ground about `r` away (a wormhole / Lazy
-- Deserter trip, as far as the body can tell).
function SW.hostFar(userid, r)
    local p = SW.find(userid)
    if p == nil then out("hostfar", { ok = false }) return end
    local pos = p:GetPosition()
    local off = G.FindWalkableOffset(pos, 0, r, 24, false, true)
    if off ~= nil then p.Physics:Teleport(pos.x + off.x, 0, pos.z + off.z) end
    out("hostfar", { ok = off ~= nil, x = off and pos.x + off.x, z = off and pos.z + off.z })
end

-- Why the body is or is not catching up (a failing check prints this).
function SW.diag()
    local b = SW.body()
    if b == nil then out("diag", { body = false }) return end
    local sei, st = b.sei or {}, b.brain ~= nil and b.brain.leader or {}
    local c = b.components.combat
    local tags = {}
    for _, t in G.ipairs({ "idle", "busy", "moving", "running", "sleeping", "dead", "jumping" }) do
        if b.sg ~= nil and b.sg:HasStateTag(t) then tags[#tags + 1] = t end
    end
    local now = G.GetTime()
    out("diag", {
        paused = sei.paused == true, cmd = sei.cmd ~= nil and sei.cmd.kind or false,
        flee = sei.flee ~= nil and (sei.flee - now) or false,
        target = c ~= nil and c.target ~= nil and G.tostring(c.target.prefab) or false,
        sg = b.sg ~= nil and b.sg.currentstate.name or "", tags = G.table.concat(tags, ","),
        freezing = b:IsFreezing(), temp = b.components.temperature and b.components.temperature:GetCurrent() or false,
        leader = sei.follow ~= nil and G.tostring(sei.follow.name) or false,
        d = sei.follow ~= nil and sei.follow:IsValid() and G.math.sqrt(b:GetDistanceSqToInst(sei.follow)) or false,
        farSince = st.farSince and (now - st.farSince) or false, best = st.best or false,
        lastAt = st.lastAt and (now - st.lastAt) or false, brain = b.brain ~= nil,
    })
end

-- How many of `prefab` lie on the ground within r of x, z (stacks counted).
function SW.countAt(prefab, x, z, r)
    local n = 0
    for _, v in G.ipairs(G.TheSim:FindEntities(x, 0, z, r or 6, nil, { "INLIMBO" })) do
        if v.prefab == prefab and v.components.inventoryitem ~= nil and v.components.inventoryitem.owner == nil then
            n = n + (v.components.stackable ~= nil and v.components.stackable:StackSize() or 1)
        end
    end
    out("count", { prefab = prefab, n = n })
end

-- A ring of stone walls around the body (she cannot walk out).
function SW.wallIn(r)
    local b = SW.body()
    if b == nil then out("wallin", { ok = false }) return end
    local x, _, z = b.Transform:GetWorldPosition()
    local n = 0
    for k = 0, 23 do
        local a = k * G.math.pi / 12
        local w = G.SpawnPrefab("wall_stone")
        if w ~= nil then
            w.Transform:SetPosition(x + r * G.math.cos(a), 0, z + r * G.math.sin(a))
            w.sw_spawned = true
            n = n + 1
        end
    end
    out("wallin", { ok = true, n = n })
end

-- A boat on the ocean at x, z with the player on it.
function SW.boatAt(userid, x, z)
    local p = SW.find(userid)
    local boat = G.SpawnPrefab("boat")
    if p == nil or boat == nil then out("boat", { ok = false }) return end
    boat.Transform:SetPosition(x, 0, z)
    boat.sw_spawned = true
    p.Physics:Teleport(x, 0, z)
    out("boat", { ok = true })
end

-- Ocean point nearest the player (for boat / drowning scenarios).
function SW.oceanNear(userid, maxr)
    local p = SW.find(userid)
    local x, _, z = p.Transform:GetWorldPosition()
    local map = G.TheWorld.Map
    for r = 4, maxr or 400, 4 do
        for k = 0, 15 do
            local a = k * G.math.pi / 8
            local tx, tz = x + r * G.math.cos(a), z + r * G.math.sin(a)
            if map:IsOceanAtPoint(tx, 0, tz) and not map:IsPassableAtPoint(tx, 0, tz) then
                -- step back to the last land point on that ray for the shore
                local sx, sz = tx, tz
                for d = r, 0, -1 do
                    local lx, lz = x + d * G.math.cos(a), z + d * G.math.sin(a)
                    if map:IsPassableAtPoint(lx, 0, lz) and not map:IsOceanAtPoint(lx, 0, lz) then sx, sz = lx, lz break end
                end
                out("ocean", { x = tx, z = tz, sx = sx, sz = sz, a = a })
                return tx, tz, sx, sz, a
            end
        end
    end
    out("ocean", { none = true })
end

-- ── ghost mode (helper 0.3.6) ────────────────────────────────────────────────
-- Every probe is guarded: an older helper has no sei/ghost module, and a
-- console error would count against the scenario as a Lua error.
local function ghostModule()
    local ok, m = G.pcall(G.require, "sei/ghost")
    return ok and m or nil
end

-- The body's ghost-mode state: the setting it heard, ghost or not, what it
-- knows about ways back, the health penalty and how many effigies hold it.
function SW.ghostinfo()
    local b = SW.body()
    if b == nil then out("ghostinfo", { ok = false }) return end
    local h = b.components.health
    local o = { ok = true, ghost = b:HasTag("playerghost"), reviving = b:HasTag("reviving"),
        ghostMode = b.sei ~= nil and b.sei.ghostMode == true, rez = b.sei ~= nil and b.sei.rez or nil,
        hp = h and h.currenthealth, penalty = h and h.penalty, maxhp = h and h:GetMaxWithPenalty(),
        cmd = b.sei ~= nil and b.sei.cmd ~= nil and b.sei.cmd.kind or nil, sg = b.sg and b.sg.currentstate and b.sg.currentstate.name }
    if b.sei ~= nil then
        local f = b.sei.follow
        o.follow = f ~= nil and f:IsValid() and (f.userid ~= "" and f.userid or f.prefab) or nil
        o.paused = b.sei.paused == true
    end
    local loco = b.components.locomotor
    o.moving = loco ~= nil and loco:WantsToMoveForward() or false
    o.brain = b.brain ~= nil and not b.brain.stopped and b.brain.bt ~= nil and b.brain.bt.root ~= nil
        and G.tostring(b.brain.bt.root.status) or "none"
    local n = 0
    for _, v in G.pairs(G.Ents) do
        if v:IsValid() and v.prefab == "resurrectionstatue" and v.components.attunable ~= nil and v.components.attunable:IsAttuned(b) then n = n + 1 end
    end
    o.effigies = n
    out("ghostinfo", o)
end

-- Turn the helper's rez-source scan on or off and forget what it knows, so a
-- touch stone that happens to stand near the spawn cannot revive her early.
function SW.rezScan(on)
    local m = ghostModule()
    if m == nil then out("rezscan", { ok = false }) return end
    if m._sw_scan == nil then m._sw_scan = m.Scan end
    m.Scan = on and m._sw_scan or function() end
    m.Reset()
    local b = SW.body()
    if b ~= nil and b.sei ~= nil then b.sei.rez = nil end
    out("rezscan", { ok = true, on = on == true })
end

-- A Meat Effigy `dist` away, linked to the body the way building one does.
function SW.effigy(dist)
    local b = SW.body()
    if b == nil then out("effigy", { ok = false }) return end
    local e = SW.near("resurrectionstatue", dist or 20)
    if e == nil then out("effigy", { ok = false }) return end
    local ok, err = G.pcall(function() e.components.attunable:LinkToPlayer(b) end)
    out("effigy", { ok = ok, err = not ok and G.tostring(err) or nil, attuned = e.components.attunable:IsAttuned(b), guid = e.GUID })
end

-- `userid` hands the body a telltale heart (the GIVE action's trader path).
function SW.heart(userid)
    local b = SW.body()
    local p = SW.find(userid)
    if b == nil or p == nil then out("heart", { ok = false }) return end
    local it = G.SpawnPrefab("reviver")
    local ok, res = G.pcall(function() return b.components.trader:AcceptGift(p, it) end)
    if it:IsValid() and not (ok and res) then it:Remove() end
    out("heart", { ok = ok and res == true, err = not ok and G.tostring(res) or nil })
end

-- Revive a player stand-in (a ghost host) with a heart from nobody in
-- particular: the same respawnfromghost a heart pushes.
function SW.reviveHost(userid)
    local p = SW.find(userid)
    if p == nil or not p:HasTag("playerghost") then out("revivehost", { ok = false }) return end
    local it = G.SpawnPrefab("reviver")
    p:PushEvent("respawnfromghost", { source = it, user = p })
    it:DoTaskInTime(5, function() if it:IsValid() then it:Remove() end end)
    out("revivehost", { ok = true })
end
