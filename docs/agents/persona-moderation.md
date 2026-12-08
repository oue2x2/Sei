# Persona moderation (T643a, 261207)

Only what runs through Sei's keys is moderated: the cloud LLM and Sei's
voices. Local mode (own keys, Ollama, ChatGPT plan) is never checked. And only
the character's persona is checked, never each output line (product call
261207).

A custom character whose persona is flagged can still be created, edited and
used in local mode. On Sei cloud nothing about it is sent: no cloud turn, no
Sei voice, no cloud persona expansion.

## Pieces

| Where | What |
|---|---|
| `src/shared/personaModeration.ts` | Reason codes and their English text, surfaces, `personaModerationText()` (the exact text that is checked: name, description, source, expanded). |
| `src/main/cloud/personaModeration.ts` | The client gate. `checkPersona` asks the proxy (`POST /moderation/v1/persona`, JWT), `personaCloudAllowed(char, surface)` is the gate every surface calls, `notePersonaFlaggedByProxy` records a proxy refusal. |
| `<userData>/persona-moderation.json` | Device-global verdict store keyed by the sha256 of the persona text (never the text). Flagged verdicts are kept, clean ones expire after 30 days. Any edit changes the hash, so a clean edit restores cloud by itself. |
| `src/renderer/src/lib/stores/usePersonaModerationStore.ts` + `components/PersonaFlaggedModal.tsx` | The popup. Save mode: Go back / I understand. Block mode: I understand / Switch to local mode (opens Playtime > My keys). |
| The proxy | Decides the verdict (private repo) and, once its server-side gate is switched on, also refuses a flagged persona on its LLM routes with `403 {error:'persona_flagged'}`, so a modified client cannot skip the check. The gate ships off: older clients show a generic error on that 403, so it is enabled only after this client has spread through auto-update. The verdict endpoint works from day 1. |

Fail open everywhere on the client: no session, a proxy without the route,
a timeout or a bad reply all allow the turn (the proxy still has the final
say). An error answer is never stored, so the next interaction asks again.

## Gates (what calls `personaCloudAllowed`)

- `chat:send` (blocked result, the renderer drops the optimistic bubble).
- `prepareChatTurn` backstop: every chat-family turn, including WorldLink
  desktop lines (popup only for a poke), first meeting, launch-failed turns.
- Voice: call start (`voice:call-state` active), greet, companion turn and
  idle nudge (silent refusals). A flagged companion is removed from the call
  (`removeParticipant(id, 'persona_flagged')`); in a solo call that ends it.
- Chess, Draw!, backseat starts throw `CLOUD_PERSONA_FLAGGED`.
- Game bots: `botSupervisor` pre-fork gate (`opts.personaAllowed`), and a
  mid-session proxy 403 turns into the orchestrator terminal error
  `CLOUD_PERSONA_FLAGGED`, then `onPersonaFlagged` + `_stop(..., 'persona_flagged')`.
- `raiseUsageLimitPopup(err, surface, characterId)`: a proxy 403 on chat,
  voice, chess, Draw! or backseat raises the persona popup, not the credit wall.
- Editor saves (create, manual persona, Regenerate) pre-check the draft on
  cloud and ask; `chars:save` never cloud-expands a flagged persona.

When the popup is raised, `endPersonaFlaggedSessions` in `ipc.ts` stops that
character's bot, chess, Draw! and backseat sessions.

- The voice TTS handlers (`voice:tts`, `voice:tts-stream`) refuse a character
  whose current persona is already flagged in the local verdict store, on
  cloud only (`personaKnownFlagged`: no network, no popup). Defense in depth:
  the text they speak comes from turns that were already gated.
- Calls: the voice store's push handler drops the flagged companion. A solo
  call ends and leaves the call screen for that character's chat (it used to
  stay open behind the popup at 00:00); a group call keeps going without it.

## Popup rules

- One popup at a time. After one closes, the same character on the SAME
  surface stays quiet for 3 s (one action's burst of refusals, e.g. call
  start + greeting). A different surface always shows it again, so Call
  pressed right after the chat popup still explains itself.
- Copy: "this character" on that character's own screen (its chat, call,
  Draw! page, character page, solo). Elsewhere (a group call, WorldLink,
  another page) it names it: "Our system flagged <Name> as NSFW (<reason>)."
  (`personaPopupNamesCharacter`, decided in App.tsx's push handler.)

Bundled default characters (`is_default`) are never checked.

The gate keys on `ai_backend_kind === 'cloud-proxy'`. The ChatGPT plan is
`local` + `provider: 'chatgpt'`, so it is not checked; that is right while
Sei voices for the ChatGPT plan stay off (`SEI_VOICES_FOR_CHATGPT_ENABLED`).
Turning that flag on must also gate those calls on the persona.

## Analytics (shape only, never persona text)

- `character_moderation_checked` {source: save|retro|proxy, flagged, categories, cached, error_class}
- `character_moderation_popup_shown` {surface}
- `character_moderation_switch_local_clicked` {surface}

## Checking the popup

`?dashshot=personamod&part=save|block&reason=minors|non_consent|incest|explicit|none`
(add `&name=<name>` for the named block copy, `&surface=`, `&lang=` / `&theme=`), or `node scripts/persona-mod-shots.mjs --out <dir>`.
