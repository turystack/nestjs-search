import {
	BadRequestError,
	ConflictError,
	ForbiddenError,
	InternalServerError,
	ServiceUnavailableError,
} from '@turystack/exceptions'
import { describe, expect, it } from 'vitest'

import {
	SearchIndexMissingError,
	SearchInvalidQueryError,
	SearchReindexInProgressError,
	SearchTenantRequiredError,
	SearchUnavailableError,
} from '@/search.errors.js'

describe('search error catalogue', () => {
	it.each([
		[
			new SearchUnavailableError('product', 'postgres'),
			SearchUnavailableError,
			ServiceUnavailableError,
			'search.unavailable',
			503,
		],
		[
			new SearchIndexMissingError('product'),
			SearchIndexMissingError,
			InternalServerError,
			'search.index_missing',
			500,
		],
		[
			new SearchInvalidQueryError('product', 'filter "x" names no field'),
			SearchInvalidQueryError,
			BadRequestError,
			'search.invalid_query',
			400,
		],
		[
			new SearchReindexInProgressError('product', 3),
			SearchReindexInProgressError,
			ConflictError,
			'search.reindex_in_progress',
			409,
		],
		[
			new SearchTenantRequiredError('product'),
			SearchTenantRequiredError,
			ForbiddenError,
			'search.tenant_required',
			403,
		],
	] as const)(
		'%s carries its code, status and category',
		(error, Class, Category, code, status) => {
			expect(error).toBeInstanceOf(Category)
			expect(error.code).toBe(code)
			expect(Class.code).toBe(code)
			expect(error.statusCode).toBe(status)
			expect(error.name).toBe(Class.name)
			// The body is `{ status_code, code, message }`: nothing of the request.
			expect(error.metadata).toBeUndefined()
			expect(error.message).not.toContain('product')
		},
	)

	it('keeps operator detail on plain fields, out of the message', () => {
		const cause = new Error('connect ECONNREFUSED')
		const unavailable = new SearchUnavailableError('product', 'postgres', cause)
		const invalid = new SearchInvalidQueryError('product', 'sort "x" twice')
		const missing = new SearchIndexMissingError('product', cause)

		expect(unavailable).toMatchObject({
			adapter: 'postgres',
			cause,
			index: 'product',
		})
		expect(invalid).toMatchObject({
			detail: 'sort "x" twice',
			index: 'product',
		})
		expect(invalid.message).not.toContain('sort')
		expect(missing.cause).toBe(cause)
		expect(new SearchTenantRequiredError('product').index).toBe('product')
		expect(new SearchReindexInProgressError('product', 3)).toMatchObject({
			index: 'product',
			version: 3,
		})
	})

	it('leaves out the version and the cause nobody knows', () => {
		expect(new SearchReindexInProgressError('product').version).toBeUndefined()
		expect(new SearchIndexMissingError('product').cause).toBeUndefined()
		expect(
			new SearchUnavailableError('product', 'postgres').cause,
		).toBeUndefined()
	})
})
