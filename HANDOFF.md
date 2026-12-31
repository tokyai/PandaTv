# PandaTV GitHub Actions 测试安装包交接（2026/12/30，群消息 46）

## 1. 当前总目标与验收标准

用户原话「我想使用github action打出使用测试key的生产apk包arm32,arm64,以及未签名的ipa和windows」。用 GitHub Actions 构建最新授权功能的手机/平板 Release APK（armeabi-v7a、arm64-v8a，两者同一测试签名，绝不使用正式签名密钥）、未签名 iPhone/iPad IPA 和 Windows x64 NSIS 安装包。预期为该次 Actions 的可下载 Artifacts，不发布 GitHub Release，不扩展独立 TV。需报告实际运行与制品、签名及兼容范围，不可只改配置就称已出包。

## 2. 已完成改动清单

本次打包任务仅做只读预检，尚未改工作流、Gradle、代码或远端；仅本文件在旧历史交接前新增当前进度。工作区 D:/Work/workSpace/app/PandaTv，dev，交接前 50 项未提交，含之前已验收的两轮代码、测试和 HANDOFF.md，全部保留。群记忆 33/34 是开发结论，旧交接待办已执行完毕，不重复派工。

上一轮关键文件 src/renderer/Player.tsx、PlayerTools.tsx、PlaybackSession.tsx、player-media.ts、playback-tracks.ts、playback-preferences.ts 实现弱网提示和同作品语言记忆。src/renderer/LibraryTools.tsx、pages.tsx、library.ts、components.tsx、src/shared/user-state.ts 等负责收藏更新。src/main/index.ts 的 panda:invoke 仅为 data.availability 放行 5 参数，src/main/ipc.ts、src/preload/index.ts、src/main/playback/service.ts、src/mobile/bridge.ts、src/mobile/playback.ts 已接入收藏完整目录。Android/Swift 代理、ios/App/PrivacyInfo.xcprivacy 和未跟踪的源码及测试不可漏。详见 git status，禁止把临时文件、签名文件、凭证、机器路径或此交接记录混入公开构建提交。

## 3. 已运行验证与真实结果

git status -sb、git log -1、gh auth status、gh repo view 及 gh api 只读确认 origin 为公开仓库 tokyai/PandaTv，默认 master，当前账号有管理权限，远端 dev 与本地 HEAD 均为 765d4af，尚无本地 50 项改动。docs/ci-release.md 写的 7788dev/PandaTv 与实际 origin 不同，勿错用。检查 .github/workflows/ci.yml、build.yml 与 android/app/build.gradle.kts：现有 CI 能选 Android、iOS、整组桌面；Android 是不签名或正式签名，尚未发现测试 key 与双 ABI 选项。未运行云构建，未生成本轮安装包。

上一轮 .tmp/phase3-desktop/fixed-*.log：类型、规则、版本与构建通过，IPC 5/5、Electron 12/12、全量复跑 59 文件 678/678（初次两个时序失败，未放宽断言），断网续播超过 21 秒无外部请求。最后 IPC 修正后移动包已重建，.tmp/phase3-mobile/ipc-*.log 移动 Chromium 33/33，布局 3/3，node scripts/mobile-bundle.mjs verify 和 git diff --check 均通过。未做真机、WebKit 与原生 iOS 验证。

## 4. 未完成事项与下一步第一条指令

1. 读取工作区规则、最新群记忆及本节，执行 git status --short --branch，检查 .github/workflows/ci.yml、build.yml、release.yml、android/app/build.gradle.kts、scripts/ 的安装包验证与 ios/ci，核实远端默认分支中可触发的工作流及 Android 实际 native ABI 内容。现有 key 若有只查配置名称，不输出值。无原生库时避免把两份同内容的通用 APK 冒充架构限定包。询问前先核实实际可行方案。
2. 复用现有流程，局部实现测试构建入口并做本地校验，保持默认发布路径不变。按用户要求群内公开派工，重活分给不同成员，独立复核。若没有已批准的测试签名来源，优先考虑单次运行临时测试 key 同签两个包，说明跨次覆盖安装的限制。GitHub Actions 无法直接访问本机未提交改动，用户尚未明确授权提交和推送。请仅就必要的 Git 操作提出一个明确问题，建议经确认后创建独立非主分支、只提交相关改动并推至公开 origin 后执行测试构建，不合并、不发版；等待期间推进不依赖批准的本地工作。不要擅自改默认分支。
3. 得到授权后按实际可用触发方式执行，核对运行 SHA、制品内容、签名及架构，给实际下载链接，公开汇报。若当前用户在新会话额外明确授权，以最新指令为准。

## 5. 关键约束与已排雷结论

执行项目 AGENTS.md 和全局规则，默认 grill-with-docs、grilling、domain-modeling，CodexHost 使用 codexhost-delegation。用户要求群内可见派工。保留工作区，不安装升级依赖或修改版本，不泄漏凭据；不在 master 提交，不自动发布，不混用正式密钥，绝不把 origin/dev 旧源码包视为当前成果。gh 已安装并登录。当前总控达到 78 次请求交接点。下文历史工作全部以群记忆为准，不再重跑历史开发。

---

# PandaTV 底层开发工程师交接（2026/12/30，群消息 31、32、38）

## 1. 当前总目标与验收标准
用户已授权弱网降画质、跨集音轨字幕、收藏更新与首个未看集。播放器代码已落地并通过桌面定向回归；审查要求的收藏主动刷新与完整目录已改，双端新增单测通过。当前唯一待做的本角色任务是完成最新工作区的最终独立验证及群内汇报，不要重派开发。以群记忆 28 及后续消息为准。前端设计师负责收藏 UI 和移动端打包回归，代码审查员做复核，总控负责收口。

## 2. 已完成改动清单
- src/renderer/Player.tsx（changeQuality、canMeasureStalls、restoreMediaTracks）、player-media.ts（RebufferWindow）、playback-preferences.ts（lowerQuality、matchingTrack、ViewingChoices）、PlaybackSession.tsx（按作品挂载的 choices）、PlayerTools.tsx（手选与导入）、styles/player.css 修改，新增 src/renderer/playback-tracks.ts。60 秒内三次真实卡顿才向有低档的线路提示；拒绝在会话内有效，接受保留进度且不改持久偏好。语言及轨道属性自动恢复，记住关闭字幕、缺失回退，外挂不跨集。
- 新增 tests/playback-choices.test.ts，修改 e2e/quality-network.ts、e2e/quality.fixture.spec.ts，真实分片延迟和可重排的备用音频、字幕清单，测试降档、拒绝、跨集、换线、外挂隔离。
- 群消息 38 新增修正：src/shared/api.ts、src/preload/index.ts、src/main/ipc.ts、src/mobile/bridge.ts 透传可选的第五项 'collection'，前端已接 availability(id, undefined, undefined, !play, 'collection')。src/main/playback/service.ts 与 src/mobile/playback.ts 的 availability 跳过单线快路径，主动检查刷新成功缓存，已有在途目录合并等待，普通播放保持快路径。修改 tests/playback-admission.test.ts、tests/mobile-playback.test.ts 各增加一条 refreshes successful ... collection catalogues 用例，覆盖 1/3 先到、2/4 后补、主动刷新、普通快速读取、完整目录复用和慢源异常。

## 3. 已运行验证与真实结果
- 播放器阶段 .tmp/phase3-desktop/build2.log、typecheck3.log、rules.log 通过。desktop2.log 11/11；unit-serial.log 7 文件 194/194。此前与 Electron 并发导致 tests/playback-admission.test.ts:662 的路径时序断言多出一次请求，串行原断言整组通过，再单独 3/3，见 isolation-1.log 至 isolation-3.log，未改阈值。
- 收藏目录改动后 npm.cmd run typecheck 通过，见 .tmp/phase3-desktop/collection-typecheck.log（在追加测试和移动 IPC 入参校验顺序之前）。npm.cmd run test:quick -- tests/playback-admission.test.ts tests/mobile-playback.test.ts -t 'refreshes successful .* collection catalogues' 为 2/2 通过，见 collection-unit.log。
- 未做新增测试后的最终 typecheck、全量 Vitest、规则、完整桌面重建及 Electron；旧 out/ 早于收藏目录修正，不能作为本轮最终产物。

## 4. 未完成事项与下一步第一条指令
1. 阅读最新群消息、群记忆和适用规则，git status --short --branch，检查以上相关文件实际 diff，向群聊总控说明已接手。保持与前端分工，通知其接口已落地，可做移动构建。
2. 在仓库根目录按顺序独立运行 npm.cmd run versions:check、npm.cmd run typecheck、npm.cmd run check:rules、git diff --check、npm.cmd run test:quick、.\node_modules\.bin\electron-vite.cmd build。不要与 Electron 同时跑全量单测。把真实日志分别写入 .tmp/phase3-desktop/final-*.log；若某项失败定位原因，勿改并行工作或放宽断言。
3. PowerShell 设置进程级 $env:PANDA_E2E_HIDE_WINDOW='1'; $env:PANDA_E2E_SILENT_OUTPUT='1' 后 npm.cmd run test:e2e:fixture -- --workers=1 --reporter=list --output=.tmp/phase3-desktop/final-results --grep 'weak network|language tracks|an advancing HLS|HLS fills the forward buffer|adds late lines|a viewer can choose another|a manual line choice|real HLS decoding completes|a fully buffered film|failed manual source'；有余力顺序补跑 node .tmp/phase2-desktop/offline-smoke.cjs。最终向群聊总控公开汇报全量、构建、Electron 结果与日志，并请复核目录修正。

## 5. 关键约束与已排雷结论
- 此前 40 项及本轮改动均保留，不安装、不升级、不改版本、不清理、不提交、不发布，不碰独立 TV，不覆盖前端的 dist-mobile/。本角色独占 out/。npm run build:bundle 会重写版本镜像，因此先 versions:check 再直接 electron-vite build。
- 当前 Windows Node 24，rg 不可用，使用 git grep 或 Select-String。apply_patch.bat 传多行可能失败，使用 $patchExe=(Get-Content (Get-Command apply_patch).Source)[1].Split('"')[1] 后 & $patchExe --codex-run-as-apply-patch $patch。Context7 超时，HLS 事件已核查 node_modules/hls.js/src 的源码。
- 旧交接从下方开始，仅供参考，前端已在新会话完成第一阶段收藏实现，不要重做。新的群聊任务仅需底层角色新会话继续处理。本次触发 78 次安全交接；不得打印原始请求、完整会话标识或凭证。

---

# PandaTV 收藏页交接（2026/12/30，前端设计师，群消息 31、32）

## 1. 当前总目标与验收标准
用户已授权前三项。前端设计师负责收藏「有更新」筛选、区分新增和未看、进入实际可播的首个未看集。兼容缺集、稳定 episodeKey、旧数据、已看和播放进度，确认更新保留历史，保留分类和分页，避免逐部请求。桌面、手机和平板共用，不碰独立 TV。播放器弱网和音轨字幕偏好由底层开发工程师独立负责。

## 2. 已完成改动清单
本轮刚收到任务即触发会话门槛，尚未改动本轮功能代码。仅在 HANDOFF.md 开头新增本次交接，保留旧记录。上一轮五项已由总控验收，禁止重复实施或覆盖已有改动。群记忆版本 25 及之后的内容优先于旧记录。

## 3. 已运行验证与真实结果
本轮仅核对工作区状态和分工，尚无本轮测试。上轮移动端正式 Chromium 21/21、附加三尺寸复测 12/12、请求分类 12/12，294 项完整性校验通过。日志 .tmp/phase2-mobile/final-*.log、category.log、category-verify.log。上轮首次平板两次请求未能追溯，后续未复现。上轮数据不能替代本轮测试。

## 4. 未完成事项与下一步第一条指令
1. 读取群记忆、AGENTS.md、git status 及 git diff，定位 LibraryPage、收藏卡片、library.ts、历史和收藏状态、目录 episodeNumbers/episodeKeys 及现有测试，明确真实数据流后按群消息 32 实现。
2. 仅修改 pages.tsx、LibraryTools.tsx、components.tsx、library.ts、play-tools.css/mobile.css、必要收藏状态/类型、收藏测试、e2e/mobile.spec.ts 及 mobile-fixture.ts。避免覆盖其他人已有改动。验证新增基线和未看集独立、补集、重排、旧数据、分类、分页、确认不改历史、直达未看集。
3. 执行项目类型检查和定向 Vitest，独占 dist-mobile/ 移动构建、verify 和 Playwright 生产包手机平板回归，日志另放 .tmp/phase3-mobile/。完成后回群点名总控汇报，由总控协调最终集成。

## 5. 关键约束与已排雷结论
新会话请只续接收藏页任务。勿重复派发，勿修改播放器及 out/，勿安装依赖、改版本、清理工作区、提交或发布。项目已有 .tmp/resume-pw.config.ts 复用本机 Chromium 1234，.tmp/phase2-mobile/check.config.ts 隔离了会清理旧文件的全局初始化，需传独立 --output。使用网络或 IPC 夹具，不能伪造 UI。先 npm.cmd run versions:check，版本已一致则依序执行 node scripts/mobile-bundle.mjs prepare、.\node_modules\.bin\vite.cmd build --config vite.mobile.config.ts、node scripts/mobile-bundle.mjs stamp、node scripts/check-bundles.mjs mobile、node scripts/mobile-bundle.mjs verify。并行源码变化将导致校验拦截，应由总控在冻结后协调最终复建。

---

下文为此前阶段历史交接，旧待办均已由群消息 30 和群记忆更新。

# PandaTV 播放与离线体验交接（2026/12/30）

## 1. 当前总目标与验收标准

用户已确认执行上一轮建议的全部五项功能，并安排独立调研。平台为共用播放器的手机、平板和桌面。须让用户能明确授权批量选集、排队、取消和重试，设置仅 Wi-Fi 与缓存空间上限、得到空间不足提示，在离线模式使用统一播放器续播、倍速和手势，拖动时看到真实画面并可细调，在诊断中看到前向缓冲、实测网速和换源原因。另交付有官方资料支持、排除已实现和本轮五项的下一轮建议。以真实打包 UI、网络或 IPC 夹具和定向回归为验收依据。

## 2. 已完成改动清单

分支 dev，仓库 D:\Work\workSpace\app\PandaTv。前一轮 22 个文件均未提交，须保留。下面为本轮启动时的基线，交接文档更新后开发线程会继续落地新改动。

- src/renderer/App.tsx、src/renderer/pages.tsx、src/renderer/LibraryTools.tsx、src/renderer/PlayerTools.tsx、src/renderer/styles/play-tools.css 修改。libraryPaths、LibraryPage、OfflineLibrary，新增 #/me/offline 和设置直达，支持本机授权 MP4 管理、播放、取消、删除、读取重试、空间和状态。
- src/shared/playback-lines.ts 新增。PlaybackLines、firstCatalogue、needsMoreEpisodes 实现本机已起播线路记忆和有界查询，记录不进入同步。
- src/main/index.ts、src/main/state.ts、src/main/playback/service.ts、src/mobile/bridge.ts、src/mobile/user-store.ts、src/mobile/playback.ts 修改。confirmPlayback、lineCatalogue、choose、resolveEpisode 接入首帧确认、进度写入与缓存，重启、续播、下一集先走同作品线路，失效、缺集、慢、冷却时回退，保留唯一慢源。
- src/renderer/Player.tsx、src/renderer/components.tsx、src/renderer/player-model.ts、src/renderer/styles/player.css、src/renderer/styles/mobile.css、src/mobile/styles.css 修改。PlayerMedia、SelectMenu、loadLines 延迟完整选源，unplayedBufferedRanges、latestBufferedEnd 按真实缓冲区间绘制段和可见端点。
- tests/mobile-playback.test.ts、tests/playback-admission.test.ts、e2e/mobile.spec.ts 修改，tests/player-model.test.ts 新增。覆盖双端恢复先后顺序、降级、离线列表、旧 WebView、跨重启双源、实际半程缓冲与像素位置。总控已将 videoHost 改为在网络端暂停后半段，避免持续下载导致测量漂移。
- 本轮 5 项功能已有工作区实现，当前处于审查与集成修复，尚未验收。以下是 2026/12/30 最新增量。旧版原生调试与构建细节可用 git show HEAD:HANDOFF.md 查看。

- 缓存队列线程修改 src/shared/offline.ts、src/shared/api.ts、src/main/index.ts、src/main/ipc.ts、src/main/playback/service.ts、src/preload/index.ts、src/mobile/bridge.ts、src/mobile/playback.ts、src/renderer/LibraryTools.tsx、src/renderer/PlayerTools.tsx、src/renderer/styles/play-tools.css。offlineCache、enqueue、run、settle、offlineWifi 涉及队列、重试、Wi-Fi 与可用空间。修改 android/app/src/main/java/app/panda/mobile/LocalProxyServer.kt、android/app/src/test/java/app/panda/mobile/LocalProxyServerTest.kt、ios/App/LocalProxyServer.swift、ios/Tests/PandaShellTests.swift，新增 ios/App/PrivacyInfo.xcprivacy 和 tests/offline.test.ts；另改 tests/mobile-playback.test.ts、tests/playback-admission.test.ts、e2e/mobile-fixture.ts、e2e/mobile.spec.ts。
- 统一离线播放新增 src/renderer/OfflinePlayer.tsx、tests/offline-player.test.ts，修改 src/renderer/Player.tsx、src/renderer/LibraryTools.tsx、src/renderer/styles/play-tools.css 和 e2e/mobile.spec.ts。OfflineMedia、watchOfflineVideo、loadOffline、saveOfflinePosition 复用共用控件和本机视频。因 Android ServerSocket(0)、iOS port:any，断点已由 localStorage 改为 offlineCache 串行写入索引 position，同时改了上述共享 API、缓存及主进程和 preload。已看到挂载后显式设置 src / load / play。
- 预览诊断线程已完成，修改 src/renderer/Player.tsx、src/renderer/PlayerTools.tsx、src/renderer/styles/player.css、src/renderer/styles/mobile.css、e2e/mobile.spec.ts，新增 src/renderer/player-media.ts 和 tests/player-media.test.ts。PreviewFrames 最多保留 100 张已解码画面，未采样位置只显示 0.1 秒时间。scrubPoint、FRAG_LOADED 和 observeVideoDownloads 负责细调与实测网速，数据不可用时不伪造。
- 用户明确要求在群里看到派工，已在群内公开分派验收和追加调研。读取最新群记忆和群消息。底层开发工程师独占 out/、全套 Vitest、Electron，前端设计师独占 dist-mobile/、移动 E2E 和布局。代码审查员已回报 4 项 P2，数据侦察员已核查建议。保留三条开发线程的文件职责，禁止重派相同开发。通过普通群消息点名让相关成员行动，CLI 的 local 身份 group post 被拒绝。

## 3. 已运行验证与真实结果

最新一轮为进行中的结果。较早版本 .tmp/phase2-desktop/unit2.log 650/650、desktop5.log 7/7，.tmp/phase2-mobile/mobile.log 19/20，唯一失败为断网 localVideo.currentTime Expected > 0, Received 0，layout2.log 中 readyState=4 paused=true。后续已改挂载时序，delay.log 中定向 4/4，需最终移动复测。审查员实测跨端口恢复 33 秒、无痕未覆盖。typecheck5.log 中 tests/offline-player.test.ts:101-102 报 TS2550 Promise.withResolvers 不可用，已要求原线程修正，查看较新的日志。队列线程此前反馈 Android Kotlin 编译与 2 项代理测试通过，最终版本及 iOS 编译尚须核对。前一轮的验证如下。


- npm.cmd run typecheck、npm.cmd run check:rules、git diff --check 通过。npm.cmd run test:quick 为 54 文件 631/631，定向 175/175。日志 .tmp/playback-all-unit.log、.tmp/playback-targeted.log。
- npm.cmd run build:bundle、npm.cmd run build:mobile、node scripts/mobile-bundle.mjs verify 成功。构建中改源码曾出现 Web inputs changed during build，已在冻结生产代码后重建。勿同步过期包。
- Electron 串行 7/7，移动 Chromium 18/18，缓冲测试复跑 3/3，旧版 WebView 兼容样式最后纳入移动构建后关键 4/4。日志 .tmp/resume-integration-2/desktop.log、mobile-final.log、stable-buffer.log、mobile-rebuild.log、mobile-recheck.log。未做 WebKit、原生真机、真实网络测速或 TV 验证。未打包新 APK。
- 旧包重载会额外请求 A 目录和 A 媒体，基线已验证首播 B 后重载续播 12 秒、下一集只访问 B，手动选源仍能看两源。旧的像素误差 13.27px 已通过固定网络下载边界解决，未放宽容差。

## 4. 未完成事项与下一步第一条指令

**最新下一步第一条指令** 先使用 codexhost-delegation 的 thread list 按下列名称查询现有线程，thread read 原队列和离线线程，同时看群消息与 .tmp/phase2-desktop、.tmp/phase2-mobile 最新日志。不要按旧基线重复派工，等待两个原作者修正后，公开请群里代码审查员复核、底层开发工程师与前端设计师各完成一次最终集成。移动端筛选须追加 mobile timeline previews，检查批量授权、换端口离线续播、首播、无痕、删除、实际细调与诊断。不要无休止重建中间版本。

四个 P2 已派回原缓存队列线程，检查其结果和对应回归：重试写入 512KiB 后强退时索引仍有 failure 的文件漏计；取消下载卡在共享目录等待阻塞下一项；macOS/Linux 无法判断 Wi-Fi 却允许开启；等待响应时删除已缓存文件不更新可用空间。另一个离线线程正在处理 TS2550 和断网首播。调研完成，已独立核对 Plex 弱网与音轨、Kodi 首个未看集、Apple 临时字幕官方说明。收藏更新要按真实可播集合考虑缺集，另有流量连播确认、无人操作暂停、字幕字号对比、首页隐私。均只作为下一阶段建议，不实施。

1. 阅读本文件和上述关键源码，先运行 git status --short --branch，再用 codexhost-delegation 核对四个现存线程，禁止重复派发。PowerShell 中若环境变量缺失，用 $cli = "$env:LOCALAPPDATA/Programs/codexhost/bin/codexhost.exe"。用 & $cli thread list --cwd (Get-Location).Path --limit 40 --format compact 按以下精确任务名在内部匹配，保留 thread 引用以便 thread read、thread send 原线程补正或 thread wait。禁止向输出、日志、交接文件展示完整会话 ID 或凭证。任务均在当前共享目录，不是独立 worktree。
   - 批量缓存队列与网络空间策略。负责 src/shared/offline.ts、src/shared/api.ts、必要 main/preload/mobile/原生桥、LibraryTools 缓存列表及设置、PlayerTools 缓存按钮、批量选集、Wi-Fi 与空间管理和对应测试。新 OfflineItem 可选 workId、episode、episodeKey 等须兼容旧索引。
   - 共用播放器离线续播与手势。负责 Player.tsx 离线入口、LibraryTools.tsx 的 selectedRow 播放区、离线播放器与续播和回归。断网不得请求远端元数据、竞速或弹幕。兼容旧缓存和无痕，按缓存 key 处理本机进度。
   - 拖动缩略预览和实时播放诊断。负责 Player.tsx 时间轴/诊断事件、PlayerTools 诊断区、对应样式与测试。真实画面、限频取消、精细定位和可用性降级，不用缓冲增长冒充网速。
   - 视频产品第二轮增量调研。只读，查至少三家官方资料，给出 4 至 6 个增量建议、现状差距、验收、成本优先级及直接链接。结果从该线程最终消息取回，独立抽核后归纳。
2. 先复核接口和并行文件边界，重点抽查 Player.tsx、PlayerTools.tsx、LibraryTools.tsx、e2e/mobile.spec.ts 是否互相覆盖。督促原线程补齐定向测试。检查批量任务不会挤掉在线播放的手选/进度，切换网络停止传输、空间不足不自动删除、单项失败继续，离线和拖动预览不泄漏媒体地址。未满足时用 thread send 返回原线程。
3. 等生产修改稳定后统一完成 typecheck、规则、定向和全量 Vitest，两端构建及 UI 回归。运行 .\node_modules\.bin\playwright.cmd test --config=.tmp/resume-pw.config.ts --project=mobile-chromium --workers=1 --grep "playback regression|offline cache|buffered|legacy Android WebView bundle|compact tablet playback|long mobile series|mobile details auto-start" 并包含新增测试。桌面 npm.cmd run test:e2e:fixture -- --workers=1 --grep "HLS fills the forward buffer|adds late lines|a viewer can choose another|a manual line choice|real HLS decoding completes|a fully buffered film|failed manual source" 及新增测试。涉及原生代码按项目约定做编译或说明实际环境阻塞。独立抽检、更新房间记忆、用中文报告成果及调研。

## 5. 关键约束与已排雷结论

- 按 AGENTS.md 与用户默认 grill-with-docs、grilling、domain-modeling 工作。用户已确认五项方案，不重复询问。全程不装工具、依赖，不升级，不提交或推送，不碰无关文件，不直接覆盖并行修改。当前交接因用户 78 次硬门禁触发。
- 保持合法授权的本机代理 MP4 限制。原来每文件 2 GiB、总计默认 8 GiB、最多 100 条、单项传输。不得持久化媒体 URL、凭证或代理令牌，不自动清理用户下载。缓存队列与在线播放预读是两个机制。
- Node 24，rg 不可用，使用 git grep。Playwright 期望 Chromium 1255，但现有 .tmp/resume-pw.config.ts 复用已安装 1234，可跑 Chromium；不要自动安装 WebKit 或其他工具。项目 E2E 仅在网络或 IPC 边界夹具，不能伪造视频 DOM 或直接替换内部业务。构建产物 out/ 与 dist-mobile/ 不并发覆盖。
- 当前群命令可用本机 CLI 读写群记忆，group post 以本机 CLI 身份被拒绝，已通过 delegate start --harness codex 创建四条独立工作线程。请按任务名称续接。搜索服务不可用时可用 curl.exe 直接核对可访问的官方帮助页。上轮已核对 Apple TV 下载、Plex 移动下载和 YouTube 精确拖动。
