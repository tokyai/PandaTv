import {
  DANMU_AREAS,
  DANMU_COLOR_MODES,
  DANMU_MAX_BLOCK_WORD_LENGTH,
  DANMU_MAX_BLOCK_WORDS,
  DANMU_SPEEDS,
  DEFAULT_SETTINGS,
  FULLSCREEN_CLOCK_MODES,
  QUALITIES,
  SPEEDS,
} from '../contract/constants'
import type { ChapterPreset, CollectionEpisodes, CollectionInfo, CatalogueIdentity, HistoryEntry, Settings, UserState } from '../contract/types'
import type { StateAction } from './api'
import { catalogueIdentity } from './playback-rules'

const idPattern = /^(?:db-\d{1,16}|vod-[a-f0-9]{24})$/

export function validId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !idPattern.test(value)) throw new Error('INVALID_INPUT')
}

const finite = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max

export function latestHistoryTime() { return Date.now() + 60_000 }

export function validateHistory(value: unknown, maxTime = latestHistoryTime()): HistoryEntry {
  if (!value || typeof value !== 'object') throw new Error('INVALID_INPUT')
  const e = value as HistoryEntry
  validId(e.id)
  if (
    !Number.isInteger(e.episode) ||
    !finite(e.episode, 1, 100000) ||
    !finite(e.duration, 0, 604800) ||
    !finite(e.position, 0, e.duration) ||
    !finite(e.at, 0, maxTime)
  ) {
    throw new Error('INVALID_INPUT')
  }
  if (e.episodeKey !== undefined && (typeof e.episodeKey !== 'string' || !/^[a-f0-9]{64}$/.test(e.episodeKey))) {
    throw new Error('INVALID_INPUT')
  }
  const catalogue = catalogueIdentity(e.id, e.catalogue)
  return {
    ...(catalogue && { catalogue }),
    id: e.id,
    episode: e.episode,
    position: e.position,
    duration: e.duration,
    at: e.at,
    ...(e.episodeKey ? { episodeKey: e.episodeKey } : {}),
  }
}

function normalizeBlockWordsPatch(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > DANMU_MAX_BLOCK_WORDS) return null
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') return null
    const word = item.trim()
    if (!word || word.length > DANMU_MAX_BLOCK_WORD_LENGTH) return null
    const key = word.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(word)
  }
  return out
}

function settingsPatch(value: unknown): Partial<Settings> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_INPUT')
  const result: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(value)) {
    if (key === 'danmuBlockWords') {
      const normalized = normalizeBlockWordsPatch(field)
      if (!normalized) throw new Error('INVALID_INPUT')
      result[key] = normalized
      continue
    }
    if (key === 'fullscreenClock') {
      const mode = FULLSCREEN_CLOCK_MODES.find(mode => mode === field)
      if (!mode) throw new Error('INVALID_INPUT')
      result.fullscreenClock = mode
      continue
    }
    if (key === 'statusBar' || key === 'pipMode' || key === 'holdSpeed') {
      const choices: unknown[] = key === 'statusBar' ? ['controls', 'hidden', 'visible', 'top'] : ['manual', 'auto', 'off']
      if (key === 'holdSpeed' ? field !== 2 && field !== 3 : !choices.includes(field)) throw new Error('INVALID_INPUT')
      result[key] = field
      continue
    }
    const valid = ['autoNext', 'skipIntro', 'muted', 'danmuEnabled', 'lanHistory', 'pairedOnly', 'mobilePreload', 'privateMode', 'backgroundAudio', 'loopEpisode'].includes(key)
      ? typeof field === 'boolean'
      : key === 'volume'
        ? finite(field, 0, 1)
        : key === 'danmuOpacity'
          ? finite(field, 0.2, 1)
          : key === 'danmuFontSize'
            ? finite(field, 14, 36) && Number.isInteger(field)
            : key === 'danmuArea'
              ? (DANMU_AREAS as readonly number[]).includes(field as number)
              : key === 'danmuSpeed'
                ? (DANMU_SPEEDS as readonly number[]).includes(field as number)
                : key === 'danmuColorMode'
                  ? (DANMU_COLOR_MODES as readonly string[]).includes(field as string)
                  : key === 'speed'
                    ? SPEEDS.includes(field as Settings['speed'])
                    : key === 'quality'
                      ? QUALITIES.includes(field as Settings['quality'])
                      : false
    if (!valid) throw new Error('INVALID_INPUT')
    result[key] = field
  }
  return result
}

function loadSettings(value: unknown): Partial<Settings> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const result: Partial<Settings> = {}
  for (const [key, field] of Object.entries(value)) {
    try {
      Object.assign(result, settingsPatch({ [key]: field }))
    } catch {
      /* Unknown or invalid values keep the default. */
    }
  }
  return result
}

export function initialUserState(): UserState {
  return { favorites: [], favoriteListings: {}, history: [], searches: [], settings: { ...DEFAULT_SETTINGS } }
}

export function savedListing(state: UserState, id: string) {
  return state.favoriteListings[id] ?? state.history.find(entry => entry.id === id)?.catalogue
}

// Only fill missing metadata for IDs that are still favorites when the write commits.
function withFavoriteListings(state: UserState, lookup: (id: string) => CatalogueIdentity | undefined): UserState {
  let listings = state.favoriteListings
  for (const id of state.favorites) {
    if (listings[id]) continue
    const listing = lookup(id)
    if (!listing) continue
    if (listings === state.favoriteListings) listings = { ...listings }
    listings[id] = listing
  }
  return listings === state.favoriteListings ? state : { ...state, favoriteListings: listings }
}

// Older favorites only kept the ID. Capture cached metadata while it is still available.
export async function restoreFavoriteListings(
  user: { get(): UserState | Promise<UserState>; dispatch(action: StateAction): Promise<UserState> },
  cachedListing: (id: string) => Promise<unknown>,
) {
  const state = await user.get()
  const missing = state.favorites.filter(id => id.startsWith('vod-') && !state.favoriteListings[id])
  if (!missing.length) return
  const listings: Record<string, CatalogueIdentity> = {}
  // Older profiles can contain 10,000 IDs. Bound outstanding reads and give
  // startup rendering a turn even if the cache resolves entirely in memory.
  const batchSize = 32
  let failures = 0
  for (let start = 0; start < missing.length; start += batchSize) {
    if (start && start % 256 === 0) await new Promise(resolve => setTimeout(resolve, 0))
    await Promise.all(missing.slice(start, start + batchSize).map(async id => {
      try {
        const listing = catalogueIdentity(id, await cachedListing(id))
        if (listing) listings[id] = listing
      } catch { failures++ }
    }))
  }
  if (failures) console.info('[metadata] Could not read cached favorites:', failures)
  if (Object.keys(listings).length) await user.dispatch({ type: 'favorite:restore', listings })
}

function validPreset(key: string, value: ChapterPreset) {
  return /^(db-\d{1,16}|vod-[a-f0-9]{24}):[\w.%-]{1,384}$/.test(key) &&
    value && finite(value.intro, 0, 3600) && finite(value.outro, 0, 3600)
}

/** 只接收播放接口支持的集号和稳定期号，防止损坏的目录影响整页收藏。 */
export function validCollectionEpisodes(value: CollectionEpisodes) {
  if (!value || !Number.isInteger(value.episodes) || !finite(value.episodes, 1, 10000)) return false
  if (Object.keys(value).some(key => !['episodes', 'episodeNumbers', 'episodeKeys'].includes(key))) return false
  const { episodes, episodeNumbers, episodeKeys } = value
  if (episodeNumbers !== undefined) {
    if (!Array.isArray(episodeNumbers) || episodeNumbers.length > episodes) return false
    let previous = 0
    for (const number of episodeNumbers) {
      if (!Number.isInteger(number) || number <= previous || number > episodes) return false
      previous = number
    }
  }
  if (episodeKeys !== undefined) {
    if (!Array.isArray(episodeKeys) || episodeKeys.length !== episodes) return false
    for (const key of episodeKeys) {
      if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) return false
    }
  }
  return true
}

function validCollection(value: CollectionInfo) {
  return value && typeof value === 'object' &&
    (value.folder === undefined || (typeof value.folder === 'string' && value.folder.length <= 32)) &&
    (value.count === undefined || (Number.isInteger(value.count) && finite(value.count, 0, 100000))) &&
    (value.baseline === undefined || validCollectionEpisodes(value.baseline)) &&
    (value.latest === undefined || validCollectionEpisodes(value.latest)) &&
    (value.weekday === undefined || (Number.isInteger(value.weekday) && finite(value.weekday, 0, 6)))
}

/** 稳定期号优先，目录重新排序后仍能找到原来的断点。 */
export function sameEpisode(a: HistoryEntry, b: Pick<HistoryEntry, 'id' | 'episode' | 'episodeKey'>) {
  if (a.id !== b.id) return false
  if (a.episodeKey || b.episodeKey) return a.episodeKey === b.episodeKey
  return a.episode === b.episode
}

function localDetails(saved: UserState, favoriteIds: string[]): Partial<UserState> {
  const details: Partial<UserState> = {}
  if (Array.isArray(saved.episodeHistory)) {
    const episodes: HistoryEntry[] = []
    for (const row of saved.episodeHistory.slice(0, 3000)) {
      try { episodes.push(validateHistory(row, Number.MAX_SAFE_INTEGER)) }
      catch { /* 单集数据损坏时保留其他集。 */ }
    }
    details.episodeHistory = episodes
  }
  if (saved.chapterPresets) {
    details.chapterPresets = {}
    for (const [key, value] of Object.entries(saved.chapterPresets).slice(-1000)) {
      if (validPreset(key, value)) details.chapterPresets[key] = { intro: value.intro, outro: value.outro }
    }
  }
  if (saved.collections) {
    details.collections = {}
    const favorites = new Set(favoriteIds)
    for (const [id, value] of Object.entries(saved.collections)) {
      if (!favorites.has(id) || !value) continue
      const { baseline, latest, ...rest } = value
      const info: CollectionInfo = rest
      if (!validCollection(info)) continue
      if (baseline && validCollectionEpisodes(baseline)) info.baseline = baseline
      if (latest && validCollectionEpisodes(latest)) info.latest = latest
      details.collections[id] = info
    }
  }
  return details
}

export function parseUserState(text: string): UserState {
  const saved = JSON.parse(text) as UserState
  if (!saved || !Array.isArray(saved.favorites) || !Array.isArray(saved.history) || !Array.isArray(saved.searches)) {
    throw new Error('STATE_CORRUPT')
  }
  // An invalid legacy row must not make other favorites and progress unreadable.
  const validFavorites = saved.favorites.filter(id => typeof id === 'string' && idPattern.test(id))
  const favorites = [...new Set(validFavorites)].slice(0, 10000)
  const latest = new Map<string, HistoryEntry>()
  for (const raw of saved.history) {
    try {
      const entry = validateHistory(raw, Number.MAX_SAFE_INTEGER)
      latest.set(entry.id, mergeProgress(latest.get(entry.id), entry, 'sync'))
    } catch { /* Keep the other playable records. */ }
  }
  const history = [...latest.values()].sort((a, b) => b.at - a.at).slice(0, 10000)
  const searches = saved.searches.filter(q => typeof q === 'string' && q.length <= 200).map(q => q.trim()).filter(Boolean)
  const settings = loadSettings(saved.settings)
  // 无法识别的配对模式需要重新确认，不能按旧版开放模式启动。
  if (saved.settings && 'pairedOnly' in Object(saved.settings) && typeof saved.settings.pairedOnly !== 'boolean') settings.lanHistory = false
  return withFavoriteListings({
    ...localDetails(saved, favorites),
    favorites,
    favoriteListings: {},
    history,
    searches: [...new Set(searches)].slice(0, 8),
    settings: { ...DEFAULT_SETTINGS, ...settings },
  }, id => catalogueIdentity(id, saved.favoriteListings?.[id]) ?? latest.get(id)?.catalogue)
}

export function reduceUser(state: UserState, action: StateAction): UserState {
  if (!action || typeof action !== 'object') throw new Error('INVALID_INPUT')
  if (state.settings.privateMode && (action.type === 'history:record' || action.type === 'search:add')) return state
  switch (action.type) {
    case 'chapters': {
      const { key, value } = action
      if (!validPreset(key, value)) throw new Error('INVALID_INPUT')
      const chapterPresets = { ...state.chapterPresets }
      if (!value.intro && !value.outro) delete chapterPresets[key]
      else chapterPresets[key] = { intro: value.intro, outro: value.outro }
      const keys = Object.keys(chapterPresets)
      if (keys.length > 1000) delete chapterPresets[keys[0]]
      return { ...state, chapterPresets }
    }
    case 'collection': {
      validId(action.id)
      if (!state.favorites.includes(action.id) || !validCollection(action.value)) throw new Error('INVALID_INPUT')
      const value = { ...state.collections?.[action.id], ...action.value }
      return { ...state, collections: { ...state.collections, [action.id]: value } }
    }
    case 'favorite':
    case 'favorite:remove': {
      validId(action.id)
      const exists = state.favorites.includes(action.id)
      if (action.type === 'favorite:remove' && !exists && !state.favoriteListings[action.id]) return state
      const favoriteListings = { ...state.favoriteListings }
      if (action.type === 'favorite:remove' || exists) {
        delete favoriteListings[action.id]
        if (state.collections?.[action.id]) {
          const collections = { ...state.collections }
          delete collections[action.id]
          state = { ...state, collections }
        }
        return { ...state, favorites: state.favorites.filter(id => id !== action.id), favoriteListings }
      }
      const favorites = [action.id, ...state.favorites]
      if (favorites.length > 10000) delete favoriteListings[favorites.pop()!]
      const listing = catalogueIdentity(action.id, action.catalogue) ?? savedListing(state, action.id)
      if (listing) favoriteListings[action.id] = listing
      if (action.baseline !== undefined) {
        if (!validCollectionEpisodes(action.baseline)) throw new Error('INVALID_INPUT')
        const info = { count: action.baseline.episodes, baseline: action.baseline }
        return { ...state, favorites, favoriteListings, collections: { ...state.collections, [action.id]: info } }
      }
      if (action.count && validCollection({ count: action.count })) {
        return { ...state, favorites, favoriteListings, collections: { ...state.collections, [action.id]: { count: action.count } } }
      }
      return { ...state, favorites, favoriteListings }
    }
    case 'favorite:restore':
      return withFavoriteListings(state, id => catalogueIdentity(id, action.listings?.[id]))
    case 'history:record':
    case 'history:restore': {
      const restore = action.type === 'history:restore'
      const incoming = validateHistory(action.entry, restore ? Number.MAX_SAFE_INTEGER : undefined)
      const old = state.history.find(h => h.id === incoming.id)
      const entry = mergeProgress(old, incoming, restore ? 'restore' : 'record')
      if (entry === old) return state
      const next = {
        ...state,
        history: [entry, ...state.history.filter(h => h.id !== entry.id)]
          .sort((a, b) => b.at - a.at)
          .slice(0, 10000),
      }
      if (action.type === 'history:record' && action.watched) {
        const watched = validateHistory(action.watched)
        if (watched.id !== entry.id || watched.at !== entry.at) throw new Error('INVALID_INPUT')
        const previous = state.episodeHistory ?? []
        next.episodeHistory = [watched, ...previous.filter(row => !sameEpisode(row, watched))].slice(0, 3000)
      }
      if (entry.catalogue && !state.favoriteListings[entry.id] && state.favorites.includes(entry.id)) {
        next.favoriteListings = { ...state.favoriteListings, [entry.id]: entry.catalogue }
      }
      return next
    }
    case 'history:remove': {
      validId(action.id)
      const history = state.history.filter(h => h.id !== action.id)
      const episodeHistory = state.episodeHistory?.filter(h => h.id !== action.id)
      if (history.length === state.history.length && episodeHistory?.length === state.episodeHistory?.length) return state
      return { ...state, history, episodeHistory }
    }
    case 'history:clear':
      if (!state.history.length && !state.episodeHistory?.length) return state
      return { ...state, history: [], episodeHistory: [] }
    case 'history:purge':
      return { ...state, history: [], episodeHistory: [], searches: [] }
    case 'history:merge': {
      if (!state.settings.lanHistory || state.settings.privateMode || Boolean(action.paired) !== Boolean(state.settings.pairedOnly) || !Array.isArray(action.entries) || action.entries.length > 10000) throw new Error('INVALID_INPUT')
      const byId = new Map(state.history.map(entry => [entry.id, entry]))
      const latest = latestHistoryTime()
      let changed = false
      for (const raw of action.entries) {
        const entry = validateHistory(raw, latest)
        if (!Number.isSafeInteger(entry.at)) throw new Error('INVALID_INPUT')
        const old = byId.get(entry.id)
        const merged = mergeProgress(old, entry, 'sync')
        if (merged !== old) {
          byId.set(entry.id, merged)
          changed = true
        }
      }
      if (!changed) return state
      const history = [...byId.values()].sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1)).slice(0, 10000)
      return withFavoriteListings({ ...state, history }, id => byId.get(id)?.catalogue)
    }
    case 'search:add': {
      if (typeof action.query !== 'string' || action.query.length > 200) throw new Error('INVALID_INPUT')
      const query = action.query.trim()
      if (!query || state.searches[0] === query) return state
      return { ...state, searches: [query, ...state.searches.filter(q => q !== query)].slice(0, 8) }
    }
    case 'search:clear':
      return state.searches.length ? { ...state, searches: [] } : state
    case 'settings': {
      const patch = settingsPatch(action.patch)
      // 切换协议前必须先关闭监听，避免旧连接跨模式交换记录。
      if (patch.pairedOnly !== undefined && patch.pairedOnly !== Boolean(state.settings.pairedOnly) &&
        (state.settings.lanHistory || patch.lanHistory)) throw new Error('SYNC_ACTIVE')
      // Returning the same state skips disk writes and preserves the previous backup.
      const changed = (Object.keys(patch) as (keyof Settings)[]).some(key => {
        const previous = state.settings[key], next = patch[key]
        if (Array.isArray(previous) && Array.isArray(next)) {
          return previous.length !== next.length || previous.some((word, i) => word !== next[i])
        }
        return previous !== next
      })
      return changed ? { ...state, settings: { ...state.settings, ...patch } } : state
    }
    default:
      throw new Error('INVALID_INPUT')
  }
}

// Local saves and LAN merges use the same tie-breaks. Older rows can still supply a missing title.
export function mergeProgress(old: HistoryEntry | undefined, incoming: HistoryEntry, mode: 'record' | 'restore' | 'sync' = 'record') {
  if (!old) return incoming
  // Only actual local playback can supersede a save from before a clock rollback.
  const replace = mode === 'restore' || (mode === 'record' && old.at > latestHistoryTime())
  const winner = replace || compareProgress(incoming, old) > 0 ? incoming : old
  const catalogue = old.catalogue ?? incoming.catalogue
  return winner.catalogue || !catalogue ? winner : { ...winner, catalogue }
}

function compareProgress(a: HistoryEntry, b: HistoryEntry) {
  return a.at - b.at || a.episode - b.episode || a.position - b.position || a.duration - b.duration ||
    ((a.episodeKey ?? '') > (b.episodeKey ?? '') ? 1 : 0)
}
