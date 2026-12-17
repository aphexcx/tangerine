#!/bin/sh
set -eu

fail() {
    printf 'gc tangerine install: %s\n' "$1" >&2
    exit 1
}

pack=${GC_PACK_DIR:-}
state=${GC_PACK_STATE_DIR:-}
[ -n "$pack" ] && [ -n "$state" ] || fail 'run this through gc: gc tangerine install'

node_version=v24.22.3
repo=$(git -C "$pack" rev-parse --show-toplevel 2>/dev/null) ||
    fail "the pack is not inside a git checkout of Tangerine: $pack"
commit=$(git -C "$repo" rev-parse HEAD)
git -C "$repo" cat-file -e "$commit:src/cli.ts" 2>/dev/null ||
    fail "no Tangerine source in $repo at $commit"

case $(uname -s) in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) fail "unsupported system: $(uname -s)" ;;
esac
case $(uname -m) in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) fail "unsupported machine: $(uname -m)" ;;
esac

sha256() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | cut -d ' ' -f 1
    else
        shasum -a 256 "$1" | cut -d ' ' -f 1
    fi
}

mkdir -p "$state"
lock=$state/.install.lock
mkdir "$lock" 2>/dev/null || fail "another install is running; if none is, remove $lock"
work=
trap 'rm -rf "$lock"; [ -z "$work" ] || rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM

name=node-$node_version-$os-$arch
if [ ! -x "$state/$name/bin/node" ]; then
    expected=$(awk -v file="$name.tar.gz" '$2 == file { print $1 }' "$pack/assets/node-$node_version.sha256")
    [ -n "$expected" ] || fail "no pinned checksum for $name"
    work=$(mktemp -d "$state/.node.XXXXXX")
    printf 'Downloading %s from nodejs.org\n' "$name"
    curl -fsSL --proto '=https' --tlsv1.2 -o "$work/$name.tar.gz" \
        "https://nodejs.org/dist/$node_version/$name.tar.gz"
    [ "$(sha256 "$work/$name.tar.gz")" = "$expected" ] || fail "checksum mismatch for $name.tar.gz"
    tar -xzf "$work/$name.tar.gz" -C "$work"
    mv "$work/$name" "$state/$name"
    rm -rf "$work"
    work=
fi
ln -sfn "$name" "$state/node"

installed=$(cat "$state/app/.tangerine-commit" 2>/dev/null || true)
if [ "$installed" != "$commit" ] || [ ! -f "$state/app/dist/cli.js" ]; then
    work=$(mktemp -d "$state/.build.XXXXXX")
    printf 'Building Tangerine %s\n' "$commit"
    git -C "$repo" archive --format=tar -o "$work/source.tar" "$commit"
    mkdir "$work/app"
    tar -xf "$work/source.tar" -C "$work/app"
    (
        cd "$work/app"
        PATH="$state/node/bin:$PATH"
        COREPACK_HOME="$state/corepack"
        COREPACK_ENABLE_DOWNLOAD_PROMPT=0
        export PATH COREPACK_HOME COREPACK_ENABLE_DOWNLOAD_PROMPT
        corepack pnpm install --frozen-lockfile --store-dir "$state/pnpm-store"
        corepack pnpm build
    )
    printf '%s\n' "$commit" >"$work/app/.tangerine-commit"
    rm -rf "$state/app.old"
    [ ! -d "$state/app" ] || mv "$state/app" "$state/app.old"
    mv "$work/app" "$state/app"
    rm -rf "$state/app.old" "$work"
    work=
fi

mkdir -p "$state/data"
chmod 700 "$state/data"
[ -e "$state/tangerine.env" ] || (umask 077 && : >"$state/tangerine.env")
"$pack/assets/tangerine.sh" "$state" migrate

printf 'Tangerine %s is installed in %s\n' "$commit" "$state"
printf '%s\n' 'Check it with: gc tangerine check'
