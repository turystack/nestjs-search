/**
 * Letters `unaccent` rewrites that Unicode decomposition does not: ligatures
 * and letters with a stroke. Taken from PostgreSQL's `unaccent.rules`.
 */
const LETTERS: Record<string, string> = {
	Æ: 'AE',
	Ø: 'O',
	ß: 'ss',
	æ: 'ae',
	ð: 'd',
	ø: 'o',
	þ: 'th',
	Đ: 'D',
	đ: 'd',
	ħ: 'h',
	ı: 'i',
	Ł: 'L',
	ł: 'l',
	Œ: 'OE',
	œ: 'oe',
}

const STROKED = new RegExp(`[${Object.keys(LETTERS).join('')}]`, 'g')
const MARKS = /\p{M}/gu

/**
 * The text with its accents removed and lower-cased — what PostgreSQL's
 * `lower(unaccent(text))` gives for Latin script: `Algodão` → `algodao`.
 *
 * It is the form every adapter compares in. The PostgreSQL adapter runs the
 * real `unaccent`; this is its counterpart for the memory adapter and for the
 * typo term both adapters receive.
 */
export function normalizeText(text: string): string {
	return text
		.normalize('NFD')
		.replace(MARKS, '')
		.replace(STROKED, (letter) => LETTERS[letter])
		.toLowerCase()
}

/** The words of normalized text: runs of ASCII letters and digits. */
export function wordsOf(normalized: string): string[] {
	return normalized.match(/[a-z0-9]+/g) ?? []
}
