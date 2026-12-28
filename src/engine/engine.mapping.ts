import { textFields } from '@/define-index.js'
import type { AnySearchIndex } from '@/search.types.js'

/**
 * Two fields every engine document carries besides its own: the index name
 * and the document key, both `keyword`. One request over several indexes
 * sorts and resumes by them, whatever each index calls its key.
 */
export const INDEX_FIELD = 'search_index'
export const KEY_FIELD = 'search_key'

/**
 * Marks the stand-in a delete leaves in a version being reindexed, so the
 * load cannot bring the deleted document back. Purged before the swap, and
 * filtered out of every query in case one is written after the purge.
 */
export const TOMBSTONE_FIELD = 'search_tombstone'

/** The analyzer every text field is indexed and searched with. */
export const TEXT_ANALYZER = 'turystack_text'

/**
 * The analyzer of the `fuzzy` subfield: folded and lower-cased, never
 * stemmed or stopped. Typos are matched on the words as written — an edit
 * distance between stems (`tenis` → `ten`, `tecido` → `tec`) matches words
 * that look nothing alike. PostgreSQL's trigrams run on the raw text too.
 */
export const FUZZY_ANALYZER = 'turystack_fuzzy'

/** The subfield typo matching searches. */
export const FUZZY_SUBFIELD = 'fuzzy'

/**
 * The analysis of each language. `pt-br` is OpenSearch's `brazilian`
 * analyzer rebuilt to fold accents first — `Algodão` and `algodao` index the
 * same — like PostgreSQL's `unaccent` before the `portuguese` dictionary.
 * Folding before the stop filter means an accented stopword (`não`) is
 * kept, as on PostgreSQL.
 */
function analysis(language: AnySearchIndex['language']) {
	const filters =
		language === 'pt-br'
			? {
					turystack_stem: {
						language: 'brazilian',
						type: 'stemmer',
					},
					turystack_stop: {
						stopwords: '_brazilian_',
						type: 'stop',
					},
				}
			: {}

	return {
		analyzer: {
			[FUZZY_ANALYZER]: {
				filter: [
					'lowercase',
					'asciifolding',
				],
				tokenizer: 'standard',
				type: 'custom',
			},
			[TEXT_ANALYZER]: {
				filter: [
					'lowercase',
					'asciifolding',
					// Stopwords drop before stemming, as in OpenSearch's `brazilian`.
					...(language === 'pt-br'
						? [
								'turystack_stop',
								'turystack_stem',
							]
						: []),
				],
				tokenizer: 'standard',
				type: 'custom',
			},
		},
		filter: filters,
	}
}

const FIELD_MAPPING = {
	boolean: {
		type: 'boolean',
	},
	date: {
		type: 'date',
	},
	keyword: {
		type: 'keyword',
	},
	number: {
		type: 'double',
	},
} as const

/**
 * The settings and mapping of a physical index, from the declaration:
 * text fields analyzed (with a `keyword` subfield, for exact sorting later),
 * keyword / number / date / boolean as their engine types, tenant and key as
 * `keyword`. `dynamic: false`: an undeclared column is kept in `_source`,
 * returned with the document, and never indexed.
 */
export function indexMapping(index: AnySearchIndex): Record<string, unknown> {
	const properties: Record<string, unknown> = {
		[index.id]: {
			type: 'keyword',
		},
		[index.tenant]: {
			type: 'keyword',
		},
		[INDEX_FIELD]: {
			type: 'keyword',
		},
		[KEY_FIELD]: {
			type: 'keyword',
		},
		[TOMBSTONE_FIELD]: {
			type: 'boolean',
		},
	}

	for (const [field, definition] of Object.entries(index.fields)) {
		properties[field] =
			definition.type === 'text'
				? {
						analyzer: TEXT_ANALYZER,
						fields: {
							[FUZZY_SUBFIELD]: {
								analyzer: FUZZY_ANALYZER,
								type: 'text',
							},
							keyword: {
								ignore_above: 256,
								type: 'keyword',
							},
						},
						type: 'text',
					}
				: FIELD_MAPPING[definition.type]
	}

	return {
		mappings: {
			dynamic: false,
			properties,
		},
		settings: {
			analysis: analysis(index.language),
		},
	}
}

/**
 * `name^boost` for every text field — what a `multi_match` searches — or
 * `name.fuzzy^boost` for the typo fallback.
 */
export function boostedFields(
	index: AnySearchIndex,
	subfield?: string,
): string[] {
	return textFields(index).map((field) => {
		const definition = index.fields[field] as {
			boost: number
		}

		return `${field}${subfield ? `.${subfield}` : ''}^${definition.boost}`
	})
}
