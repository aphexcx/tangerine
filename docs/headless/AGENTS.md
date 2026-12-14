# Pointing an agent at Tangerine

This is the short operator block: how an agent reaches an instance, and which credential it should
hold. The procedure the agent follows is [skills/tangerine/SKILL.md](../../skills/tangerine/SKILL.md);
read it before the first call. `tangerine schema` describes the local CLI's operation registry;
some CLI commands are dispatched separately.

`tangerine` is the command that this repository's `package.json` declares as `bin`. [Development](../DEVELOPMENT.md#headless-operation)
shows how to link it onto your PATH from a checkout. In the Docker image, run `node dist/cli.js` instead,
for example `docker compose exec app node dist/cli.js schema`.

Do not put a key, a token or a credential file's contents in this document or in an agent prompt.
Use environment variables or the MCP client's secret store.

## Local instance: stdio

When the agent runs on the host that owns the data directory, let it launch the stdio transport:

```json
{
  "mcpServers": {
    "tangerine": {
      "command": "tangerine",
      "args": ["mcp", "--data-dir", "/var/lib/tangerine"]
    }
  }
}
```

Or run the server yourself and keep the client configuration minimal:

```sh
tangerine mcp --data-dir /var/lib/tangerine
```

An MCP client starts `command` with its own PATH. If it does not inherit your shell's PATH, put the
absolute path from `which tangerine` in `command`.

Stdio is a local operator: it has no key and all three scopes, and it can run local-only operations.
Treat the ability to start it as admin access. Never expose stdio over a network.

## Remote instance: HTTP with an API key

Run the HTTP transport on the host that owns the data directory, bound to loopback and behind TLS if
the agent is not on that host:

```sh
tangerine mcp --transport http --host 127.0.0.1 --port 8787 --path /mcp --data-dir /var/lib/tangerine
```

Point the agent's MCP client at the endpoint with a bearer key:

```json
{
  "mcpServers": {
    "tangerine": {
      "type": "http",
      "url": "https://tangerine.example.com/mcp",
      "headers": { "Authorization": "Bearer ${TANGERINE_API_KEY}" }
    }
  }
}
```

Environment interpolation and secret-store configuration depend on the MCP client. Use its
documented secret injection mechanism.

Over HTTP the key's scopes filter `tools/list`, local-only operations are never exposed, and a call
with valid arguments to an MCP-exposed operation outside the key's scopes is refused with `scope_denied`.

If the agent cannot reach an MCP endpoint, it can use the CLI in remote mode against the same `/v1`
API:

```sh
tangerine --mode remote property list --limit 20
```

Set `TANGERINE_API_URL` and `TANGERINE_API_KEY` securely in the environment first.

`tangerine schema` describes the CLI's own registry. For a remote build that may differ, read
`tools/list` from the connected MCP server; it describes tools available to that actor and transport,
not every operation in the remote registry.

## Which key to hand out

Tangerine's new keys default to **read and write**. That is the right key for an operating agent:
it can read the portfolio and file work orders, subject to property restrictions. Operations
classified as destructive, credential or routing require admin.

- The key printed by `tangerine org create` at provisioning carries **read, write and admin**. Keep
  it on the host for provisioning and destructive work; never give it to an agent.
- `tangerine apikey create --org <orgId> --name agent` mints the default read+write key. Store the
  secret once; the plaintext is not stored, but its hash and prefix are stored.
- **Admin is required for destructive, credential and routing work**: `property.delete`,
  `resident.delete`, `document.delete`, `webhook.delete`, `pms.connect`, `property.set-phone` and
  `backup.restore`. A human should run or directly supervise destructive work; an agent should
  propose all of it instead. An admin key does not make local-only operations available remotely.
- Mint the narrowest key that works: `tangerine apikey create --org <orgId> --name agent --scopes
  read,write` for an agent, and `--scopes read,write,admin` only for a process that must do
  destructive or routing work. `--expires-at <iso>` bounds a key in time. `--property-ids
  <id,id>` limits a key to those properties of the organization; an empty list is refused.
- Every write stores its response under an `Idempotency-Key` (`idempotencyKey` over MCP) for 24
  hours, except credential writes, tour feed secrets, number quotes, resident import rows and backup
  restore, which store nothing and refuse a key (HTTP 400 `idempotency_key_not_accepted`, MCP
  "Unexpected idempotencyKey", and the CLI refuses `--idempotency-key`). Send one key per intended
  effect and reuse it only to retry that request.
- A local CLI or stdio MCP process runs with all three scopes regardless of keys. Host access is
  admin access; scope the machine, not just the token.

## Where the skill lives

- [skills/tangerine/SKILL.md](../../skills/tangerine/SKILL.md): the procedure: schema first, MCP
  and CLI calls, local versus remote, idempotency, dry runs, cursor pagination, event following,
  and exit-code handling.
- [docs/headless/OPERATIONS.md](OPERATIONS.md): the human runbook for the same operations.
- [docs/headless/EVENTS.md](EVENTS.md): the event log's fields, cursor and resume contract.
