import { expect, it } from 'vitest'
import { bufferedRanges, latestBufferedEnd, unplayedBufferedRanges } from '../src/renderer/player-model'

function timeRanges(values: readonly [number, number][]): TimeRanges {
  return {
    length: values.length,
    start(index: number) { return values[index][0] },
    end(index: number) { return values[index][1] },
  }
}

it('keeps long-video buffer gaps and clips only the part already played', () => {
  const ranges = bufferedRanges(timeRanges([[0, 90], [120, 180]]), 7200)

  expect(unplayedBufferedRanges(ranges, 45, 7200)).toEqual([
    { start: 45, end: 90 },
    { start: 120, end: 180 },
  ])
  expect(latestBufferedEnd(unplayedBufferedRanges(ranges, 45, 7200))).toBe(180)
})

it('drops invalid ranges and clamps the media duration without inventing a segment', () => {
  const ranges = bufferedRanges(timeRanges([[-2, 4], [8, 12], [20, 18], [Number.NaN, 5]]), 10)

  expect(ranges).toEqual([{ start: 0, end: 4 }, { start: 8, end: 10 }])
  expect(unplayedBufferedRanges(ranges, 10, 10)).toEqual([])
  expect(latestBufferedEnd([])).toBeUndefined()
})
