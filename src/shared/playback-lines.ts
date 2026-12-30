import type { HistoryEntry, UserState } from '../contract/types'
import type { Availability, StateAction } from './api'
import { deadline } from './request-deadline'

// 本机快照单独编码，线路不进入 UserState、历史条目或跨设备同步。
export class PlaybackLines {
  private readonly lines = new Map<string, string>()
  private history: HistoryEntry[] = []
  private privateMode = false
  revision = 0

  constructor(private readonly save?: (id: string) => Promise<void>) {}

  /** 仅恢复仍有本机历史的作品，拒绝地址和其他非线路字段。 */
  load(state: UserState, raw: string | null) {
    this.lines.clear()
    this.update(state)
    const saved = raw && JSON.parse(raw).playbackLines
    if (!saved || typeof saved !== 'object') return
    for (const { id } of state.history) {
      const line = saved[id]
      if (typeof line === 'string' && /^[\w-]{1,50}\/line\/[a-f0-9]{24}$/.test(line)) this.lines.set(id, line)
      if (this.lines.size >= 256) break
    }
  }

  /** 序列化时以本次即将提交的历史为准，允许首帧先于进度写入。 */
  encode(state: UserState): string {
    const playbackLines: Record<string, string> = {}
    for (const { id } of state.history) {
      const line = this.lines.get(id)
      if (line) playbackLines[id] = line
    }
    if (!Object.keys(playbackLines).length) return JSON.stringify(state)
    return JSON.stringify({ ...state, playbackLines })
  }

  /** 历史提交成功后再清理内存。隐私边界变化时废弃旧的预热和待确认选择。 */
  update(state: UserState, action?: StateAction) {
    this.history = state.history
    const privateMode = Boolean(state.settings.privateMode)
    if (action?.type === 'history:remove') this.lines.delete(action.id)
    if (action?.type === 'history:clear' || action?.type === 'history:purge') this.lines.clear()
    if (!action || privateMode !== this.privateMode || action.type === 'history:remove' ||
      action.type === 'history:clear' || action.type === 'history:purge') this.revision++
    this.privateMode = privateMode
  }

  /** 无痕期间不读取或覆盖之前的偏好。 */
  get(id: string) { return this.privateMode ? undefined : this.lines.get(id) }

  /** 详情页没有显式集号时也要核对历史对应的分集。 */
  resume(id: string) { return this.privateMode ? undefined : this.history.find(row => row.id === id) }

  /** 只有当前播放已解码出首帧时才调用。已有历史时立即排队保存。 */
  confirm(id: string, line: string): Promise<void> | undefined {
    if (this.privateMode || this.lines.get(id) === line || !/^[\w-]{1,50}\/line\/[a-f0-9]{24}$/.test(line)) return
    this.lines.delete(id)
    if (this.lines.size >= 256) this.lines.delete(this.lines.keys().next().value!)
    this.lines.set(id, line)
    // 进度可能正在写盘，交给同一写队列判断是否已经有历史。
    return this.save?.(id) ?? Promise.resolve()
  }
}

/** 单源目录有缺口、未覆盖目标或未知总集数已到末集时，仍需从完整目录找新集。 */
export function needsMoreEpisodes(available: Availability, expected: number | undefined, episode?: number, key?: string) {
  if (!available.episodes || available.episodeNumbers) return true
  if (key && !available.episodeKeys?.includes(key)) return true
  const position = key ? available.episodeKeys!.indexOf(key) + 1 : episode ?? 1
  if (position > available.episodes) return true
  return expected ? available.episodes < expected : position >= available.episodes
}

/** 单源查询超时就让出机会。即使插件不响应取消，也不能阻塞其他线路。 */
export async function firstCatalogue<T>(signal: AbortSignal | undefined, ms: number, load: (request: AbortSignal) => Promise<T>) {
  if (signal?.aborted) return
  const turn = deadline(signal, ms)
  try {
    let expire!: (value: undefined) => void
    const timeout = new Promise<undefined>(resolve => { expire = resolve })
    turn.signal.addEventListener('abort', () => expire(undefined), { once: true })
    return await Promise.race([load(turn.signal), timeout])
  } catch {
    // 单源目录失败交给完整查询处理。调用方核对原始路由是否已经被取消。
    return undefined
  } finally {
    turn.dispose()
  }
}
