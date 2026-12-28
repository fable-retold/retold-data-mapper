# Beacon Capabilities

When the Data Mapper connects to an Ultravisor, it registers as a beacon and advertises a set of **capabilities**, each with one or more **actions**. These are implemented in `source/services/DataMapper-BeaconProvider.js` and registered through `registerCapabilities()`. The compiled operation graphs (and any other mesh node) dispatch work items at these actions; the Data Mapper executes them and, where needed, dispatches further work items onward to source and target databeacons.

The Data Mapper registers **three capabilities**: `DataMapperSource`, `DataMapperRecords`, and `DataMapperTransform`.

> Note: the provider logs "3 capabilities ... with 9 actions" on startup, but the registered action set has grown to eleven (the streaming `CloneStream` and `AggregateStream` actions were added under `DataMapperRecords` after that log message was written). The actions documented below are the ones present in the code.

## DataMapperSource

Schema discovery for a source beacon.

### IntrospectSource

Introspect a DataBeacon connection to discover its tables and columns. The handler dispatches a `DataBeaconManagement:Introspect` work item to the named source beacon and returns the discovered schema.

| Setting | Type | Required | Description |
|---------|------|----------|-------------|
| `SourceBeaconName` | String | yes | Beacon name of the data source (mesh `AffinityKey`). |
| `IDBeaconConnection` | Number | yes | Connection ID on the source beacon. |

Outputs: `{ Schema: { Tables }, TableCount, ConnectionHash }`.

## DataMapperRecords

Reading from and writing to beacon entities, plus two streaming whole-table operations.

### PullRecords

Read all records from a source entity, paginated internally. Reads run through `DataBeaconAccess`/`MeadowProxy` against the source beacon. Pagination is forced to a stable sort order so high-volume reads against PostgreSQL do not silently drop or duplicate rows.

| Setting | Type | Required | Description |
|---------|------|----------|-------------|
| `SourceBeaconName` | String | yes | Beacon name of the data source. |
| `ConnectionHash` | String | yes | URL slug of the source connection. |
| `Entity` | String | yes | Entity/table name to read. |
| `BatchSize` | Number | no | Records per page. |
| `FilterExpression` | String | no | Meadow filter (for example `FBV~Field~EQ~Value`), spliced into the read URL. |
| `SortField` | String | no | Column to order by for stable pagination. Defaults to the entity's auto-identity column. |

A read that did not happen fails the work item; it never resolves to zero records. Missing settings, a dispatch error, any non-2xx status once the first-batch sort-filter fallback is spent, and a body that is not an array of records all reach the caller as an error. Server-side statuses (5xx) are still retried twice before failing. `Result: '[]'` is emitted only when the source genuinely returned no rows — the same rule the transform actions apply to their inputs, so `'[]'` means empty everywhere in a pipeline.

Two response shapes are worth knowing about, because both used to read as "no rows": a `404`, which usually means the source connection was deleted or the entity's dynamic endpoint is not enabled on the source beacon; and an `HTTP 200` carrying `{ "Error": ... }`, which is how the platform API answers an authentication failure.

### WriteRecords

Push a comprehension (or a bare records array) to a target entity using meadow-endpoints bulk `Upserts` (`PUT /<Entity>s/Upserts`), routed to the target beacon.

| Setting | Type | Required | Description |
|---------|------|----------|-------------|
| `TargetBeaconName` | String | yes | Beacon name of the target. |
| `ConnectionHash` | String | yes | URL slug of the target connection. |
| `Entity` | String | no | Target entity name (informational when a comprehension is supplied). |
| `Comprehension` | Object | no | Preferred input: `{ Entity: { GUID: record } }` (flows from `BuildComprehension`). |
| `Records` | Array | no | Back-compat bare records array, wrapped into a single-entity comprehension. |
| `BulkChunkSize` | Number | no | Records per bulk `Upserts` call (default 500). |
| `Concurrency` | Number | no | Bulk-upsert chunks in flight (default 1, clamped to 1-5). |
| `ResetMode` | String | no | `Append` (default) or `Replace`. `Replace` soft-deletes target rows whose GUID is absent from the new comprehension. |
| `GUIDName` | String | no | GUID column used by `ResetMode=Replace` orphan detection. |

### CloneStream

A streaming pull-batch -> write-batch clone. Instead of holding the whole source in memory, it loops a read+write pair so working memory stays at one batch. Use it for 1:1 mirrors with no cross-record logic; the destination's GUID upsert key handles deduplication. (Used by the `PassthroughClone` operation type.)

A source page that can't be read stops the run with an error naming the offset and the number of records already written. That covers a failed dispatch, an HTTP status of 400 or above, an `{ Error }` payload, an unparseable body, and a body that is not an array. Only an empty array ends the stream as a short read. A 404 on the first sorted page still retries once without the sort filter.

The destination GUID comes from one of two settings inside `OperationConfiguration`:

- `GUIDTemplate`: a format string such as `CUSTOMER_{~D:Record.IDCustomer~}`, substituted per source record.
- `GUIDKey`: `{ Columns, Prefix?, Rule?, Length? }`, which hashes the record's key columns. Use it when the natural key is composite or holds characters that are unsafe in an address (`/`, `#`, `%`, `|`, control characters). The GUID is `Prefix` + the first `Length` (default 32) hex characters of SHA-256 over the key tuple. Under rule `sha256-rtrim-v1` (the default) each value is canonicalized first: trailing spaces are removed from strings, `null` becomes empty, dates become ISO-8601 UTC. `%` and `|` are escaped, and the values are joined with `|`. A record missing a key column, or carrying an integer beyond 2^53 as a number, stops the run rather than being hashed unstably; deliver large integers as strings. Rules are never changed in place, so a GUID stays the same as long as the source delivers the same values.

Two source records that resolve to the same GUID land as one row: the second upsert overwrites the first. To detect that, add `RunStamp: { Column, OnCollision? }` to `OperationConfiguration`:

- Every row the run writes gets the work item's identity (its `WorkItemHash`) in `Column`, which the target table must have.
- After the last write, the run counts the target rows that carry that value. If fewer rows carry it than were written, the difference is the number of records that shared a GUID. The check keeps no set of GUIDs in memory, so it works for a source of any size.
- With `OnCollision: 'Fail'` (the default), the run fails and reports the count. With `'Report'`, the run succeeds, and the count appears in `Outputs.Collapsed` and the `ErrorLog`. Use `'Report'` where identical records are expected and one row per GUID is the intended result.
- The outputs also carry `RunStamp` and `Stamped`. A later pass can use the stamp to find rows the latest complete run did not write.
- `RunStamp` can't be combined with `ChunkSize`: a chunked write stores records inside chunk rows, so there are no per-record target rows to count.

#### Keeping a mirror in step with a changing source

By default the clone pages by offset (`/<begin>/<cap>`). That is only exact on a source nobody is writing to: a row inserted or deleted behind the cursor shifts every later page by one, so a row is read twice or never. With `RunStamp` the double read shows up as a collision; the missed row does not show up at all. These `OperationConfiguration` settings make a repeated clone a sync (helpers in `DataMapper-SyncPaging.js`):

| Setting | Description |
|---------|-------------|
| `Paging: 'Keyset'` | Read in key order by seeking past the last key read instead of skipping rows. `SortField` names the key columns, which must identify a row and hold a value on every row. A row present for the whole pass is read exactly once. A key value containing `~` cannot be put in a filter and stops the run; use offset paging for that table. A key stored at more precision than it reads back (a sub-millisecond timestamp) is handled: a record identical to one in the previous read is skipped, and `Outputs.KeysetRepeats` counts them. |
| `ChangeColumn` | A source column (or pseudo-column, such as Oracle's `ORA_ROWSCN`) whose value grows whenever a row changes. Before the pass, the run reads its maximum through `DataBeaconAccess:Aggregate` and reports it as `Outputs.ChangeToken`; if that read fails, nothing is written. After a full pass, a catch-up pass reads the rows with `ChangeColumn > ChangeToken`, which covers rows changed while the pass ran (`Outputs.CatchUp`). The stamp count is checked on the full pass only, because the catch-up pass rewrites rows the full pass already stamped. |
| `ChangedSince` (setting, from the trigger's `Parameters.ChangedSince`) | A `ChangeToken` from an earlier run. The run reads only the rows changed since, and reports a new token. It does not sweep. An unresolved or empty value means a full pass. |
| `Sweep: true` | Needs `Keyset` and `RunStamp`, and refuses a stage with a `FilterExpression` (it would remove every row outside the filter). After a full pass with no write errors and no collisions, remove (meadow's soft delete) the target rows that do not carry this run's stamp: the rows no longer in the source. The sweep is refused, and removes nothing, when it would remove more than `SweepLimitPercent` (default 5) of the rows written, with a floor of 50, or when the pass read no rows at all. `Outputs.Swept` counts the rows removed. |
| `ReviveDeleted: true` | A key that comes back after its row was removed fails its upsert on the GUID's unique index, because the upsert does not see removed rows. With this set, the run undeletes the removed row and writes the record again (`Outputs.Revived`). |
| `OmitColumns` | Source columns that are read but not written to the target. Use it for a row locator that exists only to page by, such as Oracle's `ROWID`: with `Paging: 'Keyset'` and `SortField: 'ROWID'`, a table with no usable key is read in storage order, so `Sweep` can run on it. A row moved to a new `ROWID` while the pass runs (a table shrink) can be missed by the pass; the catch-up pass over `ChangeColumn` (`ORA_ROWSCN`) reads it again, and `ReviveDeleted` restores it if the sweep removed it. |
| `DispatchAttempts` | Attempts for a read, a count or an upsert after a transient failure: a connection reset, a socket hang-up, a timeout, or a 502/503/504. Default 3, with exponential backoff and jitter. Each is safe to replay, since an upsert is keyed by GUID. `Outputs.Retries` counts the replays. |

None of these combine with `ChunkSize`. A source that is synced on a schedule does a full pass with `Sweep` now and then, and in between runs given the last `ChangeToken` as `ChangedSince`. A row deleted from the source is removed from the mirror at the next full pass.

### AggregateStream

A streaming-layout aggregation that pushes the `GROUP BY` into the source database (`DataBeaconAccess:Aggregate`), receives the small result set, and chunked-writes it to the target. Memory ceiling is the result set, never the source. (Used by the `SQLAggregate` operation type.)

## DataMapperTransform

In-memory record transforms. Each holds its input set in memory, guarded by `DATA_MAPPER_MAX_INMEMORY_ROWS` (default 250,000); inputs above that bound are rejected with an error directing you to reduce the set upstream.

### MapRecords

Apply a `MappingConfiguration` to a batch of source records -- the core field-mapping step. Under a full Pict instance it uses meadow-integration's `TabularTransform` (which resolves template expressions such as `{~D:Record.Field~}` and `GUIDTemplate`); otherwise it falls back to a lightweight regex mapper.

| Setting | Type | Required | Description |
|---------|------|----------|-------------|
| `Records` | Array | yes | Source records to transform. |
| `MappingConfiguration` | Object | yes | Mapping rules: `{ Entity, Mappings, GUIDTemplate, Solvers }`. |

### BuildComprehension

Accumulate mapped records into a comprehension keyed by GUID -- `{ Entity: { GUID: record } }`. Records sharing a GUID collapse to one entry, which is how the pipeline deduplicates before the write.

| Setting | Type | Required | Description |
|---------|------|----------|-------------|
| `Records` | Array | yes | Mapped records to accumulate. |
| `Entity` | String | yes | Entity name for the comprehension key. |
| `GUIDField` | String | yes | Field used as the unique key. |

### Typed operations (Phase 2b)

The remaining five actions implement the typed operations. They are fully implemented as capability handlers in `BeaconProvider`, and the ConnectionBridge has compilers that build operation graphs around them, dispatched by `POST /mapper/uv/run-operation/:id`.

| Action | Operation type | What it does |
|--------|----------------|--------------|
| `ExtractRecords` | Extraction | Drop rows that fail every `Filter` equality, then project the survivors like a mapping (with a deterministic GUID). |
| `UnnestRecords` | Unnest | Explode an array-of-objects column (`ArrayPath`) into one record per element (1 → N), hoisting each element's fields (`ElementProjection`) and carrying parent keys (`ParentCarry`). See [Unnest Records](unnest-records.md). |
| `AggregateRecords` | Aggregation | Group by `GroupBy` keys and compute `Sum` / `Count` / `Mean` / `Min` / `Max` per group; one output record per unique group. |
| `HistogramRecords` | Histogram | Bucket a column (`DateMonth` / `DateDay` / `DateYear` / `NumericRange`) and aggregate per bucket (and optional group). |
| `IntersectRecords` | Intersection | In-memory join of `SourceRecords × RelatedRecords` on a key, with optional `OrderBy` and per-source `Limit`, projecting a merged namespace. |

Each takes its type-specific options bundled inside a single `OperationConfiguration` object so the Ultravisor's settings resolver does not strip the template expressions before the handler runs.

> **Roadmap caveat:** while these handlers and their compilers are present and exercised by the module's test harness, end-to-end use assumes the broader data-platform plumbing -- an `OperationConfig` store on a `configs-databeacon` and lake target tables ensured via `DataBeaconSchema:EnsureSchema`. On a minimal source-to-target mesh, treat the typed operations as advanced/roadmap and the field-mapping pipeline (`run-mapping`) as the primary path.

## How the actions compose

The field-mapping pipeline chains three of these actions plus a source read and a target write:

```
PullRecords  ->  MapRecords  ->  BuildComprehension  ->  WriteRecords
```

The typed operations reuse the same shape, swapping `MapRecords` for the matching transform action. Because the Data Mapper is both the orchestrator (it triggers the operation) and the executor (its beacon answers each node), a single mapping turns into one self-contained mesh operation. See [Architecture](architecture.md) for the full graph and how data flows between nodes on the Ultravisor's `State` edges.
