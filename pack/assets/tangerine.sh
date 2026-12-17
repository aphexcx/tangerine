#!/bin/sh
set -eu

state=${1:?usage: tangerine.sh STATE_DIR [tangerine arguments]}
shift
app=$state/app
node=$state/node/bin/node

if [ ! -x "$node" ] || [ ! -f "$app/dist/cli.js" ]; then
    printf '%s\n' 'Tangerine is not installed in this city. Run: gc tangerine install' >&2
    exit 1
fi

exec env -i \
    HOME="${HOME:-$state}" \
    PATH="$state/node/bin:/usr/local/bin:/usr/bin:/bin" \
    TANGERINE_DATA_DIR="$state/data" \
    TANGERINE_DB_PATH="$state/data/tangerine.db" \
    GIT_COMMIT="$(cat "$app/.tangerine-commit")" \
    "$node" --env-file-if-exists="$state/tangerine.env" "$app/dist/cli.js" "$@"
