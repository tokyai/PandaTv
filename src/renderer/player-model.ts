import type { CatalogueIdentity, HistoryEntry, MediaItem, Playback, Quality } from '../contract/types'
import { historyRecord } from '../contract/rules'

export type BufferedRange = { start: number; end: number }

export function catalogueHint(item: MediaItem): CatalogueIdentity | undefined {
  if (!item.year || (!item.catalogueFallback && !item.id.startsWith('vod-'))) return
  return { title: item.title, year: item.year, ...(item.catalogueFallback && { catalogueFallback: true }),
    ...(item.hideFromRecommendations && { hideFromRecommendations: true }) }
}

export function playbackHistory(id: string, episode: number, position: number, duration: number, next: number | boolean | undefined, at = Date.now(), keys?: readonly string[]): HistoryEntry | null {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position) || position < 0) return null
  return { ...historyRecord(id, episode, Math.min(position, duration), duration, next, keys), at }
}
export function resolutionQuality(width: number, height: number): Quality | undefined {
  return width >= 3800 || height >= 2100 ? '4K' : width >= 1900 || height >= 1000 ? '1080P' : width >= 1200 || height >= 700 ? '720P' : width >= 600 || height >= 400 ? '480P' : undefined
}
export function bufferedRanges(buffered: TimeRanges, duration: number): BufferedRange[] {
  if (!Number.isFinite(duration) || duration <= 0) return []
  const ranges: BufferedRange[] = []
  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i)
    const end = buffered.end(i)
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue
    const range = { start: Math.max(0, start), end: Math.min(duration, end) }
    if (range.end > range.start) ranges.push(range)
  }
  // TimeRanges is ordered by start time. Preserve that order so disjoint HLS
  // segments remain visible without an extra sort on every progress event.
  return ranges
}

/** Returns only the downloaded timeline after the actual playhead, keeping gaps visible. */
export function unplayedBufferedRanges(ranges: readonly BufferedRange[], position: number, duration: number): BufferedRange[] {
  if (!Number.isFinite(duration) || duration <= 0) return []
  const playhead = Number.isFinite(position) ? Math.min(duration, Math.max(0, position)) : 0
  return ranges.map(range => ({ start: Math.max(playhead, range.start), end: Math.min(duration, range.end) }))
    .filter(range => range.end > range.start)
}

/** The furthest downloaded point is used for a single narrow-screen end marker. */
export function latestBufferedEnd(ranges: readonly BufferedRange[]): number | undefined {
  for (let i = ranges.length - 1; i >= 0; i--) {
    const range = ranges[i]
    if (Number.isFinite(range.end) && range.end > range.start) return range.end
  }
  return undefined
}
/** Only the range containing the playhead can supply the next frame. */
export function playbackBuffer(buffered: TimeRanges, position: number, duration: number) {
  for (let i = 0; i < buffered.length; i++) {
    const end = buffered.end(i)
    if (buffered.start(i) <= position && position <= end) {
      // Media tracks can end a fraction of a frame apart.
      return { ahead: end - position, bufferedToEnd: Number.isFinite(duration) && duration > 0 && end >= duration - 0.05 }
    }
  }
  return { ahead: 0, bufferedToEnd: false }
}

/** As on TV, leave ten seconds of uninterrupted playback for the current episode. */
export function canPrepareNext(video: Pick<HTMLMediaElement, 'paused' | 'seeking' | 'ended' | 'duration' | 'currentTime' |
  'playbackRate' | 'buffered' | 'readyState' | 'HAVE_ENOUGH_DATA'>,
  end = video.duration) {
  if (video.paused || video.seeking || video.ended || video.playbackRate <= 0) return false
  const remaining = end - video.currentTime
  if (!(remaining > 0 && remaining <= 90)) return false
  const ranges = video.buffered
  // Native WebKit can play a complete file without publishing any TimeRanges.
  // Trust its play-through estimate only when no actual ranges are available.
  if (!ranges.length) return video.readyState === video.HAVE_ENOUGH_DATA && video.currentTime > 0
  const buffer = playbackBuffer(ranges, video.currentTime, end)
  return buffer.bufferedToEnd || buffer.ahead >= 10 * video.playbackRate
}

/** Only a suspended player may keep resetting the progress deadline.
 * A seek can stay pending indefinitely if its range request never completes. */
export function playbackWatch(video: Pick<HTMLMediaElement, 'paused' | 'ended' | 'seeking'>, started: boolean, stillMs: number, limitMs: number) {
  if (video.paused || video.ended) return 'idle'
  if (!video.seeking) return 'sample'
  return started && stillMs >= limitMs ? 'timeout' : 'seeking'
}

/** Keep the last high-water mark through sub-second clock corrections.
 * A larger rewind starts a new timeline, as on TV. */
export function playbackProgress(previous: number, current: number, seeking: boolean): number | undefined {
  if (seeking || !Number.isFinite(current) || current < 0) return undefined
  if (!Number.isFinite(previous) || previous < 0) return current
  const delta = current - previous
  return delta > 0.05 || delta <= -1 ? current : undefined
}

export function needsStartupSeek(current: number, target: number, format: Playback['format'],
  options: { initial: boolean; appleMobile: boolean; reattaching: boolean; paused: boolean }): boolean {
  if (target === 0 && format === 'mp4' && options.initial && !options.appleMobile && !options.reattaching) return false
  // A paused line switch keeps its exact frame; playing switches tolerate a second near the start.
  return Math.abs(current - target) > (options.paused ? 0.1 : 1)
}

/** The highest-bitrate level carrying the requested picture, or undefined where the source lacks it. */
export function qualityLevelIndex(levels: Array<{ quality?: Quality; index: number; bitrate?: number }>, target: Quality | undefined): number | undefined {
  if (!target) return undefined
  const matches = levels.filter(level => level.quality === target)
  if (!matches.length) return undefined
  return matches.reduce((best, level) => (level.bitrate ?? 0) > (best.bitrate ?? 0) ? level : best).index
}
