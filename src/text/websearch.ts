import { normalizeText, wordsOf } from '@/text/normalize.js'

/**
 * A parsed term, in the shape of PostgreSQL's `websearch_to_tsquery`. Words
 * are normalized (unaccented, lower-cased) and not yet stemmed: stemming is
 * the adapter's, by the index's language.
 */
export type QueryNode =
	| {
			kind: 'and'
			children: QueryNode[]
	  }
	| {
			kind: 'not'
			child: QueryNode
	  }
	| {
			kind: 'or'
			children: QueryNode[]
	  }
	| {
			kind: 'phrase'
			words: string[]
	  }
	| {
			kind: 'term'
			word: string
	  }

export type ParsedTerm = {
	/** Whether the term used `or` or `-word`. */
	advanced: boolean
	/** The tree; `undefined` when the term holds no word. */
	node?: QueryNode
	/** The words not excluded, in order — the typo term is made of them. */
	positive: string[]
}

type Operand = {
	negated: boolean
	node: QueryNode
}

function operandOf(text: string, negated: boolean): Operand | undefined {
	const words = wordsOf(normalizeText(text))

	if (words.length === 0) {
		return undefined
	}

	return {
		negated,
		node:
			words.length === 1
				? {
						kind: 'term',
						word: words[0] as string,
					}
				: {
						kind: 'phrase',
						words,
					},
	}
}

function collapse(
	kind: 'and' | 'or',
	children: QueryNode[],
): QueryNode | undefined {
	if (children.length === 0) {
		return undefined
	}

	return children.length === 1
		? children[0]
		: {
				children,
				kind,
			}
}

/**
 * Reads a term in web-search syntax, the grammar of `websearch_to_tsquery`:
 *
 * - words are ANDed: `camiseta azul`;
 * - `or` between words is OR, and binds looser than AND: `a b or c` is
 *   `(a AND b) OR c`;
 * - `-word` and `-"a phrase"` exclude;
 * - `"two words"` is a phrase: the words in that order;
 * - any other punctuation separates words.
 *
 * A word glued by punctuation (`azul-marinho`) reads as a phrase of its
 * parts. Every adapter reads a term through this same tree, so the same text
 * means the same thing on each of them.
 */
export function parseWebsearch(text: string): ParsedTerm {
	const groups: Operand[][] = [
		[],
	]
	let advanced = false
	let index = 0

	while (index < text.length) {
		const character = text[index] as string

		const isWhitespace = /\s/.test(character)

		if (isWhitespace) {
			index += 1
			continue
		}

		let negated = false

		while (text[index] === '-') {
			negated = true
			index += 1
		}

		if (text[index] === '"') {
			const close = text.indexOf('"', index + 1)
			const end = close === -1 ? text.length : close
			const operand = operandOf(text.slice(index + 1, end), negated)

			if (operand) {
				groups.at(-1)?.push(operand)
			}

			index = end + 1
			continue
		}

		let end = index

		while (end < text.length) {
			const isChunkBoundary = /[\s"]/.test(text[end] as string)

			if (isChunkBoundary) {
				break
			}

			end += 1
		}

		const chunk = text.slice(index, end)

		index = end

		const isOrKeyword = chunk.toLowerCase() === 'or'

		if (!negated && isOrKeyword) {
			advanced = true
			groups.push([])
			continue
		}

		const operand = operandOf(chunk, negated)

		if (operand) {
			groups.at(-1)?.push(operand)
		}
	}

	const positive: string[] = []
	const alternatives: QueryNode[] = []

	for (const group of groups) {
		const children: QueryNode[] = []

		for (const operand of group) {
			if (operand.negated) {
				advanced = true
				children.push({
					child: operand.node,
					kind: 'not',
				})
				continue
			}

			children.push(operand.node)
			positive.push(
				...(operand.node.kind === 'term'
					? [
							operand.node.word,
						]
					: operand.node.kind === 'phrase'
						? operand.node.words
						: []),
			)
		}

		const node = collapse('and', children)

		if (node) {
			alternatives.push(node)
		}
	}

	const node = collapse('or', alternatives)

	return node
		? {
				advanced,
				node,
				positive,
			}
		: {
				advanced,
				positive,
			}
}
