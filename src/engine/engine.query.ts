import type {
	AdapterFilter,
	AdapterMatch,
	AdapterSearchManyRequest,
	AdapterSearchRequest,
	SortKey,
} from '@/search.adapter.interface.js'
import { SCORE_FIELD } from '@/search.constants.js'
import type { AnySearchIndex } from '@/search.types.js'

import {
	boostedFields,
	FUZZY_SUBFIELD,
	INDEX_FIELD,
	KEY_FIELD,
	TOMBSTONE_FIELD,
} from '@/engine/engine.mapping.js'
import { PORTUGUESE_STOPWORDS } from '@/memory/portuguese.stopwords.js'
import type { QueryNode } from '@/text/websearch.js'

/**
 * The translation from an adapter request to an OpenSearch / Elasticsearch
 * search body, shared by both engines: they speak the same query DSL for
 * everything used here (bool, multi_match, script_score, post_filter,
 * filter + terms aggregations, search_after). Pure — request in, JSON out —
 * so every rule is checked against golden bodies without an engine.
 */

type Json = Record<string, unknown>

/** Relevance of a full-text match: `1 + s / (1 + s)`, always above 1. */
export const EXACT_SCORE = '1 + _score / (1 + _score)'

/** Relevance of a typo-only match: `s / (1 + s)`, always below 1. */
export const FUZZY_SCORE = '_score / (1 + _score)'

function isStopword(word: string, index: AnySearchIndex): boolean {
	if (index.language !== 'pt-br') {
		return false
	}

	return PORTUGUESE_STOPWORDS.has(word)
}

/**
 * The parsed term as a bool query. A stopword operand is dropped the way
 * PostgreSQL cleans a tsquery — an AND or OR loses it, a NOT of it is
 * nothing — so `camiseta de algodão` still requires both words.
 */
export function termQuery(
	node: QueryNode,
	index: AnySearchIndex,
): Json | undefined {
	const fields = boostedFields(index)

	switch (node.kind) {
		case 'term': {
			const isDropped = isStopword(node.word, index)

			return isDropped
				? undefined
				: {
						multi_match: {
							fields,
							operator: 'and',
							query: node.word,
							type: 'best_fields',
						},
					}
		}
		case 'phrase': {
			const isOnlyStopwords = node.words.every((word) =>
				isStopword(word, index),
			)

			return isOnlyStopwords
				? undefined
				: {
						multi_match: {
							fields,
							query: node.words.join(' '),
							type: 'phrase',
						},
					}
		}
		case 'not': {
			const child = termQuery(node.child, index)

			return (
				child && {
					bool: {
						must_not: [
							child,
						],
					},
				}
			)
		}
		default: {
			const children = node.children
				.map((child) => termQuery(child, index))
				.filter((child): child is Json => child !== undefined)

			if (children.length <= 1) {
				return children[0]
			}

			return node.kind === 'and'
				? {
						bool: {
							must: children,
						},
					}
				: {
						bool: {
							minimum_should_match: 1,
							should: children,
						},
					}
		}
	}
}

/**
 * The term with its typo fallback, scored like the PostgreSQL adapter: a
 * full-text match scores in (1, 2), a typo-only match (`fuzziness: AUTO`
 * on the unstemmed `fuzzy` subfield, never a full-text match) in (0, 1). Every full-text match outranks every
 * typo match, and the score is bounded, so indexes merge by it.
 */
export function matchQuery(match: AdapterMatch, index: AnySearchIndex): Json {
	const exact = termQuery(match.query, index)
	const clauses: Json[] = []

	if (exact) {
		clauses.push({
			script_score: {
				query: exact,
				script: {
					source: EXACT_SCORE,
				},
			},
		})
	}

	if (match.fuzzy) {
		clauses.push({
			script_score: {
				query: {
					bool: {
						must: [
							{
								multi_match: {
									fields: boostedFields(index, FUZZY_SUBFIELD),
									fuzziness: 'AUTO',
									operator: 'and',
									query: match.fuzzy.term,
								},
							},
						],
						...(exact
							? {
									must_not: [
										exact,
									],
								}
							: {}),
					},
				},
				script: {
					source: FUZZY_SCORE,
				},
			},
		})
	}

	return clauses.length === 0
		? {
				match_none: {},
			}
		: {
				bool: {
					minimum_should_match: 1,
					should: clauses,
				},
			}
}

/**
 * Each bound of a range filter and the word the engine's `range` query
 * spells it with: `gt`, `gte`, `lt` and `lte` are OpenSearch's vocabulary,
 * translated here and nowhere else.
 */
const ENGINE_RANGE_KEYS = [
	[
		'greaterThan',
		'gt',
	],
	[
		'greaterThanOrEqual',
		'gte',
	],
	[
		'lessThan',
		'lt',
	],
	[
		'lessThanOrEqual',
		'lte',
	],
] as const

/** One resolved filter as a filter clause. */
export function filterClause(filter: AdapterFilter): Json {
	const value = (bound: Date | number | undefined) =>
		bound instanceof Date ? bound.toISOString() : bound

	switch (filter.operator) {
		case 'in':
			return {
				terms: {
					[filter.field]: filter.values,
				},
			}
		// A document without a value is not one of the excluded values.
		case 'not_in':
			return {
				bool: {
					must_not: [
						{
							terms: {
								[filter.field]: filter.values,
							},
						},
					],
				},
			}
		case 'empty':
			return {
				bool: {
					must_not: [
						{
							exists: {
								field: filter.field,
							},
						},
					],
				},
			}
		case 'present':
			return {
				exists: {
					field: filter.field,
				},
			}
		case 'equal':
			return {
				term: {
					[filter.field]: filter.value,
				},
			}
		default:
			return {
				range: {
					[filter.field]: Object.fromEntries(
						ENGINE_RANGE_KEYS.filter(
							([bound]) => filter[bound] !== undefined,
						).map(([bound, engineKey]) => [
							engineKey,
							value(filter[bound]),
						]),
					),
				},
			}
	}
}

/** Tenant, index name and term: what decides relevance and facets. */
function scopeQuery(
	request: Pick<AdapterSearchRequest, 'index' | 'match' | 'tenant'>,
	withIndex: boolean,
): Json {
	return {
		bool: {
			filter: [
				...(withIndex
					? [
							{
								term: {
									[INDEX_FIELD]: request.index.name,
								},
							},
						]
					: []),
				{
					term: {
						[request.index.tenant]: request.tenant,
					},
				},
			],
			...(request.match
				? {
						must: [
							matchQuery(request.match, request.index),
						],
					}
				: {}),
			// A tombstone a delete left during a reindex is never a hit, a total
			// or a facet — even one written after the purge.
			must_not: [
				{
					term: {
						[TOMBSTONE_FIELD]: true,
					},
				},
			],
		},
	}
}

function filtersQuery(filters: readonly AdapterFilter[]): Json | undefined {
	return filters.length === 0
		? undefined
		: {
				bool: {
					filter: filters.map(filterClause),
				},
			}
}

/** The aggregation name of a facet. */
export function facetName(index: string, field: string): string {
	return `facet:${index}:${field}`
}

/**
 * Disjunctive facets: one `filter` aggregation per field holding every
 * filter but the field's own, around a `terms` aggregation. The query (tenant
 * and term) already scopes the aggregations; the filters reach the hits
 * through `post_filter`, so they never narrow a facet they do not name.
 */
function facetAggregations(
	request: Pick<AdapterSearchRequest, 'facets' | 'filters' | 'index'>,
	facetLimit: number,
	withIndex: boolean,
): Json {
	return Object.fromEntries(
		request.facets.map((field) => [
			facetName(request.index.name, field),
			{
				aggs: {
					values: {
						terms: {
							field,
							order: [
								{
									_count: 'desc',
								},
								{
									_key: 'asc',
								},
							],
							size: facetLimit,
						},
					},
				},
				filter: {
					bool: {
						filter: [
							...(withIndex
								? [
										{
											term: {
												[INDEX_FIELD]: request.index.name,
											},
										},
									]
								: []),
							...request.filters
								.filter((filter) => filter.field !== field)
								.map(filterClause),
						],
					},
				},
			},
		]),
	)
}

/** The engine field a sort key reads. */
function sortField(key: SortKey): string {
	if (key.kind === 'score') {
		return '_score'
	}

	return key.kind === 'id' ? KEY_FIELD : key.field
}

/**
 * The sort, read forward or backwards. NULLs (`missing`) come last reading
 * forward and first reading back, the mirror the cursor needs.
 */
export function sortClauses(
	sort: readonly SortKey[],
	reverse: boolean,
): Json[] {
	return sort.map((key) => {
		const order = (key.direction === 'asc') !== reverse ? 'asc' : 'desc'

		if (key.kind === 'score' || key.kind === 'id') {
			return {
				[sortField(key)]: {
					order,
				},
			}
		}

		return {
			[sortField(key)]: {
				missing: reverse ? '_first' : '_last',
				order,
			},
		}
	})
}

/**
 * The value an engine sorts a missing field by: the type's maximum on an
 * ascending key (missing last), its minimum on a descending one. `search_after` has to send it back
 * for a boundary that had no value.
 */
function missingSentinel(kind: SortKey['kind'], ascending: boolean): unknown {
	// Read backwards both the order and `missing` flip, so the sentinel
	// depends on the key's own direction only.
	const high = ascending

	switch (kind) {
		case 'number':
			return high ? 'Infinity' : '-Infinity'
		case 'date':
			return high ? '9223372036854775807' : '-9223372036854775808'
		case 'boolean':
			return high ? 2147483647 : -2147483648
		default:
			return null
	}
}

/** A cursor value (the core's form) as `search_after` takes it. */
export function toSearchAfter(
	sort: readonly SortKey[],
	values: readonly unknown[],
): unknown[] {
	return sort.map((key, position) => {
		const value = values[position]

		if (value === null || value === undefined) {
			return missingSentinel(key.kind, key.direction === 'asc')
		}

		switch (key.kind) {
			case 'date':
				return Date.parse(value as string)
			case 'boolean':
				return value ? 1 : 0
			default:
				return value
		}
	})
}

/**
 * A hit's sort values in the core's form: NULL for a field the document
 * lacks (whatever sentinel the engine sorted it by), dates as ISO text,
 * booleans as booleans.
 */
export function fromSortValues(
	sort: readonly SortKey[],
	raw: readonly unknown[],
	source: Json,
	score: number,
): unknown[] {
	return sort.map((key, position) => {
		if (key.kind === 'score') {
			return score
		}
		if (key.kind === 'id') {
			return String(source[KEY_FIELD])
		}

		const own = source[key.field]

		if (own === null || own === undefined) {
			return null
		}

		const value = raw[position]

		switch (key.kind) {
			case 'date':
				return new Date(Number(value)).toISOString()
			case 'boolean':
				return value === 1 || value === true
			case 'number':
				return Number(value)
			default:
				return String(value)
		}
	})
}

/** The body of a single-index search. */
export function searchBody(request: AdapterSearchRequest): Json {
	if (
		request.after &&
		(request.after.inclusive ||
			request.after.values.length !== request.sort.length)
	) {
		throw new Error(
			'[nestjs-search] an engine resumes only strictly after a full boundary',
		)
	}

	const post = filtersQuery(request.filters)
	const aggs = facetAggregations(request, request.facetLimit, false)

	return {
		_source: true,
		...(request.facets.length > 0
			? {
					aggs,
				}
			: {}),
		from: request.offset,
		...(post
			? {
					post_filter: post,
				}
			: {}),
		query: scopeQuery(request, false),
		...(request.after
			? {
					search_after: toSearchAfter(request.sort, request.after.values),
				}
			: {}),
		size: request.limit,
		sort: sortClauses(request.sort, request.reverse),
		track_total_hits: request.total,
	}
}

/** The order of a multi-index search: score, index name, key. */
export const MANY_SORT: SortKey[] = [
	{
		direction: 'desc',
		field: SCORE_FIELD,
		kind: 'score',
	},
	{
		direction: 'asc',
		field: INDEX_FIELD,
		kind: 'keyword',
	},
	{
		direction: 'asc',
		field: KEY_FIELD,
		kind: 'id',
	},
]

/**
 * The body of one request over several indexes: each index keeps its own
 * tenant, term, filters and facets inside a clause scoped by its name, and
 * the hits come in one order — score, then index, then key.
 */
export function searchManyBody(request: AdapterSearchManyRequest): Json {
	const posts = request.requests.map((part) => ({
		bool: {
			filter: [
				{
					term: {
						[INDEX_FIELD]: part.index.name,
					},
				},
				...part.filters.map(filterClause),
			],
		},
	}))
	const aggs = Object.assign(
		{},
		...request.requests.map((part) =>
			facetAggregations(part, request.facetLimit, true),
		),
	)

	const hasAggregations = Object.keys(aggs).length > 0

	return {
		_source: true,
		...(hasAggregations
			? {
					aggs,
				}
			: {}),
		from: request.offset,
		post_filter: {
			bool: {
				minimum_should_match: 1,
				should: posts,
			},
		},
		query: {
			bool: {
				minimum_should_match: 1,
				should: request.requests.map((part) => scopeQuery(part, true)),
			},
		},
		...(request.after
			? {
					search_after: request.after,
				}
			: {}),
		size: request.limit,
		sort: [
			{
				_score: {
					order: request.reverse ? 'asc' : 'desc',
				},
			},
			{
				[INDEX_FIELD]: {
					order: request.reverse ? 'desc' : 'asc',
				},
			},
			{
				[KEY_FIELD]: {
					order: request.reverse ? 'desc' : 'asc',
				},
			},
		],
		track_total_hits: request.total,
	}
}
