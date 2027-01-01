import { useEffect, useMemo, useRef, useState } from 'react'
import { isFinished, playableEpisodes } from '../contract/rules'
import type { CollectionEpisodes, CollectionInfo, HistoryEntry, MediaItem } from '../contract/types'
import type { Availability, LibraryFailure, LibraryPage } from '../shared/api'
import { validCollectionEpisodes } from '../shared/user-state'
import { pageMemory } from './page-memory'

let nextRequest = 0

/** 只提取已发现的可播目录。资料库的预计总集数不能用来生成播放链接。 */
export function collectionCatalogue(item: Availability): CollectionEpisodes | undefined {
  if (!item.episodes) return
  const catalogue = { episodes: item.episodes, episodeNumbers: item.episodeNumbers, episodeKeys: item.episodeKeys }
  if (validCollectionEpisodes(catalogue)) return catalogue
}

function sameCatalogue(left: CollectionEpisodes | undefined, right: CollectionEpisodes) {
  if (!left || left.episodes !== right.episodes) return false
  if (left.episodeNumbers?.length !== right.episodeNumbers?.length) return false
  if (left.episodeKeys?.length !== right.episodeKeys?.length) return false
  if (left.episodeNumbers?.some((value, index) => value !== right.episodeNumbers?.[index])) return false
  return !left.episodeKeys?.some((key, index) => key !== right.episodeKeys?.[index])
}

/** 确认仅更新收藏的比较基准，保留分类和两种观看记录。 */
export function confirmCollection(current: CollectionEpisodes): CollectionInfo {
  return { count: current.episodes, baseline: current, latest: undefined }
}

/** 首次读到目录时补全旧收藏。旧最大集号仍有未确认的变化时保留它。 */
export function observeCollection(saved: CollectionInfo | undefined, current: CollectionEpisodes): CollectionInfo | undefined {
  if (sameCatalogue(saved?.latest ?? saved?.baseline, current)) return
  if (!saved || (!saved.baseline && (saved.count === undefined || saved.count === current.episodes))) {
    return confirmCollection(current)
  }
  if (sameCatalogue(saved.baseline, current)) return { latest: undefined }
  return { latest: current }
}

type EpisodeProgress = Map<number | string, HistoryEntry>

/** 每次历史变化只建一次索引。自动指向下一集的零时长记录不能覆盖已有进度。 */
export function indexCollectionHistory(history: HistoryEntry[], episodeHistory: HistoryEntry[] = []) {
  const byWork = new Map<string, EpisodeProgress>()
  for (const row of [...episodeHistory, ...history]) {
    if (!row.duration) continue
    let progress = byWork.get(row.id)
    if (!progress) {
      progress = new Map()
      byWork.set(row.id, progress)
    }
    const key = row.episodeKey ?? row.episode
    const previous = progress.get(key)
    if (!previous || previous.at < row.at) progress.set(key, row)
  }
  return byWork
}

export type CollectionStatus = {
  current: CollectionEpisodes
  added: number
  unwatched: number
  first?: { number: number; key?: string; resume: boolean }
}

/** 比较可播集合而非最大集号差值。旧目录缺少稳定期号时只认超出旧集号的新增。 */
export function collectionStatus(current: CollectionEpisodes, saved?: CollectionInfo, progress?: EpisodeProgress): CollectionStatus {
  const baseline = saved?.baseline
  const compareIdentities = baseline && Boolean(baseline.episodeKeys) === Boolean(current.episodeKeys)
  const known = new Set<number | string>()
  if (compareIdentities) {
    for (const number of playableEpisodes(baseline)) known.add(baseline.episodeKeys?.[number - 1] ?? number)
  }
  const count = baseline?.episodes ?? saved?.count ?? current.episodes
  const status: CollectionStatus = { current, added: 0, unwatched: 0 }
  for (const number of playableEpisodes(current)) {
    const key = current.episodeKeys?.[number - 1]
    const identity = key ?? number
    const added = compareIdentities ? !known.has(identity) : number > count
    if (added) status.added++
    const row = progress?.get(identity)
    if (row && isFinished(row)) continue
    status.unwatched++
    if (!status.first) status.first = { number, key, resume: Boolean(row?.position) }
  }
  return status
}

/** Read cached rows first, then enrich small groups; only requested pages issue network reads. */
export function usePagedLibrary(ids: string[], cacheKey: string, recovered: string[] = []) {
  const identity = useMemo(() => ids.join(',') + '|' + recovered.join(','), [ids, recovered])
  const [snapshot, setSnapshot] = useState(() => pageMemory.get(cacheKey)?.library)
  const [loading, setLoading] = useState(Boolean(ids.length && !snapshot))
  const [error, setError] = useState<unknown>(null)
  const control = useRef<{ more: () => void; retry: (id?: string) => void }>({ more: () => {}, retry: () => {} })

  useEffect(() => {
    let active = true, busy = false
    const request = `library-${++nextRequest}`
    const records = new Map<string, MediaItem>(snapshot?.items.map(item => [item.id, item]))
    const failed = new Map<string, LibraryFailure>(snapshot?.failures.map(failure => [failure.id, failure]))
    for (const id of recovered) failed.delete(id)
    // Keep the first unrequested ID as an anchor, even when the last visible row is removed and restored.
    const remaining: string[] = []
    let beforeLoaded = 0
    for (const id of ids) {
      if (records.has(id) || failed.has(id)) beforeLoaded = remaining.length
      else remaining.push(id)
    }
    let resume = remaining.length < ids.length
    const boundary = snapshot?.nextId ? remaining.indexOf(snapshot.nextId) : remaining.length
    // Rewatching the anchor can move it ahead of cards that are already visible.
    const insertCount = Math.max(beforeLoaded, boundary)
    // A LAN merge can prepend thousands of titles to a previously complete list.
    // Keep small edits in place, but restart paging for a bulk replacement.
    if (resume && insertCount > 30) {
      resume = false
      records.clear()
      failed.clear()
      remaining.length = 0
      remaining.push(...ids)
    }
    const inserted = resume ? remaining.splice(0, insertCount) : []
    let nextId: string | undefined = remaining[0]
    let requestedCount = 0
    let cursor: string | undefined
    const publish = () => {
      if (!active) return
      const items: MediaItem[] = []
      const failures: LibraryFailure[] = []
      for (const id of ids) {
        // The first unrequested row and everything after it have no cards yet.
        if (id === nextId) break
        const item = records.get(id)
        if (item) items.push(item)
        const failure = failed.get(id)
        if (failure) failures.push(failure)
      }
      const next = { items, failures, nextId }
      pageMemory.saveLibrary(cacheKey, next)
      setSnapshot(next)
    }
    const merge = (page: LibraryPage) => {
      for (const item of page.items) { records.set(item.id, item); failed.delete(item.id) }
      for (const failure of page.failures) failed.set(failure.id, failure)
      publish()
    }
    const enrich = async (pending: string[]) => {
      for (let at = 0; active && at < pending.length; at += 6) {
        const group = pending.slice(at, at + 6)
        try { merge(await window.panda.data.libraryPage(group, undefined, request)) }
        catch (problem) {
          if (!active) return
          for (const id of group) failed.set(id, { id, code: String((problem as { code?: string }).code ?? 'UNAVAILABLE') })
          publish()
        }
      }
    }
    const run = async (retryIds?: string[]) => {
      if (!active || busy) return
      busy = true; setLoading(true); setError(null)
      try {
        if (retryIds) await enrich(retryIds)
        else {
          const cached = await window.panda.data.libraryPage(remaining, cursor, request, true)
          if (!active) return
          requestedCount += cached.items.length + cached.failures.length + cached.pending.length
          cursor = cached.next ?? undefined
          nextId = cursor ? remaining[requestedCount] : undefined
          merge(cached)
          await enrich(cached.pending)
        }
      } catch (problem) { if (active) setError(problem) }
      finally { busy = false; if (active) setLoading(false) }
    }
    control.current = { more: () => { void run() }, retry: id => { void run(id ? [id] : [...failed.keys()]) } }
    setError(null)
    if (!resume && remaining.length) {
      if (snapshot) publish()
      void run()
    } else {
      publish()
      if (inserted.length) void run(inserted)
      else setLoading(false)
    }
    return () => { active = false; void window.panda.data.cancelLibrary(request).catch(() => {}) }
  }, [identity, cacheKey])
  const items = snapshot?.items ?? []
  const failures = snapshot?.failures ?? []
  const hasMore = Boolean(snapshot?.nextId)
  return { items, failures, loading, loaded: Boolean(snapshot), error, hasMore, more: () => control.current.more(), retry: (id?: string) => control.current.retry(id) }
}
