import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { defineIndex } from '@/define-index.js'
import {
	SearchIndexMissingError,
	SearchInvalidQueryError,
	SearchTenantRequiredError,
} from '@/search.errors.js'
import { SearchService } from '@/search.service.js'

import { createElasticsearchSearchAdapter } from '@/elasticsearch/elasticsearch.adapter.js'
import type { EngineSearchAdapter } from '@/engine/engine.adapter.js'
import { createMemorySearchAdapter } from '@/memory/memory.adapter.js'
import { createOpenSearchSearchAdapter } from '@/opensearch/opensearch.adapter.js'
import { createPostgresSearchAdapter } from '@/postgres/postgres.adapter.js'
import { searchIndexSql } from '@/postgres/postgres.sql.js'

/**
 * The adapter contract: one suite, run on every adapter, over the same
 * fixtures and queries, against the same literal expectations. An adapter is
 * done when it passes this unchanged.
 *
 * The memory adapter always runs. PostgreSQL runs when TEST_SEARCH_DATABASE_URL
 * points at a database where the test may create a schema (dropped after) and
 * the `unaccent` and `pg_trgm` extensions exist or can be created.
 */
/**
 * The fixtures of the adapter contract: two indexes, two tenants, documents
 * chosen so accents, plurals, typos, weights, ties and NULLs all show.
 * Shared by every adapter's run — the contract is that each one answers the
 * same queries over these with the same documents, order and facets.
 */

const ORG_A = 'org_a'
const ORG_B = 'org_b'

const productDocument = z.object({
	brand: z.string().nullable(),
	created_at: z.date(),
	description: z.string().nullable(),
	featured: z.boolean(),
	name: z.string(),
	organization_id: z.string(),
	price_cents: z.number().nullable(),
	product_id: z.string(),
	status: z.string(),
})

type ProductDocument = z.infer<typeof productDocument>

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
		status: 'keyword',
	},
	language: 'pt-br',
	schema: productDocument,
	tenant: 'organization_id',
})

const customerDocument = z.object({
	customer_id: z.string(),
	name: z.string(),
	notes: z.string().nullable(),
	organization_id: z.string(),
	segment: z.string().nullable(),
})

type CustomerDocument = z.infer<typeof customerDocument>

const customerIndex = defineIndex('customer', {
	fields: {
		name: {
			boost: 2,
			type: 'text',
		},
		notes: 'text',
		segment: 'keyword',
	},
	language: 'pt-br',
	schema: customerDocument,
	tenant: 'organization_id',
})

/** uuidv7-shaped keys whose text order is p1 < p2 < … */
const key = (prefix: string, n: number) =>
	`0190a000-0000-7000-8000-${prefix}${String(n).padStart(11, '0')}`

const P = Object.fromEntries(
	[
		1,
		2,
		3,
		4,
		5,
		6,
		7,
	].map((n) => [
		`p${n}`,
		key('a', n),
	]),
) as Record<'p1' | 'p2' | 'p3' | 'p4' | 'p5' | 'p6' | 'p7', string>

const C = Object.fromEntries(
	[
		1,
		2,
		3,
	].map((n) => [
		`c${n}`,
		key('b', n),
	]),
) as Record<'c1' | 'c2' | 'c3', string>

/** The id → name map, so a failing assertion reads `p3`, not a uuid. */
const NAMES = Object.fromEntries(
	[
		...Object.entries(P),
		...Object.entries(C),
	].map(([name, id]) => [
		id,
		name,
	]),
)

const PRODUCTS: ProductDocument[] = [
	{
		brand: 'acme',
		created_at: new Date('2026-01-10T09:00:00.000Z'),
		description: 'Camiseta básica de algodão orgânico',
		featured: true,
		name: 'Camiseta Algodão Azul',
		organization_id: ORG_A,
		price_cents: 4990,
		product_id: P.p1,
		status: 'active',
	},
	{
		brand: 'nimbus',
		created_at: new Date('2026-02-15T09:00:00.000Z'),
		description: 'Tecido leve para corrida',
		featured: false,
		name: 'Camiseta Esportiva',
		organization_id: ORG_A,
		price_cents: 7990,
		product_id: P.p2,
		status: 'active',
	},
	{
		brand: 'acme',
		created_at: new Date('2026-03-01T12:00:00.000Z'),
		description: 'Jeans azul com lavagem escura',
		featured: true,
		name: 'Calça Jeans Azul',
		organization_id: ORG_A,
		price_cents: 15990,
		product_id: P.p3,
		status: 'active',
	},
	{
		brand: 'nimbus',
		created_at: new Date('2026-03-20T09:00:00.000Z'),
		description: 'Amortecimento para corrida longa',
		featured: false,
		name: 'Tênis de Corrida',
		organization_id: ORG_A,
		price_cents: 29990,
		product_id: P.p4,
		status: 'draft',
	},
	{
		brand: 'orbit',
		created_at: new Date('2026-04-05T09:00:00.000Z'),
		description: 'Moletom de algodão com capuz',
		featured: false,
		name: 'Moletom Azul',
		organization_id: ORG_A,
		price_cents: 19990,
		product_id: P.p5,
		status: 'archived',
	},
	{
		brand: null,
		created_at: new Date('2026-04-10T09:00:00.000Z'),
		description: null,
		featured: false,
		name: 'Meia Esportiva',
		organization_id: ORG_A,
		price_cents: null,
		product_id: P.p6,
		status: 'active',
	},
	{
		brand: 'acme',
		created_at: new Date('2026-01-05T09:00:00.000Z'),
		description: 'Algodão egípcio',
		featured: true,
		name: 'Camiseta Algodão Premium',
		organization_id: ORG_B,
		price_cents: 9990,
		product_id: P.p7,
		status: 'active',
	},
]

const CUSTOMERS: CustomerDocument[] = [
	{
		customer_id: C.c1,
		name: 'Loja Azul',
		notes: 'Atendimento em São Paulo',
		organization_id: ORG_A,
		segment: 'retail',
	},
	{
		customer_id: C.c2,
		name: 'Ana Souza',
		notes: 'Cliente desde 2020',
		organization_id: ORG_A,
		segment: 'vip',
	},
	{
		customer_id: C.c3,
		name: 'Azul Store',
		notes: null,
		organization_id: ORG_B,
		segment: 'retail',
	},
]

/** The tables the PostgreSQL run creates, before `searchIndexSql`. */
function fixtureTablesSql(schema: string): string[] {
	return [
		`CREATE TABLE "${schema}"."product" (product_id uuid PRIMARY KEY, organization_id text NOT NULL, name text NOT NULL, description text, brand text, status text NOT NULL, price_cents integer, created_at timestamptz NOT NULL, featured boolean NOT NULL)`,
		`CREATE TABLE "${schema}"."customer" (customer_id uuid PRIMARY KEY, organization_id text NOT NULL, name text NOT NULL, notes text, segment text)`,
	]
}

// ---------------------------------------------------------------------------
// Harnesses: one per adapter, each loaded with the same fixtures.
// ---------------------------------------------------------------------------

const url = process.env.TEST_SEARCH_DATABASE_URL
const opensearchUrl = process.env.TEST_SEARCH_OPENSEARCH_URL
const elasticsearchUrl = process.env.TEST_SEARCH_ELASTICSEARCH_URL

type Harness = {
	close(): Promise<void>
	/** Whether the adapter keeps versions behind an alias (not PostgreSQL). */
	reindexes: boolean
	service: SearchService
}

/** A third index, rebuilt by the reindex cases while live writes run. */
const itemDocument = z.object({
	item_id: z.string(),
	name: z.string(),
	organization_id: z.string(),
})

type ItemDocument = z.infer<typeof itemDocument>

const itemIndex = defineIndex('item', {
	fields: {
		name: 'text',
	},
	language: 'pt-br',
	schema: itemDocument,
	tenant: 'organization_id',
})

const item = (item_id: string, name: string): ItemDocument => ({
	item_id,
	name,
	organization_id: ORG_A,
})

/** A prefix no other run shares, so runs never see each other's indexes. */
const runPrefix = () =>
	`contract_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}_`

const INDEXES = [
	productIndex,
	customerIndex,
	itemIndex,
]

async function memoryHarness(): Promise<Harness> {
	const service = new SearchService(createMemorySearchAdapter(), {
		indexes: INDEXES,
	})

	// Created the way production creates an index: by its first reindex.
	await service.reindex(productIndex, [
		PRODUCTS,
	])
	await service.reindex(customerIndex, [
		CUSTOMERS,
	])

	return {
		close: async () => {},
		reindexes: true,
		service,
	}
}

async function postgresHarness(): Promise<Harness> {
	const schema = `search_contract_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
	const client = new pg.Client({
		connectionString: url,
	})

	await client.connect()
	await client.query(`CREATE SCHEMA "${schema}"`)

	for (const statement of [
		...fixtureTablesSql(schema),
		...searchIndexSql(productIndex, {
			schema,
		}),
		...searchIndexSql(customerIndex, {
			schema,
		}),
	]) {
		await client.query(statement)
	}

	for (const product of PRODUCTS) {
		await client.query(
			`INSERT INTO "${schema}"."product" (product_id, organization_id, name, description, brand, status, price_cents, created_at, featured) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
			[
				product.product_id,
				product.organization_id,
				product.name,
				product.description,
				product.brand,
				product.status,
				product.price_cents,
				product.created_at,
				product.featured,
			],
		)
	}

	for (const customer of CUSTOMERS) {
		await client.query(
			`INSERT INTO "${schema}"."customer" (customer_id, organization_id, name, notes, segment) VALUES ($1, $2, $3, $4, $5)`,
			[
				customer.customer_id,
				customer.organization_id,
				customer.name,
				customer.notes,
				customer.segment,
			],
		)
	}

	const adapter = await createPostgresSearchAdapter({
		schema,
		url: url as string,
	})

	return {
		close: async () => {
			await adapter.close()
			await client.query(`DROP SCHEMA "${schema}" CASCADE`)
			await client.end()
		},
		reindexes: false,
		service: new SearchService(adapter, {
			indexes: INDEXES,
		}),
	}
}

/**
 * OpenSearch, created and loaded the way production does it: the first
 * `reindex` of each index creates `<name>-v1`, bulk-loads it and points the
 * alias at it.
 */
async function opensearchHarness(): Promise<Harness> {
	return engineHarness(
		createOpenSearchSearchAdapter({
			indexPrefix: runPrefix(),
			node: opensearchUrl as string,
			// Short, so the suite stays quick; the wait still runs.
			pendingCacheMilliseconds: 100,
			refresh: 'wait_for',
		}),
	)
}

/**
 * Elasticsearch: the same translator as OpenSearch. Runs only when
 * TEST_SEARCH_ELASTICSEARCH_URL is set (with TEST_SEARCH_ELASTICSEARCH_API_KEY
 * for a secured cluster); no container is started for it.
 */
async function elasticsearchHarness(): Promise<Harness> {
	const apiKey = process.env.TEST_SEARCH_ELASTICSEARCH_API_KEY

	return engineHarness(
		createElasticsearchSearchAdapter({
			...(apiKey
				? {
						auth: {
							apiKey,
						},
					}
				: {}),
			indexPrefix: runPrefix(),
			node: elasticsearchUrl as string,
			pendingCacheMilliseconds: 100,
			refresh: 'wait_for',
		}),
	)
}

async function engineHarness(adapter: EngineSearchAdapter): Promise<Harness> {
	const service = new SearchService(adapter, {
		indexes: INDEXES,
	})

	await service.reindex(productIndex, [
		PRODUCTS,
	])
	await service.reindex(customerIndex, [
		CUSTOMERS,
	])

	return {
		close: async () => {
			for (const index of INDEXES) {
				for (const version of await adapter.lifecycle.listVersions(index)) {
					await adapter.lifecycle.dropIndex(index, version)
				}
				await adapter.lifecycle.clearPending(index)
			}
		},
		reindexes: true,
		service,
	}
}

type HarnessEntry = [
	name: string,
	create: () => Promise<Harness>,
	/**
	 * Whether the engine ranks like PostgreSQL (`ts_rank_cd` + trigrams).
	 * Assertions on relevance ORDER hold only there; an engine with its own
	 * ranking (BM25) must return the same SET.
	 */
	ranked: boolean,
]

const HARNESSES: HarnessEntry[] = [
	[
		'memory',
		memoryHarness,
		true,
	],
	...(url
		? [
				[
					'postgres',
					postgresHarness,
					true,
				] as HarnessEntry,
			]
		: []),
	...(opensearchUrl
		? [
				[
					'opensearch',
					opensearchHarness,
					false,
				] as HarnessEntry,
			]
		: []),
	...(elasticsearchUrl
		? [
				[
					'elasticsearch',
					elasticsearchHarness,
					false,
				] as HarnessEntry,
			]
		: []),
]

/** Sorted, for comparing what an engine returns as a set. */
const sorted = (values: readonly string[]) =>
	[
		...values,
	].sort()

/** The names of a page's documents, in order. */
const names = (page: { data: Record<string, unknown>[] }) =>
	page.data.map(
		(document) =>
			NAMES[(document.product_id ?? document.customer_id) as string],
	)

const NOW = new Date('2026-05-01T00:00:00.000Z')

const date = (value: string) => ({
	date: value,
	kind: 'date' as const,
})

const cursor = (value: string | undefined, direction: 'next' | 'previous') => ({
	cursor: {
		direction,
		value: value as string,
	},
	limit: 2,
	mode: 'cursor' as const,
})

// ---------------------------------------------------------------------------
// The contract
// ---------------------------------------------------------------------------

describe.each(HARNESSES)(
	'search contract — %s adapter',
	(_name, create, ranked) => {
		let harness: Harness
		let search: SearchService

		/**
		 * A relevance-ordered result. The ORDER is asserted on the engines that
		 * rank like PostgreSQL (memory, postgres) only; every engine must return
		 * the same SET.
		 */
		const expectRanked = (actual: string[], expected: string[]) => {
			if (ranked) {
				expect(actual).toEqual(expected)
			} else {
				expect(sorted(actual)).toEqual(sorted(expected))
			}
		}

		beforeAll(async () => {
			harness = await create()
			search = harness.service
		})

		afterAll(async () => {
			await harness?.close()
		})

		const products = (query: Partial<Parameters<SearchService['query']>[1]>) =>
			search.query(productIndex, {
				now: NOW,
				pagination: {
					limit: 20,
					mode: 'page',
					page: 1,
				},
				tenant: ORG_A,
				...query,
			})

		describe('matching', () => {
			it('ignores accents on both sides', async () => {
				expectRanked(
					names(
						await products({
							search: 'algodao',
						}),
					),
					[
						'p1',
						'p5',
					],
				)
				expectRanked(
					names(
						await products({
							search: 'ALGODÃO',
						}),
					),
					[
						'p1',
						'p5',
					],
				)
				expectRanked(
					names(
						await products({
							search: 'tenis',
						}),
					),
					[
						'p4',
					],
				)
			})

			it('reduces plurals to the same stem', async () => {
				expectRanked(
					names(
						await products({
							search: 'camisetas',
						}),
					),
					[
						'p1',
						'p2',
					],
				)
			})

			it('finds a typo by trigram similarity, after every full-text match', async () => {
				expectRanked(
					names(
						await products({
							search: 'camisseta',
						}),
					),
					[
						'p1',
						'p2',
					],
				)
				expectRanked(
					names(
						await products({
							search: 'moleton',
						}),
					),
					[
						'p5',
					],
				)
			})

			it('weighs a boosted field above the others', async () => {
				// p3 holds "azul" in its name and description, p1 and p5 in the name
				// only (a tie broken by key).
				expectRanked(
					names(
						await products({
							search: 'azul',
						}),
					),
					[
						'p3',
						'p1',
						'p5',
					],
				)
			})

			it('reads web-search syntax: or, -exclude and "phrases"', async () => {
				expectRanked(
					names(
						await products({
							search: 'camiseta -esportiva',
						}),
					),
					[
						'p1',
					],
				)
				expectRanked(
					names(
						await products({
							search: '"calça jeans"',
						}),
					),
					[
						'p3',
					],
				)
				expectRanked(
					names(
						await products({
							search: 'jeans or moletom',
						}),
					),
					[
						'p3',
						'p5',
					],
				)
			})

			it('reads query-dsl Search: exact is a phrase', async () => {
				expect(
					names(
						await products({
							search: {
								fields: [
									'name',
									'description',
								],
								mode: 'exact',
								term: 'jeans azul',
							},
						}),
					),
				).toEqual([
					'p3',
				])
			})

			it('treats a blank term as no term', async () => {
				expect(
					names(
						await products({
							search: '   ',
						}),
					),
				).toEqual([
					'p1',
					'p2',
					'p3',
					'p4',
					'p5',
					'p6',
				])
			})
		})

		describe('tenant', () => {
			it('never returns another tenant’s documents', async () => {
				expectRanked(
					names(
						await products({
							search: 'camiseta',
						}),
					),
					[
						'p1',
						'p2',
					],
				)
				expect(
					names(
						await products({
							search: 'camiseta',
							tenant: ORG_B,
						}),
					),
				).toEqual([
					'p7',
				])
			})

			it('refuses a query without a tenant', async () => {
				await expect(
					products({
						tenant: undefined,
					}),
				).rejects.toBeInstanceOf(SearchTenantRequiredError)
				await expect(
					products({
						tenant: '',
					}),
				).rejects.toMatchObject({
					code: 'search.tenant_required',
					statusCode: 403,
				})
			})
		})

		describe('filters', () => {
			it('narrows a term by a keyword list', async () => {
				expectRanked(
					names(
						await products({
							filters: {
								status: {
									operator: 'in',
									values: [
										'active',
									],
								},
							},
							search: 'azul',
						}),
					),
					[
						'p3',
						'p1',
					],
				)
			})

			it('excludes values, keeping rows without one', async () => {
				expect(
					names(
						await products({
							filters: {
								status: {
									operator: 'not_in',
									values: [
										'draft',
									],
								},
							},
						}),
					),
				).toEqual([
					'p1',
					'p2',
					'p3',
					'p5',
					'p6',
				])
			})

			it('filters by presence', async () => {
				expect(
					names(
						await products({
							filters: {
								brand: {
									operator: 'empty',
								},
							},
						}),
					),
				).toEqual([
					'p6',
				])
				expect(
					names(
						await products({
							filters: {
								price_cents: {
									operator: 'present',
								},
							},
						}),
					),
				).toEqual([
					'p1',
					'p2',
					'p3',
					'p4',
					'p5',
				])
			})

			it('filters numbers by range and equality', async () => {
				expect(
					names(
						await products({
							filters: {
								price_cents: {
									greaterThanOrEqual: 5000,
									lessThan: 20000,
									operator: 'range',
								},
							},
						}),
					),
				).toEqual([
					'p2',
					'p3',
					'p5',
				])
				expect(
					names(
						await products({
							filters: {
								price_cents: {
									operator: 'equal',
									value: 4990,
								},
							},
						}),
					),
				).toEqual([
					'p1',
				])
			})

			it('filters dates by a query-dsl DateRange, resolved in the zone', async () => {
				expect(
					names(
						await products({
							filters: {
								created_at: {
									greaterThanOrEqual: date('2026-03-01'),
									operator: 'range',
								},
							},
						}),
					),
				).toEqual([
					'p3',
					'p4',
					'p5',
					'p6',
				])
				expect(
					names(
						await products({
							filters: {
								created_at: {
									operator: 'equal',
									value: date('2026-03-01'),
								},
							},
						}),
					),
				).toEqual([
					'p3',
				])
				// The last 30 days before NOW (2026-05-01).
				expect(
					names(
						await products({
							filters: {
								created_at: {
									greaterThanOrEqual: {
										kind: 'relative',
										shift: {
											amount: -30,
											unit: 'd',
										},
									},
									operator: 'range',
								},
							},
						}),
					),
				).toEqual([
					'p5',
					'p6',
				])
			})

			it('filters booleans', async () => {
				expect(
					names(
						await products({
							filters: {
								featured: true,
							},
						}),
					),
				).toEqual([
					'p1',
					'p3',
				])
			})
		})

		describe('sort', () => {
			it('sorts by a number, NULLs last', async () => {
				expect(
					names(
						await products({
							sort: [
								{
									direction: 'desc',
									field: 'price_cents',
								},
							],
						}),
					),
				).toEqual([
					'p4',
					'p5',
					'p3',
					'p2',
					'p1',
					'p6',
				])
				expect(
					names(
						await products({
							sort: [
								{
									direction: 'asc',
									field: 'price_cents',
								},
							],
						}),
					),
				).toEqual([
					'p1',
					'p2',
					'p3',
					'p5',
					'p4',
					'p6',
				])
			})

			it('sorts by keyword, date and boolean, the key breaking ties', async () => {
				expect(
					names(
						await products({
							sort: [
								{
									direction: 'asc',
									field: 'brand',
								},
							],
						}),
					),
				).toEqual([
					'p1',
					'p3',
					'p2',
					'p4',
					'p5',
					'p6',
				])
				expect(
					names(
						await products({
							sort: [
								{
									direction: 'desc',
									field: 'created_at',
								},
							],
						}),
					),
				).toEqual([
					'p6',
					'p5',
					'p4',
					'p3',
					'p2',
					'p1',
				])
				expect(
					names(
						await products({
							sort: [
								{
									direction: 'desc',
									field: 'featured',
								},
							],
						}),
					),
				).toEqual([
					'p1',
					'p3',
					'p2',
					'p4',
					'p5',
					'p6',
				])
			})

			it('puts an explicit sort before relevance', async () => {
				expect(
					names(
						await products({
							search: 'azul',
							sort: [
								{
									direction: 'asc',
									field: 'price_cents',
								},
							],
						}),
					),
				).toEqual([
					'p1',
					'p3',
					'p5',
				])
			})
		})

		describe('pagination', () => {
			it('pages with totals', async () => {
				const first = await products({
					pagination: {
						limit: 2,
						mode: 'page',
						page: 1,
					},
					search: 'camiseta or calca or moletom',
				})
				const page = await products({
					pagination: {
						limit: 2,
						mode: 'page',
						page: 2,
					},
					search: 'camiseta or calca or moletom',
				})

				// Relevance decides which page a hit lands on: the split is asserted
				// on the PostgreSQL-ranked engines, the union everywhere.
				if (ranked) {
					expect(names(page)).toEqual([
						'p2',
						'p3',
					])
				}

				expect(
					sorted([
						...names(first),
						...names(page),
					]),
				).toEqual([
					'p1',
					'p2',
					'p3',
					'p5',
				])
				expect(page.meta).toEqual({
					limit: 2,
					mode: 'page',
					page: 2,
					total_items: 4,
					total_pages: 2,
				})
			})

			it('defaults to the first page of 10', async () => {
				const page = await search.query(productIndex, {
					tenant: ORG_A,
				})

				expect(page.meta).toEqual({
					limit: 10,
					mode: 'page',
					page: 1,
					total_items: 6,
					total_pages: 1,
				})
			})

			it('walks a sorted list forward and back by cursor', async () => {
				const sort = [
					{
						direction: 'desc' as const,
						field: 'price_cents' as const,
					},
				]
				const first = await products({
					pagination: {
						limit: 2,
						mode: 'cursor',
					},
					sort,
				})

				expect(names(first)).toEqual([
					'p4',
					'p5',
				])
				expect(first.meta).toMatchObject({
					has_more: true,
				})
				expect(first.meta).not.toHaveProperty('previous_cursor')

				const meta = (page: typeof first) =>
					page.meta as {
						next_cursor?: string
						previous_cursor?: string
					}
				const second = await products({
					pagination: cursor(meta(first).next_cursor, 'next'),
					sort,
				})

				expect(names(second)).toEqual([
					'p3',
					'p2',
				])

				const third = await products({
					pagination: cursor(meta(second).next_cursor, 'next'),
					sort,
				})

				expect(names(third)).toEqual([
					'p1',
					'p6',
				])
				expect(third.meta).toMatchObject({
					has_more: false,
				})

				const back = await products({
					pagination: cursor(meta(third).previous_cursor, 'previous'),
					sort,
				})

				expect(names(back)).toEqual([
					'p3',
					'p2',
				])

				const start = await products({
					pagination: cursor(meta(back).previous_cursor, 'previous'),
					sort,
				})

				expect(names(start)).toEqual([
					'p4',
					'p5',
				])
				expect(start.meta).not.toHaveProperty('previous_cursor')
			})

			it('resumes from a boundary without a value, both ways', async () => {
				const sort = [
					{
						direction: 'desc' as const,
						field: 'price_cents' as const,
					},
				]
				const first = await products({
					pagination: {
						limit: 5,
						mode: 'cursor',
					},
					sort,
				})
				const last = await products({
					pagination: {
						cursor: {
							direction: 'next',
							value: (
								first.meta as {
									next_cursor: string
								}
							).next_cursor,
						},
						limit: 5,
						mode: 'cursor',
					},
					sort,
				})

				expect(names(last)).toEqual([
					'p6',
				])

				// p6 has no price: the cursor back from it carries a NULL boundary.
				const back = await products({
					pagination: {
						cursor: {
							direction: 'previous',
							value: (
								last.meta as {
									previous_cursor: string
								}
							).previous_cursor,
						},
						limit: 5,
						mode: 'cursor',
					},
					sort,
				})

				expect(names(back)).toEqual(names(first))

				const byBrand = [
					{
						direction: 'asc' as const,
						field: 'brand' as const,
					},
				]
				const brandFirst = await products({
					pagination: {
						limit: 5,
						mode: 'cursor',
					},
					sort: byBrand,
				})
				const brandLast = await products({
					pagination: {
						cursor: {
							direction: 'next',
							value: (
								brandFirst.meta as {
									next_cursor: string
								}
							).next_cursor,
						},
						limit: 5,
						mode: 'cursor',
					},
					sort: byBrand,
				})
				const ascending = await products({
					pagination: {
						cursor: {
							direction: 'previous',
							value: (
								brandLast.meta as {
									previous_cursor: string
								}
							).previous_cursor,
						},
						limit: 2,
						mode: 'cursor',
					},
					sort: byBrand,
				})

				expect(names(brandLast)).toEqual([
					'p6',
				])
				// brand asc: p1 p3 (acme), p2 p4 (nimbus), p5 (orbit), p6 (none).
				expect(names(ascending)).toEqual([
					'p4',
					'p5',
				])
			})

			it('walks relevance and dates by cursor', async () => {
				const walk = async (
					query: Partial<Parameters<SearchService['query']>[1]>,
					limit: number,
				) => {
					const pages: string[][] = []
					let next: string | undefined
					let page: Awaited<ReturnType<typeof products>>

					do {
						page = await products({
							...query,
							pagination: {
								...(next
									? {
											cursor: {
												direction: 'next' as const,
												value: next,
											},
										}
									: {}),
								limit,
								mode: 'cursor',
							},
						})
						pages.push(names(page))
						next = (
							page.meta as {
								next_cursor?: string
							}
						).next_cursor
					} while (next)

					return pages
				}

				const relevance = await walk(
					{
						search: 'azul',
					},
					1,
				)

				expect(relevance.every((page) => page.length === 1)).toBe(true)
				expectRanked(relevance.flat(), [
					'p3',
					'p1',
					'p5',
				])
				expect(
					await walk(
						{
							sort: [
								{
									direction: 'asc',
									field: 'created_at',
								},
							],
						},
						4,
					),
				).toEqual([
					[
						'p1',
						'p2',
						'p3',
						'p4',
					],
					[
						'p5',
						'p6',
					],
				])
			})

			it('refuses a cursor issued for another sort', async () => {
				const page = await products({
					pagination: {
						limit: 2,
						mode: 'cursor',
					},
					sort: [
						{
							direction: 'desc',
							field: 'price_cents',
						},
					],
				})

				await expect(
					products({
						pagination: cursor(
							(
								page.meta as {
									next_cursor?: string
								}
							).next_cursor,
							'next',
						),
					}),
				).rejects.toBeInstanceOf(SearchInvalidQueryError)
				await expect(
					products({
						pagination: cursor('not-a-cursor', 'next'),
					}),
				).rejects.toMatchObject({
					code: 'search.invalid_query',
				})
			})
		})

		describe('facets', () => {
			it('counts disjunctively: each facet applies every filter but its own', async () => {
				const page = await products({
					facets: [
						'brand',
						'status',
					],
					filters: {
						status: {
							operator: 'in',
							values: [
								'active',
							],
						},
					},
					search: 'azul',
				})

				expectRanked(names(page), [
					'p3',
					'p1',
				])
				// "azul" matches p1, p3 and p5 (archived). Brand counts apply the
				// status filter, so p5's orbit is out; status counts ignore their
				// own filter, so archived still shows.
				expect(page.facets).toEqual({
					brand: [
						{
							count: 2,
							value: 'acme',
						},
					],
					status: [
						{
							count: 2,
							value: 'active',
						},
						{
							count: 1,
							value: 'archived',
						},
					],
				})
			})

			it('keeps the other values of a filtered facet, and narrows the rest', async () => {
				const page = await products({
					facets: [
						'brand',
						'status',
					],
					filters: {
						brand: {
							operator: 'in',
							values: [
								'nimbus',
							],
						},
					},
				})

				expect(names(page)).toEqual([
					'p2',
					'p4',
				])
				expect(page.facets).toEqual({
					brand: [
						{
							count: 2,
							value: 'acme',
						},
						{
							count: 2,
							value: 'nimbus',
						},
						{
							count: 1,
							value: 'orbit',
						},
					],
					status: [
						{
							count: 1,
							value: 'active',
						},
						{
							count: 1,
							value: 'draft',
						},
					],
				})
			})

			it('orders buckets by count then value, NULLs out, within the limit', async () => {
				const page = await products({
					facetLimit: 2,
					facets: [
						'brand',
					],
				})

				expect(page.facets).toEqual({
					brand: [
						{
							count: 2,
							value: 'acme',
						},
						{
							count: 2,
							value: 'nimbus',
						},
					],
				})
			})

			it('refuses a facet on a field that is not a keyword', async () => {
				await expect(
					products({
						facets: [
							'name' as 'brand',
						],
					}),
				).rejects.toBeInstanceOf(SearchInvalidQueryError)
			})
		})

		describe('queryMany', () => {
			const many = (
				query: Partial<Parameters<SearchService['queryMany']>[1]>,
			) =>
				search.queryMany(
					[
						productIndex,
						customerIndex,
					],
					{
						search: 'azul',
						tenant: ORG_A,
						...query,
					},
				)

			it('merges indexes by normalized score, ties by index then key', async () => {
				const page = await many({
					facets: {
						customer: [
							'segment',
						],
						product: [
							'brand',
						],
					},
				})

				expectRanked(
					page.data.map(
						(hit) =>
							`${hit.index}:${
								NAMES[
									(
										hit.index === 'product'
											? (hit.document as ProductDocument).product_id
											: (hit.document as CustomerDocument).customer_id
									) as string
								]
							}`,
					),
					[
						'product:p3',
						'customer:c1',
						'product:p1',
						'product:p5',
					],
				)
				expect(page.meta).toEqual({
					limit: 10,
					mode: 'page',
					page: 1,
					total_items: 4,
					total_pages: 1,
				})
				expect(page.facets).toEqual({
					customer: {
						segment: [
							{
								count: 1,
								value: 'retail',
							},
						],
					},
					product: {
						brand: [
							{
								count: 2,
								value: 'acme',
							},
							{
								count: 1,
								value: 'orbit',
							},
						],
					},
				})
			})

			it('pages the merged list', async () => {
				const page = await many({
					pagination: {
						limit: 3,
						mode: 'page',
						page: 2,
					},
				})

				expect(page.meta).toMatchObject({
					total_items: 4,
					total_pages: 2,
				})
				expect(page.data).toHaveLength(1)

				// Which hit is last is relevance's call.
				if (ranked) {
					expect(page.data[0]?.document).toMatchObject({
						product_id: P.p5,
					})
				}
			})

			it('walks the merged list by cursor, forward and back', async () => {
				const label = (hit: { document: unknown; index: string }) =>
					NAMES[
						(
							hit.document as {
								customer_id?: string
								product_id?: string
							}
						).product_id ??
							((
								hit.document as {
									customer_id?: string
								}
							).customer_id as string)
					]
				const seen: string[] = []
				let next: string | undefined
				let last: Awaited<ReturnType<typeof many>> | undefined

				do {
					last = await many({
						pagination: {
							...(next
								? {
										cursor: {
											direction: 'next' as const,
											value: next,
										},
									}
								: {}),
							limit: 1,
							mode: 'cursor',
						},
					})
					seen.push(...last.data.map(label))
					next = (
						last.meta as {
							next_cursor?: string
						}
					).next_cursor
				} while (next)

				expectRanked(seen, [
					'p3',
					'c1',
					'p1',
					'p5',
				])

				const back = await many({
					pagination: {
						cursor: {
							direction: 'previous',
							value: (
								last.meta as {
									previous_cursor: string
								}
							).previous_cursor,
						},
						limit: 2,
						mode: 'cursor',
					},
				})

				// Back from the last page: the two hits before it, in order.
				expect(back.data.map(label)).toEqual(seen.slice(1, 3))
			})

			it('keeps tenants apart across indexes', async () => {
				const page = await many({
					tenant: ORG_B,
				})

				expect(page.data.map((hit) => hit.index)).toEqual([
					'customer',
				])
			})
		})

		describe('reindex while live writes run', {
			timeout: 30_000,
		}, () => {
			const itemNames = async (term?: string) =>
				sorted(
					(
						await search.query(itemIndex, {
							pagination: {
								limit: 50,
								mode: 'page',
								page: 1,
							},
							...(term
								? {
										search: term,
									}
								: {}),
							tenant: ORG_A,
						})
					).data.map((document) => (document as ItemDocument).item_id),
				)

			it('keeps a rename made during the load, before or after the load reaches it', async () => {
				if (!harness.reindexes) {
					return
				}

				await search.reindex(itemIndex, [
					[
						item('a1', 'camiseta'),
						item('a2', 'meia'),
						item('a3', 'bone'),
					],
				])

				// The source was read before the renames: it still says the old names.
				async function* source() {
					yield [
						item('a1', 'camiseta'),
					]
					// After the load wrote a1; and before it reaches a3.
					await search.index(itemIndex, item('a1', 'sapato'))
					await search.index(itemIndex, item('a3', 'bota'))
					yield [
						item('a2', 'meia'),
						item('a3', 'bone'),
					]
				}

				const result = await search.reindex(itemIndex, source())

				expect(result).toMatchObject({
					documents: 3,
					superseded: 1,
				})
				expect(await itemNames('sapato')).toEqual([
					'a1',
				])
				expect(await itemNames('bota')).toEqual([
					'a3',
				])
				expect(await itemNames('camiseta')).toEqual([])
				expect(await itemNames('bone')).toEqual([])
			})

			it('keeps a delete made during the load deleted', async () => {
				if (!harness.reindexes) {
					return
				}

				await search.reindex(itemIndex, [
					[
						item('b1', 'jaqueta'),
						item('b2', 'casaco'),
						item('b3', 'luva'),
					],
				])

				async function* source() {
					yield [
						item('b1', 'jaqueta'),
					]
					// After the load wrote b1; and before it reaches b3.
					await search.remove(itemIndex, 'b1')
					await search.remove(itemIndex, 'b3')
					yield [
						item('b2', 'casaco'),
						item('b3', 'luva'),
					]
				}

				await search.reindex(itemIndex, source())

				expect(await itemNames('jaqueta')).toEqual([])
				expect(await itemNames('luva')).toEqual([])
				expect(await itemNames('casaco')).toEqual([
					'b2',
				])
				// No tombstone reaches a result, a total or a facet.
				expect(
					(
						await search.query(itemIndex, {
							tenant: ORG_A,
						})
					).meta,
				).toMatchObject({
					total_items: 1,
				})
			})

			it('refuses a second reindex while one runs, and frees it after', async () => {
				if (!harness.reindexes) {
					return
				}

				let concurrent: unknown

				async function* source() {
					yield [
						item('c1', 'cinto'),
					]
					concurrent = await search
						.reindex(itemIndex, [
							[
								item('c2', 'carteira'),
							],
						])
						.catch((error: unknown) => error)
				}

				await search.reindex(itemIndex, source())

				expect(concurrent).toMatchObject({
					code: 'search.reindex_in_progress',
					statusCode: 409,
				})
				await expect(
					search.reindex(itemIndex, [
						[
							item('c3', 'chaveiro'),
						],
					]),
				).resolves.toMatchObject({
					documents: 1,
				})
			})

			it('frees the pending mark when the load fails', async () => {
				if (!harness.reindexes) {
					return
				}

				async function* failing() {
					yield [
						item('d1', 'gravata'),
					]
					throw new Error('source went away')
				}

				await expect(search.reindex(itemIndex, failing())).rejects.toThrow(
					'source went away',
				)
				await expect(
					search.reindex(itemIndex, [
						[
							item('d2', 'lenco'),
						],
					]),
				).resolves.toMatchObject({
					documents: 1,
				})
			})
		})

		describe('errors', () => {
			it('refuses an index that is not registered', async () => {
				const unregistered = defineIndex('unregistered', {
					fields: {
						name: 'text',
					},
					language: 'simple',
					schema: z.object({
						name: z.string(),
						organization_id: z.string(),
						unregistered_id: z.string(),
					}),
					tenant: 'organization_id',
				})

				await expect(
					search.query(unregistered, {
						tenant: ORG_A,
					}),
				).rejects.toBeInstanceOf(SearchIndexMissingError)
			})

			it.each([
				'constructor',
				'toString',
				'__proto__',
				'hasOwnProperty',
			])(
				'refuses "%s" as a filter, sort or facet field with search.invalid_query',
				async (field) => {
					for (const query of [
						{
							filters: {
								[field]: true,
							},
						},
						{
							sort: [
								{
									direction: 'asc',
									field,
								},
							],
						},
						{
							facets: [
								field,
							],
						},
					]) {
						await expect(products(query as never)).rejects.toMatchObject({
							code: 'search.invalid_query',
							statusCode: 400,
						})
					}
				},
			)

			it('refuses a page larger than the cap', async () => {
				await expect(
					products({
						pagination: {
							limit: 101,
							mode: 'page',
							page: 1,
						},
					}),
				).rejects.toMatchObject({
					code: 'search.invalid_query',
				})
			})

			it('refuses filters and sorts on what the index does not declare', async () => {
				await expect(
					products({
						filters: {
							name: true,
						} as never,
					}),
				).rejects.toBeInstanceOf(SearchInvalidQueryError)
				await expect(
					products({
						filters: {
							status: 'active',
						} as never,
					}),
				).rejects.toBeInstanceOf(SearchInvalidQueryError)
				await expect(
					products({
						sort: [
							{
								direction: 'asc',
								field: 'name' as 'brand',
							},
						],
					}),
				).rejects.toBeInstanceOf(SearchInvalidQueryError)
			})
		})
	},
)

// ---------------------------------------------------------------------------
// PostgreSQL only: what the contract cannot say about every engine.
// ---------------------------------------------------------------------------

describe.skipIf(!url)('postgres adapter on a real database', () => {
	const schema = `search_pg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
	const captured: {
		text: string
		values: unknown[]
	}[] = []
	let client: pg.Client
	let service: SearchService
	let close: () => Promise<void>

	beforeAll(async () => {
		client = new pg.Client({
			connectionString: url,
		})
		await client.connect()
		await client.query(`CREATE SCHEMA "${schema}"`)

		for (const statement of [
			...fixtureTablesSql(schema),
			...searchIndexSql(productIndex, {
				schema,
			}),
		]) {
			await client.query(statement)
		}

		// Enough rows that the planner has a reason to prefer an index.
		await client.query(
			`INSERT INTO "${schema}"."product" SELECT gen_random_uuid(), 'org_' || (n % 50), 'Produto ' || n, 'descricao numero ' || n, 'brand' || (n % 7), 'active', n, now(), false FROM generate_series(1, 2000) AS n`,
		)
		await client.query(`ANALYZE "${schema}"."product"`)

		const adapter = await createPostgresSearchAdapter({
			schema,
			url: url as string,
		})
		const recording = {
			query: (text: string, values?: unknown[]) => {
				captured.push({
					text,
					values: values ?? [],
				})

				return (
					adapter as unknown as {
						options: {
							client: pg.Pool
						}
					}
				).options.client.query(text, values)
			},
		}

		service = new SearchService(
			await createPostgresSearchAdapter({
				client: recording,
				schema,
			}),
			{
				indexes: [
					productIndex,
					customerIndex,
				],
			},
		)
		close = () => adapter.close()
	})

	afterAll(async () => {
		await close?.()
		await client?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
		await client?.end()
	})

	it('needs no write: the generated columns follow the row in its transaction', async () => {
		await client.query(
			`INSERT INTO "${schema}"."product" (product_id, organization_id, name, description, brand, status, price_cents, created_at, featured) VALUES ($1, 'org_x', 'Jaqueta Impermeável', NULL, NULL, 'active', NULL, now(), false)`,
			[
				P.p1,
			],
		)

		const found = async (term: string) =>
			(
				await service.query(productIndex, {
					search: term,
					tenant: 'org_x',
				})
			).data.map((document) => document.product_id)

		expect(await found('jaqueta impermeavel')).toEqual([
			P.p1,
		])

		await service.remove(productIndex, P.p1)

		expect(await found('jaqueta')).toEqual([
			P.p1,
		])

		await client.query(
			`UPDATE "${schema}"."product" SET name = 'Casaco Impermeável' WHERE product_id = $1`,
			[
				P.p1,
			],
		)

		expect(await found('jaqueta')).toEqual([])
		expect(await found('casaco')).toEqual([
			P.p1,
		])
	})

	it('answers search.index_missing when the table or its search columns are not there', async () => {
		await client.query(`DROP TABLE "${schema}"."customer"`)
		await expect(
			service.query(customerIndex, {
				search: 'azul',
				tenant: ORG_A,
			}),
		).rejects.toBeInstanceOf(SearchIndexMissingError)

		await client.query(
			`CREATE TABLE "${schema}"."customer" (customer_id uuid PRIMARY KEY, organization_id text NOT NULL, name text NOT NULL, notes text, segment text)`,
		)

		await expect(
			service.query(customerIndex, {
				search: 'azul',
				tenant: ORG_A,
			}),
		).rejects.toMatchObject({
			code: 'search.index_missing',
		})
	})

	it('reaches rows through the GIN indexes, term and typo alike', async () => {
		captured.length = 0

		await service.query(productIndex, {
			search: 'produto',
			tenant: 'org_7',
		})

		const statement = captured[0] as (typeof captured)[number]

		await client.query('BEGIN')
		await client.query('SET LOCAL enable_seqscan = off')

		const { rows } = await client.query(
			`EXPLAIN ${statement.text}`,
			statement.values,
		)

		await client.query('ROLLBACK')

		const plan = rows.map((row) => row['QUERY PLAN']).join('\n')

		expect(plan).toContain('product_search_document_idx')
		expect(plan).toContain('product_search_text_idx')
	})
})

// ---------------------------------------------------------------------------
// OpenSearch only: the alias lifecycle, live writes and native multi-index.
// ---------------------------------------------------------------------------

describe.skipIf(!opensearchUrl)(
	'opensearch adapter on a real cluster',
	{
		timeout: 30_000,
	},
	() => {
		const adapter = createOpenSearchSearchAdapter({
			indexPrefix: runPrefix(),
			node: opensearchUrl as string,
			pendingCacheMilliseconds: 100,
			refresh: 'wait_for',
		})
		const service = new SearchService(adapter, {
			indexes: INDEXES,
		})
		const productNames = async () =>
			sorted(
				names(
					await service.query(productIndex, {
						pagination: {
							limit: 50,
							mode: 'page',
							page: 1,
						},
						tenant: ORG_A,
					}),
				),
			)

		afterAll(async () => {
			for (const index of INDEXES) {
				for (const version of await adapter.lifecycle.listVersions(index)) {
					await adapter.lifecycle.dropIndex(index, version)
				}
			}
		})

		it('answers search.index_missing before the first reindex, on reads and writes', async () => {
			await expect(
				service.query(productIndex, {
					tenant: ORG_A,
				}),
			).rejects.toBeInstanceOf(SearchIndexMissingError)
			await expect(
				service.index(productIndex, PRODUCTS[0] as ProductDocument),
			).rejects.toBeInstanceOf(SearchIndexMissingError)
			// `require_alias`: the failed write did not create an index by itself.
			expect(await adapter.lifecycle.listVersions(productIndex)).toEqual([])
		})

		it('reindexes into a new version and swaps the alias atomically', async () => {
			const first = await service.reindex(productIndex, [
				PRODUCTS.slice(0, 2),
				PRODUCTS.slice(2, 4),
			])

			expect(first).toEqual({
				adapter: 'opensearch',
				documents: 4,
				dropped: [],
				skipped: false,
				superseded: 0,
				version: 1,
			})
			expect(await productNames()).toEqual([
				'p1',
				'p2',
				'p3',
				'p4',
			])

			const second = await service.reindex(productIndex, [
				PRODUCTS.slice(4),
			])

			expect(second).toMatchObject({
				documents: 3,
				previous: 1,
				version: 2,
			})
			expect(await adapter.lifecycle.currentVersion(productIndex)).toBe(2)
			expect(await adapter.lifecycle.listVersions(productIndex)).toEqual([
				1,
				2,
			])
			expect(await productNames()).toEqual([
				'p5',
				'p6',
			])
		})

		it('leaves the alias where it was when loading fails', async () => {
			async function* failing() {
				yield PRODUCTS.slice(0, 1)
				throw new Error('source went away')
			}

			await expect(service.reindex(productIndex, failing())).rejects.toThrow(
				'source went away',
			)
			expect(await adapter.lifecycle.currentVersion(productIndex)).toBe(2)
			expect(await adapter.lifecycle.listVersions(productIndex)).toEqual([
				1,
				2,
			])
			expect(await productNames()).toEqual([
				'p5',
				'p6',
			])
		})

		it('drops the old versions when asked', async () => {
			const result = await service.reindex(
				productIndex,
				[
					PRODUCTS,
				],
				{
					dropOld: true,
				},
			)

			// v3 was taken by the failed load above and dropped with it.
			expect(result).toMatchObject({
				dropped: [
					1,
					2,
				],
				previous: 2,
				version: 3,
			})
			expect(await adapter.lifecycle.listVersions(productIndex)).toEqual([
				3,
			])
			expect(await productNames()).toEqual([
				'p1',
				'p2',
				'p3',
				'p4',
				'p5',
				'p6',
			])
		})

		it('writes live through the alias: index, remove, bulk', async () => {
			await service.remove(productIndex, P.p6)
			await service.index(productIndex, {
				...(PRODUCTS[0] as ProductDocument),
				name: 'Regata Algodão',
			})

			expect(await productNames()).toEqual([
				'p1',
				'p2',
				'p3',
				'p4',
				'p5',
			])
			expect(
				names(
					await service.query(productIndex, {
						search: 'regata',
						tenant: ORG_A,
					}),
				),
			).toEqual([
				'p1',
			])

			await service.bulk(productIndex, [
				{
					document: PRODUCTS[5] as ProductDocument,
					operation: 'index',
				},
				{
					id: P.p5,
					operation: 'remove',
				},
			])

			expect(await productNames()).toEqual([
				'p1',
				'p2',
				'p3',
				'p4',
				'p6',
			])
		})

		it('surfaces each refused operation of a bulk', async () => {
			const error = await adapter
				.write(productIndex, [
					{
						document: {
							...(PRODUCTS[1] as ProductDocument),
							price_cents: 'not a number' as never,
						},
						operation: 'index',
					},
					{
						document: PRODUCTS[2] as ProductDocument,
						operation: 'index',
					},
				])
				.catch((caught: unknown) => caught)

			expect(error).toMatchObject({
				failures: [
					{
						id: P.p2,
						operation: 'index',
						status: 400,
						type: 'mapper_parsing_exception',
					},
				],
				name: 'SearchBulkError',
			})
		})

		it('answers queryMany with one engine request', async () => {
			await service.reindex(customerIndex, [
				CUSTOMERS,
			])

			const searchMany = vi.spyOn(adapter, 'searchMany')
			const search = vi.spyOn(adapter, 'search')
			const page = await service.queryMany(
				[
					productIndex,
					customerIndex,
				],
				{
					search: 'azul',
					tenant: ORG_A,
				},
			)

			expect(searchMany).toHaveBeenCalledTimes(1)
			expect(search).not.toHaveBeenCalled()
			// After the live writes above only p3 still says "azul" among products.
			expect(sorted(page.data.map((hit) => hit.index))).toEqual([
				'customer',
				'product',
			])
		})

		it('answers search.unavailable when the cluster cannot be reached', async () => {
			const unreachable = new SearchService(
				createOpenSearchSearchAdapter({
					node: 'http://127.0.0.1:1',
					timeoutMilliseconds: 2000,
				}),
				{
					indexes: INDEXES,
				},
			)

			await expect(
				unreachable.query(productIndex, {
					tenant: ORG_A,
				}),
			).rejects.toMatchObject({
				code: 'search.unavailable',
			})
		})
	},
)
