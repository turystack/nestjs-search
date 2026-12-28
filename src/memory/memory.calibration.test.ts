import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { analyze, lexemeOf } from '@/memory/analyzer.js'
import {
	type DocumentVector,
	matches,
	rankCd,
	toLexemeQuery,
	type WeightIndex,
} from '@/memory/rank.js'
import { wordSimilarity } from '@/memory/trigram.js'
import { normalizeText } from '@/text/normalize.js'
import { parseWebsearch } from '@/text/websearch.js'

/**
 * The memory adapter's linguistics against PostgreSQL's own: the stemmer and
 * stopwords against `ts_lexize`, word similarity against pg_trgm, matching
 * and `ts_rank_cd` against the real functions. Runs only when
 * TEST_SEARCH_DATABASE_URL points at a database with `unaccent` and
 * `pg_trgm`; the contract suite covers the rest.
 */
const url = process.env.TEST_SEARCH_DATABASE_URL

const WORDS = `camiseta camisetas camisa camisas algodão algodões azul azuis
calça calças jeans tênis corrida correndo correr corremos corri correu
moletom moletons capuz esportiva esportivo esportivas leve leves tecido
tecidos lavagem escura escuro amortecimento longa longo básica básico
orgânico orgânica premium egípcio loja lojas linha linhas aéreas
felizmente rapidamente lentamente nacionalidade capacidade atividade
ativamente comunicação comunicações informação produção produções
cidade cidades pessoa pessoas trabalhador trabalhadores trabalhando
trabalharam trabalharia trabalhávamos amigável possível possivelmente
gostaria gostaríamos falou falaram falávamos vendedor vendedora vendas
vender vendido vendida vendidos azulejo branco branca brancos verde
verdes vermelho vermelha amarelo preto preta cinza marinho bolsa bolsas
sapato sapatos meia meias boné bonés relógio relógios óculos anel anéis
luz luzes mão mãos pão pães coração corações nação nações irmão irmãos
análise análises crise crises técnico técnica técnicos lógica biologia
psicologia ecologias consciência ciência ciências frequência
de a o que e do da em um para com não uma os no se na por mais as dos
como mas ao ele das à seu sua ou quando muito nos já eu também só pelo`
	.split(/\s+/)
	.filter(Boolean)

const PAIRS: [
	string,
	string,
][] = [
	[
		'camisseta',
		'camiseta algodao azul camiseta basica de algodao organico',
	],
	[
		'camisseta',
		'camiseta esportiva tecido leve para corrida',
	],
	[
		'camisseta',
		'calca jeans azul jeans azul com lavagem escura',
	],
	[
		'azul',
		'azulejo branco',
	],
	[
		'word',
		'two words',
	],
	[
		'moleton',
		'moletom azul moletom de algodao com capuz',
	],
	[
		'tenis',
		'tenis de corrida amortecimento para corrida longa',
	],
	[
		'tnis',
		'tenis de corrida',
	],
	[
		'calsa jens',
		'calca jeans azul',
	],
	[
		'meia esportiva',
		'meia esportiva ',
	],
	[
		'loja azul',
		'loja azul atendimento em sao paulo',
	],
	[
		'abc',
		'xyz',
	],
	[
		'ana',
		'mariana costa ana souza',
	],
	[
		'costa',
		'acosta costas',
	],
	[
		'premium',
		'camiseta algodao premium algodao egipcio',
	],
]

type Fixture = {
	fields: [
		string | null,
		'A' | 'B' | 'C' | 'D',
	][]
	query: string
}

const RANKS: Fixture[] = [
	{
		fields: [
			[
				'Camiseta Algodão Azul',
				'A',
			],
			[
				'Camiseta básica de algodão orgânico',
				'B',
			],
		],
		query: 'algodao',
	},
	{
		fields: [
			[
				'Camiseta Algodão Azul',
				'A',
			],
			[
				'Camiseta básica de algodão orgânico',
				'B',
			],
		],
		query: 'camiseta algodão',
	},
	{
		fields: [
			[
				'Calça Jeans Azul',
				'A',
			],
			[
				'Jeans azul com lavagem escura',
				'B',
			],
		],
		query: 'azul jeans',
	},
	{
		fields: [
			[
				'Calça Jeans Azul',
				'A',
			],
			[
				'Jeans azul com lavagem escura',
				'B',
			],
		],
		query: '"calça jeans"',
	},
	{
		fields: [
			[
				'Tênis de Corrida',
				'A',
			],
			[
				'Amortecimento para corrida longa',
				'B',
			],
		],
		query: 'corrida or moletom',
	},
	{
		fields: [
			[
				'Moletom Azul',
				'A',
			],
			[
				null,
				'B',
			],
			[
				'moletom de algodão com capuz',
				'C',
			],
		],
		query: 'moletom capuz',
	},
	{
		fields: [
			[
				'Loja Azul',
				'A',
			],
			[
				'Atendimento em São Paulo, loja de roupas',
				'D',
			],
		],
		query: 'loja -verde',
	},
	{
		fields: [
			[
				'Camiseta Esportiva',
				'A',
			],
			[
				'Tecido leve para corrida',
				'B',
			],
		],
		query: 'camiseta -esportiva',
	},
]

const WEIGHTS: [
	number,
	number,
	number,
	number,
] = [
	0.2,
	0.25,
	1 / 3,
	1,
]

function vectorOf(fields: Fixture['fields']): DocumentVector {
	const vector: DocumentVector = new Map()
	const classIndex = {
		A: 3,
		B: 2,
		C: 1,
		D: 0,
	} as const
	let offset = 0

	for (const [text, weight] of fields) {
		let last = 0

		for (const token of analyze(text ?? '', 'pt-br')) {
			const position = token.position + offset
			const positions = vector.get(token.lexeme) ?? []

			positions.push({
				position,
				weight: classIndex[weight] as WeightIndex,
			})
			vector.set(token.lexeme, positions)
			last = position
		}

		offset = Math.max(offset, last)
	}

	return vector
}

describe.skipIf(!url)('memory linguistics against PostgreSQL', () => {
	let client: pg.Client

	beforeAll(async () => {
		client = new pg.Client({
			connectionString: url,
		})
		await client.connect()
		await client.query('CREATE EXTENSION IF NOT EXISTS unaccent')
		await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm')
	})

	afterAll(async () => {
		await client?.end()
	})

	it('stems and drops stopwords as portuguese_stem does', async () => {
		const { rows } = await client.query<{
			lexeme: string | null
			word: string
		}>(
			`SELECT word, (ts_lexize('portuguese_stem', lower(unaccent(word))))[1] AS lexeme FROM unnest($1::text[]) AS word`,
			[
				WORDS,
			],
		)
		const differences = rows.filter(
			(row) =>
				(lexemeOf(normalizeText(row.word), 'pt-br') ?? null) !== row.lexeme,
		)

		expect(rows).toHaveLength(WORDS.length)
		expect(
			differences.map(
				(row) =>
					`${row.word}: pg=${row.lexeme} memory=${lexemeOf(normalizeText(row.word), 'pt-br')}`,
			),
		).toEqual([])
	})

	it('measures word similarity as pg_trgm does', async () => {
		const { rows } = await client.query<{
			similarity: number
		}>(
			'SELECT word_similarity(t, x) AS similarity FROM unnest($1::text[], $2::text[]) AS p(t, x)',
			[
				PAIRS.map(([term]) => term),
				PAIRS.map(([, text]) => text),
			],
		)

		expect(
			PAIRS.map(([term, text]) => Math.fround(wordSimilarity(term, text))),
		).toEqual(rows.map((row) => Math.fround(row.similarity)))
	})

	it('matches and ranks as @@ and ts_rank_cd do', async () => {
		for (const fixture of RANKS) {
			const vector = fixture.fields
				.map(
					(_, position) =>
						`setweight(to_tsvector('portuguese', unaccent(coalesce($${position * 2 + 1}::text, ''))), $${position * 2 + 2}::"char")`,
				)
				.join(' || ')
			const query = `websearch_to_tsquery('portuguese', unaccent($${fixture.fields.length * 2 + 1}))`
			const { rows } = await client.query<{
				matched: boolean
				rank: number
			}>(
				`SELECT (${vector}) @@ ${query} AS matched, ts_rank_cd($${fixture.fields.length * 2 + 2}::float4[], ${vector}, ${query}) AS rank`,
				[
					...fixture.fields.flat(),
					fixture.query,
					WEIGHTS,
				],
			)
			const parsed = parseWebsearch(fixture.query)
			const lexemes = parsed.node
				? toLexemeQuery(parsed.node, 'pt-br')
				: undefined
			const memory = vectorOf(fixture.fields)
			const matched = lexemes ? matches(memory, lexemes) : false

			expect(
				{
					matched,
					query: fixture.query,
					rank: lexemes ? rankCd(memory, lexemes, WEIGHTS) : 0,
				},
				fixture.query,
			).toEqual({
				matched: rows[0]?.matched,
				query: fixture.query,
				rank: Math.fround(rows[0]?.rank as number),
			})
		}
	})
})
