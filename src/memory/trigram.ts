import { normalizeText, wordsOf } from '@/text/normalize.js'

/**
 * pg_trgm's `word_similarity(term, text)`, for the memory adapter's typo
 * matching: the greatest similarity between the term's trigrams and any
 * continuous run of the text's trigrams.
 *
 * A port of pg_trgm's `calc_word_similarity` / `iterate_word_similarity`
 * (non-strict), arithmetic in single precision like the C code, so a
 * threshold of 0.6 admits and refuses the same pairs on both adapters.
 */

/** The trigrams of every word, in order, each word padded `"  w "`. */
function trigrams(text: string): string[] {
	const result: string[] = []

	for (const word of wordsOf(normalizeText(text))) {
		const padded = `  ${word} `

		for (let index = 0; index + 3 <= padded.length; index++) {
			result.push(padded.slice(index, index + 3))
		}
	}

	return result
}

const f32 = Math.fround

function similarity(count: number, length1: number, length2: number): number {
	return f32(f32(count) / f32(length1 + length2 - count))
}

export function wordSimilarity(term: string, text: string): number {
	const termTrigrams = new Set(trigrams(term))
	const textTrigrams = trigrams(text)

	if (termTrigrams.size === 0 || textTrigrams.length === 0) {
		return 0
	}

	const ulen1 = termTrigrams.size
	const lastPosition = new Map<string, number>()
	let ulen2 = 0
	let count = 0
	let lower = -1
	let max = 0

	for (let index = 0; index < textTrigrams.length; index++) {
		const trigram = textTrigrams[index] as string
		const found = termTrigrams.has(trigram)

		if (lower >= 0 || found) {
			const seenBefore = lastPosition.has(trigram)

			if (!seenBefore) {
				ulen2 += 1

				if (found) {
					count += 1
				}
			}

			lastPosition.set(trigram, index)
		}

		if (!found) {
			continue
		}

		const upper = index

		if (lower === -1) {
			lower = index
			ulen2 = 1
		}

		let current = similarity(count, ulen1, ulen2)
		let candidateCount = count
		let candidateUlen2 = ulen2
		const previousLower = lower

		for (
			let candidateLower = lower;
			candidateLower <= upper;
			candidateLower++
		) {
			const candidate = similarity(candidateCount, ulen1, candidateUlen2)

			if (candidate > current) {
				current = candidate
				ulen2 = candidateUlen2
				lower = candidateLower
				count = candidateCount
			}

			const dropped = textTrigrams[candidateLower] as string
			const droppedLastSeenHere = lastPosition.get(dropped) === candidateLower

			if (droppedLastSeenHere) {
				candidateUlen2 -= 1

				const droppedIsInTerm = termTrigrams.has(dropped)

				if (droppedIsInTerm) {
					candidateCount -= 1
				}
			}
		}

		max = Math.max(max, current)

		for (
			let droppedPosition = previousLower;
			droppedPosition < lower;
			droppedPosition++
		) {
			const dropped = textTrigrams[droppedPosition] as string
			const droppedLastSeenHere = lastPosition.get(dropped) === droppedPosition

			if (droppedLastSeenHere) {
				lastPosition.delete(dropped)
			}
		}
	}

	return max
}
