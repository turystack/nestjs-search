import type {
	AdapterSearchHit,
	AdapterSearchManyRequest,
	AdapterSearchManyResult,
	AdapterSearchRequest,
	AdapterSearchResult,
	SearchAdapter,
	SearchIndexLifecycle,
	WriteResult,
	WriteTarget,
} from '@/search.adapter.interface.js'
import {
	SearchIndexMissingError,
	SearchReindexInProgressError,
} from '@/search.errors.js'
import type {
	AnySearchIndex,
	FacetBucket,
	SearchWrite,
} from '@/search.types.js'

import {
	INDEX_FIELD,
	indexMapping,
	KEY_FIELD,
	TOMBSTONE_FIELD,
} from '@/engine/engine.mapping.js'
import {
	facetName,
	fromSortValues,
	MANY_SORT,
	searchBody,
	searchManyBody,
} from '@/engine/engine.query.js'
import {
	EngineTransport,
	type EngineTransportOptions,
} from '@/engine/engine.transport.js'

type Json = Record<string, unknown>

type EngineHit = {
	_score?: number | null
	_source?: Json
	sort?: unknown[]
}

/** How a write waits for its documents to become searchable. */
export type EngineRefresh = 'false' | 'true' | 'wait_for'

export type EngineSearchAdapterOptions = EngineTransportOptions & {
	/**
	 * Prepended to every alias and index — `dev-` keeps stages apart on one
	 * cluster. Lower case, like the index names.
	 */
	indexPrefix?: string
	/**
	 * Refresh policy of every bulk write. Defaults to `false`: the engine's
	 * own refresh interval (about a second) makes writes searchable. Tests use
	 * `wait_for`.
	 */
	refresh?: EngineRefresh
	/**
	 * How long a writer trusts its view of "is a reindex loading?" before it
	 * asks the engine again. A reindex waits this long after marking itself
	 * pending, so every process has seen the mark before the load starts.
	 * Defaults to 1000 ms.
	 */
	pendingCacheMilliseconds?: number
}

type BulkEntry = {
	id: string
	/** live: through the alias; pending: into the loading version; load: the reindex. */
	kind: 'live' | 'load' | 'pending'
	operation: 'delete' | 'index'
}

/** One operation of a bulk the engine refused. */
export type BulkFailure = {
	id: string
	operation: 'delete' | 'index'
	/** The engine's reason, as given — it can quote the document. */
	reason?: string
	status: number
	/** The engine's error type. */
	type: string
}

/**
 * A bulk write that the engine refused in part. The operations that
 * succeeded stay written — a bulk is not a transaction — and `failures`
 * names the rest, by key, error type and the engine's reason, for the
 * worker to retry or dead letter.
 */
export class SearchBulkError extends Error {
	readonly failures: BulkFailure[]
	readonly index: string

	constructor(index: string, failures: BulkFailure[], total: number) {
		super(
			`[nestjs-search] bulk to "${index}" failed for ${failures.length} of ${total} operations: ${failures
				.slice(0, 5)
				.map(
					(failure) =>
						`${failure.id} (${failure.type}${failure.reason ? `: ${failure.reason}` : ''})`,
				)
				.join(', ')}`,
		)
		this.name = 'SearchBulkError'
		this.failures = failures
		this.index = index
	}
}

/** The schema field behind a key, its optional / nullable / default wrappers off. */
function baseType(field: unknown): string | undefined {
	let current = field as
		| {
				_zod?: {
					def?: {
						innerType?: unknown
						type?: string
					}
				}
		  }
		| undefined

	for (let depth = 0; depth < 8 && current; depth++) {
		const def = current._zod?.def

		if (!def?.innerType) {
			return def?.type
		}

		current = def.innerType as typeof current
	}

	return undefined
}

/**
 * The OpenSearch / Elasticsearch adapter: the index lives in the engine,
 * written by a worker (`write` → `_bulk`), queried through the shared
 * translator. Every index is an alias over versioned physical indexes, so a
 * mapping change is a reindex with an atomic swap, never an edit in place.
 */
export class EngineSearchAdapter implements SearchAdapter {
	readonly lifecycle: SearchIndexLifecycle

	private readonly _transport: EngineTransport

	constructor(
		readonly name: string,
		private readonly options: EngineSearchAdapterOptions,
	) {
		this._transport = new EngineTransport(options)
		this.lifecycle = {
			clearPending: (index, version) => this._clearPending(index, version),
			createIndex: (index, version) => this._createIndex(index, version),
			currentVersion: (index) => this._currentVersion(index),
			dropIndex: (index, version) => this._dropIndex(index, version),
			listVersions: (index) => this._listVersions(index),
			markPending: (index, version) => this._markPending(index, version),
			pendingVersion: async (index) => (await this._pendingVersions(index))[0],
			purgeTombstones: (index, version) =>
				this._purgeTombstones(index, version),
			swapAlias: (index, version) => this._swapAlias(index, version),
		}
	}

	/** The alias queries and live writes go through: `<prefix><name>`. */
	alias(index: AnySearchIndex): string {
		return `${this.options.indexPrefix ?? ''}${index.name}`
	}

	/** The mark of a running reindex: `<prefix><name>-pending` → its version. */
	pendingAlias(index: AnySearchIndex): string {
		return `${this.alias(index)}-pending`
	}

	/** A physical index: `<prefix><name>-v<version>`. */
	physical(index: AnySearchIndex, version: number): string {
		return `${this.alias(index)}-v${version}`
	}

	async search(request: AdapterSearchRequest): Promise<AdapterSearchResult> {
		const { body } = await this._transport.request(
			'POST',
			`/${encodeURIComponent(this.alias(request.index))}/_search`,
			{
				body: searchBody(request),
				index: request.index.name,
			},
		)
		const hits = this._hits(body)

		return {
			facets: this._facets(request.index.name, request.facets, body),
			hits: hits.map((hit) => this._hit(request.index, request.sort, hit)),
			...(request.total
				? {
						total: this._total(body),
					}
				: {}),
		}
	}

	async searchMany(
		request: AdapterSearchManyRequest,
	): Promise<AdapterSearchManyResult> {
		const byName = new Map(
			request.requests.map((part) => [
				part.index.name,
				part.index,
			]),
		)
		const label = [
			...byName.keys(),
		].join(',')
		const { body } = await this._transport.request(
			'POST',
			`/${request.requests.map((part) => encodeURIComponent(this.alias(part.index))).join(',')}/_search`,
			{
				body: searchManyBody(request),
				index: label,
			},
		)

		return {
			facets: Object.fromEntries(
				request.requests
					.filter((part) => part.facets.length > 0)
					.map((part) => [
						part.index.name,
						this._facets(part.index.name, part.facets, body),
					]),
			),
			hits: this._hits(body).map((hit) => {
				const name = String(hit._source?.[INDEX_FIELD])
				const index = byName.get(name) as AnySearchIndex

				return {
					...this._hit(index, MANY_SORT, hit),
					index: name,
				}
			}),
			...(request.total
				? {
						total: this._total(body),
					}
				: {}),
		}
	}

	async write(
		index: AnySearchIndex,
		operations: readonly SearchWrite<Record<string, unknown>>[],
		target?: WriteTarget,
	): Promise<WriteResult | undefined> {
		if (operations.length === 0) {
			return target
				? {
						superseded: 0,
					}
				: undefined
		}

		const lines: string[] = []
		const entries: BulkEntry[] = []
		const source = (key: string, document: Record<string, unknown>) =>
			JSON.stringify({
				...document,
				[INDEX_FIELD]: index.name,
				[KEY_FIELD]: key,
			})
		const add = (
			entry: BulkEntry,
			action: 'create' | 'delete' | 'index',
			meta: Json,
			body?: string,
		) => {
			entries.push(entry)
			lines.push(
				JSON.stringify({
					[action]: meta,
				}),
			)

			if (body !== undefined) {
				lines.push(body)
			}
		}

		if (target) {
			// The load creates only: a document a live write already put in this
			// version — or a delete's tombstone — answers 409 and is kept.
			const destination = this.physical(index, target.version)

			for (const operation of operations) {
				if (operation.operation === 'index') {
					const key = String(operation.document[index.id])

					add(
						{
							id: key,
							kind: 'load',
							operation: 'index',
						},
						'create',
						{
							_id: key,
							_index: destination,
						},
						source(key, operation.document),
					)
				}
			}
		} else {
			const alias = this.alias(index)
			const pendingVersion = await this._cachedPending(index)
			const pending =
				pendingVersion === undefined
					? undefined
					: this.physical(index, pendingVersion)

			for (const operation of operations) {
				// `require_alias` per live action: without it, a write to an alias
				// that does not exist yet makes the engine create a concrete index
				// under that name, which the first reindex then collides with.
				if (operation.operation === 'remove') {
					add(
						{
							id: operation.id,
							kind: 'live',
							operation: 'delete',
						},
						'delete',
						{
							_id: operation.id,
							_index: alias,
							require_alias: true,
						},
					)

					if (pending) {
						add(
							{
								id: operation.id,
								kind: 'pending',
								operation: 'index',
							},
							'index',
							{
								_id: operation.id,
								_index: pending,
							},
							JSON.stringify({
								[INDEX_FIELD]: index.name,
								[KEY_FIELD]: operation.id,
								[TOMBSTONE_FIELD]: true,
							}),
						)
					}

					continue
				}

				const key = String(operation.document[index.id])
				const body = source(key, operation.document)

				add(
					{
						id: key,
						kind: 'live',
						operation: 'index',
					},
					'index',
					{
						_id: key,
						_index: alias,
						require_alias: true,
					},
					body,
				)

				if (pending) {
					add(
						{
							id: key,
							kind: 'pending',
							operation: 'index',
						},
						'index',
						{
							_id: key,
							_index: pending,
						},
						body,
					)
				}
			}
		}

		const query = new URLSearchParams({
			refresh: this.options.refresh ?? 'false',
		})
		const { body } = await this._transport.request('POST', `/_bulk?${query}`, {
			body: `${lines.join('\n')}\n`,
			index: index.name,
			ndjson: true,
		})
		const failures: BulkFailure[] = []
		let superseded = 0
		let missing = false

		;(
			(body.items ?? []) as Record<
				string,
				{
					_id?: string
					error?: {
						reason?: string
						type?: string
					}
					status?: number
				}
			>[]
		).forEach((item, position) => {
			const result = Object.values(item)[0]
			const entry = entries[position]

			if (!result?.error || !entry) {
				return
			}

			const type = result.error.type ?? 'unknown'

			if (entry.kind === 'load' && result.status === 409) {
				superseded += 1
				return
			}

			// The reindex this write followed is gone (failed and dropped):
			// nothing to keep in step any more.
			if (entry.kind === 'pending' && type === 'index_not_found_exception') {
				return
			}

			if (entry.kind === 'live' && type === 'index_not_found_exception') {
				missing = true
				return
			}

			const reason = result.error.reason

			failures.push({
				id: entry.id,
				operation: entry.operation,
				...(typeof reason === 'string' &&
					reason !== '' && {
						reason,
					}),
				status: Number(result.status),
				type,
			})
		})

		if (missing) {
			throw new SearchIndexMissingError(index.name)
		}

		if (failures.length > 0) {
			throw new SearchBulkError(index.name, failures, operations.length)
		}

		return target
			? {
					superseded,
				}
			: undefined
	}

	private readonly _pendingCache = new Map<
		string,
		{
			at: number
			version: number | undefined
		}
	>()

	/** The pending version as this process last saw it, at most `pendingCacheMilliseconds` old. */
	private async _cachedPending(
		index: AnySearchIndex,
	): Promise<number | undefined> {
		const timeToLiveMilliseconds = this.options.pendingCacheMilliseconds ?? 1000
		const cached = this._pendingCache.get(index.name)
		const now = Date.now()

		if (cached && now - cached.at < timeToLiveMilliseconds) {
			return cached.version
		}

		const version = (await this._pendingVersions(index))[0]

		this._pendingCache.set(index.name, {
			at: Date.now(),
			version,
		})

		return version
	}

	private _hits(body: Json): EngineHit[] {
		return ((body.hits as Json | undefined)?.hits ?? []) as EngineHit[]
	}

	private _total(body: Json): number {
		const total = (body.hits as Json | undefined)?.total as
			| number
			| {
					value?: number
			  }
			| undefined

		return typeof total === 'number' ? total : Number(total?.value ?? 0)
	}

	private _hit(
		index: AnySearchIndex,
		sort: AdapterSearchRequest['sort'],
		hit: EngineHit,
	): AdapterSearchHit {
		const source = hit._source ?? {}
		const shape = (
			index.schema as unknown as {
				shape?: Record<string, unknown>
			}
		).shape
		const score = typeof hit._score === 'number' ? hit._score : 0

		return {
			document: Object.fromEntries(
				index.columns.map((column) => {
					const value = source[column]

					// JSON has no dates: a date column comes back as its ISO text.
					if (typeof value === 'string') {
						const isDateColumn = baseType(shape?.[column]) === 'date'

						if (isDateColumn) {
							return [
								column,
								new Date(value),
							]
						}
					}

					return [
						column,
						value ?? null,
					]
				}),
			),
			id: String(source[KEY_FIELD]),
			score,
			sortValues: fromSortValues(sort, hit.sort ?? [], source, score),
		}
	}

	private _facets(
		index: string,
		fields: readonly string[],
		body: Json,
	): Record<string, FacetBucket[]> {
		const aggregations = (body.aggregations ?? {}) as Record<
			string,
			{
				values?: {
					buckets?: {
						doc_count: number
						key: unknown
						key_as_string?: string
					}[]
				}
			}
		>

		return Object.fromEntries(
			fields.map((field) => [
				field,
				(aggregations[facetName(index, field)]?.values?.buckets ?? []).map(
					(bucket) => ({
						count: bucket.doc_count,
						value: bucket.key_as_string ?? String(bucket.key),
					}),
				),
			]),
		)
	}

	private async _createIndex(
		index: AnySearchIndex,
		version: number,
	): Promise<void> {
		await this._transport.request(
			'PUT',
			`/${encodeURIComponent(this.physical(index, version))}`,
			{
				body: indexMapping(index),
				index: index.name,
			},
		)
	}

	private async _aliased(
		index: AnySearchIndex,
		alias = this.alias(index),
	): Promise<string[]> {
		const { body, status } = await this._transport.request(
			'GET',
			`/_alias/${encodeURIComponent(alias)}`,
			{
				allow: [
					404,
				],
				index: index.name,
			},
		)

		return status === 404
			? []
			: Object.keys(body).filter(
					(name) => name !== 'error' && name !== 'status',
				)
	}

	private _versionOf(index: AnySearchIndex, name: string): number | undefined {
		const prefix = `${this.alias(index)}-v`

		const isVersionOfIndex = name.startsWith(prefix)

		if (!isVersionOfIndex) {
			return undefined
		}

		const version = Number(name.slice(prefix.length))
		const isWholeNumber = Number.isInteger(version)

		return isWholeNumber && version > 0 ? version : undefined
	}

	private async _currentVersion(
		index: AnySearchIndex,
	): Promise<number | undefined> {
		const versions = (await this._aliased(index))
			.map((name) => this._versionOf(index, name))
			.filter((version): version is number => version !== undefined)

		return versions.length > 0 ? Math.max(...versions) : undefined
	}

	private async _listVersions(index: AnySearchIndex): Promise<number[]> {
		const { body } = await this._transport.request(
			'GET',
			`/_cat/indices/${encodeURIComponent(`${this.alias(index)}-v*`)}?format=json&h=index`,
			{
				allow: [
					404,
				],
				index: index.name,
			},
		)
		const isRowList = Array.isArray(body)
		const rows = isRowList
			? (body as {
					index: string
				}[])
			: []

		return rows
			.map((row) => this._versionOf(index, row.index))
			.filter((version): version is number => version !== undefined)
			.sort((left, right) => left - right)
	}

	private async _swapAlias(
		index: AnySearchIndex,
		version: number,
	): Promise<void> {
		const target = this.physical(index, version)

		// What was loaded becomes searchable before anyone reads it.
		await this._transport.request(
			'POST',
			`/${encodeURIComponent(target)}/_refresh`,
			{
				index: index.name,
			},
		)

		const alias = this.alias(index)
		const pendingAlias = this.pendingAlias(index)
		const pending = await this._aliased(index, pendingAlias)

		// One request: the alias moves and the pending mark goes together.
		await this._transport.request('POST', '/_aliases', {
			body: {
				actions: [
					...pending.map((name) => ({
						remove: {
							alias: pendingAlias,
							index: name,
						},
					})),
					...(await this._aliased(index))
						.filter((name) => name !== target)
						.map((name) => ({
							remove: {
								alias,
								index: name,
							},
						})),
					{
						add: {
							alias,
							index: target,
						},
					},
				],
			},
			index: index.name,
		})
	}

	/** Versions the pending alias points at (one, unless two reindexes raced). */
	private async _pendingVersions(index: AnySearchIndex): Promise<number[]> {
		return (await this._aliased(index, this.pendingAlias(index)))
			.map((name) => this._versionOf(index, name))
			.filter((version): version is number => version !== undefined)
			.sort((left, right) => left - right)
	}

	private async _markPending(
		index: AnySearchIndex,
		version: number,
	): Promise<void> {
		const others = (await this._pendingVersions(index)).filter(
			(each) => each !== version,
		)

		if (others.length > 0) {
			throw new SearchReindexInProgressError(index.name, others[0])
		}

		await this._aliasAction(index, 'add', version)

		// Two reindexes that checked at the same time both added a mark: the
		// later version backs off, so exactly one proceeds.
		const raced = (await this._pendingVersions(index)).filter(
			(each) => each !== version,
		)

		const lostTheRace = raced.some((each) => each < version)

		if (lostTheRace) {
			await this._aliasAction(index, 'remove', version)

			throw new SearchReindexInProgressError(index.name, raced[0])
		}

		this._pendingCache.delete(index.name)

		// Every writer re-reads the mark within `pendingCacheMilliseconds`; the load
		// starts only once they all write to the new version too.
		await new Promise((resolve) =>
			setTimeout(resolve, this.options.pendingCacheMilliseconds ?? 1000),
		)
	}

	private async _clearPending(
		index: AnySearchIndex,
		version?: number,
	): Promise<void> {
		for (const held of await this._pendingVersions(index)) {
			if (version === undefined || held === version) {
				await this._aliasAction(index, 'remove', held)
			}
		}

		this._pendingCache.delete(index.name)
	}

	private async _aliasAction(
		index: AnySearchIndex,
		action: 'add' | 'remove',
		version: number,
	): Promise<void> {
		await this._transport.request('POST', '/_aliases', {
			// Removing what a failed reindex already dropped is fine.
			allow: [
				404,
			],
			body: {
				actions: [
					{
						[action]: {
							alias: this.pendingAlias(index),
							index: this.physical(index, version),
						},
					},
				],
			},
			index: index.name,
		})
	}

	/** Refresh, then delete every tombstone in `version`. */
	private async _purgeTombstones(
		index: AnySearchIndex,
		version: number,
	): Promise<void> {
		const target = encodeURIComponent(this.physical(index, version))

		await this._transport.request('POST', `/${target}/_refresh`, {
			index: index.name,
		})
		await this._transport.request(
			'POST',
			`/${target}/_delete_by_query?refresh=true&conflicts=proceed`,
			{
				body: {
					query: {
						term: {
							[TOMBSTONE_FIELD]: true,
						},
					},
				},
				index: index.name,
			},
		)
	}

	private async _dropIndex(
		index: AnySearchIndex,
		version: number,
	): Promise<void> {
		await this._transport.request(
			'DELETE',
			`/${encodeURIComponent(this.physical(index, version))}`,
			{
				allow: [
					404,
				],
				index: index.name,
			},
		)
	}
}
