# Documentation

Tangerine is open-source voice AI for property management, with optional SMS and web chat support.

- [Architecture](ARCHITECTURE.md) and [state machines](state-machines/README.md)
- [Installation, provider setup and Docker](INSTALL.md), including a local smoke test
- [HTTP API and webhooks](API.md)
- [Web chat, SMS and PMS integration](CHANNELS.md)
- [PMS connectors](integrations/pms.md), including experimental [Buildium](integrations/buildium.md) and [AppFolio](integrations/appfolio.md)
- [Configuration and environment variables](CONFIGURATION.md)
- [Headless operation, development and simulation](DEVELOPMENT.md)
- [Headless operations](headless/OPERATIONS.md) and [event feed](headless/EVENTS.md)
- [Lines and workflows](guides/lines-and-workflows.md)
- [Operations and known limits](OPERATIONS.md), including [managed write assertions](OPERATIONS.md#managed-write-assertions) for hosts that run Core's private listener
- [Retell reference](RETELL.md) and [test number lifecycle](retell-number-lifecycle.md)
- [Observability](observability/README.md) and [telemetry catalog](observability/CATALOG.md)
- [SQLite storage and backups](storage/sqlite.md)
