import {
	EngineSearchAdapter,
	type EngineSearchAdapterOptions,
} from '@/engine/engine.adapter.js'
import type { RequestSigner } from '@/engine/engine.transport.js'
import { type AwsSigV4Options, awsSigV4Signer } from '@/opensearch/aws-sigv4.js'

/** Options of the OpenSearch adapter. */
export type OpenSearchAdapterOptions = Omit<
	EngineSearchAdapterOptions,
	'adapter' | 'signer'
> & {
	/**
	 * Sign with SigV4 for Amazon OpenSearch Service — the managed domain the
	 * project's infrastructure creates. Omit for an unsecured local node.
	 */
	aws?: AwsSigV4Options
	/** Any other signer; wins over `aws`. */
	signer?: RequestSigner
}

/**
 * The OpenSearch adapter over the REST API with `fetch` — no client package.
 * On AWS, requests are signed with SigV4 (`aws: { region, credentials }`).
 */
export function createOpenSearchSearchAdapter(
	options: OpenSearchAdapterOptions,
): EngineSearchAdapter {
	const { aws, signer, ...rest } = options

	return new EngineSearchAdapter('opensearch', {
		...rest,
		adapter: 'opensearch',
		...(signer || aws
			? {
					signer: signer ?? awsSigV4Signer(aws as AwsSigV4Options),
				}
			: {}),
	})
}
