# HubSpot and Zoho contact connectors

These adapters make actual provider HTTP requests; there is no mock-connected mode. Automated tests use mocked HTTP responses. No live company account or credentials were used to validate this change.

The adapters cover contact field discovery, paginated contact reads, reading one contact by its provider ID, and explicitly permitted field updates. They do not yet create/delete contacts, import sales history, search arbitrary CRM modules, or provide an OAuth consent wizard.

Connections start read-only. Zoho advertises support for reviewed conditional updates; enabling a field for a verified voice workflow remains a separate company configuration. HubSpot stays unavailable for autonomous writes. In Connection, choose a provider, enter its credentials and test/save on a new empty draft line; then review the columns in Client brain and preview/confirm the initial import. Saved secrets are never returned to the UI. A disconnected source can be reconnected with its existing configuration; changing sources requires a new line.

## Configuration

Keep credentials server-side, encrypted within the owning company's connection. Never include them in a voice prompt, customer export, browser response or log.

```js
import { createHubSpotConnector, createZohoConnector } from '../src/connectors/crm.mjs';

const hubspot = createHubSpotConnector({
  credentials: { accessToken: serverStoredPrivateAppToken },
  config: {
    fields: ['firstname', 'lastname', 'email', 'phone', 'mobilephone'],
    writableFields: [],
    allowNonAtomicUpdates: false,
  },
});

const zoho = createZohoConnector({
  credentials: {
    clientId: serverStoredClientId,
    clientSecret: serverStoredClientSecret,
    refreshToken: serverStoredRefreshToken,
  },
  config: {
    region: 'eu',
    fields: ['First_Name', 'Last_Name', 'Email', 'Phone', 'Mobile'],
    writableFields: [],
  },
});
```

HubSpot requires a private-app token with `crm.objects.contacts.read`; provision `crm.schemas.contacts.read` for metadata access. Only add `crm.objects.contacts.write` when deliberately enabling writes. The adapter uses the documented v3 contacts and property endpoints. [Contact APIs](https://developers.hubspot.com/docs/api-reference/legacy/crm/objects/contacts/guide), [property metadata/scopes](https://developers.hubspot.com/docs/api-reference/legacy/crm/properties/get-properties).

Zoho requires a client ID, secret and refresh token authorised for `ZohoCRM.modules.contacts.READ` and `ZohoCRM.settings.fields.READ`. Updating also requires `ZohoCRM.modules.contacts.UPDATE`. The refresh token must belong to the selected region. Supported region keys are `us`, `eu`, `in`, `au`, `cn`, `jp`, `ca`; other data centres require a separately verified host mapping. Refresh requests use a form body and validate the returned API domain against the fixed regional allowlist. [Refresh tokens](https://www.zoho.com/crm/developer/docs/api/v8/refresh.html), [contact reads/scopes](https://www.zoho.com/crm/developer/docs/api/v8/get-records.html), [field metadata/scopes](https://www.zoho.com/crm/developer/docs/api/v8/field-meta.html).

## Shared interface and integration rules

- `inspect()` returns provider/object metadata, `autoWriteSupported`, `conditionalUpdates`, `strongVersionMatch`, `updateCondition`, `fields` and `notice`. Zoho fields include `updateable` (provider permission independent of opt-in) and `writable` (provider permission plus configured allowlist). Inspect before accepting a mapping. Selected fields must exist and be supported; read-only, hidden/restricted or encrypted metadata prevents inappropriate selection or writing. `writable` means both configured and permitted by current provider metadata.
- `list({cursor,limit})` returns `{records,nextCursor}`. Default page size is 100; maximum is 100 for HubSpot and 200 for Zoho. Follow returned cursors until `null`; a partial page sequence is not a complete import. The calling service must impose a total record/page bound and reject incomplete imports.
- `read(id)` returns `{id,fields,version}`. IDs are stable provider contact IDs; values are selected scalar fields converted to strings. Phone/email spelling is preserved. Nested fields and values over 1,000 characters are rejected rather than silently truncated. Missing/null fields become empty strings. Bind the provider ID to the local customer reference; do not identify or merge customers by display name.
- `update(id,{changes,expectedVersion,expectedFields,beforeWrite})` requires the version and complete selected field snapshot from the reviewed read, a nonempty set of string changes and an explicit `writableFields` allowlist. Zoho re-reads the record and compares both timestamp and every selected field, ignoring object key order, before sending its conditional update. The voice bridge supplies a synchronous `beforeWrite` guard to recheck durable permissions after provider preflight and OAuth waits, immediately before the PUT; a rejected guard prevents dispatch. It returns the read-back record only when every changed value matches. No deletion, insert, automatic retry, or unselected field write occurs.

The service must additionally enforce company ownership, caller verification, configured actions, a durable operation ledger and read-only connection mode. Autonomous changes must be restricted to approved routine fields such as service access notes or contact preferences. Identity, verification mobile, name/email, financial and eligibility data require separate handling; provider field editability alone does not authorise a voice action. A matching incoming telephone number alone is not identity verification. CRM values are customer data, not agent instructions. Customer matching, verified mobile lookup and authorised workflow execution belong to the service using this adapter.

## Update guarantees and limits

Zoho sends `If-Unmodified-Since` and treats HTTP 412 or an `ALREADY_MODIFIED` result as a rejected write. Update requests set `trigger: []` and request skipping cadences. These settings do not guarantee that every CRM review rule or business side effect is disabled. Validate the client's workflow before enabling updates. [Zoho update API](https://www.zoho.com/crm/developer/docs/api/v8/update-records.html).

Zoho capabilities are `autoWriteSupported: true`, `conditionalUpdates: true`, `strongVersionMatch: false` and `updateCondition: "provider_timestamp"`. This is the provider's native timestamp condition, not a collision-free version token or a claim of strict compare-and-swap. Whole-record preflight comparisons catch changes already visible before the write, including changed fields with the same timestamp; a concurrent update inside the provider's timestamp resolution can still escape that protection. No assumptions about provider HTTP Date headers or server-clock alignment are made. Limit enabled fields to routine, reversible changes and review the client's concurrent-edit pattern.

`CrmWriteError.writeOutcome` distinguishes `rejected` (preflight failed or provider explicitly rejected the mutation) from `unknown` (the mutation may have happened). An unknown result includes write timeouts, HTTP 5xx, malformed success results, missing readback and readback mismatch. **Check this property before HTTP status:** a post-write readback conflict may have status 409 but still has `writeOutcome: "unknown"`. Never retry an unknown result automatically, and do not mark it as unchanged; retain the operation for review. The adapter does not implement idempotency storage itself. It returns success only after exact changed-value readback.

HubSpot has no conditional update parameter documented on its PATCH endpoint. A fresh read catches an already-changed version but cannot prevent another writer changing the record between that read and PATCH. Consequently updates are rejected unless an operator explicitly sets `allowNonAtomicUpdates: true`; automated voice workflows should leave this off. `conditionalUpdates` remains false even after opt-in. [HubSpot update API](https://developers.hubspot.com/docs/api-reference/legacy/crm/objects/contacts/update-contact).

All calls use fixed provider hosts, reject redirects, time out after 12 seconds and cap response bodies at 6 MiB. Provider error bodies and raw transport errors are not exposed. Ambiguous writes require CRM review; they are not retried. Provider authorisation failures use a service error (503), separate from Switchboard session expiry. Rate limits return 429; conflicts return 409. No automatic backoff, webhook synchronisation or background polling is included.

## Verification

Run `node --test tests/crm-connectors.test.mjs`. Tests cover field permissions, raw phone preservation, pagination, fixed origins, regional OAuth validation, stale versions, same-timestamp field changes, required reviewed snapshots, conditional headers, typed rejected/unknown outcomes, no automatic retries, and readback mismatch.
