#!/bin/sh
set -eu

pack=${GC_PACK_DIR:?run this through gc: gc tangerine check}
state=${GC_PACK_STATE_DIR:?run this through gc: gc tangerine check}
launcher=$pack/assets/tangerine.sh

"$launcher" "$state" version

installed=$(cat "$state/app/.tangerine-commit")
commit=$(git -C "$pack" rev-parse HEAD 2>/dev/null || true)
if [ -n "$commit" ] && [ "$installed" != "$commit" ]; then
    printf 'Installed %s, but the pack is at %s: run gc tangerine install\n' "$installed" "$commit" >&2
fi

printf '%s\n' \
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"gc-tangerine-check","version":"0.1.0"}}}' \
    '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
    '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' |
    "$launcher" "$state" mcp |
    "$state/node/bin/node" -e '
let input = "";
process.stdin.on("data", (chunk) => {
  input += chunk;
});
process.stdin.on("end", () => {
  const replies = input.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const tools = replies.find((reply) => reply.id === 2)?.result?.tools ?? [];
  if (tools.length === 0) {
    console.error("The MCP server listed no tools.");
    process.exit(1);
  }
  console.log(`MCP server answers with ${tools.length} tools: ${tools.map((tool) => tool.name).join(", ")}`);
});
'
