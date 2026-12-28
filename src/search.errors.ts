import {
	BadRequestError,
	ConflictError,
	ForbiddenError,
	InternalServerError,
	ServiceUnavailableError,
} from '@turystack/exceptions'

/*
 * The `search.*` catalogue. Each class carries its stable code on the instance
 * `code` and a fixed human `message`, and keeps its category's status and
 * `instanceof`. `AppErrorTransform` answers them as
 * `{ status_code, code, message }`; a client translates by `code`.
 *
 * What helps an operator — the index, the adapter, why a query was refused —
 * sits on plain fields, for the log line and never the body. What a person
 * typed — the term, a filter value quoted by the engine — is personal data at
 * most, never a secret, so a plain field carries it as given.
 */

/** Every code this package answers with. */
export type SearchErrorCode =
	| 'search.index_missing'
	| 'search.invalid_query'
	| 'search.reindex_in_progress'
	| 'search.tenant_required'
	| 'search.unavailable'

/**
 * The search engine could not be reached over HTTP or refused to serve.
 * HTTP 503. The `postgres` adapter never throws it.
 */
export class SearchUnavailableError extends ServiceUnavailableError {
	static readonly code = 'search.unavailable'

	/** The adapter that failed — for the log line, not the API body. */
	readonly adapter: string
	/** The index queried — for the log line, not the API body. */
	readonly index: string

	constructor(index: string, adapter: string, cause?: unknown) {
		super(
			'Search is unavailable. Try again in a moment.',
			undefined,
			SearchUnavailableError.code,
		)
		this.adapter = adapter
		this.index = index

		if (cause !== undefined) {
			this.cause = cause
		}
	}
}

/**
 * The index is not registered in `SearchModule.register({ indexes })`, or its
 * storage does not exist — on PostgreSQL, the migration that adds the search
 * columns was never applied. A deployment mistake, not the caller's. HTTP 500.
 */
export class SearchIndexMissingError extends InternalServerError {
	static readonly code = 'search.index_missing'

	/** The index asked for — for the log line, not the API body. */
	readonly index: string

	constructor(index: string, cause?: unknown) {
		super(
			'Search is not configured for this list.',
			undefined,
			SearchIndexMissingError.code,
		)
		this.index = index

		if (cause !== undefined) {
			this.cause = cause
		}
	}
}

/**
 * The query names what the index does not offer — a filter, sort or facet on
 * an undeclared field, a value of the wrong shape — or carries a cursor this
 * index did not issue. HTTP 400.
 */
export class SearchInvalidQueryError extends BadRequestError {
	static readonly code = 'search.invalid_query'

	/**
	 * What exactly was refused — the field, the expected shape, the engine's
	 * reason as given. For the log line, not the API body.
	 */
	readonly detail: string
	/** The index queried — for the log line, not the API body. */
	readonly index: string

	constructor(index: string, detail: string) {
		super(
			'The search request is not valid for this list.',
			undefined,
			SearchInvalidQueryError.code,
		)
		this.detail = detail
		this.index = index
	}
}

/**
 * A query or a write without a tenant. The tenant comes from the token's
 * scope, never from the body (`ARC-SEC`); a request whose scope carries none
 * is not allowed to search. HTTP 403.
 */
export class SearchTenantRequiredError extends ForbiddenError {
	static readonly code = 'search.tenant_required'

	/** The index queried — for the log line, not the API body. */
	readonly index: string

	constructor(index: string) {
		super(
			'Search needs an organization in scope.',
			undefined,
			SearchTenantRequiredError.code,
		)
		this.index = index
	}
}

/**
 * A reindex of this index is already running — in this process or any other
 * — so a second one would load a version the first is about to swap past.
 * Its own code, not `search.unavailable`: the operator waits for the running
 * one (or clears a stale mark), retrying blindly does not help. HTTP 409.
 */
export class SearchReindexInProgressError extends ConflictError {
	static readonly code = 'search.reindex_in_progress'

	/** The index being rebuilt — for the log line, not the API body. */
	readonly index: string
	/** The version the running reindex is loading, when known. */
	readonly version?: number

	constructor(index: string, version?: number) {
		super(
			'This search index is already being rebuilt. Try again when it finishes.',
			undefined,
			SearchReindexInProgressError.code,
		)
		this.index = index

		if (version !== undefined) {
			this.version = version
		}
	}
}
