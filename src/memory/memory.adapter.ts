import { rankWeights, textFields } from '@/define-index.js'
import type {
	AdapterFilter,
	AdapterSearchHit,
	AdapterSearchRequest,
	AdapterSearchResult,
	SearchAdapter,
	SearchIndexLifecycle,
	SortKey,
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

import { analyze } from '@/memory/analyzer.js'
import {
	type DocumentVector,
	matches,
	rankCd,
	toLexemeQuery,
	type WeightIndex,
} from '@/memory/rank.js'
import { wordSimilarity } from '@/memory/trigram.js'

type Stored = {
	document: Record<string, unknown>
	/** A delete's stand-in in a version being reindexed; never matches. */
	tombstone?: true
	/** The text fields joined, what typo matching compares against. */
	text: string
	vector: DocumentVector
}

const WEIGHT_INDEX: Record<string, WeightIndex> = {
	A: 3,
	B: 2,
	C: 1,
	D: 0,
}

function physical(name: string, version: number): string {
	return `${name}-v${version}`
}

function versionOf(name: string, physicalName: string): number | undefined {
	const prefix = `${name}-v`

	const isVersionOfIndex = physicalName.startsWith(prefix)

	if (!isVersionOfIndex) {
		return undefined
	}

	const version = Number(physicalName.slice(prefix.length))
	const isWholeNumber = Number.isInteger(version)

	return isWholeNumber && version > 0 ? version : undefined
}

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0
}

function instant(value: unknown): number {
	return value instanceof Date ? value.getTime() : Date.parse(String(value))
}

/**
 * A key's comparison in the order read forward: its direction, NULLs last
 * whichever the direction.
 */
function compareKey(key: SortKey, left: unknown, right: unknown): number {
	if (left === null || right === null) {
		return left === right ? 0 : left === null ? 1 : -1
	}

	let base: number

	switch (key.kind) {
		case 'score':
		case 'number':
			base = (left as number) - (right as number)
			break
		case 'date':
			base = instant(left) - instant(right)
			break
		case 'boolean':
			base = Number(left) - Number(right)
			break
		default:
			base = compareText(String(left), String(right))
	}

	return key.direction === 'desc' ? -base : base
}

function compareValues(
	sort: readonly SortKey[],
	left: readonly unknown[],
	right: readonly unknown[],
	length = sort.length,
): number {
	for (let index = 0; index < length; index++) {
		const result = compareKey(sort[index] as SortKey, left[index], right[index])

		if (result !== 0) {
			return result
		}
	}

	return 0
}

function sortValue(key: SortKey, hit: Omit<AdapterSearchHit, 'sortValues'>) {
	if (key.kind === 'score') {
		return hit.score
	}
	if (key.kind === 'id') {
		return hit.id
	}

	const value = hit.document[key.field]

	if (value === null || value === undefined) {
		return null
	}

	switch (key.kind) {
		case 'date':
			return new Date(instant(value)).toISOString()
		case 'number':
			return Number(value)
		case 'boolean':
			return Boolean(value)
		default:
			return String(value)
	}
}

function passes(value: unknown, filter: AdapterFilter): boolean {
	const absent = value === null || value === undefined

	switch (filter.operator) {
		case 'empty':
			return absent
		case 'present':
			return !absent
		case 'in': {
			if (absent) {
				return false
			}

			const isListed = filter.values.includes(String(value))

			return isListed
		}
		case 'not_in': {
			if (absent) {
				return true
			}

			const isListed = filter.values.includes(String(value))

			return !isListed
		}
		case 'equal':
			return !absent && value === filter.value
		default: {
			if (absent) {
				return false
			}

			const of = (bound: Date | number) =>
				bound instanceof Date ? bound.getTime() : bound
			const current = value instanceof Date ? value.getTime() : Number(value)

			return (
				(filter.greaterThan === undefined ||
					current > of(filter.greaterThan)) &&
				(filter.greaterThanOrEqual === undefined ||
					current >= of(filter.greaterThanOrEqual)) &&
				(filter.lessThan === undefined || current < of(filter.lessThan)) &&
				(filter.lessThanOrEqual === undefined ||
					current <= of(filter.lessThanOrEqual))
			)
		}
	}
}

/**
 * The in-memory engine, for unit tests: the PostgreSQL adapter's semantics
 * without a database. Same contract — tenant, filters, order, cursors,
 * facets — and the same linguistics: unaccent, Portuguese stopwords and the
 * Snowball stemmer, `ts_rank_cd` ranking and pg_trgm word similarity, all
 * ported, so a fixture ranks the same on both. Documents live in the
 * process; nothing persists.
 */
export class MemorySearchAdapter implements SearchAdapter {
	readonly name = 'memory'

	/** Physical versions, `<name>-v<n>` → documents by key. */
	private readonly _store = new Map<string, Map<string, Stored>>()
	/** Alias → the version it points at. */
	private readonly _aliases = new Map<string, number>()
	/** Index → the version a running reindex is loading. */
	private readonly _pending = new Map<string, number>()

	/**
	 * Versions behind an alias, like the external engines, so a reindex runs
	 * the same steps here — pending mark, dual live writes, tombstones. An
	 * index is created by its first reindex; a write before it is
	 * `search.index_missing`, as on an engine.
	 */
	readonly lifecycle: SearchIndexLifecycle = {
		clearPending: async (index, version) => {
			const pendingVersion = this._pending.get(index.name)

			if (version === undefined || pendingVersion === version) {
				this._pending.delete(index.name)
			}
		},
		createIndex: async (index, version) => {
			const name = physical(index.name, version)

			const exists = this._store.has(name)

			if (exists) {
				throw new Error(`[MemorySearchAdapter] "${name}" already exists`)
			}

			this._store.set(name, new Map())
		},
		currentVersion: async (index) => this._aliases.get(index.name),
		dropIndex: async (index, version) => {
			this._store.delete(physical(index.name, version))
		},
		listVersions: async (index) =>
			[
				...this._store.keys(),
			]
				.map((name) => versionOf(index.name, name))
				.filter((version): version is number => version !== undefined)
				.sort((left, right) => left - right),
		markPending: async (index, version) => {
			const running = this._pending.get(index.name)

			if (running !== undefined && running !== version) {
				throw new SearchReindexInProgressError(index.name, running)
			}

			this._pending.set(index.name, version)
		},
		pendingVersion: async (index) => this._pending.get(index.name),
		purgeTombstones: async (index, version) => {
			const documents = this._store.get(physical(index.name, version))

			for (const [id, stored] of documents ?? []) {
				if (stored.tombstone) {
					documents?.delete(id)
				}
			}
		},
		swapAlias: async (index, version) => {
			const exists = this._store.has(physical(index.name, version))

			if (!exists) {
				throw new Error(
					`[MemorySearchAdapter] "${physical(index.name, version)}" does not exist`,
				)
			}

			this._aliases.set(index.name, version)

			const pendingVersion = this._pending.get(index.name)

			if (pendingVersion === version) {
				this._pending.delete(index.name)
			}
		},
	}

	async write(
		index: AnySearchIndex,
		operations: readonly SearchWrite<Record<string, unknown>>[],
		target?: WriteTarget,
	): Promise<WriteResult | undefined> {
		if (target) {
			return this._load(index, operations, target.version)
		}

		const version = this._aliases.get(index.name)
		const live =
			version === undefined
				? undefined
				: this._store.get(physical(index.name, version))

		if (!live) {
			throw new SearchIndexMissingError(index.name)
		}

		const pendingVersion = this._pending.get(index.name)
		const pending =
			pendingVersion === undefined || pendingVersion === version
				? undefined
				: this._store.get(physical(index.name, pendingVersion))

		for (const operation of operations) {
			if (operation.operation === 'remove') {
				live.delete(operation.id)
				// The load must not bring it back: leave a tombstone it cannot
				// overwrite.
				pending?.set(operation.id, {
					document: {},
					text: '',
					tombstone: true,
					vector: new Map(),
				})
				continue
			}

			const document = structuredClone(operation.document)
			const key = String(document[index.id])

			live.set(key, this._stored(index, document))
			pending?.set(key, this._stored(index, structuredClone(document)))
		}

		return undefined
	}

	/** The reindex load: create-only, a live write's copy or tombstone wins. */
	private _load(
		index: AnySearchIndex,
		operations: readonly SearchWrite<Record<string, unknown>>[],
		version: number,
	): WriteResult {
		const documents = this._store.get(physical(index.name, version))

		if (!documents) {
			throw new Error(
				`[MemorySearchAdapter] "${physical(index.name, version)}" does not exist`,
			)
		}

		let superseded = 0

		for (const operation of operations) {
			if (operation.operation === 'remove') {
				continue
			}

			const document = structuredClone(operation.document)
			const key = String(document[index.id])

			const alreadyWritten = documents.has(key)

			if (alreadyWritten) {
				superseded += 1
				continue
			}

			documents.set(key, this._stored(index, document))
		}

		return {
			superseded,
		}
	}

	private _live(index: AnySearchIndex): Map<string, Stored> | undefined {
		const version = this._aliases.get(index.name)

		return version === undefined
			? undefined
			: this._store.get(physical(index.name, version))
	}

	async search(request: AdapterSearchRequest): Promise<AdapterSearchResult> {
		const { index, match } = request
		const { weights } = rankWeights(index)
		const query = match ? toLexemeQuery(match.query, index.language) : undefined
		const scoped: Omit<AdapterSearchHit, 'sortValues'>[] = []

		for (const [id, stored] of this._live(index) ?? []) {
			if (stored.tombstone) {
				continue
			}

			if (stored.document[index.tenant] !== request.tenant) {
				continue
			}

			let score = 0

			if (match) {
				let isFullTextMatch = false

				if (query) {
					isFullTextMatch = matches(stored.vector, query)
				}

				if (query && isFullTextMatch) {
					const rank = rankCd(stored.vector, query, weights)

					score = 1 + rank / (1 + rank)
				} else if (match.fuzzy) {
					const similarity = wordSimilarity(match.fuzzy.term, stored.text)

					if (similarity < match.fuzzy.threshold) {
						continue
					}

					score = similarity
				} else {
					continue
				}
			}

			scoped.push({
				document: stored.document,
				id,
				score,
			})
		}

		const direction = request.reverse ? -1 : 1
		const matched = scoped
			.filter((hit) =>
				request.filters.every((filter) =>
					passes(hit.document[filter.field], filter),
				),
			)
			.map(
				(hit): AdapterSearchHit => ({
					...hit,
					document: structuredClone(hit.document),
					sortValues: request.sort.map((key) => sortValue(key, hit)),
				}),
			)
		const after = request.after
		const hits = matched
			.filter((hit) => {
				if (!after) {
					return true
				}

				const order =
					direction *
					compareValues(
						request.sort,
						hit.sortValues,
						after.values,
						after.values.length,
					)

				return order > 0 || (after.inclusive && order === 0)
			})
			.sort(
				(left, right) =>
					direction *
					compareValues(request.sort, left.sortValues, right.sortValues),
			)
			.slice(request.offset, request.offset + request.limit)

		return {
			facets: this._facets(request, scoped),
			hits,
			...(request.total
				? {
						total: matched.length,
					}
				: {}),
		}
	}

	private _facets(
		request: AdapterSearchRequest,
		scoped: Omit<AdapterSearchHit, 'sortValues'>[],
	): Record<string, FacetBucket[]> {
		return Object.fromEntries(
			request.facets.map((field) => {
				const counts = new Map<string, number>()
				// Disjunctive: every filter but the one on this field.
				const others = request.filters.filter(
					(filter) => filter.field !== field,
				)

				for (const hit of scoped) {
					const passesOtherFilters = others.every((filter) =>
						passes(hit.document[filter.field], filter),
					)

					if (!passesOtherFilters) {
						continue
					}

					const value = hit.document[field]

					if (value !== null && value !== undefined) {
						counts.set(String(value), (counts.get(String(value)) ?? 0) + 1)
					}
				}

				return [
					field,
					[
						...counts,
					]
						.map(([value, count]) => ({
							count,
							value,
						}))
						.sort((left, right) => {
							const countOrder = right.count - left.count

							if (countOrder !== 0) {
								return countOrder
							}

							return compareText(left.value, right.value)
						})
						.slice(0, request.facetLimit),
				]
			}),
		)
	}

	private _stored(
		index: AnySearchIndex,
		document: Record<string, unknown>,
	): Stored {
		const { classes } = rankWeights(index)
		const vector: DocumentVector = new Map()
		const texts: string[] = []
		let offset = 0

		for (const field of textFields(index)) {
			const raw = document[field]
			const text = raw === null || raw === undefined ? '' : String(raw)
			const weight = WEIGHT_INDEX[classes[field] as string] as WeightIndex
			let last = 0

			texts.push(text)

			for (const token of analyze(text, index.language)) {
				const position = token.position + offset
				const positions = vector.get(token.lexeme) ?? []

				positions.push({
					position,
					weight,
				})
				vector.set(token.lexeme, positions)
				last = position
			}

			// `a || b` shifts b's positions by a's highest position.
			offset = Math.max(offset, last)
		}

		return {
			document,
			text: texts.join(' '),
			vector,
		}
	}
}

/** The in-memory adapter, for unit tests and local runs. */
export function createMemorySearchAdapter(): MemorySearchAdapter {
	return new MemorySearchAdapter()
}
