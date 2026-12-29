import type { OfflineItem, PandaBridge } from './api'
import { isMp4Head } from '../main/playback/media-head'

const blockSize = 512 * 1024
const fileLimit = 2 * 1024 ** 3
const cacheLimit = 8 * 1024 ** 3
const validKey = (key: string) => typeof key === 'string' && /^[0-9a-f]{32}$/.test(key)

type Files = {
  load(): Promise<string | null>
  store(text: string): Promise<void>
  allowed(url: string): boolean
  url(key: string): string
  append(key: string, data: Uint8Array<ArrayBuffer>): Promise<void>
  remove(key: string): Promise<void>
}

/** 仅下载已获授权的本地代理 MP4，索引不含上游地址、请求头或会话凭证。 */
export function offlineCache(files: Files): NonNullable<PandaBridge['offline']> {
  let busy = false
  let transfer: AbortController | undefined
  let current: OfflineItem | undefined
  const read = async (): Promise<OfflineItem[]> => {
    const items = JSON.parse(await files.load() ?? '[]')
    if (!Array.isArray(items) || items.length > 100) throw new Error('OFFLINE_INDEX')
    return items.map(({ key, title, bytes, complete }) => {
      if (!validKey(key) || typeof title !== 'string' || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > fileLimit ||
        typeof complete !== 'boolean') throw new Error('OFFLINE_INDEX')
      return { key, title, bytes, complete }
    })
  }
  const download = async (item: OfflineItem, url: string, signal: AbortSignal, limit: number) => {
    const response = await fetch(url, { signal, redirect: 'error', cache: 'no-store' })
    const length = Number(response.headers.get('content-length'))
    if (response.status !== 200 || !response.body || length > limit) throw new Error('OFFLINE_SIZE')
    const reader = response.body.getReader()
    const block = new Uint8Array(blockSize)
    let count = 0
    const flush = async () => {
      if (item.bytes === 0 && !isMp4Head(block.subarray(0, count))) throw new Error('INVALID_MP4')
      if (item.bytes + count > limit || signal.aborted) throw new Error('OFFLINE_SIZE')
      await files.append(item.key, block.slice(0, count))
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
  return {
    list: async () => {
      const rows = await read()
      return rows.map(row => {
        if (current?.key === row.key) return { ...current, active: true }
        return row.complete ? { ...row, url: files.url(row.key) } : row
      })
    },
    save: async (title, url) => {
      if (busy || typeof title !== 'string' || !title.trim() || title.length > 300 ||
        typeof url !== 'string' || !files.allowed(url)) throw new Error('INVALID_INPUT')
      busy = true
      transfer = new AbortController()
      try {
        const rows = await read()
        const used = rows.reduce((sum, entry) => sum + entry.bytes, 0)
        if (rows.length >= 100 || used >= cacheLimit || rows.some(row => !row.complete)) throw new Error('OFFLINE_FULL')
        const bytes = crypto.getRandomValues(new Uint8Array(16))
        const key = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('')
        const item = { key, title, bytes: 0, complete: false }
        current = item
        // 先登记再落盘，进程中断后仍能从管理页删除残留的分块。
        await files.store(JSON.stringify([item, ...rows]))
        try {
          await download(item, url, transfer.signal, Math.min(cacheLimit - used, fileLimit))
          item.complete = true
          await files.store(JSON.stringify([item, ...rows]))
          return 'saved'
        } catch (error) {
          const cancelled = transfer.signal.aborted
          transfer.abort()
          await files.remove(key)
          await files.store(JSON.stringify(rows))
          if (cancelled) return 'cancelled'
          throw error
        }
      } finally {
        transfer.abort()
        transfer = undefined
        current = undefined
        busy = false
      }
    },
    remove: async key => {
      if (busy || !validKey(key)) throw new Error('INVALID_INPUT')
      busy = true
      try {
        const rows = await read()
        if (!rows.some(row => row.key === key)) throw new Error('INVALID_INPUT')
        await files.remove(key)
        await files.store(JSON.stringify(rows.filter(row => row.key !== key)))
      } finally { busy = false }
    },
    cancel: async () => { transfer?.abort() },
  }
}
