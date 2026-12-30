import type { Quality, Settings, Speed } from '../contract/types'
import { QUALITIES } from '../contract/constants'
import type { VideoFitMode } from './video-frame'

export type TrackChoice = {
  language?: string
  label?: string
  kind?: string
  channels?: string
  forced?: boolean
  characteristics?: string
}

export type ViewingChoices = {
  declineLowerQuality?: boolean
  audio?: TrackChoice
  subtitles?: TrackChoice | 'off'
}

/** 只使用本条线路实际公布的档位，不从用户设置推测当前画质。 */
export function lowerQuality(current: Quality | undefined, available: readonly Quality[]) {
  if (!current || !available.includes(current)) return
  for (const quality of QUALITIES.slice(QUALITIES.indexOf(current) + 1)) {
    if (available.includes(quality)) return quality
  }
}

function languageTag(language?: string) {
  const tag = language?.trim().toLowerCase().replace(/_/g, '-')
  if (!tag || tag === 'und') return ''
  const codes: Record<string, string> = { eng: 'en', zho: 'zh', chi: 'zh', jpn: 'ja', kor: 'ko' }
  const [base, ...parts] = tag.split('-')
  return [codes[base] ?? base, ...parts].join('-')
}

/** 保存的是轨道描述，不是序号。找不到对应语言或无语言时的同名轨道就交给播放器使用默认值。 */
export function matchingTrack(wanted: TrackChoice, tracks: readonly TrackChoice[]): number | undefined {
  const language = languageTag(wanted.language)
  const name = wanted.label?.trim().toLowerCase()
  let best: number | undefined
  let bestScore = -1
  for (const [index, track] of tracks.entries()) {
    const candidate = languageTag(track.language)
    const sameName = Boolean(name && name === track.label?.trim().toLowerCase())
    if (language && candidate) {
      if (candidate.split('-')[0] !== language.split('-')[0]) continue
    } else if (!sameName) continue
    let score = language && candidate === language ? 16 : 0
    if (sameName) score += 8
    if (track.characteristics === wanted.characteristics && track.kind === wanted.kind) score += 4
    if (Boolean(track.forced) === Boolean(wanted.forced)) score += 2
    if (track.channels === wanted.channels) score++
    if (score > bestScore) {
      best = index
      bestScore = score
    }
  }
  return best
}

/** A player's temporary choices survive episodes, until the viewer explicitly saves a new default. */
export class PlaybackPreferences {
  speed?: Speed
  activeSpeed?: Speed
  quality?: Quality
  videoFitMode?: VideoFitMode
  private defaultQuality?: Quality
  private defaultSpeed?: Speed

  observeDefaults(settings: { quality: Quality; speed?: Speed }) {
    if (this.defaultQuality !== undefined && this.defaultQuality !== settings.quality) this.quality = undefined
    this.defaultQuality = settings.quality
    if (settings.speed !== undefined) {
      if (this.defaultSpeed !== undefined && this.defaultSpeed !== settings.speed) { this.speed = undefined; this.activeSpeed = undefined }
      this.defaultSpeed = settings.speed
    }
  }

  defaultsSaved(patch: Partial<Settings>) {
    if (patch.quality !== undefined) { this.quality = undefined; this.defaultQuality = patch.quality }
    if (patch.speed !== undefined) { this.speed = undefined; this.activeSpeed = undefined; this.defaultSpeed = patch.speed }
  }

  wantedQuality(settings: { quality: Quality }) {
    this.observeDefaults(settings)
    return this.quality ?? settings.quality
  }
}

export const playbackPreferences = new PlaybackPreferences()
