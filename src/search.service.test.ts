import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { defineIndex } from '@/define-index.js'
import type {
	AdapterSearchRequest,
	SearchAdapter,
} from '@/search.adapter.interface.js'
import { encodeCursor } from '@/search.cursor.js'
import {
	SearchIndexMissingError,
	SearchInvalidQueryError,
	SearchTenantRequiredError,
} from '@/search.errors.js'
import { MAX_TERM_LENGTH } from '@/search.request.js'
import { SearchService } from '@/search.service.js'

import { createMemorySearchAdapter } from '@/memory/memory.adapter.js'

const noteIndex = defineIndex('note', {
	fields: {
		body: 'text',
		pinned: 'boolean',
		tag: 'keyword',
		title: {
			boost: 2,
			type: 'text',
		},
	},
	language: 'pt-br',
	schema: z.object({
		body: z.string(),
		note_id: z.string(),
		organization_id: z.string(),
		pinned: z.boolean(),
		tag: z.string().nullable(),
		title: z.string(),
	}),
	tenant: 'organization_id',
})

const note = (id: string, title: string, extra: object = {}) => ({
	body: '',
	note_id: id,
	organization_id: 'org',
	pinned: false,
	tag: null,
	title,
	...extra,
})

/** An adapter that records what the service hands it. */
function recordingAdapter() {
	const requests: AdapterSearchRequest[] = []
	const adapter: SearchAdapter = {
		name: 'recording',
		search: vi.fn(async (request: AdapterSearchRequest) => {
			requests.push(request)

			return {
				facets: {},
				hits: [],
				total: 0,
			}
		}),
		write: vi.fn(async () => undefined),
	}

	return {
		adapter,
		requests,
	}
}

describe('SearchService', () => {
	describe('registration', () => {
		it('refuses two different indexes under one name', () => {
			const twin = defineIndex('note', {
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

			expect(
				() =>
					new SearchService(createMemorySearchAdapter(), {
						indexes: [
							noteIndex,
							twin,
						],
					}),
			).toThrow('two different indexes are registered as "note"')
		})

		it('answers an unregistered index with search.index_missing, on writes too', async () => {
			const service = new SearchService(createMemorySearchAdapter(), {
				indexes: [],
			})

			await expect(
				service.query(noteIndex, {
					tenant: 'org',
				}),
			).rejects.toBeInstanceOf(SearchIndexMissingError)
			await expect(service.remove(noteIndex, 'n1')).rejects.toBeInstanceOf(
				SearchIndexMissingError,
			)
		})
	})

	describe('writes (memory adapter)', () => {
		it('refuses a write before the first reindex, like an engine', async () => {
			const adapter = createMemorySearchAdapter()
			const service = new SearchService(adapter, {
				indexes: [
					noteIndex,
				],
			})

			for (const write of [
				() => service.index(noteIndex, note('n1', 'Cedo')),
				() => service.remove(noteIndex, 'n1'),
				() =>
					service.bulk(noteIndex, [
						{
							id: 'n1',
							operation: 'remove',
						},
					]),
			]) {
				await expect(write()).rejects.toMatchObject({
					code: 'search.index_missing',
				})
			}

			// Nothing was created by the refused writes.
			expect(await adapter.lifecycle.listVersions(noteIndex)).toEqual([])
		})

		it('indexes, replaces, removes and bulks', async () => {
			const service = new SearchService(createMemorySearchAdapter(), {
				indexes: [
					noteIndex,
				],
			})
			const titles = async () =>
				(
					await service.query(noteIndex, {
						tenant: 'org',
					})
				).data.map((document) => document.title)

			await service.reindex(noteIndex, [])
			await service.index(noteIndex, note('n1', 'Primeira'))
			await service.index(noteIndex, note('n2', 'Segunda'))
			await service.index(noteIndex, note('n1', 'Primeira revista'))

			expect(await titles()).toEqual([
				'Primeira revista',
				'Segunda',
			])

			await service.remove(noteIndex, 'n2')
			await service.bulk(noteIndex, [
				{
					document: note('n3', 'Terceira'),
					operation: 'index',
				},
				{
					id: 'n1',
					operation: 'remove',
				},
			])

			expect(await titles()).toEqual([
				'Terceira',
			])
		})

		it('refuses a document without its tenant, key or schema', async () => {
			const service = new SearchService(createMemorySearchAdapter(), {
				indexes: [
					noteIndex,
				],
			})

			await expect(
				service.index(
					noteIndex,
					note('n1', 'Sem tenant', {
						organization_id: '',
					}),
				),
			).rejects.toBeInstanceOf(SearchTenantRequiredError)
			await expect(
				service.index(noteIndex, note('', 'Sem chave')),
			).rejects.toThrow('has no key "note_id"')
			await expect(
				service.index(noteIndex, {
					title: 1,
				} as never),
			).rejects.toThrow('does not match its schema at')
			await expect(service.remove(noteIndex, '')).rejects.toThrow(
				'needs the document key',
			)
			await expect(
				service.bulk(noteIndex, [
					{
						operation: 'upsert',
					} as never,
				]),
			).rejects.toThrow("{ operation: 'index', document }")
		})

		it('keeps stored documents apart from the caller’s objects', async () => {
			const service = new SearchService(createMemorySearchAdapter(), {
				indexes: [
					noteIndex,
				],
			})
			const document = note('n1', 'Original')

			await service.reindex(noteIndex, [])
			await service.index(noteIndex, document)
			document.title = 'Mutated'

			const page = await service.query(noteIndex, {
				tenant: 'org',
			})

			expect(page.data[0]?.title).toBe('Original')
		})
	})

	describe('query validation', () => {
		const service = () => {
			const recording = recordingAdapter()

			return {
				...recording,
				service: new SearchService(recording.adapter, {
					indexes: [
						noteIndex,
					],
				}),
			}
		}

		it('hands the adapter a resolved request', async () => {
			const { requests, service: search } = service()

			await search.query(noteIndex, {
				facets: [
					'tag',
				],
				filters: {
					pinned: true,
					tag: {
						operator: 'in',
						values: [
							'a',
							'a',
							'b',
						],
					},
				},
				search: 'Ideias rápidas',
				tenant: 'org',
			})

			expect(requests[0]).toMatchObject({
				facetLimit: 20,
				facets: [
					'tag',
				],
				filters: [
					{
						field: 'pinned',
						operator: 'equal',
						value: true,
					},
					{
						field: 'tag',
						operator: 'in',
						values: [
							'a',
							'b',
						],
					},
				],
				limit: 10,
				match: {
					fuzzy: {
						term: 'ideias rapidas',
						threshold: 0.6,
					},
					text: 'Ideias rápidas',
				},
				offset: 0,
				reverse: false,
				sort: [
					{
						direction: 'desc',
						field: '_score',
						kind: 'score',
					},
					{
						direction: 'asc',
						field: 'note_id',
						kind: 'id',
					},
				],
				tenant: 'org',
				total: true,
			})
		})

		it('turns typo matching off for or / -word terms and when the module says so', async () => {
			const { requests, service: search } = service()
			const strictAdapter = recordingAdapter()
			const strict = new SearchService(strictAdapter.adapter, {
				fuzzy: false,
				indexes: [
					noteIndex,
				],
			})

			await search.query(noteIndex, {
				search: 'a or b',
				tenant: 'org',
			})

			expect(requests[0]?.match).not.toHaveProperty('fuzzy')
			await expect(
				strict.query(noteIndex, {
					search: 'ideias',
					tenant: 'org',
				}),
			).resolves.toBeDefined()
			expect(strictAdapter.requests[0]?.match).not.toHaveProperty('fuzzy')
		})

		it.each([
			[
				'a filter on a text field',
				{
					filters: {
						title: true,
					},
				},
			],
			[
				'a keyword filter that is not a List',
				{
					filters: {
						tag: {
							operator: 'in',
							values: [],
						},
					},
				},
			],
			[
				'a boolean filter that is not a boolean',
				{
					filters: {
						pinned: 'true',
					},
				},
			],
			[
				'filters that are not an object',
				{
					filters: 'tag',
				},
			],
			[
				'a sort on a text field',
				{
					sort: [
						{
							direction: 'asc',
							field: 'title',
						},
					],
				},
			],
			[
				'a sort naming a field twice',
				{
					sort: [
						{
							direction: 'asc',
							field: 'tag',
						},
						{
							direction: 'desc',
							field: 'tag',
						},
					],
				},
			],
			[
				'a sort that is not a list',
				{
					sort: 'tag',
				},
			],
			[
				'a facet off a keyword field',
				{
					facets: [
						'pinned',
					],
				},
			],
			[
				'facets that are not a list',
				{
					facets: 'tag',
				},
			],
			[
				'a facet limit out of range',
				{
					facetLimit: 0,
				},
			],
			[
				'a pagination of the wrong shape',
				{
					pagination: {
						limit: 0,
						mode: 'page',
						page: 1,
					},
				},
			],
			[
				'a search narrowed to one field',
				{
					search: {
						fields: [
							'title',
						],
						term: 'ideias',
					},
				},
			],
			[
				'a search without a term',
				{
					search: {
						term: 1,
					},
				},
			],
			[
				'a term over the length cap',
				{
					search: 'a'.repeat(MAX_TERM_LENGTH + 1),
				},
			],
		])('refuses %s with search.invalid_query', async (_case, input) => {
			const { service: search } = service()

			await expect(
				search.query(noteIndex, {
					tenant: 'org',
					...(input as object),
				}),
			).rejects.toBeInstanceOf(SearchInvalidQueryError)
		})

		it('refuses a cursor whose values do not fit the order', async () => {
			const { service: search } = service()
			const forged = encodeCursor(
				'note',
				[
					{
						direction: 'asc',
						field: 'note_id',
						kind: 'id',
					},
				],
				[
					42,
				],
			)

			await expect(
				search.query(noteIndex, {
					pagination: {
						cursor: {
							direction: 'next',
							value: forged,
						},
						limit: 10,
						mode: 'cursor',
					},
					tenant: 'org',
				}),
			).rejects.toMatchObject({
				code: 'search.invalid_query',
				detail: 'cursor holds no valid id for "note_id"',
			})
		})

		it('refuses a cursor issued for another index', async () => {
			const { service: search } = service()
			const other = encodeCursor(
				'product',
				[
					{
						direction: 'asc',
						field: 'note_id',
						kind: 'id',
					},
				],
				[
					'n1',
				],
			)

			await expect(
				search.query(noteIndex, {
					pagination: {
						cursor: {
							direction: 'next',
							value: other,
						},
						limit: 10,
						mode: 'cursor',
					},
					tenant: 'org',
				}),
			).rejects.toMatchObject({
				detail: 'cursor was issued for "product", not "note"',
			})
		})

		it('refuses a date filter that is not a DateRange, and a number filter that is not a Range', async () => {
			const eventIndex = defineIndex('event', {
				fields: {
					at: 'date',
					seats: 'number',
					title: 'text',
				},
				language: 'simple',
				schema: z.object({
					at: z.date(),
					event_id: z.string(),
					organization_id: z.string(),
					seats: z.number(),
					title: z.string(),
				}),
				tenant: 'organization_id',
			})
			const search = new SearchService(recordingAdapter().adapter, {
				indexes: [
					eventIndex,
				],
			})

			for (const filters of [
				{
					at: {
						greaterThanOrEqual: '2026-01-01',
						operator: 'range',
					},
				},
				{
					at: 'today',
				},
				{
					at: {
						operator: 'range',
					},
				},
				{
					seats: {
						greaterThanOrEqual: '5',
						operator: 'range',
					},
				},
				{
					seats: {
						operator: 'equal',
						value: Number.NaN,
					},
				},
			]) {
				await expect(
					search.query(eventIndex, {
						filters: filters as never,
						tenant: 'org',
					}),
				).rejects.toBeInstanceOf(SearchInvalidQueryError)
			}
		})
	})

	describe('queryMany validation', () => {
		const search = new SearchService(createMemorySearchAdapter(), {
			indexes: [
				noteIndex,
			],
		})

		it('needs at least one index, each once, each registered', async () => {
			await expect(
				search.queryMany([], {
					tenant: 'org',
				}),
			).rejects.toThrow('at least one index')
			await expect(
				search.queryMany(
					[
						noteIndex,
						noteIndex,
					],
					{
						tenant: 'org',
					},
				),
			).rejects.toThrow('names an index twice')
		})

		it('refuses filters or facets for an index it does not query', async () => {
			await expect(
				search.queryMany(
					[
						noteIndex,
					],
					{
						facets: {
							product: [],
						} as never,
						tenant: 'org',
					},
				),
			).rejects.toBeInstanceOf(SearchInvalidQueryError)
		})

		it('refuses a query without a tenant', async () => {
			await expect(
				search.queryMany(
					[
						noteIndex,
					],
					{
						tenant: null,
					},
				),
			).rejects.toBeInstanceOf(SearchTenantRequiredError)
		})

		it('refuses a cursor naming an index the query does not', async () => {
			const forged = encodeCursor(
				'note',
				[
					{
						direction: 'desc',
						field: '_score',
						kind: 'score',
					},
					{
						direction: 'asc',
						field: '_index',
						kind: 'id',
					},
					{
						direction: 'asc',
						field: '_id',
						kind: 'id',
					},
				],
				[
					1,
					'product',
					'p1',
				],
			)

			await expect(
				search.queryMany(
					[
						noteIndex,
					],
					{
						pagination: {
							cursor: {
								direction: 'next',
								value: forged,
							},
							limit: 10,
							mode: 'cursor',
						},
						tenant: 'org',
					},
				),
			).rejects.toMatchObject({
				detail: 'cursor names an index this query does not',
			})
		})
	})
})

describe('SearchService.reindex', () => {
	const titles = async (service: SearchService) =>
		(
			await service.query(noteIndex, {
				tenant: 'org',
			})
		).data.map((document) => document.note_id)

	it('rebuilds a memory index behind its alias, like an engine', async () => {
		const adapter = createMemorySearchAdapter()
		const service = new SearchService(adapter, {
			indexes: [
				noteIndex,
			],
		})

		await service.reindex(noteIndex, [
			[
				note('n0', 'Antes'),
			],
		])

		expect(await adapter.lifecycle.currentVersion(noteIndex)).toBe(1)

		async function* batches() {
			yield [
				note('n1', 'Um'),
			]
			yield [
				note('n2', 'Dois'),
			]
		}

		expect(await service.reindex(noteIndex, batches())).toEqual({
			adapter: 'memory',
			documents: 2,
			dropped: [],
			previous: 1,
			skipped: false,
			superseded: 0,
			version: 2,
		})
		expect(await titles(service)).toEqual([
			'n1',
			'n2',
		])
		expect(await adapter.lifecycle.listVersions(noteIndex)).toEqual([
			1,
			2,
		])

		// A rollback is a swap back: the old version is still there.
		await adapter.lifecycle.swapAlias(noteIndex, 1)
		expect(await titles(service)).toEqual([
			'n0',
		])

		expect(
			await service.reindex(
				noteIndex,
				[
					[
						note('n3', 'Três'),
					],
				],
				{
					dropOld: true,
				},
			),
		).toMatchObject({
			dropped: [
				1,
				2,
			],
			previous: 1,
			version: 3,
		})
		expect(await adapter.lifecycle.listVersions(noteIndex)).toEqual([
			3,
		])
	})

	it('drops the new version and keeps the alias when a document is refused', async () => {
		const adapter = createMemorySearchAdapter()
		const service = new SearchService(adapter, {
			indexes: [
				noteIndex,
			],
		})

		await service.reindex(noteIndex, [
			[
				note('n1', 'Um'),
			],
		])
		await expect(
			service.reindex(noteIndex, [
				[
					note('n2', 'Sem tenant', {
						organization_id: '',
					}),
				],
			]),
		).rejects.toBeInstanceOf(SearchTenantRequiredError)

		expect(await adapter.lifecycle.currentVersion(noteIndex)).toBe(1)
		expect(await adapter.lifecycle.listVersions(noteIndex)).toEqual([
			1,
		])
		expect(await titles(service)).toEqual([
			'n1',
		])
	})

	it('skips an adapter without versions, without reading the source', async () => {
		const { adapter } = recordingAdapter()
		const service = new SearchService(adapter, {
			indexes: [
				noteIndex,
			],
		})
		const source = {
			[Symbol.asyncIterator]: vi.fn(),
		}

		expect(await service.reindex(noteIndex, source as never)).toEqual({
			adapter: 'recording',
			documents: 0,
			dropped: [],
			skipped: true,
		})
		expect(source[Symbol.asyncIterator]).not.toHaveBeenCalled()
	})

	it('refuses to swap to or write into a version that does not exist (memory)', async () => {
		const adapter = createMemorySearchAdapter()

		await expect(adapter.lifecycle.swapAlias(noteIndex, 7)).rejects.toThrow(
			'does not exist',
		)
		await expect(
			adapter.write(noteIndex, [], {
				load: true,
				version: 7,
			}),
		).rejects.toThrow('does not exist')
		await adapter.lifecycle.createIndex(noteIndex, 1)
		await expect(adapter.lifecycle.createIndex(noteIndex, 1)).rejects.toThrow(
			'already exists',
		)
	})
})

describe('SearchService.queryMany with a native adapter', () => {
	it('sends one request and reads facets per index', async () => {
		const searchMany = vi.fn(async () => ({
			facets: {
				note: {
					tag: [
						{
							count: 1,
							value: 'x',
						},
					],
				},
			},
			hits: [
				{
					document: note('n1', 'Um'),
					id: 'n1',
					index: 'note',
					score: 1.5,
					sortValues: [
						1.5,
						'note',
						'n1',
					],
				},
			],
			total: 1,
		}))
		const { adapter } = recordingAdapter()
		const service = new SearchService(
			{
				...adapter,
				searchMany,
			},
			{
				indexes: [
					noteIndex,
				],
			},
		)
		const page = await service.queryMany(
			[
				noteIndex,
			],
			{
				facets: {
					note: [
						'tag',
					],
				},
				pagination: {
					limit: 1,
					mode: 'cursor',
				},
				search: 'um',
				tenant: 'org',
			},
		)

		expect(adapter.search).not.toHaveBeenCalled()
		expect(searchMany).toHaveBeenCalledWith(
			expect.objectContaining({
				facetLimit: 20,
				limit: 2,
				offset: 0,
				reverse: false,
				total: false,
			}),
		)
		expect(page.facets).toEqual({
			note: {
				tag: [
					{
						count: 1,
						value: 'x',
					},
				],
			},
		})
		expect(page.meta).toMatchObject({
			has_more: false,
			mode: 'cursor',
		})
		expect(page.data).toEqual([
			{
				document: note('n1', 'Um'),
				index: 'note',
			},
		])
	})
})
