# Work order lifecycle

Operator and PMS updates can set any status, including the current status and earlier statuses. Repeated status updates do not produce a work_order.updated webhook.

```mermaid
stateDiagram-v2
    open --> open: set_open
    open --> assigned: set_assigned
    open --> in_progress: set_in_progress
    open --> resolved: set_resolved
    open --> canceled: set_canceled
    assigned --> open: set_open
    assigned --> assigned: set_assigned
    assigned --> in_progress: set_in_progress
    assigned --> resolved: set_resolved
    assigned --> canceled: set_canceled
    in_progress --> open: set_open
    in_progress --> assigned: set_assigned
    in_progress --> in_progress: set_in_progress
    in_progress --> resolved: set_resolved
    in_progress --> canceled: set_canceled
    resolved --> open: set_open
    resolved --> assigned: set_assigned
    resolved --> in_progress: set_in_progress
    resolved --> resolved: set_resolved
    resolved --> canceled: set_canceled
    canceled --> open: set_open
    canceled --> assigned: set_assigned
    canceled --> in_progress: set_in_progress
    canceled --> resolved: set_resolved
    canceled --> canceled: set_canceled
```
