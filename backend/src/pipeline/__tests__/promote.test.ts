import { test } from 'node:test'
import assert from 'node:assert/strict'
import { extractYear } from '../promote.js'

test('extractYear returns only the year', () => {
  for (const [input, expected] of [['2021', '2021'], ['2021-05-03', '2021'], ['03/05/2021', '2021'], ['May 3, 2021', '2021'], ['', ''], ['abc', '']]) {
    assert.equal(extractYear(input), expected)
  }
})
