import { expect, test } from 'vitest'
import { buildProxy, extractHeaders, toResponse } from '#/fetch'

test.each([
  [{}, undefined],
  [{ PROXY_SERVER: 'proxy:8080' }, 'http://proxy:8080'],
  [
    { PROXY_SERVER: 'https://proxy:8080', PROXY_USERNAME: 'u' },
    'https://proxy:8080',
  ],
  [
    {
      PROXY_SERVER: 'proxy:8080',
      PROXY_USERNAME: 'user@example',
      PROXY_PASSWORD: 'p:/@ss',
    },
    'http://user%40example:p%3A%2F%40ss@proxy:8080/',
  ],
])('buildProxy(%o)', (env, expected) => {
  expect(buildProxy(env)).toBe(expected)
})

test('rejects an invalid proxy URL', () => {
  expect(() =>
    buildProxy({
      PROXY_SERVER: 'bad host',
      PROXY_USERNAME: 'u',
      PROXY_PASSWORD: 'p',
    })
  ).toThrow(/Invalid PROXY_SERVER URL/)
})

const pairs: [string, string][] = [['accept', 'text/html']]

test.each([
  ['Headers', new Headers(pairs)],
  ['array', pairs],
  ['iterable', { [Symbol.iterator]: () => pairs[Symbol.iterator]() }],
  ['plain object', { accept: 'text/html' }],
])('extracts headers from a %s', (_shape, input) => {
  expect(extractHeaders(input)).toEqual({ accept: 'text/html' })
})

test('extracts nothing when headers are omitted', () => {
  expect(extractHeaders(undefined)).toEqual({})
})

test('converts a CycleTLS response, keeping repeated headers', async () => {
  const response = toResponse({
    status: 201,
    headers: { 'set-cookie': ['a=1', 'b=2'], 'x-one': 'v' },
    data: { ok: true },
  })

  expect(response.status).toBe(201)
  expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2'])
  expect(response.headers.get('x-one')).toBe('v')
  await expect(response.json()).resolves.toEqual({ ok: true })
})

test.each([
  ['<broken', '<broken'],
  [undefined, ''],
  [null, ''],
])('response body %s becomes "%s"', async (data, text) => {
  const response = toResponse({ status: 200, headers: {}, data })
  await expect(response.text()).resolves.toBe(text)
})
