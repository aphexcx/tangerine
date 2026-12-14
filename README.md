<p align="center">
  <img src="docs/assets/tangerine.png" alt="Tangerine logo: a ripe tangerine with a green leaf" width="160" />
</p>

<h1 align="center">Tangerine</h1>

<p align="center"><strong>A little less on your line.</strong></p>

Tangerine is open-source voice AI for property management. It helps property managers respond to resident maintenance requests using Retell AI or direct Twilio ConversationRelay for voice, with optional SMS and web chat channels.

## What Tangerine does

- Handles resident maintenance conversations by phone, SMS and web chat.
- Tries to match a stated name and unit to resident records, and takes the request unverified if it cannot. On configured lines, document-answer and custom workflows can search selected public property documents and automatically included public company-wide documents. Lines without either enabled workflow do not answer from documents. Legacy voice lines retain their existing document access rules.
- Triages maintenance requests and creates work orders in Tangerine.
- Logs emergencies, gives safety guidance and can transfer voice calls to a configured contact. Operators need their own notification and response workflow.
- Stores conversation transcripts, summaries and callback requests for the property team.

Connect the read-only Rentvine PMS integration, or try the experimental [AppFolio](docs/integrations/appfolio.md) and [Buildium](docs/integrations/buildium.md) read connectors. These connectors require account-specific validation before production identity decisions; AppFolio and Buildium require an explicit experimental credential opt-in. Work orders created in Tangerine remain local; sending them to another system requires a separate integration. Use the HTTP API, CLI, MCP server and [agent skill](skills/tangerine/SKILL.md) to operate headlessly. Signed webhooks and an event feed connect your own workflows. Optional OpenTelemetry provides observability without a default phone-home endpoint. Tangerine stores its data in SQLite; operators can configure Litestream backups.

## Run it yourself

Tangerine is self-hosted: run it on your own infrastructure under the AGPL. SMS and web chat require configuration. Start with the [installation guide](docs/INSTALL.md), including a local smoke test that needs no real credentials. Find setup, API, operations and integration guides in the [documentation index](docs/README.md).

## Issues

Bug reports, feature requests and questions are welcome in [GitHub Issues](https://github.com/madebywelch/tangerine/issues). Tangerine is maintained by its author, who does not accept outside pull requests. Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md). Breaking changes are recorded in [CHANGELOG.md](CHANGELOG.md).

## Security

Please report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md), rather than in a public issue. It also explains how Tangerine protects its webhook signing secrets, provider credentials and the Retell socket secret.

## License

Tangerine is licensed under the [GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`).

The AGPL's network clause (section 13) is the part that differs from the GPL: if you modify Tangerine and let people interact with your modified version over a network, for example as a hosted maintenance line or API, you must offer those users the complete corresponding source of your version under the same license, such as through a link in the service. Running an unmodified copy carries no extra obligation beyond the license's usual terms.

Commercial licenses are available from the author for uses the AGPL doesn't fit, such as embedding Tangerine in a proprietary product or service without releasing its source. To ask about one, open an issue titled "Commercial licensing" or contact [@madebywelch](https://github.com/madebywelch) on GitHub.
