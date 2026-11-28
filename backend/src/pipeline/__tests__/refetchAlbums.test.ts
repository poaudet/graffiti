import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { findExactReleaseCandidate, preserveMorePreciseDate } from '../refetchAlbums.js'
import type { MBReleaseCandidate } from '../musicbrainz.js'

function candidate(overrides: Partial<MBReleaseCandidate> = {}): MBReleaseCandidate {
  return {
    id: 'release-id',
    title: 'Album Title',
    artist: 'Artist Name',
    date: '2000',
    country: null,
    format: null,
    totalTracks: 10,
    status: 'Official',
    score: 100,
    disambiguation: null,
    ...overrides,
  }
}

describe('album refetch candidate selection', () => {
  test('selects an exact normalized artist and album instead of a high-scoring near match', () => {
    const nearMatch = candidate({ id: 'wrong-artist', artist: 'Other Artist', score: 100 })
    const exactMatch = candidate({ id: 'exact', artist: 'Artíst Name', title: 'Album: Title', score: 90 })
    assert.equal(findExactReleaseCandidate([nearMatch, exactMatch], 'Artist Name', 'Album Title')?.id, 'exact')
  })

  test('rejects candidates that differ in album or artist', () => {
    assert.equal(findExactReleaseCandidate([
      candidate({ title: 'Album Title (Deluxe)' }),
      candidate({ artist: 'Different Artist' }),
    ], 'Artist Name', 'Album Title'), undefined)
  })
})

describe('album refetch date precision', () => {
  test('does not replace a full existing date with a year-only MusicBrainz date', () => {
    assert.equal(preserveMorePreciseDate('1998-05-12', '1998'), '1998-05-12')
  })

  test('uses a more precise MusicBrainz date and fills a missing date', () => {
    assert.equal(preserveMorePreciseDate('1998', '1998-05-12'), '1998-05-12')
    assert.equal(preserveMorePreciseDate(undefined, '1998'), '1998')
  })
})
