# Triage lifecycle

`triageNextAttemptAt` means due time for pending, lease expiry for running, and retry time for failed. Null means immediately due for pending and abandoned for failed. A delayed worker can load a successor's attempt after reclaim.

The pending skip and rearm edges retain the legacy transition assertions; the triage worker does not write those edges. Rearming an abandoned failure currently changes its retry time, not its status. Closing a voice call resets triage to pending from any existing state, including pending itself, while retaining attempts, error and summary.

```mermaid
stateDiagram-v2
    pending --> running: claim
    failed --> running: claim
    running --> running: reclaim
    running --> completed: complete
    running --> failed: fail
    running --> skipped: skip
    pending --> skipped: skip
    running --> pending: rearm
    failed --> pending: rearm
    pending --> pending: close
    running --> pending: close
    completed --> pending: close
    failed --> pending: close
    skipped --> pending: close
```
