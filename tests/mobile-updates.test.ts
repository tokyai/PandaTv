import { describe, expect, it, vi } from 'vitest'
import { extra } from '../src/copy.extra'
import { compareVersions, createMobileUpdater, matchMobileAssetVersion, UPDATE_ROOT } from '../src/mobile/updates'
import type { NativeHostConfig, ProxyFetchResult } from '../src/mobile/native-bridge'
import { pagedEpisodeRanges } from '../src/renderer/episode-ranges'
import type { AppNotice, MobilePlatform, UpdateDownloadProgress } from '../src/shared/api'

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)

function jsonUpstream(data: unknown, url = UPDATE_ROOT + 'android/latest.json', status = 200): ProxyFetchResult {
  const text = JSON.stringify(data)
  return {
    status,
    url,
    headers: { 'content-type': 'application/json' },
    bytes: new TextEncoder().encode(text),
    text,
  }
}

function makeConfig(platform: MobilePlatform, version = '1.2.1'): NativeHostConfig {
  return {
    token: 'unit-test-token',
    platform,
    version,
    arch: 'arm64',
    origin: 'http://127.0.0.1:45678',
  }
}

describe('pagedEpisodeRanges', () => {
  it('splits 26 numbered episodes into 1-20 and 21-26', () => {
    expect(pagedEpisodeRanges(26, 20)).toEqual([
      { from: 1, to: 20, label: '1-20' },
      { from: 21, to: 26, label: '21-26' },
    ])
  })

  it('keeps single range when episode count fits on one page', () => {
    expect(pagedEpisodeRanges(12, 20)).toEqual([
      { from: 1, to: 12, label: '1-12' },
    ])
  })

  it('skips empty ranges when episodeNumbers are sparse', () => {
    expect(pagedEpisodeRanges(55, 20, [1, 2, 42, 43])).toEqual([
      { from: 1, to: 20, label: '1-20' },
      { from: 41, to: 55, label: '41-55' },
    ])
  })

  it('paginates named episodes in batches of 10', () => {
    expect(pagedEpisodeRanges(25, 10).map(r => r.label)).toEqual(['1-10', '11-20', '21-25'])
  })

  it('returns empty for non-positive inputs', () => {
    expect(pagedEpisodeRanges(0, 20)).toEqual([])
    expect(pagedEpisodeRanges(20, 0)).toEqual([])
  })
})

describe('mobile update helpers', () => {
  it('compares semantic versions numerically', () => {
    expect(compareVersions('1.2.10', '1.2.2')).toBeGreaterThan(0)
    expect(compareVersions('v1.2.2', '1.2.2')).toBe(0)
    expect(compareVersions('1.1.9', '1.2.0')).toBeLessThan(0)
  })

  it('matches platform-specific release artifact names', () => {
    expect(matchMobileAssetVersion('Panda-Android-1.2.2.apk', 'android')).toBe('1.2.2')
    expect(matchMobileAssetVersion('Panda-TV-1.2.2.apk', 'android')).toBeUndefined()
    expect(matchMobileAssetVersion('Panda-iOS-1.2.2-unsigned.ipa', 'ios')).toBe('1.2.2')
    expect(matchMobileAssetVersion('Panda-iOS-1.2.2-unsigned.ipa', 'ipados')).toBe('1.2.2')
    expect(matchMobileAssetVersion('Panda-iPad-1.1.3-unsigned.ipa', 'ipados')).toBeUndefined()
  })
})

describe('createMobileUpdater', () => {
  it('checks the hosted manifest, downloads the verified Android APK, and launches the installer', async () => {
    const manifestUrl = UPDATE_ROOT + 'android/latest.json'
    const fetchUpstream = vi.fn().mockResolvedValue(jsonUpstream({
      platform: 'android', bundleId: 'app.panda.mobile', version: '1.2.2', notes: '优化更新',
      files: { android: { name: 'Panda-Android-1.2.2.apk', size: 5000, sha256: SHA_A } },
    }, manifestUrl))
    const localFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/__panda/update/download')) {
        expect(JSON.parse(String(init?.body))).toEqual({
          name: 'Panda-Android-1.2.2.apk',
          url: UPDATE_ROOT + 'android/releases/1.2.2/Panda-Android-1.2.2.apk',
          size: 5000,
          sha256: SHA_A,
        })
        return new Response(JSON.stringify({ status: 'ready', transferred: 5000, total: 5000 }), { status: 200 })
      }
      if (String(input).endsWith('/__panda/update/install')) return new Response(JSON.stringify({ status: 'launched' }), { status: 200 })
      return new Response('Not Found', { status: 404 })
    }) as unknown as typeof fetch
    const updater = createMobileUpdater({
      getConfig: () => makeConfig('android', '1.2.1'), fetchUpstream, localFetch, sleep: async () => {},
    })
    expect(await updater.checkUpdate()).toEqual({ status: 'available', version: '1.2.2', canOpenReleases: true, canDownload: true })
    expect(fetchUpstream).toHaveBeenCalledWith(manifestUrl, { timeoutMs: 8500 })
    expect(await updater.downloadUpdate()).toBe(true)
    await updater.installUpdate()
  })

  it.each<MobilePlatform>(['ios', 'ipados'])('opens the hosted IPA on %s', async platform => {
    const manifestUrl = UPDATE_ROOT + 'ios/latest.json'
    const openUrl = vi.fn().mockResolvedValue(undefined)
    const updater = createMobileUpdater({
      getConfig: () => makeConfig(platform, '1.2.1'),
      fetchUpstream: vi.fn().mockResolvedValue(jsonUpstream({
        platform: 'ios', bundleId: 'app.panda.ios', version: '1.2.2', notes: '更新',
        files: { ios: { name: 'Panda-iOS-1.2.2-unsigned.ipa', size: 3000, sha256: SHA_B } },
      }, manifestUrl)),
      openUrl, sleep: async () => {},
    })
    await expect(updater.checkUpdate()).resolves.toMatchObject({ status: 'available', version: '1.2.2' })
    await expect(updater.downloadUpdate()).resolves.toBe(false)
    expect(openUrl).toHaveBeenCalledWith(UPDATE_ROOT + 'ios/releases/1.2.2/Panda-iOS-1.2.2-unsigned.ipa')
  })

  it('uses the iOS system installer only when a signed OTA manifest is published', async () => {
    const manifestUrl = UPDATE_ROOT + 'ios/latest.json'
    const openUrl = vi.fn().mockResolvedValue(undefined)
    const updater = createMobileUpdater({
      getConfig: () => makeConfig('ios', '1.2.1'),
      fetchUpstream: vi.fn().mockResolvedValue(jsonUpstream({
        platform: 'ios', bundleId: 'app.panda.ios', version: '1.2.2', notes: '更新',
        files: { ios: { name: 'Panda-iOS-1.2.2.ipa', size: 3000, sha256: SHA_B, installManifest: 'manifest.plist' } },
      }, manifestUrl)),
      openUrl, sleep: async () => {},
    })
    await updater.checkUpdate()
    await updater.downloadUpdate()
    expect(openUrl).toHaveBeenCalledWith(
      'itms-services://?action=download-manifest&url=' + encodeURIComponent(UPDATE_ROOT + 'ios/releases/1.2.2/manifest.plist'),
    )
  })

  it('rejects a mismatched manifest and reports network errors', async () => {
    const updater = createMobileUpdater({
      getConfig: () => makeConfig('android', '1.2.1'),
      fetchUpstream: vi.fn().mockResolvedValue(jsonUpstream({
        platform: 'android', bundleId: 'app.panda.mobile', version: '1.2.2', notes: '更新',
        files: { android: { name: 'Panda-Android-1.2.3.apk', size: 1000, sha256: SHA_A } },
      })),
      sleep: async () => {},
    })
    await expect(updater.checkUpdate()).resolves.toEqual({ status: 'unpublished' })
    const failing = createMobileUpdater({
      getConfig: () => makeConfig('android', '1.2.1'),
      fetchUpstream: vi.fn().mockRejectedValue(new Error('offline')),
    })
    await expect(failing.checkUpdate()).rejects.toThrow(extra.updateFailed)
  })
})
