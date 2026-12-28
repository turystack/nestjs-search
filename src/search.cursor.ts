import { maxCursorLength } from '@turystack/query-dsl'

import type { SortKey } from '@/search.adapter.interface.js'
import { SearchInvalidQueryError } from '@/search.errors.js'

/**
 * What a cursor carries: the index (or indexes) and the order it was issued
 * for, and the boundary hit's sort values.
 *
 * Not signed and not secret: the values are the boundary hit's, which the
 * caller already has on screen, and the page is still bounded by the tenant
 * and the filters, which never come from the cursor. What is checked is that
 * it belongs here — a cursor replayed against another order reads as a valid
 * position and silently returns the wrong page.
 */
type CursorPayload = {
	scope: string
	signature: string
	values: unknown[]
	version: 1
}

const ISO_INSTANT =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:?\d{2})$/

function signature(sort: readonly SortKey[]): string {
	return sort.map((key) => `${key.field}:${key.direction}`).join(',')
}

/** The scope a cursor is valid for: one index, or the sorted set of many. */
export function cursorScope(names: readonly string[]): string {
	return [
		...names,
	]
		.sort()
		.join(',')
}

/**
 * The boundary as an opaque, URL-safe token, never longer than query-dsl's
 * `maxCursorLength` — a cursor this server issued must pass the query schema
 * it comes back through.
 */
export function encodeCursor(
	scope: string,
	sort: readonly SortKey[],
	values: unknown[],
): string {
	const token = Buffer.from(
		JSON.stringify({
			scope,
			signature: signature(sort),
			values,
			version: 1,
		} satisfies CursorPayload),
		'utf8',
	).toString('base64url')

	if (token.length > maxCursorLength) {
		throw new Error(
			`[SearchService] a cursor for "${scope}" would exceed ${maxCursorLength} characters: a keyword sort value is too long to page by`,
		)
	}

	return token
}

function checkValue(key: SortKey, value: unknown): boolean {
	switch (key.kind) {
		case 'score': {
			const isFiniteNumber = Number.isFinite(value)

			return typeof value === 'number' && isFiniteNumber
		}
		case 'id':
			return typeof value === 'string'
		case 'number': {
			const isFiniteNumber = Number.isFinite(value)

			return value === null || (typeof value === 'number' && isFiniteNumber)
		}
		case 'date': {
			if (value === null) {
				return true
			}

			if (typeof value !== 'string') {
				return false
			}

			const isIsoInstant = ISO_INSTANT.test(value)

			if (!isIsoInstant) {
				return false
			}

			const isInvalidDate = Number.isNaN(Date.parse(value))

			return !isInvalidDate
		}
		case 'keyword':
			return value === null || typeof value === 'string'
		case 'boolean':
			return value === null || typeof value === 'boolean'
		default:
			return false
	}
}

/**
 * The boundary values back, checked against the scope and order they were
 * issued for and against the kind of each key. Every refusal is
 * `search.invalid_query`.
 */
export function decodeCursor(
	index: string,
	scope: string,
	sort: readonly SortKey[],
	cursor: string,
): unknown[] {
	let payload: CursorPayload

	try {
		payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
	} catch {
		throw new SearchInvalidQueryError(index, 'cursor is not a search cursor')
	}

	if (payload?.version !== 1) {
		throw new SearchInvalidQueryError(index, 'cursor is not a search cursor')
	}

	const hasValueList = Array.isArray(payload.values)

	if (!hasValueList || payload.values.length !== sort.length) {
		throw new SearchInvalidQueryError(index, 'cursor is not a search cursor')
	}
	if (payload.scope !== scope) {
		throw new SearchInvalidQueryError(
			index,
			`cursor was issued for "${String(payload.scope)}", not "${scope}"`,
		)
	}
	const expectedSignature = signature(sort)

	if (payload.signature !== expectedSignature) {
		throw new SearchInvalidQueryError(
			index,
			`cursor was issued for sort "${String(payload.signature)}", not "${expectedSignature}"`,
		)
	}

	sort.forEach((key, position) => {
		const isValidValue = checkValue(key, payload.values[position])

		if (!isValidValue) {
			throw new SearchInvalidQueryError(
				index,
				`cursor holds no valid ${key.kind} for "${key.field}"`,
			)
		}
	})

	return payload.values
}
