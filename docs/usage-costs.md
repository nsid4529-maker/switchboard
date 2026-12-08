# Retained call usage and provider costs

Switchboard captures duration and Retell-reported cost on signed call-ended and call-analyzed webhooks, attributed through the stored agent-to-line association. It never trusts a company ID supplied in a webhook. Browser calls are included and counted separately from phone calls.

## Operator access

While signed into Switchboard as the workspace operator, request `GET /api/usage` for all permitted lines, or `GET /api/usage?lineId=<line-id>` for one line. The response contains `totals`, `companies` and `lines`. Company sessions cannot access this aggregate endpoint. Their existing scoped `/api/calls?lineId=...` responses include usage only for their own calls.

All results cover **all retained calls**, not just the most recent 100 displayed in the inbox. `companyId: null` represents legacy operator-owned lines. The endpoint returns aggregate counts and amounts, never transcripts or caller details.

## Units and missing information

- `durationMs` comes from Retell's documented `duration_ms`; `call_duration_ms` is accepted as a compatibility alias. Started events do not establish final usage. No duration is guessed from timestamps.
- `retellCostUsdCents` comes from `call_cost.combined_cost`. Retell reports fractional **US cents**, so `3.44` is USD 0.0344, not USD 3.44. No currency conversion occurs.
- Missing, negative, nonnumeric and nonfinite values remain unknown. An explicit provider value of zero remains zero.
- `knownDurationMs` and `knownRetellCostUsdCents` are partial subtotals. `unknownDurationCalls` and `unknownCostCalls` show their gaps. Corresponding `total...` fields are `null` if any retained call has unknown data; an empty collection has zero calls and zero totals.

Repeated call IDs are counted once. Equal-rank or older terminal events can fill missing usage without replacing known amounts or regressing call outcomes. A higher-rank analyzed event can replace earlier ended-event amounts. Missing fields never erase known amounts. Conflicting corrections arriving at the same rank are deliberately not applied automatically: reconciling corrections against provider invoices is still manual.

## Limits

This is an operational cost foundation, **not a bill, ARR measure or margin calculation**. Retell call costs do not include separately billed Twilio services, messages, phone rental, hosting, support labour or every provider account charge. There is no subscription pricing, allowance enforcement, tax treatment, FX conversion or invoice reconciliation here.

Historical calls without saved metadata remain unknown until a valid terminal webhook supplies it; no provider backfill was run. Deleting calls under retention also deletes their contribution to these totals. The endpoint is therefore unsuitable as a permanent financial ledger. No live costs were fabricated or real calls placed for testing.

Provider references: [Retell call schema](https://docs.retellai.com/api-references/get-call), [Retell support clarification of fractional cent units](https://community.retellai.com/t/combined-cost-from-end-call/2408). Checked 30 November 2026.
