import fs from 'node:fs'
import path from 'node:path'
import { beforeEach, expect, test, vi } from 'vitest'
import { SamechanCrawlerConfiguration } from '#/config'
import { temporaryDirectory } from './helpers.js'

beforeEach(() => {
  // ConfigFramework は環境変数を引数のパスより優先する
  vi.stubEnv('CONFIG_PATH', undefined)
  vi.stubEnv('CONFIG_FILE', undefined)
})

/** 内容を一時ファイルに書き、読み込み済みの設定を返す */
function load(content: string) {
  const file = path.join(temporaryDirectory(), 'config.json')
  fs.writeFileSync(file, content)
  const config = new SamechanCrawlerConfiguration(file)
  config.load()
  return config
}

const twitter = { username: 'user', password: 'pass' }

test.each([
  { webhookUrl: 'https://example.invalid/hook' },
  { token: 'token', channelId: '1' },
])('accepts discord settings %o', (discord) => {
  expect(load(JSON.stringify({ twitter, discord })).validate()).toBe(true)
})

test.each([
  [{}, 'twitter is required'],
  [{ twitter }, 'discord is required'],
  [
    { twitter: { username: 'user' }, discord: {} },
    'twitter.password is required',
  ],
  [
    { twitter, discord: { token: 'token' } },
    'discord has webhookUrl or (token and channelId)',
  ],
  [
    { twitter, discord: { webhookUrl: '' } },
    'discord has webhookUrl or (token and channelId)',
  ],
  [
    { twitter, discord: { token: 'token', channelId: 1 } },
    'discord.channelId is string or undefined',
  ],
])('rejects %o with "%s"', (content, failure) => {
  const config = load(JSON.stringify(content))
  expect(config.validate()).toBe(false)
  expect(config.getValidateFailures()).toContain(failure)
})

test('broken JSONC fails to load', () => {
  expect(() => load('{ "twitter": ')).toThrow(/Invalid JSONC/)
})
