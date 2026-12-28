import path from 'node:path'

import { defineConfig } from 'vitest/config'

/**
 * End-to-end: the adapter contract against a real PostgreSQL from this
 * package's `docker-compose.yml`, and against OpenSearch only when
 * `TEST_SEARCH_OPENSEARCH_URL` is set.
 *
 * Kept in its own config so `pnpm test` neither needs Docker nor pays for it.
 * The database URL defaults to the compose Postgres; a URL already set in the
 * environment wins, so the same suite runs against any throwaway database.
 *
 * The OpenSearch URL has no default, on purpose: CI starts Postgres alone
 * (`pnpm services:up`), and an unset URL is what makes the OpenSearch harness
 * skip there instead of failing to connect. `pnpm test:e2e:all` sets it to the
 * compose cluster after `pnpm services:up:all`.
 */
export default defineConfig({
	// Root is `src`; without this Vite writes its cache to `src/node_modules`.
	cacheDir: path.resolve(__dirname, 'node_modules/.vite'),
	resolve: {
		alias: {
			'@': path.resolve(__dirname, 'src'),
		},
	},
	test: {
		env: {
			TEST_SEARCH_DATABASE_URL:
				process.env.TEST_SEARCH_DATABASE_URL ??
				'postgresql://turystack:turystack@127.0.0.1:5452/turystack_test',
		},
		fileParallelism: false,
		include: ['**/*.contract.test.ts'],
		root: './src',
		setupFiles: ['../vitest.setup.ts'],
		testTimeout: 30_000,
	},
})
