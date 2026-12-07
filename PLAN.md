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
