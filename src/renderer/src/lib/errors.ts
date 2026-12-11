/**
 * Plain-English error narration surface (GUI-05).
 *
 * Sources:
 *   - 04-UI-SPEC.md §"Plain-English error copy" — verbatim copy table
 *   - 04-RESEARCH.md §"Pitfall 3" — KEYCHAIN_FALLBACK_PLAINTEXT (Linux fallback)
 *   - 04-09 PLAN — classifyRendererError heuristic table
 *
 * Renderer-side ONLY. Adding a new ErrorClass requires:
 *   1. update src/shared/errorClasses.ts (the union)
 *   2. add a row to ERROR_COPY here
 *   3. (optional) extend classifyRendererError if the classifier should
 *      detect the shape from raw error messages.
 */
import type { ErrorClass } from '@shared/errorClasses';
import { t } from './i18n';
import { MC_RANGE_VARS } from './mcVersions';
import { PROVIDER_REGION_COPY, PROVIDER_REGION_FALLBACK_NAME, providerFromRegionMessage } from '@shared/providerRegion';
import { errorMessageOf, stripIpcWrapper } from '@shared/ipcError';

/**
 * Plain-English error copy. Verbatim from UI-SPEC §"Plain-English error copy".
 * Adding a new ErrorClass requires adding a row here AND updating
 * src/shared/errorClasses.ts.
 */
export const ERROR_COPY: Record<ErrorClass, string> = {
  // 260801: no longer tells the player to go check their LAN world. This class
  // fires when the join STALLS, which happens after the world has already
  // answered a status ping, so the old copy sent a user whose world was open
  // and reachable off to verify the one thing already known to be fine.
  // Retrying is the action that actually works (measured: it succeeded 21s
  // later on the same world), so lead with it.
  BOT_START_TIMEOUT: "Couldn't finish joining your world in time. Press Launch to try again.",
  LAN_NOT_OPEN: "We can't see an open LAN world. In Minecraft, press Esc, choose Open to LAN, then click Start LAN World.",
  INVALID_API_KEY: "Your Anthropic API key was rejected. Open Settings → re-run onboarding to paste a fresh key.",
  RATE_LIMITED: "Anthropic is throttling requests. Wait a minute and try again.",
  NETWORK_OFFLINE: "No internet connection. Reconnect and try again.",
  // 260916: the button this sits under says Launch, not Summon, and "stopped
  // unexpectedly" read as a mid-game crash even when the companion never
  // joined. Says which of the two happened.
  BOT_CRASH: "Sei stopped before it could join your world. Press Launch to try again. If it keeps happening, the console at the bottom of the app has the reason.",
  LAN_UNAVAILABLE: "LAN auto-detect is blocked on this network. Try a home Wi-Fi network.",
  KEYCHAIN_LOCKED: "Couldn't read your saved API key from the system keychain. Re-run onboarding to re-save it.",
  KEYCHAIN_FALLBACK_PLAINTEXT: "Your system has no secret store. Sei will save your API key but it won't be hardware-protected.",
  NATIVE_MODULE_MISMATCH: "A bundled module didn't load. Reinstall Sei from the .dmg / .exe.",
  // 260926: names the exact range and the launcher steps. The old copy ("open
  // your world on a supported Java version") named no version, and 19 people
  // in 30 days hit it, mostly on 26.2 / 26.3. {versions} (every joinable
  // version, from minecraft-protocol's table) and {recommended} (the version the
  // setup wizard builds, where companion skins work) are filled at render time
  // (errorCopyText), never hardcoded, so the numbers cannot go stale.
  // 260929: {versions} became "most versions from {oldest} to {newest}"; the
  // inline list was a wall of numbers. The exact list is behind "Which
  // versions?" in the Minecraft panel and the routed modal.
  // 260929 (R1c): points at the Sei profile the setup wizard builds (on
  // {recommended}, with skins) instead of walking through a hand-made
  // launcher installation; the routed modal carries the Start Minecraft /
  // Set up Sei profile button.
  UNSUPPORTED_MC_VERSION: "This world's Minecraft version is not supported yet. Sei works with most Minecraft Java versions from {oldest} to {newest}. Open the Sei profile in the Minecraft Launcher (it runs {recommended}, with companion skins), open or create a world there, open it to LAN, and press Launch again. No Sei profile yet? Set it up from the Minecraft screen in Sei.",
  // 260806: split out of LAN_NOT_OPEN. A Forge/NeoForge world that requires its
  // mods on the client kicks Sei every time, and the old copy sent the player to
  // re-open a world that was open and answering pings. Says what is actually
  // wrong and what actually works, and does NOT say "press Summon again":
  // retrying is the one thing guaranteed not to help here.
  // 261007: no longer says "Forge or NeoForge" only, or recommends minimaps:
  // half of the rejections in the 30 days to 261006 were Fabric worlds, and
  // both on 0.6.7 named Xaero's Minimap and World Map as the required mods.
  MODDED_HOST_REJECTED: "This world runs mods that every player must also have installed, so it turns Sei's normal Minecraft client away. Map mods can count too, like Xaero's Minimap. Open a world from the Sei profile in the Minecraft Launcher, open it to LAN, and press Launch again.",
  // 261007: kicked with multiplayer.disconnect.unverified_username. A plain
  // Open to LAN world lets Sei in without an account, so this is a server
  // with online-mode on, or a mod that turns it on. Retrying does not help
  // until the setting changes.
  ONLINE_MODE_REJECTED: "This world checks Minecraft accounts (online mode), and Sei joins without one, so the world turns it away. If it is a server you run, set online-mode=false in server.properties and restart it. If a mod opened the world to LAN, turn off its online mode option, or use Minecraft's own Open to LAN instead.",
  // 260929: refused before fork (Forge/NeoForge host on strong evidence). The
  // routed modal (ForgeHostBlocked) carries the launcher steps; this is the
  // one-line model-row copy.
  FORGE_HOST_BLOCKED: "Sei can't join Forge or NeoForge worlds. Open the Sei profile in the Minecraft Launcher, open or create a world there, and open it to LAN.",
  // Skin pipeline + setup-wizard errors. Do NOT rephrase — the UI checker
  // matches these strings byte-for-byte against the spec.
  MOD_DOWNLOAD_FAILED: "Couldn't download CustomSkinLoader. Check your connection and try the setup again.",
  FABRIC_INSTALL_FAILED: "Couldn't install Fabric Loader. Make sure Minecraft is closed, then try the setup again.",
  MC_INSTALL_NOT_FOUND: "We couldn't find any Minecraft installs. Install Minecraft, then re-run setup from Settings.",
  MOJANG_LOOKUP_FAILED: "Couldn't look up that username on Mojang. Check the spelling and your connection.",
  SKIN_FILE_INVALID: "That doesn't look like a Minecraft skin PNG. Skins must be 64×64 pixels.",
  SKIN_SERVER_PORT_TAKEN: "Sei couldn't reserve a local port for serving skins. Restart Sei and try again.",
  WIZARD_PERMISSION_DENIED: "Sei doesn't have permission to write to your Minecraft folder. Grant access and try again.",
  CLOUD_CREDITS_DEPLETED: "You've used this week's credits. Upgrade or top up in Playtime, or switch to your own API key there.",
  DAILY_LIMIT_REACHED: "Too many requests right now. Wait a little and try again.",
  // 261207 (T643a): the persona moderation popup explains it; this is the
  // one-line copy for the launch panel and a refused minigame start.
  CLOUD_PERSONA_FLAGGED: 'Cloud is not available for this character.',
  // 260828: pre-gate refusal — onboarding never captured a name. Previously
  // surfaced as BOT_CRASH ("Sei stopped unexpectedly. Press Summon to restart."),
  // which told users to retry the one thing that cannot work until they fix it.
  // 260916: names the exact field. "Re-run onboarding" sent people back
  // through the whole Sui scene for a one-line fix.
  PREFERRED_NAME_MISSING: "Sei doesn't know your name yet. Open Settings, type it into the Name field, then press Launch again.",
  // Game adapters (M0, 260908): game-neutral copy. The per-game setup modal
  // adds the game's own steps; this is what the generic error modal shows.
  GAME_WORLD_NOT_OPEN: "We can't see a game world to join. Open your world in the game, then press Play again.",
  GAME_NOT_INSTALLED: "We couldn't find this game on your computer. Install it, then press Play again.",
  GAME_INSTALL_FAILED: "Couldn't finish setting up the companion mod for this game. Make sure the game is closed, then try the setup again.",
  GAME_NOT_ANSWERING: "The game is open but isn't answering. Make sure the Sei mod is enabled in the game, then press Play again.",
  GAME_VERSION_UNSUPPORTED: "This game version isn't supported yet. Update the game to a supported version and press Play again.",
  // 260908 game packs. The size mirrors GAME_PACKS.minecraft.sizeHintBytes
  // (src/shared/gamePacks.ts); gamePacks.test.ts pins the two together.
  GAME_PACK_DOWNLOAD_FAILED: "Couldn't download the support files this game needs (about 50 MB for Minecraft). Check your connection and press Play again. A retry usually works.",
  // Don't Starve Together (game-adapters M2, 260908).
  DST_SPAWN_FAILED: "Sei's helper answered, but no survivor appeared in your world. Make sure you are the host, then press Play again.",
  DST_PORT_IN_USE: "Sei couldn't open its local port for Don't Starve Together. Change the discovery port in Settings, or close whatever is using it, and try again.",
  DST_BODY_DIED: "Your companion's survivor died in the Constant. Press Play to summon them again.",
  // 261104 respawn. "3 times" MIRRORS MAX_RESPAWNS in
  // src/bot/adapter/dontstarve/respawn.js (runtime.test.js pins the two).
  DST_DIED_TOO_OFTEN: "Your companion died again after coming back 3 times this session, so Sei stopped bringing them back. Press Play to summon them again when you're ready.",
  DST_DANGEROUS_SPOT: "Your companion died right after coming back, twice in a row, so Sei stopped bringing them back. Move somewhere safer (near a fire at night), then press Play.",
  DST_ONE_COMPANION: "Don't Starve Together fits one companion at a time. Disconnect the companion already in your world, then press Play.",
  // Stardew Valley (game-adapters M1, 260908).
  STARDEW_FARMHAND_NO_MOD: "Someone in your farm doesn't have the Sei companion mod, so your companion can't appear for them. Ask them to install it, or play without them for now.",
  // 261010: local Ollama backend. Before these, a model that could not run the
  // game brain joined the world and then never said or did anything.
  OLLAMA_NOT_RUNNING: "Sei can't reach Ollama. Start the Ollama app, check the Ollama address in Settings, then press Launch again.",
  OLLAMA_MODEL_MISSING: "Ollama doesn't have the model picked in Playtime. Download it in Ollama (ollama pull followed by the model name) or pick another model, then press Launch again.",
  // 261103 (T303): {provider} comes from the status message (errorCopyText).
  PROVIDER_REGION_UNSUPPORTED: PROVIDER_REGION_COPY,
  OLLAMA_MODEL_NO_TOOLS: "This Ollama model can't use tools, and your companion needs them to talk and act in games. Pick a model with tool support in Playtime, like qwen3 or qwen3-vl, then press Launch again.",
  // 261017 (issue #46): ChatGPT plan.
  CHATGPT_USAGE_LIMIT: "You've reached your ChatGPT plan's usage limit. Check Manage usage in ChatGPT to see when it resets, or switch to another AI option in Playtime.",
  CHATGPT_NOT_ELIGIBLE: "This ChatGPT account can't use its plan in Sei. Plan use needs ChatGPT Plus or Pro. Sign in with a different account, or pick another AI option in Playtime.",
  CHATGPT_FORBIDDEN: "ChatGPT plan use isn't available here right now. It may be limited in your region or by your plan. Pick another AI option in Playtime.",
  CHATGPT_AUTH_REJECTED: "ChatGPT didn't accept Sei's sign-in, even after renewing it. Continue with ChatGPT in Playtime to sign in again.",
  CHATGPT_REQUEST_REJECTED: "ChatGPT didn't accept the request Sei sent, so your companion stopped. Try again, or pick another AI option in Playtime.",
  CHATGPT_UNSUPPORTED: "The ChatGPT model picked in Playtime can't handle this request. Pick another model there and try again.",
  CHATGPT_SIGNED_OUT: "Your ChatGPT sign-in ended. Continue with ChatGPT in Playtime to sign in again.",
  CHATGPT_PLAN_DISABLED: "ChatGPT plan use isn't turned on for this sign-in. Turn it on in Playtime, then try again.",
  SMAPI_INSTALL_FAILED: "Couldn't install SMAPI, the mod loader Stardew Valley needs. Make sure the game is closed and try the setup again, or install SMAPI from smapi.io and then re-run the setup.",
  // 261104: SMAPI failures by cause.
  SMAPI_NETWORK_FAILED: "Couldn't download SMAPI, the mod loader Stardew Valley needs. Check your internet connection, then try the setup again.",
  SMAPI_PERMISSION_DENIED: "SMAPI wasn't allowed to change the Stardew Valley folder. Close the game and Steam, then try the setup again. If it keeps failing, install SMAPI from smapi.io and re-run the setup.",
  SMAPI_GAME_RUNNING: "Stardew Valley is running, so SMAPI can't be installed. Close the game, then try the setup again.",
  SMAPI_ANTIVIRUS_SUSPECTED: "SMAPI was installed, but your antivirus most likely removed it. Allow StardewModdingAPI.exe in your antivirus, then run the setup again. In Windows Security: Virus & threat protection, Protection history, pick the item, then Allow on device.",
};

/**
 * The translated copy for an error class, with every placeholder the table
 * uses filled in (today the Minecraft version range). Prefer this over a bare
 * `t(ERROR_COPY[cls])`, which would render `{recommended}` literally.
 */
export function errorCopyText(
  cls: ErrorClass,
  tr: (en: string, params?: Record<string, string | number>) => string = t,
  message?: string,
): string {
  if (cls === 'PROVIDER_REGION_UNSUPPORTED') {
    const name = providerFromRegionMessage(message) ?? PROVIDER_REGION_FALLBACK_NAME;
    return tr(PROVIDER_REGION_COPY, { provider: name === PROVIDER_REGION_FALLBACK_NAME ? tr(name) : name });
  }
  return tr(ERROR_COPY[cls] ?? ERROR_COPY.BOT_CRASH, MC_RANGE_VARS);
}

/**
 * Plain lines for failures whose own text is technical (261119). Keys are the
 * English copy; every one is in the i18n dictionaries.
 */
export const FRIENDLY_ERROR_COPY = {
  GENERIC: 'Something went wrong. Please try again.',
  NETWORK: "Can't reach Sei right now. Check your connection and try again.",
  TIMEOUT: 'That took too long. Please try again.',
  SERVER: "Sei's servers are having trouble. Please try again in a moment.",
} as const;

/** Connection failures: never user copy, always "check your connection". */
const NETWORK_RE =
  /fetch failed|failed to fetch|networkerror|network request failed|net::ERR_|\bERR_(INTERNET_DISCONNECTED|NETWORK_CHANGED|NAME_NOT_RESOLVED|CONNECTION_\w+|ADDRESS_UNREACHABLE)\b|\bE(CONNREFUSED|CONNRESET|CONNABORTED|NOTFOUND|AI_AGAIN|NETUNREACH|NETDOWN|HOSTUNREACH|PIPE)\b|getaddrinfo|socket hang up|\bUND_ERR_(SOCKET|CONNECT)\w*/i;

/** Machine-shaped timeouts and aborts (a sentence saying "took too long" is left alone). */
const TIMEOUT_RE =
  /\bE(SOCKET)?TIMEDOUT\b|\bUND_ERR_\w*TIMEOUT\b|timeout of \d+ ?ms|\b(AbortError|TimeoutError)\b|(the|this) operation was aborted|signal (is aborted|timed out)/i;

/** Upstream 5xx answers. */
const SERVER_RE =
  /^(HTTP\s*)?5\d\d\b|\bstatus(\s+code)?:?\s*5\d\d\b|\b(internal server error|bad gateway|service unavailable|gateway time-?out)\b/i;

/** Anything else that is a bug or a protocol detail, never copy written for a person. */
const TECHNICAL_RE = [
  // JavaScript's own error classes (stripIpcWrapper keeps their prefix).
  /^(TypeError|ReferenceError|SyntaxError|RangeError|EvalError|URIError|AggregateError|InternalError)\b/,
  // A stack trace.
  /\n\s*at\s/,
  /cannot (read|set) propert(y|ies) of|is not a function|is not defined|is not iterable|is not a constructor|undefined is not|null is not|maximum call stack|unexpected token|unexpected end of json|is not valid json|json\.parse/i,
  // A JSON blob (Zod issue lists, raw API bodies).
  /^\s*[{[]/,
  // A bare HTTP status, or a status-code sentence from a client library.
  /^(HTTP\s*)?\d{3}(\s+[A-Za-z][A-Za-z ]*)?$/i,
  /\bstatus(\s+code)?:?\s*\d{3}\b|request failed with status/i,
  // Node / Electron error codes ("ENOENT: no such file", "ERR_INVALID_ARG_TYPE").
  /\bE[A-Z]{2,}:\s|\bERR_[A-Z_]{3,}\b/,
  /an object could not be cloned|no handler registered for/i,
  // Placeholder-shaped text.
  /^(undefined|null|nan|error|unknown error|\[object \w+\]|\{\})$/i,
];

/** A bare SCREAMING_SNAKE token, optionally followed by ": detail". */
const TOKEN_RE = /^([A-Z][A-Z0-9_]{2,})(?::\s*([\s\S]*))?$/;

/** Parameterised messages main writes in English; matched to translate them. */
const KNOWN_MESSAGES: Array<{ re: RegExp; key: string; params: (m: RegExpMatchArray) => Record<string, string | number> }> = [
  {
    re: /^You can only have (\d+) companions\. Remove one to make room\.$/,
    key: 'You can only have {n} companions. Remove one to make room.',
    params: (m) => ({ n: Number(m[1]) }),
  },
];

type Friendly = { text: string; kind: 'message' | 'mapped' };

function friendly(msg: string, tr: typeof t, depth = 0): Friendly | null {
  if (!msg) return null;
  const tok = TOKEN_RE.exec(msg);
  if (tok) {
    const cls = tok[1] as ErrorClass;
    if (cls in ERROR_COPY) return { text: errorCopyText(cls, tr, msg), kind: 'mapped' };
  }
  for (const k of KNOWN_MESSAGES) {
    const m = msg.match(k.re);
    if (m) return { text: tr(k.key, k.params(m)), kind: 'message' };
  }
  if (NETWORK_RE.test(msg)) return { text: tr(FRIENDLY_ERROR_COPY.NETWORK), kind: 'mapped' };
  if (TIMEOUT_RE.test(msg)) return { text: tr(FRIENDLY_ERROR_COPY.TIMEOUT), kind: 'mapped' };
  if (SERVER_RE.test(msg)) return { text: tr(FRIENDLY_ERROR_COPY.SERVER), kind: 'mapped' };
  if (TECHNICAL_RE.some((re) => re.test(msg))) return null;
  // An unknown code ("CHAT_ABORTED") is never copy; with a tail
  // ("SEILINK_PACK_MISSING: Download ...") the tail is judged on its own.
  if (tok) return tok[2] && depth < 2 ? friendly(tok[2].trim(), tr, depth + 1) : null;
  // Copy main (or a library) already wrote for people. Translated when the
  // dictionaries know it, English otherwise.
  return { text: tr(msg), kind: 'message' };
}

/**
 * The one way to turn a caught error (or a result's `message`) into text a
 * user reads (261119). Strips Electron's IPC wrapper and class prefixes
 * (the preload already does for every invoke; this covers everything else),
 * keeps messages written for people (translated when the dictionaries have
 * them), maps network / timeout / server failures to a plain line, and turns
 * anything technical (stack traces, TypeErrors, error codes, JSON, bare HTTP
 * statuses) into `fallback`, default "Something went wrong. Please try again."
 * The raw text goes to the console whenever it is replaced.
 *
 * Pass a translated `fallback` when the surface has its own wording ("Failed
 * to save."); it is also used for an empty or missing message.
 */
export function userFacingError(err: unknown, fallback?: string, tr: typeof t = t): string {
  const raw = errorMessageOf(err);
  const out = friendly(stripIpcWrapper(raw), tr);
  if (out?.kind === 'message') return out.text;
  if (raw) console.warn('[userFacingError] showing plain copy for:', raw);
  return out?.text ?? fallback ?? tr(FRIENDLY_ERROR_COPY.GENERIC);
}

/**
 * Like userFacingError but null when the message is not one written for
 * people (technical, mapped or empty): for surfaces that append a reason to
 * their own line only when there is a readable one.
 */
export function userFacingDetail(err: unknown, tr: typeof t = t): string | null {
  const out = friendly(stripIpcWrapper(errorMessageOf(err)), tr);
  return out?.kind === 'message' ? out.text : null;
}

/**
 * Non-fatal warning copy (260518-o1k T8).
 *
 * Distinct from ERROR_COPY because these are not ErrorClass-keyed — they
 * surface as inline informational text on the wizard's pick step or as
 * tooltips on the done-step exclusion list. The user can proceed past
 * any of these; there is no "Continue blocked" semantic.
 *
 * Caller does the {version} / {latest} interpolation inline via t(); {latest}
 * comes from minecraft-protocol's supportedVersions table so the named
 * version can never go stale (the old copy hardcoded "1.21.x").
 */
export const WARN_COPY = {
  MC_VERSION_PRE_1_14:
    'Detected MC {version}. Sei needs MC 1.14 or newer. ' +
    'Pick a newer profile or switch to a supported version such as {latest} before continuing.',
  MOD_SCAN_PARSE_FAIL:
    "Couldn't read mod metadata, so this mod will be skipped. " +
    "If it's actually compatible, copy it into <install>/sei/mods/ manually.",
} as const;

/**
 * Best-effort classification of an arbitrary error into an ErrorClass + copy.
 *
 * Uses keyword heuristics on the error message — falls back to BOT_CRASH-shaped
 * generic narration if nothing matches. The renderer uses this for ad-hoc IPC
 * failures (saveConfig, saveApiKey, etc.); structured BotStatus from main
 * already comes pre-classified — those should NOT be re-run through this
 * helper, just look up `ERROR_COPY[status.error]` directly.
 */
export function classifyRendererError(err: unknown): { class: ErrorClass; copy: string } {
  const msg = (err && typeof err === 'object' && 'message' in err)
    ? String((err as { message: unknown }).message)
    : String(err);
  const lower = msg.toLowerCase();

  if (/keychain|safestorage|encryption.*unavailable|decrypt/i.test(lower)) {
    return { class: 'KEYCHAIN_LOCKED', copy: t(ERROR_COPY.KEYCHAIN_LOCKED) };
  }
  if (/invalid.*api.*key|401|unauthorized|x-api-key/i.test(lower)) {
    return { class: 'INVALID_API_KEY', copy: t(ERROR_COPY.INVALID_API_KEY) };
  }
  if (/429|rate.?limit|throttl/i.test(lower)) {
    return { class: 'RATE_LIMITED', copy: t(ERROR_COPY.RATE_LIMITED) };
  }
  if (/enotfound|enetunreach|getaddrinfo|dns|offline|fetch failed/i.test(lower)) {
    return { class: 'NETWORK_OFFLINE', copy: t(ERROR_COPY.NETWORK_OFFLINE) };
  }
  if (/unsupported_mc_version|unsupported.*version|version.*not.*support|incompatible.*version/i.test(lower)) {
    return { class: 'UNSUPPORTED_MC_VERSION', copy: errorCopyText('UNSUPPORTED_MC_VERSION') };
  }
  // 261007: online-mode kick, also before the LAN branch ("disconnect" would
  // not match it, but "kicked" in a wrapped message would).
  if (/online_mode_rejected|unverified_username|failed to verify username/i.test(lower)) {
    return { class: 'ONLINE_MODE_REJECTED', copy: t(ERROR_COPY.ONLINE_MODE_REJECTED) };
  }
  // Before the LAN branch (260806): the modded-host kick text contains "kicked"
  // and often "connect" ("Please install Forge to connect"), so it would
  // otherwise be swallowed as LAN_NOT_OPEN — which is exactly the bug this class
  // exists to fix. Mirrors isModdedHostRejection in the bot's connect.js.
  if (/modded_host_rejected|\bfml\b|neoforge|\bforge\b|\bquilt\b/i.test(lower) ||
      (lower.includes('fabric') && (lower.includes('mod') || lower.includes('require'))) ||
      (/\bmods?\b/i.test(lower) && /\brequires?\b|\binstall(ed)?\b/i.test(lower))) {
    return { class: 'MODDED_HOST_REJECTED', copy: t(ERROR_COPY.MODDED_HOST_REJECTED) };
  }
  // Word-bounded \blan\b (mirrors main's classifyChildError, 260720): a bare
  // /lan/ matched incidental substrings like "userland" in a node deprecation
  // warning and mislabeled unrelated crashes as LAN_NOT_OPEN.
  if (/\blan\b|multicast|no minecraft lan|open to lan|econnreset|connection reset|kicked/i.test(lower)) {
    return { class: 'LAN_NOT_OPEN', copy: t(ERROR_COPY.LAN_NOT_OPEN) };
  }
  if (/timeout|did not signal ready/i.test(lower)) {
    return { class: 'BOT_START_TIMEOUT', copy: t(ERROR_COPY.BOT_START_TIMEOUT) };
  }
  // Generic fallback. Only a message written for people goes into the line
  // (261119: this used to print raw text such as "TypeError: x is not a
  // function. Try again.").
  const detail = userFacingDetail(err);
  return {
    class: 'BOT_CRASH',
    copy: t('Something went wrong. {detail}Try again.', {
      detail: detail ? (/[.!?。！？]$/.test(detail) ? detail : detail + '.') + ' ' : '',
    }),
  };
}
