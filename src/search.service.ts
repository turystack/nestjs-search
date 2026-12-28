import { Inject, Injectable } from '@nestjs/common'
import type { PaginatedResponse, PaginationMeta } from '@turystack/query-dsl'

import type {
	AdapterSearchHit,
	AdapterSearchRequest,
	AdapterSearchResult,
	SearchAdapter,
	SearchBoundary,
	SortKey,
} from '@/search.adapter.interface.js'
import {
	SCORE_FIELD,
	SEARCH_ADAPTER,
	SEARCH_MODULE_OPTIONS,
} from '@/search.constants.js'
import { cursorScope, decodeCursor, encodeCursor } from '@/search.cursor.js'
import {
	SearchIndexMissingError,
	SearchInvalidQueryError,
	SearchReindexInProgressError,
	SearchTenantRequiredError,
} from '@/search.errors.js'
import {
	buildFacetLimit,
	buildFacets,
	buildFilters,
	buildMatch,
	buildPagination,
	buildSort,
} from '@/search.request.js'
import { termAttribute, traced } from '@/search.tracing.js'
import type {
	AnySearchIndex,
	DocumentOf,
	FacetBucket,
	FieldsOfType,
	SearchFacets,
	SearchFuzzyOptions,
	SearchManyHit,
	SearchManyQuery,
	SearchManyResult,
	SearchQuery,
	SearchResult,
	SearchWrite,
} from '@/search.types.js'

/** What `SearchService.reindex` did. */
export type ReindexResult = {
	adapter: string
	/** Documents loaded into the new version. */
	documents: number
	/** Old versions deleted (`dropOld`). */
	dropped: number[]
	/** The version the alias pointed at before; absent on the first. */
	previous?: number
	/** `true` when the adapter has no versions to rebuild (PostgreSQL). */
	skipped: boolean
	/**
	 * Source documents not loaded because a live write during the load had
	 * already put a newer copy (or a delete's tombstone) in the new version.
	 */
	superseded?: number
	/** The version the alias points at now. */
	version?: number
}

/** What the service needs from the module options. */
export type SearchServiceOptions = {
	fuzzy?: SearchFuzzyOptions | false
	/** Largest page `limit`; defaults to 100. */
	maxLimit?: number
	indexes: readonly AnySearchIndex[]
}

/** The keys `queryMany` merges by; `_index` and `_id` are the hit's. */
const MANY_SORT: SortKey[] = [
	{
		direction: 'desc',
		field: SCORE_FIELD,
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
]

type ManyHit = AdapterSearchHit & {
	index: string
}

/** Code-point order, the order `keyword` and `id` keys compare in everywhere. */
function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0
}

/** The merged order of `queryMany`: relevance, then index, then key. */
function compareMany(left: ManyHit, right: ManyHit): number {
	const scoreOrder = right.score - left.score

	if (scoreOrder !== 0) {
		return scoreOrder
	}

	const indexOrder = compareText(left.index, right.index)

	if (indexOrder !== 0) {
		return indexOrder
	}

	return compareText(left.id, right.id)
}

/**
 * Search over declared indexes, the same on every adapter.
 *
 * Every check that does not depend on the engine is made here — the index is
 * registered, the tenant is present, filters, sort and facets name declared
 * fields of the right type, a cursor belongs to this query — so an engine
 * only translates. Pages come back as query-dsl's `PaginatedResponse`, the
 * shape every list of the API already answers with.
 *
 * @example
 * ```ts
 * const page = await this.search.query(productIndex, {
 *   tenant: scope.organization_id,
 *   search: query.search,
 *   filters: { status: query.status, price_cents: query.price },
 *   sort: query.sort,
 *   pagination: query.pagination,
 *   facets: ['brand'],
 * })
 * ```
 */
@Injectable()
export class SearchService {
	private readonly _indexes: Map<string, AnySearchIndex>

	constructor(
		@Inject(SEARCH_ADAPTER) private readonly adapter: SearchAdapter,
		@Inject(SEARCH_MODULE_OPTIONS)
		private readonly options: SearchServiceOptions,
	) {
		this._indexes = new Map()

		for (const index of options.indexes) {
			const known = this._indexes.get(index.name)

			if (known && known !== index) {
				throw new Error(
					`[SearchModule] two different indexes are registered as "${index.name}"`,
				)
			}

			this._indexes.set(index.name, index)
		}
	}

	/**
	 * One page of one index: documents matching the term, within the tenant,
	 * narrowed by the filters, in the requested order — plus the facets asked
	 * for.
	 */
	async query<TIndex extends AnySearchIndex>(
		index: TIndex,
		input: SearchQuery<TIndex>,
	): Promise<
		SearchResult<DocumentOf<TIndex>, FieldsOfType<TIndex, 'keyword'>>
	> {
		const registered = this._registered(index)

		return traced(
			'search.query',
			{
				'search.adapter': this.adapter.name,
				'search.index': registered.name,
				'search.operation': 'query',
				...termAttribute(input?.search),
			},
			async (record) => {
				const tenant = this._tenant(registered, input?.tenant)
				const context = {
					now: input.now ?? new Date(),
					timeZone: input.timeZone ?? 'UTC',
				}
				const match = buildMatch(registered, input.search, this.options.fuzzy)
				const sort = buildSort(registered, input.sort, match !== undefined)
				const pagination = buildPagination(
					registered.name,
					input.pagination,
					this.options.maxLimit,
				)
				const base = {
					facetLimit: buildFacetLimit(registered.name, input.facetLimit),
					facets: buildFacets(registered, input.facets),
					filters: buildFilters(
						registered,
						input.filters as Record<string, unknown> | undefined,
						context,
					),
					index: registered,
					...(match
						? {
								match,
							}
						: {}),
					sort,
					tenant,
				}

				if (pagination.mode === 'page') {
					const result = await this.adapter.search({
						...base,
						limit: pagination.limit,
						offset: (pagination.page - 1) * pagination.limit,
						reverse: false,
						total: true,
					})
					const total = result.total ?? 0

					record('search.hits', result.hits.length)

					return {
						data: this._documents(registered, result.hits),
						facets: this._facets(base.facets, result),
						meta: {
							limit: pagination.limit,
							mode: 'page',
							page: pagination.page,
							total_items: total,
							total_pages: Math.ceil(total / pagination.limit),
						},
					} as SearchResult<DocumentOf<TIndex>, FieldsOfType<TIndex, 'keyword'>>
				}

				const scope = cursorScope([
					registered.name,
				])
				const boundary = pagination.cursor
					? decodeCursor(registered.name, scope, sort, pagination.cursor.value)
					: undefined
				const reverse = pagination.cursor?.direction === 'previous'
				const result = await this.adapter.search({
					...base,
					...(boundary
						? {
								after: {
									inclusive: false,
									values: boundary,
								},
							}
						: {}),
					limit: pagination.limit + 1,
					offset: 0,
					reverse,
					total: false,
				})
				const page = this._cursorPage(
					result.hits,
					pagination.limit,
					reverse,
					boundary !== undefined,
					(hit) => encodeCursor(scope, sort, hit.sortValues),
				)

				record('search.hits', page.hits.length)

				return {
					data: this._documents(registered, page.hits),
					facets: this._facets(base.facets, result),
					meta: page.meta,
				} as SearchResult<DocumentOf<TIndex>, FieldsOfType<TIndex, 'keyword'>>
			},
		)
	}

	/**
	 * One term over several indexes — the "search everything" of an
	 * orchestrator. Each index is queried on its own (each domain reads only
	 * its own data) and the hits are merged by score, which is bounded and
	 * comparable across indexes; ties go to the index name, then the key.
	 * Facets stay per index. Ordered by relevance only: `sort` is per index
	 * and has no meaning across them.
	 */
	async queryMany<const TIndexes extends readonly AnySearchIndex[]>(
		indexes: TIndexes,
		input: SearchManyQuery<TIndexes>,
	): Promise<SearchManyResult<TIndexes>> {
		const indexesAreList = Array.isArray(indexes)

		if (!indexesAreList || indexes.length === 0) {
			throw new Error('[SearchService] queryMany needs at least one index')
		}

		const registered = indexes.map((index) => this._registered(index))
		const names = registered.map((index) => index.name)

		const distinctNameCount = new Set(names).size

		if (distinctNameCount !== names.length) {
			throw new Error('[SearchService] queryMany names an index twice')
		}

		const label = names.join(',')

		return traced(
			'search.query_many',
			{
				'search.adapter': this.adapter.name,
				'search.index': label,
				'search.operation': 'query_many',
				...termAttribute(input?.search),
			},
			async (record) => {
				const tenant = this._tenant(
					registered[0] as AnySearchIndex,
					input?.tenant,
				)
				const context = {
					now: input.now ?? new Date(),
					timeZone: input.timeZone ?? 'UTC',
				}
				const pagination = buildPagination(
					label,
					input.pagination,
					this.options.maxLimit,
				)
				const facetLimit = buildFacetLimit(label, input.facetLimit)
				const filters = (input.filters ?? {}) as Record<string, unknown>
				const facets = (input.facets ?? {}) as Record<string, unknown>

				for (const name of [
					...Object.keys(filters),
					...Object.keys(facets),
				]) {
					const isQueriedIndex = names.includes(name)

					if (!isQueriedIndex) {
						throw new SearchInvalidQueryError(
							label,
							`filters or facets name "${name}", which is not one of the queried indexes`,
						)
					}
				}

				const requests = registered.map((index) => {
					const match = buildMatch(index, input.search, this.options.fuzzy)

					return {
						facetLimit,
						facets: buildFacets(index, facets[index.name] as unknown[]),
						filters: buildFilters(
							index,
							filters[index.name] as Record<string, unknown> | undefined,
							context,
						),
						index,
						...(match
							? {
									match,
								}
							: {}),
						sort: [
							MANY_SORT[0] as SortKey,
							{
								direction: 'asc',
								field: index.id,
								kind: 'id',
							},
						],
						tenant,
					} satisfies Omit<
						AdapterSearchRequest,
						'limit' | 'offset' | 'reverse' | 'total'
					>
				})
				const facetsOf = (results: AdapterSearchResult[]) =>
					Object.fromEntries(
						requests
							.map((request, position) => [
								request.index.name,
								this._facets(
									request.facets,
									results[position] as AdapterSearchResult,
								),
							])
							.filter((_, position) => requests[position]?.facets.length),
					)
				const hitsOf = (results: AdapterSearchResult[]) =>
					results.flatMap((result, position) =>
						result.hits.map(
							(hit): ManyHit => ({
								...hit,
								index: (requests[position] as (typeof requests)[number]).index
									.name,
							}),
						),
					)
				const toData = (hits: ManyHit[]) =>
					hits.map(
						(hit) =>
							({
								document: this._document(
									this._indexes.get(hit.index) as AnySearchIndex,
									hit,
								),
								index: hit.index,
							}) as SearchManyHit<TIndexes>,
					)

				const scope = cursorScope(names)
				const boundary =
					pagination.mode === 'cursor' && pagination.cursor
						? decodeCursor(label, scope, MANY_SORT, pagination.cursor.value)
						: undefined

				if (boundary) {
					const isQueriedIndex = names.includes(boundary[1] as string)

					if (!isQueriedIndex) {
						throw new SearchInvalidQueryError(
							label,
							'cursor names an index this query does not',
						)
					}
				}

				const reverse =
					pagination.mode === 'cursor' &&
					pagination.cursor?.direction === 'previous'

				// One engine request over every index, when the engine has one.
				if (this.adapter.searchMany) {
					const parts = requests.map(
						({ facetLimit: _limit, sort: _sort, ...part }) => part,
					)
					const manyFacets = (
						facetsByIndex: Record<string, Record<string, FacetBucket[]>>,
					) =>
						Object.fromEntries(
							requests
								.filter((request) => request.facets.length > 0)
								.map((request) => [
									request.index.name,
									this._facets(request.facets, {
										facets: facetsByIndex[request.index.name] ?? {},
										hits: [],
									}),
								]),
						)

					if (pagination.mode === 'page') {
						const result = await this.adapter.searchMany({
							facetLimit,
							limit: pagination.limit,
							offset: (pagination.page - 1) * pagination.limit,
							requests: parts,
							reverse: false,
							total: true,
						})
						const total = result.total ?? 0

						record('search.hits', result.hits.length)

						return {
							data: toData(result.hits),
							facets: manyFacets(result.facets),
							meta: {
								limit: pagination.limit,
								mode: 'page',
								page: pagination.page,
								total_items: total,
								total_pages: Math.ceil(total / pagination.limit),
							},
						} as SearchManyResult<TIndexes>
					}

					const result = await this.adapter.searchMany({
						...(boundary
							? {
									after: boundary as [
										number,
										string,
										string,
									],
								}
							: {}),
						facetLimit,
						limit: pagination.limit + 1,
						offset: 0,
						requests: parts,
						reverse,
						total: false,
					})
					const page = this._cursorPage(
						result.hits,
						pagination.limit,
						reverse,
						boundary !== undefined,
						(hit) =>
							encodeCursor(scope, MANY_SORT, [
								hit.score,
								hit.index,
								hit.id,
							]),
					)

					record('search.hits', page.hits.length)

					return {
						data: toData(page.hits),
						facets: manyFacets(result.facets),
						meta: page.meta,
					} as SearchManyResult<TIndexes>
				}

				if (pagination.mode === 'page') {
					const window = pagination.page * pagination.limit
					const results = await Promise.all(
						requests.map((request) =>
							this.adapter.search({
								...request,
								limit: window,
								offset: 0,
								reverse: false,
								total: true,
							}),
						),
					)
					const hits = hitsOf(results)
						.sort(compareMany)
						.slice(window - pagination.limit, window)
					const total = results.reduce(
						(sum, result) => sum + (result.total ?? 0),
						0,
					)

					record('search.hits', hits.length)

					return {
						data: toData(hits),
						facets: facetsOf(results),
						meta: {
							limit: pagination.limit,
							mode: 'page',
							page: pagination.page,
							total_items: total,
							total_pages: Math.ceil(total / pagination.limit),
						},
					} as SearchManyResult<TIndexes>
				}

				const results = await Promise.all(
					requests.map((request) =>
						this.adapter.search({
							...request,
							...(boundary
								? {
										after: this._manyBoundary(
											request.index.name,
											boundary,
											reverse,
										),
									}
								: {}),
							limit: pagination.limit + 1,
							offset: 0,
							reverse,
							total: false,
						}),
					),
				)
				const merged = hitsOf(results).sort(
					reverse ? (left, right) => compareMany(right, left) : compareMany,
				)
				const page = this._cursorPage(
					merged.slice(0, pagination.limit + 1),
					pagination.limit,
					reverse,
					boundary !== undefined,
					(hit) =>
						encodeCursor(scope, MANY_SORT, [
							hit.score,
							hit.index,
							hit.id,
						]),
				)

				record('search.hits', page.hits.length)

				return {
					data: toData(page.hits),
					facets: facetsOf(results),
					meta: page.meta,
				} as SearchManyResult<TIndexes>
			},
		)
	}

	/**
	 * Rebuilds an index behind its alias: creates version `n + 1`, loads it
	 * from `source` in batches, then swaps the alias to it atomically. Readers
	 * see the old version until the swap and the new one after, never a mix.
	 * The old version stays (a rollback is a swap back) unless `dropOld`.
	 *
	 * A mapping change always goes through here, never an edit of the live
	 * index (`SRC-4`). The first reindex of an index is also how it is
	 * created. If loading fails, the new version and its pending mark are
	 * dropped and the alias is left where it was.
	 *
	 * Live writes keep running. While the load runs, the new version is
	 * marked pending engine-side, so every process's writes reach it too: an
	 * upsert is written there, a delete leaves a tombstone. The load only
	 * creates, so it never brings back an older copy or a deleted document;
	 * the tombstones are purged before the swap. A second reindex of the same
	 * index meanwhile is refused (`search.reindex_in_progress`).
	 *
	 * On PostgreSQL there is nothing to rebuild — the index is the table's
	 * generated column, and a mapping change is a migration — so this returns
	 * `skipped: true` without reading `source`. On memory it runs the same
	 * steps as on an engine.
	 */
	async reindex<TIndex extends AnySearchIndex>(
		index: TIndex,
		source:
			| AsyncIterable<readonly DocumentOf<TIndex>[]>
			| Iterable<readonly DocumentOf<TIndex>[]>,
		options: {
			dropOld?: boolean
		} = {},
	): Promise<ReindexResult> {
		const registered = this._registered(index)

		return traced(
			'search.reindex',
			{
				'search.adapter': this.adapter.name,
				'search.index': registered.name,
				'search.operation': 'reindex',
			},
			async (record) => {
				const lifecycle = this.adapter.lifecycle

				if (!lifecycle) {
					return {
						adapter: this.adapter.name,
						documents: 0,
						dropped: [],
						skipped: true,
					}
				}

				// Fail fast, before creating anything, when another reindex holds
				// the mark. `markPending` checks again, for the race.
				const running = await lifecycle.pendingVersion(registered)

				if (running !== undefined) {
					throw new SearchReindexInProgressError(registered.name, running)
				}

				const previous = await lifecycle.currentVersion(registered)
				const existing = await lifecycle.listVersions(registered)
				const version = Math.max(0, previous ?? 0, ...existing) + 1
				let documents = 0
				let superseded = 0

				await lifecycle.createIndex(registered, version)

				try {
					await lifecycle.markPending(registered, version)
				} catch (error) {
					await lifecycle.dropIndex(registered, version)

					throw error
				}

				// From here every live write also reaches `version`: an upsert is
				// written there, a delete leaves a tombstone. The load only creates,
				// so neither is overwritten by the source's older copy.
				try {
					for await (const batch of source) {
						const operations = batch.map((document) =>
							this._checkWrite(registered, {
								document,
								operation: 'index',
							}),
						)
						const written = await this.adapter.write(registered, operations, {
							load: true,
							version,
						})

						documents += operations.length
						superseded += written?.superseded ?? 0
					}

					await lifecycle.purgeTombstones(registered, version)
					await lifecycle.swapAlias(registered, version)
				} catch (error) {
					await lifecycle.clearPending(registered, version)
					await lifecycle.dropIndex(registered, version)

					throw error
				}

				// A delete that raced the swap left a tombstone in the live version;
				// queries never match one, and this sweeps it.
				await lifecycle.purgeTombstones(registered, version)

				const dropped: number[] = []

				if (options.dropOld) {
					for (const old of existing.filter((each) => each !== version)) {
						await lifecycle.dropIndex(registered, old)
						dropped.push(old)
					}
				}

				record('search.documents', documents)

				return {
					adapter: this.adapter.name,
					documents,
					dropped,
					...(previous === undefined
						? {}
						: {
								previous,
							}),
					skipped: false,
					superseded,
					version,
				}
			},
		)
	}

	/**
	 * Indexes one document. Validated against the index schema; it must carry
	 * its tenant. On PostgreSQL this is a no-op: the index is a generated
	 * column of the table, written in the same transaction as the row.
	 */
	async index<TIndex extends AnySearchIndex>(
		index: TIndex,
		document: DocumentOf<TIndex>,
	): Promise<void> {
		await this._write(index, 'index', [
			{
				document,
				operation: 'index',
			},
		])
	}

	/** Removes one document by its key. A no-op on PostgreSQL. */
	async remove(index: AnySearchIndex, id: string): Promise<void> {
		await this._write(index, 'remove', [
			{
				id,
				operation: 'remove',
			},
		])
	}

	/** Applies several writes, in order. A no-op on PostgreSQL. */
	async bulk<TIndex extends AnySearchIndex>(
		index: TIndex,
		operations: readonly SearchWrite<DocumentOf<TIndex>>[],
	): Promise<void> {
		await this._write(index, 'bulk', operations)
	}

	private async _write(
		index: AnySearchIndex,
		operation: 'bulk' | 'index' | 'remove',
		operations: readonly SearchWrite<unknown>[],
	): Promise<void> {
		const registered = this._registered(index)

		await traced(
			`search.${operation}`,
			{
				'search.adapter': this.adapter.name,
				'search.index': registered.name,
				'search.operation': operation,
			},
			async (record) => {
				const checked = operations.map((write) =>
					this._checkWrite(registered, write),
				)

				record('search.documents', checked.length)

				await this.adapter.write(registered, checked)
			},
		)
	}

	private _checkWrite(
		index: AnySearchIndex,
		write: SearchWrite<unknown>,
	): SearchWrite<Record<string, unknown>> {
		if (write?.operation === 'remove') {
			if (typeof write.id !== 'string' || write.id === '') {
				throw new Error(
					`[SearchService] remove from "${index.name}" needs the document key`,
				)
			}

			return write
		}

		if (write?.operation !== 'index') {
			throw new Error(
				`[SearchService] a write to "${index.name}" is { operation: 'index', document } or { operation: 'remove', id }`,
			)
		}

		const parsed = index.schema.safeParse(write.document)

		if (!parsed.success) {
			throw new Error(
				`[SearchService] a document for "${index.name}" does not match its schema at ${parsed.error.issues
					.map((issue) => {
						const joinedPath = issue.path.join('.')

						return joinedPath || '(root)'
					})
					.join(', ')}`,
			)
		}

		const document = parsed.data as Record<string, unknown>
		const tenant = document[index.tenant]

		if (typeof tenant !== 'string' || tenant === '') {
			throw new SearchTenantRequiredError(index.name)
		}

		const id = document[index.id]

		const isNonEmptyString = typeof id === 'string' && id !== ''
		const isFiniteValue = Number.isFinite(id)
		const isFiniteNumber = typeof id === 'number' && isFiniteValue

		if (!isNonEmptyString && !isFiniteNumber) {
			throw new Error(
				`[SearchService] a document for "${index.name}" has no key "${index.id}"`,
			)
		}

		return {
			document,
			operation: 'index',
		}
	}

	/**
	 * Where each index resumes from a `queryMany` boundary `(score, index,
	 * key)`. The boundary's own index resumes after it; an index that sorts
	 * before it on a tie has already given its hits of that score, and one
	 * that sorts after has not.
	 */
	private _manyBoundary(
		name: string,
		boundary: unknown[],
		reverse: boolean,
	): SearchBoundary {
		const [score, index, id] = boundary as [
			number,
			string,
			string,
		]

		if (name === index) {
			return {
				inclusive: false,
				values: [
					score,
					id,
				],
			}
		}

		const before = compareText(name, index) < 0

		return {
			inclusive: before === reverse,
			values: [
				score,
			],
		}
	}

	/**
	 * Cursor meta, the same rule as `nestjs-database`'s `findPage`: walking
	 * forward, a page after exists when the extra hit came back and a page
	 * before exists whenever this one started from a cursor; walking back is
	 * the mirror.
	 */
	private _cursorPage<THit>(
		fetched: THit[],
		limit: number,
		reverse: boolean,
		fromCursor: boolean,
		cursorOf: (hit: THit) => string,
	): {
		hits: THit[]
		meta: PaginationMeta
	} {
		const more = fetched.length > limit
		const hits = fetched.slice(0, limit)

		if (reverse) {
			hits.reverse()
		}

		const first = hits[0]
		const last = hits[hits.length - 1]
		const next =
			last !== undefined && (reverse || more) ? cursorOf(last) : undefined
		const previous =
			first !== undefined && (reverse ? more : fromCursor)
				? cursorOf(first)
				: undefined

		return {
			hits,
			meta: {
				has_more: next !== undefined,
				limit,
				mode: 'cursor',
				...(next
					? {
							next_cursor: next,
						}
					: {}),
				...(previous
					? {
							previous_cursor: previous,
						}
					: {}),
			},
		}
	}

	private _documents<TIndex extends AnySearchIndex>(
		index: TIndex,
		hits: AdapterSearchHit[],
	): PaginatedResponse<DocumentOf<TIndex>>['data'] {
		return hits.map((hit) => this._document(index, hit))
	}

	private _document(index: AnySearchIndex, hit: AdapterSearchHit): never {
		const parsed = index.schema.safeParse(hit.document)

		if (!parsed.success) {
			throw new Error(
				`[SearchService] "${index.name}" returned a document its schema refuses at ${parsed.error.issues
					.map((issue) => {
						const joinedPath = issue.path.join('.')

						return joinedPath || '(root)'
					})
					.join(', ')}`,
			)
		}

		return parsed.data as never
	}

	private _facets(
		requested: readonly string[],
		result: AdapterSearchResult,
	): SearchFacets {
		return Object.fromEntries(
			requested.map((field) => [
				field,
				result.facets[field] ?? [],
			]),
		)
	}

	private _registered(index: AnySearchIndex): AnySearchIndex {
		const name = typeof index?.name === 'string' ? index.name : String(index)
		const registered = this._indexes.get(name)

		if (!registered) {
			throw new SearchIndexMissingError(name)
		}

		return registered
	}

	private _tenant(index: AnySearchIndex, tenant: unknown): string {
		if (typeof tenant !== 'string') {
			throw new SearchTenantRequiredError(index.name)
		}

		const isBlank = tenant.trim() === ''

		if (isBlank) {
			throw new SearchTenantRequiredError(index.name)
		}

		return tenant
	}
}
