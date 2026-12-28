import type { DateRange, Pagination } from '@turystack/query-dsl'
import { resolveDateRange } from '@turystack/query-dsl'

import { textFields } from '@/define-index.js'
import type {
	AdapterFilter,
	AdapterMatch,
	SortKey,
} from '@/search.adapter.interface.js'
import {
	DEFAULT_FACET_LIMIT,
	DEFAULT_FUZZY_THRESHOLD,
	DEFAULT_MAX_LIMIT,
	SCORE_FIELD,
} from '@/search.constants.js'
import { SearchInvalidQueryError } from '@/search.errors.js'
import type {
	AnySearchIndex,
	SearchField,
	SearchFuzzyOptions,
	SearchTerm,
} from '@/search.types.js'

import { parseWebsearch } from '@/text/websearch.js'

/**
 * Turning a query into what an adapter receives: every check that is the same
 * on every engine, made once, here. What leaves this file is valid for the
 * index — fields declared, values of the right shape, dates resolved.
 */

/** Longest term accepted, after trimming. */
export const MAX_TERM_LENGTH = 256

/** Most buckets per facet a query may ask for. */
export const MAX_FACET_LIMIT = 100

const DEFAULT_PAGINATION: Pagination = {
	limit: 10,
	mode: 'page',
	page: 1,
}

type Bounds = {
	greaterThan?: unknown
	greaterThanOrEqual?: unknown
	lessThan?: unknown
	lessThanOrEqual?: unknown
}

const BOUND_KEYS = [
	'greaterThan',
	'greaterThanOrEqual',
	'lessThan',
	'lessThanOrEqual',
] as const

/**
 * The declared field a request names, by own property only. A request is
 * the caller's text: `constructor`, `toString` or `__proto__` must name
 * nothing, never an inherited member that passes for a field.
 */
export function declaredField(
	index: AnySearchIndex,
	field: unknown,
): SearchField | undefined {
	if (typeof field !== 'string') {
		return undefined
	}

	const isDeclared = Object.hasOwn(index.fields, field)

	return isDeclared ? index.fields[field] : undefined
}

function isObject(value: unknown): value is Record<string, unknown> {
	const isArray = Array.isArray(value)

	return typeof value === 'object' && value !== null && !isArray
}

function isPresence(value: Record<string, unknown>): boolean {
	return value.operator === 'empty' || value.operator === 'present'
}

function keywordFilter(
	index: AnySearchIndex,
	field: string,
	value: unknown,
): AdapterFilter {
	const isFilterObject = isObject(value)

	if (isFilterObject) {
		const isPresenceFilter = isPresence(value)

		if (isPresenceFilter) {
			return {
				field,
				operator: value.operator as 'empty' | 'present',
			}
		}

		const valuesAreList = Array.isArray(value.values)

		if (
			(value.operator === 'in' || value.operator === 'not_in') &&
			valuesAreList &&
			(value.values as unknown[]).length > 0
		) {
			const valuesAreStrings = (value.values as unknown[]).every(
				(item) => typeof item === 'string',
			)

			if (valuesAreStrings) {
				return {
					field,
					operator: value.operator,
					values: [
						...new Set(value.values as string[]),
					],
				}
			}
		}
	}

	throw new SearchInvalidQueryError(
		index.name,
		`filter "${field}" is a keyword field and takes a query-dsl List`,
	)
}

function numberFilter(
	index: AnySearchIndex,
	field: string,
	value: unknown,
): AdapterFilter {
	const isNumber = (item: unknown) => {
		const isFiniteNumber = Number.isFinite(item)

		return typeof item === 'number' && isFiniteNumber
	}

	const isFilterObject = isObject(value)

	if (isFilterObject) {
		const isPresenceFilter = isPresence(value)

		if (isPresenceFilter) {
			return {
				field,
				operator: value.operator as 'empty' | 'present',
			}
		}

		if (value.operator === 'equal') {
			const isNumericValue = isNumber(value.value)

			if (isNumericValue) {
				return {
					field,
					operator: 'equal',
					value: value.value as number,
				}
			}
		}

		const bounds = BOUND_KEYS.filter((key) => value[key] !== undefined)

		if (value.operator === 'range' && bounds.length > 0) {
			const boundsAreNumbers = bounds.every((key) => isNumber(value[key]))

			if (boundsAreNumbers) {
				return {
					field,
					operator: 'range',
					...Object.fromEntries(
						bounds.map((key) => [
							key,
							value[key],
						]),
					),
				}
			}
		}
	}

	throw new SearchInvalidQueryError(
		index.name,
		`filter "${field}" is a number field and takes a query-dsl Range`,
	)
}

function isDateValue(value: unknown): boolean {
	const isValueObject = isObject(value)

	if (!isValueObject) {
		return false
	}

	return (
		value.kind === 'date' ||
		value.kind === 'instant' ||
		value.kind === 'relative'
	)
}

function dateFilter(
	index: AnySearchIndex,
	field: string,
	value: unknown,
	context: {
		now: Date
		timeZone: string
	},
): AdapterFilter {
	const refuse = () =>
		new SearchInvalidQueryError(
			index.name,
			`filter "${field}" is a date field and takes a query-dsl DateRange`,
		)

	const isFilterObject = isObject(value)

	if (!isFilterObject) {
		throw refuse()
	}

	let shaped = isPresence(value)

	if (!shaped && value.operator === 'equal') {
		shaped = isDateValue(value.value)
	}

	if (!shaped && value.operator === 'range') {
		const hasBound = BOUND_KEYS.some((key) => value[key] !== undefined)

		if (hasBound) {
			shaped = BOUND_KEYS.every((key) => {
				if (value[key] === undefined) {
					return true
				}

				return isDateValue(value[key])
			})
		}
	}

	if (!shaped) {
		throw refuse()
	}

	let resolved: ReturnType<typeof resolveDateRange>

	try {
		resolved = resolveDateRange(value as DateRange, context)
	} catch {
		throw refuse()
	}

	if (resolved.operator !== 'range') {
		return {
			field,
			operator: resolved.operator,
		}
	}

	const bounds = resolved as Bounds

	return {
		field,
		operator: 'range',
		...Object.fromEntries(
			BOUND_KEYS.filter((key) => bounds[key] instanceof Date).map((key) => [
				key,
				bounds[key],
			]),
		),
	}
}

/**
 * The filters, checked against the declared fields: a keyword takes a
 * `List`, a number a `Range`, a date a `DateRange` (resolved here against
 * `now` and the zone), a boolean a `boolean`. An absent value filters nothing.
 */
export function buildFilters(
	index: AnySearchIndex,
	filters: Record<string, unknown> | undefined,
	context: {
		now: Date
		timeZone: string
	},
): AdapterFilter[] {
	const filtersAreObject = isObject(filters)

	if (filters !== undefined && !filtersAreObject) {
		throw new SearchInvalidQueryError(index.name, '`filters` is an object')
	}

	const result: AdapterFilter[] = []

	for (const [field, value] of Object.entries(filters ?? {})) {
		if (value === undefined) {
			continue
		}

		const declared = declaredField(index, field)

		if (!declared || declared.type === 'text') {
			throw new SearchInvalidQueryError(
				index.name,
				`filter "${field}" names no keyword, number, date or boolean field of the index`,
			)
		}

		switch (declared.type) {
			case 'keyword':
				result.push(keywordFilter(index, field, value))
				break
			case 'number':
				result.push(numberFilter(index, field, value))
				break
			case 'date':
				result.push(dateFilter(index, field, value, context))
				break
			default:
				if (typeof value !== 'boolean') {
					throw new SearchInvalidQueryError(
						index.name,
						`filter "${field}" is a boolean field and takes a boolean`,
					)
				}

				result.push({
					field,
					operator: 'equal',
					value,
				})
		}
	}

	return result
}

/**
 * The term as an adapter match, or `undefined` for no term.
 *
 * A blank term is no term. `mode: 'exact'` reads the term as one phrase.
 * `fields`, when given, must name every text field: the index is searched as
 * one document, and narrowing it to a field is not offered yet.
 */
export function buildMatch(
	index: AnySearchIndex,
	search: SearchTerm | undefined,
	fuzzy: SearchFuzzyOptions | false | undefined,
): AdapterMatch | undefined {
	if (search === undefined) {
		return undefined
	}

	const term = typeof search === 'string' ? search : search?.term

	if (typeof term !== 'string') {
		throw new SearchInvalidQueryError(index.name, '`search` has no term')
	}

	const trimmed = term.trim()

	if (trimmed === '') {
		return undefined
	}

	if (trimmed.length > MAX_TERM_LENGTH) {
		throw new SearchInvalidQueryError(
			index.name,
			`the term is longer than ${MAX_TERM_LENGTH} characters`,
		)
	}

	if (typeof search === 'object' && search.fields !== undefined) {
		const text = textFields(index)
		const narrowed = new Set(search.fields)

		let coversEveryTextField = narrowed.size === text.length

		if (coversEveryTextField) {
			coversEveryTextField = text.every((field) => narrowed.has(field))
		}

		if (!coversEveryTextField) {
			throw new SearchInvalidQueryError(
				index.name,
				`search fields must be every text field (${text.join(', ')}); narrowing is not supported`,
			)
		}
	}

	const text =
		typeof search === 'object' && search.mode === 'exact'
			? `"${trimmed.replaceAll('"', ' ')}"`
			: trimmed
	const parsed = parseWebsearch(text)

	if (!parsed.node) {
		return undefined
	}

	const threshold =
		fuzzy === false ? undefined : (fuzzy?.threshold ?? DEFAULT_FUZZY_THRESHOLD)

	return {
		query: parsed.node,
		text,
		...(threshold !== undefined &&
		!parsed.advanced &&
		parsed.positive.length > 0
			? {
					fuzzy: {
						term: parsed.positive.join(' '),
						threshold,
					},
				}
			: {}),
	}
}

/**
 * The order a page is read in: the caller's terms, then relevance when there
 * is a term, then the key. Only keyword, number, date and boolean fields sort.
 */
export function buildSort(
	index: AnySearchIndex,
	sort: readonly unknown[] | undefined,
	hasMatch: boolean,
): SortKey[] {
	const sortIsList = Array.isArray(sort)

	if (sort !== undefined && !sortIsList) {
		throw new SearchInvalidQueryError(index.name, '`sort` is a query-dsl Sort')
	}

	const keys: SortKey[] = []

	for (const term of sort ?? []) {
		const isTermObject = isObject(term)
		const field = isTermObject ? term.field : undefined
		const direction = isTermObject ? term.direction : undefined
		const declared = declaredField(index, field)

		if (
			!declared ||
			declared.type === 'text' ||
			(direction !== 'asc' && direction !== 'desc')
		) {
			throw new SearchInvalidQueryError(
				index.name,
				`sort "${String(field)}" names no keyword, number, date or boolean field of the index`,
			)
		}

		const isRepeated = keys.some((key) => key.field === field)

		if (isRepeated) {
			throw new SearchInvalidQueryError(
				index.name,
				`sort names "${field}" twice`,
			)
		}

		keys.push({
			direction,
			field: field as string,
			kind: declared.type,
		})
	}

	if (hasMatch) {
		keys.push({
			direction: 'desc',
			field: SCORE_FIELD,
			kind: 'score',
		})
	}

	keys.push({
		direction: 'asc',
		field: index.id,
		kind: 'id',
	})

	return keys
}

/** The facet fields, each a declared keyword field. */
export function buildFacets(
	index: AnySearchIndex,
	facets: readonly unknown[] | undefined,
): string[] {
	const facetsAreList = Array.isArray(facets)

	if (facets !== undefined && !facetsAreList) {
		throw new SearchInvalidQueryError(
			index.name,
			'`facets` is a list of keyword fields',
		)
	}

	const result = [
		...new Set(facets ?? []),
	]

	for (const field of result) {
		const declaredType = declaredField(index, field)?.type

		if (declaredType !== 'keyword') {
			throw new SearchInvalidQueryError(
				index.name,
				`facet "${String(field)}" names no keyword field of the index`,
			)
		}
	}

	return result as string[]
}

export function buildFacetLimit(
	index: string,
	facetLimit: number | undefined,
): number {
	const limit = facetLimit ?? DEFAULT_FACET_LIMIT

	const isInteger = Number.isInteger(limit)

	if (!isInteger || limit < 1 || limit > MAX_FACET_LIMIT) {
		throw new SearchInvalidQueryError(
			index,
			`facetLimit is an integer from 1 to ${MAX_FACET_LIMIT}`,
		)
	}

	return limit
}

/** The pagination, defaulting to the first page of 10. */
export function buildPagination(
	index: string,
	pagination: Pagination | undefined,
	maxLimit: number = DEFAULT_MAX_LIMIT,
): Pagination {
	const resolved = pagination ?? DEFAULT_PAGINATION

	let validLimit = false
	let validMode = false
	const isPaginationObject = isObject(resolved)

	if (isPaginationObject) {
		const limitIsInteger = Number.isInteger(resolved.limit)

		validLimit = limitIsInteger && (resolved.limit as number) >= 1

		if (resolved.mode === 'page') {
			const pageIsInteger = Number.isInteger(resolved.page)

			validMode = pageIsInteger && (resolved.page as number) >= 1
		} else if (resolved.mode === 'cursor') {
			const cursor = resolved.cursor

			if (cursor === undefined) {
				validMode = true
			} else {
				const cursorIsObject = isObject(cursor)

				validMode =
					cursorIsObject &&
					typeof cursor.value === 'string' &&
					(cursor.direction === 'next' || cursor.direction === 'previous')
			}
		}
	}

	if (!validLimit || !validMode) {
		throw new SearchInvalidQueryError(
			index,
			'`pagination` is a query-dsl Pagination',
		)
	}

	// query-dsl caps `limit` at the endpoint's schema; a caller that builds
	// the pagination itself meets the same cap here, on every adapter.
	if ((resolved.limit as number) > maxLimit) {
		throw new SearchInvalidQueryError(
			index,
			`limit ${resolved.limit} is over the cap of ${maxLimit}`,
		)
	}

	return resolved
}
