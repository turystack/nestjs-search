import { describe, expect, it } from 'vitest'

import { normalizeText, wordsOf } from '@/text/normalize.js'
import { parseWebsearch } from '@/text/websearch.js'

describe('normalizeText', () => {
	it('removes accents and strokes and lower-cases, like lower(unaccent())', () => {
		expect(normalizeText('Calça Algodão TÊNIS')).toBe('calca algodao tenis')
		expect(normalizeText('Straße Øre Łódź Æsir')).toBe('strasse ore lodz aesir')
	})

	it('splits words on anything but letters and digits', () => {
		expect(wordsOf('azul-marinho, 100% algodao!')).toEqual([
			'azul',
			'marinho',
			'100',
			'algodao',
		])
		expect(wordsOf('...')).toEqual([])
	})
})

describe('parseWebsearch', () => {
	it('ANDs plain words', () => {
		expect(parseWebsearch('Camiseta  Azul')).toEqual({
			advanced: false,
			node: {
				children: [
					{
						kind: 'term',
						word: 'camiseta',
					},
					{
						kind: 'term',
						word: 'azul',
					},
				],
				kind: 'and',
			},
			positive: [
				'camiseta',
				'azul',
			],
		})
	})

	it('binds or looser than AND', () => {
		expect(parseWebsearch('a b or c').node).toEqual({
			children: [
				{
					children: [
						{
							kind: 'term',
							word: 'a',
						},
						{
							kind: 'term',
							word: 'b',
						},
					],
					kind: 'and',
				},
				{
					kind: 'term',
					word: 'c',
				},
			],
			kind: 'or',
		})
	})

	it('reads -word and -"phrase" as exclusions', () => {
		const parsed = parseWebsearch('camiseta -esportiva -"azul marinho"')

		expect(parsed.advanced).toBe(true)
		expect(parsed.positive).toEqual([
			'camiseta',
		])
		expect(parsed.node).toEqual({
			children: [
				{
					kind: 'term',
					word: 'camiseta',
				},
				{
					child: {
						kind: 'term',
						word: 'esportiva',
					},
					kind: 'not',
				},
				{
					child: {
						kind: 'phrase',
						words: [
							'azul',
							'marinho',
						],
					},
					kind: 'not',
				},
			],
			kind: 'and',
		})
	})

	it('reads quotes as a phrase, and a glued word as a phrase of its parts', () => {
		expect(parseWebsearch('"Calça Jeans"').node).toEqual({
			kind: 'phrase',
			words: [
				'calca',
				'jeans',
			],
		})
		expect(parseWebsearch('azul-marinho').node).toEqual({
			kind: 'phrase',
			words: [
				'azul',
				'marinho',
			],
		})
		expect(parseWebsearch('"unclosed phrase').node).toEqual({
			kind: 'phrase',
			words: [
				'unclosed',
				'phrase',
			],
		})
	})

	it('ignores a dangling or, a lone dash and punctuation', () => {
		expect(parseWebsearch('or camiseta or').node).toEqual({
			kind: 'term',
			word: 'camiseta',
		})
		expect(parseWebsearch('- !!! ""')).toEqual({
			advanced: false,
			positive: [],
		})
	})
})
