import fs from 'node:fs'
import path from 'node:path'
import { Scraper } from '@the-convocation/twitter-scraper'
import { SamechanCrawlerConfiguration } from '#/config'
import { cycleTLSFetchWithProxy } from '#/fetch'

// --- Cookie キャッシュ機能 ---
export const COOKIE_CACHE_FILE =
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
 * @param file キャッシュファイルのパス
 * @returns キャッシュされた Cookie、存在しない・無効・期限切れの場合は null
 */
export function loadCachedCookies(file: string): CachedCookies | null {
  try {
    if (!fs.existsSync(file)) {
      return null
    }
    const data: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!isValidCachedCookies(data)) {
      console.warn(
        '⚠️ Cookie キャッシュの構造が不正です。キャッシュを削除します'
      )
      try {
        fs.unlinkSync(file)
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
      fs.unlinkSync(file)
    } catch {
      // 削除に失敗しても続行
    }
    return null
  }
}

/**
 * 認証 Cookie をキャッシュファイルに保存する
 *
 * @param file キャッシュファイルのパス
 * @param authToken auth_token の値
 * @param ct0 ct0 の値
 */
export function saveCookies(
  file: string,
  authToken: string,
  ct0: string
): void {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700)
  const data: CachedCookies = {
    auth_token: authToken,
    ct0,
    savedAt: Date.now(),
  }
  const fd = fs.openSync(file, 'a', 0o600)
  try {
    fs.fchmodSync(fd, 0o600)
    fs.ftruncateSync(fd, 0)
    fs.writeFileSync(fd, JSON.stringify(data, null, 2))
  } finally {
    fs.closeSync(fd)
  }
}

/** 指定ミリ秒待機する関数 */
type Sleep = (ms: number) => Promise<unknown>

const defaultSleep: Sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms))

// --- リトライ機能 ---
/**
 * 認証切れ (401、または code 32 / 89 の 403) のエラーかを判定する
 *
 * @param error 判定対象のエラー
 */
export async function isAuthenticationError(error: unknown): Promise<boolean> {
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
export async function withRetry<T>(
  fn: () => Promise<T>,
  options: {
    maxRetries?: number
    baseDelayMs?: number
    maxDelayMs?: number
    operationName?: string
    sleep?: Sleep
  } = {}
): Promise<T> {
  const {
    maxRetries = 3,
    baseDelayMs = 1000,
    maxDelayMs = 30_000,
    operationName = 'operation',
    sleep = defaultSleep,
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
      await sleep(delay)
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
 * @param sleep 待機関数
 */
export async function loginWithRetry(
  scraper: Scraper,
  username: string,
  password: string,
  email?: string,
  twoFactorSecret?: string,
  maxRetries = 5,
  sleep: Sleep = defaultSleep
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
        await sleep(delay)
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
 * @param cacheFile Cookie キャッシュのパス
 * @returns auth_token と ct0
 */
export async function getAuthCookies(
  config: SamechanCrawlerConfiguration,
  cacheFile: string = COOKIE_CACHE_FILE
): Promise<{ authToken: string; ct0: string; cached: boolean }> {
  // キャッシュされた Cookie があれば使用
  const cached = loadCachedCookies(cacheFile)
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
  saveCookies(cacheFile, authToken, ct0)
  console.log('✅ ログイン成功、Cookie を保存しました')

  return { authToken, ct0, cached: false }
}

/**
 * 認証エラー時に Cookie を破棄して 1 回だけ再取得し、処理を再実行する関数を作る
 *
 * @param options.canRefresh 再取得してよいか (キャッシュ由来の Cookie の場合のみ true)
 * @param options.invalidate Cookie キャッシュを破棄する
 * @param options.refresh Cookie を再取得してクライアントを作り直す
 */
export function createAuthenticationRecovery(options: {
  canRefresh: boolean
  invalidate: () => void
  refresh: () => Promise<void>
}) {
  let canRefresh = options.canRefresh
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn()
    } catch (error) {
      if (!(await isAuthenticationError(error))) {
        throw error
      }
      options.invalidate()
      if (!canRefresh) {
        throw error
      }
      canRefresh = false
      await options.refresh()
      try {
        return await fn()
      } catch (retryError) {
        if (await isAuthenticationError(retryError)) {
          options.invalidate()
        }
        throw retryError
      }
    }
  }
}
