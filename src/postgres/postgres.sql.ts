import { rankWeights, textFields } from '@/define-index.js'
import type { AnySearchIndex, SearchLanguage } from '@/search.types.js'

/** The generated `tsvector` column every searchable table gets. */
export const DOCUMENT_COLUMN = 'search_document'

/** The generated text column typo matching runs on, behind a trigram index. */
export const TEXT_COLUMN = 'search_text'

/**
 * The immutable wrapper around `unaccent`. A generated column only takes
 * immutable expressions, and `unaccent(text)` is only stable — it looks its
 * dictionary up by name. Naming the dictionary makes the result fixed.
 */
export const UNACCENT_FUNCTION = 'turystack_search_unaccent'

/** The text search configuration of each language. */
export const TEXT_SEARCH_CONFIG: Record<SearchLanguage, string> = {
	'pt-br': 'portuguese',
	simple: 'simple',
}

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/

/** A double-quoted identifier, refused unless lower snake_case. */
export function quoteIdent(name: string): string {
	const isIdentifier = IDENTIFIER.test(name)

	if (!isIdentifier) {
		throw new Error(
			`[nestjs-search] "${name}" is not a lower snake_case identifier`,
		)
	}

	return `"${name}"`
}

/** Where an index lives: schema and table. */
export type IndexLocation = {
	/** Defaults to `public`. */
	schema?: string
	/** Defaults to the index name. */
	table?: string
	/** The schema `unaccent` lives in. Defaults to `public`. */
	unaccentSchema?: string
}

export function qualifiedTable(
	index: AnySearchIndex,
	location: IndexLocation,
): string {
	return `${quoteIdent(location.schema ?? 'public')}.${quoteIdent(location.table ?? index.name)}`
}

/** `schema.turystack_search_unaccent` — in the schema of the table. */
export function unaccentFunction(location: IndexLocation): string {
	return `${quoteIdent(location.schema ?? 'public')}.${quoteIdent(UNACCENT_FUNCTION)}`
}

/**
 * The SQL that makes a table searchable, as separate statements, in order:
 *
 * 1. the `unaccent` and `pg_trgm` extensions (both available on RDS);
 * 2. the immutable `unaccent` wrapper;
 * 3. `search_document`, a `tsvector` generated from the text fields — each
 *    with its weight class (`A` for the highest boost), unaccented and
 *    analyzed in the index's language;
 * 4. `search_text`, the text fields unaccented and lower-cased, for typo
 *    matching;
 * 5. a GIN index on each: `tsvector_ops` for the term, `gin_trgm_ops` for
 *    typos.
 *
 * The columns are `GENERATED ALWAYS … STORED`: the database keeps them in step
 * with the row, in the same transaction, so there is no indexing to run. Put
 * the statements in a custom migration (`drizzle-kit generate --custom`); a
 * change to the fields is a new migration that drops and re-adds the two
 * columns.
 *
 * @example
 * ```ts
 * import { searchIndexSql } from '@turystack/nestjs-search/postgres'
 *
 * console.log(searchIndexSql(productIndex).join(';\n\n'))
 * ```
 */
export function searchIndexSql(
	index: AnySearchIndex,
	location: IndexLocation = {},
): string[] {
	const table = qualifiedTable(index, location)
	const tableName = location.table ?? index.name
	const unaccentSchema = quoteIdent(location.unaccentSchema ?? 'public')
	const wrapper = unaccentFunction(location)
	const config = TEXT_SEARCH_CONFIG[index.language]
	const { classes } = rankWeights(index)
	const fields = textFields(index)
	const vector = fields
		.map(
			(field) =>
				`setweight(to_tsvector('${config}'::regconfig, ${wrapper}(coalesce(${quoteIdent(field)}, ''))), '${classes[field]}')`,
		)
		.join(' || ')
	const text = fields
		.map((field) => `coalesce(${quoteIdent(field)}, '')`)
		.join(` || ' ' || `)

	return [
		'CREATE EXTENSION IF NOT EXISTS unaccent',
		'CREATE EXTENSION IF NOT EXISTS pg_trgm',
		`CREATE OR REPLACE FUNCTION ${wrapper}(text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $$ SELECT ${unaccentSchema}.unaccent('${location.unaccentSchema ?? 'public'}.unaccent'::regdictionary, $1) $$`,
		`ALTER TABLE ${table} ADD COLUMN ${quoteIdent(DOCUMENT_COLUMN)} tsvector GENERATED ALWAYS AS (${vector}) STORED`,
		`ALTER TABLE ${table} ADD COLUMN ${quoteIdent(TEXT_COLUMN)} text GENERATED ALWAYS AS (lower(${wrapper}(${text}))) STORED`,
		`CREATE INDEX ${quoteIdent(`${tableName}_${DOCUMENT_COLUMN}_idx`)} ON ${table} USING gin (${quoteIdent(DOCUMENT_COLUMN)})`,
		`CREATE INDEX ${quoteIdent(`${tableName}_${TEXT_COLUMN}_idx`)} ON ${table} USING gin (${quoteIdent(TEXT_COLUMN)} gin_trgm_ops)`,
	]
}

/** The SQL that undoes {@link searchIndexSql} on the table (the down migration). */
export function dropSearchIndexSql(
	index: AnySearchIndex,
	location: IndexLocation = {},
): string[] {
	const table = qualifiedTable(index, location)

	return [
		`ALTER TABLE ${table} DROP COLUMN IF EXISTS ${quoteIdent(TEXT_COLUMN)}`,
		`ALTER TABLE ${table} DROP COLUMN IF EXISTS ${quoteIdent(DOCUMENT_COLUMN)}`,
	]
}
