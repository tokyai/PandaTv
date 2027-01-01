import { expect, it } from 'vitest'
import { closestFrame, downloadLabel, measureDownload, previewTime, scrubPoint, videoDownload } from '../src/renderer/player-media'
import { playbackBuffer } from '../src/renderer/player-model'

it('keeps a long film anchored when lifting, fine scrubbing, lowering and releasing', () => {
  const start = scrubPoint(undefined, 0.5, 0, 7200)
  const lifted = scrubPoint(start, 0.5, 45, 7200)
  const moved = scrubPoint(lifted, 0.6, 36, 7200)
  const lowered = scrubPoint(moved, 0.6, 10, 7200)
  const release = scrubPoint(lowered, 0.6, 0, 7200)

  expect(lifted).toMatchObject({ fine: true, position: 3600 })
  expect(moved).toMatchObject({ fine: true, position: 3606 })
  expect(scrubPoint(moved, 0.601, 0, 7200).position).toBeCloseTo(3606.06)
  expect(release).toMatchObject({ fine: false, position: 3606 })
  expect(previewTime(release.position)).toBe('1:00:06.0')
})

it('scales fine movement for short clips, clamps both ends and shows tenths without rolling over', () => {
  const start = scrubPoint(undefined, 0.25, 0, 30)
  const fine = scrubPoint(start, 0.75, 60, 30)

  expect(fine.position).toBe(9)
  const lowered = scrubPoint(fine, 0.75, 0, 30)
  expect(scrubPoint(lowered, 0, 0, 30).position).toBe(0)
  expect(scrubPoint(undefined, 1.2, 0, 30).position).toBe(30)
  expect(previewTime(59.98)).toBe('00:59.9')
  expect(previewTime(60)).toBe('01:00.0')
})

it('uses the nearest real sample even after a backward seek and never bridges unsampled gaps', () => {
  const times = [82.4, 83.6, 20.1, 21.2]

  expect(closestFrame(times, 20.6)).toBe(2)
  expect(closestFrame(times, 21)).toBe(3)
  expect(closestFrame(times, 50)).toBe(-1)
  expect(closestFrame(times, Number.NaN)).toBe(-1)
  expect(closestFrame([], 21)).toBe(-1)
})

it('counts only the continuous range ahead of the playhead, independently of transfer speed', () => {
  const ranges: TimeRanges = {
    length: 2,
    start(index) { return [0, 20][index] },
    end(index) { return [12.5, 55][index] },
  }

  expect(playbackBuffer(ranges, 10, 60).ahead).toBe(2.5)
  expect(playbackBuffer(ranges, 13, 60).ahead).toBe(0)
  expect(downloadLabel(undefined, 1000)).toBe('不可用')
})

it('computes a completed media request rate from bytes and elapsed milliseconds and expires it', () => {
  const sample = measureDownload(3_000_000, 1000, 3000)

  expect(sample).toEqual({ bytesPerSecond: 1_500_000, end: 3000 })
  expect(downloadLabel(sample, 4000)).toBe('1.50 MB/s')
  expect(downloadLabel(sample, 11001)).toBe('暂无近期样本')
  expect(measureDownload(0, 30, 60)).toBeUndefined()
  expect(measureDownload(500, 20, 20)).toBeUndefined()
  expect(measureDownload(500, 50, 30)).toBeUndefined()
  expect(measureDownload(500, 20, Number.NaN)).toBeUndefined()
})

it('excludes unrelated, cached, local and previous native media requests from the current speed', () => {
  const entry = {
    name: 'active-media', initiatorType: 'video', startTime: 100, responseEnd: 600,
    transferSize: 128_300, encodedBodySize: 128_000,
  }

  const sample = videoDownload(entry, entry.name, 90)

  expect(downloadLabel(sample, 700)).toBe('256.0 KB/s')
  expect(videoDownload(entry, 'other-media', 90)).toBeUndefined()
  expect(videoDownload(entry, entry.name, 110)).toBeUndefined()
  expect(videoDownload({ ...entry, transferSize: 0 }, entry.name, 90)).toBeUndefined()
  expect(videoDownload({ ...entry, encodedBodySize: 0 }, entry.name, 90)).toBeUndefined()
  expect(videoDownload({ ...entry, initiatorType: 'fetch' }, entry.name, 90)).toBeUndefined()
  expect(videoDownload({ ...entry, name: '/offline/item' }, '/offline/item', 90)).toBeUndefined()
})
