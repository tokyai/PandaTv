import { expect, it } from 'vitest'
import { lowerQuality, matchingTrack, type ViewingChoices } from '../src/renderer/playback-preferences'
import { RebufferWindow } from '../src/renderer/player-media'
import { restoreTracks, selectAudio, selectSubtitle, type NativeVideo } from '../src/renderer/playback-tracks'

function stall(window: RebufferWindow, now: number) {
  window.progress(3)
  window.progress(3.25)
  return window.waiting(now)
}

it('counts only distinct waits after playback advanced, not startup or paused and seeking transitions', () => {
  const samples = new RebufferWindow()
  expect(samples.waiting(1)).toBe(false)
  samples.progress(1)
  samples.progress(2)
  samples.reset()
  expect(samples.waiting(3000)).toBe(false)
  expect(stall(samples, 5000)).toBe(false)
  expect(samples.waiting(5001)).toBe(false)
  samples.progress(15)
  expect(samples.waiting(6000)).toBe(false)
  expect(stall(samples, 12000)).toBe(false)
  expect(stall(samples, 65000)).toBe(true)
  expect(stall(samples, 66000)).toBe(false)
})

it('expires a wait after 60 seconds and clears previous quality and source history', () => {
  const samples = new RebufferWindow()
  expect(stall(samples, 10)).toBe(false)
  expect(stall(samples, 12000)).toBe(false)
  expect(stall(samples, 60011)).toBe(false)
  samples.reset(true)
  expect(stall(samples, 62000)).toBe(false)
})

it('offers the nearest real lower level, never an unavailable quality or a single-level source', () => {
  expect(lowerQuality('4K', ['480P', '4K', '720P'])).toBe('720P')
  expect(lowerQuality('1080P', ['1080P', '480P'])).toBe('480P')
  expect(lowerQuality('480P', ['1080P', '480P'])).toBeUndefined()
  expect(lowerQuality('1080P', ['720P'])).toBeUndefined()
  expect(lowerQuality(undefined, ['1080P', '480P'])).toBeUndefined()
})

it('matches language, regional tag and role independently of track order and falls back to the default if absent', () => {
  const wanted = { language: 'zh_Hant', label: '主要', channels: '6', characteristics: 'main' }
  const tracks = [
    { language: 'en', label: '主要' },
    { language: 'zh-Hans', label: '主要' },
    { language: 'zh-Hant', label: '旁白' },
    { language: 'zh-Hant', label: '主要', channels: '2' },
    { ...wanted, language: 'zho-Hant' },
  ]
  expect(matchingTrack(wanted, tracks)).toBe(4)
  expect(matchingTrack(wanted, tracks.slice(0, 1))).toBeUndefined()
  expect(matchingTrack({ language: 'en-US' }, [{ language: 'eng' }])).toBe(0)
  expect(matchingTrack({ label: 'English' }, [{ label: ' english ' }])).toBe(0)
  expect(matchingTrack({}, [{}])).toBeUndefined()
  expect(matchingTrack({ language: 'en', forced: false }, [
    { language: 'en', forced: true }, { language: 'en', forced: false },
  ])).toBe(1)
})

function nativeMedia(languages: string[]) {
  const audioTracks = languages.map((language, index) => ({ language, label: language, enabled: index === 0 }))
  const textTracks = languages.map((language, index) => ({ language, label: language, kind: 'subtitles', mode: index ? 'disabled' : 'showing' }))
  return { audioTracks, textTracks } as unknown as NativeVideo
}

it('restores native tracks across episode and source changes, not across sessions, and remembers subtitles off', () => {
  const preferences: ViewingChoices = {}
  const first = nativeMedia(['zh', 'en'])
  selectAudio(first, null, 1, preferences)
  selectSubtitle(first, null, 1, preferences)
  const missing = nativeMedia(['ja', 'zh'])
  restoreTracks(missing, null, preferences)
  expect(missing.audioTracks![0].enabled).toBe(true)
  expect(missing.textTracks[0].mode).toBe('showing')
  const reordered = nativeMedia(['fr', 'zh', 'en'])
  restoreTracks(reordered, null, preferences)
  expect(reordered.audioTracks![2].enabled).toBe(true)
  expect(reordered.textTracks[2].mode).toBe('showing')
  selectSubtitle(reordered, null, -1, preferences)
  restoreTracks(first, null, preferences)
  expect(first.textTracks[1].mode).toBe('disabled')
  const fresh = nativeMedia(['zh', 'en'])
  restoreTracks(fresh, null, {})
  expect(fresh.textTracks[0].mode).toBe('showing')
  expect(fresh.audioTracks![0].enabled).toBe(true)
})
