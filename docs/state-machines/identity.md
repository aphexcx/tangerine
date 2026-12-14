# Identity lifecycle

The in-memory identity barrier tracks verification and pending history sanitization independently. A successful lookup can occur while sanitization is pending; it does not cancel that pending sanitization. Durable identity links and trusted tool evidence are restored separately and are not lifecycle state.

```mermaid
stateDiagram-v2
    unverified --> verified: lookup_succeeded
    verified --> verified: lookup_succeeded
    invalidation_pending --> verified_pending: lookup_succeeded
    verified_pending --> verified_pending: lookup_succeeded
    unverified --> invalidation_pending: invalidation_started
    verified --> invalidation_pending: invalidation_started
    invalidation_pending --> invalidation_pending: invalidation_started
    verified_pending --> invalidation_pending: invalidation_started
    unverified --> unverified: invalidation_cleared
    verified --> verified: invalidation_cleared
    invalidation_pending --> unverified: invalidation_cleared
    verified_pending --> verified: invalidation_cleared
```
