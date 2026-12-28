import { maxCursorLength } from '@turystack/query-dsl'
import { describe, expect, it } from 'vitest'

import type { SortKey } from '@/search.adapter.interface.js'
import { cursorScope, decodeCursor, encodeCursor } from '@/search.cursor.js'
import { SearchInvalidQueryError } from '@/search.errors.js'

const sort: SortKey[] = [
	{
		direction: 'desc',
		field: '_score',
		kind: 'score',
	},
	{
		direction: 'asc',
		field: 'price_cents',
		kind: 'number',
	},
	{
		direction: 'asc',
		field: 'created_at',
		kind: 'date',
	},
	{
		direction: 'asc',
		field: 'brand',
		kind: 'keyword',
	},
	{
		direction: 'asc',
		field: 'featured',
		kind: 'boolean',
	},
	{
		direction: 'asc',
		field: 'product_id',
		kind: 'id',
	},
]

const values = [
	1.5,
	4990,
	'2026-01-10T09:00:00.123456Z',
	'acme',
	true,
	'p1',
]

describe('search cursor', () => {
	it('round-trips the boundary values of every key kind', () => {
		const cursor = encodeCursor('product', sort, values)

		expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/)
		expect(decodeCursor('product', 'product', sort, cursor)).toEqual(values)
	})

	it('carries NULL for the keys that can hold it', () => {
		const nulls = [
			1.5,
			null,
			null,
			null,
			null,
			'p1',
		]

		expect(
			decodeCursor(
				'product',
				'product',
				sort,
				encodeCursor('product', sort, nulls),
			),
		).toEqual(nulls)
	})

	it.each([
		[
			'a score that is not a number',
			0,
			'1.5',
		],
		[
			'a NULL score',
			0,
			null,
		],
		[
			'a number that is not finite',
			1,
			'4990',
		],
		[
			'a date that is not an ISO instant',
			2,
			'2026-01-10',
		],
		[
			'a keyword that is not text',
			3,
			7,
		],
		[
			'a boolean that is not one',
			4,
			'true',
		],
		[
			'a NULL key',
			5,
			null,
		],
	])('refuses %s', (_case, position, value) => {
		const forged: unknown[] = [
			...values,
		]

		forged[position] = value

		expect(() =>
			decodeCursor(
				'product',
				'product',
				sort,
				encodeCursor('product', sort, forged),
			),
		).toThrow(SearchInvalidQueryError)
	})

	it('refuses a token that is not one, or of another shape', () => {
		const wrongLength = encodeCursor(
			'product',
			sort.slice(0, 2),
			[
				1,
				2,
			],
		)

		expect(() => decodeCursor('product', 'product', sort, '%%%')).toThrow(
			SearchInvalidQueryError,
		)
		expect(() =>
			decodeCursor(
				'product',
				'product',
				sort,
				Buffer.from('{"version":2}').toString('base64url'),
			),
		).toThrow(SearchInvalidQueryError)
		expect(() => decodeCursor('product', 'product', sort, wrongLength)).toThrow(
			SearchInvalidQueryError,
		)
	})

	it('refuses a cursor issued for another sort', () => {
		const other = encodeCursor(
			'product',
			[
				{
					...(sort[0] as SortKey),
					direction: 'asc',
				},
				...sort.slice(1),
			],
			values,
		)

		expect(() => decodeCursor('product', 'product', sort, other)).toThrow(
			expect.objectContaining({
				detail: expect.stringContaining('cursor was issued for sort'),
			}),
		)
	})

	it('spells every key of the token in full', () => {
		const token = encodeCursor('product', sort, values)
		const payload = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))

		expect(Object.keys(payload).sort()).toEqual([
			'scope',
			'signature',
			'values',
			'version',
		])
	})

	it('scopes a cursor to the set of indexes, in any order', () => {
		expect(
			cursorScope([
				'product',
				'customer',
			]),
		).toBe(
			cursorScope([
				'customer',
				'product',
			]),
		)
	})

	it('refuses to issue a cursor past query-dsl’s length cap', () => {
		expect(() =>
			encodeCursor('product', sort, [
				...values.slice(0, 3),
				'x'.repeat(maxCursorLength),
				...values.slice(4),
			]),
		).toThrow(`would exceed ${maxCursorLength} characters`)
	})
})
