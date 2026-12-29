# PandaTV 播放与多端体验交接（2026/12/29）

## 1. 当前总目标与验收标准

最新反馈为 Android 手机全屏系统栏遮住画面和顶部按钮。验收时视频铺满窗口，系统栏背景透明，顶部功能键和面板关闭键避开系统栏。保留四种显隐设置和上版测试签名。

用户已确认推进全部四阶段。真实播放器需修复续播、重播、静音、双击和预加载问题，提供播放工具、小窗、追剧管理及跨设备接力，保留旧版开放同步，支持仅配对模式，每次确认有权保存后才可缓存直接播放的 MP4。按平台验证实际客户端并分别说明未覆盖的原生行为。当前分支 dev，未提交、未推送，保留工作区。

## 2. 已完成改动清单

本轮改了以下全屏显示逻辑和回归，未改版本、依赖或签名配置。新包为 android/app/build/outputs/apk/release/Panda-Mobile-1.2.19-fullscreen-test.apk，同目录保留上次的 Panda-Mobile-1.2.19-release-test.apk。

- android/app/src/main/java/app/panda/mobile/MainActivity.kt 的 updateFullscreenMode 进出全屏时调用 updateSystemBarBackgrounds，切换及还原两栏颜色和系统对比度设置。窗口回调同时提供实际安全区和状态栏展开高度。
- src/renderer/Player.tsx 的 PlayerMedia 标明当前全屏系统栏模式。src/renderer/styles/mobile.css 仅在手机内嵌播放时清零重复的顶部间距。原生横屏跟随控制栏时提前预留展开高度，防止点击时按钮下跳。提示条和弹幕面板也避开系统栏。
- e2e/mobile-fixture.ts 将显示设置和全屏请求交给 QA 壳。e2e/android.device.spec.ts 的 checkStatusBarClearance 检查实际按钮和视频边界。e2e/mobile.spec.ts 区分显示与转屏请求，模拟延迟到达的系统栏高度并检查按钮、面板和竖屏还原。

第四轮仅修改 e2e/mobile.spec.ts 和本交接文档。prepareSeries 复用本地视频与两集目录，pairedSeries 转交原生同步消息。两条 manual handoff 回归校验发送前暂停和落盘、接收端历史续播，以及本机写入失败时不发起同步。没有变更产品代码。

以下为前三轮累计变更。标明“新增”的文件当前未跟踪，其余为修改。上一轮待做的本地代理、缓存 UI、回归、配对与备份处理均已推进，不要重复实现。

- 第三轮修改 src/main/index.ts 的 setMini 和 saveBounds。Windows 150% 缩放下，逐次回写 getNormalBounds 会让高度从 902 变成 903、904、905。进入迷你模式时复用 saveBounds 已校正的正常窗口边界，避免累积放大。未改依赖版本、锁文件或发布配置。
- 第三轮修改 e2e/quality.fixture.spec.ts，新增 mini player restores native bounds 测试，使用真实 Electron 检查恢复按钮和直接返回详情两条路径、置顶、最小尺寸、坐标及同一视频元素。watched numbers and titled episodes 的夹具改为用 availability 获取真实分集键，写入第 1 集看完和第 2 集未看完两条记录，验证两类标记。旧测试假设看过第 2 集就代表看完第 1 集，与分集记录语义冲突。

- src/contract/constants.ts、src/contract/rules.ts、src/contract/types.ts 修改。isFinished、historyRecord 改为到达结尾才完成，新增设置、分集、片头片尾和收藏数据。
- src/shared/api.ts、src/shared/user-state.ts 修改。PandaBridge、StateAction、reduceUser、parseUserState、sameEpisode 负责同集身份、隐私、清除、合并、预设与分类。history:purge 同时清除观看、分集和搜索记录。普通清空可保留旧恢复快照。
- src/main/state.ts、src/mobile/user-store.ts 修改。writePending、persist / dispatch 处理无变化写入、备份、彻底清除。确认彻底清除只影响本机主文件和当前恢复备份，保留收藏和离线媒体，其他设备历史仍可再次同步。
- src/shared/lan-history.ts、src/mobile/lan-history.ts 修改，src/shared/paired-history.ts 新增。historyExchange、mobileHistorySync、historyPairing、sealPairedHistory、openPairedHistory。旧模式兼容，配对和无痕均有独立检查，异步发送前复核授权。配对模式是共享配对码，显示编号并可撤销，没有逐设备名单或单设备撤销。
- src/shared/offline.ts 新增。offlineCache 只接受当前代理媒体，校验容器头，512 KiB 分块，取消清理、异常中断可删除，索引不含上游地址。当前默认每文件 2 GiB、总计 8 GiB、100 条、一次一个任务，均为实现选择。
- src/main/index.ts、src/main/playback/proxy.ts、src/preload/index.ts、src/mobile/bridge.ts、src/mobile/native-bridge.ts 修改。setMini、offline IPC、MediaProxy.serveOffline、paired history、setPresentation、enterPip，移动端走同源代理和私有目录。
- src/renderer/App.tsx、src/renderer/Player.tsx、src/renderer/player-gestures.ts 修改，src/renderer/PlaybackSession.tsx、src/renderer/PlayerTools.tsx、src/renderer/subtitles.ts 新增。检查 PlayerMedia 的 save、advance、shouldPrepareNext、handoffPlayback 和 PlayerTools.cache。应用内悬浮保留视频元素，迷你模式已去掉重复还原请求。SRT、VTT、ASS 仅解析文本，音轨按播放引擎能力显示。
- src/renderer/components.tsx、src/renderer/pages.tsx、src/renderer/styles/index.css 修改，src/renderer/LibraryTools.tsx、src/renderer/styles/play-tools.css 新增。分集标记、分类、已加载集数提醒、历史筛选、配对、无痕、彻底清除和 OfflineLibrary。缓存入口在播放工具，管理和本地播放在设置。断网播放直接使用本地视频控件。
- android/app/src/main/AndroidManifest.xml、android/app/src/main/java/app/panda/mobile/MainActivity.kt、android/app/src/main/java/app/panda/mobile/LocalProxyServer.kt 修改。系统画中画、状态栏、常亮、亮度、文件选择器、handleOffline / serveOffline，未知长度媒体改为流式响应。android/app/src/test/java/app/panda/mobile/LocalProxyServerTest.kt 已加真实 HTTP 分块、鉴权、范围、删除测试。
- ios/App/AppDelegate.swift、ios/App/WebShellViewController.swift、ios/App/LocalProxyServer.swift、ios/Tests/PandaShellTests.swift 修改。延迟激活音频、系统栏、handleOffline / changeOffline / serveOffline 及 XCTest，排除视频目录进入备份。Windows 未编译 Swift。
- tv/app/src/main/java/app/panda/tv/ 下 PandaTvApp.kt、model/Rules.kt、model/Types.kt、state/UserStore.kt、ui/PlayerScreen.kt、ui/SettingsScreen.kt 修改，net/HistoryPair.kt 新增。播放规则、常亮和工具、配对、PurgeHistory、exchangeHistory 配对帧容量预留。tv/app/src/test/java/app/panda/tv/state/LanHistoryTest.kt、tv/app/src/test/resources/golden-vectors.json 修改，加入 4000 条配对报文和备份验证。TV 原生端没有移动端全部播放工具和离线 UI。
- tests/renderer-startup.test.ts、e2e/mobile.spec.ts 修改，tests/playback-features.test.ts 新增。新增跨模块回归和基于生产包的移动交互测试。package.json、package-lock.json 可能在 status 中列为 M，但 git diff --numstat 对二者为空，仅有换行提示，勿还原用户文件。

## 3. 已运行验证与真实结果

- 本轮旧 QA 在 640×360 dp 横屏中，状态栏高 24 dp，顶部按钮从 2～3 dp 开始。新 QA 为 26～27 dp，视频仍是 640×360 dp。跟随控制栏原先唤起后跳动 24 dp，修复后采样的可见帧均已预留 24 dp。参见 .tmp/fullscreen-bars-comparison.png 和 .tmp/bars-verified-controls.log。
- npm.cmd run typecheck、npm.cmd run check:rules、npm.cmd run build:mobile、git diff --check 通过。npm.cmd run test:quick -- tests/mobile-fullscreen.test.ts tests/mobile-back-navigation.test.ts tests/video-frame.test.ts tests/playback-features.test.ts tests/renderer-startup.test.ts 为 27/27。Chromium 定向回归 13/13，见 .tmp/bars-web-edges.log。旧测试最初将 presentation 误计为转屏请求，分开处理后手机和平板均通过。
- Android 使用 JDK 21，在 android/ 下执行 ..\.tmp\gradle-9.7.1\bin\gradle.bat --offline --console=plain -PpandaQa assembleDebug testDebugUnitTest lintRelease assembleRelease 成功。JUnit 29/29，Lint 0 错误、13 警告。使用同一测试证书签名 Release，zipalign、apksigner v2/v3、node scripts/mobile-bundle.mjs verify-apk 均通过，包内校验 295 项。正式包名 app.panda.mobile，1.2.19 (19)，不可调试。新包 SHA256 5ABB74FDDE02F4A25BBA5957FB332A2812059707FC58ED696BD284FADFE20E62。
- Android 15 隔离 AVD 使用 QA 包运行 playwright.mobile.config.ts，手机 1/1、平板 2/2。另用 .tmp/bars.config.ts 检查四种模式和模拟刘海加侧边三键导航，5/5 通过。通过 Android input tap 点击播放工具、关闭和退出全屏的按钮上部，保留同一视频。设备报告仍有性能提示，最后一次手机交互帧间隔 p95 50.1ms，平板播放 133.4ms。详见 .tmp/e2e-reports/android-{mobile,hd}-quality.json、.tmp/bars-verified-*.log 和 .tmp/bars-edges-visible.log。未在实体手机上安装新版 Release。

- Android 手机包在 android/ 下执行 ..\.tmp\gradle-9.7.1\bin\gradle.bat --offline --console=plain assembleRelease，16s 成功，校验 294 个 Web 资源。zipalign -c -P 16 4 通过。用 .tmp/handoff-android/debug.keystore 和 Build Tools 37.0.0 的 apksigner 签名，verify 通过 v2/v3。额外比较 QA 证书时，初版英文标签未匹配，错误提示 Signing key does not match QA package。按摘要比较结果 same=True。aapt dump badging 核对 app.panda.mobile 1.2.19 (19)，minSdk 24，无 debuggable。SHA256 3AAA91FC2C01FD4F12497F80EF5B9948E79F49BBE239C7BD3CCDDD7739D25AAA。未在设备安装此次 Release。

- npm run typecheck、npm run check:rules、git diff --check 成功。npm run test:quick 最终 53 个文件 603 项通过，见 .tmp/continue-quick4.log。Git 全局 ignore 路径有 Permission denied 警告，未造成测试失败。
- npm run build、npm run build:mobile、npm run build:tvbox 全通过，见 .tmp/continue-desktop3.log、.tmp/continue-mobile3.log、.tmp/continue-tvbox3.log。Vite 有大分块提示。上一轮已导出 TV 共享向量。
- .\node_modules\.bin\playwright.cmd test --config=.tmp/resume-pw.config.ts --project=mobile-chromium --workers=1 --grep "playback regression|double-tap works|Android fullscreen switches|history sync prompts|leaving a paused video|mobile settings defer|long mobile series|compact tablet playback|a missing history entry|Android tablet keeps the DLNA|legacy Android WebView bundle|mobile details auto-start|mobile continue-watching cards" 最终 20/20 通过，见 .tmp/continue-pw2.log。使用真实 dist-mobile 与网络边界 fixture。覆盖 96% 的同集续播、禁预载、重播连播、触摸解除静音、横竖屏手势、悬浮同元素、定时优先、逐次缓存确认与离线重载、撤销配对及清除双快照、字幕偏移和手动章节。
- node .tmp/desktop-smoke.cjs 使用已安装 Chromium 打开 out/renderer，IPC fixture 复测播放、诊断、取消授权、迷你切换，实际请求序列 [true,false]，原视频元素保持。未执行原生 Electron 窗口测试。
- Android、TV 最终均在相应目录执行 ..\.tmp\gradle-9.7.1\bin\gradle.bat --offline --console=plain testDebugUnitTest lintRelease assembleRelease 成功。Android 29 项、TV 386 项，JUnit XML 失败、错误、跳过均为 0。日志 .tmp/continue-android.log、.tmp/continue-tv.log。产物分别在 android/app/build/outputs/apk/release/app-release-unsigned.apk 和 tv/app/build/outputs/apk/release/app-release-unsigned.apk，均未签名。
- 第三轮 npm.cmd run test:media -- --ffmpeg "D:\Program Files\FormatFactory\ffmpeg.exe" 成功生成全部 480/720/1080p 合成测试片。用户明确批准补齐 Electron 45.3.2，官方脚本 fetch failed，改用 npm 镜像下载后按 node_modules/electron/checksums.json 校验 SHA-256，通过后已解压并核对版本。无需重复安装。临时测量脚本在 .tmp/mini-geometry.cjs。
- 第三轮设置 PANDA_E2E_HIDE_WINDOW=1、PANDA_E2E_SILENT_OUTPUT=1，运行 npm.cmd run test:e2e:fixture -- --workers=1 --grep "mini player restores|initial window fits|real HLS decoding|sparse episode numbers|chapter metadata crosses|a fully buffered film|a named episode keeps|a saved missing episode|repeated actual playback exits|watched numbers and titled"。初跑 8 通过、2 失败，原报错 Expected <=1 Received 2 和 waiting for locator('.ep[data-watched]').first()。两处已修正，npm.cmd run build 含 typecheck 通过，针对上述两项 --grep "mini player restores|watched numbers and titled" 复验 2/2 通过。报告提示迷你窗口交互有一次 50ms 长任务。详见 .tmp/handoff-desktop.log、.tmp/handoff-build.log、.tmp/handoff-repeat.log。git diff --check 通过。普通窗口已验证，隐藏模式不验证可视全屏与真实音响。
- 第三轮 Android SDK Manager 已成功安装 system-images;android-35;google_apis;x86_64，已看到 3576692736 字节的 system.img，WHPX 可用。SDK Manager 有旧 XML 和重复 platform-tools.backup 的警告，退出码 0。QA 首次构建提示 Web sources changed since the last build，执行 npm.cmd run build:mobile 后在 android/ 下用 ..\.tmp\gradle-9.7.1\bin\gradle.bat --offline --console=plain -PpandaQa assembleDebug 构建成功。核对 android/app/build/outputs/apk/debug/app-debug.apk 的 applicationId 为 app.panda.mobile.qa，见 .tmp/handoff-mobile.log、.tmp/handoff-sdk.log、.tmp/handoff-qa.log。当时尚未启动 AVD，第四轮已完成。初次 adb devices 已输出 0 台在线，可能有 ADB 服务保持管道，不要关闭用户的全局 ADB。
- 第四轮用 Android 15 x86_64、WebView 124.0.6367.219 的隔离 AVD 安装 app.panda.mobile.qa。设置 PANDA_QA_ADB、PANDA_QA_SERIAL 和 PANDA_QA_PROFILE 后执行 .\node_modules\.bin\playwright.cmd test --config=playwright.mobile.config.ts --workers=1。mobile 1080×1920 / 480 为 1/1，hd 实际横屏 2560×1440 / 360 为 2/2。全屏、锁定、解锁、原生返回、同一视频连续播放及平板五轮筛选收放均通过。手机报告有交互帧间隔 p95 33.4ms、最长 233.3ms 的性能提示，平板无提示。没有启用强制性能门禁。见 .tmp/e2e-reports/android-mobile-quality.json、android-hd-quality.json。
- 补测使用 .tmp/handoff-pip-real.config.ts 和 .tmp/handoff-pip-real.spec.ts，仅将全屏、显示设置、画中画的 POST 交给 QA 原生壳。手机和平板各验证播放、暂停和退出三种状态，6/6 通过。窗口确实进入 Android pinned 模式，恢复后同一视频继续播放。调试器连接时，未开始播放也有 mHoldScreenWindow。核对播放/暂停/退出要先在已连接状态送达原生请求，再断开 CDP 观察常亮，三种结果依次为是、否、否。日志为 .tmp/handoff-pip-hd3.log 和 .tmp/handoff-pip-{hd,mobile}-{0,exit,1}.log，hd 的暂停记录在 hd3。测试用合成无声短片，未测真实音响。
- npm.cmd run typecheck、npm.cmd run check:rules、git diff --check 通过。npm.cmd run test:quick -- tests/lan-history.test.ts tests/playback-features.test.ts 共 17/17 通过，含开放 TCP、配对同码与异码、撤销、无痕。运行 .\node_modules\.bin\playwright.cmd test --config=.tmp/resume-pw.config.ts --project=mobile-chromium --workers=1 --grep "playback regression|history sync prompts|leaving a paused video" 共 11/11 通过，见 .tmp/handoff-final-group.log。手动接力初跑误等到片尾，已改为先打开工具再定位，显式确认发送前仍在播放。两个页面各自运行 dist-mobile 和独立存储，发现与原生传输使用夹具，未验证跨物理设备组网。

## 4. 未完成事项与下一步第一条指令

全屏修复包已生成并与上版核对证书。可在用户原手机上覆盖试用 fullscreen-test 包，关注厂商系统栏、点击上缘和转屏流畅度。不要擅自卸载应用或清除数据。下面是之前仍缺条件的验证事项。

1. 本机可做的交接步骤已完成。若有 macOS、Xcode 16 及项目要求的工具，在仓库根目录执行 bash ios/ci/test.sh .tmp/ios-results .tmp/ios-derived simulator，检查编译和 XCTest，再用真机验证音频、系统画中画、前后台及 Range。当前 Windows 未提供 swiftc 和 xcodebuild。
2. 在同一局域网的两台授权实体设备上检查发现、开放同步、同码/异码、撤销、无痕和手动接力。另需实体手机复核转屏掉帧及真实多音轨片源，TV 需 API 21+ 设备。未新增其他镜像或依赖。
3. 临时 AVD panda_handoff_35 已关机，端口已释放，文件留在 .tmp/handoff-avd 和 .tmp/handoff-android。若复测，首启的 ImmersiveModeConfirmation 会抢焦点，应先处理教学提示。SwiftShader 曾在旋转时离线，改用推荐范围内的空闲端口、-gpu host -feature -Vulkan -no-window -no-audio -no-snapshot 后稳定。只操作本次 AVD，不关闭全局 ADB，不选择个人设备。

## 5. 关键约束与已排雷结论

测试签名包仅供测试，不用于公开发布。后续复测请核对文件名与摘要，本轮和上轮版本号相同。

- 遵守用户全局与仓库 AGENTS.md，默认 grill-with-docs 及其两项依赖。用户明确要四阶段都推进、保留旧版模式并新增仅限配对、每次授权才允许保存直接播放的 MP4。无授权不得抓取受保护内容或扩展为 HLS 下载，不写敏感信息，不打印配对码。没有 commit/push 授权。锁定的 bonjour-service、fast-check 已获准补齐，其他安装需单独征得同意。
- 第三轮用户明确批准锁定的 Electron 45.3.2 和一个 Android x86_64 手机平板镜像及临时 AVD、QA 包测试。两项安装均已完成。其他安装仍需单独获批。Gradle 使用本机缓存和上述离线命令，沙箱内插件缓存不可见时按规则申请升级权限。Playwright 临时配置复用现有 chromium-1234，无需下载。系统无 swiftc 和 xcodebuild，不能把 Chromium 模拟 iOS 当作真机。
- 第三轮只读确认 Magpie 转发到 Pirten，最近一次计数 77，下一请求按 78 次规则交接。已结束 SDK 安装与构建测试。Context7 未提供，已查本地 Electron 类型、JDK 签名及 Apple 官方 FileHandle 和备份排除文档。新会话重新核对路由，不输出凭据或完整会话 ID。

