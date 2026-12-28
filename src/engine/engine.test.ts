import { createHash } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { defineIndex } from '@/define-index.js'
import type {
	AdapterSearchRequest,
	SortKey,
} from '@/search.adapter.interface.js'
import {
	SearchIndexMissingError,
	SearchInvalidQueryError,
	SearchUnavailableError,
} from '@/search.errors.js'

import {
	createElasticsearchSearchAdapter,
	elasticsearchAuth,
} from '@/elasticsearch/elasticsearch.adapter.js'
import { SearchBulkError } from '@/engine/engine.adapter.js'
import { indexMapping } from '@/engine/engine.mapping.js'
import {
	fromSortValues,
	searchBody,
	searchManyBody,
	termQuery,
	toSearchAfter,
} from '@/engine/engine.query.js'
import { EngineTransport } from '@/engine/engine.transport.js'
import { awsSigV4Signer, NodeSha256 } from '@/opensearch/aws-sigv4.js'
import { createOpenSearchSearchAdapter } from '@/opensearch/opensearch.adapter.js'
import { parseWebsearch } from '@/text/websearch.js'

const productIndex = defineIndex('product', {
	fields: {
		brand: 'keyword',
		created_at: 'date',
		description: 'text',
		featured: 'boolean',
		name: {
			boost: 3,
			type: 'text',
		},
		price_cents: 'number',
	},
	language: 'pt-br',
	schema: z.object({
		brand: z.string().nullable(),
		created_at: z.date(),
		description: z.string().nullable(),
		featured: z.boolean(),
		name: z.string(),
		organization_id: z.string(),
		price_cents: z.number().nullable(),
		product_id: z.string(),
	}),
	tenant: 'organization_id',
})

const ID: SortKey = {
	direction: 'asc',
	field: 'product_id',
	kind: 'id',
}

const request = (
	overrides: Partial<AdapterSearchRequest> = {},
): AdapterSearchRequest => ({
	facetLimit: 20,
	facets: [],
	filters: [],
	index: productIndex,
	limit: 10,
	offset: 0,
	reverse: false,
	sort: [
		ID,
	],
	tenant: 'org',
	total: true,
	...overrides,
})

/** A `fetch` that records requests and answers from a queue. */
function fakeFetch(
	...responses: [
		number,
		unknown,
	][]
) {
	const calls: {
		body?: string
		headers: Record<string, string>
		method: string
		url: string
	}[] = []
	const fetch = vi.fn(
		async (url: string | URL | Request, init?: RequestInit) => {
			calls.push({
				body: init?.body as string | undefined,
				headers: init?.headers as Record<string, string>,
				method: init?.method as string,
				url: String(url),
			})

			const [status, body] = responses.shift() ?? [
				200,
				{},
			]

			return new Response(JSON.stringify(body), {
				status,
			})
		},
	)

	return {
		calls,
		fetch: fetch as unknown as typeof globalThis.fetch,
	}
}

describe('indexMapping', () => {
	it('maps every declared field, the tenant, the key and the routing fields', () => {
		expect(indexMapping(productIndex)).toEqual({
			mappings: {
				dynamic: false,
				properties: {
					brand: {
						type: 'keyword',
					},
					created_at: {
						type: 'date',
					},
					description: {
						analyzer: 'turystack_text',
						fields: {
							fuzzy: {
								analyzer: 'turystack_fuzzy',
								type: 'text',
							},
							keyword: {
								ignore_above: 256,
								type: 'keyword',
							},
						},
						type: 'text',
					},
					featured: {
						type: 'boolean',
					},
					name: {
						analyzer: 'turystack_text',
						fields: {
							fuzzy: {
								analyzer: 'turystack_fuzzy',
								type: 'text',
							},
							keyword: {
								ignore_above: 256,
								type: 'keyword',
							},
						},
						type: 'text',
					},
					organization_id: {
						type: 'keyword',
					},
					price_cents: {
						type: 'double',
					},
					product_id: {
						type: 'keyword',
					},
					search_index: {
						type: 'keyword',
					},
					search_key: {
						type: 'keyword',
					},
					search_tombstone: {
						type: 'boolean',
					},
				},
			},
			settings: {
				analysis: {
					analyzer: {
						turystack_fuzzy: {
							filter: [
								'lowercase',
								'asciifolding',
							],
							tokenizer: 'standard',
							type: 'custom',
						},
						turystack_text: {
							filter: [
								'lowercase',
								'asciifolding',
								'turystack_stop',
								'turystack_stem',
							],
							tokenizer: 'standard',
							type: 'custom',
						},
					},
					filter: {
						turystack_stem: {
							language: 'brazilian',
							type: 'stemmer',
						},
						turystack_stop: {
							stopwords: '_brazilian_',
							type: 'stop',
						},
					},
				},
			},
		})
	})

	it('folds without stemming for the simple language', () => {
		const simple = defineIndex('note', {
			fields: {
				title: 'text',
			},
			language: 'simple',
			schema: z.object({
				note_id: z.string(),
				organization_id: z.string(),
				title: z.string(),
			}),
			tenant: 'organization_id',
		})

		expect(indexMapping(simple).settings).toEqual({
			analysis: {
				analyzer: expect.objectContaining({
					turystack_text: {
						filter: [
							'lowercase',
							'asciifolding',
						],
						tokenizer: 'standard',
						type: 'custom',
					},
				}),
				filter: {},
			},
		})
	})
})

describe('searchBody', () => {
	it('builds tenant, term with typo fallback, post_filter, disjunctive facets and sort', () => {
		const body = searchBody(
			request({
				facetLimit: 5,
				facets: [
					'brand',
				],
				filters: [
					{
						field: 'brand',
						operator: 'in',
						values: [
							'acme',
						],
					},
					{
						field: 'price_cents',
						greaterThanOrEqual: 100,
						operator: 'range',
					},
				],
				match: {
					fuzzy: {
						term: 'camiseta',
						threshold: 0.6,
					},
					query: {
						kind: 'term',
						word: 'camiseta',
					},
					text: 'camiseta',
				},
				sort: [
					{
						direction: 'desc',
						field: '_score',
						kind: 'score',
					},
					ID,
				],
			}),
		)
		const exact = {
			multi_match: {
				fields: [
					'description^1',
					'name^3',
				],
				operator: 'and',
				query: 'camiseta',
				type: 'best_fields',
			},
		}

		expect(body).toEqual({
			_source: true,
			aggs: {
				'facet:product:brand': {
					aggs: {
						values: {
							terms: {
								field: 'brand',
								order: [
									{
										_count: 'desc',
									},
									{
										_key: 'asc',
									},
								],
								size: 5,
							},
						},
					},
					filter: {
						bool: {
							filter: [
								{
									range: {
										price_cents: {
											gte: 100,
										},
									},
								},
							],
						},
					},
				},
			},
			from: 0,
			post_filter: {
				bool: {
					filter: [
						{
							terms: {
								brand: [
									'acme',
								],
							},
						},
						{
							range: {
								price_cents: {
									gte: 100,
								},
							},
						},
					],
				},
			},
			query: {
				bool: {
					filter: [
						{
							term: {
								organization_id: 'org',
							},
						},
					],
					must: [
						{
							bool: {
								minimum_should_match: 1,
								should: [
									{
										script_score: {
											query: exact,
											script: {
												source: '1 + _score / (1 + _score)',
											},
										},
									},
									{
										script_score: {
											query: {
												bool: {
													must: [
														{
															multi_match: {
																fields: [
																	'description.fuzzy^1',
																	'name.fuzzy^3',
																],
																fuzziness: 'AUTO',
																operator: 'and',
																query: 'camiseta',
															},
														},
													],
													must_not: [
														exact,
													],
												},
											},
											script: {
												source: '_score / (1 + _score)',
											},
										},
									},
								],
							},
						},
					],
					// A tombstone is never a hit.
					must_not: [
						{
							term: {
								search_tombstone: true,
							},
						},
					],
				},
			},
			size: 10,
			sort: [
				{
					_score: {
						order: 'desc',
					},
				},
				{
					search_key: {
						order: 'asc',
					},
				},
			],
			track_total_hits: true,
		})
	})

	it('translates every filter operator', () => {
		const at = new Date('2026-01-01T00:00:00.000Z')
		const body = searchBody(
			request({
				filters: [
					{
						field: 'brand',
						operator: 'not_in',
						values: [
							'x',
						],
					},
					{
						field: 'brand',
						operator: 'empty',
					},
					{
						field: 'price_cents',
						operator: 'present',
					},
					{
						field: 'featured',
						operator: 'equal',
						value: true,
					},
					{
						field: 'created_at',
						greaterThan: at,
						lessThanOrEqual: at,
						operator: 'range',
					},
				],
			}),
		)

		expect(
			(
				body.post_filter as {
					bool: {
						filter: unknown[]
					}
				}
			).bool.filter,
		).toEqual([
			{
				bool: {
					must_not: [
						{
							terms: {
								brand: [
									'x',
								],
							},
						},
					],
				},
			},
			{
				bool: {
					must_not: [
						{
							exists: {
								field: 'brand',
							},
						},
					],
				},
			},
			{
				exists: {
					field: 'price_cents',
				},
			},
			{
				term: {
					featured: true,
				},
			},
			{
				range: {
					created_at: {
						gt: at.toISOString(),
						lte: at.toISOString(),
					},
				},
			},
		])
	})

	it('reads backwards with missing values first, and resumes with search_after', () => {
		const sort: SortKey[] = [
			{
				direction: 'desc',
				field: 'price_cents',
				kind: 'number',
			},
			ID,
		]
		const body = searchBody(
			request({
				after: {
					inclusive: false,
					values: [
						null,
						'p6',
					],
				},
				reverse: true,
				sort,
				total: false,
			}),
		)

		expect(body.sort).toEqual([
			{
				price_cents: {
					missing: '_first',
					order: 'asc',
				},
			},
			{
				search_key: {
					order: 'desc',
				},
			},
		])
		expect(body.search_after).toEqual([
			'-Infinity',
			'p6',
		])
		expect(body).not.toHaveProperty('aggs')
		expect(body).not.toHaveProperty('post_filter')
	})

	it('refuses a partial or inclusive boundary', () => {
		expect(() =>
			searchBody(
				request({
					after: {
						inclusive: true,
						values: [
							'p1',
						],
					},
				}),
			),
		).toThrow('strictly after a full boundary')
	})

	it('matches nothing when the term is only stopwords and typo matching is off', () => {
		const body = searchBody(
			request({
				match: {
					query: {
						kind: 'term',
						word: 'de',
					},
					text: 'de',
				},
			}),
		)

		expect(
			(
				body.query as {
					bool: {
						must: unknown[]
					}
				}
			).bool.must,
		).toEqual([
			{
				match_none: {},
			},
		])
	})
})

describe('termQuery', () => {
	const tree = (text: string) =>
		termQuery(parseWebsearch(text).node as never, productIndex)

	it('drops stopword operands and builds AND / OR / NOT / phrase', () => {
		const word = (query: string) => ({
			multi_match: {
				fields: [
					'description^1',
					'name^3',
				],
				operator: 'and',
				query,
				type: 'best_fields',
			},
		})

		expect(tree('camiseta de algodao')).toEqual({
			bool: {
				must: [
					word('camiseta'),
					word('algodao'),
				],
			},
		})
		expect(tree('jeans or de')).toEqual(word('jeans'))
		expect(tree('-de')).toBeUndefined()
		expect(tree('jeans or "calça jeans" -azul')).toEqual({
			bool: {
				minimum_should_match: 1,
				should: [
					word('jeans'),
					{
						bool: {
							must: [
								{
									multi_match: {
										fields: [
											'description^1',
											'name^3',
										],
										query: 'calca jeans',
										type: 'phrase',
									},
								},
								{
									bool: {
										must_not: [
											word('azul'),
										],
									},
								},
							],
						},
					},
				],
			},
		})
		expect(tree('"de da"')).toBeUndefined()
	})
})

describe('sort values', () => {
	const sort: SortKey[] = [
		{
			direction: 'asc',
			field: 'created_at',
			kind: 'date',
		},
		{
			direction: 'desc',
			field: 'featured',
			kind: 'boolean',
		},
		{
			direction: 'asc',
			field: 'price_cents',
			kind: 'number',
		},
		{
			direction: 'asc',
			field: 'brand',
			kind: 'keyword',
		},
		{
			direction: 'desc',
			field: '_score',
			kind: 'score',
		},
		ID,
	]

	it('reads engine sort values into the core form, NULL for a missing field', () => {
		expect(
			fromSortValues(
				sort,
				[
					1767225600123,
					1,
					'Infinity',
					null,
					1.5,
					'p1',
				],
				{
					brand: null,
					created_at: '2026-01-01T00:00:00.123Z',
					featured: true,
					search_key: 'p1',
				},
				1.5,
			),
		).toEqual([
			'2026-01-01T00:00:00.123Z',
			true,
			null,
			null,
			1.5,
			'p1',
		])
	})

	it('writes the core form back as search_after, with each type’s sentinel for NULL', () => {
		expect(
			toSearchAfter(sort, [
				'2026-01-01T00:00:00.123Z',
				false,
				null,
				null,
				1.5,
				'p1',
			]),
		).toEqual([
			1767225600123,
			0,
			'Infinity',
			null,
			1.5,
			'p1',
		])
		expect(
			toSearchAfter(
				[
					{
						direction: 'asc',
						field: 'created_at',
						kind: 'date',
					},
					{
						direction: 'desc',
						field: 'created_at',
						kind: 'date',
					},
					{
						direction: 'asc',
						field: 'featured',
						kind: 'boolean',
					},
					{
						direction: 'desc',
						field: 'featured',
						kind: 'boolean',
					},
				],
				[
					null,
					null,
					null,
					null,
				],
			),
		).toEqual([
			'9223372036854775807',
			'-9223372036854775808',
			2147483647,
			-2147483648,
		])
	})
})

describe('searchManyBody', () => {
	it('scopes each index by name and orders by score, index, key', () => {
		const body = searchManyBody({
			after: [
				1.5,
				'customer',
				'c1',
			],
			facetLimit: 3,
			limit: 2,
			offset: 0,
			requests: [
				{
					facets: [
						'brand',
					],
					filters: [
						{
							field: 'featured',
							operator: 'equal',
							value: true,
						},
					],
					index: productIndex,
					tenant: 'org',
				},
			],
			reverse: true,
			total: false,
		})

		expect(body).toMatchObject({
			aggs: {
				// Disjunctive: the brand facet keeps the featured filter.
				'facet:product:brand': {
					filter: {
						bool: {
							filter: [
								{
									term: {
										search_index: 'product',
									},
								},
								{
									term: {
										featured: true,
									},
								},
							],
						},
					},
				},
			},
			post_filter: {
				bool: {
					minimum_should_match: 1,
					should: [
						{
							bool: {
								filter: [
									{
										term: {
											search_index: 'product',
										},
									},
									{
										term: {
											featured: true,
										},
									},
								],
							},
						},
					],
				},
			},
			query: {
				bool: {
					minimum_should_match: 1,
					should: [
						{
							bool: {
								filter: [
									{
										term: {
											search_index: 'product',
										},
									},
									{
										term: {
											organization_id: 'org',
										},
									},
								],
							},
						},
					],
				},
			},
			search_after: [
				1.5,
				'customer',
				'c1',
			],
			size: 2,
			sort: [
				{
					_score: {
						order: 'asc',
					},
				},
				{
					search_index: {
						order: 'desc',
					},
				},
				{
					search_key: {
						order: 'desc',
					},
				},
			],
			track_total_hits: false,
		})
	})
})

describe('EngineTransport', () => {
	it('signs every request and sends JSON or NDJSON', async () => {
		const { calls, fetch } = fakeFetch(
			[
				200,
				{
					ok: 1,
				},
			],
			[
				200,
				{},
			],
		)
		const transport = new EngineTransport({
			adapter: 'opensearch',
			fetch,
			node: 'http://engine:9200/',
			signer: (request) => ({
				...request,
				headers: {
					...request.headers,
					'x-signed': 'yes',
				},
			}),
		})

		expect(
			await transport.request('POST', '/a/_search', {
				body: {
					size: 1,
				},
				index: 'a',
			}),
		).toEqual({
			body: {
				ok: 1,
			},
			status: 200,
		})
		await transport.request('POST', '/_bulk', {
			body: '{}\n',
			index: 'a',
			ndjson: true,
		})

		expect(calls[0]).toEqual({
			body: '{"size":1}',
			headers: {
				accept: 'application/json',
				'content-type': 'application/json',
				'x-signed': 'yes',
			},
			method: 'POST',
			url: 'http://engine:9200/a/_search',
		})
		expect(calls[1]?.headers['content-type']).toBe('application/x-ndjson')
	})

	it.each([
		[
			404,
			{
				error: {
					type: 'index_not_found_exception',
				},
			},
			SearchIndexMissingError,
		],
		[
			400,
			{
				error: {
					reason: 'the term was "Beatriz"',
					type: 'parsing_exception',
				},
			},
			SearchInvalidQueryError,
		],
		[
			503,
			{},
			SearchUnavailableError,
		],
		[
			429,
			{},
			SearchUnavailableError,
		],
		[
			403,
			{},
			SearchUnavailableError,
		],
	] as const)('maps HTTP %s', async (status, body, Class) => {
		const { fetch } = fakeFetch([
			status,
			body,
		])
		const transport = new EngineTransport({
			adapter: 'opensearch',
			fetch,
			node: 'http://engine:9200',
		})
		const error = await transport
			.request('GET', '/a', {
				index: 'a',
			})
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(Class)

		// The engine's reason reaches the log field as given: the term is
		// personal data, not a secret. The API body stays the fixed message.
		if (error instanceof SearchInvalidQueryError) {
			expect(error.detail).toBe(
				'the engine refused the request: HTTP 400 parsing_exception — the term was "Beatriz"',
			)
			expect(error.message).not.toContain('Beatriz')
		}
	})

	it('maps a network failure to search.unavailable, and lets an allowed status through', async () => {
		const failing = new EngineTransport({
			adapter: 'opensearch',
			fetch: (async () => {
				throw new TypeError('fetch failed')
			}) as typeof fetch,
			node: 'http://engine:9200',
		})

		await expect(
			failing.request('GET', '/', {
				index: 'a',
			}),
		).rejects.toBeInstanceOf(SearchUnavailableError)

		const { fetch } = fakeFetch([
			404,
			{},
		])

		expect(
			await new EngineTransport({
				adapter: 'opensearch',
				fetch,
				node: 'http://engine:9200',
			}).request('DELETE', '/a-v1', {
				allow: [
					404,
				],
				index: 'a',
			}),
		).toMatchObject({
			status: 404,
		})
	})
})

describe('EngineSearchAdapter writes', () => {
	const document = {
		brand: 'acme',
		created_at: new Date('2026-01-01T00:00:00.000Z'),
		description: null,
		featured: true,
		name: 'Camiseta',
		organization_id: 'org',
		price_cents: 100,
		product_id: 'p1',
	}

	it('sends one NDJSON bulk through the alias, with require_alias', async () => {
		const { calls, fetch } = fakeFetch(
			// No reindex running: the pending alias is not there.
			[
				404,
				{},
			],
			[
				200,
				{
					errors: false,
					items: [],
				},
			],
		)
		const adapter = createOpenSearchSearchAdapter({
			fetch,
			indexPrefix: 'dev-',
			node: 'http://engine:9200',
			refresh: 'wait_for',
		})

		await adapter.write(productIndex, [
			{
				document,
				operation: 'index',
			},
			{
				id: 'p2',
				operation: 'remove',
			},
		])

		expect(calls[0]?.url).toBe('http://engine:9200/_alias/dev-product-pending')
		expect(calls[1]?.url).toBe('http://engine:9200/_bulk?refresh=wait_for')
		expect(calls[1]?.body?.split('\n')).toEqual([
			'{"index":{"_id":"p1","_index":"dev-product","require_alias":true}}',
			`{"brand":"acme","created_at":"2026-01-01T00:00:00.000Z","description":null,"featured":true,"name":"Camiseta","organization_id":"org","price_cents":100,"product_id":"p1","search_index":"product","search_key":"p1"}`,
			'{"delete":{"_id":"p2","_index":"dev-product","require_alias":true}}',
			'',
		])
	})

	it('writes live into the pending version too, a delete as a tombstone', async () => {
		const { calls, fetch } = fakeFetch(
			[
				200,
				{
					'dev-product-v4': {
						aliases: {
							'dev-product-pending': {},
						},
					},
				},
			],
			[
				200,
				{
					errors: true,
					items: [
						{
							index: {
								_id: 'p1',
								status: 200,
							},
						},
						// The reindex was dropped meanwhile: nothing to keep in step.
						{
							index: {
								_id: 'p1',
								error: {
									type: 'index_not_found_exception',
								},
								status: 404,
							},
						},
						{
							delete: {
								_id: 'p2',
								status: 200,
							},
						},
						{
							index: {
								_id: 'p2',
								status: 201,
							},
						},
					],
				},
			],
		)
		const adapter = createOpenSearchSearchAdapter({
			fetch,
			indexPrefix: 'dev-',
			node: 'http://engine:9200',
		})

		await adapter.write(productIndex, [
			{
				document,
				operation: 'index',
			},
			{
				id: 'p2',
				operation: 'remove',
			},
		])

		expect(calls[1]?.body?.split('\n')).toEqual([
			'{"index":{"_id":"p1","_index":"dev-product","require_alias":true}}',
			`{"brand":"acme","created_at":"2026-01-01T00:00:00.000Z","description":null,"featured":true,"name":"Camiseta","organization_id":"org","price_cents":100,"product_id":"p1","search_index":"product","search_key":"p1"}`,
			'{"index":{"_id":"p1","_index":"dev-product-v4"}}',
			`{"brand":"acme","created_at":"2026-01-01T00:00:00.000Z","description":null,"featured":true,"name":"Camiseta","organization_id":"org","price_cents":100,"product_id":"p1","search_index":"product","search_key":"p1"}`,
			'{"delete":{"_id":"p2","_index":"dev-product","require_alias":true}}',
			'{"index":{"_id":"p2","_index":"dev-product-v4"}}',
			'{"search_index":"product","search_key":"p2","search_tombstone":true}',
			'',
		])
	})

	it('counts the load documents a live write got to first', async () => {
		const { fetch } = fakeFetch([
			200,
			{
				errors: true,
				items: [
					{
						create: {
							_id: 'p1',
							error: {
								type: 'version_conflict_engine_exception',
							},
							status: 409,
						},
					},
					{
						create: {
							_id: 'p2',
							status: 201,
						},
					},
				],
			},
		])
		const adapter = createOpenSearchSearchAdapter({
			fetch,
			node: 'http://engine:9200',
		})

		expect(
			await adapter.write(
				productIndex,
				[
					{
						document,
						operation: 'index',
					},
					{
						document: {
							...document,
							product_id: 'p2',
						},
						operation: 'index',
					},
				],
				{
					load: true,
					version: 2,
				},
			),
		).toEqual({
			superseded: 1,
		})
	})

	it('writes a reindex load to the physical version, without require_alias', async () => {
		const { calls, fetch } = fakeFetch([
			200,
			{
				errors: false,
			},
		])
		const adapter = createOpenSearchSearchAdapter({
			fetch,
			node: 'http://engine:9200',
		})

		await adapter.write(
			productIndex,
			[
				{
					document,
					operation: 'index',
				},
			],
			{
				load: true,
				version: 3,
			},
		)
		await adapter.write(productIndex, [])

		expect(calls).toHaveLength(1)
		expect(calls[0]?.url).toBe('http://engine:9200/_bulk?refresh=false')
		// Create-only, so a live write's newer copy is never overwritten.
		expect(calls[0]?.body).toContain(
			'{"create":{"_id":"p1","_index":"product-v3"}}',
		)
	})

	it('surfaces refused items, and a missing alias as search.index_missing', async () => {
		const { fetch } = fakeFetch(
			[
				404,
				{},
			],
			[
				200,
				{
					errors: true,
					items: [
						{
							index: {
								_id: 'p1',
								error: {
									reason: 'failed to parse field [price_cents] value "abc"',
									type: 'mapper_parsing_exception',
								},
								status: 400,
							},
						},
						{
							delete: {
								_id: 'p2',
								result: 'not_found',
								status: 404,
							},
						},
					],
				},
			],
			[
				200,
				{
					errors: true,
					items: [
						{
							index: {
								_id: 'p1',
								error: {
									type: 'index_not_found_exception',
								},
								status: 404,
							},
						},
					],
				},
			],
		)
		const adapter = createOpenSearchSearchAdapter({
			fetch,
			node: 'http://engine:9200',
		})
		const operations = [
			{
				document,
				operation: 'index' as const,
			},
			{
				id: 'p2',
				operation: 'remove' as const,
			},
		]
		const error = await adapter
			.write(productIndex, operations)
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(SearchBulkError)
		expect(error).toMatchObject({
			failures: [
				{
					id: 'p1',
					operation: 'index',
					reason: 'failed to parse field [price_cents] value "abc"',
					status: 400,
					type: 'mapper_parsing_exception',
				},
			],
			index: 'product',
		})
		expect((error as Error).message).toContain(
			'p1 (mapper_parsing_exception: failed to parse field [price_cents] value "abc")',
		)
		await expect(
			adapter.write(productIndex, operations),
		).rejects.toBeInstanceOf(SearchIndexMissingError)
	})
})

describe('EngineSearchAdapter reads', () => {
	it('revives dates, reads totals, hits and facets', async () => {
		const { calls, fetch } = fakeFetch([
			200,
			{
				aggregations: {
					'facet:product:brand': {
						values: {
							buckets: [
								{
									doc_count: 2,
									key: 'acme',
								},
							],
						},
					},
				},
				hits: {
					hits: [
						{
							_score: null,
							_source: {
								brand: 'acme',
								created_at: '2026-01-01T00:00:00.000Z',
								description: null,
								featured: true,
								name: 'Camiseta',
								organization_id: 'org',
								price_cents: 100,
								product_id: 'p1',
								search_index: 'product',
								search_key: 'p1',
							},
							sort: [
								'p1',
							],
						},
					],
					total: {
						relation: 'eq',
						value: 1,
					},
				},
			},
		])
		const adapter = createElasticsearchSearchAdapter({
			auth: {
				apiKey: 'a2V5',
			},
			fetch,
			node: 'https://elastic:9200',
		})
		const result = await adapter.search(
			request({
				facets: [
					'brand',
				],
			}),
		)

		expect(adapter.name).toBe('elasticsearch')
		expect(calls[0]?.headers.authorization).toBe('ApiKey a2V5')
		expect(calls[0]?.url).toBe('https://elastic:9200/product/_search')
		expect(result).toEqual({
			facets: {
				brand: [
					{
						count: 2,
						value: 'acme',
					},
				],
			},
			hits: [
				{
					document: {
						brand: 'acme',
						created_at: new Date('2026-01-01T00:00:00.000Z'),
						description: null,
						featured: true,
						name: 'Camiseta',
						organization_id: 'org',
						price_cents: 100,
						product_id: 'p1',
					},
					id: 'p1',
					score: 0,
					sortValues: [
						'p1',
					],
				},
			],
			total: 1,
		})
	})

	it('reads a multi-index answer, tagging each hit with its index', async () => {
		const { calls, fetch } = fakeFetch([
			200,
			{
				hits: {
					hits: [
						{
							_score: 1.5,
							_source: {
								created_at: '2026-01-01T00:00:00.000Z',
								product_id: 'p1',
								search_index: 'product',
								search_key: 'p1',
							},
							sort: [
								1.5,
								'product',
								'p1',
							],
						},
					],
					total: 1,
				},
			},
		])
		const adapter = createOpenSearchSearchAdapter({
			fetch,
			indexPrefix: 'dev-',
			node: 'http://engine:9200',
		})
		const result = await adapter.searchMany({
			facetLimit: 20,
			limit: 10,
			offset: 0,
			requests: [
				{
					facets: [],
					filters: [],
					index: productIndex,
					tenant: 'org',
				},
			],
			reverse: false,
			total: true,
		})

		expect(calls[0]?.url).toBe('http://engine:9200/dev-product/_search')
		expect(result.total).toBe(1)
		expect(result.facets).toEqual({})
		expect(result.hits[0]).toMatchObject({
			id: 'p1',
			index: 'product',
			score: 1.5,
			sortValues: [
				1.5,
				'product',
				'p1',
			],
		})
	})
})

describe('EngineSearchAdapter lifecycle', () => {
	it('creates, lists, swaps atomically and drops versions behind the alias', async () => {
		const { calls, fetch } = fakeFetch(
			[
				200,
				{},
			],
			[
				200,
				[
					{
						index: 'dev-product-v2',
					},
					{
						index: 'dev-product-v1',
					},
					{
						index: 'dev-product-vx',
					},
				],
			],
			[
				200,
				{
					'dev-product-v1': {
						aliases: {
							'dev-product': {},
						},
					},
				},
			],
			[
				200,
				{},
			],
			// The pending mark of the reindex being swapped in.
			[
				200,
				{
					'dev-product-v2': {},
				},
			],
			[
				200,
				{
					'dev-product-v1': {},
				},
			],
			[
				200,
				{},
			],
			[
				404,
				{},
			],
			[
				404,
				{
					error: 'alias [dev-product] missing',
					status: 404,
				},
			],
		)
		const adapter = createOpenSearchSearchAdapter({
			fetch,
			indexPrefix: 'dev-',
			node: 'http://engine:9200',
		})

		await adapter.lifecycle.createIndex(productIndex, 2)
		expect(await adapter.lifecycle.listVersions(productIndex)).toEqual([
			1,
			2,
		])
		expect(await adapter.lifecycle.currentVersion(productIndex)).toBe(1)
		await adapter.lifecycle.swapAlias(productIndex, 2)
		await adapter.lifecycle.dropIndex(productIndex, 9)
		expect(await adapter.lifecycle.currentVersion(productIndex)).toBe(undefined)

		expect(calls.map((call) => `${call.method} ${call.url.slice(18)}`)).toEqual(
			[
				'PUT /dev-product-v2',
				'GET /_cat/indices/dev-product-v*?format=json&h=index',
				'GET /_alias/dev-product',
				'POST /dev-product-v2/_refresh',
				'GET /_alias/dev-product-pending',
				'GET /_alias/dev-product',
				'POST /_aliases',
				'DELETE /dev-product-v9',
				'GET /_alias/dev-product',
			],
		)
		expect(JSON.parse(calls[0]?.body as string)).toEqual(
			indexMapping(productIndex),
		)
		// One atomic request: the pending mark goes as the alias moves.
		expect(JSON.parse(calls[6]?.body as string)).toEqual({
			actions: [
				{
					remove: {
						alias: 'dev-product-pending',
						index: 'dev-product-v2',
					},
				},
				{
					remove: {
						alias: 'dev-product',
						index: 'dev-product-v1',
					},
				},
				{
					add: {
						alias: 'dev-product',
						index: 'dev-product-v2',
					},
				},
			],
		})
	})
})

describe('EngineSearchAdapter pending mark', () => {
	it('marks a reindex pending, refuses a second, clears and purges tombstones', async () => {
		const { calls, fetch } = fakeFetch(
			// markPending(3): nothing pending, add, re-read only ours.
			[
				404,
				{},
			],
			[
				200,
				{},
			],
			[
				200,
				{
					'product-v3': {},
				},
			],
			// markPending(4) while 3 runs: refused before adding anything.
			[
				200,
				{
					'product-v3': {},
				},
			],
			// clearPending(): read, remove v3.
			[
				200,
				{
					'product-v3': {},
				},
			],
			[
				200,
				{},
			],
			// purgeTombstones(3): refresh, delete by query.
			[
				200,
				{},
			],
			[
				200,
				{
					deleted: 2,
				},
			],
		)
		const adapter = createOpenSearchSearchAdapter({
			fetch,
			node: 'http://engine:9200',
			pendingCacheMilliseconds: 0,
		})

		await adapter.lifecycle.markPending(productIndex, 3)
		await expect(
			adapter.lifecycle.markPending(productIndex, 4),
		).rejects.toMatchObject({
			code: 'search.reindex_in_progress',
			statusCode: 409,
			version: 3,
		})
		await adapter.lifecycle.clearPending(productIndex)
		await adapter.lifecycle.purgeTombstones(productIndex, 3)

		expect(calls.map((call) => `${call.method} ${call.url.slice(18)}`)).toEqual(
			[
				'GET /_alias/product-pending',
				'POST /_aliases',
				'GET /_alias/product-pending',
				'GET /_alias/product-pending',
				'GET /_alias/product-pending',
				'POST /_aliases',
				'POST /product-v3/_refresh',
				'POST /product-v3/_delete_by_query?refresh=true&conflicts=proceed',
			],
		)
		expect(JSON.parse(calls[1]?.body as string)).toEqual({
			actions: [
				{
					add: {
						alias: 'product-pending',
						index: 'product-v3',
					},
				},
			],
		})
		expect(JSON.parse(calls[5]?.body as string)).toEqual({
			actions: [
				{
					remove: {
						alias: 'product-pending',
						index: 'product-v3',
					},
				},
			],
		})
		expect(JSON.parse(calls[7]?.body as string)).toEqual({
			query: {
				term: {
					search_tombstone: true,
				},
			},
		})
	})

	it('backs off when a lower version marked itself at the same time', async () => {
		const { calls, fetch } = fakeFetch(
			[
				404,
				{},
			],
			[
				200,
				{},
			],
			[
				200,
				{
					'product-v2': {},
					'product-v3': {},
				},
			],
			[
				200,
				{},
			],
		)
		const adapter = createOpenSearchSearchAdapter({
			fetch,
			node: 'http://engine:9200',
			pendingCacheMilliseconds: 0,
		})

		await expect(
			adapter.lifecycle.markPending(productIndex, 3),
		).rejects.toMatchObject({
			code: 'search.reindex_in_progress',
			version: 2,
		})
		expect(JSON.parse(calls[3]?.body as string)).toEqual({
			actions: [
				{
					remove: {
						alias: 'product-pending',
						index: 'product-v3',
					},
				},
			],
		})
	})
})

describe('request signers', () => {
	it('adds basic auth for Elasticsearch', () => {
		expect(
			(
				elasticsearchAuth({
					password: 'secret',
					username: 'elastic',
				})({
					headers: {},
					method: 'GET',
					url: 'http://x',
				}) as {
					headers: Record<string, string>
				}
			).headers.authorization,
		).toBe(`Basic ${Buffer.from('elastic:secret').toString('base64')}`)
	})

	it('signs with SigV4 for Amazon OpenSearch Service', async () => {
		const signer = awsSigV4Signer({
			credentials: {
				accessKeyId: 'AKIDEXAMPLE',
				secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
				sessionToken: 'token',
			},
			region: 'us-east-1',
			signingDate: () => new Date('2026-10-31T12:00:00.000Z'),
		})
		const request = {
			body: '{"size":1}',
			headers: {
				'content-type': 'application/json',
			},
			method: 'POST' as const,
			url: 'https://search-acme.us-east-1.es.amazonaws.com/product/_search?x=1',
		}
		const signed = await signer(request)
		const again = await signer(request)

		expect(signed.headers.authorization).toMatch(
			/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261031\/us-east-1\/es\/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$/,
		)
		expect(signed.headers['x-amz-date']).toBe('20261031T120000Z')
		expect(signed.headers['x-amz-security-token']).toBe('token')
		expect(signed.headers['x-amz-content-sha256']).toBe(
			createHash('sha256').update('{"size":1}').digest('hex'),
		)
		expect(again.headers.authorization).toBe(signed.headers.authorization)
		expect(signed.url).toBe(request.url)
	})

	it('hashes and keys HMACs over node:crypto', async () => {
		const hash = new NodeSha256()

		hash.update('abc')
		expect(Buffer.from(await hash.digest()).toString('hex')).toBe(
			'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
		)
		hash.reset()
		hash.update(
			new Uint8Array([
				97,
				98,
				99,
			]),
		)
		expect(Buffer.from(await hash.digest()).toString('hex')).toBe(
			'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
		)

		const hmac = new NodeSha256('key')

		hmac.update('The quick brown fox jumps over the lazy dog')
		expect(Buffer.from(await hmac.digest()).toString('hex')).toBe(
			'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8',
		)
	})

	it('picks the AWS signer from options, and lets a custom one win', async () => {
		const { calls, fetch } = fakeFetch([
			200,
			{},
		])
		const custom = createOpenSearchSearchAdapter({
			aws: {
				credentials: async () => ({
					accessKeyId: 'A',
					secretAccessKey: 'B',
				}),
				region: 'sa-east-1',
			},
			fetch,
			node: 'http://engine:9200',
			signer: (request) => ({
				...request,
				headers: {
					...request.headers,
					authorization: 'custom',
				},
			}),
		})

		await custom.lifecycle.dropIndex(productIndex, 1)
		expect(calls[0]?.headers.authorization).toBe('custom')

		const { calls: signedCalls, fetch: signedFetch } = fakeFetch([
			200,
			{},
		])

		await createOpenSearchSearchAdapter({
			aws: {
				credentials: async () => ({
					accessKeyId: 'A',
					secretAccessKey: 'B',
				}),
				region: 'sa-east-1',
			},
			fetch: signedFetch,
			node: 'http://engine:9200',
		}).lifecycle.dropIndex(productIndex, 1)

		expect(signedCalls[0]?.headers.authorization).toMatch(
			/^AWS4-HMAC-SHA256 Credential=A\/\d{8}\/sa-east-1\/es\/aws4_request/,
		)
	})
})
