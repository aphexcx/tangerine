# Emergency lifecycle

The persisted callback barrier is recomputed after every emergency escalation, including repeated escalations. It is not the disposition: voice recovery recomputes from the saved handoff and the current provider destination, while text recovery reads this flag. A clear barrier does not by itself imply that the call ends or transfers.

```mermaid
stateDiagram-v2
    clear --> pending: callback_required
    clear --> clear: callback_not_required
    pending --> pending: callback_required
    pending --> clear: callback_not_required
```
