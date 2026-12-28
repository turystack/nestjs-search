import type { SearchLanguage } from '@/search.types.js'

import { lexemeOf } from '@/memory/analyzer.js'
import type { QueryNode } from '@/text/websearch.js'

/**
 * Full-text matching and ranking for the memory adapter, in PostgreSQL's
 * terms: a document is a map of lexeme → positions (each with its weight
 * class), a query is the parsed term with its words stemmed, `matches` is
 * `@@` and `rankCd` is `ts_rank_cd` with normalization 0.
 */

/** Weight class index as `ts_rank_cd`'s weights array is ordered: D, C, B, A. */
export type WeightIndex = 0 | 1 | 2 | 3

export type DocumentVector = Map<
	string,
	{
		position: number
		weight: WeightIndex
	}[]
>

/** The parsed term with each word reduced to its lexeme. */
export type LexemeQuery =
	| {
			kind: 'and' | 'or'
			children: LexemeQuery[]
	  }
	| {
			kind: 'not'
			child: LexemeQuery
	  }
	| {
			kind: 'phrase'
			/** Lexemes with their offset from the first word of the phrase. */
			parts: {
				lexeme: string
				offset: number
			}[]
	  }
	| {
			kind: 'term'
			lexeme: string
	  }

/**
 * The parsed term in lexemes, stopwords dropped and the tree simplified the
 * way PostgreSQL cleans a tsquery: an AND or OR loses its empty operands, a
 * NOT of nothing is nothing. `undefined` when nothing is left — a term of
 * stopwords only, which matches nothing.
 */
export function toLexemeQuery(
	node: QueryNode,
	language: SearchLanguage,
): LexemeQuery | undefined {
	switch (node.kind) {
		case 'term': {
			const lexeme = lexemeOf(node.word, language)

			return lexeme === undefined
				? undefined
				: {
						kind: 'term',
						lexeme,
					}
		}
		case 'phrase': {
			const parts = node.words.flatMap((word, offset) => {
				const lexeme = lexemeOf(word, language)

				return lexeme === undefined
					? []
					: [
							{
								lexeme,
								offset,
							},
						]
			})
			const first = parts[0]

			if (!first) {
				return undefined
			}

			if (parts.length === 1) {
				return {
					kind: 'term',
					lexeme: first.lexeme,
				}
			}

			return {
				kind: 'phrase',
				parts: parts.map((part) => ({
					lexeme: part.lexeme,
					offset: part.offset - first.offset,
				})),
			}
		}
		case 'not': {
			const child = toLexemeQuery(node.child, language)

			return child === undefined
				? undefined
				: {
						child,
						kind: 'not',
					}
		}
		default: {
			const children = node.children
				.map((child) => toLexemeQuery(child, language))
				.filter((child): child is LexemeQuery => child !== undefined)

			if (children.length === 0) {
				return undefined
			}

			return children.length === 1
				? children[0]
				: {
						children,
						kind: node.kind,
					}
		}
	}
}

/** `vector @@ query`. */
export function matches(vector: DocumentVector, query: LexemeQuery): boolean {
	switch (query.kind) {
		case 'term':
			return vector.has(query.lexeme)
		case 'not':
			return !matches(vector, query.child)
		case 'and':
			return query.children.every((child) => matches(vector, child))
		case 'or':
			return query.children.some((child) => matches(vector, child))
		default: {
			const [first, ...rest] = query.parts

			return (vector.get(first?.lexeme as string) ?? []).some(({ position }) =>
				rest.every((part) =>
					(vector.get(part.lexeme) ?? []).some(
						(entry) => entry.position === position + part.offset,
					),
				),
			)
		}
	}
}

function lexemesOf(query: LexemeQuery, into: Set<string>): Set<string> {
	switch (query.kind) {
		case 'term':
			into.add(query.lexeme)
			break
		case 'phrase':
			for (const part of query.parts) {
				into.add(part.lexeme)
			}
			break
		case 'not':
			lexemesOf(query.child, into)
			break
		default:
			for (const child of query.children) {
				lexemesOf(child, into)
			}
	}

	return into
}

/**
 * Whether the lexemes seen so far satisfy the query, the test
 * `ts_rank_cd`'s cover search runs. A phrase counts as its words being
 * present; its distances are not checked here.
 */
function satisfied(query: LexemeQuery, seen: Set<string>): boolean {
	switch (query.kind) {
		case 'term':
			return seen.has(query.lexeme)
		case 'phrase':
			return query.parts.every((part) => seen.has(part.lexeme))
		case 'not':
			return !satisfied(query.child, seen)
		case 'and':
			return query.children.every((child) => satisfied(child, seen))
		default:
			return query.children.some((child) => satisfied(child, seen))
	}
}

type Entry = {
	lexemes: Set<string>
	position: number
	weight: WeightIndex
}

/**
 * `ts_rank_cd(weights, vector, query)`, normalization 0: the sum, over each
 * minimal cover of the query in the document, of its entries' harmonic weight
 * damped by the words between them. A single-word query scores the sum of
 * its occurrences' weights. Returned in single precision, as PostgreSQL's
 * `real`.
 */
export function rankCd(
	vector: DocumentVector,
	query: LexemeQuery,
	weights: readonly [
		number,
		number,
		number,
		number,
	],
): number {
	const byPosition = new Map<number, Entry>()

	for (const lexeme of lexemesOf(query, new Set())) {
		for (const { position, weight } of vector.get(lexeme) ?? []) {
			const entry = byPosition.get(position)

			if (entry) {
				entry.lexemes.add(lexeme)
			} else {
				byPosition.set(position, {
					lexemes: new Set([
						lexeme,
					]),
					position,
					weight,
				})
			}
		}
	}

	const doc = [
		...byPosition.values(),
	].sort((left, right) => left.position - right.position)

	if (doc.length === 0) {
		return 0
	}

	const inverse = weights.map((weight) => 1 / Math.fround(weight))
	let total = 0
	let from = 0

	while (from < doc.length) {
		// Upper bound: the first entry at which the query is satisfied.
		const seen = new Set<string>()
		let end = -1

		for (let index = from; index < doc.length; index++) {
			for (const lexeme of (doc[index] as Entry).lexemes) {
				seen.add(lexeme)
			}

			const isSatisfied = satisfied(query, seen)

			if (isSatisfied) {
				end = index
				break
			}
		}

		if (end === -1) {
			break
		}

		// Lower bound: walking back from it, the first entry that satisfies it.
		const back = new Set<string>()
		let begin = end

		for (let index = end; index >= from; index--) {
			for (const lexeme of (doc[index] as Entry).lexemes) {
				back.add(lexeme)
			}

			const isSatisfied = satisfied(query, back)

			if (isSatisfied) {
				begin = index
				break
			}
		}

		let inverseSum = 0

		for (let index = begin; index <= end; index++) {
			inverseSum += inverse[(doc[index] as Entry).weight] as number
		}

		const entries = end - begin
		const coverPosition = (entries + 1) / inverseSum
		let noise =
			(doc[end] as Entry).position - (doc[begin] as Entry).position - entries

		if (noise < 0) {
			noise = Math.trunc(entries / 2)
		}

		total += coverPosition / (1 + noise)
		from = begin + 1
	}

	return Math.fround(total)
}
