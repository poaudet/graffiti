import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readConfig } from '../../config.js'
import { extractYear, libraryDestination } from '../promote.js'

test('extractYear returns only the year', () => {
  for (const [input, expected] of [['2021', '2021'], ['2021-05-03', '2021'], ['03/05/2021', '2021'], ['May 3, 2021', '2021'], ['', ''], ['abc', '']]) {
    assert.equal(extractYear(input), expected)
  }
})

test('library destinations honor track number padding and embedded totals', async () => {
  const config = { ...await readConfig(), libraryPath: '/music', pathTemplate: '%tracknumber% - %title%.%extension%', lowercaseExtension: true }
  for (const [tracknumber, expected] of [
    ['3', '03'], ['03', '03'], ['10', '10'], ['123', '123'],
    ['3/11', '03'], ['A4', 'A4'], ['', 'Unknown'],
  ]) {
    assert.equal(libraryDestination('song.flac', { tracknumber, title: 'Song' }, { ...config, padTrackNumber: true }), `/music/${expected} - Song.flac`)
  }
  assert.equal(libraryDestination('song.flac', { tracknumber: ['3/11'], title: 'Song' }, { ...config, padTrackNumber: false }), '/music/3 - Song.flac')
})
