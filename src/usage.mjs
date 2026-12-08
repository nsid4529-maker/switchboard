// Retell duration_ms is milliseconds; call_cost.combined_cost is fractional US cents.
// https://docs.retellai.com/api-references/get-call
// https://community.retellai.com/t/combined-cost-from-end-call/2408
const amount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
const duration = value => amount(value) && Number.isSafeInteger(value);

export function mergeCallUsage(previous, call, replace = false) {
  const incoming = {
    durationMs: duration(call.duration_ms) ? call.duration_ms : duration(call.call_duration_ms) ? call.call_duration_ms : null,
    retellCostUsdCents: amount(call.call_cost?.combined_cost) ? call.call_cost.combined_cost : null,
  };
  return Object.fromEntries(Object.entries(incoming).map(([key, value]) => [key,
    value !== null && (replace || previous?.[key] == null) ? value : previous?.[key] ?? null,
  ]));
}

export function summarizeUsage(calls) {
  const result = {callCount:0,phoneCalls:0,browserCalls:0,otherCalls:0,knownDurationMs:0,unknownDurationCalls:0,knownRetellCostUsdCents:0,unknownCostCalls:0};
  for (const call of calls) {
    result.callCount++;
    result[call.callType === 'phone_call' ? 'phoneCalls' : call.callType === 'web_call' ? 'browserCalls' : 'otherCalls']++;
    if (duration(call.usage?.durationMs)) result.knownDurationMs += call.usage.durationMs;
    else result.unknownDurationCalls++;
    if (amount(call.usage?.retellCostUsdCents)) result.knownRetellCostUsdCents += call.usage.retellCostUsdCents;
    else result.unknownCostCalls++;
  }
  return {...result,
    totalDurationMs:result.unknownDurationCalls ? null : result.knownDurationMs,
    totalRetellCostUsdCents:result.unknownCostCalls ? null : result.knownRetellCostUsdCents,
  };
}
