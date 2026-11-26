# Architecture and decisions

## Application shape

Switchboard is a Node.js 24 HTTP application with a plain JavaScript browser interface, SQLite persistence and provider adapters. `server.mjs` owns request routing and composes the services in `src/`. The browser voice SDK is bundled with esbuild. This keeps the prototype runnable without a separate frontend service, database cluster or queue service.

| Component | Responsibility |
| --- | --- |
| `accounts.mjs`, `mfa.mjs` | Company sessions, invitation-based access, passwords, TOTP and recovery |
| `store.mjs` | SQLite schema and persistence, line revisions, calls and action state |
| `brain.mjs` | Client knowledge lifecycle and caller-facing approved snapshots |
| `customers.mjs`, `connections.mjs` | Imported customer records, caller verification and source selection |
| `workspace.mjs` | Small-business customer/request workspace |
| `connectors/` | CRM and spreadsheet provider contracts |
| `calendar.mjs`, `google-auth.mjs`, `microsoft-calendar.mjs` | Availability, OAuth and confirmed bookings |
| `approved-jobs.mjs`, `sms.mjs` | Recorded actions, retries and post-call messaging |
| `retell.mjs`, `conversation.mjs` | Voice-provider configuration and bounded tool definitions |

## A personal-data workflow

1. An inbound call reaches the configured Retell agent. The phone line identifies the company context; caller ID is not authentication.
2. A signed provider request is resolved against the prepared agent/line configuration. Company and source boundaries are checked server-side.
3. Personal fields remain withheld until the call-bound private link sent to the existing registered mobile is approved. A customer reference helps locate a record but does not authorise access.
4. The model proposes a tool call. Server logic checks verification, configured field permissions, explicit confirmation and record versions before a write. The model cannot expand its own permissions.
5. A successful action is recorded. An exact retry can return its previous receipt; a stale or uncertain write does not become an unqualified success.
6. Booking uses offered slot tokens, configured service/calendar limits and a fresh availability check. SQLite reservations and deterministic event identifiers reduce local duplicate bookings. They cannot provide a distributed lock over every writer to an external calendar.
7. Calls and requests retain the action outcome for the business. Unverified requests require review instead of acquiring an assumed customer identity.

## Where AI adds value

The voice model interprets varied phrasing and maintains a conversational exchange. Approved facts and tools give it useful company context. The application controls access and side effects using ordinary code. A friendly spoken answer does not constitute proof that a CRM write or booking succeeded; the tool result must confirm it.

## Data boundaries

Company accounts scope access to lines and their records. A line can use the local small-business workspace or a supported external source. External credentials are encrypted with a server-held connector key. TOTP secrets use a separate encryption key. These measures do not encrypt the entire SQLite database, its backups or every provider token.

The “brain” separates internal observations from approved caller-facing knowledge. Preparing a revision freezes its intended context. Customer data and call history are not committed to the code repository or supplied to Graphify. Live voice and selected context are processed by the managed voice provider: this is not a fully local AI system.

## Jobs and deployment

The current deployment model is one Node application and a persistent SQLite volume. Recorded jobs and receipts make interrupted work inspectable and support controlled retries. The design borrows outbox/idempotency ideas; it does not run Oban or offer a distributed worker fleet. External systems can accept a request and lose the response, so reconciliation matters more than an “exactly once” claim.

Scaling beyond the pilot requires measuring real workloads, designing multi-instance database/queue coordination, testing backup restoration and adding operational alerting. Moving to Postgres or a queue should follow an observed need, not a cosmetic enterprise label.

## Deliberate trade-offs

- Managed voice speeds up conversational testing; it creates provider cost and availability dependencies.
- SQLite makes the demo and single-instance pilot simple; it is not evidence of large-scale tenancy or failover readiness.
- A private mobile approval link is stronger than trusting caller ID; it still assumes the registered mobile is controlled by the right person.
- Adapters normalise a few useful operations; they do not make arbitrary legacy software plug-and-play.
- Tests substitute external responses for repeatability. Live Google and telephone checks are separate evidence, not proof that every adapter works against every account configuration.

See [verification](verification.md) and [provenance](references.md) for what has and has not been demonstrated.
