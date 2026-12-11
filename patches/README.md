# Dependency patches (patch-package)

`scripts/postinstall.mjs` runs `patch-package --error-on-fail` on every `npm install` / `npm ci`,
so local dev, CI, the packaged app and the Minecraft game pack all get these edits. If a dep is
bumped and a patch stops applying, the install fails on purpose.

## Minecraft 26.2 and 26.3 (added 2026-09-26)

No npm release of the Minecraft stack supports 26.2 or 26.3 yet. These patches backport the
upstream work onto the versions pinned in `package-lock.json`:

| Patch | 26.2 source | 26.3 source |
|---|---|---|
| `minecraft-data+3.114.0` | PrismarineJS/minecraft-data #1298 (merged into branch `pc_26_2` @ 68ea7b59, not released). Only the `pc/26.2` data, `pc/1.20.3/windows.json`, and the `dataPaths.json` / `versions.json` entries; `proto` points at `pc/26.2` instead of `pc/latest`. | minecraft-data #1300 / #1301 (DallasCarraher `pc-26.3-support` @ 924e26d, unmerged): `pc/26.3` data, protocolVersions entry (777), features `clientTickEndPacket` and `playerActionHasChangeDestroyDirection` (both `26.3`+ only). `data.js` regenerated with `bin/generate_data.js`. |
| `minecraft-protocol+1.68.0` | `supportedVersions` += `26.2` (node-minecraft-protocol #1496) | nmp #1538 (`entityDelta` type), `supportedVersions` += `26.3` |
| `mineflayer+4.38.0` | `testedVersions` += `26.2` (mineflayer #4121) | #4125 (teleport_confirm echoes position), #4128 (tick_end every client tick, gated on `clientTickEndPacket`), #4144 (stepped entity movement), #4146 (shifted player-action ids). All gated on a feature flag or packet shape, so older versions keep their old code path. |
| `prismarine-chunk+1.41.0` | `26.2` chunk implementation (prismarine-chunk #333) | #334 (26.3 light masks), `26.3` chunk implementation |
| `prismarine-physics+1.11.1` | `26.2` in `proportionalLiquidGravity` / `climbUsingJump` (prismarine-physics #143) | same for `26.3` |

Live-verified against vanilla 26.1, 26.2, 26.3 and 1.21.1 servers with
`scripts/mc-version-smoke.mjs` (spawn, chat, pathfinding, dig, inventory, craft, place, follow).

### Sei-only hunk: direct palette width (261203)

`prismarine-chunk+1.41.0` also decodes direct (global) block and biome palettes with the bit width
the server sent instead of one computed from minecraft-data, and allows up to 31 bits. A Fabric
world the bot joins through registry sync (`src/bot/adapter/minecraft/fabricRegistrySync.js`) has
more block states than vanilla: 1.21.11 with Biomes O' Plenty sends 16-bit sections where vanilla
uses 15. This hunk is not upstream; keep it (or upstream it) when the version patches below are
dropped. Covered by `fabricRegistrySync.test.js` ("chunk palette width").

### Known data gap: 26.3 materials (261111)

The 26.3 entry reuses `pc/26.2/materials.json`, which is keyed by 26.2 numeric item ids; 26.3
renumbered items, so the table is wrong on 26.3. The bot corrects it at runtime
(`src/bot/adapter/minecraft/registryFixes.js`, which also raises copper tool speeds from 1 to 5).
Drop that remap once a released minecraft-data ships a real `pc/26.3/materials.json`.

## Summon speed: non-play protocol compile (added 2026-11-24)

`minecraft-protocol+1.68.0` also patches `src/transforms/serializer.js` (not upstream). nmp compiles
a protodef serializer and deserializer per connection state, and each one used to include the
protocol's whole global `types` section, i.e. all of play's item and component types. The four small
states (handshaking, status, login, configuration) therefore cost about as much as play, and all of
them sit on the summon path: the status ping, `createBot` (handshaking), and the login and
configuration phases before the play `login` packet. `reachableTypes` keeps only the JSON types
reachable from `packet` (plus every `ctx.<name>` a context type calls, and all natives) for those
four states; play is compiled in full as before. The generated code of each kept type is unchanged:
`src/bot/adapter/minecraft/protocolCompile.test.js` compiles every non-play state of every
`supportedVersions` entry both ways and requires identical per-type code. When moving back to
releases, keep this hunk (or upstream it) even after the 26.x hunks go.

### Moving back to releases

Once minecraft-data, minecraft-protocol, mineflayer, prismarine-chunk and prismarine-physics
publish versions listing 26.2 and 26.3, bump them in `packs/minecraft/package.json`, delete the
matching `*.patch` files here (except the palette-width hunk above), run `npm install`, and re-run the smoke script against a 26.2 and
a 26.3 server. `patch-package` can be dropped from devDependencies when this folder is empty.

### Related: wizard profile cap

The bot joins 26.2 / 26.3, but the setup wizard still builds its Fabric + CustomSkinLoader profile
for 26.1 (`WIZARD_MAX_MC` in `src/shared/mcSetup.ts`): no CustomSkinLoader build lists 26.3 yet,
and 26.2 only has the 15.x line. Raise the cap separately, after testing a CSL build in game.
