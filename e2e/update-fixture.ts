import { expect, type Page } from '@playwright/test'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { t } from '../src/contract/copy'
import { extra } from '../src/copy.extra'
import { UPDATE_ROOT } from '../src/mobile/updates'
import { mobileFixture } from './mobile-fixture'

export async function checkUpdateLayout(page: Page, base: string, profile: string, capture?: (file: string) => Promise<void>) {
  const apple = profile === 'iphone' || profile === 'ipad'
  const platform = apple ? profile === 'ipad' ? 'ipados' : 'ios' : 'android'
  const native = !!capture
  await mobileFixture(page, platform, base, native)
  const preview = process.env.PANDA_UPDATE_PREVIEW
  const snap = async (suffix = '') => {
    if (!preview) return
    const path = join(preview, profile + suffix + '.png')
    await page.evaluate(() => document.fonts.ready)
    await page.waitForTimeout(320)
    if (capture) await capture(path)
    else await page.screenshot({ path })
  }
  const target = apple ? 'ios' : 'android'
  const name = apple ? 'Panda-iOS-1.3.0.ipa' : 'Panda-Android-1.3.0.apk'
  const directory = UPDATE_ROOT + target + '/releases/1.3.0/'
  const total = (apple ? 6 : 8) * 1048576
  const sha = createHash('sha256').update(Buffer.alloc(total)).digest('hex')
  let checks = 0
  let transferred = 0
  let active = false
  let opened = ''
  const offsets: number[] = []
  if (apple) {
    await page.route(base + '/__panda/config.json', route => route.fulfill({
      json: { platform, origin: base, version: '1.2.21', token: 'test-token', ipaTransfer: true, arch: 'arm64' },
    }))
    await page.route(base + '/__panda/native/open-url', route => {
      opened = route.request().postDataJSON().url
      return route.fulfill({ status: 204 })
    })
  }
  await page.route(base + '/__panda/fetch', route => {
    const { url } = route.request().postDataJSON()
    if (url !== UPDATE_ROOT + target + '/latest.json') return route.fallback()
    checks++
    return route.fulfill({ json: {
      platform: target, bundleId: apple ? 'app.panda.ios' : 'app.panda.mobile',
      version: '1.3.0', notes: '优化播放流畅度，支持断点续传。',
      files: { [target]: { name, size: total, sha256: sha, installManifest: apple ? 'manifest.plist' : undefined } },
    } })
  })
  await page.route(base + '/__panda/update/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.pathname.endsWith('/download')) {
      expect(request.postDataJSON().url).toBe(directory + name)
      offsets.push(transferred)
      active = true
    } else if (url.pathname.endsWith('/pause')) active = false
    else if (url.pathname.endsWith('/cancel')) { active = false; transferred = 0 }
    else if (active) transferred = Math.min(total, transferred + 262144)
    return route.fulfill({ json: { name, total, transferred, phase: 'downloading', route: 0, bytesPerSecond: 1650000,
      status: transferred === total ? 'ready' : active ? 'downloading' : 'idle' } })
  })
  await page.goto(base + '/index.html?qa=1#/settings')
  await page.getByRole('button', { name: t.settings.checkUpdate }).click()
  // 启动时的版本提示也有 dialog 角色，设置页只操作包含更新说明的弹窗。
  const popup = page.getByRole('dialog').filter({ hasText: '断点续传' })
  await expect(popup).toContainText('断点续传')
  await expect(popup).toBeInViewport({ ratio: 0.99 })
  expect(checks).toBe(2) // 启动提示和手动检查各一次，显示提示不能再次请求清单。
  await snap('-available')
  await popup.getByRole('button', { name: apple ? extra.updateDownloadIpa : extra.updateDownload }).click()
  if (apple) {
    await expect.poll(() => opened).toBe('itms-services://?action=download-manifest&url=' + encodeURIComponent(directory + 'manifest.plist'))
    await expect(popup.getByRole('combobox', { name: '下载线路' })).toHaveCount(0)
    return
  }
  const percent = async () => Number(await popup.getByRole('progressbar').getAttribute('aria-valuenow'))
  await expect.poll(percent, { timeout: 10000 }).toBeGreaterThan(36)
  await snap()
  await popup.getByRole('button', { name: '暂停下载' }).click()
  await expect(popup.getByRole('status')).toHaveText('已暂停')
  await snap('-paused')
  if (!native && profile === 'web-phone') {
    await page.setViewportSize({ width: 320, height: 568 })
    await expect(popup).toBeInViewport({ ratio: .99 })
    await expect.poll(() => popup.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
    await expect(popup.getByRole('button', { name: '继续下载' })).toBeInViewport({ ratio: .99 })
  }
  await popup.getByRole('button', { name: '继续下载' }).click()
  await expect(popup.getByRole('status')).toContainText('正在下载')
  await popup.getByRole('combobox', { name: '下载线路' }).selectOption('3')
  await expect.poll(() => offsets.length).toBe(3)
  expect(offsets.at(-1)).toBeGreaterThanOrEqual(offsets[1]!)
  await popup.getByRole('button', { name: '取消下载' }).click()
  await expect(popup.getByRole('button', { name: extra.updateDownload })).toBeVisible()
  expect(transferred).toBe(0)
  expect(offsets.some(n => n > 0)).toBe(true)
}
