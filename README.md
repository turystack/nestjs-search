<div align="center">
  <a href="https://tury.dev"><img src="https://tury.dev/logo.svg" alt="Turystack" width="88" height="88" /></a>
  <h1>@turystack/nestjs-search</h1>
  <p>Full-text search for NestJS behind one contract, on PostgreSQL, OpenSearch or Elasticsearch.</p>
  <p>
    <a href="https://www.npmjs.com/package/@turystack/nestjs-search"><img src="https://img.shields.io/npm/v/@turystack/nestjs-search" alt="npm version" /></a>
    <a href="https://github.com/turystack/nestjs-search/actions/workflows/typecheck.yml"><img src="https://github.com/turystack/nestjs-search/actions/workflows/typecheck.yml/badge.svg?branch=main" alt="Typecheck and Lint" /></a>
    <a href="https://github.com/turystack/nestjs-search/actions/workflows/tests.yml"><img src="https://github.com/turystack/nestjs-search/actions/workflows/tests.yml/badge.svg?branch=main" alt="Tests" /></a>
    <a href="https://github.com/turystack/nestjs-search/actions/workflows/build.yml"><img src="https://github.com/turystack/nestjs-search/actions/workflows/build.yml/badge.svg?branch=main" alt="Build" /></a>
    <a href="https://github.com/turystack/nestjs-search/actions/workflows/tests.yml"><img src="https://img.shields.io/badge/coverage-%E2%89%A585%25%20per%20file-brightgreen" alt="Coverage of at least 85% in every file" /></a>
    <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript" /></a>
    <a href="https://github.com/turystack/nestjs-search/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>
    <a href="https://tury.dev/libs/nestjs-search">Documentation</a> ·
    <a href="https://www.npmjs.com/package/@turystack/nestjs-search">npm</a> ·
    <a href="https://github.com/turystack/nestjs-search/issues">Issues</a>
  </p>
</div>

## What it solves

Full-text search for NestJS behind one contract: declared indexes, query-dsl filters, facets. PostgreSQL (tsvector + pg_trgm), OpenSearch, Elasticsearch and in-memory adapters; reindex behind an alias.

- **An index is a declaration:** its fields, its tenant and its language.
- **Always inside a tenant:** a query without one is refused.
- **Filters, sort, pages and facets** in the shapes of `@turystack/query-dsl`.
- **Reindex without a gap:** the new index is built aside, then an alias moves to it.
- **In memory for tests**, on the same contract.

## Installation

```bash
pnpm add @turystack/nestjs-search
```

### Peer dependencies

The host application provides these:

```bash
pnpm add @nestjs/common @nestjs/core @opentelemetry/api @turystack/exceptions @turystack/nestjs-config @turystack/query-dsl reflect-metadata zod
```

The PostgreSQL adapter also needs `pg`; SigV4 for Amazon OpenSearch needs `@smithy/signature-v4`.

## Example

```ts
import { Injectable, Module } from '@nestjs/common'
import { defineIndex, SearchModule, SearchService } from '@turystack/nestjs-search'
import { z } from 'zod'

const productIndex = defineIndex('product', {
  fields: {
    brand: 'keyword',
    name: { boost: 3, type: 'text' },
  },
  language: 'simple', // or 'pt-br'
  schema: z.object({
    brand: z.string(),
    name: z.string(),
    organization_id: z.string(),
    product_id: z.string(),
  }),
  tenant: 'organization_id',
})

@Injectable()
export class ProductSearch {
  constructor(private readonly search: SearchService) {}

  find(organization_id: string) {
    return this.search.query(productIndex, {
      facets: ['brand'],
      tenant: organization_id,
    })
  }
}

@Module({
  imports: [
    SearchModule.register({
      adapter: 'postgres',
      indexes: [productIndex],
      postgres: { url: process.env.DATABASE_URL! },
    }),
  ],
  providers: [ProductSearch],
})
export class AppModule {}
```

## Architecture

`defineIndex` describes itself for the project's architecture document
(`packages/architecture`, run by `pnpm api:generate`): each declared index
is recorded on `globalThis`
(`Symbol.for('@turystack/nestjs-search:architecture')`) as its name, key
column, tenant, language and fields with their types and boosts.
`@turystack/nestjs-search/architecture` reads it back —
`describeArchitecture()` (alias `describeSearchArchitecture`) returns the
`search` section; `clearSearchArchitecture()` empties it in a test.

Only what the app imports when it boots is there: a definition no module of
the app imports is not recorded, and that is intended — the document
describes what runs, not what is lying in the repository. Names and shapes
only: never a payload, a value or an environment variable.

## Documentation

Options, API reference and examples:

**https://tury.dev/libs/nestjs-search**

## Development

```bash
pnpm install
pnpm typecheck
pnpm check
pnpm test
pnpm build
```

`pnpm test` runs the adapter contract on the memory adapter. The end-to-end
suite adds PostgreSQL, and OpenSearch only when `TEST_SEARCH_OPENSEARCH_URL`
is set:

```bash
pnpm services:up && pnpm test:e2e          # memory + PostgreSQL (what CI runs)
pnpm services:up:all && pnpm test:e2e:all  # + OpenSearch
pnpm services:down
```

`services:up` starts Postgres alone; OpenSearch sits behind the compose
`opensearch` profile. CI never sets `TEST_SEARCH_OPENSEARCH_URL`, so the
OpenSearch harness skips there. Elasticsearch has no container: its harness
runs only when `TEST_SEARCH_ELASTICSEARCH_URL` (and, for a secured cluster,
`TEST_SEARCH_ELASTICSEARCH_API_KEY`) is set. OpenSearch and Elasticsearch
assert the same hits as a set; relevance order is asserted on memory and
PostgreSQL only. Any database or cluster works:
`TEST_SEARCH_DATABASE_URL` (a database where the test may create and drop a
schema) and `TEST_SEARCH_OPENSEARCH_URL` win over the defaults.

## License

[MIT](https://github.com/turystack/nestjs-search/blob/main/LICENSE) © Turystack
