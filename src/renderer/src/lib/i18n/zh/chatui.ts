/** Filled by the localization sweep. See ../zh.ts for the dictionary rules. */
export const ZH_CHATUI: Record<string, string> = {
  // ChatTopBar
  'Companion': '伙伴',
  "Open {name}'s profile": '打开{name}的资料页',
  'Play together': '一起玩',
  'Back to chat': '返回聊天',
  'Voice call': '语音通话',

  // IconRail
  'Primary': '主导航',
  'Home': '主页',
  'World': '世界',
  'Awaken a companion': '唤醒一位伙伴',
  'Awaken': '唤醒',
  'Usage: {pct}%': '用量：{pct}%',
  'Plan': '套餐',
  'Switch to cloud': '切换到云端',
  '{name}, on a call': '{name}，通话中',
  '{name}, playing a game': '{name}，游戏中',
  'Party full': '队伍已满',
  'All {n} companion slots are taken. Release a companion from their page to make room for a new one.':
    '全部{n}个伙伴栏位都已被占用。到伙伴的页面放走一位，为新伙伴腾出位置。',
  'Got it': '知道了',
  'Switch to cloud?': '切换到云端？',
  "Sign in to use Sei's hosted AI. You keep your local characters either way.":
    '登录即可使用 Sei 托管的 AI。无论如何，你的本地角色都会保留。',
  'Not now': '暂时不用',

  // GameSurface
  'Show chat, new messages': '显示聊天，有新消息',
  'Show chat': '显示聊天',
  'Hide chat': '隐藏聊天',
  'Enter fullscreen': '进入全屏',
  'Exit fullscreen': '退出全屏',
  'Fullscreen': '全屏',
  'Return to call with {name}': '返回与{name}的通话',
  'Return to call': '返回通话',
  'End game': '结束游戏',
  'This will end the game.': '这将结束本局游戏。',

  // GamesPickerModal
  'your companion': '你的伙伴',
  'About {name}': '关于{name}',
  'SOON': '敬请期待',
  'Suggest a game': '推荐一款游戏',
  'Game': '游戏',
  'What game should we add?': '你希望我们加入什么游戏？',

  // CallControls + the desktop overlay's chrome buttons
  'Mute': '静音',
  'Unmute': '取消静音',
  'Deafen': '拒听',
  'Undeafen': '取消拒听',
  'Show the scene': '显示场景',
  'Show the call view': '显示通话界面',
  'Stop sharing': '停止共享',
  'Interrupt': '打断',
  'Share screen': '共享屏幕',
  'Leave call': '离开通话',
  'Show captions': '显示字幕',
  'Hide captions': '隐藏字幕',
  'Hold to move': '按住拖动',

  // Screen share (Backseat)
  'Backseat': 'Backseat',
  // Disabled-state tooltips (260907)
  'End the Minecraft session to use Backseat': '结束 Minecraft 会话后才能使用 Backseat',
  'End the Minecraft session to share your screen': '结束 Minecraft 会话后才能共享屏幕',
  'Start a voice call to share your screen': '先开始语音通话才能共享屏幕',
  // Vision gate (china-compat W9)
  'Screen sharing needs a model that can see images. Your current model ({model}) does not support vision.':
    '屏幕共享需要能看懂图像的模型。你当前的模型（{model}）不支持视觉能力。',
  'Screen sharing needs a model that can see images. Your current model does not support vision.':
    '屏幕共享需要能看懂图像的模型。你当前的模型不支持视觉能力。',
  'NEW': '新功能',
  'Show {name} your screen': '把你的屏幕分享给{name}',
  'Sound is shared too, so {name} can hear it.': '声音也会一起共享，{name} 能听到。',
  'Sharing starts a voice call.': '开始共享会同时发起语音通话。',
  'Window': '窗口',
  'Entire screen': '整个屏幕',
  'Looking for what you have open...': '正在查找你打开的内容...',
  'No windows open to share. Open something and come back.':
    '没有可共享的窗口。先打开一个再回来。',
  'No screens available to share.': '没有可共享的屏幕。',
  'Show avatar in screen recordings': '在录屏中显示形象',
  'Keep this off unless you want to record the avatar.': '除非你要录制形象，否则请保持关闭。',
  'Starting...': '正在开始...',
  'Share': '共享',
  'Your companion': '你的伙伴',
  'Screen share': '屏幕共享',
  'Sharing {what}': '正在共享{what}',
  'your screen': '你的屏幕',

  // McDashboardPanel
  "{name}'s Minecraft dashboard": '{name}的 Minecraft 仪表盘',
  '{name} in Minecraft': '{name} 在 Minecraft 中',
  'Status': '状态',
  'Paused': '已暂停',
  "{name}'s inventory": '{name}的物品栏',
  'Inventory': '物品栏',
  'Minimap': '小地图',
  'The Nether': '下界',
  'The End': '末地',
  'Overworld': '主世界',
  'Companion controls': '伙伴控制',
  'Pause': '暂停',
  'Mode': '模式',
  'Reactive': '被动',
  'Proactive': '主动',
  'Disconnect': '断开连接',
  'Waiting for {name}...': '正在等待{name}...',
  'Freezes your companion in the game. They stand still and stop thinking until you unpress it.':
    '将你的伙伴在游戏中冻结。他们会原地站立并停止思考，直到你再次按下取消。',
  'The AI follows simple instructions. Does not act without your command. Costs less usage.':
    'AI 只执行简单指令，没有你的命令不会行动。消耗的用量更少。',
  'The AI plays Minecraft alongside you. Can act without your command. Costs more usage.':
    'AI 与你一起玩 Minecraft，可以在没有你命令时自行行动。消耗的用量更多。',
  'Your companion leaves the world. You can launch them back in whenever you want.':
    '你的伙伴会离开世界。你随时可以再次让他们进入。',

  // McDashVitals
  'Health {value} of 20': '生命值 {value}/20',
  'Food {value} of 20': '饥饿值 {value}/20',

  // McDashMinimap
  'Minimap around the companion': '伙伴周围的小地图',
  'Surveying...': '勘测中...',

  // McLaunchPanel
  'Connecting...': '连接中...',
  'Starting companion...': '正在启动伙伴...',
  'Joining your world...': '正在进入你的世界...',
  'Launch': '启动',
  'How do I set up launch?': '如何设置启动？',
  // Skin line on the launch panel (lib/skinGeneration, 261027 lazy skins).
  "Making {name}'s Minecraft skin...": '正在制作 {name} 的 Minecraft 皮肤...',
  "Not enough credits to make {name}'s Minecraft skin. They will use a simple one for now.":
    '额度不足，无法制作 {name} 的 Minecraft 皮肤。暂时先用一个简单的皮肤。',
  "You've made the most skins allowed today. {name} will use a simple one for now.":
    '今天制作的皮肤已达上限。{name} 暂时先用一个简单的皮肤。',
  "Couldn't make {name}'s Minecraft skin. They will use a simple one for now.":
    '{name} 的 Minecraft 皮肤制作失败。暂时先用一个简单的皮肤。',
  'Works with most Minecraft Java versions from {oldest} to {newest}.': '支持 {oldest} 至 {newest} 之间的大多数 Minecraft Java 版本。',
  'Your open world is on Minecraft {version}, which Sei cannot join yet. Sei works with most Minecraft Java versions from {oldest} to {newest}.':
    '你打开的世界是 Minecraft {version}，Sei 暂时无法加入。Sei 支持 {oldest} 至 {newest} 之间的大多数 Minecraft Java 版本。',
  // "Which versions?" list (McLaunchPanel + UnsupportedVersionModal, 260929).
  'Which versions?': '支持哪些版本？',
  'Versions Sei can join': 'Sei 可以加入的版本',
  'Versions not listed here will not work.': '未列出的版本无法使用。',
  // Span inside the supported-version list ("1.19 to 1.21.11"), lib/mcVersions.
  '{from} to {to}': '{from} 至 {to}',
  // Minecraft setup steps on the launch panel (McSteps, 260909).
  'Minecraft setup steps': 'Minecraft 设置步骤',
  'Looking for Minecraft on this computer...': '正在这台电脑上查找 Minecraft…',
  'Minecraft Java Edition is installed.': '已安装 Minecraft Java 版。',
  'Install Minecraft Java Edition from minecraft.net, then check again.': '请从 minecraft.net 安装 Minecraft Java 版，然后重新检查。',
  'Get Minecraft': '获取 Minecraft',
  'Your Minecraft is Sei-ready: Fabric for {version} with companion skins. Pick the "Sei {version}" profile in the launcher.': '你的 Minecraft 已为 Sei 准备就绪：{version} 版 Fabric 和伙伴皮肤。请在启动器中选择“Sei {version}”配置。',
  'Set up a Sei-ready Minecraft: a separate "Sei" profile in your launcher on a version Sei can join (up to {latest}), with Fabric and the companion-skin mod. One time, about a minute. Your own profile is not changed.':
    '设置一个为 Sei 准备的 Minecraft：在启动器中新增一个独立的“Sei”配置，使用 Sei 能加入的版本（最高 {latest}），并装好 Fabric 和伙伴皮肤模组。只需一次，约一分钟。不会改动你自己的配置。',
  'Minecraft Java Edition': 'Minecraft Java 版',
  'A Sei-ready Minecraft': '为 Sei 准备的 Minecraft',
  'A world open to LAN': '开放到局域网的世界',
  'Set up': '设置',
  'Do not show again': '不再显示',
  'Your world is open to LAN.': '你的世界已开放到局域网。',
  'Open a world to LAN:': '把世界开放到局域网：',
  'Set up Minecraft for Sei': '为 Sei 设置 Minecraft',
  'Sei adds a separate "Sei" profile to your Minecraft launcher: Fabric on a Minecraft version Sei can join, plus a small mod (CustomSkinLoader) so each companion shows their own skin and name in your world. Your own profile is not changed. Takes about a minute.':
    'Sei 会在你的 Minecraft 启动器中新增一个独立的“Sei”配置：在 Sei 能加入的 Minecraft 版本上安装 Fabric，再加一个小模组（CustomSkinLoader），让每位伙伴在你的世界里显示自己的皮肤和名字。不会改动你自己的配置。约需一分钟。',

  // McInstallList / McInstallRow
  'Detected Minecraft installs': '检测到的 Minecraft 安装',
  'Limited': '受限',
  'Sei enabled': '已启用 Sei',
  'Mod missing': '缺少模组',
  'Re-run setup to reinstall.': '重新运行设置以重新安装。',
  'Version drift': '版本不一致',
  'Re-run setup to update.': '重新运行设置以更新。',
  'Vanilla launcher': '原版启动器',
  'Enable Sei for {name}': '为{name}启用 Sei',
  "Sei can join the same server, but Lunar doesn't support custom skin mods, so the bot will appear with a default Mojang skin.":
    'Sei 可以加入同一服务器，但 Lunar 不支持自定义皮肤模组，因此机器人会以默认 Mojang 皮肤出现。',

  // InstallProgressList
  'Queued': '排队中',
  'Downloading Fabric Loader… {pct}%': '正在下载 Fabric Loader… {pct}%',
  'Installing Fabric Loader…': '正在安装 Fabric Loader…',
  'Scanning your mods…': '正在扫描你的模组…',
  'Scanning your mods (linked {linked} of {total} so far, {excluded} excluded).':
    '正在扫描你的模组（目前已链接 {linked}/{total}，排除 {excluded} 个）。',
  'Downloading CustomSkinLoader… {pct}%': '正在下载 CustomSkinLoader… {pct}%',
  'Placing mod…': '正在放置模组…',
  'Writing config…': '正在写入配置…',
  'Setup complete': '设置完成',
  'Setup failed': '设置失败',
  'Cancelled': '已取消',
  'Skipped': '已跳过',
  'Lunar Client needs no setup. Skin mods are not supported.':
    'Lunar Client 无需设置。不支持皮肤模组。',

  // Banner
  'Dismiss': '忽略',

  // UsageBar
  'Played {time} total': '累计游玩 {time}',
  "Couldn't check your account right now. Refresh to try again.":
    '暂时无法查询你的账户。请刷新重试。',
  'usage unavailable': '用量不可用',
  '{pct} percent used': '已使用 {pct}%',
  'Refresh': '刷新',
  'Refresh plan usage': '刷新套餐用量',

  // games.ts catalog (tile captions + hover descriptions)
  '{name} joins your Minecraft world as a real player, walking beside you, mining, building, and talking as you explore together.':
    '{name} 会以真实玩家的身份加入你的 Minecraft 世界，走在你身旁，一边挖矿、建造，一边和你聊天，陪你一起探索。',
  'A classic game of chess against {name}, right inside your chat. Untimed, so take as long as you like.':
    '在聊天里就能和 {name} 来一盘经典国际象棋。不限时，想思考多久都可以。',
  'Take turns sketching and guessing with {name}. Whoever is guessing types in the chat, and any sentence with the word in it counts.':
    '和 {name} 轮流画画和猜词。猜的一方在聊天里输入，只要句子里包含那个词就算猜中。',
  'Share a window and {name} watches you play, reacting as it happens and saying what they want to see you try next. Works with any game.':
    '共享一个窗口，{name} 会看着你玩，实时做出反应，并说出接下来想看你尝试什么。适用于任何游戏。',
  'Farm side by side in Pelican Town. {name} joins your co-op farm to plant, mine, and chat through the seasons with you.':
    '在鹈鹕镇并肩务农。{name} 会加入你的合作农场，和你一起种地、挖矿，聊着天度过四季。',
  'Survive the Constant together. {name} gathers, fights, and keeps the fire going with you through the night.':
    '一起在永恒大陆求生。{name} 会采集、战斗，和你一起守着火堆熬过黑夜。',
  'A quiet co-working session. {name} keeps you company while you get things done.':
    '一段安静的共同工作时光。{name} 会在你做事时陪伴你。',
  'Tell us what you want to play together. Suggestions go straight to the team.':
    '告诉我们你想一起玩什么。建议会直接送达团队。',
  // Guided first moment (260926): the next-step card under the first greeting.
  'Play chess now': '现在来下棋',
  'Summon me in Minecraft': '叫我进 Minecraft',
  'Call me': '给我打电话',
  // 261023: Backseat leads the card (a screen share, over any game).
  'Show me your game': '让我看你玩游戏',
  // T630: chat attachments + read replies aloud.
  "Read replies aloud": "朗读回复",
  "Attach files": "添加附件",
  "This model can't see images": "这个模型看不到图片",
  "Attachments are off during calls and games": "通话和游戏中无法添加附件",
  "Drop files to attach": "拖放文件以添加附件",
  "This model can't read PDFs yet. Paste the text or attach a text file instead.": "这个模型暂时读不了 PDF。请粘贴文字，或改为添加文本文件。",
  "Up to {count} attachments per message": "每条消息最多{count}个附件",
  "Those files are too large together. Try fewer or smaller ones.": "这些文件加起来太大了。请少选几个，或换小一点的文件。",
  "That file is too large. Images can be up to 10 MB, documents up to 2 MB.": "文件太大了。图片最大 10 MB，文档最大 2 MB。",
  "That file type is not supported.": "不支持这种文件类型。",
  "That file could not be read.": "无法读取这个文件。",
  "[no voice to read with, set one up in Playtime]": "[没有可用于朗读的声音，请在游玩时长中设置]",
};
