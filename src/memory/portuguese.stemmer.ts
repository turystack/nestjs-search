/**
 * The Snowball Portuguese stemmer — the algorithm behind PostgreSQL's
 * `portuguese_stem` dictionary — so the memory adapter reduces words to the
 * lexemes PostgreSQL stores: `camisetas` → `camiset`, `algodao` → `algoda`.
 *
 * Ported from the published algorithm
 * (snowballstem.org/algorithms/portuguese/stemmer.html). The suffix lists keep
 * their accents: the adapters stem unaccented words, so an accented suffix
 * (`ável`, `ação`) never matches — exactly as on PostgreSQL, where `unaccent`
 * runs before the stemmer.
 */

const VOWELS = new Set('aeiouáéíóúâêô')

const isVowel = (character: string) => VOWELS.has(character)

/** RV, R1 and R2 as start offsets; the word's length when empty. */
function regions(word: string): {
	r1: number
	r2: number
	rv: number
} {
	const length = word.length
	// Snowball's `gopast v gopast non-v` from `from`: the offset after the
	// first non-vowel that follows a vowel, or the end.
	const afterVowelThenConsonant = (from: number) => {
		let index = from

		while (index < length) {
			const isVowelHere = isVowel(word[index])

			if (isVowelHere) {
				break
			}

			index += 1
		}

		index += 1

		while (index < length) {
			const isVowelHere = isVowel(word[index])

			if (!isVowelHere) {
				break
			}

			index += 1
		}

		return Math.min(index + 1, length)
	}
	const gopast = (from: number, vowel: boolean) => {
		for (let index = from; index < length; index++) {
			const isWantedKind = isVowel(word[index]) === vowel

			if (isWantedKind) {
				return index + 1
			}
		}

		return undefined
	}

	let rv: number | undefined

	if (length >= 2) {
		const firstIsVowel = isVowel(word[0])
		const secondIsVowel = isVowel(word[1])

		if (firstIsVowel) {
			rv = !secondIsVowel ? gopast(2, true) : gopast(2, false)
		} else {
			rv = !secondIsVowel ? gopast(2, true) : 3
		}
	}

	const r1 = afterVowelThenConsonant(0)
	const r2 = afterVowelThenConsonant(r1)

	return {
		r1,
		r2,
		rv: Math.min(rv ?? length, length),
	}
}

/** The longest suffix of `word` in `suffixes`, or `undefined`. */
function longest(
	word: string,
	suffixes: readonly string[],
): string | undefined {
	let found: string | undefined

	for (const suffix of suffixes) {
		const endsWithSuffix = word.endsWith(suffix)

		if (
			endsWithSuffix &&
			(found === undefined || suffix.length > found.length)
		) {
			found = suffix
		}
	}

	return found
}

const STEP1_DELETE = [
	'eza',
	'ezas',
	'ico',
	'ica',
	'icos',
	'icas',
	'ismo',
	'ismos',
	'ável',
	'ível',
	'ista',
	'istas',
	'oso',
	'osa',
	'osos',
	'osas',
	'amento',
	'amentos',
	'imento',
	'imentos',
	'adora',
	'ador',
	'ação',
	'adoras',
	'adores',
	'ações',
	'ante',
	'antes',
	'ância',
]
const STEP1_LOG = [
	'logia',
	'logias',
]
const STEP1_U = [
	'ução',
	'uções',
]
const STEP1_ENTE = [
	'ência',
	'ências',
]
const STEP1_IDADE = [
	'idade',
	'idades',
]
const STEP1_IVA = [
	'iva',
	'ivo',
	'ivas',
	'ivos',
]
const STEP1_IRA = [
	'ira',
	'iras',
]
const STEP1 = [
	...STEP1_DELETE,
	...STEP1_LOG,
	...STEP1_U,
	...STEP1_ENTE,
	'amente',
	'mente',
	...STEP1_IDADE,
	...STEP1_IVA,
	...STEP1_IRA,
]

const VERB_SUFFIXES = [
	'ada',
	'ida',
	'ia',
	'aria',
	'eria',
	'iria',
	'ará',
	'ara',
	'erá',
	'era',
	'irá',
	'ava',
	'asse',
	'esse',
	'isse',
	'aste',
	'este',
	'iste',
	'ei',
	'arei',
	'erei',
	'irei',
	'am',
	'iam',
	'ariam',
	'eriam',
	'iriam',
	'aram',
	'eram',
	'iram',
	'avam',
	'em',
	'arem',
	'erem',
	'irem',
	'assem',
	'essem',
	'issem',
	'ado',
	'ido',
	'ando',
	'endo',
	'indo',
	'arão',
	'erão',
	'irão',
	'ar',
	'er',
	'ir',
	'as',
	'adas',
	'idas',
	'ias',
	'arias',
	'erias',
	'irias',
	'arás',
	'aras',
	'erás',
	'eras',
	'irás',
	'avas',
	'es',
	'ardes',
	'erdes',
	'irdes',
	'ares',
	'eres',
	'ires',
	'asses',
	'esses',
	'isses',
	'astes',
	'estes',
	'istes',
	'is',
	'ais',
	'eis',
	'íeis',
	'aríeis',
	'eríeis',
	'iríeis',
	'áreis',
	'areis',
	'éreis',
	'ereis',
	'íreis',
	'ireis',
	'ásseis',
	'ésseis',
	'ísseis',
	'áveis',
	'ados',
	'idos',
	'ámos',
	'amos',
	'íamos',
	'aríamos',
	'eríamos',
	'iríamos',
	'áramos',
	'éramos',
	'íramos',
	'ávamos',
	'emos',
	'aremos',
	'eremos',
	'iremos',
	'ássemos',
	'êssemos',
	'íssemos',
	'imos',
	'armos',
	'ermos',
	'irmos',
	'eu',
	'iu',
	'ou',
	'ira',
	'iras',
]

const RESIDUAL = [
	'os',
	'a',
	'i',
	'o',
	'á',
	'í',
	'ó',
]

/** Step 1, standard suffixes. Returns the new word, or `undefined` if it failed. */
function standardSuffix(
	word: string,
	marks: ReturnType<typeof regions>,
): string | undefined {
	const suffix = longest(word, STEP1)

	if (suffix === undefined) {
		return undefined
	}

	const start = word.length - suffix.length
	const inR1 = start >= marks.r1
	const inR2 = start >= marks.r2
	const stem = word.slice(0, start)

	const isDeletedSuffix = STEP1_DELETE.includes(suffix)

	if (isDeletedSuffix) {
		return inR2 ? stem : undefined
	}

	const isLogSuffix = STEP1_LOG.includes(suffix)

	if (isLogSuffix) {
		return inR2 ? `${stem}log` : undefined
	}

	const isUSuffix = STEP1_U.includes(suffix)

	if (isUSuffix) {
		return inR2 ? `${stem}u` : undefined
	}

	const isEnteSuffix = STEP1_ENTE.includes(suffix)

	if (isEnteSuffix) {
		return inR2 ? `${stem}ente` : undefined
	}
	if (suffix === 'amente') {
		if (!inR1) {
			return undefined
		}

		const inner = longest(stem, [
			'iv',
			'os',
			'ic',
			'ad',
		])

		if (inner === undefined || stem.length - inner.length < marks.r2) {
			return stem
		}

		const trimmed = stem.slice(0, -inner.length)
		const trimmedEndsWithAt = trimmed.endsWith('at')

		if (inner === 'iv' && trimmedEndsWithAt && trimmed.length - 2 >= marks.r2) {
			return trimmed.slice(0, -2)
		}

		return trimmed
	}
	if (suffix === 'mente') {
		if (!inR2) {
			return undefined
		}

		const inner = longest(stem, [
			'ante',
			'avel',
			'ível',
		])

		return inner !== undefined && stem.length - inner.length >= marks.r2
			? stem.slice(0, -inner.length)
			: stem
	}
	const isIdadeSuffix = STEP1_IDADE.includes(suffix)

	if (isIdadeSuffix) {
		if (!inR2) {
			return undefined
		}

		const inner = longest(stem, [
			'abil',
			'ic',
			'iv',
		])

		return inner !== undefined && stem.length - inner.length >= marks.r2
			? stem.slice(0, -inner.length)
			: stem
	}
	const isIvaSuffix = STEP1_IVA.includes(suffix)

	if (isIvaSuffix) {
		if (!inR2) {
			return undefined
		}

		const stemEndsWithAt = stem.endsWith('at')

		return stemEndsWithAt && stem.length - 2 >= marks.r2
			? stem.slice(0, -2)
			: stem
	}

	// 'ira' / 'iras': replaced by 'ir' when in RV and preceded by 'e'.
	const stemEndsWithE = stem.endsWith('e')

	return start >= marks.rv && stemEndsWithE ? `${stem}ir` : undefined
}

/** Step 2, verb suffixes in RV. */
function verbSuffix(
	word: string,
	marks: ReturnType<typeof regions>,
): string | undefined {
	const suffix = longest(word.slice(marks.rv), VERB_SUFFIXES)

	return suffix === undefined ? undefined : word.slice(0, -suffix.length)
}

/** Stems one lower-cased, unaccented word. */
export function stemPortuguese(input: string): string {
	let word = input
	const marks = regions(word)
	const changed = standardSuffix(word, marks) ?? verbSuffix(word, marks)

	if (changed !== undefined) {
		word = changed

		// Step 3: a final 'i' in RV after 'c'.
		const endsWithCi = word.endsWith('ci')

		if (endsWithCi && word.length - 1 >= marks.rv) {
			word = word.slice(0, -1)
		}
	} else {
		// Step 4: residual suffix in RV.
		const suffix = longest(word, RESIDUAL)

		if (suffix !== undefined && word.length - suffix.length >= marks.rv) {
			word = word.slice(0, -suffix.length)
		}
	}

	// Step 5: residual form.
	const form = longest(word, [
		'e',
		'é',
		'ê',
	])

	if (form !== undefined) {
		if (word.length - form.length >= marks.rv) {
			word = word.slice(0, -form.length)

			const endsWithGu = word.endsWith('gu')
			const endsWithCi = word.endsWith('ci')

			if ((endsWithGu || endsWithCi) && word.length - 1 >= marks.rv) {
				word = word.slice(0, -1)
			}
		}
	} else {
		const endsWithCedilla = word.endsWith('ç')

		if (endsWithCedilla) {
			word = `${word.slice(0, -1)}c`
		}
	}

	return word
}
