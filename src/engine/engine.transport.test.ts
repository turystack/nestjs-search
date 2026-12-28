import { afterEach, describe, expect, it, vi } from 'vitest'

import {
	SearchInvalidQueryError,
	SearchUnavailableError,
} from '@/search.errors.js'

import {
	EngineTransport,
	errorReason,
	errorType,
} from '@/engine/engine.transport.js'

function answering(status: number, text: string) {
	const fetch = vi.fn(
		async (_url: URL | string, _init?: RequestInit) =>
			new Response(text, {
				status,
			}),
	)

	return {
		fetch,
		transport: new EngineTransport({
			adapter: 'elasticsearch',
			fetch: fetch as unknown as typeof globalThis.fetch,
			node: 'http://engine:9200',
		}),
	}
}

afterEach(() => {
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})

describe('EngineTransport', () => {
	it('names its adapter, and uses the global fetch with a ten-second budget by default', async () => {
		const { fetch } = answering(200, '{"took":3}')
		const timeout = vi.spyOn(AbortSignal, 'timeout')

		vi.stubGlobal('fetch', fetch)

		const transport = new EngineTransport({
			adapter: 'elasticsearch',
			node: 'http://engine:9200',
		})

		expect(transport.adapter).toBe('elasticsearch')
		expect(
			await transport.request('GET', '/a', {
				index: 'a',
			}),
		).toEqual({
			body: {
				took: 3,
			},
			status: 200,
		})
		expect(fetch).toHaveBeenCalledExactlyOnceWith('http://engine:9200/a', {
			body: undefined,
			headers: {
				accept: 'application/json',
			},
			method: 'GET',
			signal: timeout.mock.results[0]?.value,
		})
		expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000)
	})

	it.each([
		'',
		'<html>ok</html>',
	])('answers an empty body for %j', async (text) => {
		expect(
			await answering(200, text).transport.request('HEAD', '/a', {
				index: 'a',
			}),
		).toEqual({
			body: {},
			status: 200,
		})
	})

	it('blames the engine, not the query, for a gateway page', async () => {
		const failure = await answering(502, '<html>bad gateway</html>')
			.transport.request('GET', '/a', {
				index: 'a',
			})
			.catch((error: unknown) => error)

		expect(failure).toBeInstanceOf(SearchUnavailableError)
		expect(failure).toMatchObject({
			adapter: 'elasticsearch',
			cause: new Error('HTTP 502'),
			index: 'a',
		})
	})

	it.each([
		[
			{
				error: {
					type: 'security_exception',
				},
			},
			401,
			new Error('HTTP 401 security_exception'),
		],
		[
			{
				error: 'timeout',
			},
			408,
			new Error('HTTP 408 timeout'),
		],
	])(
		'keeps the engine’s error type on an unavailable %j',
		(body, status, cause) => {
			expect(
				answering(200, '').transport.failure('a', status, body),
			).toMatchObject({
				cause,
				code: 'search.unavailable',
			})
		},
	)

	it.each([
		[
			'a refusal with no detail',
			{},
			'the engine refused the request: HTTP 400',
		],
		[
			'a type alone, as text',
			{
				error: 'no handler found',
			},
			'the engine refused the request: HTTP 400 no handler found',
		],
		[
			'a reason alone',
			{
				error: {
					reason: 'too many clauses',
				},
			},
			'the engine refused the request: HTTP 400 — too many clauses',
		],
	])('words %s', (_case, body, detail) => {
		const failure = answering(200, '').transport.failure('a', 400, body)

		expect(failure).toBeInstanceOf(SearchInvalidQueryError)
		expect(failure).toMatchObject({
			detail,
		})
	})
})

describe('errorType and errorReason', () => {
	it('read nothing from a body with no error', () => {
		expect(errorType(null)).toBeUndefined()
		expect(errorReason(null)).toBeUndefined()
		expect(
			errorReason({
				error: {
					reason: '',
				},
			}),
		).toBeUndefined()
		expect(
			errorReason({
				error: 'gone',
			}),
		).toBeUndefined()
	})
})
