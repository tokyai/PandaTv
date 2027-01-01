import { lazy, Suspense } from 'react'
import type { OfflineItem, PandaBridge } from '../shared/api'
import { isFinished } from '../contract/rules'

// 保持播放器按需加载，浏览缓存列表时不初始化播放模块。
const OfflineMedia = lazy(async () => {
  const player = await import('./Player')
  return { default: player.OfflineMedia }
})

const validKey = (key: string) => typeof key === 'string' && /^[a-f0-9]{32}$/.test(key)

/** 只接受本机缓存服务为当前文件生成的地址，旧索引无需作品或剧集信息。 */
export function offlineSource(row: OfflineItem): string | undefined {
  if (!row.complete || row.active || !validKey(row.key) || !row.url) return
  const path = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/(?:__panda\/)?offline\/[\w-]+\/([a-f0-9]{32})\.mp4$/
  const match = path.exec(row.url)
  if (match && Number(match[1]) <= 65535 && match[2] === row.key) return row.url
}

/** 只在已知实际片长后恢复缓存断点，无痕和旧索引从头开始。 */
export function offlinePosition(position: number | undefined, duration: number, privateMode?: boolean): number {
  if (privateMode || position === undefined || !Number.isFinite(duration) || duration <= 0) return 0
  return position > 0 && position < duration ? position : 0
}

/** 只写秒数。看完或回到片头后移除断点，无痕播放保留原断点。 */
export async function saveOfflinePosition(api: PandaBridge['offline'], key: string, position: number, duration: number, privateMode?: boolean) {
  if (privateMode || !api || !validKey(key) || !Number.isFinite(duration) || duration <= 0) return
  if (!Number.isFinite(position) || position < 0) return
  await api.savePosition(key, isFinished({ position, duration }) ? 0 : position)
}

export type OfflineSource = {
  key: string
  title: string
  onPlay(): void
  close(): void
}

/** 只有选中的完整缓存才挂载共用播放器，关闭播放时保留该行断点。 */
export function OfflinePlayer({ row, onPlay, close }: {
  row: OfflineItem
  onPlay(): void
  close(): void
}) {
  if (!offlineSource(row)) return <p role="alert">缓存不可用，请删除后重新保存</p>
  return <Suspense fallback={<span className="spinner" role="status" aria-label="正在加载" />}>
    <OfflineMedia source={{ key: row.key, title: row.title, onPlay, close }} />
  </Suspense>
}
