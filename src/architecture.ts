/**
 * What `defineIndex` declares, as plain data — the `search` section of the
 * project's architecture document. Every index a module of the app imports
 * at boot is recorded on `globalThis` (a second copy of this package records
 * into the same registry); an index nothing imports is not there. Names and
 * types only: never a document, a value or an environment variable.
 */

import type { SearchField, SearchLanguage } from '@/search.types.js'

/** What the collector hands each library: the app it imported and the root. */
export type ArchitectureContext = {
	appDir?: string
	root?: string
}

/** One entry of a section: plain data, identified by `id`. */
export type ArchitectureItem = {
	id: string
} & Record<string, unknown>

/** One section of the architecture document, as a library describes it. */
export type ArchitectureSection = {
	items: ArchitectureItem[]
	meta?: Record<string, unknown>
	section: string
	source: string
	version: 1
}

/** A searched field: its name, how it is searched and, for text, its boost. */
export type SearchArchitectureField = {
	/** Text fields only: the weight of a match, 1 by default. */
	boost?: number
	name: string
	type: SearchField['type']
}

/** An index of the `search` section. */
export type SearchArchitectureItem = {
	/** The declared fields, in declaration order. */
	fields: SearchArchitectureField[]
	/** The index name — the table it searches. */
	id: string
	/** The document's key column. */
	idField: string
	language: SearchLanguage
	/** The column every query is scoped by, from the token, never the request. */
	tenant: string
}

const REGISTRY = Symbol.for('@turystack/nestjs-search:architecture')

type SearchArchitectureRegistry = {
	indexes: Map<string, SearchArchitectureItem>
}

function registry(): SearchArchitectureRegistry {
	const scope = globalThis as Record<
		symbol,
		SearchArchitectureRegistry | undefined
	>
	scope[REGISTRY] ??= {
		indexes: new Map(),
	}
	return scope[REGISTRY]
}

/**
 * Records a declared index; the same name again overwrites. Never throws —
 * recording is a description, never a reason for `defineIndex` to fail.
 */
export function recordSearchIndex(index: {
	fields: Readonly<Record<string, SearchField>>
	id: string
	language: SearchLanguage
	name: string
	tenant: string
}): void {
	try {
		registry().indexes.set(index.name, {
			fields: Object.entries(index.fields).map(([name, field]) => ({
				name,
				type: field.type,
				...(field.type === 'text' && {
					boost: field.boost,
				}),
			})),
			id: index.name,
			idField: index.id,
			language: index.language,
			tenant: index.tenant,
		})
	} catch {
		// A description only.
	}
}

/** The `search` section: every index declared in this process, by name. */
export function describeSearchArchitecture(
	_context: ArchitectureContext = {},
): ArchitectureSection[] {
	const items = [
		...registry().indexes.values(),
	]
		.map((item) => structuredClone(item))
		.sort((a, b) => a.id.localeCompare(b.id))
	if (items.length === 0) {
		return []
	}
	return [
		{
			items,
			section: 'search',
			source: '@turystack/nestjs-search',
			version: 1,
		},
	]
}

/** This package's sections of the architecture document. */
export function describeArchitecture(
	context: ArchitectureContext = {},
): ArchitectureSection[] {
	return describeSearchArchitecture(context)
}

/** Empties the registry — for tests. */
export function clearSearchArchitecture(): void {
	registry().indexes.clear()
}
