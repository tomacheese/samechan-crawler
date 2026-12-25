import path from 'node:path'
import type { TweetApiUtilsData } from 'twitter-openapi-typescript'
import { expect, test, vi } from 'vitest'
import { Notified } from '#/notified'
import { buildMessage, notifyNewTweets, type Message } from '#/notify'
import { temporaryDirectory } from './helpers.js'

/** twitter-openapi-typescript の取得結果のうち、通知に使う項目だけを持つ合成データ */
function tweet(id: string, options: { legacy?: object; user?: object } = {}) {
  const { legacy, user = { core: { screenName: 'same', name: 'Same' } } } =
    options
  return {
    tweet: { restId: id, legacy: { fullText: `text ${id}`, ...legacy } },
    user,
  } as unknown as TweetApiUtilsData
}

/** 一時ファイルを通知済み記録にして、通知処理の実行と送信内容の確認手段を返す */
function setup() {
  const file = path.join(temporaryDirectory(), 'notified.json')
  const send = vi.fn<(message: Message) => Promise<void>>(() =>
    Promise.resolve()
  )
  const sent = () =>
    send.mock.calls.map(([message]) => message.embeds[0]?.description)
  const run = (tweets: TweetApiUtilsData[]) =>
    notifyNewTweets(tweets, new Notified(file), send, () => Promise.resolve())
  return { file, send, sent, run }
}

test('the first run records tweets without sending them', async () => {
  const { file, send, run } = setup()
  await run([tweet('2'), tweet('1')])

  expect(send).not.toHaveBeenCalled()
  expect(new Notified(file).length).toBe(2)
})

test('a first run with no tweets still leaves initialize mode', async () => {
  const { sent, run } = setup()
  await run([])
  await run([tweet('1')])
  expect(sent()).toEqual(['text 1'])
})

test('sends only new tweets, oldest first, and never twice', async () => {
  const { sent, run } = setup()
  await run([tweet('1')])

  const timeline = [
    tweet('4', { legacy: { fullText: '' } }),
    tweet('3'),
    tweet('2', { legacy: { idStr: '20' } }),
    tweet('1'),
  ]
  await run(timeline)
  await run(timeline)

  expect(sent()).toEqual(['text 2', 'text 3'])
})

test('a failed send is retried next run and does not block the others', async () => {
  const { send, sent, run } = setup()
  await run([])
  send.mockRejectedValueOnce(new Error('rate limited'))

  await expect(run([tweet('2'), tweet('1')])).rejects.toThrow(
    'Failed to notify 1 tweet(s): 1'
  )
  await run([tweet('2'), tweet('1')])

  expect(sent()).toEqual(['text 1', 'text 2', 'text 1'])
})

test('prefers core and avatar over the legacy user fields', () => {
  const message = buildMessage(
    tweet('10', {
      legacy: {
        createdAt: 'Wed Oct 10 20:19:24 +0000 2018',
        extendedEntities: {
          media: [{ mediaUrlHttps: 'https://example.invalid/1.jpg' }],
        },
      },
      user: {
        core: { screenName: 'new', name: 'New' },
        avatar: { imageUrl: 'https://example.invalid/new.png' },
        legacy: {
          screenName: '',
          name: '',
          profileImageUrlHttps: 'https://example.invalid/old.png',
        },
      },
    })
  )

  expect(message.embeds[0]).toMatchObject({
    author: {
      name: 'New',
      url: 'https://twitter.com/new',
      icon_url: 'https://example.invalid/new.png',
    },
    image: { url: 'https://example.invalid/1.jpg' },
    timestamp: '2018-10-10T20:19:24.000Z',
  })
  const components = JSON.stringify(message.components)
  expect(components).toContain('https://twitter.com/new/status/10')
  expect(components).toContain('intent/retweet?tweet_id=10')
  expect(components).toContain('intent/like?tweet_id=10')
})

test('falls back to legacy user fields and omits missing image and date', () => {
  const embed = buildMessage(
    tweet('1', { user: { legacy: { screenName: 'old', name: 'Old' } } })
  ).embeds[0]

  expect(embed).toMatchObject({
    author: { name: 'Old', url: 'https://twitter.com/old' },
  })
  expect(embed.image).toBeUndefined()
  expect(embed.timestamp).toBeUndefined()
})
