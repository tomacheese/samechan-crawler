import fs from 'node:fs'
import { cycleTLSExit } from '@the-convocation/twitter-scraper/cycletls'
import { TwitterOpenApi } from 'twitter-openapi-typescript'
import {
  COOKIE_CACHE_FILE,
  createAuthenticationRecovery,
  getAuthCookies,
  withRetry,
} from '#/auth'
import { cycleTLSFetchWithProxy, exitCycleTLS } from '#/fetch'
import { Notified } from '#/notified'
import { notifyNewTweets } from '#/notify'
import { SamechanCrawlerConfiguration } from '#/config'
import { Discord, Logger } from '@book000/node-utils'

// --- メイン処理 ---
/**
 * ツイートを取得し、未通知のものを Discord に通知する
 *
 * 通知済みファイルが存在しない初回実行時は、通知せずに取得した全ツイートを通知済みとして保存する。
 */
async function main() {
  const logger = Logger.configure('main')
  logger.info('✨ main()')

  const config = new SamechanCrawlerConfiguration('./data/config.json')
  config.load()
  if (!config.validate()) {
    logger.error('❌ Config is invalid')
    for (const failure of config.getValidateFailures()) {
      logger.error('- ' + failure)
    }
    return
  }

  // Twitter API クライアントを初期化
  const cookies = await getAuthCookies(config)

  // fetchApi は static でインスタンス単位に渡せないため、プロキシ設定時のみ差し替える
  if (process.env.PROXY_SERVER) {
    TwitterOpenApi.fetchApi = cycleTLSFetchWithProxy
  }

  const api = new TwitterOpenApi()
  let client = await api.getClientFromCookies({
    auth_token: cookies.authToken,
    ct0: cookies.ct0,
  })
  const withAuthenticationRecovery = createAuthenticationRecovery({
    canRefresh: cookies.cached,
    invalidate: () => {
      fs.rmSync(COOKIE_CACHE_FILE, { force: true })
    },
    refresh: async () => {
      const refreshed = await getAuthCookies(config)
      client = await api.getClientFromCookies({
        auth_token: refreshed.authToken,
        ct0: refreshed.ct0,
      })
    },
  })

  try {
    const discordConfig = config.get('discord')
    const discord = discordConfig.webhookUrl
      ? new Discord({
          webhookUrl: discordConfig.webhookUrl,
        })
      : discordConfig.token && discordConfig.channelId
        ? new Discord({
            token: discordConfig.token,
            channelId: discordConfig.channelId,
          })
        : null
    if (discord === null) {
      throw new Error('Discord config is invalid')
    }

    const targetScreenName = process.env.TARGET_TWITTER_USERNAME ?? 'SameGauu'

    logger.info('🔍 Fetching user info...')
    const userResponse = await withAuthenticationRecovery(() =>
      withRetry(
        () =>
          client
            .getUserApi()
            .getUserByScreenName({ screenName: targetScreenName }),
        {
          maxRetries: 3,
          baseDelayMs: 2000,
          operationName: 'ユーザー情報取得',
        }
      )
    )

    // ⚠️ 重要: userData.data ではなく userData.user を使用
    const userData = userResponse.data.user
    if (!userData) {
      throw new Error('ユーザーデータの取得に失敗しました')
    }
    const userId = userData.restId

    logger.info('🔍 Fetching tweets...')
    const tweetsResponse = await withAuthenticationRecovery(() =>
      withRetry(
        () =>
          client.getTweetApi().getUserTweets({
            userId,
            count: 200,
          }),
        {
          maxRetries: 3,
          baseDelayMs: 2000,
          operationName: 'ユーザーツイート取得',
        }
      )
    )

    const tweets = tweetsResponse.data.data
    logger.info(`🔍 Fetched ${tweets.length} tweets`)

    const notified = new Notified(
      process.env.NOTIFIED_PATH ?? './data/notified.json'
    )
    await notifyNewTweets(
      tweets,
      notified,
      (message) => discord.sendMessage(message),
      (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    )
  } catch (error) {
    logger.error('❌ Error: Failed to fetch or notify tweets', error as Error)
    throw error
  }
}

// --- クリーンアップ処理 ---
/**
 * CycleTLS インスタンスを終了する
 */
async function cleanup(): Promise<void> {
  const logger = Logger.configure('cleanup')
  await exitCycleTLS()
  // twitter-scraper の内部 CycleTLS インスタンスも終了
  try {
    cycleTLSExit()
  } catch (error) {
    // 初期化されていない可能性が高いため、デバッグログとして記録する
    const message =
      error instanceof Error ? error.message : 'Unknown error occurred'
    logger.debug(
      `twitter-scraper の内部 CycleTLS インスタンス終了処理でエラーが発生しました（未初期化の可能性）: ${message}`
    )
  }
}

// --- エントリーポイント ---
;(async () => {
  let exitCode = 0
  try {
    await main()
  } catch (error) {
    Logger.configure('main').error('❌ Fatal error occurred', error as Error)
    exitCode = 1
  } finally {
    await cleanup()
  }

  // eslint-disable-next-line unicorn/no-process-exit
  process.exit(exitCode)
})()
