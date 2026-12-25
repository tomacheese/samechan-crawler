import { Discord, Logger } from '@book000/node-utils'
import type { TweetApiUtilsData } from 'twitter-openapi-typescript'
import type { Notified } from '#/notified'

type SendArgument = Parameters<Discord['sendMessage']>[0]

/** Discord に送るメッセージ */
export type Message = Extract<SendArgument, { embeds: unknown }> &
  Extract<SendArgument, { components: unknown }>

/**
 * ツイートから Discord のメッセージを組み立てる
 *
 * @param tweetResult ツイート取得結果の 1 件
 */
export function buildMessage(tweetResult: TweetApiUtilsData): Message {
  const tweet = tweetResult.tweet
  const user = tweetResult.user
  const legacy = tweet.legacy

  const fullText = legacy?.fullText ?? ''
  // Twitter の GraphQL レスポンス仕様変更により、name / screenName は
  // legacy から core に移動している。legacy 側は空になるため core を優先する
  const screenName = user.core?.screenName ?? user.legacy?.screenName
  const username = user.core?.name ?? user.legacy?.name
  const createdAt = legacy?.createdAt ?? ''
  const idStr = legacy?.idStr ?? tweet.restId

  let imageUrl: string | undefined
  const extendedEntities = legacy?.extendedEntities
  if (extendedEntities?.media && extendedEntities.media.length > 0) {
    imageUrl = extendedEntities.media[0]?.mediaUrlHttps ?? undefined
  }

  // プロフィール画像 URL も同様に avatar に移動している
  const profileImageUrl =
    user.avatar?.imageUrl ?? user.legacy?.profileImageUrlHttps

  return {
    embeds: [
      {
        description: fullText,
        author: {
          name: username,
          url: `https://twitter.com/${screenName}`,
          icon_url: profileImageUrl,
        },
        image: imageUrl ? { url: imageUrl } : undefined,
        footer: {
          text: 'Twitter',
          icon_url: 'https://abs.twimg.com/icons/apple-touch-icon-192x192.png',
        },
        timestamp: createdAt ? new Date(createdAt).toISOString() : undefined,
        color: 0x1d_a1_f2,
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 5,
            emoji: {
              name: '🔗',
            },
            url: `https://twitter.com/${screenName}/status/${idStr}`,
          },
          {
            type: 2,
            style: 5,
            emoji: {
              name: '🔁',
            },
            url: `https://twitter.com/intent/retweet?tweet_id=${idStr}`,
          },
          {
            type: 2,
            style: 5,
            emoji: {
              name: '❤️',
            },
            url: `https://twitter.com/intent/like?tweet_id=${idStr}`,
          },
        ],
      },
    ],
  }
}

/**
 * 未通知のツイートを古い順に送信し、通知済みとして記録する
 *
 * 通知済みファイルが存在しない初回実行時は、送信せずに全ツイートを通知済みとして保存する。
 *
 * @param tweets 取得したツイート (新しい順)
 * @param notified 通知済み ID の管理
 * @param send メッセージの送信関数
 * @param wait 送信間隔の待機関数
 * @throws 送信に失敗したツイートがある場合 (残りの送信を終えてから送出する)
 */
export async function notifyNewTweets(
  tweets: TweetApiUtilsData[],
  notified: Notified,
  send: (message: Message) => Promise<unknown>,
  wait: (ms: number) => Promise<unknown>
): Promise<void> {
  const logger = Logger.configure('main')
  const initializeMode = notified.isFirst()
  if (initializeMode) {
    logger.info('💾 Initialize mode. Save all tweets to file')
    for (const tweetResult of tweets) {
      const tweet = tweetResult.tweet
      const idStr = tweet.legacy?.idStr ?? tweet.restId
      if (idStr) {
        notified.addWithoutSave(idStr)
      }
    }
    notified.save()
    return
  }

  const notifyTweets = tweets.filter((tweetResult) => {
    const tweet = tweetResult.tweet
    const idStr = tweet.legacy?.idStr ?? tweet.restId
    const fullText = tweet.legacy?.fullText ?? ''
    return idStr && !notified.isNotified(idStr) && fullText
  })
  logger.info(`🔔 Notify ${notifyTweets.length} tweets`)

  const failedIds: string[] = []
  for (const tweetResult of notifyTweets.toReversed()) {
    const tweet = tweetResult.tweet
    const idStr = tweet.legacy?.idStr ?? tweet.restId

    if (!idStr) {
      continue
    }

    try {
      logger.info(`✅ New tweet: ${idStr}`)

      logger.info('📤 Sending to Discord...')
      await send(buildMessage(tweetResult))
      notified.add(idStr)
    } catch (error) {
      logger.error(`❌ Failed to notify tweet ${idStr}`, error as Error)
      failedIds.push(idStr)
    }

    // Discord API のレート制限対策として待機する
    await wait(1000)
  }

  if (failedIds.length > 0) {
    throw new Error(
      `Failed to notify ${failedIds.length} tweet(s): ${failedIds.join(', ')}`
    )
  }
}
