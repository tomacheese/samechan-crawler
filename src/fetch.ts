import cycleTLSModule, { CycleTLSClient } from 'cycletls'
import { Headers } from 'headers-polyfill'
import { Logger } from '@book000/node-utils'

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
 * fetch のヘッダー指定をプレーンオブジェクトに変換する (_Headers クラス対応)
 *
 * @param input fetch に渡されたヘッダー
 */
export function extractHeaders(
  input: RequestInit['headers']
): Record<string, string> {
  const headers: Record<string, string> = {}
  if (input) {
    const h = input as HeadersLike
    if (Array.isArray(input)) {
      // 配列形式 (配列にも entries() があるため先に判定する)
      for (const [key, value] of input) {
        headers[key] = value
      }
    } else if (h.entries && typeof h.entries === 'function') {
      // entries() メソッドを使用（_Headers クラス対応）
      for (const [key, value] of h.entries()) {
        headers[key] = value
      }
    } else if (typeof h[Symbol.iterator] === 'function') {
      // イテラブル
      for (const [key, value] of input as unknown as Iterable<
        [string, string]
      >) {
        headers[key] = value
      }
    } else {
      // プレーンオブジェクト
      Object.assign(headers, input as Record<string, string>)
    }
  }

  return headers
}

/**
 * 環境変数からプロキシ URL を組み立てる
 *
 * @param env 参照する環境変数
 * @returns プロキシ URL。`PROXY_SERVER` がなければ undefined
 * @throws 認証情報を付与する際に `PROXY_SERVER` が URL として不正な場合
 */
export function buildProxy(env: NodeJS.ProcessEnv): string | undefined {
  let proxy: string | undefined
  const proxyServer = env.PROXY_SERVER
  if (proxyServer) {
    // プロトコルがない場合は http:// を追加
    const normalizedProxyServer =
      proxyServer.startsWith('http://') || proxyServer.startsWith('https://')
        ? proxyServer
        : `http://${proxyServer}`

    const proxyUsername = env.PROXY_USERNAME
    const proxyPassword = env.PROXY_PASSWORD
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

  return proxy
}

/**
 * CycleTLS のレスポンスを Response に変換する
 *
 * @param response CycleTLS のレスポンス
 */
export function toResponse(
  response: Pick<
    Awaited<ReturnType<CycleTLSClient>>,
    'status' | 'headers' | 'data'
  >
): Response {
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

/**
 * プロキシサポート付きの CycleTLS fetch 関数
 */
export async function cycleTLSFetchWithProxy(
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

  const headers = extractHeaders(init?.headers)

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

  const proxy = buildProxy(process.env)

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

  return toResponse(response)
}

/**
 * CycleTLS インスタンスを終了する (初期化されている場合のみ)
 */
export async function exitCycleTLS(): Promise<void> {
  if (!cycleTLSInstancePromise) {
    return
  }
  try {
    const instance = await cycleTLSInstancePromise
    await instance.exit()
  } catch (error) {
    // インスタンスの終了に失敗しても致命的ではないため、警告ログのみ出力する
    const message =
      error instanceof Error ? error.message : 'Unknown error occurred'
    Logger.configure('cleanup').warn(
      `CycleTLS インスタンスの終了に失敗しました: ${message}`
    )
  }
}
