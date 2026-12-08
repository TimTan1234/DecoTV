# DecoTV 播放器重做计划

分支：`feat/player-rewrite`
原型（UI/交互的参考标准）：`prototype/player.html`

## 目标

1. PWA 能正常安装和使用（Android、iOS、桌面）。
2. 播放页不卡顿。
3. 用 Vidstack（`@vidstack/react`，已安装）替换 Artplayer，UI 和交互按原型实现。
4. 现有功能一个都不能丢。

## 现状要点

- `src/app/play/page.tsx` 共 6554 行，55 个 `useState`，38 个 `useEffect`。
- Artplayer 在 `page.tsx` 约 3840–4650 行的一个 `useEffect` 里创建。`artPlayerRef` 被引用 135 次，主要用到：`currentTime`、`duration`、`paused`、`volume`、`playbackRate`、`video`、`video.hls`、`notice.show`、`on(...)`、`setting.update`、`controls.update`、`fullscreen`、`destroy`、`plugins.artplayerPluginDanmuku`。
- 播放器依赖的功能：hls.js 自定义 loader（去广告 `CustomHlsJsLoader`）、缓冲配置 `getHlsBufferConfig`、跳过片头片尾、播放进度保存、私有库（Jellyfin）进度上报、起播失败自动换源（`PLAYBACK_STARTUP_FAILOVER_MS`）、画面看门狗、音轨切换、投屏 `useCast`、弹幕 `useDanmu`、下载、Wake Lock、键盘快捷键、倍速记忆。
- `src/app/live/page.tsx` 也用 Artplayer。**直播页不在本次范围内**，所以 `artplayer` 依赖保留。
- PWA：没有任何代码注册 Service Worker；`public/sw.js` 和 `public/workbox-e9849328.js` 是旧版 next-pwa 的残留，缓存清单指向早已不存在的构建文件。manifest 由 `scripts/generate-manifest.js` 生成，缺少 `id`、`theme_color`、maskable 图标；iOS 的 `apple-mobile-web-app-capable` 被错写进 manifest，没有写成 `<meta>`。
- 卡顿：`src/components/ParticleBackground.tsx` 只对 `/douban`、`/search`、`/source-browser` 开启 lite 模式，`/play` 仍在视频背后渲染带模糊和混合效果的动画色块，以及 `globals.css` 里的 `.bg-animated-gradient` 动画。

## 规则

- 每个阶段结束都必须通过：`pnpm typecheck`、`pnpm lint:strict`、`pnpm test`。阶段 4 结束后还要跑 `pnpm build`。
- 包管理用 `corepack pnpm`，不要新增依赖（Vidstack、hls.js 都已安装）。
- 改动要小而准，不顺手重构无关代码，保持现有代码风格（Prettier 配置在 `.prettierrc.js`）。
- 不要 commit，不要 push。由主会话审查后再提交。
- 有不确定、需要取舍的地方，记录在本文件末尾的「待决问题」，不要自己猜。

## 阶段 0：环境基线

1. 运行 `corepack pnpm install`。
2. 运行 typecheck、lint、test，记录基线结果。已有的失败要写进「待决问题」，不要算作本次引入的问题。

## 阶段 1：修 PWA

1. `scripts/generate-manifest.js`：加 `id: '/'`、`theme_color`、`background_color`、`orientation: 'any'`，图标加 `purpose: 'any'` 和 `purpose: 'maskable'`（maskable 可以先复用 512 图标，在「待决问题」里注明需要带安全边距的专用图标），加 `shortcuts`（搜索、播放记录，路径以现有路由为准）。删除写错位置的 `apple-mobile-web-app-*` 字段。
2. `src/app/layout.tsx`：用 Next 的 `metadata.appleWebApp` 和 `viewport.themeColor` 生成 iOS meta 和 theme-color，不要手写重复的 `<meta>`。
3. 删除 `public/sw.js` 和 `public/workbox-e9849328.js`，手写一个最小的 `public/sw.js`：
   - 只缓存应用外壳和 `/_next/static/` 下的静态资源（cache-first），页面导航用 network-first 并提供离线兜底页。
   - 绝对不缓存视频、m3u8、ts 分片和 `/api/`。
   - 缓存名带版本号，`activate` 时清理旧缓存。
4. 新建一个客户端组件，在生产环境注册 `/sw.js`，并在 layout 中挂载。
5. 安全区：独立窗口模式下，顶部导航和底部导航要考虑 `env(safe-area-inset-*)`。先检查 `MobileBottomNav`、`MobileHeader` 有没有处理过。

验证：`pnpm build` 之后用 `pnpm start` 启动，确认 `/manifest.json` 和 `/sw.js` 可以访问，确认 Service Worker 注册成功（可以用 Playwright 读取 `navigator.serviceWorker.controller`）。

## 阶段 2：先解决卡顿

1. `ParticleBackground`：`/play` 和 `/live` 不渲染动画色块。`.bg-animated-gradient` 的动画在这两个页面也停掉（复用现有的 `data-render-mode='lite'` 机制，或者新增一种模式）。
2. `page.tsx`：切换去广告开关时不要销毁重建播放器（把 `blockAdEnabled` 从创建播放器的 effect 依赖里去掉，改成读 ref，下一次加载片源时生效）。
3. 把 `timeupdate` 回调里会触发整页 `setState` 的地方找出来，改为节流或改用 ref。

验证：typecheck、lint、test 通过。在回复里列出改了哪些依赖和 setState。

## 阶段 3：新建 Vidstack 播放器组件

新目录 `src/components/player/`：

- `DecoPlayer.tsx`：基于 `@vidstack/react` 的 `MediaPlayer` 和 `MediaProvider`。控件全部自己写，**不使用** `DefaultVideoLayout`。
  - HLS：在 `onProviderChange` 里，如果是 HLS provider，就设置 `provider.library = Hls`，`provider.config` 使用现有的缓冲配置和去广告 loader 逻辑（从 `page.tsx` 移过来或抽成共享函数）。
  - 对外暴露命令式 handle（`forwardRef` + `useImperativeHandle`），名字和语义尽量贴近 `page.tsx` 现在对 `artPlayerRef` 的用法：`currentTime`（读/写）、`duration`、`paused`、`volume`、`playbackRate`、`video`（HTMLVideoElement）、`hls`（hls.js 实例）、`play()`、`pause()`、`notice(msg)`、`enterFullscreen()`、`exitFullscreen()`。这样 `page.tsx` 的改动可以集中在替换引用上。
  - 事件用 props 回调传出：`onReady`、`onCanPlay`、`onPlaying`、`onTimeUpdate`、`onPause`、`onPlay`、`onEnded`、`onError`、`onRateChange`、`onVolumeChange`。
  - 组件内部的播放状态用 `useMediaState` / `useMediaStore` 读取，只重渲染控件，不要把每次 timeupdate 抛给 page 做 setState。
- `PlayerControls.tsx`：按原型实现控制栏、进度条（已播放 + 已缓冲 + 片头结束标记 + 悬停时间提示）、音量、倍速菜单、弹幕开关和设置、选集按钮、画中画、网页全屏、全屏、全屏时顶部标题栏、控件自动隐藏。
- `PlayerGestures.tsx`：按原型实现手势：单击、双击、横向拖动调进度、左半边纵向调亮度、右半边纵向调音量、长按 2 倍速、全屏锁屏。
- `DanmakuLayer.tsx`：用 DOM + Web Animations 渲染弹幕，数据来自 `useDanmu` 返回的弹幕列表，按视频时间同步；暂停时动画暂停，跳转进度时清空。设置项复用现有的 `DanmukuSettings`（不透明度、密度、显示区域等）以及 localStorage key `decotv_danmuku_settings`。同一行满了就丢弃，不重叠。
- `PlayerOverlays.tsx`：起播提示（“已从 xx:xx 继续播放 / 从头播放”）、跳过片头按钮、下一集卡片、加载中、错误提示 + 换源按钮。
- 键盘快捷键放在播放器组件内部（参照原型的按键表），删除 `page.tsx` 里和它重复的处理，保留页面级的其他快捷键。
- iPhone 不支持元素全屏：在 iOS 上全屏按钮改用「网页全屏 + `screen.orientation.lock('landscape')`（如果支持）」，保证自定义控件和弹幕在全屏时依然可见。
- 视觉：沿用原型的设计变量（`--accent` 等）。主色要求做成一个 CSS 变量，方便以后替换。
- 纯逻辑（时间格式化、手势方向判断、弹幕分行分配）抽成纯函数，在 `__tests__/` 下加一个小的 Jest 测试。

验证：新增一个只在开发环境可用的页面 `src/app/dev/player/page.tsx`（生产环境 `notFound()`），用原型里的公开测试流渲染 `DecoPlayer`。用 Playwright（在 1440×900 和 Pixel 7 两种尺寸下）确认：能起播、控件能显示和隐藏、倍速菜单可用、弹幕在滚动、没有控制台报错。

## 阶段 4：在 page.tsx 里替换 Artplayer

1. 用 `DecoPlayer` 替换创建 Artplayer 的 effect，把原来的 `.on(...)` 监听逐个迁到对应的回调 props 上。
2. 逐项迁移并确认仍然可用：跳过片头片尾、进度保存（含暂停时保存）、私有库进度上报、起播失败自动换源、画面看门狗、音轨切换、投屏、下载、Wake Lock、倍速记忆、音量记忆、弹幕（含手动匹配弹窗）、自动下一集。
3. 删除只为 Artplayer 服务的代码：`patchMobileProgressMouseSeek`、`buildAudioTrackControl` 中 Artplayer 专用的 HTML 拼接、`decoArtplayerTheme` 在播放页的引用等。**直播页仍在用的代码不要删。**
4. 选集、换源 UI：手机上用底部弹出面板（原生 `<dialog>`），电脑上保持右侧面板，全屏时在播放器内从右侧滑出。

验证：typecheck、lint、test、build 全部通过；用 Playwright 打开开发页确认可以播放。在回复中逐项列出第 2 步的功能各自迁到了哪里。

## 不在本次范围

- 直播页 `/live`。
- 进度条缩略图预览（片源一般不提供缩略图）。
- 播放页浅色主题。
- 数据层（搜索、测速、播放记录存储）重构。

## 待决问题

（由执行者在这里追加）

### 阶段 0–2 执行记录

- 基线：`typecheck`、`lint:strict`、`test`（21 套件 / 109 用例）全部通过，没有已有失败。
- `package.json` 里的 `build` / `dev` 脚本内部调用裸 `pnpm`，在只有 `corepack pnpm` 的环境下会报 `pnpm: not found`。验证时手动执行了 `node scripts/generate-manifest.js`、`node scripts/generate-version-metadata.js` 再 `corepack pnpm exec next build`。阶段 4 的 `pnpm build` 建议在 PATH 里放一个 `pnpm` shim，或同样拆开执行。`gen:version` 会改写已被 git 跟踪的 `public/VERSION.txt` 和 `public/version.json`，已还原，提交前注意不要带入。
- 维护图标：manifest 的 `maskable` 图标暂时复用 `icon-512x512.png`，需要设计一张带安全边距（主体在中心 80% 圆内）的专用图标，替换 `scripts/generate-manifest.js` 里的 TODO。
- manifest `shortcuts`：现有路由里没有独立的「播放记录」页，播放记录在首页的「继续观看」栏，所以第二个快捷方式指向 `/`，名称为「继续观看」。如果以后要独立页面，改这里。
- `src/proxy.ts`：`/sw.js` 和 `/offline.html` 原本不在免认证列表里，未登录时请求会被重定向到 `/login`，Service Worker 注册会失败（SW 脚本不允许重定向）。已加入 `shouldSkipAuth` 的 `skipPaths`。
- iOS 状态栏样式：沿用原来的 `black`（不透明，不侵入内容区），没有改为 `black-translucent`。若想要沉浸式状态栏，需要改为 `black-translucent`，`MobileHeader` / `PageLayout` 已经按 `env(safe-area-inset-top)` 做了适配。需要产品决定。
- Service Worker 策略：页面导航只做 network-first + 离线兜底页，没有缓存页面 HTML（页面带登录态、`force-dynamic`，缓存可能展示过期或他人内容）。因此「应用外壳」只有 `/offline.html`，加上运行时 cache-first 的 `/_next/static/` 与 `/icons/`。如果要真正的离线首页，需要先决定能不能缓存登录后的页面。
- 阶段 2 第 3 项：核实后，`page.tsx` 现有的两个 `video:timeupdate` 回调以及 `volumechange`、`ratechange` 回调都只写 ref / localStorage，没有任何整页 `setState`（跳过片头片尾已限频 1.5 秒，进度保存 5 秒 / 20 秒一次）。`saveCurrentPlayProgress` 里的 `savePlayRecord` 会派发 `playRecordsUpdated` 事件，但只有首页的 `ContinueWatching` 监听，播放页不受影响。所以这一项没有改代码。真正的卡顿来源更可能是背景动画（已处理）和 Artplayer 弹幕插件，后者由阶段 3 的 `DanmakuLayer` 取代。
- 阶段 2 第 1 项：`ParticleBackground` 的 lite 模式同时会让 `.animate-pulse`、`.image-placeholder-shimmer` 动画停掉并去掉 `.video-card-root` 阴影，这些在 `/play`、`/live` 上本来就不关键，已接受。

### 阶段 3–4 执行记录

- 开发页 `/dev/player` 使用 Mux 公共测试流（`files.vidstack.io` 在本地被 CORS 拦截）；生产环境返回 404，已用 `next start` 验证。
- 方向键快进快退从旧版的 10 秒改为原型的 5 秒。需要 10 秒的话改 `DecoPlayer.tsx` 的 `KEY_SEEK_STEP`。
- 「下一集」卡片的出现时机沿用旧倒计时的 90 秒。播放结束时只要卡片出现过且用户没有取消就自动下一集，取消即不再自动跳（与旧倒计时胶囊一致）。
- 新增弹幕设置项 `density`（原型里有，旧插件没有）。
- 旧弹幕插件的「发送弹幕」输入框没有迁移（`emitter: true`，只在本地显示，没有后端）。需要的话要另做。
- hls.js 实例由 Vidstack 持有并在换源时复用，所以页面的 HLS 错误处理里把原来的 `hls.destroy()` 改成了 `hls.stopLoad()`；换源后会在同一个实例上重新 `loadSource`（已用「首源 404、自动切到备用源」的用例验证）。
- Vidstack 自带的 HLS 错误处理和页面的重叠：页面只对 HLS 源信任 hls 事件处理器（`playerRef.hls` 存在时忽略 player 的 `error`），原生播放路径仍走 player `error`。媒体错误可能被 Vidstack 和页面各恢复一次。
- 发现并修复一个早已存在的问题：`findUnsupportedHlsVideoCodec` 读取 hls.js 1.6 的 `level.codecSet`（形如 `avc1,mp4a` 的族名），`MediaSource.isTypeSupported('video/mp4; codecs="avc1"')` 对它返回 false，会把带 CODECS 的正常 HLS 误判为「编码不支持」。HEAD 上的页面里是同一份逻辑；现已去掉 `codecSet`，并补了 `__tests__/hls-config.test.js`。建议确认线上是否确实受影响。
- 为保证手机上音轨、投屏功能仍可用，去掉了 `PlayerControls` 里音轨、投屏按钮的 `dp-hide-sm`（窄屏只隐藏音轨文字标签）；`.dp-btn.dp-text` 加了 `white-space: nowrap`，否则窄屏上「选集」「倍速」会竖排。
- 全屏下只有播放器内的选集抽屉；全屏里没有「换源」入口（换源仍在页面的选集/换源面板，或播放错误时的「切换源」按钮）。
- 弹幕信息条（条数、刷新、手动匹配）仍放在播放器容器外面，全屏时不可见，和旧版一致。
- 手机（<768px）的选集/换源改为播放器下方的入口条 + 底部 `<dialog>` 面板；平板竖屏（≥768px）沿用右侧面板。
- 音量记忆：旧版靠 Artplayer 自带存储，现在页面自己写入 `decotv_player_volume`（默认 0.7）。
- 未在真实线上片源和真机（iOS、Chromecast 设备）上验证；音轨切换用重写后的 Apple 测试流验证（两个音轨），私有库只验证了进度上报请求。

---

# 第二部分：候选源池 + 定期换优

分支：`feat/source-pool`（基于 `fix/source-heartbeat`，心跳修复已在其中）

## 目标

1. 从订阅仓库拉取视频源，放进「候选源池」。候选源不参与搜索。
2. 定期测活候选源。
3. 有效源少于目标数时，从候选池挑最好的补上（自动补源）。
4. 定期把正式源里较差的换成候选池里明显更好的（定期换优），包括内置的 8 个默认源。
5. 后台可以看到和管理这一切。告警只在后台显示，不做外部推送。

## 背景

- 服务器在海外，用户在马来西亚。测出的速度是「服务器 → CDN」，只能当排序参考，换优要有足够余量，避免来回抖动。
- 心跳逻辑在 `src/lib/source-heartbeat.ts`，必须复用：`probeVideoSource`、`runWithConcurrency`、`rankSourcesByQuality`、`countActiveValidSources`、`DISABLE_AFTER_FAILURES`，以及 `getLatestConfig` 回写模式（测完重新读最新配置，只写自己负责的字段）。
- 定时入口：`src/app/api/cron/route.ts`，由 `start.js` 每小时调用。
- 已有单 URL 配置订阅功能：`src/app/api/admin/config_subscription/fetch/route.ts`（包含 base58 解码），`src/lib/config.ts` 里有解析 `api_site` 的逻辑。解析订阅时复用或抽取这些，不要另写一套。
- 搜索只用排名前 `MAX_SEARCH_SOURCES`（默认 10）个启用源。

## 数据模型（`src/lib/admin.types.ts`）

- `AdminConfig.SourcePoolConfig`：
  - `enabled`：默认 true。
  - `subscriptions: { name, url, enabled }[]`：默认两条，都启用：
    1. `hafrey1 jin18`：`https://raw.githubusercontent.com/hafrey1/LunaTV-config/refs/heads/main/jin18.txt`
    2. `DaLongZhuaZi sub`：`https://raw.githubusercontent.com/DaLongZhuaZi/moontv-config/main/sub.txt`（base58 文本）
  - `targetActive`：默认 `MAX_SEARCH_SOURCES`。
  - `syncIntervalHours`：默认 24。
  - `lastSyncAt`、`lastRunAt`、`lastSummary`。
- `AdminConfig.SourcePool: PoolCandidate[]`：候选源，和正式源分开存放，避免后台正式源表格被几十上百个候选撑爆。
  - 字段：源的基本字段，加上 `origin`（订阅名，或 `'demoted'` 表示从正式源换下来的）、心跳字段、`heartbeatFailCount`、`consecutiveValid`。
- `SourceConfig` 每项新增：
  - `pinned?: boolean`：锁定，永不被换下。
  - `addedByPool?: boolean`：由源池补进来的。

## 流程（新文件 `src/lib/source-pool.ts`，逻辑尽量写成可测的纯函数）

1. **同步订阅**：距上次超过 `syncIntervalHours` 才执行，或者后台手动点「立即同步」。
   - 支持两种格式：JSON（`{ api_site: { key: { name, api, detail, is_adult } } }`）和 base58 编码的文本。
   - 丢弃以下几类：
     - 成人源：`is_adult` 为真，或者命中项目现有的成人判定逻辑。
     - API 不是 http(s) 的。
     - 已经在正式源里的：按 key，或按规范化后的 api URL 比较。
     - 多个订阅之间重复的：同样按 key 或规范化 api URL 去重，先出现的订阅胜出（`origin` 记它的名字）。
     - 指向内网的：localhost、私有 IP、环回地址、链路本地地址，用来防 SSRF。
   - 新的加入候选池，已有的更新 name 和 detail。订阅里已经消失、而且不是 `demoted` 的候选移除。
   - 候选池上限 200。
2. **测活候选**：每轮最多测 60 个，优先测 `lastHeartbeatAt` 最旧的。
   - 成功：`consecutiveValid += 1`，失败计数清零。
   - 失败：`consecutiveValid = 0`，失败计数加一。
   - 连续失败 6 次的候选从池里移除（`demoted` 也适用），移除的 key 记进摘要 `prunedKeys`。
3. **补源**：`countActiveValidSources(正式源) < targetActive` 时，从候选池里选可用的源，按 `rankSourcesByQuality` 排序，取最好的补进正式源。
   - 可用的意思：最近一次有效，并且 `consecutiveValid >= 2`。
   - 补进来的源设置 `enabled`、`addedByPool: true`，并从候选池移除。
4. **换优**：
   - 只考虑没锁定、启用中、最近有效、有测速结果的正式源，其中速度最慢的一个。
   - 如果候选池里最好的可用候选比它快 1.5 倍以上，并且绝对差值 ≥ 1 Mbps，就交换：
     - 候选进正式源。
     - 被换下的源连同完整字段一起移进候选池，`origin: 'demoted'`。它之后仍会被测，以后有机会换回来。
   - 每轮最多换 2 个，防止抖动。
   - 不动的源：手动禁用的、心跳禁用的、锁定的。
5. 每轮结果记进 `SourcePoolConfig.lastSummary`：同步新增和移除数、测了多少、补了哪些、换了哪些（哪个换下、哪个换上、各自速度）。

在 cron 里接在心跳之后执行，按 `SourcePoolConfig.lastRunAt` 和心跳间隔判断是否到期。持久化必须用 `getLatestConfig` 模式，只回写 `SourcePool`、`SourcePoolConfig`，以及被补进、被换下涉及的 `SourceConfig` 条目。同进程只能同时跑一轮。

## API

新建 `src/app/api/admin/source/pool/route.ts`。鉴权方式照抄 `src/app/api/admin/source/heartbeat/route.ts`。

支持以下 action：

- `run`：同步（强制）+ 测活 + 补源 + 换优。
- `sync`：只同步订阅。
- `update_config`：改订阅列表、开关、`targetActive`、`syncIntervalHours`。
- `promote`：手动把某个候选提为正式源。
- `remove_candidate`：删除某个候选。
- `pin`：锁定或解锁某个正式源。

本地存储模式（localstorage）下，第一版只返回明确提示「候选源池需要服务端存储」，并在「待决问题」记一条。

## 后台 UI（`src/app/admin/page.tsx`，沿用现有组件和样式）

- 视频源配置区新增「候选源池」折叠面板：
  - 开关、目标启用数、同步间隔。
  - 订阅列表：增、删、启用。
  - 「立即同步并换优」按钮。
  - 上次运行摘要，列出补进和换掉的源。
  - 候选表：名称、来源订阅、状态、速度、延迟、连续有效次数、「提为正式源」和「删除」操作。
- 正式源表格：
  - 新增「锁定」开关。
  - 补进来的源显示「自动补充」标记。
- 有效源偏低的横幅不变。

## 测试（`__tests__/source-pool.test.js`）

- 订阅解析：JSON、base58、成人源过滤、内网地址过滤、和正式源去重。
- 补源：只挑 `consecutiveValid >= 2` 的源，补到目标数为止。
- 换优：
  - 满足 1.5 倍和 1 Mbps 才换。
  - 每轮最多换 2 个。
  - 锁定的、手动禁用的不换。
  - 被换下的进候选池，`origin` 为 `demoted`。
- 回写不覆盖测试期间的其他修改（照 `source-heartbeat.test.js` 里的写法）。

## 规则

和第一部分相同：

- 不加新依赖（`bs58` 已经有了），不 commit、不 push。
- typecheck、lint:strict、test 必须通过。
- 改动小而准，沿用现有风格。

拿不准的地方写进下面的「第二部分待决问题」，不要自己猜。

## 第二部分待决问题

1. 成人源判定：订阅里的成人源多数没有 `is_adult` 标记，只在名称里写 🔞（DaLongZhuaZi 订阅 101 个里有 38 个是这样）。现有 `yellowWords` 是给分类名用的，覆盖不到，所以 `source-pool.ts` 额外加了一组名称关键词（🔞、18+、成人、色情、黄色、老色、色猫、黄av、souav、porn）。关键词表不可能穷尽，是否需要换成别的办法（比如只收白名单订阅，或者人工审核后才能提为正式源）？（已采用默认）
2. 候选池里一直失效的源：已定，连续失败 6 次后从池里移除（`demoted` 也适用），移除的 key 记进每轮摘要（`prunedKeys`），后台摘要显示个数。注意：订阅里仍列着的源，下次同步会重新加入候选池，再从头计数。（已解决）
3. SSRF 范围：已解决。新增服务端模块 `src/lib/url-guard.ts`，`guardedFetch` 对心跳和源池的每一次对外请求（API、主 m3u8、子 m3u8、分片、订阅）手动跟随重定向（最多 5 跳），每一跳前都拒绝非 http(s)、localhost、私有/环回/链路本地地址（含 DNS 解析结果），被拦截时探测判为失效，信息为「目标地址指向内网，已拦截」。残留：检查时和 fetch 各解析一次 DNS，无法完全防住 DNS rebinding。
4. `from: 'config'` 的正式源（来自「配置文件」）不参与换优：被移出正式源后，下次刷新配置会把它重新加回来，造成重复。默认的 8 个内置源是 `from: 'custom'`，可以被换下。如果要让配置文件源也可换，需要先定义「被换下后配置文件里的条目怎么处理」。（已采用默认）
5. 本地存储模式（localstorage）第一版不支持候选源池：接口返回「候选源池需要服务端存储」，后台面板的按钮置灰。要不要做本地模式？（已采用默认）
6. 升级后默认行为：已有部署的配置里没有 `SourcePoolConfig`，会按默认值（启用、两个订阅）运行，第一次 cron 就会同步订阅并开始测活、补源、换优。是否希望已有部署默认关闭，由管理员手动开启？（已采用默认）
7. 同步间隔（默认 24 小时）和测活/补源/换优的节奏（跟随心跳间隔，默认 60 分钟）是分开的。每轮只测 60 个候选，200 个候选约 4 轮测完一遍。这个节奏是否合适？（已采用默认）
8. 补源只在「启用且未失效的源数 < 目标数」时触发；已经失败一次但还没被禁用的源不计入有效数，可能多补一个，等它恢复后会超过目标数（搜索只用前 10 个，不影响结果）。是否接受？（已采用默认）
9. 被换下的源重新进入候选池时 `consecutiveValid` 重置为 0，需要重新连续测活 2 次才有资格换回来；加上 1.5 倍和 1 Mbps 的门槛，一般不会来回抖动。如果想让换下的源冷却更久（比如 N 天内不换回），需要补一个字段。（已采用默认）
10. 多个订阅用「名称」区分来源（`origin`）。订阅改名或删除后，它名下的候选在下次同步时会被移除（已换下的 `demoted` 除外）。（已采用默认）

---

# 第三部分：扩大搜索

分支：`feat/expand-search`（基于 main，已包含候选源池）

## 目标

搜索时，如果排名前 `MAX_SEARCH_SOURCES`（10）的正式源搜不到想要的片子，就用候选源池里最好的源再搜一轮。正式源加候选源，总共最多 20 个（`MAX_EXPANDED_SEARCH_SOURCES`，环境变量可覆盖）。

## 规则

1. **扩大用的源**：从 `AdminConfig.SourcePool` 里挑，条件是：
   - 满足 `isUsableCandidate`（最近一次有效，并且 `consecutiveValid >= 2`）；
   - 不是成人源（复用 `source-pool.ts` 的判定）；
   - 地址通过 `isPublicHttpUrl`。
   - 按 `rankSourcesByQuality` 排序，取前 `20 - 第一轮实际用到的源数` 个。
   - 不和第一轮的源重复（按 key 和规范化后的 api 去重）。
   - 不使用其他启用中的正式源，只用候选源。
2. **自动触发条件**：第一轮的结果里，没有任何一个片名包含搜索关键词。比较前先把片名和关键词都转成简体，去掉空格和标点，再判断包含关系。纯函数，要写测试。
3. **手动触发**：搜索结果底部常驻一个「搜索更多源」按钮。手动触发时，不管自动条件是否满足都执行扩大。已经扩大过就不再显示这个按钮。
4. **前端**：在 `src/app/search/page.tsx` 里，`/api/search` 和 `/api/search/ws` 两条路径都要支持。
   - 第二轮期间显示「正在扩大搜索到 N 个源…」。
   - 第二轮的结果追加到现有结果后面，复用现有的去重、过滤和展示逻辑。
   - 不要重写搜索页。
5. **后端**：给 `/api/search` 和 `/api/search/ws` 增加参数 `expand=1`：只搜候选源，并带上第一轮用过的 key（用于去重，或者由服务端重新计算）。
   - 成人过滤要遵循现有的 `shouldFilterAdult` 逻辑。
   - 广告过滤的 URL 改写（`rewriteEpisodesForAdFilterMany`）照常执行。
   - 顺带检查 `/api/search/ws` 是否少了成人源过滤（`/api/search` 有，ws 版看起来没有）。如果确实少了，补上，并在报告中说明。
6. **播放候选源的结果**：目前 `/api/detail`、`/api/search/one`、`/api/playback/*` 这些接口按 key 去正式源里找源，找不到就会失败。
   - 改成：正式源找不到时，再去可用的候选源里找，判定条件和规则 1 一样，并且同样过地址守卫。
   - 抽一个共用的查找函数，所有接口都用它，不要每个接口各写一份。
   - 候选源**不会**因为播放而自动转为正式源。
   - 用户权限：如果正式源受用户 / 用户组的 `enabledApis` 限制，候选源只对没有限制（即能访问全部源）的用户开放。在报告中说明你是怎么判断的。
7. **播放页**：内部用于换源的 `/api/search` 调用**不**扩大。

## 测试

- 片名匹配判定：繁简体、空格和标点、部分匹配。
- 扩大源的选择：不可用的、成人的、内网地址的候选不选；和第一轮去重；数量上限。
- 共用查找函数：先找正式源，找不到再找候选源；不可用的候选找不到；有权限限制的用户找不到候选源。

## 规则

和前两部分相同：
- 不加新依赖，不 commit、不 push。
- typecheck、lint:strict、test 必须全部通过，涉及的文件要跑 prettier。
- 改动小而准，沿用现有风格。
- 拿不准的写进下面的「第三部分待决问题」，不要自己猜。

## 第三部分待决问题

1. 自动触发的判定用的是第一轮「最终展示」的结果（已过成人过滤、清晰度过滤），所以清晰度过滤把结果全滤掉时也会自动扩大。关键词用服务端转好的简体词，片名转简体、去空白和标点后判断包含。是否改成只看过滤前的原始结果？（已采用默认）
2. 受 `enabledApis`（用户自己的，或用户组 / 标签的）限制的用户完全不用候选源：不扩大搜索，也打不开候选源的详情和播放。判断沿用 `getAvailableApiSites` 的口径（抽成 `getUserEnabledApiKeys`，返回 null 才算不受限）。这些用户的页面上「搜索更多源」按钮仍会显示一次，点后第二轮 0 个源，随即消失。是否要对受限用户隐藏按钮？（已采用默认）
3. 候选源能播放，但不会自动转正；候选源后来被移出候选池（连续失败 6 次、订阅里消失、或被补源提为正式源后重名清理）后，用户收藏 / 播放记录里指向它的 key 会找不到源。提为正式源时 key 不变，所以不受影响；被移除的才会失效。是否接受？（已采用默认）
4. `/api/search` 响应里的 `expansion`（可扩大的源数、是否建议自动扩大）和结果一起被 CDN / 浏览器缓存（`SiteInterfaceCacheTime`），候选池变化最多滞后一个缓存周期。结果为空的响应不缓存。是否接受？（已采用默认）
5. 扩大搜索不带 `adult` / `filter` / 清晰度参数（前端第一轮本来也没带），第二轮只按全局配置过滤，候选源本身一律不含成人源。（已采用默认）
6. `/api/search/ws` 原来按全局配置过滤成人，但不看 `adult` / `filter` 参数，并且先取前 10 个再逐源过滤，成人源会占掉名额。已改成和 `/api/search` 一致：先过滤成人源再取前 10，并遵循 `resolveAdultFilter`。（已解决）

---

# 第四部分：播放页「搜索更多源」+ 1080P 优先排序

分支：`feat/play-more-sources`（基于 main）

## 背景

- 播放页的换源面板（`src/components/EpisodeSelector.tsx` + `src/app/play/page.tsx`）列出所有搜到这部剧的正式源（最多 10 个）。
- 每个源会在用户浏览器里测速。测速逻辑在 `src/lib/utils.ts`，结果类型是 `VideoSourceTestResult`，其中 `quality` 取值如 `'1080p'` `'720p'` `'未知'`，`speedKBps` 是速度。
- 排序在 `src/lib/player/source-ranking.ts` 的 `comparePlaybackMetrics`，目前完全不看分辨率。
- 第三部分已经实现扩大搜索：`/api/search?q=...&expand=1` 只搜候选源，并且已和正式源去重。播放页目前不会用到它。

## 1. 排序：1080P 优先，但要够快

码率参考：1080P 点播约 3–6 Mbps，也就是 0.4–0.75 MB/s，留 1.5 倍余量才不容易卡。因此定义「够用速度」（常量放在 `source-ranking.ts`）：

| 分辨率 | 够用速度 |
|---|---|
| ≥1080p | 600 KB/s |
| 720p | 350 KB/s |
| 其他 / 未知 | 600 KB/s（按 1080P 保守处理） |

新的比较规则：
- **第 1 步**：仍然先比现有的证据等级 `getPlaybackEvidenceTier`。已经实测过的源，排在没测过的和失败的前面。
- **第 2 步**：证据等级相同、并且都测到了速度时，按档位排：
  1. ≥1080p，并且速度够用
  2. 720p，并且速度够用
  3. ≥1080p，但速度不够
  4. 其他
- **第 3 步**：同一档内，沿用现有规则（起播时间 → 速度 → 延迟）。

2160p、4K 算作 ≥1080p。分辨率字符串的解析写成纯函数。

`comparePlaybackMetrics` 的调用方有三处，都要生效：`page.tsx` 两处、`EpisodeSelector.tsx` 一处。注意不要破坏 `__tests__` 里已有的排序测试。如果旧测试的预期跟新规则冲突，按新规则更新测试，并在报告中说明。

## 2. 播放页「搜索更多源」

在换源面板顶部的「源检测」区域，加一个「搜索更多源」按钮，放在「手动测速」旁边，风格保持一致。

点击后：
1. 用当前剧名请求 `/api/search?q=<剧名>&expand=1`。
2. 只保留片名和年份都匹配的结果。复用播放页现有判断同一部剧的逻辑，比如 `matchesRequestedYear` 和标题匹配，不要另写一套。
3. 新源追加到 `availableSources` 后面，按 source+id 去重。
4. 对新源执行现有的测速流程（复用现有的探测和并发控制）。测完后，按第 1 节的新规则统一重新排序。
5. 进行中，按钮显示「正在搜索更多源…」；结束后显示「新增 N 个源」。没有新源时，显示「候选源中没有找到这部剧」。
6. 每部剧每次进入页面只执行一次，执行过就把按钮禁用。

**只影响当前这部剧**：不改后台配置，不把候选源转成正式源。用户切换到新源后，播放记录会照常记住这个源。确认现有逻辑已经这样做，如果没有，说明原因。

## 3. 自动触发

当前集的所有源都测完后（复用现有的「测速完成」时机），如果没有任何源属于第 1 档（≥1080p 并且速度够用），就自动执行一次「搜索更多源」，只执行一次。

- 自动搜索不改变正在播放的源，只更新换源列表的排序。
- 自动搜索带来的新源测完后，是否提醒由第 5 节「更好源提醒」统一判断（不再单独弹「找到更快的 1080P 源」）。不要自动切换。

## 5. 更好源提醒

每次测速完成后（本集首轮测速、手动测速、搜索更多源新增源测完后），拿当前正在播放的源和排名第一的源按新档位规则比较：
- 排名第一的源档位严格优于当前源（例如当前 720p 档，存在 1080p 且够快的第 1 档源），或当前源没有实测结果而第一名是第 1 档，就提醒。
- 提醒内容：「发现更好的源：<源名> 1080P · 0.60 MB/s」，带 [切换] [忽略]。
- 切换走现有换源函数，保持当前播放进度。
- 每集每次进入页面最多提醒一次；忽略或约 10 秒自动消失后，本集不再提醒。不自动切换。
- 渲染在播放器内部（DecoPlayer 覆盖层），全屏下也能看到；手机竖屏不遮挡底部控制栏。
- 「应该提醒」的判断写成纯函数并测试。

## 4. 不改的

- 起播时的「首播优选」流程不变。
- 后台的心跳、源池逻辑不变。

## 测试

- 分辨率解析。
- 档位判定。
- `comparePlaybackMetrics` 的新规则：
  - 1080p 且够快，排在 720p 且够快前面；
  - 720p 且够快，排在 1080p 但慢的前面；
  - 证据等级仍然优先。
- 「搜索更多源」的结果过滤和合并逻辑，能抽成纯函数的部分要测。

## 规则

和前面几部分相同：
- 不加新依赖，不 commit、不 push。
- typecheck、lint:strict、test 必须全部通过，涉及的文件要跑 prettier。
- 改动小而准，不要重构播放页。
- 拿不准的写进下面的「第四部分待决问题」，不要自己猜。

## 第四部分待决问题

1. 搜索更多源失败（网络 / 5xx）时按钮显示「搜索失败，点击重试」，可手动重试；只有成功执行（含「没找到」）后才禁用。自动触发只尝试一次，失败不重试。是否接受？（已采用默认）
2. 往换源列表追加新源会改变探测范围的 scope key，原逻辑会清空本集全部测速结果并重测。已改成「只是在同一集后面追加源」时保留已有结果，只测新源；换集或源列表被替换仍然全部重测。
3. 「更好源提醒」只比较已实测的源（`isVerifiedPlaybackResult`）。当前源没有实测结果时，只有第一名是第 1 档才提醒；第一名是第 2 档不提醒。「自动触发」仍然只看有没有第 1 档源。
4. 档位判定里 720p 档指 720–1079 分辨率；480p 及以下即使很快也归「其他」（第 4 档），因此不会触发「更好源提醒」。
5. 「更好源提醒」同一集只提醒一次，换到别的集后会按新一集重新判断；自动触发的「搜索更多源」每次进入页面只一次。
6. 提示放在播放器左上角（起播提示「已从 xx 继续播放」同一侧，略往下偏移避开顶栏），手机竖屏下在画面上半部，不挡底部控制栏。与「继续播放」提示同时出现时位置不重叠。

---

# 第五部分：跨境播放提速

分支：`perf/cross-border`（基于 main）

## 背景

- 服务器和用户都在马来西亚，片源 CDN 在国内。
- 用户通过 Cloudflare Tunnel 访问服务器。
- 已经设置 `M3U8_DIRECT_MEDIA=true`，所以视频分片由浏览器直连 CDN。
- 但 m3u8 清单仍然被改写成 `/api/proxy/m3u8-filter?url=...&sig=...`，由服务器下载、去广告后再返回（见 `src/lib/episode-rewriter.ts`、`src/app/api/proxy/m3u8-filter/route.ts`、`src/lib/ad-filter.ts`）。这条路要经过 Cloudflare、Tunnel 和服务器。播放页测速看到的 2–4 秒「延迟」，主要就是这段绕路。

## 1. 清单直连 + 浏览器内去广告，失败时自动回退

1. **取原始地址**：在浏览器里，从被改写的地址里拿出原始 m3u8 地址（`url` 参数），写成纯函数。不是改写地址的，原样使用。
2. **浏览器直连**：hls.js 先直接请求原始地址。
   - 去广告在浏览器里用 `src/lib/ad-filter.ts` 的 `filterM3U8` 规则执行，保证和服务器端效果一致。
   - 先确认 `ad-filter.ts` 能在浏览器端运行。如果它依赖 Node API，就把纯逻辑拆出来，服务器和浏览器共用同一份。
   - 接入点是 `src/lib/player/hls-config.ts` 里的 `createAdFilterLoader`。它现在用的是简化版过滤 `filterAdsFromM3U8`，改成共用 `filterM3U8` 规则。
   - 要遵循现有开关：全局的去广告开关，以及单个源的 `disable_ad_filter`。
3. **自动回退**：清单请求失败时（跨域被拦、网络错误、HTTP 403），自动改用原来的服务器代理地址重新加载。
   - 回退必须对用户透明，不触发换源，不弹错误提示。
   - 用 localStorage 按 CDN 主机名记住「这个主机必须走代理」，有效期 24 小时，下次遇到同一主机直接走代理。
4. **测速同样走直连**：`src/lib/utils.ts` 里的测速探测要用同样的「先直连，失败再代理」逻辑，这样测到的延迟才是真实值。
5. **开关**：
   - 新增环境变量 `M3U8_CLIENT_DIRECT`，默认 `true`，设为 `false` 时恢复成全部走服务器。
   - 浏览器端从 `window.RUNTIME_CONFIG` 读取这个开关，沿用 `layout.tsx` 里现有的注入方式。
6. **不要改动**原生 TV 客户端（`isNativeTvClient`）和 `/api/search` 返回给外部客户端的地址格式。只改 DecoTV 网页播放器的行为。

## 2. 记住测速结果，起播不等待

1. **保存**：每次测速有结果时，写入 localStorage，按「源 key + CDN 主机名」保存：分辨率、速度、延迟、测量时间。
   - 有效期 6 小时。
   - 最多保存 200 条，超出时淘汰最旧的。
2. **起播**：进入播放页的「首播优选」时，如果当前这集可用的源里，有缓存结果新鲜、并且属于第 1 档或第 2 档的源（用第四部分的 `getResolutionSpeedTier`），就直接用其中最好的源起播，不等待 `INITIAL_PREFER_MAX_WAIT_MS`。
   - 后台照常测速。测速后如果发现更好的源，交给第四部分的「更好源提醒」。
3. **换源面板**：缓存结果在实测前先作为占位显示，并标明「缓存」字样。实测结果回来后覆盖缓存。

## 3. 加大缓冲

调整 `getHlsBufferConfig` 的默认档位：

| 设备 | `maxBufferLength` | `maxMaxBufferLength` | `maxBufferSize` | `backBufferLength` |
|---|---|---|---|---|
| 桌面 | 120 秒 | 180 秒 | 150MB | 30 秒 |
| 移动端（`pointer: coarse` 或窄屏） | 60 秒 | 90 秒 | 60MB | 15 秒 |

用户在设置里手动选过的档位，仍然优先于这里的默认值。

## 4. 提前建立连接

- 起播的源一确定，就给它的 m3u8 主机名和第一个分片的主机名插入 `<link rel="preconnect" crossorigin>`。
- 换源列表排名前 2 的源也插入。
- 用 Set 去重，同一个主机名不重复插入。
- 如果这个主机名已被记为「必须走代理」，就跳过，不插入。

## 5. 后台换优与高峰测速

1. `source-pool.ts`：`SWAP_SPEED_RATIO` 从 1.5 改为 1.3。`SWAP_MIN_DELTA_MBPS` 保持 1。
2. **高峰测速**：
   - 新增配置项 `SourceHeartbeatConfig.peakHours`：
     - 默认 `{ enabled: true, timezone: 'Asia/Kuala_Lumpur', startHour: 20, endHour: 23 }`；
     - 需要 normalize。
   - 定时任务每小时运行一次。当前时间落在高峰时段，并且今天还没做过高峰测速时，不管心跳间隔，强制执行一轮心跳，再执行一轮源池测活。
   - 这一轮的测速结果额外写入 `lastPeakSpeedMbps` 和 `lastPeakAt`。正式源和候选源都要写。
3. **排序和换优用高峰速度**：`rankSourcesByQuality` 和换优逻辑在比较速度时，如果 `lastPeakAt` 在 3 天以内，就用高峰速度和最近一次速度中较小的那个，否则用最近一次速度。
4. **后台显示**：源表格和候选源表格的速度旁边，显示高峰速度（如果有）。

## 测试

- 原始 m3u8 地址的提取。
- 「必须走代理」主机记录的读写和过期。
- 浏览器端去广告和服务器端结果一致：用同一份测试清单。
- 测速缓存：有效期、数量上限、首播选择逻辑。
- 缓冲档位按设备选择。
- 高峰时段判定，要覆盖时区和跨午夜的情况。
- 高峰速度参与排序和换优：1.3 倍门槛。

## 规则

和前面几部分相同：
- 不加新依赖，不 commit、不 push。
- typecheck、lint:strict、test 必须全部通过，涉及的文件要跑 prettier，最后跑一次 `next build`。
- 改动小而准，不要重构播放页。

如果条件允许，用 Playwright 播放开发环境中的一个公开 HLS 测试流，确认两件事：
- 直连成功，并且没有请求 `/api/proxy/m3u8-filter`；
- 把直连地址指向一个会返回跨域错误的地址时，会自动回退到代理。

拿不准的写进下面的「第五部分待决问题」，不要自己猜。

## 第五部分待决问题

以下几点实现时按保守方案处理，需要产品确认：

1. **直连开关和 `M3U8_DIRECT_MEDIA` 的关系**：`M3U8_CLIENT_DIRECT` 默认 `true`，但只有 `M3U8_DIRECT_MEDIA=true` 时才真正生效。分片本来就走服务器代理时，直连清单会让分片绕过代理（Firefox 跨域分片等问题），所以没有 `M3U8_DIRECT_MEDIA` 就保持全走服务器。是否要改成不依赖 `M3U8_DIRECT_MEDIA`？
2. **播放页测速实际走服务器**：播放页的测速调用 `/api/playback/probe`（服务器去探测），`utils.ts` 的 `getVideoResolutionFromM3u8`（浏览器端测速）页面并没有用到。已经按计划给后者加了「先直连、失败再代理」；同时让服务器探测在直连开启时先测原始清单地址（失败再按原流程走代理地址），否则 2–4 秒的绕路延迟仍在。测出的仍是「服务器到 CDN」的速度，不是浏览器到 CDN 的。是否要把播放页测速改成浏览器端测速？
3. **缓冲档位**：用户在设置里选过的档位（含「标准」）保持旧数值（标准 30 秒、增强 45 秒、强力 90 秒）；只有没选过时用新的按设备默认值。设置里「重置」会写入 `standard`，之后就回到 30 秒。是否要让「标准」直接等于新默认值，并相应调大增强和强力档？
4. **不走代理的地址不再在浏览器里去广告**：以前浏览器端对所有 m3u8 做简化的 `#EXT-X-DISCONTINUITY` 过滤；现在只在「直连」模式（服务器改写过的地址）里用 `filterM3U8` 过滤。单源 `disable_ad_filter`、后台全局关闭、`M3U8_SERVER_PROXY=false` 这些情况服务器本来就不改写地址，浏览器端也不再过滤，开关因此名副其实。播放器设置里的「去广告」开关现在对直连也真正生效（代理模式下它从来没起过作用）。
5. **高峰测速配置**：`peakHours` 只能通过接口或配置修改，后台界面没有对应设置项（计划里只要求显示高峰速度）。结束小时不含（`20–23` 表示 20:00–22:59）；起止小时相同视为无效，回到默认值。是否需要后台界面？
6. **测速缓存占位和自动换源**：「缓存」占位结果会被当作已验证结果，自动换源挑备用源时也可能选到它，实测结果回来后会被覆盖。
7. **回退后的旧逻辑**：直连和代理都失败后，页面原有的 `retryCurrentSourceDirectly` 还会再试一次直连并弹「正在尝试直连播放」，这时直连其实已经试过了，提示略有误导。没有改动，避免动页面的换源逻辑。
8. **`AD_FILTER_*` 环境变量**：浏览器端去广告要和服务器一致，所以这三个阈值现在也通过 `RUNTIME_CONFIG.AD_FILTER_CONFIG` 注入给浏览器。

---

# 第六部分：封面加载可靠性

分支：`feat/cover-reliability`（基于 main）

## 背景

- 封面直接使用采集站的 `vod_pic`。「继续观看」等卡片使用的是播放记录里保存的 `cover`。
- 加载顺序由 `src/lib/image-url.ts` 的 `resolveImageUrlCandidates` 决定：先用 `wsrv.nl` 图片代理（带 `default=blank`），再直连原图，最后显示占位图。
- 显示组件是 `src/components/ExternalImage.tsx`，`VideoCard.tsx` 使用它。
- 现象：
  - 卡片一直灰色，停在加载中：请求既不成功也不报错，又没有超时，所以一直卡住。
  - 卡片显示「暂无封面」：所有加载方式都失败了，或者 `cover` 是空的。
- 实测数据：
  - `tu.iqiyizyimg.com` 直连 15 秒只下载了 32KB；
  - `www.imgzy360.com:7788` 使用非标准端口。
- 服务器和用户都在马来西亚。
- 已有接口 `src/app/api/image-proxy/route.ts`，`src/app/api/douban/` 下有豆瓣相关接口。

## 1. 加载超时（`ExternalImage.tsx`）

- 每种加载方式（候选地址）最多等待 8 秒（常量），超时就当作失败，换下一个候选地址。
- 图片加载成功、换了下一个候选、组件卸载时，都要清掉计时器。
- 懒加载的图片，要等真正开始加载才开始计时。可以用 IntersectionObserver，或者在图片进入视口后再启动计时。不要让还在屏幕外的图片因为超时被判成失败。
- 检查 `wsrv.nl` 的 `default=blank`：它在原图失败时会返回空白图片，HTTP 状态是 200，组件不会报错，就会显示成空白卡片。去掉这个参数，或者改成让失败时返回错误状态，确保组件能触发 onError 并换下一个候选。

## 2. 服务器缓存封面（`/api/image-proxy`）

1. 采集站封面的候选顺序改为：`/api/image-proxy?url=原图` → `wsrv.nl` → 直连原图 → 占位图。
   - 豆瓣图片的现有逻辑不变。
   - `TIER1_DIRECT_HOSTS` 和 `WSRV_HOSTS` 的现有逻辑不变。
2. `image-proxy` 接口增加磁盘缓存：
   - 目录：`IMAGE_CACHE_DIR` 环境变量，默认 `/app/.cache/images`。Dockerfile 里 `/app/.cache` 已经对运行用户可写；本地开发时用项目下的 `.cache/images`，并加入 `.gitignore`。
   - 文件名：原图 URL 的 sha256 值。同时保存 content-type。
   - 有效期 30 天。总大小上限 `IMAGE_CACHE_MAX_MB`，默认 500MB。超出时，按最后访问时间（mtime）淘汰最旧的文件。不要每次请求都扫描整个目录，可以写入后节流执行清理。
   - 缓存命中时直接返回，响应头带 `Cache-Control: public, max-age=2592000, immutable`。
   - 下载失败不写入缓存，返回 502。
   - 写入用「先写临时文件，再重命名」的方式，避免并发请求写坏文件。
3. 安全：
   - 所有对外请求一律使用 `src/lib/url-guard.ts` 的 `guardedFetch`（阻止内网地址，每次跳转都检查）。
   - 只接受 `image/*` 类型的响应，单张图片不超过 5MB，下载超时 15 秒。
   - 如果接口原本有自己的地址检查，统一改用 url-guard，不要两套并存。
   - 确认这个接口不能被用来下载任意大文件。
   - 不要放宽 `src/proxy.ts` 对 `/api/image-proxy` 的现有鉴权设置，只确认它的现状并在报告中说明。

## 3. 补封面

1. 卡片的封面全部加载失败，或者 `cover` 是空的时，按片名和年份找一张替代封面：
   - 先用豆瓣：复用项目现有的豆瓣搜索或建议接口，不要另写爬虫；
   - 找不到再用当前正式源的搜索结果，取片名和年份都匹配的第一个结果的 `poster`。
   - 写成一个服务端接口，比如 `/api/cover/fallback?title=&year=`：
     - 带缓存：内存 LRU 加上前面的图片磁盘缓存；
     - 每个片名只查一次，结果缓存 7 天；
     - 查不到也要缓存（缓存 1 天）。
2. 「继续观看」卡片找到替代封面后，把它写回这条播放记录的 `cover`（复用现有的保存播放记录逻辑），以后就不用再查。
   - 只在原 `cover` 失败或为空时才写回，不覆盖正常的封面。
3. 其他卡片（搜索结果、豆瓣列表）也使用替代封面，但不写回任何记录。

## 测试

- 候选顺序：采集站图片、豆瓣图片、TIER1 主机各自的顺序。
- 缓存的文件名生成、过期判断、淘汰顺序（纯函数部分）。
- image-proxy：拒绝内网地址、拒绝非图片响应、拒绝超过大小上限的图片（mock fetch）。
- 替代封面的片名和年份匹配。

## 规则

和前面几部分相同：
- 不加新依赖，不 commit、不 push。
- typecheck、lint:strict、test 必须全部通过，涉及的文件要跑 prettier，最后跑一次 `next build`，跑完后还原版本文件。
- 改动小而准。

拿不准的写进下面的「第六部分待决问题」，不要自己猜。

## 第六部分待决问题

（已按默认处理，需要产品确认的项）

1. 项目里原来没有豆瓣「搜索」接口，只有按标签取列表的 `/api/douban`。替代封面用了豆瓣公开的 `https://movie.douban.com/j/subject_suggest?q=`，走现有的 `fetchDoubanJson` 和代理节点逻辑，没有另写爬虫。这个接口是非官方的，随时可能变；可以接受吗？（已采用默认）
2. 替代封面的片名匹配是「忽略大小写、空白、标点后完全相同」，年份必须相同；播放记录里没有年份时只比片名。是否要放宽（比如允许「第二季」后缀）？（已采用默认）
3. 替代封面的查找结果只缓存在内存（LRU，最多 5000 条），重启后丢失；被写回播放记录的封面不受影响。是否需要落盘？（已采用默认）
4. `/api/cover` 加进了 `src/proxy.ts` 公开模式的 API 名单，和 `/api/image-proxy`、`/api/douban` 一致（只在公开模式下生效；其他模式仍需登录）。（已采用默认）
5. `/api/image-proxy` 现在拒绝 `image/svg+xml`（svg 可以带脚本，从本站域名直接打开会变成 XSS），也不再接受没有 content-type 的响应。采集站封面不会是 svg。（已采用默认）
6. `/api/image-proxy` 没有做并发下载数限制和按 IP 限流；单张 5MB、15 秒、磁盘总量有上限，同一张图并发只下载一次。公开模式下是否需要限流？（已采用默认）
7. 下载图片时仍然带 `Referer: https://movie.douban.com/`（原来就这样）。实测两个采集站图片都能取到，没有改。（已采用默认）
8. 磁盘缓存在 Docker 里的位置是 `/app/.cache/images`，容器重建后会丢失；要持久化需要给 `/app/.cache` 挂卷，Dockerfile 没有改。（已采用默认）
