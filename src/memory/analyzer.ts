import type { SearchLanguage } from '@/search.types.js'

import { stemPortuguese } from '@/memory/portuguese.stemmer.js'
import { PORTUGUESE_STOPWORDS } from '@/memory/portuguese.stopwords.js'
import { normalizeText, wordsOf } from '@/text/normalize.js'

/**
 * The memory adapter's counterpart of PostgreSQL's
 * `to_tsvector('<language>', unaccent(text))`: the same words, in the same
 * positions, reduced to the same lexemes.
 *
 * Each word takes a position, a dropped stopword included, so a phrase keeps
 * its distances. A word with a digit is kept as written — PostgreSQL maps
 * numbers to the `simple` dictionary, which neither stems nor drops. What
 * this does not reproduce is PostgreSQL's parser on emails, URLs, hosts and
 * decimals: it splits them into words.
 */

/** Reduces one normalized word to its lexeme, or `undefined` for a stopword. */
export function lexemeOf(
	word: string,
	language: SearchLanguage,
): string | undefined {
	if (language === 'simple') {
		return word
	}

	const hasDigit = /\d/.test(word)

	if (hasDigit) {
		return word
	}

	const isStopword = PORTUGUESE_STOPWORDS.has(word)

	if (isStopword) {
		return undefined
	}

	return stemPortuguese(word)
}

export type Token = {
	lexeme: string
	/** 1-based, counting every word. */
	position: number
}

/** The lexemes of a text, with their positions. */
export function analyze(text: string, language: SearchLanguage): Token[] {
	const tokens: Token[] = []

	wordsOf(normalizeText(text)).forEach((word, index) => {
		const lexeme = lexemeOf(word, language)

		if (lexeme !== undefined) {
			tokens.push({
				lexeme,
				position: index + 1,
			})
		}
	})

	return tokens
}
