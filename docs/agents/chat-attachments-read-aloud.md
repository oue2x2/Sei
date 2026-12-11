# Chat attachments and "Read replies aloud" (T630, issue #60)

Two text-chat features in the composer (ChatScreen). Both are off the call
and game paths.

## Read replies aloud

- Composer speaker toggle, off by default, stored as `UserConfig.chat_read_aloud`
  (renderer-settable, hydrated in App.tsx into `useUiStore.chatReadAloud`).
- State machine: `src/renderer/src/lib/voice/chatBroadcast.ts` (pure, tested).
  Audio: `chatBroadcastSpeaker.ts` (the app-wide `chatBroadcast`, registered
  through the bridge in chatBroadcast.ts so `useChatStore` never imports audio).
- Lines are OFFERED by `useChatStore` at the moment a reply bubble is revealed:
  the `send()` reveal loop, the `chat:message` push queue, and a first greeting.
  `load()` / `loadOlder()` never offer, so reopening a chat never replays history.
- Skipped: call lines (`voice`), desktop lines, `local-*` error bubbles, any line
  while a call is active, a companion whose chat is not open, an id already read.
- Stops: toggle off, the player sending, switching companion, leaving the chat,
  a call starting (ChatScreen effects).
- Speech is `sei.voiceChatTts` (`voice:chat-tts`, main `chatReadAloudTts`):
  the call clip path (`voiceTtsClip`) with `noCloud` set. **Read-aloud never
  uses Sei's cloud voices (261207) until the proxy meters TTS.** Any route to
  `/tts/speech` on Sei's key (cloud pool voice, Voice Library voice, the
  own-voice stand-in, the Fish-on-cloud fallback, "Sei voices") is refused
  with `VOICE_CLOUD_BLOCKED`; `synthesize()` refuses a proxy route as the last
  stop. What still speaks: on-device packs (Fast, Kokoro), the user's own
  ElevenLabs key (BYOK, or an own voice on cloud with a key), Fish with the
  user's key (BYOK, or picked in Playtime > Sei > Advanced). Calls unchanged.
- The composer asks main `voice:chat-read-aloud-route` (`chatReadAloudRoute`,
  same steps as `voiceTtsClip`) on companion / voice change and window focus.
  Not allowed (or not answered yet): the toggle is hidden and a saved
  `chat_read_aloud: true` stays inert (`readAloudActive`). The saved flag is
  kept, so it resumes if the user moves to an own key.
  The renderer reads config only to choose how to PLAY (Kokoro per sentence).
- A failed line: chat is untouched; at most one quiet notice per toggle-on
  (`useUiStore.chatReadAloudNotice`, same strings as the call notices).
- Analytics: `chat_broadcast_toggled {on}`, `chat_broadcast_spoken {provider, ok, error_class}`
  (`provider` is what main used: `TtsProvider` in `shared/ttsEngine.ts`; a cloud refusal
  is `error_class: 'cloud_blocked'`, no notice), `chat_read_aloud_suppressed {reason: 'cloud_tts',
  stage: 'toggle'|'speak', provider}` once per run (main).

## Attachments

- Pure rules: `src/shared/chatAttachments.ts` (limits, classify, capability gate,
  resize plan, model blocks, transcript note, main's `normalizeUploads`).
- Composer side: `src/renderer/src/lib/chatAttachmentsClient.ts` (decode,
  downscale to a 1568px long edge, JPEG re-encode, 160px thumbnail, text read,
  PDF base64). Input: paperclip, drop on the chat column, paste.
- Limits: 4 per message; images png/jpg/webp/gif up to 10 MB in (sent as JPEG,
  each payload at most 2 MB after re-encode); text-like docs and PDF up to 2 MB;
  6 MB total per message; text docs capped at 60k chars.
- Off during calls, with a game surface open, and while she is in a world.
- Capability: same source as Backseat (`llm:capability` push in the renderer,
  `activeLlmVision()` in main). Images blocked only on a confident `no`. PDFs go
  natively only to Anthropic (own key). On the Sei cloud they wait for
  `CLOUD_PDF_ENABLED` (the proxy's token estimate must handle `document` blocks
  first: sei-proxy branch `feat/chat-attachments`). Other providers get images
  through the existing mappers (OpenAI image_url, Ollama images, Gemini parts,
  ChatGPT input_image).
- IPC: `chat:send` takes `attachments` (zod `ChatAttachmentUploadsSchema` in
  main/ipc.ts: image must be image/jpeg, thumb a JPEG data URL, size caps).
- The payload rides ONE turn: `chatService` appends the blocks after the cache
  breakpoint (`appendUncachedBlocks`). The row stores `ChatAttachmentRef`s
  (name, kind, size, thumbnail), never the payload. History (`toMessages`),
  folds and the game handoff (`withAttachmentNote`) see
  `[attached image "a.jpg", file "b.md"]` only, so no base64 reaches memory.
- Analytics: `chat_attachment_added {kind, mime_group, size_bucket, source}`,
  `chat_attachment_rejected {reason}`, `chat_attachment_sent {count, kinds, model_family, unread, dropped}`.
- Screenshots: `node scripts/chat-media-shots.mjs --out <dir>` (DevScreenShot
  `screen=chat` with `attach=1`, `readaloud=1`, `novision=1`).
