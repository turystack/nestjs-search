import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { defineIndex, rankWeights, textFields } from '@/define-index.js'
import { RESERVED_COLUMNS } from '@/search.constants.js'

import {
	INDEX_FIELD,
	KEY_FIELD,
	TOMBSTONE_FIELD,
} from '@/engine/engine.mapping.js'
import { DOCUMENT_COLUMN, TEXT_COLUMN } from '@/postgres/postgres.sql.js'

const document = z.object({
	brand: z.string(),
	created_at: z.date(),
	description: z.string().nullable(),
	name: z.string(),
	organization_id: z.string(),
	price_cents: z.number(),
	product_id: z.string(),
})

const valid = {
	fields: {
		brand: 'keyword',
		description: 'text',
		name: {
			boost: 3,
			type: 'text',
		},
	},
	language: 'pt-br',
	schema: document,
	tenant: 'organization_id',
} as const

describe('defineIndex', () => {
	it('normalizes the fields and defaults the key to <name>_id', () => {
		const index = defineIndex('product', valid)

		expect(index).toMatchObject({
			columns: [
				'brand',
				'created_at',
				'description',
				'name',
				'organization_id',
				'price_cents',
				'product_id',
			],
			fields: {
				brand: {
					type: 'keyword',
				},
				description: {
					boost: 1,
					type: 'text',
				},
				name: {
					boost: 3,
					type: 'text',
				},
			},
			id: 'product_id',
			language: 'pt-br',
			name: 'product',
			tenant: 'organization_id',
		})
		expect(Object.isFrozen(index)).toBe(true)
		expect(textFields(index)).toEqual([
			'description',
			'name',
		])
	})

	it('takes an explicit key', () => {
		expect(
			defineIndex('catalog_item', {
				...valid,
				id: 'product_id',
			}).id,
		).toBe('product_id')
	})

	it('requires the tenant', () => {
		expect(() =>
			defineIndex('product', {
				...valid,
				tenant: undefined as never,
			}),
		).toThrow('`tenant` is required')
		expect(() =>
			defineIndex('product', {
				...valid,
				tenant: 'workspace_id' as never,
			}),
		).toThrow('tenant "workspace_id" is not a key of the schema')
	})

	it('refuses the tenant as a declared field', () => {
		expect(() =>
			defineIndex('product', {
				...valid,
				fields: {
					...valid.fields,
					organization_id: 'keyword',
				},
			}),
		).toThrow('cannot also be a declared field')
	})

	it.each([
		'search_index',
		'search_key',
		'search_document',
		'search_text',
		'search_tombstone',
	])('refuses a schema key named %s, as a field, tenant or key', (reserved) => {
		const schema = document.extend({
			[reserved]: z.string(),
		})
		const message = `"${reserved}" is reserved`

		expect(() =>
			defineIndex('product', {
				...valid,
				fields: {
					...valid.fields,
					[reserved]: 'keyword',
				} as never,
				schema,
			}),
		).toThrow(message)
		expect(() =>
			defineIndex('product', {
				...valid,
				schema,
				tenant: reserved as never,
			}),
		).toThrow(message)
		expect(() =>
			defineIndex('product', {
				...valid,
				id: reserved as never,
				schema,
			}),
		).toThrow(message)
		// Merely present in the schema, undeclared: still written over.
		expect(() =>
			defineIndex('product', {
				...valid,
				schema,
			}),
		).toThrow(message)
	})

	it('reserves exactly the names the adapters write', () => {
		expect(
			[
				...RESERVED_COLUMNS,
			].sort(),
		).toEqual(
			[
				DOCUMENT_COLUMN,
				INDEX_FIELD,
				KEY_FIELD,
				TEXT_COLUMN,
				TOMBSTONE_FIELD,
			].sort(),
		)
	})

	it('refuses a field the schema does not have', () => {
		expect(() =>
			defineIndex('product', {
				...valid,
				fields: {
					...valid.fields,
					color: 'keyword',
				} as never,
			}),
		).toThrow('field "color" is not a key of the schema')
	})

	it('refuses a missing key', () => {
		expect(() => defineIndex('order', valid)).toThrow(
			'id "order_id" is not a key of the schema',
		)
	})

	it('refuses a name that is not lower snake_case', () => {
		expect(() => defineIndex('Product', valid)).toThrow('lower snake_case')
		expect(() => defineIndex('product-index', valid)).toThrow(
			'lower snake_case',
		)
	})

	it('refuses an unknown type, a bad boost and a boost off a text field', () => {
		expect(() =>
			defineIndex('product', {
				...valid,
				fields: {
					name: 'string' as never,
				},
			}),
		).toThrow('field "name" has type "string"')
		expect(() =>
			defineIndex('product', {
				...valid,
				fields: {
					name: {
						boost: 0,
						type: 'text',
					},
				},
			}),
		).toThrow('a boost is a number above 0')
		expect(() =>
			defineIndex('product', {
				...valid,
				fields: {
					brand: {
						boost: 2,
						type: 'keyword',
					} as never,
					name: 'text',
				},
			}),
		).toThrow('only a text field has a boost')
	})

	it('needs a text field and a known language', () => {
		expect(() =>
			defineIndex('product', {
				...valid,
				fields: {
					brand: 'keyword',
				},
			}),
		).toThrow('at least one text field')
		expect(() =>
			defineIndex('product', {
				...valid,
				language: 'en' as never,
			}),
		).toThrow('language "en"')
	})

	it('needs a zod object schema', () => {
		expect(() =>
			defineIndex('product', {
				...valid,
				schema: undefined as never,
			}),
		).toThrow('`schema` must be a zod object')
	})

	it('skips a field declared undefined', () => {
		expect(
			defineIndex('product', {
				...valid,
				fields: {
					...valid.fields,
					price_cents: undefined,
				},
			}).fields,
		).not.toHaveProperty('price_cents')
	})
})

describe('rankWeights', () => {
	it('maps distinct boosts to weight classes, keeping their ratio', () => {
		const index = defineIndex('product', valid)

		expect(rankWeights(index)).toEqual({
			classes: {
				description: 'B',
				name: 'A',
			},
			weights: [
				1 / 3,
				1 / 3,
				1 / 3,
				1,
			],
		})
	})

	it('shares class D past four distinct boosts', () => {
		const index = defineIndex('wide', {
			fields: {
				a: {
					boost: 5,
					type: 'text',
				},
				b: {
					boost: 4,
					type: 'text',
				},
				c: {
					boost: 2,
					type: 'text',
				},
				d: {
					boost: 1,
					type: 'text',
				},
				e: {
					boost: 0.5,
					type: 'text',
				},
			},
			language: 'simple',
			schema: z.object({
				a: z.string(),
				b: z.string(),
				c: z.string(),
				d: z.string(),
				e: z.string(),
				organization_id: z.string(),
				wide_id: z.string(),
			}),
			tenant: 'organization_id',
		})

		expect(rankWeights(index)).toEqual({
			classes: {
				a: 'A',
				b: 'B',
				c: 'C',
				d: 'D',
				e: 'D',
			},
			weights: [
				0.2,
				0.4,
				0.8,
				1,
			],
		})
	})
})

describe('query types follow the declaration', () => {
	it('types filters, sort and facets by field type', () => {
		const index = defineIndex('product', {
			...valid,
			fields: {
				...valid.fields,
				created_at: 'date',
				price_cents: 'number',
			},
		})
		type Query = import('@/search.types.js').SearchQuery<typeof index>

		const query: Query = {
			facets: [
				'brand',
			],
			filters: {
				brand: {
					operator: 'in',
					values: [
						'acme',
					],
				},
				created_at: {
					operator: 'empty',
				},
				price_cents: {
					greaterThanOrEqual: 10,
					operator: 'range',
				},
			},
			sort: [
				{
					direction: 'desc',
					field: 'price_cents',
				},
			],
			tenant: 'org',
		}
		const refused: Query[] = [
			{
				filters: {
					// @ts-expect-error a text field is not filterable
					name: true,
				},
				tenant: 'org',
			},
			{
				filters: {
					brand: {
						greaterThanOrEqual: 1,
						// @ts-expect-error a keyword takes a List, not a Range
						operator: 'range',
					},
				},
				tenant: 'org',
			},
			{
				facets: [
					// @ts-expect-error only keyword fields are facets
					'price_cents',
				],
				tenant: 'org',
			},
			{
				sort: [
					{
						direction: 'asc',
						// @ts-expect-error a text field does not sort
						field: 'name',
					},
				],
				tenant: 'org',
			},
		]

		expect(query.tenant).toBe('org')
		expect(refused).toHaveLength(4)
	})
})
