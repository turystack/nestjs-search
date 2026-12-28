import type {
	AnySearchIndex,
	FacetBucket,
	SearchWrite,
} from '@/search.types.js'

import type { QueryNode } from '@/text/websearch.js'

/**
 * The contract every engine implements. The service does everything that is
 * the same on every engine — validation, tenant, date resolution, cursors,
 * page meta, merging several indexes — and hands the adapter a request that
 * is already checked and resolved. An adapter only translates it.
 *
 * To add an engine, implement this interface and register a factory for it
 * in `SearchModule`. The contract suite (`search.contract.test.ts`) is the
 * definition of done: the same fixtures and queries must give the same
 * documents, totals, filters, field order, pages and facets.
 */
export interface SearchAdapter {
	/** The name spans and errors carry: `postgres`, `memory`, `opensearch`… */
	readonly name: string

	/**
	 * Versioned physical indexes behind an alias, for `SearchService.reindex`.
	 * Absent on an engine whose index is the source itself (PostgreSQL).
	 */
	readonly lifecycle?: SearchIndexLifecycle

	/** Releases what the adapter opened. Called once, on shutdown. */
	close?(): Promise<void>

	/** One page of one index. */
	search(request: AdapterSearchRequest): Promise<AdapterSearchResult>

	/**
	 * One page over several indexes in one engine request, ordered by
	 * `(score desc, index asc, key asc)`. Optional: without it the service
	 * queries each index and merges.
	 */
	searchMany?(
		request: AdapterSearchManyRequest,
	): Promise<AdapterSearchManyResult>

	/**
	 * Applies writes, in order. Documents are already validated against the
	 * index schema and carry their tenant. `target.version` writes to that
	 * physical version instead of the live one — how a reindex loads the next
	 * version before the swap. An engine whose index follows the source by
	 * itself (PostgreSQL's generated column) does nothing.
	 */
	write(
		index: AnySearchIndex,
		operations: readonly SearchWrite<Record<string, unknown>>[],
		target?: WriteTarget,
	): Promise<WriteResult | undefined>
}

/**
 * Where a write goes. Without a target, a write is live: the alias, plus the
 * version a running reindex is loading (an upsert lands there too, a delete
 * leaves a tombstone), so the swap keeps it. With a target, it is the reindex
 * LOAD into that version: create-only, so a document a live write already
 * put there (or a tombstone) wins over the source's older copy.
 */
export type WriteTarget = {
	load: true
	version: number
}

export type WriteResult = {
	/** Load documents not written because a live write got there first. */
	superseded: number
}

/**
 * Physical versions of an index (`<name>-v<n>`) behind one alias (`<name>`).
 * A mapping change never edits the live index: the next version is created,
 * loaded, and the alias swapped to it atomically.
 */
export interface SearchIndexLifecycle {
	/** Creates `<name>-v<version>` with the index's mapping. */
	createIndex(index: AnySearchIndex, version: number): Promise<void>
	/** The version the alias points at, or `undefined` before the first. */
	currentVersion(index: AnySearchIndex): Promise<number | undefined>
	/** Deletes `<name>-v<version>`; a version that is not there is fine. */
	dropIndex(index: AnySearchIndex, version: number): Promise<void>
	/** Every version that exists, aliased or not. */
	listVersions(index: AnySearchIndex): Promise<number[]>
	/**
	 * Points the alias at `version` and away from every other, and drops the
	 * pending mark, atomically.
	 */
	swapAlias(index: AnySearchIndex, version: number): Promise<void>

	/**
	 * Marks `version` as the one a reindex is loading, where every process
	 * sees it (an engine-side alias `<name>-pending`), and waits until every
	 * writer's cached view has caught up. Refuses with
	 * `search.reindex_in_progress` when another version is marked.
	 */
	markPending(index: AnySearchIndex, version: number): Promise<void>
	/** The version marked pending, if a reindex is running. */
	pendingVersion(index: AnySearchIndex): Promise<number | undefined>
	/** Removes the pending mark (all of it when no version is given). */
	clearPending(index: AnySearchIndex, version?: number): Promise<void>
	/** Deletes the tombstones live deletes left in `version`. */
	purgeTombstones(index: AnySearchIndex, version: number): Promise<void>
}

/** `queryMany` in one engine request. */
export type AdapterSearchManyRequest = {
	/** Strictly after `(score, index name, key)`, in the order read. */
	after?: [
		number,
		string,
		string,
	]
	facetLimit: number
	limit: number
	offset: number
	/** One per index: tenant, term, filters and facets of that index. */
	requests: readonly Omit<
		AdapterSearchRequest,
		'after' | 'facetLimit' | 'limit' | 'offset' | 'reverse' | 'sort' | 'total'
	>[]
	reverse: boolean
	total: boolean
}

export type AdapterSearchManyResult = {
	/** Facets by index name, then by field. */
	facets: Record<string, Record<string, FacetBucket[]>>
	hits: (AdapterSearchHit & {
		index: string
	})[]
	total?: number
}

/** What a sort key orders by. */
export type SortKeyKind =
	| 'boolean'
	| 'date'
	| 'id'
	| 'keyword'
	| 'number'
	| 'score'

/**
 * One key of the order a page is read in.
 *
 * `score` is relevance, highest first. `id` is the document key, always last,
 * so the order is total and a cursor never skips or repeats a row. NULLs come
 * last in the order read forward; `keyword` and `id` compare by code point,
 * never by locale, so every engine agrees.
 */
export type SortKey = {
	direction: 'asc' | 'desc'
	/** The field; `_score` for relevance. */
	field: string
	kind: SortKeyKind
}

/** A filter, checked and resolved: dates are instants already. */
export type AdapterFilter =
	| {
			field: string
			operator: 'empty' | 'present'
	  }
	| {
			field: string
			operator: 'equal'
			value: boolean | number
	  }
	| {
			field: string
			operator: 'in' | 'not_in'
			values: string[]
	  }
	| {
			field: string
			greaterThan?: Date | number
			greaterThanOrEqual?: Date | number
			lessThan?: Date | number
			lessThanOrEqual?: Date | number
			operator: 'range'
	  }

/** The term, parsed once for every engine. */
export type AdapterMatch = {
	/**
	 * The typo-tolerant fallback: the words to compare by trigram similarity,
	 * and the similarity a result needs. Absent when the term uses `or` or
	 * `-word`, or when fuzzy matching is off.
	 */
	fuzzy?: {
		term: string
		threshold: number
	}
	/** The parsed term. */
	query: QueryNode
	/** The term as web-search text, for an engine that parses it itself. */
	text: string
}

/**
 * Where a page starts: strictly after (or, `inclusive`, at or after) these
 * values of the leading sort keys, in the order being read. Fewer values than
 * keys compares on that prefix only — how `queryMany` resumes each index from
 * a boundary that belongs to another.
 */
export type SearchBoundary = {
	inclusive: boolean
	values: unknown[]
}

export type AdapterSearchRequest = {
	after?: SearchBoundary
	/**
	 * Facets to count, disjunctively: a field's buckets apply the tenant, the
	 * term and every filter except the one on that field.
	 */
	facetLimit: number
	facets: readonly string[]
	filters: readonly AdapterFilter[]
	index: AnySearchIndex
	limit: number
	match?: AdapterMatch
	offset: number
	/** Read the order backwards (a `previous` cursor). */
	reverse: boolean
	sort: readonly SortKey[]
	tenant: string
	/** Whether to count every match (page mode). */
	total: boolean
}

export type AdapterSearchHit = {
	document: Record<string, unknown>
	id: string
	/**
	 * Relevance. Without a term, `0`. With one: a full-text match scores
	 * `1 + r / (1 + r)` for its rank `r`, a typo-only match scores its word
	 * similarity — so every full-text match outranks every typo match, and
	 * the score is bounded and comparable across indexes.
	 */
	score: number
	/**
	 * The hit's value for each sort key, JSON-safe, in the form this adapter
	 * reads back from a cursor (a date as ISO text, NULL as `null`).
	 */
	sortValues: unknown[]
}

export type AdapterSearchResult = {
	facets: Record<string, FacetBucket[]>
	hits: AdapterSearchHit[]
	total?: number
}
