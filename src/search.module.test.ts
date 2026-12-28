import type { FactoryProvider, Provider } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { ConfigModule } from '@turystack/nestjs-config'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { defineIndex } from '@/define-index.js'
import { SEARCH_ADAPTER, SEARCH_MODULE_OPTIONS } from '@/search.constants.js'
import { SearchModule } from '@/search.module.js'
import { SearchService } from '@/search.service.js'

import { MemorySearchAdapter } from '@/memory/memory.adapter.js'
import { PostgresSearchAdapter } from '@/postgres/postgres.adapter.js'

const index = defineIndex('ticket', {
	fields: {
		subject: 'text',
	},
	language: 'simple',
	schema: z.object({
		organization_id: z.string(),
		subject: z.string(),
		ticket_id: z.string(),
	}),
	tenant: 'organization_id',
})

const findProvider = (providers: Provider[], token: unknown) =>
	providers.find(
		(provider) =>
			typeof provider === 'object' &&
			'provide' in provider &&
			provider.provide === token,
	) as FactoryProvider | undefined

describe('SearchModule', () => {
	it('registers globally and exports the service and the adapter', () => {
		const dynamicModule = SearchModule.register({
			adapter: 'memory',
			indexes: [
				index,
			],
		})

		expect(dynamicModule).toMatchObject({
			exports: [
				SearchService,
				SEARCH_ADAPTER,
			],
			global: true,
			module: SearchModule,
		})
		expect(dynamicModule.providers).toContain(SearchService)
	})

	it('boots the memory adapter and serves queries', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				SearchModule.register({
					adapter: 'memory',
					indexes: [
						index,
					],
				}),
			],
		}).compile()
		const search = moduleRef.get(SearchService)

		expect(moduleRef.get(SEARCH_ADAPTER)).toBeInstanceOf(MemorySearchAdapter)

		await search.reindex(index, [])
		await search.index(index, {
			organization_id: 'org',
			subject: 'Printer offline',
			ticket_id: 't1',
		})

		const page = await search.query(index, {
			search: 'printer',
			tenant: 'org',
		})

		expect(page.data.map((ticket) => ticket.ticket_id)).toEqual([
			't1',
		])

		await moduleRef.close()
	})

	it('reads options from ConfigService, and closes the pool it opened', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				ConfigModule.register({
					envFilePath: false,
					schema: {
						SEARCH_TEST_DATABASE: z
							.string()
							.default('postgresql://nobody@127.0.0.1:1/none'),
					},
				}),
				SearchModule.register((config) => ({
					adapter: 'postgres',
					indexes: [
						index,
					],
					postgres: {
						url: config.get('SEARCH_TEST_DATABASE' as never) as string,
					},
				})),
			],
		}).compile()
		const adapter = moduleRef.get<PostgresSearchAdapter>(SEARCH_ADAPTER)
		const end = vi.spyOn(
			(
				adapter as unknown as {
					options: {
						client: {
							end: () => Promise<void>
						}
					}
				}
			).options.client,
			'end',
		)

		expect(adapter).toBeInstanceOf(PostgresSearchAdapter)

		await moduleRef.close()
		await moduleRef.close()

		expect(end).toHaveBeenCalledTimes(1)
	})

	it('leaves a client it was given open', async () => {
		const client = {
			end: vi.fn(async () => {}),
			query: vi.fn(),
		}
		const moduleRef = await Test.createTestingModule({
			imports: [
				SearchModule.register({
					adapter: 'postgres',
					indexes: [
						index,
					],
					postgres: {
						client,
					},
				}),
			],
		}).compile()

		await moduleRef.close()

		expect(client.end).not.toHaveBeenCalled()
	})

	it('needs ConfigModule for the factory form', async () => {
		await expect(
			Test.createTestingModule({
				imports: [
					SearchModule.register(() => ({
						adapter: 'memory',
						indexes: [],
					})),
				],
			}).compile(),
		).rejects.toThrow('requires ConfigModule')
	})

	it('refuses an adapter it does not know', async () => {
		const dynamicModule = SearchModule.register({
			adapter: 'typesense' as never,
			indexes: [],
		})
		const adapterProvider = findProvider(
			dynamicModule.providers ?? [],
			SEARCH_ADAPTER,
		)
		const optionsProvider = findProvider(
			dynamicModule.providers ?? [],
			SEARCH_MODULE_OPTIONS,
		)

		expect(() =>
			adapterProvider?.useFactory(optionsProvider?.useFactory()),
		).toThrow('unknown adapter "typesense"')
	})
})

describe('SearchModule engines', () => {
	it.each([
		[
			'opensearch',
			{
				adapter: 'opensearch' as const,
				indexes: [
					index,
				],
				opensearch: {
					node: 'http://127.0.0.1:1',
				},
			},
		],
		[
			'elasticsearch',
			{
				adapter: 'elasticsearch' as const,
				elasticsearch: {
					auth: {
						apiKey: 'key',
					},
					node: 'http://127.0.0.1:1',
				},
				indexes: [
					index,
				],
			},
		],
	])('boots the %s adapter', async (name, options) => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				SearchModule.register(options),
			],
		}).compile()

		expect(moduleRef.get(SEARCH_ADAPTER)).toMatchObject({
			name,
		})

		await moduleRef.close()
	})
})
