import { extra } from '../copy.extra'
import type { AppNotice, MobilePlatform, UpdateDownloadProgress, UpdateResult } from '../shared/api'
import { getNativeConfigSync, nativeAction, proxyFetch, type NativeHostConfig, type ProxyFetchOptions, type ProxyFetchResult } from './native-bridge'

export const UPDATE_ROOT = 'https://104.233.232.238:8443/apex-app/pandatv/'
const ANDROID_APK = /^Panda-Android-(\d{1,6}\.\d{1,6}\.\d{1,6})\.apk$/
const IOS_IPA = /^Panda-iOS-(\d{1,6}\.\d{1,6}\.\d{1,6})(?:-unsigned)?\.ipa$/
const ASSET_DIGEST = /^[0-9a-f]{64}$/
const POLL_INTERVAL_MS = 150
const MAX_DOWNLOAD_POLL_MS = 10 * 60 * 1000
const MAX_POLL_ERRORS = 5
const MAX_ASSET_BYTES = 512 * 1024 * 1024
const MAX_APK_BYTES = 256 * 1024 * 1024

interface UpdateManifestFile {
  name?: string
  size?: number
  sha256?: string
  installManifest?: string
}

interface UpdateManifest {
  version?: string
  platform?: string
  bundleId?: string
  notes?: string
  files?: Record<string, UpdateManifestFile>
}

export interface MobileUpdateAsset {
  version: string
  name: string
  url: string
  size: number
  sha256?: string
  notes?: string
  releaseUrl: string
}

interface NativeUpdateStatus {
  status?: string
  phase?: UpdateDownloadProgress['phase']
  route?: number
  bytesPerSecond?: number
  name?: string
  transferred?: number
  total?: number
  error?: string
}

export interface MobileUpdaterDeps {
  getConfig?: () => NativeHostConfig
  fetchUpstream?: (url: string, options?: ProxyFetchOptions) => Promise<ProxyFetchResult>
  localFetch?: typeof fetch
  openUrl?: (url: string) => Promise<void>
  pollIntervalMs?: number
  sleep?: (ms: number) => Promise<void>
}

export interface MobileUpdaterController {
  checkUpdate: () => Promise<UpdateResult>
  downloadUpdate: (onProgress?: (progress: UpdateDownloadProgress) => void, route?: number) => Promise<boolean>
  stopUpdate: (discard: boolean) => Promise<void>
  installUpdate: (emitNotice?: (notice: AppNotice) => void) => Promise<void>
  openReleases: () => Promise<void>
}

export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map(n => Number.parseInt(n, 10) || 0)
  const pb = b.replace(/^v/i, '').split('.').map(n => Number.parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

export function matchMobileAssetVersion(name: string, platform: MobilePlatform): string | undefined {
  const pattern = platform === 'android' ? ANDROID_APK : IOS_IPA
  return name.match(pattern)?.[1]
}

function selectedPlatform(platform: MobilePlatform): 'android' | 'ios' {
  return platform === 'android' ? 'android' : 'ios'
}

function parseManifestAsset(data: UpdateManifest, platform: MobilePlatform): MobileUpdateAsset | undefined {
  const target = selectedPlatform(platform)
  const bundleId = target === 'android' ? 'app.panda.mobile' : 'app.panda.ios'
  if (!data || data.platform !== target || data.bundleId !== bundleId || typeof data.version !== 'string' ||
      !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(data.version)) return undefined
  if (typeof data.notes !== 'string' || !data.notes.trim()) return undefined
  const file = data.files?.[target]
  const maxBytes = target === 'android' ? MAX_APK_BYTES : MAX_ASSET_BYTES
  if (!file || typeof file.name !== 'string' || matchMobileAssetVersion(file.name, platform) !== data.version ||
      typeof file.size !== 'number' || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > maxBytes ||
      typeof file.sha256 !== 'string' || !ASSET_DIGEST.test(file.sha256)) return undefined
  const releaseUrl = UPDATE_ROOT + target + '/'
  const directory = releaseUrl + 'releases/' + data.version + '/'
  let url = directory + file.name
  if (target === 'ios' && file.installManifest === 'manifest.plist' && !file.name.endsWith('-unsigned.ipa')) {
    url = 'itms-services://?action=download-manifest&url=' + encodeURIComponent(directory + 'manifest.plist')
  }
  return {
    version: data.version, name: file.name, url, size: file.size, sha256: file.sha256,
    notes: data.notes.trim(), releaseUrl,
  }
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

export function createMobileUpdater(deps: MobileUpdaterDeps = {}): MobileUpdaterController {
  const getConfig = deps.getConfig ?? getNativeConfigSync
  const fetchUpstream = deps.fetchUpstream ?? proxyFetch
  const localFetch = deps.localFetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init))
  const openUrl = deps.openUrl ?? (async (url: string) => { await nativeAction('open-url', { url }) })
  const pollIntervalMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS
  const sleep = deps.sleep ?? defaultSleep

  let active: AbortController | undefined
  let startRequest: Promise<Response> | undefined
  let pendingAsset: MobileUpdateAsset | undefined
  let latestReleaseUrl: string | undefined

  const checkUpdate = async (): Promise<UpdateResult> => {
    if (active) throw new Error(extra.updateFailed)
    pendingAsset = undefined
    latestReleaseUrl = undefined
    const cfg = getConfig()
    const target = selectedPlatform(cfg.platform)
    const manifestUrl = UPDATE_ROOT + target + '/latest.json'
    let latest: MobileUpdateAsset | undefined
    try {
      const response = await fetchUpstream(manifestUrl, { timeoutMs: 8500, publicOnly: true, followRedirects: false })
      if (response.status < 200 || response.status >= 300 || response.url !== manifestUrl) {
        throw new Error('Update manifest request failed')
      }
      latest = parseManifestAsset(JSON.parse(response.text) as UpdateManifest, cfg.platform)
    } catch {
      throw new Error(extra.updateFailed)
    }

    if (!latest) return { status: 'unpublished' }

    latestReleaseUrl = latest.releaseUrl
    if (compareVersions(latest.version, cfg.version) > 0) {
      pendingAsset = latest
      return {
        status: 'available', version: latest.version, canOpenReleases: true, canDownload: true,
        size: latest.size, notes: latest.notes, external: target === 'ios',
        // 共用界面会给复制的 APK 链接拼接 GitHub 镜像前缀，直连地址仅交给原生下载器。
        url: target === 'ios' ? latest.url : undefined,
      }
    }

    return { status: 'current', version: cfg.version, canOpenReleases: true }
  }

  const download = async (signal: AbortSignal, onProgress?: (progress: UpdateDownloadProgress) => void, route?: number): Promise<boolean> => {
    const cfg = getConfig()
    const asset = pendingAsset
    if (!asset) return false

    if (cfg.platform !== 'android') {
      // 独立清单由系统处理 OTA 或外部下载，即使新版壳支持 IPA 传输也不进入镜像下载器。
      await openUrl(asset.url)
      return false
    }

    if (!asset.sha256 || !cfg.token) {
      throw new Error(extra.updateDownloadFailed)
    }

    startRequest = localFetch(`${cfg.origin}/__panda/update/download`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Panda-Token': cfg.token,
      },
      body: JSON.stringify({
        name: asset.name,
        url: asset.url,
        size: asset.size,
        sha256: asset.sha256,
        route,
      }),
    })
    const startRes = await startRequest
    if (signal.aborted) return false
    if (!startRes.ok) throw new Error(extra.updateDownloadFailed)

    const initial = (await startRes.json()) as NativeUpdateStatus
    const emitProgress = (snapshot: NativeUpdateStatus) => {
      const total = typeof snapshot.total === 'number' && snapshot.total > 0 ? snapshot.total : asset.size
      const transferred = typeof snapshot.transferred === 'number' && snapshot.transferred >= 0 ? Math.min(snapshot.transferred, total) : 0
      onProgress?.({ transferred, total, phase: snapshot.phase, route: snapshot.route, bytesPerSecond: snapshot.bytesPerSecond })
    }

    if (initial.status === 'ready') {
      emitProgress({ transferred: asset.size, total: asset.size })
      return true
    }
    if (initial.status === 'error') {
      throw new Error(extra.updateDownloadFailed)
    }
    emitProgress(initial)

    let deadline = Date.now() + MAX_DOWNLOAD_POLL_MS
    let lastTransferred = initial.transferred ?? -1
    let lastPhase = initial.phase
    let consecutiveErrors = 0

    while (Date.now() < deadline) {
      await sleep(pollIntervalMs)
      if (signal.aborted) return false
      let snapshot: NativeUpdateStatus
      try {
        const res = await localFetch(`${cfg.origin}/__panda/update/status`, {
          headers: { 'X-Panda-Token': cfg.token },
          cache: 'no-store',
        })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        snapshot = (await res.json()) as NativeUpdateStatus
        consecutiveErrors = 0
      } catch {
        consecutiveErrors += 1
        if (consecutiveErrors >= MAX_POLL_ERRORS) throw new Error(extra.updateDownloadFailed)
        continue
      }

      if (signal.aborted) return false
      if (snapshot.name && snapshot.name !== asset.name) throw new Error(extra.updateDownloadFailed)
      if (snapshot.status === 'ready') {
        emitProgress({ transferred: asset.size, total: asset.size })
        return true
      }
      if (snapshot.status === 'error' || snapshot.status === 'idle') {
        throw new Error(extra.updateDownloadFailed)
      }
      const transferred = snapshot.transferred ?? 0
      if (transferred !== lastTransferred || snapshot.phase !== lastPhase) {
        deadline = Date.now() + MAX_DOWNLOAD_POLL_MS
        lastPhase = snapshot.phase
        lastTransferred = transferred
        emitProgress(snapshot)
      }
    }

    throw new Error(extra.updateDownloadFailed)
  }

  const downloadUpdate = async (onProgress?: (progress: UpdateDownloadProgress) => void, route?: number) => {
    if (active) throw new Error(extra.updateDownloadFailed)
    const controller = new AbortController()
    active = controller
    try {
      const ready = await download(controller.signal, onProgress, route)
      return !controller.signal.aborted && ready
    } catch (error) {
      if (controller.signal.aborted) return false
      throw error
    } finally {
      active = undefined
      startRequest = undefined
    }
  }

  const stopUpdate = async (discard: boolean) => {
    const cfg = getConfig()
    const asset = pendingAsset
    if (!asset || !cfg.token || cfg.platform !== 'android') return
    await startRequest?.catch(() => {})
    const response = await localFetch(`${cfg.origin}/__panda/update/${discard ? 'cancel' : 'pause'}`, {
      method: 'POST', headers: { 'X-Panda-Token': cfg.token },
    })
    if (!response.ok) throw new Error(extra.updateDownloadFailed)
    active?.abort()
  }

  const installUpdate = async (emitNotice?: (notice: AppNotice) => void): Promise<void> => {
    const cfg = getConfig()
    if (cfg.platform !== 'android') {
      if (pendingAsset?.url) await openUrl(pendingAsset.url)
      return
    }
    if (!cfg.token) throw new Error(extra.updateInstallFailed)

    const res = await localFetch(`${cfg.origin}/__panda/update/install`, {
      method: 'POST',
      headers: {
        'X-Panda-Token': cfg.token,
      },
    })
    let body: { status?: string } = {}
    try {
      body = (await res.json()) as { status?: string }
    } catch {
      /* ignore */
    }
    if (res.ok && body.status === 'launched') return
    if (res.ok && body.status === 'permission') {
      emitNotice?.({ code: 'UPDATE_INSTALL_PERMISSION', message: extra.updateInstallPermissionHint })
      return
    }
    throw new Error(extra.updateInstallFailed)
  }

  const openReleases = async (): Promise<void> => {
    await openUrl(latestReleaseUrl ?? (UPDATE_ROOT + selectedPlatform(getConfig().platform) + "/"))
  }

  return { checkUpdate, downloadUpdate, stopUpdate, installUpdate, openReleases }
}
