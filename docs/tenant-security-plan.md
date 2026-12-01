# Tenant encryption and isolation — architecture checkpoint

Prepared 1 December 2026. **Plan only: none of the proposed encryption or isolation controls below is implemented by this document.** Existing local tests passed before this work; that is not evidence for these new requirements.

## Observed starting point

- Node.js 24+, JavaScript ES modules, native HTTP server, `node:sqlite` SQLite database, browser JavaScript and a React/Tailwind public site. Historical hosting is Railway; this review has not verified its live region, TLS termination, storage settings or account permissions.
- Customer fields, mobile numbers, call transcripts, summaries, brain content and outbox bodies are persisted in plaintext database columns/JSON. Encryption of OAuth/connector/MFA secrets and optional backup archives is narrower than encryption of all personal data.
- Eighteen source modules directly access SQLite. Tenant isolation must extend below HTTP controllers and include webhooks, background workers, exports, migration, backup and recovery paths.
- Company users are scoped by authenticated sessions, but the operator has broad access. That is incompatible with claiming protection from every insider.
- Retention/deletion currently uses manually reviewed plans. It does not provide automatic retention, complete subject export, per-subject cryptographic erasure or deletion of vendor copies.
- The backup utility writes a temporary plaintext SQLite snapshot before encrypting it. Existing plaintext databases, WAL files and old archives cannot acquire retroactive protection through a new code release.
- The working tree includes substantial earlier work. Preserve it. Commit only reviewed security-task changes; do not use `git add .`, overwrite the live database, or silently include unrelated changes.

## Scope and assumptions

Implement and prove the first version in a **new, loopback-only synthetic demo** with a local mock key service. Do not connect it to the existing Railway data, phone number, calendars, mailbox or cloud keys. No staging URL or managed KMS provider was specified in the request.

Keep Node and SQLite for this phase. SQLite has no Postgres-style RLS: provide mandatory scoped repositories, keep the raw database handle private, and test the storage boundary independently of the HTTP routes. Do not claim this is equivalent to database-enforced isolation from a database administrator.

The production candidate is a separately administered managed KMS and UK/EU deployment. Selecting a provider/region, provisioning IAM, costs, key deletion schedules and migration of real data are separate reviewed steps. Do not represent a local mock as a managed KMS or as protection from a host administrator.

## Proposed key and trust boundaries

```mermaid
flowchart TD
    S[Authenticated session or verified provider job] --> C[Server-created tenant capability]
    C --> R[Scoped repository]
    R --> E[AES-256-GCM envelope encryption]
    E --> D[(SQLite: ciphertext, wrapped DEKs, opaque IDs)]
    E --> K[Key service: tenant KEK versions]
    K --> U[Subject erasure key boundary where required]
    D --> B[Encrypted backups: no keys]
    K --> X[Separate key administration and irreversible deletion policy]
```

1. Resolve the tenant from a validated account session. A line/customer ID is only a resource selector; it never grants tenant authority. Resolve telephone jobs from verified signatures plus immutable agent/line ownership. Resolve scheduled work from a server-owned job record. Never trust a submitted tenant ID, email domain or caller ID as this authority.
2. Encrypt every persisted personal-data payload with a fresh 256-bit DEK using Node's vetted `node:crypto` AES-256-GCM implementation. Fresh 96-bit nonce; no API that accepts caller-selected keys/nonces. Authenticate a versioned canonical context containing tenant ID, record ID, record type and relevant subject ID. Context checks also apply to wrapping/unwrapping.
3. Store the ciphertext, authentication tag, algorithm/schema version, wrapped DEK and opaque key-version reference. Do not store raw DEKs or tenant KEKs in SQLite, exports, logs or backups. The mock key service keeps KEKs behind its interface, but cannot promise process/host-level secrecy. Production KEKs must be non-exportable managed-KMS keys.
4. Store only minimum opaque routing/index metadata outside ciphertext. Replace searchable email/phone/reference values with tenant-specific keyed lookup digests when equality lookup is necessary; an ordinary unsalted hash of a phone/email is insufficient. Do not expose a global searchable personal-data index.
5. Version KEKs explicitly. New writes use the current version; an idempotent rewrap job conditionally updates only the wrapped DEK/version. Reads accept active old/new versions during rotation. Retain old versions until records, in-flight jobs and required recoverable backups are handled. A compromised key is not made safe merely by rewrapping.
6. Tenant destruction denies all access first, revokes sessions/jobs, purges cached plaintext and destroys **all** tenant key versions and tenant erasure descendants. Test a retained ciphertext/backup copy after destruction. Managed-KMS scheduled deletion is not immediate cryptographic erasure: describe the pending period accurately.
7. Per-subject erasure needs a separately destroyable subject-key boundary outside restorable app backups. Merely removing wrapped DEKs from the current database is insufficient. Use the tenant KEK as the outer wrapping boundary and a subject-specific key-service boundary for inner wrapping; shared records require explicit subject linkage and redaction/re-encryption, not deletion of another person's data. Delete every historical subject-key version. Prototype this in the mock; validate managed-provider suitability/cost before selecting it.
8. Decryption is inherently allowed during an authorised call/request. An attacker controlling the authorised runtime can observe that plaintext. To constrain an insider or leaked service identity across tenants in production, use a separate key broker/tenant-scoped workload authorisation, separated key administrators and data operators, and restricted break-glass access. A single unrestricted KMS credential defeats that boundary.

## Small implementation commits

### 1 — Key service and envelope format

Add strict context-bound encryption, local mock key lifecycle, versioned wraps, rewrap and irreversible mock destruction tests. Include tampering, swapped contexts/records, destroyed tenant and subject keys, old backup copies, malformed input and concurrent rotation. No live migration in this commit.

Files: `src/security/kms.mjs`, `src/security/envelope.mjs`, `tests/security/envelope.test.mjs`, `tests/security/key-lifecycle.test.mjs`.

### 2 — Authenticated tenant context and scoped repository

Create server-issued capabilities and a mandatory repository boundary. Make omission or forgery of context fail closed. Remove broad operator access to decrypted tenant content by default; explicit tenant-specific support grants must be separately auditable and expiring. Preserve necessary account login without decrypting unrelated tenants. API selectors must be checked against the authenticated scope before lookup.

Files: `src/security/tenant-context.mjs`, `src/security/repository.mjs`, `src/accounts.mjs`, `src/access-policy.mjs`, `src/store.mjs`, `server.mjs`; `tests/security/tenant-repository.test.mjs`, existing access/account/onboarding tests.

### 3 — Wire every persistence path and migrate safely

Replace plaintext persistence across customers, calls, knowledge, receipts, tokens, outboxes and workflow state. Do not retain a silent plaintext fallback. Add explicit schema inventory and fail the security build if a new unreviewed personal-data table appears. Adapt equality/search/JSON queries that currently inspect plaintext payloads. Keep existing concurrency, optimistic-version checks and idempotency receipts.

Build an offline copy-on-write migration: read a source read-only, write a new encrypted destination, verify counts and sampled semantic comparisons without printing content, and refuse destination overwrite. Do not automatically migrate the existing data at startup. Validate rollback and crash recovery; document the secure retirement of the old database, WAL, snapshots and exports separately.

Files: `src/store.mjs`, `src/customers.mjs`, `src/workspace.mjs`, `src/brain.mjs`, `src/connections.mjs`, `src/calendar.mjs`, `src/approved-jobs.mjs`, `src/email.mjs`, `src/sms.mjs`, `src/google-auth.mjs`, `src/microsoft-calendar.mjs`, `src/mfa.mjs`, `src/routing.mjs`, `src/operations.mjs`, `src/demo.mjs`, `scripts/migrate-tenant-encryption.mjs`; their existing tests and fixtures plus `tests/security/migration.test.mjs`.

The managed-KMS interface is asynchronous. Refactor affected callers explicitly rather than caching all decrypted tenant keys indefinitely to preserve synchronous code.

### 4 — Rights, retention, audit and backup

Implement authenticated subject/tenant JSON exports and erasure workflows with explicit impact previews. Retention runs on a schedule against per-tenant policies; unknown/legal-hold cases stay visible instead of silently disappearing. Prevent deleted records being recreated by delayed webhooks, imports or restored backups. Suspend mutations during destructive operations and reconcile already-dispatched provider work.

Append audit events containing opaque actor/tenant/resource IDs, action, result and time only. The normal app interface cannot update/delete these events. Distinguish this from administrator-proof immutability: external restricted/WORM storage is a production requirement. Exports, backup restore and support access are audited too.

Back up ciphertext without keys or a plaintext staging snapshot. Restore must consult current key destruction/revocation state before becoming available. Provider deletion obligations must appear as incomplete tasks, never as a misleading 'deleted everywhere' result.

Files: `src/privacy.mjs`, `src/security/audit.mjs`, `src/backup.mjs`, `scripts/backup.mjs`, `scripts/retention.mjs`, `server.mjs`, `public/privacy.js`, `public/index.html`; privacy/backup tests plus `tests/security/rights-retention.test.mjs`, `tests/security/audit.test.mjs`.

### 5 — Demo safety, log policy and secrets

Use a dedicated synthetic entry point, known fake records, a fresh isolated store and the mock key service. Refuse production database addresses, non-demo persistent paths, managed-KMS identifiers, public bind addresses and real provider credentials. Fail closed on unknown seed imports. Mark demo output visibly synthetic. Avoid pretending that a heuristic can identify every real name/email.

Use allowlisted structured log events; discard arbitrary request/provider bodies and raw error messages. Test seeded names/emails/phones/tokens against captured stdout/stderr, logs, database/WAL and backup bytes. Plaintext necessarily exists briefly in authorised memory/responses; do not claim otherwise. Disable response/body caching and diagnostics that capture these payloads.

Add a pre-commit staged-secret scan and a CI equivalent. A local hook is bypassable, so it cannot be the sole protection. Use a maintained scanner, pin its version, fail if unavailable, and make test-only exceptions narrow. No real secrets are to be used as scan fixtures.

Files: `src/security/demo-guard.mjs`, `src/security/logging.mjs`, `scripts/secure-demo.mjs`, demo fixture files, `.githooks/pre-commit`, `.gitleaks.toml`, `.github/workflows/security.yml`, `.gitignore`, `.env.example`, `package.json`; `tests/security/demo-guard.test.mjs`, `tests/security/log-redaction.test.mjs`.

### 6 — Route coverage and documentation

Maintain an executable route inventory, including aliases and GET/POST/PUT/DELETE variations. For every tenant-data route test A selecting B's resources, forged tenant/company fields, unowned/nested IDs and missing auth. Add signed-webhook, worker, OAuth, export, deletion and operator grant cases. Fail tests if a new tenant-data route lacks a case; do not call a handful of route tests 'every API'.

Add root `SECURITY.md` and `GDPR.md`, replacing conflicting earlier claims with links to current evidence. Inventory each actual personal-data field and configurable imported field category, purpose, lawful-basis placeholder, retention, location and external copies. Record the legal seller as not formed/undetermined rather than inventing an entity. Keep operational contacts and real customer information outside the public repository.

Files: `tests/security/route-inventory.mjs`, `tests/security/tenant-api.test.mjs`, `SECURITY.md`, `GDPR.md`, `README.md`, relevant `docs/privacy/*.md`, `docs/pilot-readiness.md`. Update the test command to include nested security tests.

## Acceptance evidence

- Existing business-flow tests still pass; encrypted demo completes verification, one-field update, booking and requested email using synthetic providers.
- Cross-tenant read/write/delete fails at both repository and HTTP boundaries, including correct IDs presented in the wrong session.
- Context/key/ciphertext substitution fails authentication. No plaintext/raw keys in persisted payloads, WAL, logs or encrypted backup artifacts.
- Retained pre-deletion encrypted copies fail after tenant or subject crypto-shred, while the other tenant/subject remains readable. Rotation preserves reads and content under concurrent writes.
- Export contains only permitted tenant/subject data and no secrets. Erasure/retention is idempotent, audited and resistant to delayed events/restores.
- Demo refuses production-like configuration. Hook/CI catches synthetic secret fixtures without printing the secret.
- Report every skipped integration test and every unproven production control. No claim of full security, legal compliance or live delivery from mock tests.

## Non-code requirements and blunt limits

- **Key isolation does not correct an authorised runtime returning decrypted data to the wrong browser.** Scope enforcement and adversarial tests are still essential.
- **The local mock is not a security boundary against a malicious process/host administrator.** Production needs managed KMS, independent administration and constrained workload access.
- **Historical plaintext cannot be crypto-shredded retroactively.** Old backups, disks, exports, logs and vendor copies require their own lifecycle and evidence.
- **EU/UK-only processing is not established.** Railway storage/backups, Retell and underlying voice/model providers, Twilio/carriers, Google/Microsoft, connected CRMs and support access must be assessed account by account. Local code cannot guarantee those locations.
- **TLS is currently terminated outside the native HTTP app when hosted.** Verify ingress minimum TLS, internal transport and webhook/provider endpoints; an HTTPS URL string alone proves neither protocol minimum nor every hop.
- **Lawful basis, retention periods, legal holds, notices, controller/processor roles, processor agreements and transfer safeguards need human decisions.** Encryption does not turn personal information into anonymous data.
- **Human staff access and audit durability need operating controls.** A SQLite trigger or hash chain is not tamper-proof against the machine owner.
- **Crypto-shredding is irreversible once effective.** Never test deletion against live keys or rely on recovery of a deliberately destroyed key. Preserve lawful obligations before approving erasure.

## Reference basis checked for this plan

- [ICO — Encryption and data protection](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/security/encryption/encryption-and-data-protection/): encryption does not remove the wider data-protection obligations.
- [ICO — How do we implement encryption?](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/security/encryption/how-do-we-implement-encryption/): key management and testing are integral to useful protection.
- [ICO — Encryption scenarios](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/security/encryption/encryption-scenarios/): backup key management and erasure/retention must be considered together.
- [GDPR, Articles 5, 15–20, 25, 28 and 32](https://eur-lex.europa.eu/eli/reg/2016/679/ojv): principles, rights, design/default, processor arrangements and security. Applicability and lawful-basis decisions remain for the operator and advisers.

The ICO flags parts of its guidance as under review following the Data (Use and Access) Act. Recheck applicable requirements when finalising production policies.
