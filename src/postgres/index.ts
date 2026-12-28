/**
 * The PostgreSQL adapter: `tsvector` + `pg_trgm` on the domain's own table.
 *
 * @example
 * ```ts
 * import { searchIndexSql } from '@turystack/nestjs-search/postgres'
 * ```
 */
export {
	createPostgresSearchAdapter,
	PostgresSearchAdapter,
	type PostgresSearchAdapterOptions,
} from '@/postgres/postgres.adapter.js'
export {
	DOCUMENT_COLUMN,
	dropSearchIndexSql,
	type IndexLocation,
	searchIndexSql,
	TEXT_COLUMN,
	TEXT_SEARCH_CONFIG,
	UNACCENT_FUNCTION,
} from '@/postgres/postgres.sql.js'
