import fs from 'node:fs'
import path from 'node:path'
import { expect, test, vi } from 'vitest'
import {
  createAuthenticationRecovery,
  getAuthCookies,
  isAuthenticationError,
  loadCachedCookies,
  loginWithRetry,
  saveCookies,
  withRetry,
} from '#/auth'
import { temporaryDirectory } from './helpers.js'

const day = 24 * 60 * 60 * 1000
const noSleep = () => Promise.resolve()

/** twitter-openapi-typescript が投げるエラーと同じ形を作る */
function httpError(status: number, body: unknown = {}) {
  return Object.assign(new Error(`HTTP ${status}`), {
    response: Response.json(body, { status }),
  })
}

test('saved cookies are readable and private to the owner', () => {
  const file = path.join(temporaryDirectory(), 'data', 'cookies.json')
  saveCookies(file, 'auth', 'ct0')

  expect(loadCachedCookies(file)).toMatchObject({
    auth_token: 'auth',
    ct0: 'ct0',
  })
  expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700)
})

test('getAuthCookies uses the cache without logging in', async () => {
  const file = path.join(temporaryDirectory(), 'cookies.json')
  saveCookies(file, 'auth', 'ct0')
  const config = { get: vi.fn() }

  await expect(getAuthCookies(config as never, file)).resolves.toEqual({
    authToken: 'auth',
    ct0: 'ct0',
    cached: true,
  })
  expect(config.get).not.toHaveBeenCalled()
})

test('expired cookies are ignored', () => {
  const file = path.join(temporaryDirectory(), 'cookies.json')
  const savedAt = Date.now() - 7 * day - 1000
  fs.writeFileSync(file, JSON.stringify({ auth_token: 'a', ct0: 'c', savedAt }))
  expect(loadCachedCookies(file)).toBeNull()
})

test('a missing cache returns null', () => {
  const file = path.join(temporaryDirectory(), 'cookies.json')
  expect(loadCachedCookies(file)).toBeNull()
})

test.each(['{', 'null', '{"auth_token":"a"}'])(
  'a broken cache (%s) returns null and is removed',
  (content) => {
    const file = path.join(temporaryDirectory(), 'cookies.json')
    fs.writeFileSync(file, content)
    expect(loadCachedCookies(file)).toBeNull()
    expect(fs.existsSync(file)).toBe(false)
  }
)

test.each([
  ['401', httpError(401), true],
  ['403 code 32', httpError(403, { errors: [{ code: 32 }] }), true],
  ['403 code 89', httpError(403, { errors: [{ code: 89 }] }), true],
  ['403 code 64', httpError(403, { errors: [{ code: 64 }] }), false],
  ['500', httpError(500), false],
  ['network error', new Error('network'), false],
])('isAuthenticationError(%s)', async (_name, error, expected) => {
  await expect(isAuthenticationError(error)).resolves.toBe(expected)
})

test('withRetry backs off exponentially and gives up after maxRetries', async () => {
  const sleep = vi.fn(noSleep)
  const fn = vi.fn(() => Promise.reject(new Error('down')))

  await expect(
    withRetry(fn, { maxRetries: 4, baseDelayMs: 100, maxDelayMs: 300, sleep })
  ).rejects.toThrow('down')
  expect(fn).toHaveBeenCalledTimes(4)
  expect(sleep.mock.calls).toEqual([[100], [200], [300]])
})

test('withRetry does not retry authentication errors', async () => {
  const fn = vi.fn(() => Promise.reject(httpError(401)))
  await expect(withRetry(fn, { sleep: noSleep })).rejects.toThrow('HTTP 401')
  expect(fn).toHaveBeenCalledTimes(1)
})

test.each([
  ['503 Service Unavailable', 3],
  ['wrong password', 1],
])(
  'login failing with "%s" is attempted %i time(s)',
  async (message, calls) => {
    const login = vi.fn(() => Promise.reject(new Error(message)))
    await expect(
      loginWithRetry(
        { login } as never,
        'user',
        'pass',
        undefined,
        undefined,
        3,
        noSleep
      )
    ).rejects.toThrow(message)
    expect(login).toHaveBeenCalledTimes(calls)
  }
)

test('cached cookies are refreshed only once', async () => {
  const invalidate = vi.fn()
  const refresh = vi.fn(noSleep)
  const recover = createAuthenticationRecovery({
    canRefresh: true,
    invalidate,
    refresh,
  })

  const fn = vi
    .fn<() => Promise<string>>()
    .mockRejectedValueOnce(httpError(401))
    .mockResolvedValue('ok')
  await expect(recover(fn)).resolves.toBe('ok')
  await expect(recover(() => Promise.reject(httpError(401)))).rejects.toThrow()
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(invalidate).toHaveBeenCalledTimes(2)
})

test('fresh cookies and non-authentication errors never trigger a login', async () => {
  const invalidate = vi.fn()
  const refresh = vi.fn(noSleep)
  const recover = createAuthenticationRecovery({
    canRefresh: false,
    invalidate,
    refresh,
  })

  await expect(
    recover(() => Promise.reject(new Error('network')))
  ).rejects.toThrow('network')
  expect(invalidate).not.toHaveBeenCalled()
  await expect(recover(() => Promise.reject(httpError(401)))).rejects.toThrow()
  expect(invalidate).toHaveBeenCalledTimes(1)
  expect(refresh).not.toHaveBeenCalled()
})

test('a failure right after refreshing discards the new cookies', async () => {
  const invalidate = vi.fn()
  const recover = createAuthenticationRecovery({
    canRefresh: true,
    invalidate,
    refresh: noSleep,
  })

  await expect(recover(() => Promise.reject(httpError(401)))).rejects.toThrow()
  expect(invalidate).toHaveBeenCalledTimes(2)
})
