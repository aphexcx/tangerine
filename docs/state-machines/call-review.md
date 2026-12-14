# Call review lifecycle

Repeating the current state is a successful no-op. The marker is independent of transcript and triage changes.

```mermaid
stateDiagram-v2
    unreviewed --> reviewed: markReviewed
    unreviewed --> unreviewed: markUnreviewed
    reviewed --> reviewed: markReviewed
    reviewed --> unreviewed: markUnreviewed
```
