import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import {
	clearSearchArchitecture,
	describeArchitecture,
	describeSearchArchitecture,
} from '@/architecture.js'
import { defineIndex } from '@/define-index.js'

const document = z.object({
	brand: z.string(),
	description: z.string().nullable(),
	name: z.string(),
	organization_id: z.string(),
	product_id: z.string(),
})

const product = {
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

describe('describeSearchArchitecture', () => {
	afterEach(() => clearSearchArchitecture())

	it('is no section when no index was declared', () => {
		expect(describeArchitecture()).toEqual([])
	})

	it('records every defineIndex on globalThis and describes it as plain data', () => {
		process.env.SEARCH_PROBE_SECRET = 'segredo-xyz'
		const index = defineIndex('product', product)
		defineIndex('brand', {
			fields: {
				name: 'text',
			},
			id: 'product_id',
			language: 'simple',
			schema: document,
			tenant: 'organization_id',
		})

		// The returned index is the same as before.
		expect(index.name).toBe('product')
		expect(index.fields.name).toEqual({
			boost: 3,
			type: 'text',
		})

		const registry = (globalThis as Record<symbol, unknown>)[
			Symbol.for('@turystack/nestjs-search:architecture')
		] as {
			indexes: Map<string, unknown>
		}
		expect(
			[
				...registry.indexes.keys(),
			].sort(),
		).toEqual([
			'brand',
			'product',
		])

		const sections = describeSearchArchitecture()
		expect(sections).toEqual([
			{
				items: [
					{
						fields: [
							{
								boost: 1,
								name: 'name',
								type: 'text',
							},
						],
						id: 'brand',
						idField: 'product_id',
						language: 'simple',
						tenant: 'organization_id',
					},
					{
						fields: [
							{
								name: 'brand',
								type: 'keyword',
							},
							{
								boost: 1,
								name: 'description',
								type: 'text',
							},
							{
								boost: 3,
								name: 'name',
								type: 'text',
							},
						],
						id: 'product',
						idField: 'product_id',
						language: 'pt-br',
						tenant: 'organization_id',
					},
				],
				section: 'search',
				source: '@turystack/nestjs-search',
				version: 1,
			},
		])
		const json = JSON.stringify(sections)
		expect(JSON.parse(json)).toEqual(sections)
		expect(json).not.toContain('segredo-xyz')
		delete process.env.SEARCH_PROBE_SECRET
	})

	it('one name declared twice is one entry, the last', () => {
		defineIndex('product', product)
		defineIndex('product', {
			...product,
			language: 'simple',
		})
		const [section] = describeSearchArchitecture()
		expect(section.items).toHaveLength(1)
		expect(section.items[0].language).toBe('simple')
	})

	it('a refused index records nothing', () => {
		expect(() =>
			defineIndex('product', {
				...product,
				tenant: '' as never,
			}),
		).toThrow()
		expect(describeSearchArchitecture()).toEqual([])
	})
})
