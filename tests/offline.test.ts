import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import type { OfflineItem, OfflineRequest, OfflineSettings } from '../src/shared/api'
import { offlineCache } from '../src/shared/offline'

const video = readFileSync('e2e/fixtures/alignment.mp4')
const giB = 1024 ** 3

function episode(number: number): OfflineRequest {
  return { workId: 'db-123', workTitle: '测试剧', episode: number, title: '测试剧 · 第' + number + '集' }
}

function fixture(index: OfflineItem[] = []) {
  const disk = { index: JSON.stringify(index), settings: null as string | null, wifi: true, freeBytes: 10 * giB }
  const sizes = new Map<string, number>()
  const files: Parameters<typeof offlineCache>[0] = {
    load: async () => disk.index,
    store: async text => { disk.index = text },
    loadSettings: async () => disk.settings,
    storeSettings: async text => { disk.settings = text },
    status: async () => ({ wifi: disk.wifi, freeBytes: disk.freeBytes }),
    allowed: url => url.startsWith('local/'),
    url: key => 'play/' + key,
    resolve: async item => ({ format: 'mp4', url: 'local/' + item.episode }),
    append: async (key, bytes) => { sizes.set(key, (sizes.get(key) ?? 0) + bytes.length) },
    remove: async key => { sizes.delete(key) },
  }
  const request = vi.fn(async (_url: string) => new Response(video))
  vi.stubGlobal('fetch', request)
  return { disk, files, sizes, request, cache: offlineCache(files) }
}

async function settled(cache: ReturnType<typeof offlineCache>) {
  for (let i = 0; i < 200; i++) {
    const rows = await cache.list()
    if (!rows.some(row => row.active || row.queued)) return rows
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('队列未结束')
}

function gate() {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { wait, release }
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

it('counts a 512 KiB partial retry even when the old failure is still in the index', async function () {
  const partial: OfflineItem = { ...episode(1), key: 'a'.repeat(32), bytes: 0, complete: false, failure: 'source' }
  const old = { key: 'b'.repeat(32), title: '已完成', complete: true, bytes: giB - 512 * 1024, position: 9 }
  const { files, cache, request } = fixture([partial, old])
  files.status = async (_wifi, keys) => {
    expect(keys).toEqual([partial.key])
    return { wifi: true, sizes: { [partial.key]: 512 * 1024 } }
  }
  await cache.configure({ limitGiB: 1, wifiOnly: false })
  await cache.enqueue([episode(2)])
  const rows = await settled(cache)
  expect(rows[0].failure).toBe('space')
  expect(rows[1]).toMatchObject({ bytes: 512 * 1024, failure: 'source' })
  expect(rows[2]).toMatchObject(old)
  expect(request).not.toHaveBeenCalled()
})

it('advances the queue before an unresponsive resolver returns and ignores its late address', async function () {
  const { cache, files, request, sizes } = fixture()
  const started = gate()
  const late = gate()
  files.resolve = async item => {
    if (item.episode === 1) { started.release(); await late.wait }
    return { format: 'mp4', url: 'local/' + item.episode }
  }
  await cache.enqueue([episode(1), episode(2)])
  await started.wait
  const [first] = await cache.list()
  await cache.cancel(first.key)
  try {
    expect(await settled(cache)).toMatchObject([{ episode: 2, complete: true }])
  } finally { late.release() }
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(request.mock.calls.map(call => call[0])).toEqual(['local/2'])
  expect(sizes.has(first.key)).toBe(false)
  expect(await cache.list()).toHaveLength(1)
})

it('blocks an inherited Wi-Fi restriction on unsupported systems until explicitly disabled', async function () {
  const { cache, files, disk, request } = fixture()
  files.wifiSupported = false
  disk.settings = JSON.stringify({ limitGiB: 8, wifiOnly: true })
  expect(await cache.settings()).toMatchObject({ wifiOnly: true, wifiSupported: false })
  await cache.configure({ limitGiB: 4, wifiOnly: true })
  await cache.enqueue([episode(1)])
  const [stopped] = await settled(cache)
  expect(stopped.failure).toBe('wifi')
  expect(request).not.toHaveBeenCalled()
  await cache.configure({ limitGiB: 4, wifiOnly: false })
  expect(JSON.parse(disk.settings!)).toEqual({ limitGiB: 4, wifiOnly: false })
  const restarted = offlineCache(files)
  await expect(restarted.configure({ limitGiB: 4, wifiOnly: true })).rejects.toThrow('OFFLINE_WIFI')
  expect(await restarted.settings()).toMatchObject({ wifiSupported: false, wifiOnly: false })
  await restarted.retry(stopped.key)
  expect((await settled(restarted))[0].complete).toBe(true)
})

it.each([true, false])('rechecks disk space and quota after deletion during fetch (content-length: %s)', async function (knownLength) {
  const old = { key: 'c'.repeat(32), title: '旧文件', bytes: giB - 1, complete: true }
  const { cache, request, disk } = fixture([old])
  const started = gate()
  const headers = gate()
  disk.freeBytes = 1
  request.mockImplementationOnce(async () => {
    started.release()
    await headers.wait
    return new Response(video, knownLength ? { headers: { 'content-length': String(video.length) } } : {})
  })
  await cache.configure({ limitGiB: 1, wifiOnly: false })
  await cache.enqueue([episode(1)])
  await started.wait
  await cache.remove(old.key)
  disk.freeBytes += old.bytes
  headers.release()
  expect(await settled(cache)).toMatchObject([{ complete: true, bytes: video.length }])
})

it('enforces a lower quota even if the last block is already being appended', async function () {
  const old = { key: 'e'.repeat(32), title: '已完成', complete: true, bytes: giB - 550 * 1024 }
  const { cache, files, sizes } = fixture([old])
  const finalBlock = gate()
  const finish = gate()
  const append = files.append
  files.append = async (key, data) => {
    if (sizes.has(key)) { finalBlock.release(); await finish.wait }
    await append(key, data)
  }
  await cache.enqueue([episode(1)])
  await finalBlock.wait
  await cache.configure({ limitGiB: 1, wifiOnly: false })
  finish.release()
  const [failed, retained] = await settled(cache)
  expect(failed).toMatchObject({ complete: false, failure: 'space' })
  expect(sizes.size).toBe(0)
  expect(retained).toMatchObject(old)
})

it('serializes overlapping batches, cancels queued work by key and stores only the episode identity', async function () {
  const { cache, disk, request, sizes } = fixture()
  const first = gate()
  request.mockImplementationOnce(async () => { await first.wait; return new Response(video) })
  const selected = { ...episode(1), url: 'local/current', episodeKey: 'a'.repeat(64), headers: { unexpected: 'discard' } }
  const result = await Promise.all([cache.enqueue([selected, episode(2)]), cache.enqueue([selected, episode(3)])])
  expect(result).toEqual([2, 1])
  const rows = await cache.list()
  const queued = rows.find(row => row.episode === 2)!
  expect(queued.queued).toBe(true)
  expect(rows.filter(row => row.active)).toHaveLength(1)
  expect(request.mock.calls).toEqual([['local/current', expect.anything()]])
  await cache.cancel(queued.key)
  first.release()
  const done = await settled(cache)
  expect(done).toHaveLength(2)
  expect(done.every(row => row.complete && row.url)).toBe(true)
  expect(request.mock.calls.map(call => call[0])).toEqual(['local/current', 'local/3'])
  expect([...sizes.values()]).toEqual([video.length, video.length])
  expect(disk.index).not.toMatch(/local\/|play\/|headers|discard|url|queued|active/)
  expect(JSON.parse(disk.index)).toContainEqual(expect.objectContaining({ ...episode(1), episodeKey: selected.episodeKey }))
})

it('removes a cancelled partial file before starting the next item', async function () {
  const { files, cache, sizes, request } = fixture()
  const started = gate()
  const finish = gate()
  async function write(key: string, bytes: Uint8Array) {
    sizes.set(key, (sizes.get(key) ?? 0) + bytes.length)
    started.release()
    await finish.wait
  }
  files.append = write
  await cache.enqueue([episode(1), episode(2)])
  await started.wait
  const [current] = await cache.list()
  await cache.cancel(current.key)
  expect(request).toHaveBeenCalledTimes(1)
  finish.release()
  const done = await settled(cache)
  expect(done).toMatchObject([{ episode: 2, complete: true }])
  expect(sizes.has(current.key)).toBe(false)
  expect(sizes.get(done[0].key)).toBe(video.length)
})

it('continues after invalid and nonlocal sources and retries once with a fresh address and the original key', async function () {
  const { files, cache, sizes, request, disk } = fixture()
  files.resolve = async item => {
    if (item.episode === 1) return { format: 'hls', url: 'local/1' }
    if (item.episode === 2) return { format: 'mp4', url: 'https://example.invalid/2.mp4' }
    return { format: 'mp4', url: 'local/3' }
  }
  await cache.enqueue([episode(1), episode(2), episode(3)])
  const [failed, blocked, saved] = await settled(cache)
  expect(failed).toMatchObject({ complete: false, failure: 'format' })
  expect(blocked).toMatchObject({ complete: false, failure: 'source' })
  expect(saved.complete).toBe(true)
  expect(request).toHaveBeenCalledTimes(1)
  expect(disk.index).not.toContain('example.invalid')
  const restarted = offlineCache(files)
  expect((await restarted.list())[0].active).toBeUndefined()
  sizes.set(failed.key, 1024)
  files.resolve = async () => ({ format: 'mp4', url: 'local/fresh' })
  const attempts = await Promise.allSettled([restarted.retry(failed.key), restarted.retry(failed.key)])
  expect(attempts.map(result => result.status)).toEqual(['fulfilled', 'rejected'])
  const done = await settled(restarted)
  expect(done[0]).toMatchObject({ key: failed.key, complete: true })
  expect(done[0].failure).toBeUndefined()
  expect(sizes.get(failed.key)).toBe(video.length)
  await expect(restarted.retry(failed.key)).rejects.toThrow()
  expect(request.mock.calls.map(call => call[0])).toEqual(['local/3', 'local/fresh'])
})

it('rejects the entire batch before resolving any invalid input and preserves the 100 item cap', async function () {
  const old = { title: '旧缓存', complete: true, bytes: 1 }
  const rows = Array.from({ length: 99 }, (_, n) => ({ ...old, key: n.toString(16).padStart(32, '0') }))
  const { cache, request } = fixture(rows)
  await expect(cache.enqueue([episode(1), { ...episode(2), url: 'external' }])).rejects.toThrow()
  await expect(cache.enqueue([{ ...episode(1), workTitle: 'https://example.invalid/' }])).rejects.toThrow()
  await expect(cache.enqueue([{ ...episode(1), episodeKey: 'bad' }])).rejects.toThrow()
  await expect(cache.enqueue([episode(1), episode(2)])).resolves.toBe('full')
  expect(request).not.toHaveBeenCalled()
  await cache.enqueue([episode(1)])
  expect(await settled(cache)).toHaveLength(100)
})

it('keeps old data and reports quota, physical space and file size independently, including unannounced lengths', async function () {
  const old = { key: 'b'.repeat(32), title: '旧缓存', complete: true, bytes: giB - 1 }
  const { cache, disk, files, sizes, request } = fixture([old])
  expect(await cache.settings()).toEqual({ limitGiB: 8, wifiOnly: false })
  await cache.configure({ limitGiB: 1, wifiOnly: false })
  await cache.enqueue([episode(1)])
  const [failed] = await settled(cache)
  expect(failed.failure).toBe('space')
  expect(sizes.size).toBe(0)
  const restored = offlineCache(files)
  expect(await restored.settings()).toEqual({ limitGiB: 1, wifiOnly: false })
  await restored.configure({ limitGiB: 8, wifiOnly: false })
  disk.freeBytes = 0
  await restored.retry(failed.key)
  expect((await settled(restored))[0].failure).toBe('space')
  expect(request).toHaveBeenCalledTimes(1)
  disk.freeBytes = 10 * giB
  request.mockResolvedValueOnce(new Response(video, { headers: { 'content-length': String(2 * giB + 1) } }))
  await restored.retry(failed.key)
  expect((await settled(restored))[0].failure).toBe('size')
  await restored.retry(failed.key)
  const done = await settled(restored)
  expect(done[0].complete).toBe(true)
  expect(done[1]).toMatchObject(old)
  expect(sizes.get(failed.key)).toBe(video.length)
})

it('fails closed before resolution on unknown networks, even after restarting', async function () {
  const { files, cache, request } = fixture()
  const config: OfflineSettings = { limitGiB: 8, wifiOnly: true }
  await cache.configure(config)
  files.status = async () => { throw new Error('unknown') }
  const resolve = vi.fn(files.resolve!)
  files.resolve = resolve
  const restarted = offlineCache(files)
  await restarted.enqueue([episode(1)])
  expect((await settled(restarted))[0].failure).toBe('wifi')
  expect(request).not.toHaveBeenCalled()
  expect(resolve).not.toHaveBeenCalled()
  await expect(restarted.configure({ ...config, limitGiB: 0 })).rejects.toThrow()
  expect(await restarted.settings()).toEqual(config)
})

it('counts interrupted blocks after a restart, does not resume automatically and truncates only the explicitly retried file', async function () {
  const partial = { ...episode(1), key: 'c'.repeat(32), bytes: 0, complete: false }
  const { files, cache, request, sizes } = fixture([partial])
  sizes.set(partial.key, giB)
  files.status = async (_checkWifi, interrupted) => ({
    wifi: true, sizes: interrupted ? Object.fromEntries(sizes) : undefined,
  })
  await cache.configure({ limitGiB: 1, wifiOnly: false })
  expect((await cache.list())[0]).toMatchObject({ bytes: giB, complete: false })
  await cache.enqueue([episode(2)])
  expect((await settled(cache))[0].failure).toBe('space')
  expect(request).not.toHaveBeenCalled()
  expect(sizes.get(partial.key)).toBe(giB)
  await cache.retry(partial.key)
  expect((await settled(cache))[1]).toMatchObject({ complete: true, bytes: video.length })
  expect(sizes.get(partial.key)).toBe(video.length)
})

it('rejects a truncated body and an invalid MP4 without leaving a partial URL or serialized network errors', async function () {
  const { cache, request, disk, sizes } = fixture()
  request.mockResolvedValueOnce(new Response(video, { headers: { 'content-length': String(video.length + 1) } }))
  request.mockResolvedValueOnce(new Response('#EXTM3U'))
  request.mockRejectedValueOnce(new Error('https://example.invalid/private'))
  await cache.enqueue([episode(1), episode(2), episode(3)])
  const rows = await settled(cache)
  expect(rows.map(row => row.failure)).toEqual(['source', 'format', 'source'])
  expect(rows.every(row => !row.url && row.bytes === 0 && !row.complete)).toBe(true)
  expect(sizes.size).toBe(0)
  expect(disk.index).not.toContain('example.invalid')
})

it('preserves the playback position of a completed item through queue writes, deletion and restart', async function () {
  const saved = { key: 'd'.repeat(32), title: '已缓存影片', bytes: video.length, complete: true, position: 12.5 }
  const { cache, files, disk, request } = fixture([saved])
  request.mockResolvedValueOnce(new Response('invalid'))
  await cache.enqueue([episode(1), episode(2)])
  const [failed, completed] = await settled(cache)
  expect(JSON.parse(disk.index)[2]).toMatchObject(saved)
  const updated = { ...saved, position: 18.75 }
  await Promise.all([cache.retry(failed.key), cache.savePosition(saved.key, updated.position)])
  await settled(cache)
  await cache.remove(completed.key)
  expect(JSON.parse(disk.index)[1]).toMatchObject(updated)
  expect((await offlineCache(files).list())[1]).toMatchObject(updated)
})

it('aborts a stalled transfer after a Wi-Fi change and waits for explicit retry', async function () {
  const { cache, disk, request } = fixture()
  await cache.configure({ limitGiB: 8, wifiOnly: true })
  vi.useFakeTimers()
  let signal!: AbortSignal
  function stalled(_url: string, init: RequestInit) {
    signal = init.signal!
    return new Promise<Response>(function (_resolve, reject) {
      signal.addEventListener('abort', () => reject(new Error('cancelled')))
    })
  }
  vi.stubGlobal('fetch', stalled)
  await cache.enqueue([{ ...episode(1), url: 'local/current' }])
  await vi.advanceTimersByTimeAsync(50)
  expect(signal.aborted).toBe(false)
  disk.wifi = false
  await vi.advanceTimersByTimeAsync(1100)
  expect(signal.aborted).toBe(true)
  const [failed] = await cache.list()
  expect(failed.failure).toBe('wifi')
  vi.useRealTimers()
  vi.stubGlobal('fetch', request)
  disk.wifi = true
  expect((await cache.list())[0].complete).toBe(false)
  await cache.retry(failed.key)
  expect((await settled(cache))[0].complete).toBe(true)
})
