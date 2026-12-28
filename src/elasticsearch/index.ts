/**
 * The Elasticsearch adapter: REST over `fetch`, API key or basic auth.
 *
 * @example
 * ```ts
 * import { createElasticsearchSearchAdapter } from '@turystack/nestjs-search/elasticsearch'
 * ```
 */

export {
	createElasticsearchSearchAdapter,
	type ElasticsearchAdapterOptions,
	type ElasticsearchAuth,
	elasticsearchAuth,
} from '@/elasticsearch/elasticsearch.adapter.js'
export {
	type BulkFailure,
	type EngineRefresh,
	EngineSearchAdapter,
	SearchBulkError,
} from '@/engine/engine.adapter.js'
export { indexMapping } from '@/engine/engine.mapping.js'
export type {
	EngineRequest,
	RequestSigner,
} from '@/engine/engine.transport.js'
