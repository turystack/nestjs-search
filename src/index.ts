/**
 * The engine-neutral surface: declaring an index, the module, the service,
 * the error catalogue and the adapter contract. Each engine lives behind its
 * own entry point — `@turystack/nestjs-search/postgres` and `/memory` — so an
 * app that runs one never resolves the other's dependencies.
 */

export { defineIndex } from '@/define-index.js'
export type {
	AdapterFilter,
	AdapterMatch,
	AdapterSearchHit,
	AdapterSearchManyRequest,
	AdapterSearchManyResult,
	AdapterSearchRequest,
	AdapterSearchResult,
	SearchAdapter,
	SearchBoundary,
	SearchIndexLifecycle,
	SortKey,
	SortKeyKind,
	WriteResult,
	WriteTarget,
} from '@/search.adapter.interface.js'
export {
	SCORE_FIELD,
	SEARCH_ADAPTER,
	SEARCH_MODULE_OPTIONS,
} from '@/search.constants.js'
export {
	type SearchErrorCode,
	SearchIndexMissingError,
	SearchInvalidQueryError,
	SearchReindexInProgressError,
	SearchTenantRequiredError,
	SearchUnavailableError,
} from '@/search.errors.js'
export { SearchModule } from '@/search.module.js'
export {
	type ReindexResult,
	SearchService,
	type SearchServiceOptions,
} from '@/search.service.js'
export type {
	AnySearchIndex,
	DocumentOf,
	FacetBucket,
	FieldsOfType,
	PostgresQueryable,
	PostgresSearchOptions,
	SearchAdapterName,
	SearchFacets,
	SearchField,
	SearchFieldDefinition,
	SearchFieldType,
	SearchFilters,
	SearchFilterValue,
	SearchFuzzyOptions,
	SearchIndex,
	SearchIndexDefinition,
	SearchLanguage,
	SearchManyHit,
	SearchManyQuery,
	SearchManyResult,
	SearchModuleOptions,
	SearchQuery,
	SearchResult,
	SearchTerm,
	SearchWrite,
} from '@/search.types.js'

export type { QueryNode } from '@/text/websearch.js'
