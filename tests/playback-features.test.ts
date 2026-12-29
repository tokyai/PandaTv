import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { MediaProxy } from '../src/main/playback/proxy'
import { UserStore } from '../src/main/state'
import { parseSubtitles } from '../src/renderer/subtitles'
import { historyExchange } from '../src/shared/lan-history'
import { offlineCache } from '../src/shared/offline'
import { historyPairing } from '../src/shared/paired-history'
import { initialUserState, parseUserState, reduceUser } from '../src/shared/user-state'

const entry = { id: 'db-123', episode: 1, duration: 30, position: 28, at: 100 }
const code = 'ab'.repeat(16)
const media = await readFile(join('e2e', 'fixtures', 'alignment.mp4'))

afterEach(() => { vi.unstubAllGlobals() })

function peer(pair: string | null) {
  let state = initialUserState()
  state.settings.lanHistory = true
  state.settings.pairedOnly = true
  const get = () => state
  const exchange = historyExchange(get, async action => state = reduceUser(state, action), undefined, async () => pair)
  return { get, exchange }
}

it('only exchanges with the same pairing and never falls back to open mode', async () => {
  const sender = peer(code)
  const receiver = peer(code)
  sender.get().history.push(entry)
  const frame = await sender.exchange()
  expect(frame.startsWith('PWP1.')).toBe(true)
  expect(frame).not.toContain(entry.id)
  await sender.exchange(await receiver.exchange(frame))
  expect(receiver.get().history).toEqual([entry])
  const other = peer('cd'.repeat(16))
  await expect(other.exchange(frame)).rejects.toThrow()
  expect(other.get().history).toEqual([])
  await expect(peer(null).exchange()).rejects.toThrow('PAIR_REQUIRED')
  await expect(sender.exchange('[]')).rejects.toThrow('PAIR_REQUIRED')
  sender.get().settings.privateMode = true
  await expect(sender.exchange(frame)).rejects.toThrow('SYNC_DISABLED')
})

it('revokes a pairing and rejects active mode changes or a late reply after opt-out', async () => {
  let stored: string | null = null
  const pair = historyPairing(async () => stored, async value => { stored = value })
  await pair.replace(code)
  expect(await pair.fingerprint()).toHaveLength(10)
  await pair.replace(null)
  expect(await pair.read()).toBeNull()
  let state = initialUserState()
  state.settings.lanHistory = true
  const change = () => reduceUser(state, { type: 'settings', patch: { pairedOnly: true } })
  expect(change).toThrow('SYNC_ACTIVE')
  state.history = [{ ...entry, id: 'vod-' + 'a'.repeat(24) }]
  const exchange = historyExchange(() => state, async action => reduceUser(state, action), async () => {
    state = reduceUser(state, { type: 'settings', patch: { lanHistory: false } })
    return undefined
  })
  await expect(exchange()).rejects.toThrow('SYNC_DISABLED')
  expect(change().settings.pairedOnly).toBe(true)
})

it('retains individual episode progress and the original collection count across restarts', () => {
  let state = reduceUser(initialUserState(), { type: 'favorite', id: entry.id, count: 5 })
  state = reduceUser(state, { type: 'collection', id: entry.id, value: { folder: '在看' } })
  state = reduceUser(state, { type: 'history:record', entry, watched: entry })
  const next = { ...entry, episode: 2, position: 3, at: 200 }
  state = reduceUser(state, { type: 'history:record', entry: next, watched: next })
  const restored = parseUserState(JSON.stringify(state))
  expect(restored.episodeHistory).toEqual([next, entry])
  expect(restored.history).toEqual([next])
  expect(restored.collections?.[entry.id]).toEqual({ folder: '在看', count: 5 })
  const hidden = reduceUser(restored, { type: 'settings', patch: { privateMode: true } })
  expect(reduceUser(hidden, { type: 'history:record', entry: { ...entry, at: 300 } })).toBe(hidden)
  expect(reduceUser(hidden, { type: 'search:add', query: '只看一次' })).toBe(hidden)
  expect(reduceUser(hidden, { type: 'history:remove', id: entry.id }).episodeHistory).toEqual([])
  expect(reduceUser(hidden, { type: 'favorite:remove', id: entry.id }).collections).toEqual({})
})

it('purges local history and searches from both snapshots while keeping favorites', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'panda-purge-'))
  const path = join(dir, 'state.json')
  try {
    const store = new UserStore(path)
    await store.dispatch({ type: 'favorite', id: entry.id })
    await store.dispatch({ type: 'search:add', query: '测试' })
    await store.dispatch({ type: 'history:record', entry, watched: entry })
    await store.dispatch({ type: 'history:purge' })
    for (const file of [path, path + '.bak']) {
      const restored = parseUserState(await readFile(file, 'utf8'))
      expect(restored).toMatchObject({ favorites: [entry.id], history: [], episodeHistory: [], searches: [] })
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it('parses SRT, VTT and plain ASS subtitles and rejects invalid cues', () => {
  expect(parseSubtitles('\uFEFF1\r\n00:00:01,500 --> 00:00:02,000\r\n<b>字幕</b>'))
    .toEqual([{ start: 1.5, end: 2, text: '字幕' }])
  expect(parseSubtitles('WEBVTT\n\n00:10.000 --> 00:12.000 align:center\n第一行\n第二行')[0].text).toBe('第一行\n第二行')
  expect(parseSubtitles('[Events]\nDialogue: 0,0:00:01.20,0:00:03.00,Default,,0,0,0,,{\\b1}甲,乙\\N丙'))
    .toEqual([{ start: 1.2, end: 3, text: '甲,乙\n丙' }])
  expect(() => parseSubtitles('00:03 --> 00:01\n无效')).toThrow('INVALID_SUBTITLE')
})

function cacheFixture(append: (key: string, bytes: Uint8Array) => Promise<void>, remove: (key: string) => Promise<void>) {
  let index: string | null = null
  return offlineCache({
    load: async () => index, store: async text => { index = text },
    allowed: url => url === 'local-media', url: key => key, append, remove,
  })
}

it('streams authorized MP4 in bounded blocks and serves local GET, HEAD and byte ranges', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'panda-media-'))
  const proxy = new MediaProxy({ offlineDir: dir })
  const sizes: number[] = []
  const append = async (key: string, bytes: Uint8Array) => {
    sizes.push(bytes.length)
    await appendFile(join(dir, key + '.mp4'), bytes)
  }
  const cache = cacheFixture(append, key => rm(join(dir, key + '.mp4')))
  try {
    await proxy.start()
    const request = vi.fn(async () => new Response(media))
    vi.stubGlobal('fetch', request)
    await expect(cache.save('测试', 'external')).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
    await expect(cache.save('测试', 'local-media')).resolves.toBe('saved')
    vi.unstubAllGlobals()
    expect(sizes).toEqual([524288, media.length - 524288])
    const [row] = await cache.list()
    expect(row).toMatchObject({ complete: true, bytes: media.length })
    const url = proxy.offlineUrl(row.key)
    const head = await fetch(url, { method: 'HEAD' })
    expect(head.headers.get('content-length')).toBe(String(media.length))
    expect(await head.text()).toBe('')
    const part = await fetch(url, { headers: { Range: 'bytes=524280-524300' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe('bytes 524280-524300/' + media.length)
    expect(Buffer.from(await part.arrayBuffer())).toEqual(media.subarray(524280, 524301))
    const tail = await fetch(url, { headers: { Range: 'bytes=-6' } })
    expect(Buffer.from(await tail.arrayBuffer())).toEqual(media.subarray(-6))
    expect((await fetch(url, { headers: { Range: 'bytes=90-1' } })).status).toBe(416)
    expect((await fetch(url.replace(/offline\/[^/]+/, 'offline/invalid'))).status).toBe(404)
    await cache.remove(row.key)
    expect((await fetch(url)).status).toBe(404)
    expect(await cache.list()).toEqual([])
  } finally {
    await proxy.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('cleans up cancelled or invalid media and never publishes a partial URL', async () => {
  const remove = vi.fn(async () => {})
  let release!: () => void
  let ready!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { ready = resolve })
  const cache = cacheFixture(async () => { ready(); await gate }, remove)
  vi.stubGlobal('fetch', async () => new Response(media))
  const task = cache.save('测试', 'local-media')
  await started
  const [partial] = await cache.list()
  expect(partial.active).toBe(true)
  expect(partial.url).toBeUndefined()
  await cache.cancel()
  release()
  await expect(task).resolves.toBe('cancelled')
  expect(remove).toHaveBeenCalledWith(partial.key)
  expect(await cache.list()).toEqual([])
  vi.stubGlobal('fetch', async () => new Response('invalid'))
  await expect(cache.save('测试', 'local-media')).rejects.toThrow('INVALID_MP4')
  expect(await cache.list()).toEqual([])
})
