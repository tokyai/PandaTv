import type { OfflineEpisode, OfflineFailure, OfflineItem, OfflineRequest, OfflineSettings, PandaBridge } from './api'
import type { Playback, Quality } from '../contract/types'
import { QUALITIES } from '../contract/constants'
import { isMp4Head } from '../main/playback/media-head'
import { validId } from './user-state'
import { consume } from './request-deadline'

const blockSize = 512 * 1024
const fileLimit = 2 * 1024 ** 3
const maxItems = 100
const validKey = (key: string) => typeof key === 'string' && /^[0-9a-f]{32}$/.test(key)
const failures: OfflineFailure[] = ['wifi', 'space', 'size', 'format', 'source', 'storage']

type Files = {
  wifiSupported?: boolean
  load(): Promise<string | null>
  store(text: string): Promise<void>
  loadSettings?(): Promise<string | null>
  storeSettings?(text: string): Promise<void>
  status?(checkWifi: boolean, interrupted?: string[]): Promise<{ wifi: boolean; freeBytes?: number; sizes?: Record<string, number> }>
  resolve?(episode: OfflineEpisode, quality: Quality, signal: AbortSignal): Promise<Playback>
  allowed(url: string): boolean
  url(key: string): string
  append(key: string, data: Uint8Array<ArrayBuffer>): Promise<void>
  remove(key: string): Promise<void>
}

type Job = {
  item: OfflineItem
  url?: string
  quality?: Quality
  retry?: boolean
  finish?(error?: unknown, cancelled?: boolean): void
}

function newKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('')
}

function validTitle(title: string) {
  return typeof title === 'string' && title.trim() && title.length <= 300 &&
    !/https?:\/\/|[\r\n]|(?:authorization|cookie|x-panda-token)\s*:/i.test(title)
}

function episodeOf(item: OfflineItem | OfflineRequest): OfflineEpisode {
  const { title, workTitle, workId, episode, episodeKey } = item
  validId(workId)
  if (!workTitle || !validTitle(workTitle) || !validTitle(title) || !episode || !Number.isInteger(episode) ||
    episode < 1 || episode > 10000 || (episodeKey !== undefined &&
      (typeof episodeKey !== 'string' || !/^[a-f0-9]{64}$/.test(episodeKey)))) throw new Error('INVALID_INPUT')
  return { title, workId, workTitle, episode, episodeKey }
}

function readItem(raw: OfflineItem): OfflineItem {
  const { key, title, bytes, complete, failure } = raw
  if (!validKey(key) || typeof title !== 'string' || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > fileLimit ||
    typeof complete !== 'boolean') throw new Error('OFFLINE_INDEX')
  const item: OfflineItem = { key, title, bytes, complete }
  if (complete && typeof raw.position === 'number' && Number.isFinite(raw.position) && raw.position > 0) {
    item.position = raw.position
  }
  // 旧索引只有片名，不能猜测集数来发起下载。
  if (raw.workId && raw.workTitle && raw.episode) Object.assign(item, episodeOf(raw))
  if (!complete && failure && failures.includes(failure)) item.failure = failure
  return item
}

function checkedSettings({ limitGiB, wifiOnly }: OfflineSettings): OfflineSettings {
  if (!Number.isInteger(limitGiB) || limitGiB < 1 || limitGiB > 200 || typeof wifiOnly !== 'boolean') {
    throw new Error('INVALID_INPUT')
  }
  return { limitGiB, wifiOnly }
}

function failureOf(error: unknown): OfflineFailure {
  if (!(error instanceof Error)) return 'source'
  switch (error.message) {
    case 'OFFLINE_WIFI': return 'wifi'
    case 'OFFLINE_SPACE': return 'space'
    case 'OFFLINE_SIZE': return 'size'
    case 'INVALID_MP4': return 'format'
    case 'STORAGE': return 'storage'
    default: return 'source'
  }
}

/** 仅下载已获授权的本机代理 MP4。队列不跨启动自动执行，索引不含地址、请求头或会话凭证。 */
export function offlineCache(files: Files): NonNullable<PandaBridge['offline']> {
  let rows: OfflineItem[] | undefined
  let settings: OfflineSettings | undefined
  const queue: Job[] = []
  let active: Job | undefined
  let transfer: AbortController | undefined
  let interrupted: OfflineFailure | undefined
  let changes = Promise.resolve()

  // 只有索引变更排队，网络和分块写入在锁外运行，取消不必等下载结束。
  function serial<T>(action: () => Promise<T>) {
    const result = changes.then(action)
    changes = result.then(() => {}, () => {})
    return result
  }

  async function read() {
    if (rows) return rows
    const items = JSON.parse(await files.load() ?? '[]')
    if (!Array.isArray(items) || items.length > maxItems) throw new Error('OFFLINE_INDEX')
    const checked = items.map(readItem)
    if (new Set(checked.map(item => item.key)).size !== checked.length) throw new Error('OFFLINE_INDEX')
    // 重试沿用原 key，写入中断时磁盘索引仍可能带有上一次的失败原因。
    const partial = checked.filter(item => !item.complete)
    if (partial.length && files.status) {
      const state = await files.status(false, partial.map(item => item.key))
      for (const item of partial) {
        const size = state.sizes ? state.sizes[item.key] ?? 0 : item.bytes
        if (Number.isSafeInteger(size) && size >= 0 && size <= fileLimit) item.bytes = size
      }
    }
    rows = checked
    return checked
  }

  async function store(items: OfflineItem[]) {
    await files.store(JSON.stringify(items))
    rows = items
  }

  async function preferences() {
    if (settings) return settings
    const text = await files.loadSettings?.()
    settings = text == null ? { limitGiB: 8, wifiOnly: false } : checkedSettings(JSON.parse(text))
    return settings
  }

  async function status(wifiOnly: boolean) {
    if (wifiOnly && files.wifiSupported === false) throw new Error('OFFLINE_WIFI')
    const state = await files.status?.(wifiOnly).catch(() => undefined)
    if (wifiOnly && state?.wifi !== true) throw new Error('OFFLINE_WIFI')
    return state?.freeBytes ?? Infinity
  }

  function checkSize(size: number, available: number) {
    if (size > fileLimit) throw new Error('OFFLINE_SIZE')
    if (size > available) throw new Error('OFFLINE_SPACE')
  }

  async function download(item: OfflineItem, url: string, signal: AbortSignal, remaining: () => number) {
    const response = await fetch(url, { signal, redirect: 'error', cache: 'no-store' })
    const length = Number(response.headers.get('content-length'))
    if (response.status !== 200 || !response.body) throw new Error('OFFLINE_INCOMPLETE')
    // 等待响应时用户可能已删除其他缓存。按响应到达时的磁盘余量和最新配额判断。
    let diskLimit = await status(false)
    if (signal.aborted) throw new Error('OFFLINE_INCOMPLETE')
    checkSize(length, Math.min(remaining(), diskLimit))
    const reader = response.body.getReader()
    const block = new Uint8Array(blockSize)
    let count = 0
    const flush = async () => {
      if (signal.aborted) throw new Error('OFFLINE_INCOMPLETE')
      if (!item.bytes && !isMp4Head(block.subarray(0, count))) throw new Error('INVALID_MP4')
      const nextSize = item.bytes + count
      if (nextSize > diskLimit) diskLimit = item.bytes + await status(false)
      if (signal.aborted) throw new Error('OFFLINE_INCOMPLETE')
      checkSize(nextSize, Math.min(remaining(), diskLimit))
      try { await files.append(item.key, block.slice(0, count)) }
      catch (error) {
        if ((error as { code?: string })?.code === 'ENOSPC' || await status(false) < count) throw new Error('OFFLINE_SPACE')
        throw new Error('STORAGE')
      }
      item.bytes += count
      count = 0
    }
    while (!signal.aborted) {
      const { value, done } = await reader.read()
      if (done) break
      for (let offset = 0; offset < value.length;) {
        const take = Math.min(value.length - offset, blockSize - count)
        block.set(value.subarray(offset, offset + take), count)
        offset += take
        count += take
        if (count === blockSize) await flush()
      }
    }
    if (count > 0) await flush()
    if (signal.aborted || !item.bytes || (length && item.bytes !== length)) throw new Error('OFFLINE_INCOMPLETE')
  }

  async function source(job: Job, signal: AbortSignal) {
    if (job.url) return job.url
    if (!files.resolve) throw new Error('INVALID_INPUT')
    // 解析可能在等待共享目录或移动端初始化，取消只解除本任务的等待，不让迟到结果进入下载。
    const task = files.resolve(episodeOf(job.item), job.quality ?? '1080P', signal)
    const media = await consume(task, signal)
    if (media.format !== 'mp4') throw new Error('INVALID_MP4')
    return media.url
  }

  function usedExcept(key: string) {
    let used = 0
    for (const row of rows ?? []) {
      if (row.key !== key) used += row.bytes
    }
    return used
  }

  async function run(job: Job, controller: AbortController) {
    const { item } = job
    let timer: ReturnType<typeof setTimeout> | undefined
    let watching = true
    const monitor = async () => {
      try { if (settings?.wifiOnly) await status(true) }
      catch {
        if (watching && settings?.wifiOnly && !controller.signal.aborted) { interrupted = 'wifi'; controller.abort() }
        return
      }
      if (watching && !controller.signal.aborted) timer = setTimeout(monitor, 1000)
    }
    let failure: unknown
    try {
      // 入队时已加载设置，用户调整上限后，下一次分块写入按新上限检查。
      const config = await preferences()
      if (job.retry) {
        // 中断时索引中的字节数可能落后于文件，重新解析前必须先移除旧分块。
        await files.remove(item.key)
        item.bytes = 0
      }
      const remaining = () => (settings ?? config).limitGiB * 1024 ** 3 - usedExcept(item.key)
      checkSize(1, remaining())
      const free = await status(config.wifiOnly)
      checkSize(1, free)
      if (controller.signal.aborted) throw new Error('OFFLINE_INCOMPLETE')
      timer = setTimeout(monitor, 1000)
      const url = await source(job, controller.signal)
      if (settings?.wifiOnly && !job.url) await status(true)
      if (controller.signal.aborted || !files.allowed(url)) throw new Error('INVALID_INPUT')
      await download(item, url, controller.signal, remaining)
      if (settings?.wifiOnly) await status(true)
    } catch (error) {
      failure = error || new Error('OFFLINE_INCOMPLETE')
    } finally {
      watching = false
      clearTimeout(timer)
    }
    async function finish() {
      const cancelled = controller.signal.aborted && !interrupted
      controller.abort()
      if (interrupted === 'wifi') failure = new Error('OFFLINE_WIFI')
      if (interrupted === 'space') failure = new Error('OFFLINE_SPACE')
      try {
        await settle(job, failure, cancelled)
      } catch (error) {
        // 索引或文件写入失败时保留原登记项，绝不把未提交的文件标成可播放。
        const row = rows?.find(entry => entry.key === job.item.key)
        if (row) row.failure = 'storage'
        job.finish?.(error)
      } finally {
        active = undefined
        transfer = undefined
        startNext()
      }
    }
    await serial(finish)
  }

  async function settle(job: Job, failure: unknown, cancelled: boolean) {
    const item = job.item
    const items = await read()
    const rest = items.filter(row => row.key !== item.key)
    // 最后一块写入期间也可能调低上限，提交索引前再按串行区内的最新设置核对。
    if (!failure && settings && item.bytes + usedExcept(item.key) > settings.limitGiB * 1024 ** 3) {
      failure = new Error('OFFLINE_SPACE')
    }
    if (!failure && !cancelled) {
      try {
        await store(items.map(row => row.key === item.key ? { ...item, complete: true } : row))
        job.finish?.()
        return
      } catch { failure = new Error('STORAGE') }
    }
    // 删除和索引提交都成功后才向旧版单项接口报告取消。
    await files.remove(item.key)
    if (cancelled || job.finish) await store(rest)
    else {
      const failed = { ...item, bytes: 0, failure: failureOf(failure) }
      await store(items.map(row => row.key === item.key ? failed : row))
    }
    job.finish?.(failure, cancelled)
  }

  function startNext() {
    if (active || !queue.length) return
    active = queue.shift()!
    interrupted = undefined
    transfer = new AbortController()
    void run(active, transfer)
  }

  async function admit(jobs: Job[]) {
    const items = await read()
    if (items.length + jobs.length > maxItems) return 'full'
    await preferences()
    // 先登记再落盘，进程中断后可通过原 key 删除残留分块或手动重试。
    await store([...jobs.map(job => job.item), ...items])
    queue.push(...jobs)
    startNext()
    return jobs.length
  }

  async function enqueue(requests: OfflineRequest[]) {
    if (!Array.isArray(requests) || !requests.length || requests.length > maxItems) throw new Error('INVALID_INPUT')
    const items = await read()
    const identity = (item: OfflineItem | OfflineRequest) => item.workId + ':' + (item.episodeKey ?? item.episode)
    const seen = new Set(items.map(identity))
    const jobs: Job[] = []
    for (const request of requests) {
      const episode = episodeOf(request)
      const { url, quality } = request
      if (url !== undefined && (typeof url !== 'string' || !files.allowed(url))) throw new Error('INVALID_INPUT')
      if (quality !== undefined && !QUALITIES.includes(quality)) throw new Error('INVALID_INPUT')
      const id = identity(episode)
      if (seen.has(id)) continue
      seen.add(id)
      jobs.push({ item: { ...episode, key: newKey(), bytes: 0, complete: false }, url, quality })
    }
    if (!jobs.length) return 0
    return admit(jobs)
  }

  async function save(title: string, url: string) {
    if (!validTitle(title) || typeof url !== 'string' || !files.allowed(url)) throw new Error('INVALID_INPUT')
    const item = { key: newKey(), title, bytes: 0, complete: false }
    let done!: (value: 'saved' | 'cancelled') => void
    let fail!: (error: unknown) => void
    const result = new Promise<'saved' | 'cancelled'>((resolve, reject) => { done = resolve; fail = reject })
    const finish: Job['finish'] = (error, cancelled) => {
      if (cancelled) done('cancelled')
      else if (error) fail(error)
      else done('saved')
    }
    const count = await serial(() => admit([{ item, url, finish }]))
    if (count === 'full') throw new Error('OFFLINE_FULL')
    return result
  }

  function waiting(key: string) {
    return queue.findIndex(job => job.item.key === key)
  }

  async function retry(key: string) {
    const item = (await read()).find(row => row.key === key)
    if (!item?.workId || item.complete || active?.item.key === key || waiting(key) >= 0) throw new Error('INVALID_INPUT')
    await preferences()
    queue.push({ item: { ...item, failure: undefined }, retry: true })
    startNext()
  }

  async function remove(key: string) {
    const items = await read()
    if (!validKey(key) || active?.item.key === key || waiting(key) >= 0 || !items.some(row => row.key === key)) {
      throw new Error('INVALID_INPUT')
    }
    await files.remove(key)
    await store(items.filter(row => row.key !== key))
  }

  async function cancel(key?: string) {
    if (key === undefined || active?.item.key === key) { transfer?.abort(); return }
    const index = waiting(key)
    if (index < 0) return
    const job = queue[index]
    if (job.retry) await files.remove(key)
    await store((await read()).filter(row => row.key !== key))
    queue.splice(index, 1)
    job.finish?.(undefined, true)
  }

  async function savePosition(key: string, position: number) {
    if (!validKey(key) || !Number.isFinite(position) || position < 0) throw new Error('INVALID_INPUT')
    // 在串行区内读取最新索引，只替换目标行。删除后的迟到事件不能重建文件或覆盖队列变更。
    const items = await read()
    const index = items.findIndex(row => row.key === key && row.complete)
    if (index < 0 || (items[index].position ?? 0) === position) return
    const updated = { ...items[index] }
    if (position > 0) updated.position = position
    else delete updated.position
    const next = items.slice()
    next[index] = updated
    await store(next)
  }

  async function list() {
    const items = await read()
    const queued = new Set(queue.map(job => job.item.key))
    return items.map(row => {
      if (active?.item.key === row.key) return { ...active.item, active: true }
      if (queued.has(row.key)) return { ...row, queued: true }
      return row.complete ? { ...row, url: files.url(row.key) } : { ...row }
    })
  }

  async function configure(input: OfflineSettings) {
    const config = checkedSettings(input)
    const previous = await preferences()
    if (files.wifiSupported === false && config.wifiOnly && !previous.wifiOnly) throw new Error('OFFLINE_WIFI')
    await files.storeSettings?.(JSON.stringify(config))
    settings = config
    if (!active || transfer?.signal.aborted) return
    const used = usedExcept(active.item.key) + active.item.bytes
    if (config.limitGiB < previous.limitGiB && used > config.limitGiB * 1024 ** 3) {
      interrupted = 'space'
      transfer?.abort()
    } else if (config.wifiOnly && !previous.wifiOnly) {
      try { await status(true) }
      catch { interrupted = 'wifi'; transfer?.abort() }
    }
  }

  return {
    list: () => serial(list),
    savePosition: (key, position) => serial(() => savePosition(key, position)),
    settings: async () => {
      const config = await serial(preferences)
      if (files.wifiSupported === false) return { ...config, wifiSupported: false }
      return { ...config }
    },
    configure: input => serial(() => configure(input)),
    enqueue: items => serial(() => enqueue(items)),
    save,
    retry: key => serial(() => retry(key)),
    remove: key => serial(() => remove(key)),
    cancel: key => serial(() => cancel(key)),
  }
}
