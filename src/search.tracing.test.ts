import {
	type Span,
	SpanStatusCode,
	type Tracer,
	type TracerProvider,
	trace,
} from '@opentelemetry/api'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { defineIndex } from '@/define-index.js'
import { TRACER_NAME } from '@/search.constants.js'
import { SearchService } from '@/search.service.js'
import { termAttribute, traced } from '@/search.tracing.js'

import { createMemorySearchAdapter } from '@/memory/memory.adapter.js'

type Recorded = {
	attributes: Record<string, unknown>
	ended: boolean
	exceptions: unknown[]
	name: string
	status?: {
		code: SpanStatusCode
		message?: string
	}
	tracer: string
}

const spans: Recorded[] = []

/** A provider that records spans, standing in for an application's SDK. */
const provider: TracerProvider = {
	getTracer(tracerName: string): Tracer {
		return {
			startActiveSpan(name: string, ...rest: unknown[]) {
				const run = rest.at(-1) as (span: Span) => unknown
				const recorded: Recorded = {
					attributes: {},
					ended: false,
					exceptions: [],
					name,
					tracer: tracerName,
				}
				const span = {
					end: () => {
						recorded.ended = true
					},
					recordException: (exception: unknown) => {
						recorded.exceptions.push(exception)
					},
					setAttribute: (key: string, value: unknown) => {
						recorded.attributes[key] = value
						return span
					},
					setAttributes: (attributes: Record<string, unknown>) => {
						Object.assign(recorded.attributes, attributes)
						return span
					},
					setStatus: (status: Recorded['status']) => {
						recorded.status = status
						return span
					},
				} as unknown as Span

				spans.push(recorded)

				return run(span)
			},
			startSpan: () => {
				throw new Error('not used')
			},
		} as unknown as Tracer
	},
}

const index = defineIndex('contact', {
	fields: {
		name: 'text',
	},
	language: 'pt-br',
	schema: z.object({
		contact_id: z.string(),
		name: z.string(),
		organization_id: z.string(),
	}),
	tenant: 'organization_id',
})

describe('spans', () => {
	const service = new SearchService(createMemorySearchAdapter(), {
		indexes: [
			index,
		],
	})

	beforeAll(() => {
		trace.setGlobalTracerProvider(provider)
	})

	afterAll(() => {
		trace.disable()
	})

	beforeEach(() => {
		spans.length = 0
	})

	it('records index, adapter, duration, hits and the term as given', async () => {
		await service.reindex(index, [])
		spans.length = 0
		await service.index(index, {
			contact_id: 'c1',
			name: 'Beatriz Secreta',
			organization_id: 'org',
		})
		await service.query(index, {
			search: 'Beatriz Secreta',
			tenant: 'org',
		})

		expect(spans.map((span) => span.name)).toEqual([
			'search.index',
			'search.query',
		])

		const [write, query] = spans as [
			Recorded,
			Recorded,
		]

		expect(query).toMatchObject({
			attributes: {
				'search.adapter': 'memory',
				'search.hits': 1,
				'search.index': 'contact',
				'search.operation': 'query',
				'search.term': 'Beatriz Secreta',
			},
			ended: true,
			status: {
				code: SpanStatusCode.OK,
			},
			tracer: TRACER_NAME,
		})
		expect(query.attributes['search.duration_milliseconds']).toEqual(
			expect.any(Number),
		)
		expect(write.attributes).toMatchObject({
			'search.documents': 1,
			'search.operation': 'index',
		})
		expect(write.attributes).not.toHaveProperty('search.term')
	})

	it('records a failure by its code, and the error with its message', async () => {
		await expect(
			service.query(index, {
				search: 'Beatriz',
				sort: [
					{
						direction: 'asc',
						field: 'name' as never,
					},
				],
				tenant: 'org',
			}),
		).rejects.toThrow()

		expect(spans[0]).toMatchObject({
			ended: true,
			status: {
				code: SpanStatusCode.ERROR,
				message: 'search.invalid_query',
			},
		})
		expect(spans[0]?.exceptions).toEqual([
			expect.objectContaining({
				code: 'search.invalid_query',
				detail: expect.stringContaining('name'),
			}),
		])
		expect(spans[0]?.attributes['search.term']).toBe('Beatriz')
	})

	it.each([
		[
			new RangeError('too far'),
			'RangeError',
			new RangeError('too far'),
		],
		[
			{
				code: 42,
			},
			'error',
			'[object Object]',
		],
		[
			'engine gone',
			'error',
			'engine gone',
		],
		[
			undefined,
			'error',
			'undefined',
		],
	])(
		'ends the span of a failure with no catalogue code: %s',
		async (failure, message, recorded) => {
			await expect(
				traced(
					'search.query',
					{
						'search.adapter': 'memory',
						'search.index': 'contact',
						'search.operation': 'query',
					},
					() => Promise.reject(failure),
				),
			).rejects.toBe(failure)

			expect(spans[0]).toMatchObject({
				ended: true,
				exceptions: [
					recorded,
				],
				status: {
					code: SpanStatusCode.ERROR,
					message,
				},
			})
		},
	)

	it('spans a queryMany under every index it read', async () => {
		await service.queryMany(
			[
				index,
			],
			{
				search: 'beatriz',
				tenant: 'org',
			},
		)

		expect(spans[0]).toMatchObject({
			attributes: {
				'search.index': 'contact',
				'search.operation': 'query_many',
			},
			name: 'search.query_many',
		})
	})
})

describe('termAttribute', () => {
	it('reads the term of a string or of a query-dsl search', () => {
		expect(termAttribute('ana')).toEqual({
			'search.term': 'ana',
		})
		expect(
			termAttribute({
				term: 'ana',
			}),
		).toEqual({
			'search.term': 'ana',
		})
	})

	it.each([
		undefined,
		'  ',
		{},
		{
			term: 7,
		},
	])('records no term for %j', (search) => {
		expect(termAttribute(search)).toEqual({})
	})
})
