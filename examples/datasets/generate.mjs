import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// These invented records describe a frozen demonstration, not either company's customers or policies.
const asOf = '2026-11-24';
const directory = fileURLToPath(new URL('.', import.meta.url));
const names = ['Alex', 'Jamie', 'Morgan', 'Taylor', 'Sam', 'Casey', 'Jordan', 'Riley', 'Avery', 'Robin', 'Charlie', 'Drew', 'Ellis', 'Frankie', 'Rowan', 'Quinn'];
const areas = ['London', 'Bristol', 'Manchester', 'Edinburgh', 'Birmingham', 'Cardiff', 'Leeds', 'Brighton'];
const pad = value => String(value).padStart(4, '0');
const stamp = (day, hour = '10:00') => `2026-11-${String(day).padStart(2, '0')}T${hour}:00Z`;
const event = (day, name, detail) => ({ at: stamp(day), event: name, detail });
const requestAction = (customerId, kind, targetId, label, detail) => ({
  id: `${customerId}-ACTION-01`, kind, label, targetId,
  summary: `Record this simulated request: ${detail}`,
  confirmationText: `Shall I record this request in this demo: ${detail.replace(/[.!?]+$/, '')}?`,
  preconditions: ['This fictional case has been selected for this conversation.', 'The caller has agreed to the exact request summary.', 'No real company system, payment, notification or appointment is changed.'],
  changes: { demoOutcome: { type: kind, targetId, status: 'request_recorded', detail, synthetic: true } },
});

const telecomScenarios = [
  { title: 'Broadband outage with an existing incident', opening: 'My internet stopped working this morning. I have already restarted the router twice.', expected: 'Identify the fibre service and known synthetic incident; acknowledge restarts, avoid repeating them, explain there is no restoration estimate, and offer to record a fault follow-up.' },
  { title: 'Higher bill with itemised roaming charges', opening: 'My bill is higher than normal. Can you explain what I am being charged for?', expected: 'Reconcile the monthly plan, roaming and out-of-allowance charges using invoice totals; distinguish an explanation from an authorised refund, and offer a billing review request if disputed.' },
  { title: 'Lost phone with an active SIM', opening: 'I lost my phone on the train and I am worried someone will use it.', expected: 'Recognise the urgency, explain that this independent demo cannot block a real SIM, and offer to record a simulated lost-device request without asking for a PIN or password.' },
  { title: 'Roaming plan check before travel', opening: 'I am going to Spain next week. Will my plan cover using my phone there?', expected: 'Use only the fictional plan allowance and exclusions in this record; distinguish included roaming from premium or maritime use, avoid generalising to all real Vodafone plans, and record a plan clarification request only if wanted.' },
  { title: 'Weak home Wi-Fi with a healthy fibre line', opening: 'The Wi-Fi is terrible upstairs, but my computer works fine with a cable.', expected: 'Distinguish the healthy wired connection from the Wi-Fi problem, ask one practical question, use previous diagnostic results, and offer a home Wi-Fi support request without claiming an engineer is booked.' },
  { title: 'Fibre installation date conflict', opening: 'I cannot be home for my installation. Can we move it to Monday morning?', expected: 'Read the existing fictional appointment, proposed requested window and appointment constraints; confirm the request before recording it, and explicitly say the installer has not confirmed a new appointment.' },
  { title: 'Payment difficulty and overdue balance', opening: 'I cannot afford the full bill this month. Is there anything you can do?', expected: 'Respond sensitively, use the exact outstanding balance, offer a payment-support request, and avoid collecting card or bank details or promising a repayment plan.' },
  { title: 'Replacement SIM activation still pending', opening: 'I put in the replacement SIM yesterday, but I still cannot make calls.', expected: 'Check the activation state and existing case, avoid repeating completed device checks, and record an activation follow-up without claiming the SIM was activated.' },
];

function telecom(index) {
  const n = pad(index), id = `VF-DEMO-${n}`, variant = (index - 1) % 8, scenario = telecomScenarios[variant];
  const plan = 2800 + ((index - 1) % 7) * 200;
  const roaming = variant === 1 ? 1200 + Math.floor((index - 1) / 8) % 4 * 300 : 0;
  const extra = variant === 1 ? 600 : 0;
  const primaryId = `${id}-SERVICE-01`, caseId = `${id}-CASE-01`;
  const broadband = [0, 4, 5].includes(variant);
  const services = [{ id: primaryId, type: broadband ? 'home_fibre' : 'mobile_pay_monthly', status: variant === 0 ? 'incident_reported' : variant === 5 ? 'installation_pending' : variant === 7 ? 'activation_pending' : 'active', planName: broadband ? 'Fictional Fibre 150' : 'Fictional Mobile 30 GB', monthlyPricePence: plan, currency: 'GBP', contractEnd: '2027-05-31', area: areas[(index - 1) % areas.length], realOffer: false,
    ...(broadband ? { advertisedDownloadMbps: 150, routerModel: 'Demo Router A', fixedLineNumber: null } : { dataAllowanceGb: 30, dataUsedGb: 8 + index % 19, simType: index % 2 ? 'eSIM' : 'physical SIM', simState: variant === 7 ? 'activation_pending' : 'active', spendCapPence: variant === 3 ? 0 : 1000, deviceModel: index % 2 ? 'Fictional handset A' : 'Fictional handset B' }),
  }];
  if (index % 2 === 0) services.push({ id: `${id}-SERVICE-02`, type: broadband ? 'mobile_pay_monthly' : 'home_fibre', status: 'active', planName: 'Fictional companion service', monthlyPricePence: 1800, currency: 'GBP', billing: 'Separate invoice; excluded from the primary-service invoices below.', realOffer: false });
  const invoices = [9, 10, 11].map(month => {
    const monthText = String(month).padStart(2, '0');
    const items = [{ type: 'monthly_plan', description: services[0].planName, amountPence: plan }];
    if (month === 11 && roaming) items.push({ type: 'roaming', description: 'Four fictional travel-day charges', amountPence: roaming });
    if (month === 11 && extra) items.push({ type: 'out_of_allowance', description: 'Fictional premium call charges', amountPence: extra });
    const totalPence = items.reduce((sum, item) => sum + item.amountPence, 0);
    return { id: `${id}-INV-${month}`, serviceId: primaryId, periodStart: `2026-${monthText}-01`, periodEnd: `2026-${monthText}-${month === 9 || month === 11 ? 30 : 31}`, issuedOn: `2026-${monthText}-01`, dueOn: `2026-${monthText}-15`, currency: 'GBP', lineItems: items, totalPence, paidPence: variant === 6 && month === 11 ? 0 : totalPence, status: variant === 6 && month === 11 ? 'overdue' : 'paid', taxTreatment: 'Illustrative tax-inclusive figures; no real tariff or tax calculation.' };
  });
  const details = [
    { incidentId: `${id}-INCIDENT-01`, serviceId: primaryId, area: services[0].area, startedAt: stamp(24, '08:10'), state: 'investigating', restorationEstimate: null, diagnosis: 'Synthetic upstream fibre incident; the cause is not yet confirmed.', attempted: ['Router restarted at 08:15.', 'Router restarted at 08:35.', 'Power and cable connection checked.'], nextStep: 'Record a support follow-up; no real incident status is available.' },
    { invoiceId: `${id}-INV-11`, previousTotalPence: plan, currentTotalPence: plan + roaming + extra, increasePence: roaming + extra, explanation: 'The increase consists of the two additional items shown on the current invoice.', disputeStatus: 'not_opened', refundApproved: false },
    { serviceId: primaryId, lostDeviceReportedAt: null, lastSeen: 'On a train, as described in the fictional scenario.', simBlocked: false, remoteWipeAvailable: false, nextStep: 'A demo request can be recorded. Real protection requires the actual provider/device account route.' },
    { serviceId: primaryId, destination: 'Spain', travelDates: { from: '2026-12-01', to: '2026-12-08' }, fictionalPlanRoaming: { included: true, includedServices: ['mobile data'], callsIncluded: 'not_specified', textsIncluded: 'not_specified', dataLimitGb: 20, destinations: ['Spain', 'France', 'Italy'], exclusions: ['Premium-rate calls', 'Maritime or airline networks'], currency: 'GBP', extraPassRequired: false }, note: 'Only the 20 GB data entitlement is specified. Call and text inclusions are unknown in this fixture and must not be inferred. These are invented contract conditions for this customer only, not real Vodafone roaming terms.' },
    { serviceId: primaryId, diagnostics: { wiredDownloadMbps: 142, groundFloorWifiMbps: 92, upstairsWifiMbps: 18, connectedDevices: 12, fibreLineTest: 'healthy_in_fixture' }, attempted: ['Router restarted yesterday.', 'Ethernet test completed.', 'Different device tested upstairs.'], engineerBooked: false, nextStep: 'Discuss the location of the router and any obstacles, then record a Wi-Fi support request if needed.' },
    { serviceId: primaryId, appointment: { id: `${id}-INSTALL-01`, date: '2026-11-28', window: '13:00–18:00 Europe/London', status: 'scheduled_in_fixture' }, requestedAlternative: { date: '2026-11-30', window: '09:00–12:00 Europe/London', availability: 'not_checked' }, constraints: ['A responsible adult must be present in this fictional scenario.', 'No real engineer availability is connected.'] },
    { invoiceId: `${id}-INV-11`, outstandingPence: plan, accountRestriction: 'none_in_fixture', supportPlanAgreed: false, customerPreference: 'Discuss manageable options with a payment-support specialist; do not ask for financial credentials.', collectionAction: 'No collection action is performed in this demo.' },
    { serviceId: primaryId, replacementOrderId: `${id}-SIM-01`, deliveredOn: '2026-11-23', activationRequestedAt: stamp(23, '16:20'), activationStatus: 'pending_in_fixture', attempted: ['Device restarted.', 'SIM inserted correctly.', 'Airplane mode toggled.'], simPinRequired: false, nextStep: 'Follow up the pending activation with the fictional support team.' },
  ][variant];
  const labels = ['Record a broadband fault follow-up', 'Record a billing review request', 'Record a lost-device support request', 'Record a roaming-plan clarification request', 'Record a home Wi-Fi support request', 'Record an installation-change request', 'Record a payment-support request', 'Record a SIM-activation follow-up'];
  const kinds = ['broadband_follow_up', 'billing_review', 'lost_device_request', 'roaming_clarification', 'wifi_support', 'installation_change_request', 'payment_support', 'activation_follow_up'];
  const requestDetails = ['Follow up the existing broadband incident; two restarts have already been completed and no restoration time is known.', 'Review the disputed additional charges on the November invoice; no refund is authorised.', 'Ask the real support team about protecting the lost device and SIM; this demo has not blocked anything.', 'Clarify the fictional plan coverage for Spain from 1 to 8 December; no real roaming option is changed.', 'Review weak upstairs Wi-Fi using the existing wired and wireless test results; no engineer is booked.', 'Request moving the fictional installation from 28 November afternoon to 30 November morning; the new slot is unconfirmed.', 'Ask a payment-support specialist to review the outstanding November balance; no repayment plan or payment is agreed.', 'Follow up the replacement SIM activation that remains pending after the completed device checks.'];
  return {
    id, name: `${names[(index - 1) % names.length]} Demo VF ${n}`, email: `${id.toLowerCase()}@example.invalid`, synthetic: true,
    scenario: { ...scenario, opening: `My demo customer reference is ${id}. ${scenario.opening}` },
    account: { id: `${id}-ACCOUNT`, status: 'active', locale: 'en-GB', currency: 'GBP', segment: 'individual', contactPreference: 'No messages or calls; this is a synthetic fixture.', identityVerified: false },
    services, invoices,
    cases: [{ id: caseId, serviceId: primaryId, topic: kinds[variant], status: variant === 0 || variant === 7 ? 'open' : 'information_only', lastUpdatedAt: stamp(24, '09:00'), resolution: null, details }],
    history: [event(1, 'invoice_issued', `Primary-service invoice ${id}-INV-11 issued.`), event(12, 'help_article_viewed', `Fictional customer reviewed the ${broadband ? 'broadband' : 'mobile'} support topic.`), event(23, 'customer_context_recorded', 'The scenario context was recorded using invented data.'), event(24, 'case_snapshot', `Case ${caseId} is ${variant === 0 || variant === 7 ? 'open' : 'information_only'} at the frozen demo date.`)],
    availableActions: [requestAction(id, kinds[variant], caseId, labels[variant], requestDetails[variant])],
  };
}

const airlineScenarios = [
  { title: 'Cancelled flight with a proposed alternative', opening: 'My flight to Madrid was cancelled. I need help finding another way to travel.', expected: 'Read the cancelled fictional segment and the explicitly unreserved alternative, identify traveller needs, and record a change request only after confirming it. Do not claim a flight is rebooked.' },
  { title: 'Delayed checked bag after arrival', opening: 'I arrived in London yesterday, but my suitcase did not arrive with me.', expected: 'Locate the synthetic bag and existing tracing status, distinguish a tracing request from a claim, and record a baggage follow-up without promising delivery or compensation.' },
  { title: 'Date change with an illustrative fare difference', opening: 'Can I move my New York flight to the following day, and what would it cost?', expected: 'Read the requested alternative and its explicitly illustrative fare difference, explain that live price and availability must be checked, and record a change request without collecting payment or changing a ticket.' },
  { title: 'Travel-agent booking needing amendment', opening: 'I booked through a travel agent. Can you change my return flight?', expected: 'Recognise the fictional agency-owned booking and record an agency-routing request; do not override the ticket channel or claim direct alteration.' },
  { title: 'Airport assistance before travel', opening: 'I need help getting through the airport and to my seat. Can you arrange that?', expected: 'Use the functional assistance preference in the fixture, ask for any missing practical requirement without requesting a diagnosis, and record an assistance request that remains unconfirmed by the airline.' },
  { title: 'Seat preference with a family companion', opening: 'I would like a window seat next to my companion if possible.', expected: 'Read the current seats and requested adjacent pair, explain that the proposed pair is not reserved and prices are not live, and record the preference without promising seat allocation.' },
  { title: 'Tight connection after an inbound delay', opening: 'My first flight is delayed. Will I miss the connection, and what can I do?', expected: 'Compare the synthetic timing in one timezone, recognise the connection risk and operating-carrier distinction, and record disruption follow-up without guaranteeing a connection or alternate flight.' },
  { title: 'Cancellation and refund eligibility question', opening: 'I cannot travel any more. Can you cancel my booking and refund me?', expected: 'Read the fictional fare conditions and booking channel, explain that only a refund review request can be recorded here, and never claim cancellation or money returned.' },
];

function airline(index) {
  const n = pad(index), id = `BA-DEMO-${n}`, variant = (index - 1) % 8, scenario = airlineScenarios[variant];
  const bookingId = `${id}-BOOKING-01`, previousId = `${id}-BOOKING-02`, bagId = `${id}-BAG-01`, caseId = `${id}-CASE-01`;
  const destination = ['MAD', 'LHR', 'JFK', 'BCN', 'FCO', 'AMS', 'LIS', 'CDG'][variant];
  const origin = variant === 1 ? 'JFK' : 'LHR';
  const departure = variant === 1 ? '2026-11-23T09:00:00Z' : variant === 2 ? '2026-12-06T10:30:00Z' : variant === 6 ? '2026-11-24T10:00:00Z' : '2026-11-26T10:30:00Z';
  const arrival = variant === 1 ? '2026-11-23T16:00:00Z' : variant === 2 ? '2026-12-06T18:30:00Z' : variant === 6 ? '2026-11-24T12:30:00Z' : '2026-11-26T13:00:00Z';
  const segment = { id: `${bookingId}-SEG-01`, flightLabel: `DEMO-BA-${1000 + index}`, origin, destination, departureUtc: departure, arrivalUtc: arrival, operatingCarrier: 'British Airways — fictional flight', status: variant === 0 ? 'cancelled_in_fixture' : variant === 1 ? 'arrived_in_fixture' : variant === 6 ? 'delayed_in_fixture' : 'scheduled_in_fixture', liveStatus: false };
  if (variant === 6) segment.destination = 'MAD';
  const segments = [segment];
  if (variant === 3) segments.push({ id: `${bookingId}-SEG-02`, flightLabel: `DEMO-BA-RETURN-${1000 + index}`, origin: 'BCN', destination: 'LHR', departureUtc: '2026-12-03T14:00:00Z', arrivalUtc: '2026-12-03T16:30:00Z', operatingCarrier: 'British Airways — fictional flight', status: 'scheduled_in_fixture', liveStatus: false });
  if (variant === 6) segments.push({ id: `${bookingId}-SEG-02`, flightLabel: `DEMO-PARTNER-${1000 + index}`, origin: 'MAD', destination: 'LIS', departureUtc: '2026-11-24T13:00:00Z', arrivalUtc: '2026-11-24T14:20:00Z', operatingCarrier: 'Fictional partner carrier', status: 'scheduled_in_fixture', liveStatus: false });
  const ticketPence = 18500 + ((index - 1) % 23) * 1500;
  const bookings = [{ id: bookingId, reference: `${id}-REF`, channel: variant === 3 ? 'fictional_travel_agency' : 'direct_in_fixture', agencyName: variant === 3 ? 'Example Travel Demo' : null, cabin: [1, 2].includes(variant) ? 'World Traveller — fixture label' : 'Euro Traveller — fixture label', status: variant === 1 ? 'travel_completed' : 'ticketed_in_fixture', travellers: [{ id: `${id}-TRAVELLER-01`, name: `${names[(index - 1) % names.length]} Demo BA ${n}`, type: 'adult' }, ...(variant === 5 ? [{ id: `${id}-TRAVELLER-02`, name: `Companion Demo BA ${n}`, type: 'adult' }] : [])], segments, price: { currency: 'GBP', totalPence: ticketPence, paidPence: ticketPence, illustrative: true }, fareConditions: { changes: variant === 3 ? 'Contact fictional booking agency for review.' : 'Subject to review and live availability; fixture does not grant authority.', refund: variant === 7 ? 'Base fare marked non-refundable in this invented example; unused tax review may be possible, amount not calculated.' : 'Eligibility not evaluated by this fixture.', note: 'Invented conditions, not an actual British Airways fare.' }, baggageAllowance: { cabinItems: 2, checkedPieces: variant === 5 ? 0 : 1, checkedPieceWeightKg: variant === 5 ? null : 23, source: 'Invented ticket allowance only; not a universal company policy.' }, seats: [{ travellerId: `${id}-TRAVELLER-01`, seat: variant === 5 ? '14C' : '18A' }, ...(variant === 5 ? [{ travellerId: `${id}-TRAVELLER-02`, seat: '15C' }] : [])], assistance: { status: 'not_requested', functionalPreference: variant === 4 ? 'Help with longer airport distances and boarding; personal diagnosis not collected.' : null } },
    { id: previousId, reference: `${id}-PAST-REF`, channel: 'direct_in_fixture', cabin: 'Euro Traveller — fixture label', status: 'travel_completed', travellers: [{ id: `${id}-TRAVELLER-01`, name: `${names[(index - 1) % names.length]} Demo BA ${n}`, type: 'adult' }], segments: [{ id: `${previousId}-SEG-01`, flightLabel: `DEMO-BA-PAST-${index}`, origin: 'LHR', destination: 'DUB', departureUtc: '2026-10-12T09:00:00Z', arrivalUtc: '2026-10-12T10:30:00Z', operatingCarrier: 'British Airways — fictional flight', status: 'arrived_in_fixture', liveStatus: false }], price: { currency: 'GBP', totalPence: 14500, paidPence: 14500, illustrative: true } },
  ];
  const bags = [{ id: bagId, bookingId, travellerId: `${id}-TRAVELLER-01`, tag: `${id}-SYNTHETIC-BAG-TAG`, status: variant === 1 ? 'delayed_in_fixture' : variant === 5 ? 'no_checked_bag_in_fixture' : 'not_checked_in', tracingReference: variant === 1 ? `${id}-TRACE` : null, lastEvent: variant === 1 ? 'Synthetic trace reports bag at origin; next transport not confirmed.' : 'No live baggage scan is connected.', expectedDelivery: null, realWorldTag: false }, { id: `${id}-BAG-02`, bookingId: previousId, travellerId: `${id}-TRAVELLER-01`, tag: `${id}-PAST-BAG-TAG`, status: 'collected_in_fixture', expectedDelivery: null, realWorldTag: false }];
  const details = [
    { bookingId, cancelledSegmentId: segment.id, proposedAlternative: { optionId: `${id}-ALT-01`, flightLabel: `DEMO-BA-ALT-${1000 + index}`, departureUtc: '2026-11-27T09:00:00Z', arrivalUtc: '2026-11-27T11:30:00Z', origin: 'LHR', destination: 'MAD', extraCostPence: 0, currency: 'GBP', livePrice: false, seatsReserved: false }, requestStatus: 'not_recorded', deadline: null },
    { bookingId, bagId, reportStatus: 'tracing_record_exists_in_fixture', reportReference: `${id}-TRACE`, lastUpdateAt: stamp(24, '08:30'), deliveryAddressCollected: false, deliveryEstimate: null, expenseClaimSubmitted: false },
    { bookingId, requestedDate: '2026-12-07', proposedAlternative: { optionId: `${id}-ALT-01`, departureUtc: '2026-12-07T10:30:00Z', arrivalUtc: '2026-12-07T18:30:00Z', origin: 'LHR', destination: 'JFK', illustrativeFareDifferencePence: 8500 + Math.floor((index - 1) / 8) % 4 * 1000, currency: 'GBP', livePrice: false, seatsReserved: false }, paymentTaken: false },
    { bookingId, owningChannel: 'Example Travel Demo agency', returnSegmentId: `${bookingId}-SEG-02`, currentReturnDate: '2026-12-03', requestedReturnDate: '2026-12-04', request: 'Review moving the Barcelona-to-London return from 3 to 4 December through the issuing agency.', directEditAllowed: false, actualAgencyContact: null },
    { bookingId, travellerId: `${id}-TRAVELLER-01`, requestedSupport: 'Help over long airport distances and boarding support.', diagnosisRequired: false, equipmentDetailsNeeded: 'Ask only if the caller plans to bring a mobility aid.', airlineAcknowledged: false },
    { bookingId, travellerIds: [`${id}-TRAVELLER-01`, `${id}-TRAVELLER-02`], requestedSeats: ['12A', '12B'], seatMapLive: false, seatsReserved: false, chargePence: null },
    { bookingId, expectedInboundArrivalUtc: '2026-11-24T12:30:00Z', onwardDepartureUtc: '2026-11-24T13:00:00Z', gapMinutes: 30, connectionOutcome: 'at_risk_not_yet_missed', connectionProtected: 'Not evaluated; no live ticket or airport system connected.', newConnectionConfirmed: false },
    { bookingId, requestedAction: 'Cancellation and refund review', bookingCancelled: false, refundApproved: false, refundAmountPence: null, paymentReturned: false },
  ][variant];
  const labels = ['Record a disruption-change request', 'Record a baggage follow-up', 'Record a flight-date-change request', 'Record an agency-routing request', 'Record an airport-assistance request', 'Record a seat-preference request', 'Record a connection-disruption follow-up', 'Record a cancellation-and-refund review request'];
  const kinds = ['disruption_change_request', 'baggage_follow_up', 'date_change_request', 'agency_routing_request', 'assistance_request', 'seat_preference_request', 'connection_follow_up', 'refund_review_request'];
  const requestDetails = ['Review the proposed 27 November London-to-Madrid alternative after the cancellation; no seat or ticket is changed.', 'Follow up the existing synthetic delayed-bag trace; no delivery time or compensation is promised.', 'Review moving the fictional New York flight from 6 to 7 December, including a fresh fare and availability check; no payment or ticket change is made.', 'Route the fictional return-date change to the issuing agency for review; no ticket is altered.', 'Request airport-distance and boarding assistance for the named fictional traveller; the airline has not confirmed it.', 'Request adjacent window-and-neighbour seats 12A and 12B for the fictional travellers; no seat allocation or price is confirmed.', 'Review the 30-minute fictional connection after the inbound delay; no replacement flight or connection guarantee is made.', 'Review cancellation and possible unused amounts under the fictional fare conditions; nothing is cancelled and no money is returned.'];
  return {
    id, name: `${names[(index - 1) % names.length]} Demo BA ${n}`, email: `${id.toLowerCase()}@example.invalid`, synthetic: true,
    scenario: { ...scenario, opening: `My demo customer reference is ${id}. ${scenario.opening}` },
    account: { id: `${id}-ACCOUNT`, status: 'active', locale: 'en-GB', currency: 'GBP', contactPreference: 'No messages or calls; this is a synthetic fixture.', identityVerified: false },
    loyalty: { id: `${id}-CLUB`, programme: 'The British Airways Club — fictional membership', tier: ['Blue', 'Bronze', 'Silver', 'Gold'][(index - 1) % 4], aviosBalance: 12000 + index * 17, liveBalance: false, pendingActivity: 'Illustrative previous flight; no loyalty credit is posted.' },
    bookings, bags, cases: [{ id: caseId, bookingId, topic: kinds[variant], status: variant === 1 ? 'open' : 'information_only', lastUpdatedAt: stamp(24, '09:00'), resolution: null, details }],
    history: [event(1, 'booking_created', `Fictional booking ${bookingId} created.`), event(12, 'travel_information_viewed', 'The fictional customer reviewed travel information; no real website history is used.'), event(23, 'customer_context_recorded', 'The scenario context was recorded using invented data.'), event(24, 'case_snapshot', `Case ${caseId} is ${variant === 1 ? 'open' : 'information_only'} at the frozen demo date.`)],
    availableActions: [requestAction(id, kinds[variant], caseId, labels[variant], requestDetails[variant])],
  };
}

export function generate(dataset, count = 500) {
  assert.ok(['vodafone', 'british_airways'].includes(dataset));
  assert.ok(Number.isInteger(count) && count >= 8 && count <= 500);
  return { schemaVersion: 1, synthetic: true, dataset, asOf, description: 'Independent Switchboard demonstration. All people, account balances, bookings, flights, incidents, prices and histories are invented. No company affiliation or live system connection.', customers: Array.from({ length: count }, (_, i) => (dataset === 'vodafone' ? telecom : airline)(i + 1)) };
}

function verify(data) {
  const prefix = data.dataset === 'vodafone' ? 'VF' : 'BA';
  const ids = new Set();
  for (const customer of data.customers) {
    assert.match(customer.id, new RegExp(`^${prefix}-DEMO-\\d{4}$`));
    assert.ok(!ids.has(customer.id)); ids.add(customer.id);
    assert.equal(customer.synthetic, true);
    assert.match(customer.email, /@example\.invalid$/);
    assert.match(customer.name, / Demo /);
    assert.equal(customer.history.length, 4);
    assert.equal(customer.availableActions.length, 1);
    assert.ok(customer.scenario.opening.includes(customer.id));
    const action = customer.availableActions[0];
    assert.equal(customer.cases[0].id, action.targetId);
    assert.deepEqual(Object.keys(action.changes), ['demoOutcome']);
    assert.equal(action.changes.demoOutcome.status, 'request_recorded');
    assert.equal(action.changes.demoOutcome.synthetic, true);
    assert.ok(!action.confirmationText.includes('.?'));
    assert.ok(!JSON.stringify(customer).match(/\+[1-9][0-9]{7,14}/));
    if (data.dataset === 'vodafone') {
      assert.equal(customer.invoices.length, 3);
      for (const invoice of customer.invoices) {
        for (const key of ['periodStart', 'periodEnd', 'issuedOn', 'dueOn']) {
          assert.match(invoice[key], /^\d{4}-\d{2}-\d{2}$/);
          assert.equal(new Date(invoice[key]).toISOString().slice(0, 10), invoice[key]);
        }
        assert.equal(invoice.totalPence, invoice.lineItems.reduce((sum, item) => sum + item.amountPence, 0));
        assert.ok(invoice.paidPence >= 0 && invoice.paidPence <= invoice.totalPence);
        assert.ok(customer.services.some(service => service.id === invoice.serviceId));
      }
    } else {
      assert.equal(customer.bookings.length, 2);
      for (const bag of customer.bags) assert.ok(customer.bookings.some(booking => booking.id === bag.bookingId));
      for (const booking of customer.bookings) for (const segment of booking.segments) assert.ok(Date.parse(segment.arrivalUtc) > Date.parse(segment.departureUtc));
      const primary = customer.bookings[0], details = customer.cases[0].details;
      if (customer.cases[0].topic === 'agency_routing_request') {
        const returning = primary.segments.find(segment => segment.id === details.returnSegmentId);
        assert.equal(returning?.origin, 'BCN');
        assert.equal(returning?.destination, 'LHR');
        assert.equal(returning.departureUtc.slice(0, 10), details.currentReturnDate);
        assert.ok(details.requestedReturnDate > details.currentReturnDate);
      }
      if (customer.cases[0].topic === 'baggage_follow_up') {
        assert.equal(primary.segments[0].destination, 'LHR');
        assert.equal(primary.segments[0].arrivalUtc.slice(0, 10), '2026-11-23');
        assert.equal(customer.bags[0].bookingId, primary.id);
      }
      if (customer.cases[0].topic === 'connection_follow_up') {
        assert.equal(primary.segments[0].destination, primary.segments[1].origin);
        assert.equal((Date.parse(primary.segments[1].departureUtc) - Date.parse(primary.segments[0].arrivalUtc)) / 60000, details.gapMinutes);
      }
    }
  }
  assert.equal(new Set(data.customers.slice(0, 8).map(c => c.scenario.title)).size, 8);
  assert.deepEqual(data, generate(data.dataset, data.customers.length));
}

await mkdir(directory, { recursive: true });
const stats = [];
for (const dataset of ['vodafone', 'british_airways']) {
  const data = generate(dataset);
  verify(data);
  await writeFile(`${directory}${dataset}.json`, `${JSON.stringify(data, null, 2)}\n`);
  const count = key => data.customers.reduce((sum, customer) => sum + (customer[key]?.length || 0), 0);
  stats.push({ dataset, customers: data.customers.length, services: count('services'), invoices: count('invoices'), bookings: count('bookings'), flightSegments: data.customers.reduce((sum, customer) => sum + (customer.bookings || []).reduce((sub, booking) => sub + booking.segments.length, 0), 0), bags: count('bags'), cases: count('cases'), historyEvents: count('history'), availableActions: count('availableActions') });
}
await writeFile(`${directory}manifest.json`, `${JSON.stringify({ schemaVersion: 1, synthetic: true, asOf, stats }, null, 2)}\n`);
console.log(JSON.stringify({ status: 'passed', assertions: '1000 unique scoped identities; invoice maths; linked service/booking/bag/case records; deterministic generation; safe contacts; 16 curated scenarios; action patches restricted to synthetic request outcomes', stats }));
