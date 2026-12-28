import {
	type DynamicModule,
	Inject,
	Injectable,
	Module,
	type OnApplicationShutdown,
	type Provider,
} from '@nestjs/common'
import { ConfigService } from '@turystack/nestjs-config'

import type { SearchAdapter } from '@/search.adapter.interface.js'
import { SEARCH_ADAPTER, SEARCH_MODULE_OPTIONS } from '@/search.constants.js'
import { SearchService } from '@/search.service.js'
import type { SearchAdapterName, SearchModuleOptions } from '@/search.types.js'

type AdapterFactories = {
	[TAdapterName in SearchAdapterName]: (
		options: Extract<
			SearchModuleOptions,
			{
				adapter: TAdapterName
			}
		>,
	) => Promise<SearchAdapter>
}

/**
 * The adapter registry: a record keyed by name rather than a `switch`, so a
 * new engine (OpenSearch, Elasticsearch) is an entry, not an edit to the
 * branch that serves the others. Each entry imports its own engine only when
 * chosen — a static import would put `pg` in every consumer's module graph.
 */
const ADAPTERS: AdapterFactories = {
	elasticsearch: async (options) => {
		const { createElasticsearchSearchAdapter } = await import(
			'@/elasticsearch/elasticsearch.adapter.js'
		)

		return createElasticsearchSearchAdapter(options.elasticsearch)
	},
	memory: async () => {
		const { createMemorySearchAdapter } = await import(
			'@/memory/memory.adapter.js'
		)

		return createMemorySearchAdapter()
	},
	opensearch: async (options) => {
		const { createOpenSearchSearchAdapter } = await import(
			'@/opensearch/opensearch.adapter.js'
		)

		return createOpenSearchSearchAdapter(options.opensearch)
	},
	postgres: async (options) => {
		const { createPostgresSearchAdapter } = await import(
			'@/postgres/postgres.adapter.js'
		)

		return createPostgresSearchAdapter(options.postgres)
	},
}

/** Closes the adapter once, after every other provider has shut down. */
@Injectable()
class SearchLifecycle implements OnApplicationShutdown {
	private closing?: Promise<void>

	constructor(
		@Inject(SEARCH_ADAPTER) private readonly adapter: SearchAdapter,
	) {}

	onApplicationShutdown(): Promise<void> {
		this.closing ??= this.adapter.close?.() ?? Promise.resolve()

		return this.closing
	}
}

@Module({})
export class SearchModule {
	/**
	 * Registers search globally, once, in the app root: the adapter and every
	 * index the app queries. Domain services then inject {@link SearchService}.
	 *
	 * Accepts a plain options object or a `(config) => options` factory that
	 * receives the `ConfigService` from `@turystack/nestjs-config` at boot
	 * (requires `ConfigModule` to be registered).
	 */
	static register(
		options:
			| SearchModuleOptions
			| ((config: ConfigService) => SearchModuleOptions),
	): DynamicModule {
		return {
			exports: [
				SearchService,
				SEARCH_ADAPTER,
			],
			global: true,
			module: SearchModule,
			providers: [
				...SearchModule._resolveProviders(options),
				SearchService,
				SearchLifecycle,
			],
		}
	}

	private static _resolveOptions(
		optionsOrFactory:
			| SearchModuleOptions
			| ((config: ConfigService) => SearchModuleOptions),
		config?: ConfigService,
	): SearchModuleOptions {
		if (typeof optionsOrFactory !== 'function') {
			return optionsOrFactory
		}

		if (!config) {
			throw new Error(
				'[SearchModule] register((config) => ...) requires ConfigModule (@turystack/nestjs-config) to be registered',
			)
		}

		return optionsOrFactory(config)
	}

	private static _resolveProviders(
		optionsOrFactory:
			| SearchModuleOptions
			| ((config: ConfigService) => SearchModuleOptions),
	): Provider[] {
		return [
			{
				inject: [
					{
						optional: true,
						token: ConfigService,
					},
				],
				provide: SEARCH_MODULE_OPTIONS,
				useFactory: (config?: ConfigService) =>
					SearchModule._resolveOptions(optionsOrFactory, config),
			},
			{
				inject: [
					SEARCH_MODULE_OPTIONS,
				],
				provide: SEARCH_ADAPTER,
				useFactory: (options: SearchModuleOptions) => {
					// Indexing the record with a union gives a parameter that is the
					// intersection of every arm; the mapped type above is what keeps
					// each factory on its own options.
					const factory = ADAPTERS[options.adapter] as
						| ((options: SearchModuleOptions) => Promise<SearchAdapter>)
						| undefined

					if (!factory) {
						throw new Error(
							`[SearchModule] unknown adapter "${options.adapter}" — known adapters: ${Object.keys(ADAPTERS).join(', ')}`,
						)
					}

					return factory(options)
				},
			},
		]
	}
}
