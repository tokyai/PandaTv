package app.panda.mobile

import android.app.Activity
import android.app.ActivityManager
import android.content.ClipData
import android.content.res.Configuration
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.ApplicationInfo
import android.graphics.Color
import android.graphics.Point
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.provider.Settings
import android.util.DisplayMetrics
import android.view.Gravity
import android.view.OrientationEventListener
import android.view.View
import android.view.WindowManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.ValueCallback
import android.widget.Button
import android.widget.FrameLayout
import android.widget.Toast
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.io.File
import java.net.Inet4Address
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

internal fun isTabletSize(shortSidePx: Int, densityDpi: Int, stableDensityDpi: Int): Boolean {
    val density = if (stableDensityDpi > 0) minOf(densityDpi, stableDensityDpi) else densityDpi
    return density > 0 && shortSidePx * DisplayMetrics.DENSITY_DEFAULT >= 600 * density
}

internal class RendererRecovery {
    private var lastRestartMs: Long? = null

    fun allowAutomaticRestart(nowMs: Long): Boolean {
        val previous = lastRestartMs
        if (previous != null && nowMs - previous < 60_000L) return false
        lastRestartMs = nowMs
        return true
    }
}

class MainActivity : Activity() {
    private lateinit var rootLayout: FrameLayout
    private var webView: WebView? = null
    private val rendererRecovery = RendererRecovery()
    private var proxyServer: LocalProxyServer? = null
    private var mobileUpdater: MobileUpdater? = null
    private var pendingInstallApk: File? = null
    private var customView: View? = null
    private var customViewCallback: WebChromeClient.CustomViewCallback? = null
    private var webFullscreen = false
    private var showStatus = false
    private var showNavigation = false
    private var autoPip = false
    private val supportsPip get() = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
        packageManager.hasSystemFeature(android.content.pm.PackageManager.FEATURE_PICTURE_IN_PICTURE)
    private var webFullscreenLocked = false
    private var orientationBeforeFullscreen: Int? = null
    private val tablet by lazy { hasTabletDisplay() }
    private var statusColorBeforeFullscreen = Color.TRANSPARENT
    private var navigationColorBeforeFullscreen = Color.TRANSPARENT
    private var statusContrastBeforeFullscreen = false
    private var navigationContrastBeforeFullscreen = false
    // Display rotation stalls the video surface on older phones and on Huawei
    // WebView 114 even with ample memory. Keep the portrait window on these phones.
    private enum class PlayerRotation { SYSTEM, INSTANT, ANIMATED }
    private val playerRotation by lazy {
        if (tablet) return@lazy PlayerRotation.SYSTEM
        val memory = getSystemService(ActivityManager::class.java)
        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.Q ||
            memory?.isLowRamDevice == true || (memory != null && memory.memoryClass <= 128)
        ) return@lazy PlayerRotation.INSTANT
        val provider = WebView.getCurrentWebViewPackage()
        if (provider?.packageName == "com.huawei.webview" && provider.versionName?.startsWith("114.") == true) {
            PlayerRotation.ANIMATED
        } else PlayerRotation.SYSTEM
    }
    private val rotatePlayerInPage get() = playerRotation != PlayerRotation.SYSTEM
    private var reverseLandscape = false
    private val playerSensor by lazy {
        object : OrientationEventListener(this) {
            override fun onOrientationChanged(orientation: Int) {
                if (!webFullscreen || webFullscreenLocked || customView != null) return
                when (orientation) {
                    in 60..120 -> setReverseLandscape(true)
                    in 240..300 -> setReverseLandscape(false)
                }
            }
        }
    }
    private var lastInsetsCss: String = ""
    private var backInvokedCallback: Any? = null
    private var backInFlight: Boolean = false
    private var lastBackExitPromptMs: Long = 0L
    private var exitToast: Toast? = null
    private var cloudLoginDialog: CloudDriveLoginDialog? = null
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WebView.setWebContentsDebuggingEnabled(applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0)
        configureEdgeToEdge()
        if (!tablet) {
            requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        }

        rootLayout = FrameLayout(this).apply {
            setBackgroundColor(getColor(R.color.ink_950))
        }
        setContentView(rootLayout)

        val storageDir = File(filesDir, "panda-storage")
        val updatesDir = File(cacheDir, "updates")
        val versionName = readAppVersion()
        val abi = Build.SUPPORTED_ABIS.firstOrNull() ?: "arm64-v8a"
        val updater = MobileUpdater(updatesDir = updatesDir, appVersion = versionName)
        mobileUpdater = updater
        val server = LocalProxyServer(
            staticAssetProvider = { relPath -> readWebAsset(relPath) },
            storageRoot = storageDir,
            appVersion = versionName,
            arch = abi,
            onNativeAction = { action -> runOnUiThread { handleNativeAction(action) } },
            updater = updater,
            onInstallApk = { apk -> requestInstallApkSync(apk) },
            context = applicationContext,
            tablet = tablet,
            rotatePlayerInPage = rotatePlayerInPage,
            animatePlayerRotation = playerRotation == PlayerRotation.ANIMATED,
            supportsPip = supportsPip,
        )
        val dlna = Dlna()
        server.casting = MobileCasting({ discoverReceivers(dlna) }, dlna, server::prepareCast)
        server.start()
        proxyServer = server

        ViewCompat.setOnApplyWindowInsetsListener(rootLayout) { _, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            val density = resources.displayMetrics.density.coerceAtLeast(1f)
            val top = (if (reverseLandscape) bars.bottom else bars.top) / density
            val bottom = (if (reverseLandscape) bars.top else bars.bottom) / density
            val left = (if (reverseLandscape) bars.right else bars.left) / density
            val right = (if (reverseLandscape) bars.left else bars.right) / density
            // 同时提供状态栏展开时的高度，让播放器能在系统动画之前排好按钮。
            val statusTop = insets.getInsetsIgnoringVisibility(WindowInsetsCompat.Type.statusBars()).top / density
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom / density
            val landscape = resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
            val insetsCss = String.format(
                Locale.US,
                "(function(apply){" +
                    "if(window.__pandaApplyInsets)window.__pandaApplyInsets($landscape,apply);" +
                    "else apply();" +
                    "})(function(){if(document.documentElement){" +
                    "document.documentElement.style.setProperty('--android-sat','%.1fpx');" +
                    "document.documentElement.style.setProperty('--android-sab','%.1fpx');" +
                    "document.documentElement.style.setProperty('--android-sal','%.1fpx');" +
                    "document.documentElement.style.setProperty('--android-sar','%.1fpx');" +
                    "document.documentElement.style.setProperty('--android-status-top','%.1fpx');" +
                    "document.documentElement.style.setProperty('--android-ime','%.1fpx');" +
                    "}})",
                top,
                bottom,
                left,
                right,
                statusTop,
                ime,
            )
            if (insetsCss != lastInsetsCss) {
                lastInsetsCss = insetsCss
                evaluateJavascript(insetsCss, null)
            }
            insets
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val callback = OnBackInvokedCallback { handleBackNavigation() }
            backInvokedCallback = callback
            onBackInvokedDispatcher.registerOnBackInvokedCallback(
                OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                callback,
            )
        }

        loadHome(server)
    }

    private fun loadHome(server: LocalProxyServer) {
        val page = createWebView(server)
        webView = page
        rootLayout.addView(page, FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
        page.loadUrl("${server.origin}/index.html")
    }

    private fun removePage(page: WebView) {
        webView = null
        rootLayout.removeView(page)
        page.destroy()
    }

    private fun recoverPage(page: WebView, server: LocalProxyServer) {
        if (page !== webView) return
        // A terminated renderer cannot run the player's pagehide cleanup.
        server.casting?.resetForRenderer()
        // The old renderer cannot accept JS, custom view or chooser callbacks.
        fileChooserCallback = null
        customViewCallback = null
        customView?.let { rootLayout.removeView(it) }
        customView = null
        backInFlight = false
        lastBackExitPromptMs = 0L
        webFullscreen = false
        webFullscreenLocked = false
        // 渲染进程退出时收不到播放器的清理事件，避免新页面继承常亮、亮度和自动小窗。
        autoPip = false
        showStatus = false
        showNavigation = false
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        window.attributes = window.attributes.apply { screenBrightness = -1f }
        removePage(page)
        if (isFinishing || isDestroyed) return
        updateFullscreenMode()
        if (rendererRecovery.allowAutomaticRestart(SystemClock.elapsedRealtime())) {
            loadHome(server)
            return
        }
        val retry = Button(this).apply {
            setText(R.string.reload_page)
            setOnClickListener {
                rootLayout.removeView(this)
                loadHome(server)
            }
        }
        rootLayout.addView(retry, FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.CENTER,
        ))
    }

    override fun onResume() {
        super.onResume()
        if (rotatePlayerInPage && webFullscreen && !webFullscreenLocked && customView == null) playerSensor.enable()
        val pending = pendingInstallApk
        val updater = mobileUpdater
        if (pending != null && updater != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && packageManager.canRequestPackageInstalls()) {
            pendingInstallApk = null
            Thread({
                try {
                    val verified = updater.verifiedReadyFile()
                    if (verified != null && verified.canonicalPath == pending.canonicalPath) {
                        runOnUiThread {
                            if (!isFinishing && !isDestroyed) {
                                launchSystemInstaller(verified)
                            }
                        }
                    }
                } catch (_: Exception) {
                    // A stale update file must never terminate the app.
                }
            }, "panda-install-resume").apply {
                isDaemon = true
                start()
            }
        }
    }

    override fun onPause() {
        if (rotatePlayerInPage && webFullscreen) playerSensor.disable()
        super.onPause()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && (webFullscreen || customView != null)) updateSystemBars()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (webFullscreenLocked && !rotatePlayerInPage) updateFullscreenOrientation(newConfig.orientation)
        if (webFullscreen || customView != null) updateSystemBars()
    }

    override fun onDestroy() {
        fileChooserCallback?.onReceiveValue(null)
        fileChooserCallback = null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            (backInvokedCallback as? OnBackInvokedCallback)?.let {
                onBackInvokedDispatcher.unregisterOnBackInvokedCallback(it)
            }
            backInvokedCallback = null
        }
        exitToast?.cancel()
        exitToast = null
        pendingInstallApk = null
        cloudLoginDialog?.dismiss()
        cloudLoginDialog = null
        proxyServer?.stop()
        proxyServer = null
        mobileUpdater = null
        webView?.let(::removePage)
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        handleBackNavigation()
    }

    private fun handleBackNavigation() {
        if (isFinishing || isDestroyed) return
        cloudLoginDialog?.takeIf { it.isShowing }?.let { it.onBackPressed(); return }
        if (customView != null) {
            lastBackExitPromptMs = 0L
            hideCustomView()
            return
        }
        val page = webView
        if (page == null) {
            confirmBackExit()
            return
        }
        if (backInFlight) return
        backInFlight = true
        try {
            page.evaluateJavascript(
                """
                (function() {
                    try {
                        var result = null;
                        if (typeof window.__pandaHandleBack === 'function') {
                            result = window.__pandaHandleBack();
                            if (result === 'handled') return result;
                        }
                        if ($webFullscreenLocked) return 'handled';
                        if (result === 'back' || result === 'exit') return result;
                        var hash = location.hash;
                        if (hash && hash !== '#/' && hash !== '#') {
                            history.back();
                            return 'back';
                        }
                    } catch (e) {}
                    return 'exit';
                })()
                """.trimIndent(),
            ) { result ->
                if (page !== webView) return@evaluateJavascript
                backInFlight = false
                if (isFinishing || isDestroyed) return@evaluateJavascript
                if (result == "\"handled\"" || result == "\"back\"") {
                    lastBackExitPromptMs = 0L
                    return@evaluateJavascript
                }
                confirmBackExit()
            }
        } catch (_: Exception) {
            backInFlight = false
            confirmBackExit()
        }
    }

    private fun confirmBackExit() {
        if (webFullscreenLocked) return
        val now = SystemClock.elapsedRealtime()
        if (now - lastBackExitPromptMs <= BACK_EXIT_WINDOW_MS) {
            exitToast?.cancel()
            exitToast = null
            finish()
            return
        }
        lastBackExitPromptMs = now
        exitToast?.cancel()
        exitToast = Toast.makeText(this, "再按一次返回退出", Toast.LENGTH_SHORT).also { it.show() }
    }

    private fun evaluateJavascript(script: String, callback: ((String?) -> Unit)?) {
        try {
            if (isFinishing || isDestroyed) return
            webView?.evaluateJavascript(script) { value -> callback?.invoke(value) }
        } catch (_: Exception) {
            // The WebView can be torn down between the check and the call.
        }
    }

    @Suppress("DEPRECATION")
    private fun hasTabletDisplay(): Boolean {
        if (resources.configuration.smallestScreenWidthDp >= 600) return true
        // A narrow launch window or increased display size can report sw < 600 on a tablet.
        val shortSide = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val bounds = windowManager.maximumWindowMetrics.bounds
            minOf(bounds.width(), bounds.height())
        } else {
            val size = Point()
            windowManager.defaultDisplay.getRealSize(size)
            minOf(size.x, size.y)
        }
        return isTabletSize(shortSide, resources.displayMetrics.densityDpi, DisplayMetrics.DENSITY_DEVICE_STABLE)
    }

    @Suppress("DEPRECATION")
    private fun discoverReceivers(dlna: Dlna): List<DlnaDevice> {
        val connectivity = getSystemService(ConnectivityManager::class.java) ?: return emptyList()
        val links = connectivity.allNetworks.flatMap { network ->
            val capabilities = connectivity.getNetworkCapabilities(network) ?: return@flatMap emptyList()
            if (!capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
                !capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) return@flatMap emptyList()
            connectivity.getLinkProperties(network)?.linkAddresses.orEmpty().mapNotNull { link ->
                (link.address as? Inet4Address)?.let { CastLink(it, link.prefixLength, network.socketFactory, network::bindSocket) }
            }
        }.distinctBy { it.address }
        if (links.isEmpty()) return emptyList()
        val lock = applicationContext.getSystemService(WifiManager::class.java)?.createMulticastLock("panda-cast")
        lock?.acquire()
        return try {
            links.flatMap { link -> runCatching { dlna.discover(link) }.getOrDefault(emptyList()) }.distinctBy { it.id }
        } finally {
            lock?.release()
        }
    }

    private fun configureEdgeToEdge() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        if (!tablet) {
            window.attributes = window.attributes.apply {
                rotationAnimation = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    WindowManager.LayoutParams.ROTATION_ANIMATION_SEAMLESS
                } else {
                    WindowManager.LayoutParams.ROTATION_ANIMATION_JUMPCUT
                }
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = false
        controller.isAppearanceLightNavigationBars = false
    }

    private fun createWebView(server: LocalProxyServer): WebView = WebView(this).apply {
        setBackgroundColor(getColor(R.color.ink_950))
        overScrollMode = View.OVER_SCROLL_NEVER
        settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            allowFileAccess = false
            allowContentAccess = false
            builtInZoomControls = false
            displayZoomControls = false
            useWideViewPort = true
            loadWithOverviewMode = true
            textZoom = 100
        }
        webViewClient = object : WebViewClient() {
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                recoverPage(view, server)
                return true
            }

            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val uri = request?.url ?: return false
                val host = uri.host ?: ""
                if (host == "127.0.0.1" || host == "localhost") return false
                val scheme = uri.scheme?.lowercase(Locale.US) ?: ""
                if (scheme == "http" || scheme == "https") {
                    openExternalUrl(uri.toString())
                    return true
                }
                return false
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                if (view === this@MainActivity.webView && lastInsetsCss.isNotEmpty()) {
                    this@MainActivity.evaluateJavascript(lastInsetsCss, null)
                }
            }
        }
        webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?,
            ): Boolean {
                if (filePathCallback == null) return false
                fileChooserCallback?.onReceiveValue(null)
                fileChooserCallback = filePathCallback
                // WebView 可能把扩展名转换成 MIME 类型，也可能直接传递扩展名。
                val accepts = fileChooserParams?.acceptTypes?.joinToString(",").orEmpty().lowercase()
                val subtitles = listOf("subrip", "srt", "vtt", "ssa", ".ass", "x-ass").any { accepts.contains(it) }
                val title = if (subtitles) "选择字幕文件" else "选择文件"
                val picker = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    // 未识别的字幕扩展名可能只传 */*，交给网页按内容校验。
                    if (accepts.contains("javascript") || accepts.contains(".js")) {
                        putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("text/javascript", "application/javascript",
                            "application/x-javascript", "text/plain", "application/octet-stream"))
                    }
                }
                return try {
                    startActivityForResult(Intent.createChooser(picker, title), FILE_CHOOSER_REQUEST)
                    true
                } catch (_: Exception) {
                    fileChooserCallback = null
                    filePathCallback.onReceiveValue(null)
                    false
                }
            }

            override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
                if (view == null) return
                customView?.let { rootLayout.removeView(it) }
                customView = view
                customViewCallback = callback
                rootLayout.addView(
                    view,
                    FrameLayout.LayoutParams(
                        FrameLayout.LayoutParams.MATCH_PARENT,
                        FrameLayout.LayoutParams.MATCH_PARENT,
                    ),
                )
                updateFullscreenMode()
            }

            override fun onHideCustomView() = hideCustomView()
        }
    }

    @Deprecated("Deprecated in Java")
    @Suppress("DEPRECATION")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != FILE_CHOOSER_REQUEST) return
        val callback = fileChooserCallback
        fileChooserCallback = null
        val uri = if (resultCode == RESULT_OK) data?.data ?: data?.clipData?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.uri else null
        callback?.onReceiveValue(uri?.let { arrayOf(it) })
    }

    private fun hideCustomView() {
        val view = customView ?: return
        val callback = customViewCallback
        customView = null
        customViewCallback = null
        rootLayout.removeView(view)
        updateFullscreenMode()
        callback?.onCustomViewHidden()
    }

    private fun handleNativeAction(action: NativeAction) {
        when (action.name) {
            "history-transfer" -> {
                val id = action.payload.get("id")?.asString ?: return
                if (id.matches(Regex("[0-9a-f-]{36}"))) {
                    evaluateJavascript("window.__pandaHistory && window.__pandaHistory('$id')", null)
                }
            }
            "cloud-login" -> {
                val provider = app.panda.tv.tvbox.CloudDriveProvider.fromId(action.payload.get("provider")?.asString) ?: return
                cloudLoginDialog?.dismiss()
                cloudLoginDialog = CloudDriveLoginDialog(this, provider, onClosed = { dialog ->
                    if (cloudLoginDialog === dialog) cloudLoginDialog = null
                }) { credential ->
                    checkNotNull(proxyServer) { "网盘服务不可用" }.saveCloudLogin(action.payload, credential)
                }.also { it.show() }
            }
            "presentation" -> {
                // 常亮只覆盖正在播放的本机画面，退出播放时恢复系统亮度。
                val playing = action.payload.get("playing")?.asBoolean == true
                if (playing) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                autoPip = playing && action.payload.get("autoPip")?.asBoolean == true
                showStatus = action.payload.get("status")?.asBoolean == true
                showNavigation = action.payload.get("navigation")?.asBoolean == true
                val brightness = action.payload.get("brightness")?.asFloat ?: -1f
                if (brightness == -1f || brightness in 0.01f..1f) {
                    window.attributes = window.attributes.apply { screenBrightness = brightness }
                }
                if (webFullscreen) updateSystemBars()
            }
            "pip" -> enterPlayerPip()
            "fullscreen" -> {
                webFullscreen = action.payload.get("enabled")?.asBoolean ?: false
                webFullscreenLocked = webFullscreen && action.payload.get("locked")?.asBoolean == true
                updateFullscreenMode()
            }
            "open-url" -> {
                val url = action.payload.get("url")?.asString ?: return
                if (LocalProxyServer.isHttpUrl(url)) {
                    openExternalUrl(url)
                }
            }
        }
    }

    private fun updateFullscreenOrientation(orientation: Int) {
        // The lock can arrive while the phone still shows the CSS-rotated portrait view.
        val target = if (webFullscreenLocked && orientation == Configuration.ORIENTATION_LANDSCAPE) {
            ActivityInfo.SCREEN_ORIENTATION_LOCKED
        } else {
            ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        }
        if (requestedOrientation != target) requestedOrientation = target
    }

    private fun setReverseLandscape(reverse: Boolean) {
        if (reverseLandscape == reverse) return
        reverseLandscape = reverse
        // Keep logical touch coordinates and cutout insets in the same space.
        webView?.rotation = if (reverse) 180f else 0f
        rootLayout.requestApplyInsets()
    }

    private fun updateFullscreenMode() {
        val enabled = webFullscreen || customView != null
        val previousOrientation = orientationBeforeFullscreen
        val local = rotatePlayerInPage && webFullscreen && customView == null
        if (rotatePlayerInPage) {
            if (local && !webFullscreenLocked) playerSensor.enable() else playerSensor.disable()
            if (!local) setReverseLandscape(false)
        }
        if (enabled) {
            if (previousOrientation == null) orientationBeforeFullscreen = requestedOrientation
            if (!local) updateFullscreenOrientation(resources.configuration.orientation)
            else if (requestedOrientation != ActivityInfo.SCREEN_ORIENTATION_PORTRAIT) {
                requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
            }
        }
        if (enabled == (previousOrientation != null)) return

        // 只在进出全屏时切换背景，转屏、锁屏和控制栏显隐都不覆盖原来的窗口设置。
        updateSystemBarBackgrounds(enabled)
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        if (enabled) {
            updateSystemBars(controller)
        } else if (previousOrientation != null) {
            orientationBeforeFullscreen = null
            if (requestedOrientation != previousOrientation) requestedOrientation = previousOrientation
            controller.show(WindowInsetsCompat.Type.systemBars())
        }
    }

    // 目标 SDK 34 的窗口仍由系统栏颜色决定视频能否透出来。
    @Suppress("DEPRECATION")
    private fun updateSystemBarBackgrounds(fullscreen: Boolean) {
        // 记录实际主题颜色，退出后让普通页面恢复原样。
        if (fullscreen) {
            statusColorBeforeFullscreen = window.statusBarColor
            navigationColorBeforeFullscreen = window.navigationBarColor
        }
        window.statusBarColor = if (fullscreen) Color.TRANSPARENT else statusColorBeforeFullscreen
        window.navigationBarColor = if (fullscreen) Color.TRANSPARENT else navigationColorBeforeFullscreen

        // Android 10 起可能自动给透明栏加深色底，尤其是三键导航。
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
        if (fullscreen) {
            statusContrastBeforeFullscreen = window.isStatusBarContrastEnforced
            navigationContrastBeforeFullscreen = window.isNavigationBarContrastEnforced
        }
        window.isStatusBarContrastEnforced = !fullscreen && statusContrastBeforeFullscreen
        window.isNavigationBarContrastEnforced = !fullscreen && navigationContrastBeforeFullscreen
    }

    // 退出到桌面时只由正在播放且选择自动小窗的播放器触发。
    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (autoPip) enterPlayerPip()
    }

    private fun enterPlayerPip() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || !supportsPip || isInPictureInPictureMode) return
        val params = android.app.PictureInPictureParams.Builder()
            .setAspectRatio(android.util.Rational(16, 9))
            .build()
        val entered = try { enterPictureInPictureMode(params) } catch (_: IllegalStateException) { false }
        if (!entered) Toast.makeText(this, "请在系统设置中允许画中画", Toast.LENGTH_SHORT).show()
    }

    // 同一个 WebView 切换显示模式，不重新加载媒体。
    override fun onPictureInPictureModeChanged(inPip: Boolean, newConfig: Configuration) {
        super.onPictureInPictureModeChanged(inPip, newConfig)
        evaluateJavascript("document.documentElement.toggleAttribute('data-system-pip', $inPip)", null)
        if (!inPip && webFullscreen) updateSystemBars()
    }

    private fun updateSystemBars(controller: WindowInsetsControllerCompat = WindowInsetsControllerCompat(window, window.decorView)) {
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        // 页面自行旋转时，系统栏在物理竖屏侧边，改由播放器绘制信息。
        val nativeRotation = !rotatePlayerInPage && webFullscreen
        if (nativeRotation && showStatus) controller.show(WindowInsetsCompat.Type.statusBars())
        else controller.hide(WindowInsetsCompat.Type.statusBars())
        if (nativeRotation && showNavigation) controller.show(WindowInsetsCompat.Type.navigationBars())
        else controller.hide(WindowInsetsCompat.Type.navigationBars())
    }

    private fun openExternalUrl(url: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        } catch (_: Exception) {
            // No browser installed
        }
    }

    private fun requestInstallApkSync(apk: File): String {
        if (isFinishing || isDestroyed) return "failed"
        val result = AtomicReference("failed")
        val latch = CountDownLatch(1)
        runOnUiThread {
            try {
                result.set(installApkOnMainThread(apk))
            } finally {
                latch.countDown()
            }
        }
        latch.await(5, TimeUnit.SECONDS)
        return result.get()
    }

    private fun installApkOnMainThread(apk: File): String {
        if (!apk.isFile) return "failed"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
            pendingInstallApk = apk
            val opened = try {
                val intent = Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:$packageName"),
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                startActivity(intent)
                true
            } catch (_: Exception) {
                false
            }
            if (opened) return "permission"
            pendingInstallApk = null
        }
        return if (launchSystemInstaller(apk)) "launched" else "failed"
    }

    private fun launchSystemInstaller(apk: File): Boolean = try {
        val uri = FileProvider.getUriForFile(this, "$packageName.updates", apk)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            clipData = ClipData.newRawUri(apk.name, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        startActivity(intent)
        true
    } catch (_: Exception) {
        false
    }

    private fun readWebAsset(relPath: String): ByteArray? = try {
        assets.open("web/$relPath").use { it.readBytes() }
    } catch (_: Exception) {
        null
    }

    private fun readAppVersion(): String = try {
        @Suppress("DEPRECATION")
        packageManager.getPackageInfo(packageName, 0).versionName ?: "1.2.3"
    } catch (_: Exception) {
        "1.2.3"
    }

    companion object {
        private const val BACK_EXIT_WINDOW_MS = 2000L
        private const val FILE_CHOOSER_REQUEST = 4107
    }
}
