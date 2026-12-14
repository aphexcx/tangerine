#!/bin/sh
set -eu

CONFIG="${LITESTREAM_CONFIG:-/etc/litestream.yml}"
TANGERINE_DB_PATH="${TANGERINE_DB_PATH:-/data/tangerine.db}"
export TANGERINE_DB_PATH

if [ -n "${LITESTREAM_S3_BUCKET:-}" ]; then
  # A fresh data directory restores the newest replica before the app opens the file.
  # `-if-replica-exists` exits 0 when the bucket has no snapshot yet (a first boot), and
  # `-integrity-check full` refuses a damaged restore instead of starting on one.
  if [ ! -f "$TANGERINE_DB_PATH" ]; then
    litestream restore -config "$CONFIG" -if-replica-exists -integrity-check full "$TANGERINE_DB_PATH"
    # A wrong bucket, region or prefix looks exactly like a first boot. Say so loudly, and make it
    # visible in the log, instead of serving an empty database as if it were normal.
    if [ ! -f "$TANGERINE_DB_PATH" ]; then
      echo "warning: no replica found for $TANGERINE_DB_PATH in bucket $LITESTREAM_S3_BUCKET; starting with an empty database" >&2
    fi
  fi
  # Litestream owns checkpointing from here: truncating the WAL would prune frames it has not
  # copied to the bucket yet.
  export TANGERINE_CHECKPOINT_INTERVAL_SECONDS=0
  exec litestream replicate -config "$CONFIG" -exec "node dist/index.js"
fi

exec node dist/index.js
