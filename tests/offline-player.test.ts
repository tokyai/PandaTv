import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import type { OfflineItem } from '../src/shared/api'
import { offlineCache } from '../src/shared/offline'
import { offlinePosition, offlineSource, saveOfflinePosition } from '../src/renderer/OfflinePlayer'

const key = 'a'.repeat(32)
const other = 'b'.repeat(32)
const item: OfflineItem = { key, title: '本机视频', bytes: 1024, complete: true }
const base = 'http://127.0.0.1:12345'
const url = base + '/__panda/offline/fixture/' + key + '.mp4'

function cacheFixture(rows: OfflineItem[] = [item]) {
  const disk = { text: JSON.stringify(rows), port: 12345, writes: 0 }
  const files: Parameters<typeof offlineCache>[0] = {
    load: async () => disk.text,
    store: async text => { disk.text = text; disk.writes++ },
    allowed: address => address === 'local/fixture',
    url: id => 'http://127.0.0.1:' + disk.port + '/__panda/offline/fixture/' + id + '.mp4',
    append: async () => {},
    remove: async () => {},
  }
  return { disk, files, cache: offlineCache(files) }
}

afterEach(() => { vi.unstubAllGlobals() })

it('opens complete desktop and mobile MP4 caches without a catalogue identity', () => {
  const desktop = base + '/offline/fixture/' + key + '.mp4'
  expect(offlineSource({ ...item, url: desktop })).toBe(desktop)
  expect(offlineSource({ ...item, url })).toBe(url)
  expect(offlineSource({ ...item, url, workId: 'db-123', episode: 3 })).toBe(url)
})

it('rejects unfinished files, foreign keys, upstream addresses and non-cache proxy paths', () => {
  expect(offlineSource(item)).toBeUndefined()
  expect(offlineSource({ ...item, url, complete: false })).toBeUndefined()
  expect(offlineSource({ ...item, url, active: true })).toBeUndefined()
  expect(offlineSource({ ...item, url, key: other })).toBeUndefined()
  expect(offlineSource({ ...item, url: url.replace(base, 'https://example.org') })).toBeUndefined()
  expect(offlineSource({ ...item, url: url.replace('127.0.0.1', '127.0.0.1.example.org') })).toBeUndefined()
  expect(offlineSource({ ...item, url: url.replace('/offline/', '/seg/') })).toBeUndefined()
  expect(offlineSource({ ...item, url: url + '?source=extra' })).toBeUndefined()
  expect(offlineSource({ ...item, url: url.replace('12345', '99999') })).toBeUndefined()
})

it('restores a legacy cache after a port change and clears only the finished file', async function () {
  const second = { ...item, key: other }
  const { cache, files, disk } = cacheFixture([item, second])
  const [old] = await cache.list()
  expect(offlinePosition(old.position, 30)).toBe(0)
  await saveOfflinePosition(cache, key, 29.5, 30)
  await saveOfflinePosition(cache, other, 8, 30)
  expect(JSON.parse(disk.text)).toEqual([{ ...item, position: 29.5 }, { ...second, position: 8 }])

  disk.port++
  const restarted = offlineCache(files)
  const [resumed] = await restarted.list()
  expect(offlineSource(resumed)).not.toBe(offlineSource(old))
  expect(offlinePosition(resumed.position, 30)).toBe(29.5)
  await saveOfflinePosition(restarted, key, 30, 30)
  expect(JSON.parse(disk.text)).toEqual([item, { ...second, position: 8 }])
  await saveOfflinePosition(restarted, other, 0, 30)
  expect(JSON.parse(disk.text)).toEqual([item, second])
})

it('resumes at 33 seconds on a new port after private playback and a stale list snapshot', async function () {
  const { cache, files, disk } = cacheFixture()
  const [snapshot] = await cache.list()
  const pending = saveOfflinePosition(cache, key, 33, 90)
  const [reopened] = await cache.list()
  await pending
  expect(snapshot.position).toBeUndefined()
  expect(offlinePosition(reopened.position, 90)).toBe(33)

  disk.port++
  const restarted = offlineCache(files)
  const [fresh] = await restarted.list()
  expect(offlineSource(fresh)).toBe(url.replace('12345', '12346'))
  expect(offlinePosition(fresh.position, 90, true)).toBe(0)
  await saveOfflinePosition(restarted, key, 55, 90, true)
  expect(disk.writes).toBe(1)
  expect(offlinePosition((await offlineCache(files).list())[0].position, 90)).toBe(33)
})

it('keeps the previous position across private playback and invalid media clocks', async function () {
  const { cache, disk } = cacheFixture([{ ...item, position: 12 }])
  expect(offlinePosition(12, 30, true)).toBe(0)
  await saveOfflinePosition(cache, key, 24, 30, true)
  await saveOfflinePosition(cache, key, 30, 30, true)
  await saveOfflinePosition(cache, key, Number.NaN, 30)
  await saveOfflinePosition(cache, key, 0, Number.POSITIVE_INFINITY)
  await saveOfflinePosition(cache, url, 7, 30)
  expect(disk.writes).toBe(0)
  expect(offlinePosition((await cache.list())[0].position, 30)).toBe(12)
  expect(offlinePosition(12, 10)).toBe(0)
  await expect(cache.savePosition(key, Number.NaN)).rejects.toThrow('INVALID_INPUT')
  await expect(cache.savePosition(key, -1)).rejects.toThrow('INVALID_INPUT')
  await expect(cache.savePosition(url, 1)).rejects.toThrow('INVALID_INPUT')
})

it('ignores damaged positions, incomplete files and late saves following deletion', async function () {
  const partial = { ...item, key: other, complete: false }
  const { cache, disk } = cacheFixture([{ ...item, position: -99 }, { ...partial, position: 3 }])
  const rows = await cache.list()
  expect(rows[0].position).toBeUndefined()
  expect(rows[1].position).toBeUndefined()
  await cache.savePosition(other, 16)
  await cache.savePosition(key, 9)
  await cache.savePosition(key, 9)
  expect(disk.writes).toBe(1)
  await Promise.all([cache.remove(key), cache.savePosition(key, 18)])
  expect(JSON.parse(disk.text)).toEqual([partial])
})

it('preserves progress while another MP4 is written and the queue commits its final index', async function () {
  const { cache, files, disk } = cacheFixture()
  const media = readFileSync('e2e/fixtures/alignment.mp4')
  vi.stubGlobal('fetch', async () => new Response(media))
  let signalStarted!: () => void
  let releaseWrite!: () => void
  const started = new Promise<void>(resolve => { signalStarted = resolve })
  const finish = new Promise<void>(resolve => { releaseWrite = resolve })
  files.append = async () => { signalStarted(); await finish }
  const saving = cache.save('另一个缓存', 'local/fixture')
  await started
  const [active] = await cache.list()
  await cache.savePosition(active.key, 10)
  await cache.savePosition(key, 8.75)
  expect((await cache.list())[0].active).toBe(true)
  releaseWrite()
  await expect(saving).resolves.toBe('saved')
  const [downloaded, original] = JSON.parse(disk.text)
  expect(downloaded.complete).toBe(true)
  expect(downloaded.position).toBeUndefined()
  expect(original).toEqual({ ...item, position: 8.75 })
  expect(disk.text).not.toMatch(/url|fixture|headers|127\.0\.0\.1/)
})

it('keeps the committed position when a write fails and accepts the next save', async function () {
  const { cache, files, disk } = cacheFixture([{ ...item, position: 3 }])
  const store = files.store
  files.store = async () => { throw new Error('STORAGE') }
  await expect(cache.savePosition(key, 10)).rejects.toThrow('STORAGE')
  expect((await cache.list())[0].position).toBe(3)
  files.store = store
  await cache.savePosition(key, 11)
  expect(JSON.parse(disk.text)).toEqual([{ ...item, position: 11 }])
})
