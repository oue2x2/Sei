/**
 * Simplified-Chinese dictionary, keyed by the exact English UI string.
 *
 * Rules:
 *  - Keys are the literal English strings passed to t(); a missing key just
 *    renders English, so never invent keys that no call site uses.
 *  - `{name}`-style placeholders must survive translation verbatim.
 *  - Chinese copy uses Chinese punctuation (，。！？「」), and the no-em-dash
 *    rule applies to BOTH languages: no em dash in any value.
 *  - The dictionary is split into per-surface part files under ./zh/ so the
 *    localization sweep can fill them independently; later spreads win on a
 *    duplicate key, so keep shared strings in common.ts only.
 */
import { ZH_COMMON } from './zh/common';
import { ZH_SCREENS_A } from './zh/screens-a';
import { ZH_SCREENS_B } from './zh/screens-b';
import { ZH_ONBOARD } from './zh/onboard';
import { ZH_MODALS } from './zh/modals';
import { ZH_CHATUI } from './zh/chatui';
import { ZH_GAMES } from './zh/games';
import { ZH_MISC } from './zh/misc';
import { ZH_DONTSTARVE } from './zh/dontstarve';
import { ZH_STARDEW } from './zh/stardew';
import { ZH_GAPS_261104 } from './zh/gaps261104';
import { ZH_SEILINK } from './zh/seilink';
import { ZH_SETUP_261104 } from './zh/setup261104';
import { ZH_AVATARS_261106 } from './zh/avatars261106';
import { ZH_PROFILE_261107 } from './zh/profile261107';
import { ZH_PLAYTIME_261110 } from './zh/playtime261110';

export const ZH: Record<string, string> = {
  ...ZH_COMMON,
  ...ZH_SCREENS_A,
  ...ZH_SCREENS_B,
  ...ZH_ONBOARD,
  ...ZH_MODALS,
  ...ZH_CHATUI,
  ...ZH_GAMES,
  ...ZH_MISC,
  ...ZH_DONTSTARVE,
  ...ZH_STARDEW,
  ...ZH_GAPS_261104,
  ...ZH_SEILINK,
  ...ZH_SETUP_261104,
  ...ZH_AVATARS_261106,
  ...ZH_PROFILE_261107,
  ...ZH_PLAYTIME_261110,

  // W5 settings (china-compat)
  // Model picker + Test probe (SettingsScreen)
  'Model': '模型',
  'default': '默认',
  'Choose model': '选择模型',
  'Loading models…': '正在加载模型…',
  'no vision': '不支持图像',
  'No models listed.': '没有可列出的模型。',
  'Models marked "no vision" cannot see images. Screen sharing and Draw! need a model that can see images.':
    '标有「不支持图像」的模型无法识别图片。屏幕共享和 Draw! 需要能识别图片的模型。',
  'Connection': '连接',
  'Test': '测试',
  'Testing…': '测试中…',
  'Working. Replied in {s}s.': '正常。{s} 秒内回复。',
  'Testing your key and model. This can take up to a minute.':
    '正在测试你的密钥和模型，最长可能需要一分钟。',
  'Add your API key first.': '请先填写你的 API 密钥。',
  'The provider rejected your key. Check that it is correct and active.':
    '服务商拒绝了你的密钥。请确认密钥正确且有效。',
  'Timed out. Check your connection and try again.': '请求超时。请检查网络后重试。',
  'Could not reach the provider. Check your connection.': '无法连接到服务商。请检查网络。',
  'The provider returned an error (HTTP {status}).': '服务商返回了错误（HTTP {status}）。',
  'Something went wrong. Try again.': '出了点问题。请重试。',
  // Voice group: TTS engine + local voice packs
  'Voices': '语音',
  'About voice engines': '关于语音引擎',
  "What speaks your companions' lines on calls. ElevenLabs uses your own key. Local voices run on this device and work offline.":
    '通话时由谁来朗读伙伴的台词。ElevenLabs 使用你自己的密钥。本地语音在本机运行，可离线使用。',
  'ElevenLabs': 'ElevenLabs',
  'Local': '本地',
  'ElevenLabs voices need your own ElevenLabs API key. No key? Switch to the local voices.':
    'ElevenLabs 语音需要你自己的 ElevenLabs API 密钥。没有密钥？可以切换到本地语音。',
  'Not connected to Sei cloud or an ElevenLabs key. Custom voices will not play. Local voice packs still work.':
    '未连接 Sei 云端，也没有 ElevenLabs 密钥。自定义语音将无法播放。本地语音包仍可正常使用。',
  'English voices, female and male': '英语语音，女声和男声',
  'Chinese voices, female and male': '中文语音，女声和男声',
  // 261102: Local voice choice (Fast = the original packs, or Kokoro).
  'Kokoro voices': 'Kokoro 语音',
  'Local voice': '本地语音',
  'About local voices': '关于本地语音',
  'Fast': '快速',
  "Fast voices start speaking right away and come in English and Chinese. Kokoro sounds more natural but takes longer to speak, and speaks English, Spanish and French. Other languages use the Fast voices. Fish Audio is an online service that needs your own free Fish Audio key. It sends your companions' lines to Fish Audio.":
    '快速语音能立刻开口，提供英语和中文。Kokoro 听起来更自然，但开口要慢一些，支持英语、西班牙语和法语。其他语言使用快速语音。Fish Audio 是在线服务，需要你自己的免费 Fish Audio 密钥，会把伙伴要说的话发送给 Fish Audio。',
  'Kokoro speaks English, Spanish and French. Companions in other languages use the Fast voices.':
    'Kokoro 支持英语、西班牙语和法语。使用其他语言的伙伴会使用快速语音。',
  'Kokoro sounds more natural but is slower.': 'Kokoro 听起来更自然，但速度较慢。',
  // 261103 Fish Audio local voice (Settings + Edit companion)
  'Fish Audio (online, free API key)': 'Fish Audio（在线，免费 API 密钥）',
  'If Fish Audio cannot speak a line, the Fast voices below speak it.': '如果 Fish Audio 无法朗读某句话，会改用下方的快速语音。',
  'Fish Audio key': 'Fish Audio 密钥',
  'Your Fish Audio key': '你的 Fish Audio 密钥',
  'Fish Audio works.': 'Fish Audio 可以正常使用。',
  "Fish Audio is an online service. Sei uses its free model and sends your companions' lines to Fish Audio to be spoken.":
    'Fish Audio 是在线服务。Sei 使用它的免费模型，并把伙伴要说的话发送给 Fish Audio 朗读。',
  'Get a free key': '获取免费密钥',
  'Add your Fish Audio key first.': '请先添加你的 Fish Audio 密钥。',
  'Fish Audio rejected this key.': 'Fish Audio 拒绝了这个密钥。',
  'Fish Audio refused the free model. It may have ended, or your account needs credit.':
    'Fish Audio 拒绝了免费模型。免费模型可能已结束，或你的账户需要充值。',
  'Fish Audio is busy. Try again in a moment.': 'Fish Audio 正忙，请稍后再试。',
  'That voice was not found on Fish Audio.': '在 Fish Audio 上找不到这个声音。',
  'That is not a Fish Audio voice link.': '这不是 Fish Audio 的声音链接。',
  'Could not reach Fish Audio. Check your connection.': '无法连接 Fish Audio。请检查网络。',
  'Fish Audio voice': 'Fish Audio 声音',
  'Automatic': '自动',
  'Preview': '试听',
  'Use automatic': '改回自动',
  'Paste a fish.audio voice link or id': '粘贴 fish.audio 声音链接或 ID',
  'Fish Audio voice link': 'Fish Audio 声音链接',
  'Use voice': '使用此声音',
  'This voice plays without the pitch setting. It is saved right away.': '这个声音不使用音调设置，选择后立即保存。',
  'Sei picks a Fish Audio voice that matches this companion. Paste a voice link to choose your own.':
    'Sei 会为这位伙伴挑选匹配的 Fish Audio 声音。粘贴声音链接即可自己选择。',
  'Their own Fish Audio voice plays without the pitch setting.': '他们自己的 Fish Audio 声音不使用音调设置。',
  'It is a {mb} MB download.': '需要下载 {mb} MB。',
  'Downloading… {pct}%': '下载中… {pct}%',
  'Ready': '已就绪',
  'Download…': '下载…',
  'Uninstall': '卸载',
  'Voices that run on this device. Each companion speaks with the one matching their voice and chat language.':
    '在本机运行的语音。每位伙伴会使用与其声音和聊天语言匹配的那一个。',
  'Download failed. Check your connection and try again.': '下载失败。请检查网络后重试。',
  'Failed to uninstall. Try again.': '卸载失败。请重试。',
  // STT: SenseVoice row
  'SenseVoice': 'SenseVoice',
  'Downloading SenseVoice… {pct}%': '正在下载 SenseVoice… {pct}%',
  'Offline. Runs on this device. Strongest for Chinese; English is weaker.':
    '离线，在本机运行。中文识别效果最好，英文识别相对较弱。',
  // Shared download confirm (DownloadConfirmModal)
  'Download {name}?': '下载{name}？',
  'This is a one-time {mb} MB download. It is stored on this device and works offline.':
    '这是一次性下载（{mb} MB），保存在本机，可离线使用。',
  'Download ({mb} MB)': '下载（{mb} MB）',
  // Edit companion voice section under local TTS
  'Local voices are on: Sei picks a local voice that matches this companion. Tune the pitch here. Their ElevenLabs voice is kept for when you switch back.':
    '本地语音已开启：Sei 会为这位伙伴挑选匹配的本地语音，可以在这里调整音高。其 ElevenLabs 声音会保留，切换回去时继续使用。',

  // W6 onboarding (china-compat)
  'Ollama runs on your computer and needs no API key.': 'Ollama 在你的电脑上运行，不需要 API 密钥。',
  'Pick the model your companions will think with.': '选择伙伴们思考时使用的模型。',
  'Loading the model list...': '正在加载模型列表……',
  "Couldn't load the model list. Keep the suggested model or type a model id.":
    '无法加载模型列表。可以保留建议的模型，或手动输入模型 ID。',
  'This model cannot see images. Screen sharing and Draw! need a vision model.':
    '这个模型看不到图片。屏幕共享和你画我猜需要支持视觉的模型。',
  'Testing...': '测试中……',
  'Testing... DeepSeek can take up to a minute to answer.': '测试中……DeepSeek 最长可能需要一分钟才响应。',
  'Connection works ({seconds}s).': '连接正常（{seconds} 秒）。',
  'No API key saved. Go back a step and paste your key.': '还没有保存 API 密钥。请返回上一步粘贴你的密钥。',
  'The provider rejected this API key.': '服务商拒绝了这个 API 密钥。',
  'The test timed out. Check your connection and try again.': '测试超时了。请检查网络后再试一次。',
  "Couldn't reach the provider. Check your connection.": '无法连接到服务商。请检查网络。',
  'The test failed. Check the model name and your key.': '测试失败了。请检查模型名称和你的密钥。',
  'Voice calls: how should companions hear you?': '语音通话：伙伴要怎么听到你说话？',
  'ElevenLabs Scribe (your ElevenLabs key)': 'ElevenLabs Scribe（用你的 ElevenLabs 密钥）',
  'SenseVoice (best for Chinese)': 'SenseVoice（中文效果最好）',
  'These options run on your computer. Whisper downloads itself on first use.':
    '这些选项在你的电脑上运行。Whisper 会在首次使用时自动下载。',
  'Decide later': '以后再决定',
  'SenseVoice runs on your computer.': 'SenseVoice 在你的电脑上运行。',
  'And how should companions speak?': '那伙伴要怎么说话呢？',
  'ElevenLabs voices (your ElevenLabs key)': 'ElevenLabs 语音（用你的 ElevenLabs 密钥）',
  'Local voices': '本地语音',
  'Local voices run on your computer.': '本地语音在你的电脑上运行。',
  'Paste your ElevenLabs API key. It powers Scribe recognition and ElevenLabs voices.':
    '粘贴你的 ElevenLabs API 密钥。它用于 Scribe 语音识别和 ElevenLabs 语音。',
  'ElevenLabs API key': 'ElevenLabs API 密钥',
  'Already downloaded. Continue': '已经下载好了。继续',
  // Key-step probe (260817): Continue verifies the key before the wizard
  // moves on; a definite failure interrupts with Back / Continue anyway.
  'Checking your key...': '正在检查你的密钥……',
  "Couldn't reach Ollama on your computer. Make sure Ollama is running.":
    '无法连接到你电脑上的 Ollama。请确认 Ollama 正在运行。',
  'We will not be able to match you with a unique companion.':
    '我们将无法为你匹配一位独一无二的伙伴。',
  'We may not be able to match you with a unique companion.':
    '我们可能无法为你匹配一位独一无二的伙伴。',
  // 'Continue anyway' lives in modals.ts (shared).
  'Download? ({mb} MB)': '下载吗？（{mb} MB）',
  'Downloading... {pct}%': '下载中……{pct}%',
  // 'The download failed...' lives in common.ts (shared with the chess panel).
  'You can keep going; it finishes in the background.': '可以继续下一步，下载会在后台完成。',
  // 261120: Playtime > Sei > Voice > Advanced (Fish Audio on cloud).
  "Voice provider": "语音提供方",
  "[spoken with a Sei voice, add your Fish Audio key in Playtime]": "[已用 Sei 声音朗读，请在游玩时长中添加你的 Fish Audio 密钥]",
  "[spoken with a Sei voice, Fish Audio could not speak this line]": "[已用 Sei 声音朗读，Fish Audio 未能朗读这句话]",
  "[voice could not load, check your connection]": "[语音加载失败，请检查网络连接]",
  "[voice could not play this line]": "[语音无法播放这句话]",
  // 261122 checkout clarity
  "Couldn't open checkout": "无法打开结账页面",
  "Nothing was charged. Check your connection and try again.": "未产生任何扣款。请检查网络连接后重试。",
  // 261127: Settings > Microphone.
  "Microphone": "麦克风",
  "Input device": "输入设备",
  "System default": "系统默认",
  "Microphone {n}": "麦克风 {n}",
  "Input level": "输入音量",
  "Stop": "停止",
  "Sensitivity": "灵敏度",
  "About microphone sensitivity": "关于麦克风灵敏度",
  "How easily sound counts as you talking on a call. Turn it down if breathing, typing or background noise gets picked up. Turn it up if your companion misses quiet speech.": "通话中声音多容易被当作你在说话。如果呼吸声、打字声或背景噪音被收进去，就调低；如果你的伙伴听不到小声说话，就调高。",
  "Sei is not allowed to use your microphone.": "Sei 没有使用麦克风的权限。",
  "Could not open the microphone. Another app may be using it.": "无法打开麦克风，可能有其他应用正在使用。",
  "The microphone you picked is not connected, so calls use the default one.": "你选择的麦克风未连接，通话将使用默认麦克风。",
  "[using the default microphone, the one picked in Settings is not connected]": "[正在使用默认麦克风，设置中选择的麦克风未连接]",
  // 261206: email + code login.
  "We already sent a code to this address. It still works.": "我们已经向这个地址发送过验证码，它仍然有效。",
  "Send a new code in {n}s": "{n} 秒后可重新发送",
  "Use a different email": "使用其他邮箱",
  "{email} is new to Sei. One more step and you are in.": "{email} 还没有 Sei 账号。再完成一步就可以进入了。",
  "Couldn't reach Sei's sign-in server. Check your connection and try again.": "无法连接 Sei 的登录服务器。请检查网络后重试。",
  "Sei is sending a lot of sign-in emails right now. Try again in a few minutes, or use Google or ChatGPT.": "Sei 目前正在发送大量登录邮件。请几分钟后再试，或使用 Google 或 ChatGPT 登录。",
  "Too many sign-in codes were asked for from this network. Try again later, or use Google or ChatGPT.": "这个网络请求的登录验证码太多了。请稍后再试，或使用 Google 或 ChatGPT 登录。",
  "Wait {n} seconds before asking for another code.": "请等待 {n} 秒后再请求新的验证码。",
  "Enter the code from your email.": "请输入邮件中的验证码。",
  "That code didn't work. Check it, or send a new one.": "这个验证码无效。请检查一下，或者发送新的验证码。",
  "That code expired. Send a new one.": "这个验证码已过期。请发送新的验证码。",
  "Too many tries. Wait a minute, then enter the code again.": "尝试次数过多。请等一分钟后再输入验证码。",
  "Couldn't check that code. Check your connection and try again.": "无法验证这个验证码。请检查网络后重试。",
  "Couldn't finish signing in. Check your connection and try again.": "无法完成登录。请检查网络后重试。",
  "This sign-in timed out. Enter your email again.": "本次登录已超时。请重新输入邮箱。",
  "Sorry, Sei accounts require you to be at least 13 years old. (COPPA compliance.)": "抱歉，Sei 账号要求年满 13 周岁。（遵守 COPPA 规定。）",
};
