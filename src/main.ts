import fs from 'node:fs'
import path from 'node:path'
import { Scraper } from '@the-convocation/twitter-scraper'
import { cycleTLSExit } from '@the-convocation/twitter-scraper/cycletls'
import cycleTLSModule, { CycleTLSClient } from 'cycletls'
import { Headers } from 'headers-polyfill'
import { TwitterOpenApi } from 'twitter-openapi-typescript'
import { Notified } from './notified.js'
import { SamechanCrawlerConfiguration } from './config.js'
import { Discord, Logger } from '@book000/node-utils'

// --- CycleTLS インスタンス管理 ---
// Promise ベースのシングルトンパターンで並行初期化を防止
let cycleTLSInstancePromise: Promise<CycleTLSClient> | null = null

/**
 * cycletls は CommonJS で、型定義上の default export は Node の ESM では `.default` 経由になる。
 * 実体も `module.exports.default` を持つため、実行時も同じ関数を指す。
 */
const initCycleTLS = cycleTLSModule.default

/**
 * CycleTLS インスタンスを取得する
 *
 * 初回呼び出し時のみ初期化し、以降は同じインスタンスを返す。
 * プロキシは初期化時ではなくリクエストごとに指定する。
 */
async function initCycleTLSWithProxy(): Promise<CycleTLSClient> {
  cycleTLSInstancePromise ??= initCycleTLS()
  return cycleTLSInstancePromise
}

/**
 * Headers ライクなオブジェクトのインターフェース
 * undici の _Headers クラスや標準の Headers クラスに対応
 */
interface HeadersLike {
  entries?: () => IterableIterator<[string, string]>
  [Symbol.iterator]?: () => Iterator<[string, string]>
}

/**
 * プロキシサポート付きの CycleTLS fetch 関数
 */
async function cycleTLSFetchWithProxy(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const instance = await initCycleTLSWithProxy()
  const url =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url

  const method = (init?.method ?? 'GET').toUpperCase()

  // ヘッダーを抽出（_Headers クラス対応）
  const headers: Record<string, string> = {}
  if (init?.headers) {
    const h = init.headers as HeadersLike
    if (h.entries && typeof h.entries === 'function') {
      // entries() メソッドを使用（_Headers クラス対応）
      for (const [key, value] of h.entries()) {
        headers[key] = value
      }
    } else if (Array.isArray(init.headers)) {
      // 配列形式
      for (const [key, value] of init.headers) {
        headers[key] = value
      }
    } else if (typeof h[Symbol.iterator] === 'function') {
      // イテラブル
      for (const [key, value] of init.headers as unknown as Iterable<
        [string, string]
      >) {
        headers[key] = value
      }
    } else {
      // プレーンオブジェクト
      Object.assign(headers, init.headers as Record<string, string>)
    }
  }

  // ボディの処理
  let body: string | undefined
  if (init?.body) {
    if (typeof init.body === 'string') {
      body = init.body
    } else if (init.body instanceof URLSearchParams) {
      body = init.body.toString()
    } else {
      body = JSON.stringify(init.body)
    }
  }

  // プロキシ設定を構築
  let proxy: string | undefined
  const proxyServer = process.env.PROXY_SERVER
  if (proxyServer) {
    // プロトコルがない場合は http:// を追加
    const normalizedProxyServer =
      proxyServer.startsWith('http://') || proxyServer.startsWith('https://')
        ? proxyServer
        : `http://${proxyServer}`

    const proxyUsername = process.env.PROXY_USERNAME
    const proxyPassword = process.env.PROXY_PASSWORD
    if (proxyUsername && proxyPassword) {
      try {
        const proxyUrl = new URL(normalizedProxyServer)
        proxyUrl.username = proxyUsername
        proxyUrl.password = proxyPassword
        proxy = proxyUrl.href
      } catch {
        throw new Error(
          `Invalid PROXY_SERVER URL: ${proxyServer}. Expected format: host:port, http://host:port or https://host:port`
        )
      }
    } else {
      proxy = normalizedProxyServer
    }
  }

  // CycleTLS オプションを構築
  const options: Record<string, unknown> = {
    body,
    headers,
    // JA3 フィンガープリント: Chrome 120 on Windows 10
    ja3: '771,4865-4866-4867-49195-49199-49196-49200-52393-52392-49171-49172-156-157-47-53,0-23-65281-10-11-35-16-5-13-18-51-45-43-27-17513,29-23-24,0',
    // UserAgent: Chrome 135
    userAgent:
      headers['user-agent'] ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
    ...(proxy && { proxy }),
  }

  const response = await instance(
    url,
    options,
    method.toLowerCase() as
      | 'head'
      | 'get'
      | 'post'
      | 'put'
      | 'delete'
      | 'trace'
      | 'options'
      | 'connect'
      | 'patch'
  )

  // レスポンスヘッダーを構築
  const responseHeaders = new Headers()
  for (const [key, value] of Object.entries(response.headers)) {
    if (Array.isArray(value)) {
      for (const v of value) {
        responseHeaders.append(key, v)
      }
    } else if (typeof value === 'string') {
      responseHeaders.set(key, value)
    }
  }

  // レスポンスボディを取得
  let responseBody: string
  if (response.data === undefined || response.data === null) {
    responseBody = ''
  } else {
    responseBody =
      typeof response.data === 'string'
        ? response.data
        : JSON.stringify(response.data)
  }

  return new Response(responseBody, {
    status: response.status,
    statusText: '',
    headers: responseHeaders,
  })
}

// --- Cookie キャッシュ機能 ---
const COOKIE_CACHE_FILE =
  process.env.COOKIE_CACHE_PATH ?? './data/twitter-cookies.json'
const COOKIE_EXPIRY_DAYS = 7

interface CachedCookies {
  auth_token: string
  ct0: string
  savedAt: number
}

/**
 * 値が Cookie キャッシュの形式であるかを判定する
 *
 * @param data 判定対象の値
 */
function isValidCachedCookies(data: unknown): data is CachedCookies {
  if (typeof data !== 'object' || data === null) {
    return false
  }
  const obj = data as Record<string, unknown>
  return (
    typeof obj.auth_token === 'string' &&
    typeof obj.ct0 === 'string' &&
    typeof obj.savedAt === 'number'
  )
}

/**
 * キャッシュされた Cookie を読み込む
 *
 * @returns キャッシュされた Cookie、存在しない・無効・期限切れの場合は null
 */
function loadCachedCookies(): CachedCookies | null {
  try {
    if (!fs.existsSync(COOKIE_CACHE_FILE)) {
      return null
    }
    const data: unknown = JSON.parse(fs.readFileSync(COOKIE_CACHE_FILE, 'utf8'))
    if (!isValidCachedCookies(data)) {
      console.warn(
        '⚠️ Cookie キャッシュの構造が不正です。キャッシュを削除します'
      )
      try {
        fs.unlinkSync(COOKIE_CACHE_FILE)
      } catch {
        // 削除に失敗しても続行
      }
      return null
    }
    const expiryMs = COOKIE_EXPIRY_DAYS * 24 * 60 * 60 * 1000
    if (Date.now() - data.savedAt > expiryMs) {
      console.info('ℹ️ Cookie キャッシュの有効期限が切れています')
      return null
    }
    return data
  } catch (error) {
    console.warn(
      '⚠️ キャッシュされた Cookie の読み込みに失敗しました。キャッシュを削除します',
      error
    )
    try {
      fs.unlinkSync(COOKIE_CACHE_FILE)
    } catch {
      // 削除に失敗しても続行
    }
    return null
  }
}

/**
 * 認証 Cookie をキャッシュファイルに保存する
 *
 * @param authToken auth_token の値
 * @param ct0 ct0 の値
 */
function saveCookies(authToken: string, ct0: string): void {
  const dir = path.dirname(COOKIE_CACHE_FILE)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700)
  const data: CachedCookies = {
    auth_token: authToken,
    ct0,
    savedAt: Date.now(),
  }
  const fd = fs.openSync(COOKIE_CACHE_FILE, 'a', 0o600)
  try {
    fs.fchmodSync(fd, 0o600)
    fs.ftruncateSync(fd, 0)
    fs.writeFileSync(fd, JSON.stringify(data, null, 2))
  } finally {
    fs.closeSync(fd)
  }
}

// --- リトライ機能 ---
async function isAuthenticationError(error: unknown): Promise<boolean> {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('response' in error) ||
    !(error.response instanceof Response)
  ) {
    return false
  }
  if (error.response.status === 401) {
    return true
  }
  if (error.response.status !== 403) {
    return false
  }
  try {
    const body: unknown = await error.response.clone().json()
    return (
      typeof body === 'object' &&
      body !== null &&
      'errors' in body &&
      Array.isArray(body.errors) &&
      body.errors.some(
        (item: unknown) =>
          typeof item === 'object' &&
          item !== null &&
          'code' in item &&
          (item.code === 32 || item.code === 89)
      )
    )
  } catch {
    return false
  }
}

/**
 * 指数バックオフ付きで非同期処理をリトライする
 *
 * @param fn 実行する処理
 * @param options リトライ設定。待機時間は指数バックオフで増加し、`maxDelayMs` が上限
 * @returns `fn` の戻り値
 * @throws 最大試行回数に達した場合は最後のエラー
 */
async function withRetry<T>(
  fn: () => Promise<T>,
  options: {
    maxRetries?: number
    baseDelayMs?: number
    maxDelayMs?: number
    operationName?: string
  } = {}
): Promise<T> {
  const {
    maxRetries = 3,
    baseDelayMs = 1000,
    maxDelayMs = 30_000,
    operationName = 'operation',
  } = options

  let lastError: unknown
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn()
    } catch (error: unknown) {
      lastError = error
      if ((await isAuthenticationError(error)) || attempt >= maxRetries) {
        break
      }

      const delay = Math.min(baseDelayMs * Math.pow(2, attempt - 1), maxDelayMs)
      console.warn(
        `⚠️ ${operationName} に失敗しました (${attempt}/${maxRetries} 回目)、${delay / 1000} 秒後にリトライします...`
      )
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }

  throw lastError
}

// --- ログイン処理（503 エラー対策） ---
/**
 * Twitter にログインする。503 エラーの場合のみ指数バックオフでリトライする
 *
 * @param scraper ログインに使用する Scraper
 * @param username ユーザー名
 * @param password パスワード
 * @param email メールアドレス (任意)
 * @param twoFactorSecret 二要素認証の秘密鍵 (任意)
 * @param maxRetries 最大試行回数
 */
async function loginWithRetry(
  scraper: Scraper,
  username: string,
  password: string,
  email?: string,
  twoFactorSecret?: string,
  maxRetries = 5
): Promise<void> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      console.log(`🔐 ログイン試行中 (${attempt}/${maxRetries} 回目)...`)
      await scraper.login(username, password, email, twoFactorSecret)
      return
    } catch (error: unknown) {
      const is503 =
        error instanceof Error &&
        (error.message.includes('503') ||
          error.message.includes('Service Unavailable'))

      if (is503 && attempt < maxRetries) {
        const delay = Math.min(1000 * Math.pow(2, attempt - 1), 30_000)
        console.warn(`⚠️ 503 エラー、${delay / 1000} 秒後にリトライします...`)
        await new Promise((resolve) => setTimeout(resolve, delay))
      } else {
        throw error
      }
    }
  }
}

// --- 認証 Cookie の取得 ---
/**
 * 認証 Cookie を取得する
 *
 * 有効なキャッシュがあればそれを使用し、なければログインして取得したうえでキャッシュに保存する。
 *
 * @param config 設定
 * @returns auth_token と ct0
 */
async function getAuthCookies(
  config: SamechanCrawlerConfiguration
): Promise<{ authToken: string; ct0: string; cached: boolean }> {
  // キャッシュされた Cookie があれば使用
  const cached = loadCachedCookies()
  if (cached) {
    console.log('📦 キャッシュされた Cookie を使用します')
    return { authToken: cached.auth_token, ct0: cached.ct0, cached: true }
  }

  // 設定から認証情報を取得
  const twitterConfig = config.get('twitter')
  const username = twitterConfig.username
  const password = twitterConfig.password
  if (!username || !password) {
    throw new Error('Twitter username or password is not set in config')
  }

  console.log('🔐 twitter-scraper + CycleTLS でログイン中...')
  // カスタム fetch 関数を使用（プロキシサポート付き）
  const scraper = new Scraper({
    fetch: cycleTLSFetchWithProxy,
  })

  await loginWithRetry(
    scraper,
    username,
    password,
    twitterConfig.emailAddress,
    twitterConfig.otpSecret
  )

  if (!(await scraper.isLoggedIn())) {
    throw new Error('ログインに失敗しました')
  }

  // Cookie を取得
  const cookies = await scraper.getCookies()
  const authToken = cookies.find((c) => c.key === 'auth_token')?.value
  const ct0 = cookies.find((c) => c.key === 'ct0')?.value

  if (!authToken || !ct0) {
    throw new Error('Cookie から auth_token または ct0 を取得できませんでした')
  }

  // Cookie をキャッシュに保存
  saveCookies(authToken, ct0)
  console.log('✅ ログイン成功、Cookie を保存しました')

  return { authToken, ct0, cached: false }
}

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
  let canRefresh = cookies.cached
  const withAuthenticationRecovery = async <T>(
    fn: () => Promise<T>
  ): Promise<T> => {
    try {
      return await fn()
    } catch (error) {
      if (!(await isAuthenticationError(error))) {
        throw error
      }
      fs.rmSync(COOKIE_CACHE_FILE, { force: true })
      if (!canRefresh) {
        throw error
      }
      canRefresh = false
      const refreshed = await getAuthCookies(config)
      client = await api.getClientFromCookies({
        auth_token: refreshed.authToken,
        ct0: refreshed.ct0,
      })
      try {
        return await fn()
      } catch (retryError) {
        if (await isAuthenticationError(retryError)) {
          fs.rmSync(COOKIE_CACHE_FILE, { force: true })
        }
        throw retryError
      }
    }
  }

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
      const user = tweetResult.user
      const legacy = tweet.legacy

      const fullText = legacy?.fullText ?? ''
      // Twitter の GraphQL レスポンス仕様変更により、name / screenName は
      // legacy から core に移動している。legacy 側は空になるため core を優先する
      const screenName = user.core?.screenName ?? user.legacy?.screenName
      const username = user.core?.name ?? user.legacy?.name
      const createdAt = legacy?.createdAt ?? ''
      const idStr = legacy?.idStr ?? tweet.restId

      if (!idStr) {
        continue
      }

      try {
        logger.info(`✅ New tweet: ${idStr}`)

        let imageUrl: string | undefined
        const extendedEntities = legacy?.extendedEntities
        if (extendedEntities?.media && extendedEntities.media.length > 0) {
          imageUrl = extendedEntities.media[0]?.mediaUrlHttps ?? undefined
        }

        // プロフィール画像 URL も同様に avatar に移動している
        const profileImageUrl =
          user.avatar?.imageUrl ?? user.legacy?.profileImageUrlHttps

        logger.info('📤 Sending to Discord...')
        await discord.sendMessage({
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
                icon_url:
                  'https://abs.twimg.com/icons/apple-touch-icon-192x192.png',
              },
              timestamp: createdAt
                ? new Date(createdAt).toISOString()
                : undefined,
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
        })
        notified.add(idStr)
      } catch (error) {
        logger.error(`❌ Failed to notify tweet ${idStr}`, error as Error)
        failedIds.push(idStr)
      }

      // Discord API のレート制限対策として待機する
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }

    if (failedIds.length > 0) {
      throw new Error(
        `Failed to notify ${failedIds.length} tweet(s): ${failedIds.join(', ')}`
      )
    }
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
  // CycleTLS インスタンスのクリーンアップ（初期化されている場合のみ）
  if (cycleTLSInstancePromise) {
    try {
      const instance = await cycleTLSInstancePromise
      await instance.exit()
    } catch (error) {
      // インスタンスの終了に失敗しても致命的ではないため、警告ログのみ出力する
      const message =
        error instanceof Error ? error.message : 'Unknown error occurred'
      logger.warn(`CycleTLS インスタンスの終了に失敗しました: ${message}`)
    }
  }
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
