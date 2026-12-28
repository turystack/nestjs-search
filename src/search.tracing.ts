import { SpanStatusCode, trace } from '@opentelemetry/api'

import { TRACER_NAME } from '@/search.constants.js'

/** What a span of this package may carry. */
export type SearchSpanAttributes = {
	'search.adapter': string
	'search.index': string
	'search.operation':
		| 'bulk'
		| 'index'
		| 'query'
		| 'query_many'
		| 'reindex'
		| 'remove'
	/**
	 * The term a query searched for, as given — personal data, not a secret,
	 * so it is recorded. Absent without a term.
	 */
	'search.term'?: string
}

/**
 * The `search.term` attribute of a query's `search` — a string or a
 * query-dsl `Search` — or nothing when it has no term.
 */
export function termAttribute(
	search: unknown,
): Pick<SearchSpanAttributes, 'search.term'> {
	const term =
		typeof search === 'string'
			? search
			: (
					search as
						| {
								term?: unknown
						  }
						| undefined
				)?.term
	const hasTerm = typeof term === 'string' && term.trim() !== ''

	return hasTerm
		? {
				'search.term': term,
			}
		: {}
}

/**
 * Runs `operation` inside a span, through the OpenTelemetry API only — never
 * the SDK. Until the application installs and configures an SDK, every call
 * is a no-op, so a service that never enables tracing pays nothing.
 *
 * The span carries the index, the adapter and the duration
 * (`search.duration_milliseconds`), plus what `operation` reports (`search.hits`,
 * `search.documents`) and, on a query, the term (`search.term`): whatever a
 * person typed — a name, an e-mail — recorded as given, since only a secret
 * is kept out of telemetry. A failure sets the status to its `code` (or class
 * name) and is recorded as the span's exception, message included.
 */
export async function traced<T>(
	name: string,
	attributes: SearchSpanAttributes,
	operation: (record: (key: string, value: number) => void) => Promise<T>,
): Promise<T> {
	return trace.getTracer(TRACER_NAME).startActiveSpan(name, async (span) => {
		const started = performance.now()

		span.setAttributes(attributes)

		try {
			const result = await operation((key, value) => {
				span.setAttribute(key, value)
			})

			span.setStatus({
				code: SpanStatusCode.OK,
			})

			return result
		} catch (error) {
			span.recordException(error instanceof Error ? error : String(error))

			const code =
				(
					error as {
						code?: unknown
					}
				)?.code ?? (error as Error)?.name

			span.setStatus({
				code: SpanStatusCode.ERROR,
				message: typeof code === 'string' ? code : 'error',
			})

			throw error
		} finally {
			span.setAttribute(
				'search.duration_milliseconds',
				Math.round((performance.now() - started) * 1000) / 1000,
			)
			span.end()
		}
	})
}
