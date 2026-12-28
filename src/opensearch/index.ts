/**
 * The OpenSearch adapter: REST over `fetch`, SigV4 for Amazon OpenSearch
 * Service.
 *
 * @example
 * ```ts
 * import { createOpenSearchSearchAdapter } from '@turystack/nestjs-search/opensearch'
 * ```
 */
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
export {
	type AwsCredentials,
	type AwsSigV4Options,
	awsSigV4Signer,
} from '@/opensearch/aws-sigv4.js'
export {
	createOpenSearchSearchAdapter,
	type OpenSearchAdapterOptions,
} from '@/opensearch/opensearch.adapter.js'
