import type { z } from 'zod'

import { recordSearchIndex } from '@/architecture.js'
import { RESERVED_COLUMNS } from '@/search.constants.js'
import type {
	SearchDocumentSchema,
	SearchField,
	SearchFieldDefinition,
	SearchFieldsFor,
	SearchFieldType,
	SearchIndex,
	SearchIndexDefinition,
	SearchLanguage,
} from '@/search.types.js'

/**
 * Names that reach SQL as identifiers and a search engine as index names:
 * lower snake_case, like every table and column.
 */
const IDENTIFIER = /^[a-z][a-z0-9_]{0,62}$/

const FIELD_TYPES = new Set<SearchFieldType>([
	'boolean',
	'date',
	'keyword',
	'number',
	'text',
])

const LANGUAGES = new Set<SearchLanguage>([
	'pt-br',
	'simple',
])

function refuse(name: string, reason: string): never {
	throw new Error(`[defineIndex] "${name}": ${reason}`)
}

function normalizeField(
	name: string,
	field: string,
	definition: SearchFieldDefinition,
): SearchField {
	const type = typeof definition === 'string' ? definition : definition?.type

	const isKnownType = FIELD_TYPES.has(type as SearchFieldType)

	if (!isKnownType) {
		refuse(
			name,
			`field "${field}" has type ${JSON.stringify(type)}; expected one of ${[
				...FIELD_TYPES,
			].join(', ')}`,
		)
	}

	if (type !== 'text') {
		if (typeof definition === 'object' && 'boost' in definition) {
			refuse(name, `field "${field}" is ${type}; only a text field has a boost`)
		}

		return {
			type: type as Exclude<SearchFieldType, 'text'>,
		}
	}

	const boost =
		typeof definition === 'object' && 'boost' in definition
			? definition.boost
			: undefined

	const isFiniteBoost = Number.isFinite(boost)
	const isValidBoost = typeof boost === 'number' && isFiniteBoost && boost > 0

	if (boost !== undefined && !isValidBoost) {
		refuse(
			name,
			`field "${field}" has boost ${boost}; a boost is a number above 0`,
		)
	}

	return {
		boost: boost ?? 1,
		type: 'text',
	}
}

/**
 * Declares a search index: the document, the tenant that scopes it, and how
 * each field is searched, filtered, sorted or faceted.
 *
 * Lives in the domain that owns the data (`domains/<d>/src/search/`), like a
 * `defineEvent`. Everything is checked here, at declaration: a field the
 * schema does not have, a missing tenant or a text-less index fails the boot,
 * not the first query.
 *
 * @example
 * ```ts
 * export const productIndex = defineIndex('product', {
 *   schema: productDocument,
 *   tenant: 'organization_id',
 *   fields: {
 *     name: { type: 'text', boost: 3 },
 *     description: 'text',
 *     brand: 'keyword',
 *     price_cents: 'number',
 *     created_at: 'date',
 *   },
 *   language: 'pt-br',
 * })
 * ```
 */
export function defineIndex<
	const TName extends string,
	TSchema extends SearchDocumentSchema,
	const TFields extends SearchFieldsFor<TSchema>,
>(
	name: TName,
	definition: SearchIndexDefinition<TSchema, TFields>,
): SearchIndex<TName, z.infer<TSchema>, TFields> {
	const isIdentifier = IDENTIFIER.test(name)

	if (!isIdentifier) {
		refuse(name, 'an index name is lower snake_case, at most 63 characters')
	}

	const shape = definition?.schema?.shape as Record<string, unknown> | undefined

	if (!shape) {
		refuse(name, '`schema` must be a zod object')
	}

	const columns = new Set(Object.keys(shape))

	for (const column of columns) {
		const isReserved = RESERVED_COLUMNS.has(column)

		if (isReserved) {
			refuse(
				name,
				`"${column}" is reserved: the adapters write it beside every document; rename the schema key`,
			)
		}
	}

	const checkColumn = (field: string, role: string) => {
		const isSnakeCaseName = IDENTIFIER.test(field)

		if (!isSnakeCaseName) {
			refuse(name, `${role} "${field}" is not a lower snake_case name`)
		}

		const isSchemaKey = columns.has(field)

		if (!isSchemaKey) {
			refuse(name, `${role} "${field}" is not a key of the schema`)
		}
	}

	if (typeof definition.tenant !== 'string' || definition.tenant === '') {
		refuse(name, '`tenant` is required: every index is scoped by one field')
	}

	checkColumn(definition.tenant, 'tenant')

	const id = definition.id ?? `${name}_id`

	checkColumn(id, 'id')

	const isKnownLanguage = LANGUAGES.has(definition.language)

	if (!isKnownLanguage) {
		refuse(
			name,
			`language ${JSON.stringify(definition.language)} is not one of ${[
				...LANGUAGES,
			].join(', ')}`,
		)
	}

	// No prototype: a request naming `constructor` or `toString` must find
	// nothing here, not an inherited method.
	const fields: Record<string, SearchField> = Object.create(null)

	for (const [field, declared] of Object.entries(definition.fields ?? {})) {
		if (declared === undefined) {
			continue
		}

		checkColumn(field, 'field')

		// The tenant comes from the token's scope. Declared as a field it could
		// be filtered or faceted from the request, which is how one tenant reads
		// another's counts.
		if (field === definition.tenant) {
			refuse(name, `the tenant "${field}" cannot also be a declared field`)
		}

		fields[field] = normalizeField(
			name,
			field,
			declared as SearchFieldDefinition,
		)
	}

	const hasTextField = Object.values(fields).some(
		(field) => field.type === 'text',
	)

	if (!hasTextField) {
		refuse(name, 'an index needs at least one text field to search')
	}

	// The architecture document's `search` section: names and types only.
	recordSearchIndex({
		fields,
		id,
		language: definition.language,
		name,
		tenant: definition.tenant,
	})

	return Object.freeze({
		columns: Object.freeze([
			...columns,
		]),
		declared: definition.fields,
		fields: Object.freeze(fields),
		id,
		language: definition.language,
		name,
		schema: definition.schema as unknown as z.ZodType<z.infer<TSchema>>,
		tenant: definition.tenant,
	})
}

/** The text fields of an index, in declaration order. */
export function textFields(index: SearchIndex): string[] {
	return Object.entries(index.fields)
		.filter(([, field]) => field.type === 'text')
		.map(([name]) => name)
}

/** The weight class of each text field — `A` for the highest boost. */
export type WeightClass = 'A' | 'B' | 'C' | 'D'

const CLASSES: WeightClass[] = [
	'A',
	'B',
	'C',
	'D',
]

/**
 * The text fields' weight classes and the weight of each class.
 *
 * PostgreSQL ranks with four weight classes, so the distinct boosts are
 * ranked: the highest is `A`, the next `B`, and so on; a fifth distinct boost
 * and below share `D`. Each class weighs its boost over the highest boost, so
 * `boost: 3` against `1` keeps its 3:1 ratio. `weights` is in the order
 * `ts_rank_cd` takes them: `{D, C, B, A}`. A class no field uses takes the
 * lowest weight in use; it never weighs anything.
 */
export function rankWeights(index: SearchIndex): {
	classes: Record<string, WeightClass>
	weights: [
		number,
		number,
		number,
		number,
	]
} {
	const text = textFields(index)
	const boostOf = (field: string) =>
		(
			index.fields[field] as {
				boost: number
			}
		).boost
	const distinct = [
		...new Set(text.map(boostOf)),
	].sort((a, b) => b - a)
	const max = distinct[0] as number
	const classOf = (boost: number): WeightClass =>
		CLASSES[Math.min(distinct.indexOf(boost), 3)] as WeightClass
	const weightOf: Record<WeightClass, number | undefined> = {
		A: undefined,
		B: undefined,
		C: undefined,
		D: undefined,
	}

	for (const boost of distinct) {
		const weightClass = classOf(boost)

		weightOf[weightClass] ??= boost / max
	}

	const lowest = Math.min(
		...Object.values(weightOf).filter(
			(weight): weight is number => weight !== undefined,
		),
	)

	return {
		classes: Object.fromEntries(
			text.map((field) => [
				field,
				classOf(boostOf(field)),
			]),
		),
		weights: [
			weightOf.D ?? lowest,
			weightOf.C ?? lowest,
			weightOf.B ?? lowest,
			weightOf.A ?? lowest,
		],
	}
}
