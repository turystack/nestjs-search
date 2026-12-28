# Search

Full-text search over declared indexes, behind one contract. PostgreSQL is the default adapter: no new service, the index is two generated columns on the domain's own table. OpenSearch is for volume or relevance PostgreSQL cannot hold; Elasticsearch for a project that already runs one. Memory is for unit tests.

## Declare an index

An index lives in the domain that owns the data (`domains/<d>/src/search/`), like a `defineEvent`.

```ts
import { defineIndex } from '@turystack/nestjs-search'

export const productIndex = defineIndex('product', {
  schema: productDocument,        // zod object: the indexed document
  tenant: 'organization_id',      // required
  fields: {
    name: { type: 'text', boost: 3 },
    description: 'text',
    brand: 'keyword',
    price_cents: 'number',
    status: 'keyword',
    created_at: 'date',
  },
  language: 'pt-br',
})
```

| Field type | Searched | Filter value (query-dsl) | Sort | Facet |
|---|---|---|---|---|
| `text` (`boost`) | yes | — | — | — |
| `keyword` | — | `List` | yes | yes |
| `number` | — | `Range` | yes | — |
| `date` | — | `DateRange` | yes | — |
| `boolean` | — | `boolean` | yes | — |

- The key defaults to `<name>_id`; set `id` otherwise.
- `tenant` cannot be a declared field: it comes from the token's scope only.
- Languages: `pt-br`, `simple`.
- Declaration errors throw at boot, not on the first query.

## Setup

Register once, in the app root, with every index the app queries.

```ts
import { SearchModule } from '@turystack/nestjs-search'
import { ConfigModule, defineConfigSchema, envSchema } from '@turystack/nestjs-config'

export const configSchema = defineConfigSchema({
  ...envSchema('DATABASE_URL'),
})

@Module({
  imports: [
    ConfigModule.register({ schema: configSchema }),
    SearchModule.register((config) => ({
      adapter: 'postgres',
      postgres: { url: config.get('DATABASE_URL') },
      indexes: [productIndex, customerIndex],
    })),
  ],
})
class AppModule {}
```

| Option | Default | Description |
|---|---|---|
| `adapter` | — | `'postgres'`, `'opensearch'`, `'elasticsearch'` or `'memory'` |
| `indexes` | — | Indexes the app queries; others are `search.index_missing` |
| `postgres.url` / `postgres.client` | — | Own pool, or an existing one (`pg` Pool) |
| `postgres.schema` | `public` | Schema of the tables |
| `postgres.tables` | index name | Table per index |
| `postgres.unaccentSchema` | `public` | Schema of `unaccent` |
| `opensearch` / `elasticsearch` | — | See *Engines* |
| `fuzzy` | `{ threshold: 0.6 }` | Typo match; `false` turns it off |
| `maxLimit` | `100` | Largest page `limit`; more is `search.invalid_query` |

## Query

```ts
const page = await this.search.query(productIndex, {
  tenant: scope.organization_id,
  search: query.search,
  filters: { status: query.status, price_cents: query.price },
  sort: query.sort,
  pagination: query.pagination,
  facets: ['brand'],
})
// { data, meta, facets: { brand: [{ value, count }] } }
```

- The term: words ANDed, `or`, `-word`, `"phrase"`. Accents ignored.
- A query-dsl `Search` works: `exact` is a phrase.
- Order: `sort`, then relevance, then the key. NULLs last.
- Pagination: page or cursor, query-dsl's `PaginatedResponse`; `limit` ≤ `maxLimit`.
- Page, total and facets are separate reads on PostgreSQL, with no shared snapshot (like `findPage`): a write between them can shift a total by one. Engines answer in one request.
- Facets are disjunctive: a field's counts apply every filter but its own.
- A typo match ranks after every full-text match.

### Many indexes

```ts
const page = await this.search.queryMany([productIndex, customerIndex], {
  tenant: scope.organization_id,
  search: query.search,
  pagination: query.pagination,
})
// data: [{ index: 'product', document }, …]
```

Merged by score; ties go to index name, then key. Facets and filters are per index. OpenSearch and Elasticsearch answer in one request; PostgreSQL and memory query each index and merge (page `n` reads `n × limit` per index — prefer cursors).

## Write

| Method | PostgreSQL | OpenSearch / Elasticsearch | Memory |
|---|---|---|---|
| `index(index, document)` | no-op | `_bulk` via alias | stores |
| `remove(index, id)` | no-op | `_bulk` delete | removes |
| `bulk(index, operations)` | no-op | one `_bulk` | applies in order |

On PostgreSQL the index is a generated column, written with the row in the same transaction. On an engine, call these from a worker, never the request (`SRC-3`). A refused item throws `SearchBulkError` with each key, error type and the engine's reason, as given.

## Reindex

```ts
await search.reindex(productIndex, batchesFromTheSource(), { dropOld: false })
// { adapter: 'opensearch', version: 2, previous: 1, documents: 1200,
//   superseded: 3, dropped: [], skipped: false }
```

1. Creates `<name>-v<n+1>` and marks it pending (alias `<name>-pending`).
2. Waits `pendingCacheMilliseconds` so every writer sees the mark.
3. Loads the batches, create-only.
4. Purges tombstones, then swaps `<name>` and drops the mark atomically.

Live writes keep running, on every process:

| Live write while pending | Live version | Pending version |
|---|---|---|
| index / bulk upsert | written | written too |
| remove | deleted | tombstone |

- The load never overwrites: a newer live copy or a tombstone wins (`superseded`).
- Tombstones never match a query, total or facet.
- A second reindex of the index fails fast: `search.reindex_in_progress`.
- A failed load drops the new version and the mark; the alias stays.
- The first reindex creates the index (v1); writes before it are `search.index_missing`.
- The old version stays for a rollback unless `dropOld`.
- `version` and `previous` are absent when `skipped`.
- PostgreSQL: `skipped: true`, the source is not read; a mapping change is a migration.
- Memory: the same steps and marks, in process.

## PostgreSQL migration

`searchIndexSql(index)` returns the statements; put them in a custom migration.

```bash
pnpm drizzle-kit generate --custom --name=product_search
```

```ts
import { searchIndexSql } from '@turystack/nestjs-search/postgres'

searchIndexSql(productIndex).join(';\n--> statement-breakpoint\n')
```

| Statement | Purpose |
|---|---|
| `unaccent`, `pg_trgm` | Extensions (both on RDS) |
| `turystack_search_unaccent` | Immutable unaccent |
| `search_document` | `tsvector`, weighted by boost |
| `search_text` | Unaccented text, for typos |
| two GIN indexes | Term and trigram lookups |

A field change is a new migration: `dropSearchIndexSql`, then `searchIndexSql`.

## Engines

Endpoints and keys come from the env catalog: `OPENSEARCH_NODE`, or `ELASTICSEARCH_NODE` and `ELASTICSEARCH_API_KEY`. The values reach the adapter through options, so search and the logger may point at different clusters.

```ts
export const configSchema = defineConfigSchema({
  ...envSchema('OPENSEARCH_NODE', 'AWS_REGION', 'STAGE'),
})

SearchModule.register((config) => ({
  adapter: 'opensearch',
  opensearch: {
    node: config.get('OPENSEARCH_NODE'),
    aws: { region: config.get('AWS_REGION'), credentials: fromNodeProviderChain() },
    indexPrefix: `${config.get('STAGE')}-`,
  },
  indexes: [productIndex],
}))
```

```ts
export const configSchema = defineConfigSchema({
  ...envSchema('ELASTICSEARCH_NODE', 'ELASTICSEARCH_API_KEY'),
})

SearchModule.register((config) => ({
  adapter: 'elasticsearch',
  elasticsearch: {
    node: config.get('ELASTICSEARCH_NODE'),
    auth: { apiKey: config.get('ELASTICSEARCH_API_KEY') },
  },
  indexes: [productIndex],
}))
```

| Option | Default | Description |
|---|---|---|
| `node` | — | Cluster endpoint |
| `aws` | — | SigV4 (`region`, `credentials`, `service`); OpenSearch only |
| `auth` | — | `{ apiKey }` or `{ username, password }`; Elasticsearch only |
| `signer` | — | Custom request signer; wins over `aws` / `auth` |
| `indexPrefix` | `''` | Prepended to aliases and indexes |
| `refresh` | `'false'` | Bulk refresh: `'false'`, `'true'`, `'wait_for'` |
| `timeoutMilliseconds` | `10000` | Per request |
| `pendingCacheMilliseconds` | `1000` | How long a writer trusts its reindex view |

- REST over `fetch`; no client package. SigV4 needs `@smithy/signature-v4`.
- `pt-br` is the `brazilian` analyzer with `asciifolding`; `simple` folds only.
- Ranking is BM25: same hits, totals, filters, field order, pages and facets as PostgreSQL; relevance order may differ.
- Typos: `fuzziness: AUTO` on unstemmed text, always ranked below exact matches.
- `indexMapping(index)` returns the settings and mapping.

## Errors

| Code | Status | When |
|---|---|---|
| `search.tenant_required` | 403 | No tenant on a query or write |
| `search.invalid_query` | 400 | Undeclared field, wrong shape, foreign cursor, an engine refusal (its reason on `detail`) |
| `search.index_missing` | 500 | Not registered, migration not applied, or written before the first reindex |
| `search.reindex_in_progress` | 409 | Another reindex of the index is running |
| `search.unavailable` | 503 | A search engine over HTTP unreachable, 401/403, 429, 5xx; the `postgres` adapter throws the database's own error |

## Observability

Each query, `queryMany`, write and reindex is a span (`search.query`, …) with `search.index`, `search.adapter`, `search.duration_milliseconds`, `search.hits`, and on a query the term as given (`search.term`): personal data at most, never a secret. A failure sets the span's status to its code and records the error, message included. No-op until the app configures an OpenTelemetry SDK.

## Adapters

| Adapter | Import | Notes |
|---|---|---|
| `postgres` | `@turystack/nestjs-search/postgres` | `ts_rank_cd` + pg_trgm |
| `opensearch` | `@turystack/nestjs-search/opensearch` | BM25, SigV4 |
| `elasticsearch` | `@turystack/nestjs-search/elasticsearch` | Same translator as OpenSearch |
| `memory` | `@turystack/nestjs-search/memory` | Same linguistics, in process |

A new engine implements `SearchAdapter` and passes `search.contract.test.ts` unchanged.

| Contract run | Where | Relevance order |
|---|---|---|
| memory | always (CI) | asserted |
| postgres | with a test database (CI e2e) | asserted |
| opensearch | with a local test cluster | set only |
| elasticsearch | only when a cluster URL is given | set only |
