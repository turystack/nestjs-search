import type {
	DateRange,
	List,
	PaginatedResponse,
	Pagination,
	Range,
	SearchMode,
	Sort,
} from '@turystack/query-dsl'
import type { z } from 'zod'

import type { ElasticsearchAdapterOptions } from '@/elasticsearch/elasticsearch.adapter.js'
import type { OpenSearchAdapterOptions } from '@/opensearch/opensearch.adapter.js'

// ---------------------------------------------------------------------------
// Index declaration
// ---------------------------------------------------------------------------

/** What a declared field is searched, filtered or sorted as. */
export type SearchFieldType = 'boolean' | 'date' | 'keyword' | 'number' | 'text'

/**
 * A field as `defineIndex` accepts it: the type alone, or `{ type: 'text',
 * boost }` to weigh a text field above the others.
 */
export type SearchFieldDefinition =
	| SearchFieldType
	| {
			boost?: number
			type: 'text'
	  }
	| {
			type: Exclude<SearchFieldType, 'text'>
	  }

/** A field once normalized: always an object, `boost` always set on text. */
export type SearchField =
	| {
			boost: number
			type: 'text'
	  }
	| {
			type: Exclude<SearchFieldType, 'text'>
	  }

/** The languages an index analyzes its text in. */
export type SearchLanguage = 'pt-br' | 'simple'

/** The object schema of an indexed document. */
export type SearchDocumentSchema = z.ZodObject

/** The keys of the document a schema describes. */
export type DocumentKey<TSchema extends SearchDocumentSchema> =
	keyof z.infer<TSchema> & string

/** The `fields` map `defineIndex` accepts for a schema. */
export type SearchFieldsFor<TSchema extends SearchDocumentSchema> = {
	[K in DocumentKey<TSchema>]?: SearchFieldDefinition
}

/** What `defineIndex(name, definition)` takes. */
export type SearchIndexDefinition<
	TSchema extends SearchDocumentSchema,
	TFields extends SearchFieldsFor<TSchema>,
> = {
	/** Declared fields: what is searched, filtered, sorted and faceted. */
	fields: TFields
	/**
	 * The document's key. Defaults to `<name>_id`, the primary key every
	 * table is born with.
	 */
	id?: DocumentKey<TSchema>
	/** The language the text fields are analyzed in. */
	language: SearchLanguage
	/** The indexed document. */
	schema: TSchema
	/**
	 * The field that scopes every write and every query. Required: a query
	 * without a tenant is refused (`search.tenant_required`).
	 */
	tenant: DocumentKey<TSchema>
}

/**
 * A declared index. Built by `defineIndex`; the type parameters carry the
 * document and the fields so a query is checked against them.
 */
export type SearchIndex<
	TName extends string = string,
	TDocument extends Record<string, unknown> = Record<string, unknown>,
	TFields extends Record<string, SearchFieldDefinition | undefined> = Record<
		string,
		SearchFieldDefinition | undefined
	>,
> = {
	/** The schema's keys: the columns an engine reads a document back from. */
	readonly columns: readonly string[]
	/** The fields as declared, kept for the types. */
	readonly declared: TFields
	/** Every declared field, normalized. */
	readonly fields: Readonly<Record<string, SearchField>>
	readonly id: string
	readonly language: SearchLanguage
	readonly name: TName
	readonly schema: z.ZodType<TDocument>
	readonly tenant: string
}

// biome-ignore lint/suspicious/noExplicitAny: any index, whatever its document.
export type AnySearchIndex = SearchIndex<string, any, any>

type TypeOf<TDefinition> = TDefinition extends SearchFieldType
	? TDefinition
	: TDefinition extends {
				type: infer TType
			}
		? TType
		: never

/** The declared fields of an index whose type is `TType`. */
export type FieldsOfType<
	TIndex extends AnySearchIndex,
	TType extends SearchFieldType,
> = {
	[K in keyof TIndex['declared']]-?: TypeOf<
		NonNullable<TIndex['declared'][K]>
	> extends TType
		? K
		: never
}[keyof TIndex['declared']] &
	string

/** The document an index holds. */
export type DocumentOf<TIndex extends AnySearchIndex> = z.infer<
	TIndex['schema']
>

// ---------------------------------------------------------------------------
// Query
// ---------------------------------------------------------------------------

/** A filter value, by the type of the field it filters. */
export type SearchFilterValue<TType extends SearchFieldType> =
	TType extends 'keyword'
		? List<string>
		: TType extends 'number'
			? Range
			: TType extends 'date'
				? DateRange
				: TType extends 'boolean'
					? boolean
					: never

/** The filters an index accepts: one query-dsl value per filterable field. */
export type SearchFilters<TIndex extends AnySearchIndex> = {
	[K in FieldsOfType<
		TIndex,
		'boolean' | 'date' | 'keyword' | 'number'
	>]?: SearchFilterValue<TypeOf<NonNullable<TIndex['declared'][K]>>>
}

/**
 * The term, as a string or as query-dsl's `Search`.
 *
 * The text is read in web-search syntax: words are ANDed, `or` between
 * words is OR, `-word` excludes, `"two words"` is a phrase. From a `Search`,
 * `mode: 'exact'` reads the whole term as one phrase; `contains` and
 * `starts_with` read it as written. `fields`, when present, must name every
 * text field of the index — narrowing to one is not offered yet.
 */
export type SearchTerm =
	| string
	| {
			fields?: readonly string[]
			mode?: SearchMode
			term: string
	  }

/** One value of a facet and how many results hold it. */
export type FacetBucket = {
	count: number
	value: string
}

/** The facets of a result, by field. */
export type SearchFacets<TField extends string = string> = Record<
	TField,
	FacetBucket[]
>

/** What `SearchService.query` takes. */
export type SearchQuery<TIndex extends AnySearchIndex> = {
	/** Most buckets per facet. Defaults to 20. */
	facetLimit?: number
	/**
	 * `keyword` fields to count. Each field is counted over the term, the
	 * tenant and every filter except its own, so a filtered facet still lists
	 * its other values.
	 */
	facets?: readonly FieldsOfType<TIndex, 'keyword'>[]
	filters?: SearchFilters<TIndex>
	/** The instant relative dates resolve against. Defaults to now. */
	now?: Date
	/** Defaults to the first page of 10. */
	pagination?: Pagination
	search?: SearchTerm
	/**
	 * Explicit order. Without it, results come by relevance when there is a
	 * term, and by key when there is not. The key always breaks ties.
	 */
	sort?: Sort<FieldsOfType<TIndex, 'boolean' | 'date' | 'keyword' | 'number'>>
	/** From the token's scope, never from the request body. */
	tenant: string | null | undefined
	/** IANA zone calendar dates resolve in. Defaults to `UTC`. */
	timeZone?: string
}

/** What `SearchService.query` returns: the page, plus the facets asked for. */
export type SearchResult<
	TDocument,
	TFacet extends string = string,
> = PaginatedResponse<TDocument> & {
	facets: SearchFacets<TFacet>
}

/** One hit of `queryMany`: the document and the index it came from. */
export type SearchManyHit<TIndexes extends readonly AnySearchIndex[]> = {
	[K in keyof TIndexes]: {
		document: DocumentOf<TIndexes[K]>
		index: TIndexes[K]['name']
	}
}[number]

type IndexNamed<
	TIndexes extends readonly AnySearchIndex[],
	TName extends string,
> = Extract<
	TIndexes[number],
	{
		name: TName
	}
>

/** What `SearchService.queryMany` takes: one term over several indexes. */
export type SearchManyQuery<TIndexes extends readonly AnySearchIndex[]> = {
	facetLimit?: number
	/** Facets per index; counted per index, never merged. */
	facets?: {
		[N in TIndexes[number]['name']]?: readonly FieldsOfType<
			IndexNamed<TIndexes, N>,
			'keyword'
		>[]
	}
	/** Filters per index. */
	filters?: {
		[N in TIndexes[number]['name']]?: SearchFilters<IndexNamed<TIndexes, N>>
	}
	now?: Date
	pagination?: Pagination
	search?: SearchTerm
	tenant: string | null | undefined
	timeZone?: string
}

/** What `SearchService.queryMany` returns. Ordered by relevance across indexes. */
export type SearchManyResult<TIndexes extends readonly AnySearchIndex[]> =
	PaginatedResponse<SearchManyHit<TIndexes>> & {
		facets: {
			[N in TIndexes[number]['name']]?: SearchFacets
		}
	}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** One operation of `SearchService.bulk`. */
export type SearchWrite<TDocument> =
	| {
			document: TDocument
			operation: 'index'
	  }
	| {
			id: string
			operation: 'remove'
	  }

// ---------------------------------------------------------------------------
// Module
// ---------------------------------------------------------------------------

/** Anything that runs a parameterized statement: a `pg` Pool or Client. */
export type PostgresQueryable = {
	query(
		text: string,
		values?: unknown[],
	): Promise<{
		rows: Record<string, unknown>[]
	}>
}

/** Connection and layout for the PostgreSQL adapter. */
export type PostgresSearchOptions = (
	| {
			/** An existing pool — the one `nestjs-database` opened, for one pool per app. */
			client: PostgresQueryable
	  }
	| {
			/** A connection URL; the adapter opens and closes its own pool. */
			url: string
	  }
) & {
	/** The schema the tables live in. Defaults to `public`. */
	schema?: string
	/** Table per index, when it is not named after the index. */
	tables?: Record<string, string>
	/** The schema `unaccent` was created in. Defaults to `public`. */
	unaccentSchema?: string
}

/** Typo tolerance, shared by every adapter. */
export type SearchFuzzyOptions = {
	/**
	 * Word similarity (pg_trgm's measure, 0–1) a result needs to match by
	 * typo alone, on PostgreSQL and memory. OpenSearch and Elasticsearch match
	 * typos by edit distance (`fuzziness: AUTO`) and ignore it. Defaults to 0.6. On PostgreSQL a value below the server's
	 * `pg_trgm.word_similarity_threshold` (0.6 unless changed) has no effect:
	 * the index lookup already filters at that threshold.
	 */
	threshold?: number
}

/** Options for {@link SearchModule.register}. */
export type SearchModuleOptions =
	| {
			adapter: 'memory'
			fuzzy?: SearchFuzzyOptions | false
			/** Largest page `limit` served; more is `search.invalid_query`. Defaults to 100. */
			maxLimit?: number
			/** Every index the app queries; any other is `search.index_missing`. */
			indexes: readonly AnySearchIndex[]
	  }
	| {
			adapter: 'postgres'
			fuzzy?: SearchFuzzyOptions | false
			/** Largest page `limit` served; more is `search.invalid_query`. Defaults to 100. */
			maxLimit?: number
			indexes: readonly AnySearchIndex[]
			postgres: PostgresSearchOptions
	  }
	| {
			adapter: 'opensearch'
			fuzzy?: SearchFuzzyOptions | false
			/** Largest page `limit` served; more is `search.invalid_query`. Defaults to 100. */
			maxLimit?: number
			indexes: readonly AnySearchIndex[]
			opensearch: OpenSearchAdapterOptions
	  }
	| {
			adapter: 'elasticsearch'
			elasticsearch: ElasticsearchAdapterOptions
			fuzzy?: SearchFuzzyOptions | false
			/** Largest page `limit` served; more is `search.invalid_query`. Defaults to 100. */
			maxLimit?: number
			indexes: readonly AnySearchIndex[]
	  }

/** The adapter names `SearchModule.register` knows. */
export type SearchAdapterName = SearchModuleOptions['adapter']
