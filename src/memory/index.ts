/**
 * The in-memory adapter, for unit tests: PostgreSQL's semantics without a
 * database.
 *
 * @example
 * ```ts
 * import { createMemorySearchAdapter } from '@turystack/nestjs-search/memory'
 *
 * const search = new SearchService(createMemorySearchAdapter(), {
 *   indexes: [productIndex],
 * })
 * ```
 */
export {
	createMemorySearchAdapter,
	MemorySearchAdapter,
} from '@/memory/memory.adapter.js'
