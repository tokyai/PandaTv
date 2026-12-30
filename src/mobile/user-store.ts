import type { UserState } from '../contract/types'
import { extra } from '../copy.extra'
import type { PandaBridge, StateAction } from '../shared/api'
import { PlaybackLines } from '../shared/playback-lines'
import { initialUserState, parseUserState, reduceUser } from '../shared/user-state'
import { storageRead, storageWrite } from './native-bridge'

const primaryKey = 'user-state'
const backupKey = 'user-state-backup'

export function mobileUserStore(): PandaBridge['user'] & { playbackLines: PlaybackLines } {
  let saved: string | null
  let state: UserState | undefined
  let corrupt: string | undefined
  let archiveId = 0
  let queue: Promise<unknown> = Promise.resolve()
  const listeners = new Set<(state: UserState) => void>()
  const playbackLines = new PlaybackLines(queueLines)

  function queueLines(id: string) {
    return run(async () => {
      const current = await load()
      if (!playbackLines.resume(id)) return
      const encoded = playbackLines.encode(current)
      await storageWrite(primaryKey, encoded)
      saved = encoded
    })
  }

  function run<T>(action: () => Promise<T>): Promise<T> {
    const result = queue.then(action)
    queue = result.catch(() => {})
    return result
  }

  async function load(): Promise<UserState> {
    if (state) return state
    try { saved = await storageRead(primaryKey) }
    catch { throw new Error(extra.stateCorrupt) }
    corrupt = undefined
    try {
      state = saved === null ? initialUserState() : parseUserState(saved)
      playbackLines.load(state, saved)
      return state
    }
    catch {
      corrupt = saved ?? undefined
      throw new Error(extra.stateCorrupt)
    }
  }

  async function backup(): Promise<UserState | undefined> {
    try {
      const value = await storageRead(backupKey)
      return value === null ? undefined : parseUserState(value)
    } catch { return undefined }
  }

  async function persist(next: UserState, beforeWrite: (encoded: string) => Promise<void>, action?: StateAction): Promise<UserState> {
    const encoded = playbackLines.encode(next)
    try {
      await beforeWrite(encoded)
      await storageWrite(primaryKey, encoded)
    } catch { throw new Error(extra.saveError) }
    saved = encoded
    corrupt = undefined
    state = next
    if (action) playbackLines.update(next, action)
    else playbackLines.load(next, encoded)
    for (const listener of listeners) {
      try { listener(parseUserState(encoded)) }
      catch (error) { console.error('User state subscriber failed', error) }
    }
    return parseUserState(encoded)
  }

  return {
    playbackLines,
    get: () => run(async () => {
      await load()
      return saved === null ? initialUserState() : parseUserState(saved)
    }),
    dispatch: action => run(async () => {
      const next = reduceUser(await load(), action)
      if (state === next) return parseUserState(JSON.stringify(next))
      // 先覆盖恢复备份，再提交主文件，任一步失败都不会报告清除成功。
      const previous = action.type === 'history:purge' ? null : saved
      return persist(next, encoded => storageWrite(backupKey, previous ?? encoded), action)
    }),
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    recovery: () => run(async () => ({ needed: corrupt !== undefined, canRestore: corrupt !== undefined && !!await backup(), canExport: false })),
    recover: restore => run(async () => {
      const original = corrupt
      if (original === undefined) throw new Error(extra.stateCorrupt)
      const next = restore ? await backup() : initialUserState()
      if (!next) throw new Error(extra.stateCorrupt)
      return persist(next, () => storageWrite(`user-state-corrupt-${Date.now()}-${++archiveId}`, original))
    }),
    exportRecovery: async () => ({ status: 'cancelled' }),
  }
}
