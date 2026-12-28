import {
	SearchIndexMissingError,
	SearchInvalidQueryError,
	SearchUnavailableError,
} from '@/search.errors.js'

/** One HTTP request to the engine, before and after signing. */
export type EngineRequest = {
	body?: string
	headers: Record<string, string>
	method: 'DELETE' | 'GET' | 'HEAD' | 'POST' | 'PUT'
	url: string
}

/**
 * Adds authentication to a request: an `Authorization` header for
 * Elasticsearch, a SigV4 signature for AWS OpenSearch. Runs on every request,
 * so a signature never outlives its clock skew window.
 */
export type RequestSigner = (
	request: EngineRequest,
) => EngineRequest | Promise<EngineRequest>

export type EngineTransportOptions = {
	/** The adapter name errors carry: `opensearch` or `elasticsearch`. */
	adapter: string
	/** Replaces the global `fetch` — for tests or a custom agent. */
	fetch?: typeof fetch
	/** The cluster endpoint, `https://search-….es.amazonaws.com`. */
	node: string
	signer?: RequestSigner
	/** Per-request timeout. Defaults to 10 s. */
	timeoutMilliseconds?: number
}

export type EngineResponse = {
	body: Record<string, unknown>
	status: number
}

type EngineError = {
	reason?: string
	type?: string
}

/** The error type of an engine response body, when it has one. */
export function errorType(body: unknown): string | undefined {
	const error = (
		body as {
			error?: EngineError | string
		}
	)?.error

	return typeof error === 'string' ? error : error?.type
}

/** The engine's reason for an error, when the body gives one. */
export function errorReason(body: unknown): string | undefined {
	const error = (
		body as {
			error?: EngineError | string
		}
	)?.error
	const reason = typeof error === 'string' ? undefined : error?.reason

	return typeof reason === 'string' && reason !== '' ? reason : undefined
}

/**
 * The REST transport: `fetch`, the signer, and the engine's failures in the
 * catalogue's terms.
 *
 * - no answer (network, DNS, timeout), 401/403, 408, 429 and 5xx →
 *   `search.unavailable`;
 * - `index_not_found_exception` → `search.index_missing`;
 * - any other 4xx → `search.invalid_query`, carrying the engine's error
 *   type and its `reason`, as given — it can quote the query, which is
 *   personal data at most, never a secret.
 *
 * `allow` lists statuses a call expects and handles itself (a 404 on
 * deleting what is already gone).
 */
export class EngineTransport {
	constructor(private readonly options: EngineTransportOptions) {}

	get adapter(): string {
		return this.options.adapter
	}

	async request(
		method: EngineRequest['method'],
		path: string,
		context: {
			allow?: readonly number[]
			body?: unknown
			index: string
			ndjson?: boolean
		},
	): Promise<EngineResponse> {
		const body =
			context.body === undefined
				? undefined
				: context.ndjson
					? String(context.body)
					: JSON.stringify(context.body)
		let request: EngineRequest = {
			headers: {
				accept: 'application/json',
				...(body === undefined
					? {}
					: {
							'content-type': context.ndjson
								? 'application/x-ndjson'
								: 'application/json',
						}),
			},
			method,
			url: `${this.options.node.replace(/\/+$/, '')}${path}`,
			...(body === undefined
				? {}
				: {
						body,
					}),
		}

		if (this.options.signer) {
			request = await this.options.signer(request)
		}

		let response: Response

		try {
			response = await (this.options.fetch ?? fetch)(request.url, {
				body: request.body,
				headers: request.headers,
				method: request.method,
				signal: AbortSignal.timeout(this.options.timeoutMilliseconds ?? 10_000),
			})
		} catch (error) {
			throw new SearchUnavailableError(
				context.index,
				this.options.adapter,
				error,
			)
		}

		const text = await response.text()
		let parsed: Record<string, unknown> = {}

		try {
			parsed = text ? JSON.parse(text) : {}
		} catch {
			parsed = {}
		}

		const isAllowedStatus = context.allow?.includes(response.status) === true

		if (response.ok || isAllowedStatus) {
			return {
				body: parsed,
				status: response.status,
			}
		}

		throw this.failure(context.index, response.status, parsed)
	}

	/** An engine refusal in the catalogue's terms. */
	failure(index: string, status: number, body: unknown): Error {
		const type = errorType(body)

		if (type === 'index_not_found_exception') {
			return new SearchIndexMissingError(index)
		}

		if (
			status === 401 ||
			status === 403 ||
			status === 408 ||
			status === 429 ||
			status >= 500
		) {
			return new SearchUnavailableError(
				index,
				this.options.adapter,
				new Error(`HTTP ${status}${type ? ` ${type}` : ''}`),
			)
		}

		const reason = errorReason(body)

		return new SearchInvalidQueryError(
			index,
			`the engine refused the request: HTTP ${status}${type ? ` ${type}` : ''}${reason ? ` — ${reason}` : ''}`,
		)
	}
}
