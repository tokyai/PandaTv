import type { CollectionEpisodes, HistoryEntry, UserState } from '../contract/types'
import { extra } from '../copy.extra'
import type { PandaBridge, StateAction } from '../shared/api'
import { PlaybackLines } from '../shared/playback-lines'
import { initialUserState, parseUserState, reduceUser, savedListing } from '../shared/user-state'
import { storageRead, storageWrite } from './native-bridge'

const primaryKey = 'user-state'
const backupKey = 'user-state-backup'

function copyEntry(entry: HistoryEntry): HistoryEntry {
  return entry.catalogue ? { ...entry, catalogue: { ...entry.catalogue } } : { ...entry }
}

function copyEpisodes(value: CollectionEpisodes): CollectionEpisodes {
  const copy = { ...value }
  if (value.episodeNumbers) copy.episodeNumbers = value.episodeNumbers.slice()
  if (value.episodeKeys) copy.episodeKeys = value.episodeKeys.slice()
  return copy
}

// State is validated at the storage boundary and by the reducer. Copy the
// mutable fields without revalidating and sorting the entire library per reader.
function snapshot(state: UserState): UserState {
  const favoriteListings: UserState['favoriteListings'] = {}
  for (const id of Object.keys(state.favoriteListings)) favoriteListings[id] = { ...state.favoriteListings[id] }
  const settings = { ...state.settings }
  if (settings.danmuBlockWords) settings.danmuBlockWords = settings.danmuBlockWords.slice()
  const result: UserState = {
    favorites: state.favorites.slice(), favoriteListings, settings, searches: state.searches.slice(),
    history: state.history.map(copyEntry),
  }
  if (state.episodeHistory) result.episodeHistory = state.episodeHistory.map(copyEntry)
  if (state.chapterPresets) {
    result.chapterPresets = {}
    for (const [key, preset] of Object.entries(state.chapterPresets)) result.chapterPresets[key] = { ...preset }
  }
  if (state.collections) {
    result.collections = {}
    for (const [id, info] of Object.entries(state.collections)) {
      const copy = { ...info }
      if (info.baseline) copy.baseline = copyEpisodes(info.baseline)
      if (info.latest) copy.latest = copyEpisodes(info.latest)
      result.collections[id] = copy
    }
  }
  return result
}

export function mobileUserStore() {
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
      try { listener(snapshot(next)) }
      catch (error) { console.error('User state subscriber failed', error) }
    }
    return snapshot(next)
  }

  const user: PandaBridge['user'] = {
    get: () => run(async () => snapshot(await load())),
    dispatch: action => run(async () => {
      const next = reduceUser(await load(), action)
      if (state === next) return snapshot(next)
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
  const listing = (id: string) => run(async () => {
    const value = savedListing(await load(), id)
    return value && { ...value }
  })
  return { ...user, user, listing, playbackLines }
}
