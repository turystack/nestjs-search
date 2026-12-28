/** DI token for the active {@link SearchAdapter}. */
export const SEARCH_ADAPTER = Symbol('SEARCH_ADAPTER')

/** DI token for the resolved {@link SearchModuleOptions}. */
export const SEARCH_MODULE_OPTIONS = Symbol('SEARCH_MODULE_OPTIONS')

/** The sort field that means relevance. */
export const SCORE_FIELD = '_score'

/** Buckets per facet when the query does not say. */
export const DEFAULT_FACET_LIMIT = 20

/** Word similarity a typo-only match needs when the module does not say. */
export const DEFAULT_FUZZY_THRESHOLD = 0.6

/** Scope name every span of this library is recorded under. */
export const TRACER_NAME = '@turystack/nestjs-search'

/**
 * Names the adapters write beside the document: the engines' `search_index`
 * and `search_key` on every stored document, `search_tombstone` on the marker
 * a delete leaves in a version being reindexed, PostgreSQL's generated
 * `search_document` and `search_text` columns. A schema key with one of these
 * names would be overwritten or collide with the migration, so `defineIndex`
 * refuses it. `define-index.test.ts` pins this list to the adapters' own
 * constants.
 */
export const RESERVED_COLUMNS: ReadonlySet<string> = new Set([
	'search_document',
	'search_index',
	'search_key',
	'search_text',
	'search_tombstone',
])

/** Largest page `query` and `queryMany` serve when the module does not say. */
export const DEFAULT_MAX_LIMIT = 100
