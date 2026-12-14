# Resident import lifecycle

A row is identified by its organization, import and row key. A successful outcome is replayed without a write; a failed row may be retried only with the same request hash. Resident deletion deliberately redacts every unredacted failed import row in the organization, as well as rows linked to that resident. Redaction preserves the stored outcome and prevents further imports into the affected import.

```mermaid
stateDiagram-v2
    absent --> failed: recordFailed
    absent --> matched: recordMatched
    absent --> created: recordCreated
    failed --> failed: recordFailed
    failed --> matched: recordMatched
    failed --> created: recordCreated
    failed --> redacted: redact
    matched --> redacted: redact
    created --> redacted: redact
    redacted --> redacted: redact
    other --> redacted: redact
```
