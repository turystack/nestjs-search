import {
	EngineSearchAdapter,
	type EngineSearchAdapterOptions,
} from '@/engine/engine.adapter.js'
import type { RequestSigner } from '@/engine/engine.transport.js'

/** How the adapter authenticates to Elasticsearch. */
export type ElasticsearchAuth =
	| {
			/** An API key, as Elasticsearch encodes it (`id:key` in base64). */
			apiKey: string
	  }
	| {
			password: string
			username: string
	  }

/** Options of the Elasticsearch adapter. */
export type ElasticsearchAdapterOptions = Omit<
	EngineSearchAdapterOptions,
	'adapter' | 'signer'
> & {
	auth?: ElasticsearchAuth
	/** Any other signer; wins over `auth`. */
	signer?: RequestSigner
}

/** Adds the `Authorization` header Elasticsearch takes. */
export function elasticsearchAuth(auth: ElasticsearchAuth): RequestSigner {
	const authorization =
		'apiKey' in auth
			? `ApiKey ${auth.apiKey}`
			: `Basic ${Buffer.from(`${auth.username}:${auth.password}`, 'utf8').toString('base64')}`

	return (request) => ({
		...request,
		headers: {
			...request.headers,
			authorization,
		},
	})
}

/**
 * The Elasticsearch adapter, for a project that already runs an Elastic
 * cluster. The same translator as OpenSearch — the query DSL used here is
 * shared — over `fetch`, with an API key or basic auth.
 */
export function createElasticsearchSearchAdapter(
	options: ElasticsearchAdapterOptions,
): EngineSearchAdapter {
	const { auth, signer, ...rest } = options

	return new EngineSearchAdapter('elasticsearch', {
		...rest,
		adapter: 'elasticsearch',
		...(signer || auth
			? {
					signer: signer ?? elasticsearchAuth(auth as ElasticsearchAuth),
				}
			: {}),
	})
}
