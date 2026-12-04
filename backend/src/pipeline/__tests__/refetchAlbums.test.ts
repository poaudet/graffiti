import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { findExactReleaseCandidate, findConfidentReleaseCandidate, explainReleaseRejection, preserveMorePreciseDate, groupByAlbum } from '../refetchAlbums.js'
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

  test('requires a unique exact match with the complete track count and score strictly above the threshold', () => {
    const find = (candidates: MBReleaseCandidate[]) => findConfidentReleaseCandidate(candidates, 'Artist Name', 'Album Title', 10, 90)
    assert.equal(find([candidate({ score: 90 })]), undefined)
    assert.equal(find([candidate({ totalTracks: 11 })]), undefined)
    assert.equal(find([candidate({ artist: 'Other' })]), undefined)
    assert.equal(find([candidate({ id: 'a' }), candidate({ id: 'b' })]), undefined)
    assert.equal(find([candidate({ id: 'a' }), candidate({ id: 'b', score: 95 })])?.id, 'a')
  })

  test('explains which automatic matching safeguard rejected the results', () => {
    const explain = (candidates: MBReleaseCandidate[]) => explainReleaseRejection(candidates, 'Artist Name', 'Album Title', 10, 95)
    assert.match(explain([]), /No MusicBrainz search results/)
    assert.match(explain([candidate({ score: 95 })]), /above 95%/)
    assert.match(explain([candidate({ artist: 'Other' })]), /exact artist and album/)
    assert.match(explain([candidate({ totalTracks: 11 })]), /10 tracks/)
    assert.match(explain([candidate({ id: 'a' }), candidate({ id: 'b' })]), /Multiple matching releases/)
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

describe('album refetch grouping', () => {
  function track(overrides: Partial<import('../db.js').TrackRow> = {}): import('../db.js').TrackRow {
    return {
      id: 1,
      path: '/music/album/track.flac',
      format: 'flac',
      file_size: 1000,
      file_mtime: 1000,
      file_birthtime: 1000,
      title: 'Track',
      artist: 'Artist',
      albumartist: 'Artist',
      album: 'Album',
      tracknumber: '1',
      discnumber: null,
      date: '2000',
      genre: null,
      duration: '3:00',
      tags_json: '{}',
      scanned_at: 1000,
      ...overrides,
    }
  }

  test('groups tracks with the same albumartist+album but different release IDs into one group', () => {
    const groups = groupByAlbum([
      track({ path: '/a/1.flac', tags_json: JSON.stringify({ musicbrainz_releaseid: 'release-a' }) }),
      track({ path: '/a/2.flac', tags_json: JSON.stringify({ musicbrainz_releaseid: 'release-b' }) }),
      track({ path: '/a/3.flac', tags_json: '{}' }),
    ])
    assert.equal(groups.length, 1)
    assert.equal(groups[0].paths.length, 3)
    assert.equal(groups[0].releaseId, 'release-a')
    assert.deepEqual(groups[0].releaseIds, ['release-a', 'release-b'])
  })

  test('keeps separate groups for different album/artist names', () => {
    const groups = groupByAlbum([
      track({ path: '/a/1.flac', albumartist: 'A', album: 'Album 1' }),
      track({ path: '/b/1.flac', albumartist: 'A', album: 'Album 2' }),
    ])
    assert.equal(groups.length, 2)
    assert.equal(groups[0].album, 'Album 1')
    assert.equal(groups[1].album, 'Album 2')
  })
})
