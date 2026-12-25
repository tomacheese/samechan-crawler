import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from 'vitest'
import { Notified } from '#/notified'
import { temporaryDirectory } from './helpers.js'

test('records survive a reload without duplicates', () => {
  const file = path.join(temporaryDirectory(), 'notified.json')
  const notified = new Notified(file)
  expect(notified.isFirst()).toBe(true)

  notified.add('1')
  notified.add('1')

  const reloaded = new Notified(file)
  expect(reloaded.isFirst()).toBe(false)
  expect(reloaded.isNotified('1')).toBe(true)
  expect(reloaded.isNotified('2')).toBe(false)
  expect(reloaded.length).toBe(1)
})

test.each(['{', '{}', '[1]'])(
  'a broken file (%s) throws instead of being treated as empty',
  (content) => {
    const file = path.join(temporaryDirectory(), 'notified.json')
    fs.writeFileSync(file, content)
    expect(() => new Notified(file)).toThrow()
  }
)
