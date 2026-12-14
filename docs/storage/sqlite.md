# SQLite storage

Tangerine stores its data in a SQLite database. `TANGERINE_DB_PATH` selects the database file and defaults to `/data/tangerine.db`; `:memory:` is intended for tests.

The core uses Node's `node:sqlite` through Drizzle's SQLite proxy. File-backed databases request write-ahead logging; in-memory databases use SQLite's memory journal. Connections enforce foreign keys. Connections set `synchronous = normal`: with write-ahead logging, a crash or power loss can lose the most recent transactions but does not corrupt the database. Use a filesystem with working POSIX locks for SQLite and its WAL. The application applies pending migrations at startup; in a source checkout with development dependencies, run them with `pnpm db:migrate`.

`pnpm bench:storage [--iterations 2000]` times the two storage paths an inbound call leans on, resolving the caller from the ringing number and persisting one turn, on a seeded world after a warm-up, and reports p50 and p95 latency with this process's resident memory, so its numbers describe the app's own heap rather than a database server elsewhere.

## Backups and recovery

The container can replicate the database with Litestream to S3-compatible storage. Set `LITESTREAM_S3_BUCKET` and the settings used by [the shipped Litestream configuration](../../docker/litestream.yml). `LITESTREAM_CONFIG` can select a different configuration file. When the bucket is set, the container entrypoint restores a missing database from the replica before starting the app, then runs the app under Litestream. If no replica exists, it warns and starts with an empty database. Without the bucket, the entrypoint starts the app without replication.

The shipped configuration sets `sync-interval: 10s` on the S3 replica. Replication failures or interruptions can leave the replica more than 10 seconds behind. Verify replication and test restores for the deployment. With replication enabled by the entrypoint, Litestream owns checkpointing. Otherwise the app checkpoints periodically, controlled by `TANGERINE_CHECKPOINT_INTERVAL_SECONDS` (default 300, zero disables the app checkpoint).

`pnpm db:restore-drill` in a source checkout with development dependencies, or `node dist/db/restore-drill.js` in the shipped image, restores to a temporary file and checks SQLite integrity, foreign keys, search triggers when the search index exists, and selected table counts against the live database. The count check detects an empty restored table when its live counterpart has rows; it does not require exact counts or prove that every recent write was replicated. The drill requires Litestream and a configured replica. It removes its temporary directory on normal completion and handled errors.

See [configuration](../CONFIGURATION.md) and [operations](../OPERATIONS.md) for deployment settings and operational guidance.
