#!/bin/sh
set -eu

pack=${GC_PACK_DIR:?run this through gc: gc tangerine cli}
state=${GC_PACK_STATE_DIR:?run this through gc: gc tangerine cli}
exec "$pack/assets/tangerine.sh" "$state" "$@"
