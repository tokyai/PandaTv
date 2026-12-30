import { expect, it } from 'vitest'
import type { HistoryEntry } from '../src/contract/types'
import {
  collectionCatalogue, collectionStatus, confirmCollection, indexCollectionHistory, observeCollection,
} from '../src/renderer/library'
import { initialUserState, parseUserState, reduceUser } from '../src/shared/user-state'

const id = 'db-1001'
const keyA = 'a'.repeat(64)
const keyB = 'b'.repeat(64)
const keyC = 'c'.repeat(64)
const baseline = { episodes: 5, episodeNumbers: [1, 3, 5] }

function watched(episode: number, position = 60, episodeKey?: string): HistoryEntry {
  return { id, episode, episodeKey, position, duration: 60, at: 1000 + episode }
}

it('counts filled gaps and later releases independently of removals and unfinished episodes', () => {
  const current = { episodes: 7, episodeNumbers: [1, 2, 3, 7] }
  const entries = [watched(1), watched(2, 33), watched(7)]
  const progress = indexCollectionHistory([], entries).get(id)
  const status = collectionStatus(current, { baseline }, progress)
  expect(status).toMatchObject({ added: 2, unwatched: 2, first: { number: 2, resume: true } })
  expect(collectionStatus({ episodes: 5, episodeNumbers: [1, 2, 3, 5] }, { baseline }).added).toBe(1)
  expect(collectionStatus({ episodes: 3, episodeNumbers: [1, 3] }, { baseline }).added).toBe(0)
})

it('matches watched and added issues by stable key after a reorder, including replacement at the same position', () => {
  const original = { episodes: 2, episodeKeys: [keyA, keyB] }
  const reordered = { episodes: 2, episodeKeys: [keyB, keyA] }
  const replaced = { episodes: 2, episodeKeys: [keyC, keyA] }
  const saved = confirmCollection(original)
  const progress = indexCollectionHistory([], [watched(1, 60, keyA), watched(2, 17, keyB)]).get(id)
  expect(collectionStatus(reordered, saved, progress)).toMatchObject({
    added: 0, unwatched: 1, first: { number: 1, key: keyB, resume: true },
  })
  expect(collectionStatus(replaced, saved, progress)).toMatchObject({
    added: 1, unwatched: 1, first: { number: 1, key: keyC, resume: false },
  })
})

it('uses only recorded progress, ignoring synthetic next-episode pointers, other works and unavailable gaps', () => {
  const next = { ...watched(3, 0), duration: 0, at: 5000 }
  const progress = indexCollectionHistory([next, { ...watched(5), id: 'db-1002' }], [watched(1), watched(3)]).get(id)
  const status = collectionStatus(baseline, undefined, progress)
  expect(status).toMatchObject({ added: 0, unwatched: 1, first: { number: 5, resume: false } })
  const complete = indexCollectionHistory([watched(5)], [watched(1), watched(3)]).get(id)
  expect(collectionStatus(baseline, { count: 3 }, complete)).toEqual({ current: baseline, added: 1, unwatched: 0 })
  const replay = indexCollectionHistory([{ ...watched(1, 59), at: 6000 }], [watched(1)]).get(id)
  expect(collectionStatus(baseline, undefined, replay).first).toMatchObject({ number: 1, resume: true })
})

it('only counts available numbers above a legacy maximum and learns a missing baseline without reporting a false update', () => {
  expect(collectionStatus(baseline, { count: 3 }).added).toBe(1)
  expect(observeCollection({ count: 3 }, baseline)).toEqual({ latest: baseline })
  expect(observeCollection({ count: 5 }, baseline)).toEqual(confirmCollection(baseline))
  expect(observeCollection({ folder: '想看' }, baseline)).toEqual(confirmCollection(baseline))
  expect(observeCollection(confirmCollection(baseline), { ...baseline })).toBeUndefined()
  expect(observeCollection({ baseline, latest: { episodes: 6 } }, baseline)).toEqual({ latest: undefined })
  expect(collectionCatalogue({})).toBeUndefined()
  expect(collectionStatus({ episodes: 8, episodeNumbers: [] }, { count: 1 })).toMatchObject({ added: 0, unwatched: 0 })
})

it('acknowledges only the new catalogue and keeps the folder, playback position and episode history after restart', () => {
  const current = { episodes: 5, episodeNumbers: [1, 2, 3, 5] }
  let state = reduceUser(initialUserState(), { type: 'favorite', id, baseline })
  state = reduceUser(state, { type: 'collection', id, value: { folder: '在看' } })
  state = reduceUser(state, { type: 'history:record', entry: watched(1, 19), watched: watched(1, 19) })
  state = reduceUser(state, { type: 'collection', id, value: observeCollection(state.collections?.[id], current)! })
  const stored = parseUserState(JSON.stringify(state))
  expect(stored.collections?.[id]).toEqual({ count: 5, folder: '在看', baseline, latest: current })
  const updated = reduceUser(stored, { type: 'collection', id, value: confirmCollection(current) })
  expect(updated.history).toBe(stored.history)
  expect(updated.episodeHistory).toBe(stored.episodeHistory)
  const restored = parseUserState(JSON.stringify(updated))
  expect(restored.collections?.[id]).toEqual({ count: 5, folder: '在看', baseline: current })
  const progress = indexCollectionHistory(restored.history, restored.episodeHistory).get(id)
  expect(collectionStatus(current, restored.collections?.[id], progress)).toMatchObject({
    added: 0, unwatched: 4, first: { number: 1, resume: true },
  })
})

it('rejects invalid episode lists on writes and salvages existing folders from damaged storage', () => {
  const invalid = { episodes: 2, episodeNumbers: [2, 1] }
  const state = reduceUser(initialUserState(), { type: 'favorite', id, baseline })
  expect(() => reduceUser(state, { type: 'collection', id, value: { latest: invalid } })).toThrow('INVALID_INPUT')
  expect(collectionCatalogue({ episodes: 2, episodeNumbers: [1, 1] })).toBeUndefined()
  expect(collectionCatalogue({ episodes: 2, episodeKeys: [keyA] })).toBeUndefined()
  expect(collectionCatalogue({ episodes: 1, episodeKeys: ['invalid'] })).toBeUndefined()
  expect(collectionCatalogue({ episodes: 10001 })).toBeUndefined()
  const collections = { [id]: { folder: '追剧', count: 5, baseline, latest: invalid } }
  expect(parseUserState(JSON.stringify({ ...state, collections })).collections?.[id]).toEqual({ folder: '追剧', count: 5, baseline })
})
