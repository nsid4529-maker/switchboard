import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { GoogleCalendar, BookingService } from '../src/calendar.mjs';

const profile = { id: 'line-test', bookingEnabled: true, bookingCalendarId: 'appointments@example.test', bookingService: 'Installation survey', bookingDuration: 30, bookingStart: '09:00', bookingEnd: '17:00', bookingWeekdays: '1,2,3,4,5', bookingLeadHours: 1, bookingHorizonDays: 30, timezone: 'Europe/London' };
const args = token => ({ slotToken: token, callerName: 'Example caller', callbackNumber: '+442079460000', postcode: 'SW1A 1AA', confirmed: true });
function fixture(t, { now = Date.parse('2026-11-23T07:00:00Z'), settings = {} } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const events = new Map();
  const calls = { busy: 0, insert: 0, get: 0 };
  const calendar = {
    busy: async () => { calls.busy++; return []; },
    getEvent: async (_, id) => { calls.get++; return events.get(id) || null; },
    insertEvent: async (_, body) => { calls.insert++; const event = { ...body, status: 'confirmed' }; events.set(body.id, event); return event; },
  };
  let currentTime = now;
  const service = new BookingService({ db, calendar, now: () => currentTime });
  const context = { callId: 'phone-one', agentId: 'agent-one', profile: { ...profile, ...settings } };
  return { db, calendar, calls, events, service, context, now: () => currentTime, advance: ms => { currentTime += ms; } };
}
function google(responses) {
  const requests = [];
  const api = new GoogleCalendar({ clientId: 'client', clientSecret: 'secret', getRefreshToken: async () => 'refresh-secret', fetchImpl: async (url, init) => {
    requests.push({ url, ...init });
    const next = responses.shift();
    assert.ok(next, `Unexpected request to ${url}`);
    if (next.error) throw next.error;
    return new Response(next.raw ?? JSON.stringify(next.body), { status: next.status ?? 200 });
  } });
  return { api, requests };
}
const token = { body: { access_token: 'access-secret', expires_in: 3600 } };

test('Google availability fails closed on missing calendars, provider errors and malformed busy periods', async () => {
  for (const body of [{}, { calendars: {} }, { calendars: { cal: { busy: [], errors: [{ reason: 'notFound' }] } } }, { calendars: { cal: { busy: [{ start: 'bad', end: 'bad' }] } } }, { calendars: { cal: { busy: [{ start: '2026-11-23T10:00:00Z', end: '2026-11-23T09:00:00Z' }] } } }]) {
    const { api } = google([token, { body }]);
    await assert.rejects(api.busy('cal', '2026-11-23T09:00:00Z', '2026-11-23T10:00:00Z'), error => error.status === 502);
  }
  const { api, requests } = google([token, { body: { calendars: { cal: { busy: [{ start: '2026-11-23T09:00:00Z', end: '2026-11-23T09:30:00Z' }] } } } }]);
  assert.deepEqual(await api.busy('cal', '2026-11-23T09:00:00Z', '2026-11-23T10:00:00Z'), [{ start: Date.parse('2026-11-23T09:00:00Z'), end: Date.parse('2026-11-23T09:30:00Z') }]);
  assert.equal(requests[1].redirect, 'error');
  assert.ok(requests[1].signal instanceof AbortSignal);
  assert.equal(requests[1].headers.Authorization, 'Bearer access-secret');
});

test('Google calendar listing filters read-only calendars and follows pagination; event lookup distinguishes absence from failure', async () => {
  const { api, requests } = google([token, { body: { items: [{ id: 'read', accessRole: 'reader' }, { id: 'write', summary: 'Jobs', accessRole: 'writer' }], nextPageToken: 'next' } }, { body: { items: [{ id: 'own', accessRole: 'owner' }, { id: 'gone', accessRole: 'owner', deleted: true }] } }, { status: 404, body: {} }, { status: 403, body: { message: 'private error details' } }]);
  const calendars = await api.listCalendars();
  assert.deepEqual(calendars.map(c => c.id), ['write', 'own']);
  assert.match(requests[2].url, /pageToken=next/);
  assert.equal(await api.getEvent('cal/with slash', 'event'), null);
  assert.match(requests[3].url, /cal%2Fwith%20slash/);
  await assert.rejects(api.getEvent('cal', 'event'), error => error.status === 502 && !error.message.includes('private'));
});

test('Google event writes suppress notifications and do not add attendees', async () => {
  const { api, requests } = google([token, { body: { id: 'event', status: 'confirmed' } }]);
  await api.insertEvent('cal', { id: 'event', summary: 'Example' });
  assert.match(requests[1].url, /sendUpdates=none$/);
  assert.equal(JSON.parse(requests[1].body).attendees, undefined);
});

test('availability respects opening hours, notice, busy periods, closed days and real dates', async t => {
  const { service, context, calendar } = fixture(t);
  calendar.busy = async () => [{ start: Date.parse('2026-11-23T09:00:00Z'), end: Date.parse('2026-11-23T10:00:00Z') }];
  const result = await service.availability(context, { date: '2026-11-23' });
  assert.equal(result.slots.length, 5);
  assert.equal(result.slots[0].start, '2026-11-23T10:00:00.000Z');
  assert.ok(result.slots.every(slot => Date.parse(slot.end) - Date.parse(slot.start) === 30 * 60000));
  assert.equal((await service.availability(context, { date: '2026-11-28' })).slots.length, 0);
  await assert.rejects(service.availability(context, { date: '2026-02-30' }), error => error.status === 400);
  await assert.rejects(service.availability(context, { date: '2027-01-01' }), error => error.status === 400);
  const late = { ...context, profile: { ...context.profile, bookingLeadHours: 10 } };
  assert.equal((await service.availability(late, { date: '2026-11-23' })).slots.length, 0);
});

test('UK daylight-saving transitions offer real instants with explicit timezone labels', async t => {
  const spring = fixture(t, { now: Date.parse('2026-03-28T00:00:00Z'), settings: { bookingStart: '00:30', bookingEnd: '03:00', bookingWeekdays: '7' } });
  const springSlots = (await spring.service.availability(spring.context, { date: '2026-03-29' })).slots;
  assert.ok(springSlots.length > 0);
  assert.ok(springSlots.every(slot => !spring.service.parts(Date.parse(slot.start), 'Europe/London').time.startsWith('01:')));
  assert.ok(springSlots.some(slot => slot.label.includes('BST')));
  const autumn = fixture(t, { now: Date.parse('2026-10-24T00:00:00Z'), settings: { bookingStart: '01:00', bookingEnd: '03:00', bookingWeekdays: '7' } });
  const autumnSlots = (await autumn.service.availability(autumn.context, { date: '2026-10-25' })).slots;
  assert.ok(autumnSlots.some(slot => slot.label.includes('BST')));
  assert.ok(autumnSlots.some(slot => slot.label.includes('GMT')));
  assert.equal(new Set(autumnSlots.map(slot => slot.start)).size, autumnSlots.length);
  for (const slot of [...springSlots, ...autumnSlots]) assert.equal(Date.parse(slot.end) - Date.parse(slot.start), 30 * 60000);
});

test('booking requires consent and a valid offer tied to the same call, agent and configuration', async t => {
  const { service, context, calls, advance } = fixture(t);
  const slot = (await service.availability(context, { date: '2026-11-23' })).slots[0];
  await assert.rejects(service.book(context, { ...args(slot.token), confirmed: false }), error => error.status === 400);
  await assert.rejects(service.book({ ...context, callId: 'other' }, args(slot.token)), error => error.status === 400);
  await assert.rejects(service.book({ ...context, agentId: 'other' }, args(slot.token)), error => error.status === 400);
  await assert.rejects(service.book({ ...context, profile: { ...context.profile, bookingDuration: 60 } }, args(slot.token)), error => error.status === 400);
  await assert.rejects(service.book(context, args('invented')), error => error.status === 400);
  advance(16 * 60000);
  await assert.rejects(service.book(context, args(slot.token)), error => error.status === 400);
  assert.equal(calls.insert, 0);
});

test('calendar occupancy is rechecked at booking and simultaneous callers cannot take the same slot', async t => {
  const { service, context, calendar, calls } = fixture(t);
  const other = { ...context, callId: 'phone-two' };
  const one = (await service.availability(context, { date: '2026-11-23' })).slots[0];
  const two = (await service.availability(other, { date: '2026-11-23' })).slots[0];
  let release;
  const originalBusy = calendar.busy;
  calendar.busy = () => new Promise(resolve => { release = resolve; });
  const pending = service.book(context, args(one.token));
  await assert.rejects(service.book(other, args(two.token)), error => error.status === 409);
  release([]);
  assert.equal((await pending).status, 'confirmed');
  calendar.busy = originalBusy;
  await assert.rejects(service.book(other, args(two.token)), error => error.status === 409);
  assert.equal(calls.insert, 1);
  const next = (await service.availability(other, { date: '2026-11-23' })).slots[0];
  calendar.busy = async () => [{ start: Date.parse(next.start), end: Date.parse(next.end) }];
  await assert.rejects(service.book(other, args(next.token)), error => error.status === 409);
  assert.equal(calls.insert, 1);
});

test('confirmed bookings are idempotent, keep one event per call and expose no private caller data in queue metadata', async t => {
  const { service, context, calls } = fixture(t);
  const slot = (await service.availability(context, { date: '2026-11-23' })).slots[0];
  const result = await service.book(context, args(slot.token));
  assert.equal(result.status, 'confirmed');
  const again = await service.book(context, args(slot.token));
  assert.equal(again.eventId, result.eventId);
  assert.equal(calls.insert, 1);
  await assert.rejects(service.book(context, { ...args(slot.token), callerName: 'Changed' }), error => error.status === 409);
  assert.equal(service.getBooking(context.callId).status, 'confirmed');
  assert.equal(service.getBooking(context.callId).callerName, undefined);
  assert.equal(service.getBooking('unknown'), null);
});

test('ambiguous writes retain reservations across service restarts and recover the existing Google event', async t => {
  const { service, context, calendar, db, now, events, calls } = fixture(t);
  const slot = (await service.availability(context, { date: '2026-11-23' })).slots[0];
  calendar.insertEvent = async (_, body) => { calls.insert++; events.set(body.id, { ...body, status: 'confirmed' }); throw new Error('Network lost after Google committed'); };
  assert.equal((await service.book(context, args(slot.token))).status, 'pending');
  const restarted = new BookingService({ db, calendar, now });
  assert.equal(restarted.getBooking(context.callId).status, 'pending');
  const other = { ...context, callId: 'other' };
  const available = await restarted.availability(other, { date: '2026-11-23' });
  assert.ok(available.slots.every(s => Date.parse(s.start) >= Date.parse(slot.end)));
  assert.equal((await restarted.book(context, args(slot.token))).status, 'confirmed');
  assert.equal(calls.insert, 1);
});

test('mismatched or cancelled Google events are never reported as confirmed', async t => {
  for (const mutation of [event => ({ ...event, id: 'wrong' }), event => ({ ...event, status: 'cancelled' }), event => ({ ...event, start: { dateTime: '2026-11-23T15:00:00Z' } }), event => ({ ...event, extendedProperties: {} })]) {
    const { service, context, calendar } = fixture(t);
    calendar.insertEvent = async (_, body) => mutation({ ...body, status: 'confirmed' });
    const slot = (await service.availability(context, { date: '2026-11-23' })).slots[0];
    await assert.rejects(service.book(context, args(slot.token)), error => error.status === 409);
    assert.equal(service.getBooking(context.callId).status, 'pending');
  }
});

test('a failed booking recheck persists pending status and can verify the same event without another write', async t => {
  const {service,context,calendar,calls} = fixture(t);
  const slot = (await service.availability(context,{date:'2026-11-23'})).slots[0];
  const result = await service.book(context,args(slot.token));
  const getEvent = calendar.getEvent;
  calendar.getEvent = async () => {throw new Error('Calendar temporarily unavailable');};
  assert.equal((await service.book(context,args(slot.token))).status,'pending');
  assert.equal(service.getBooking(context.callId).status,'pending');
  calendar.getEvent = getEvent;
  assert.equal((await service.book(context,args(slot.token))).eventId,result.eventId);
  assert.equal(service.getBooking(context.callId).status,'confirmed');
  assert.equal(calls.insert,1);
});

test('changed or missing previously confirmed appointments remain unconfirmed and cannot be recreated after restart', async t => {
  for (const change of ['cancelled','moved','missing-after-outage']) {
    const {service,context,calendar,calls,db,events,now} = fixture(t);
    const slot = (await service.availability(context,{date:'2026-11-23'})).slots[0];
    const result = await service.book(context,args(slot.token));
    if (change === 'missing-after-outage') {
      const getEvent = calendar.getEvent;
      calendar.getEvent = async () => {throw new Error('Calendar temporarily unavailable');};
      assert.equal((await service.book(context,args(slot.token))).status,'pending');
      calendar.getEvent = getEvent;
      events.delete(result.eventId);
      assert.equal((await service.book(context,args(slot.token))).status,'pending');
    } else {
      const event = events.get(result.eventId);
      events.set(result.eventId,change === 'cancelled' ? {...event,status:'cancelled'} : {...event,start:{dateTime:'2026-11-23T15:00:00Z'}});
      await assert.rejects(service.book(context,args(slot.token)),error=>error.status===409);
    }
    assert.equal(service.getBooking(context.callId).status,'pending');
    assert.equal(service.getBooking(context.callId).needsReview,true);
    events.delete(result.eventId);
    const restarted = new BookingService({db,calendar,now});
    assert.equal((await restarted.book(context,args(slot.token))).status,'pending');
    assert.equal(restarted.getBooking(context.callId).needsReview,true);
    assert.equal(calls.insert,1);
  }
});

test('availability can offer afternoon appointments and rejects invalid requested local times', async t => {
  const { service, context } = fixture(t);
  const result = await service.availability(context, { date: '2026-11-23', afterTime: '14:00' });
  assert.equal(result.slots.length, 5);
  assert.equal(result.slots[0].start, '2026-11-23T14:00:00.000Z');
  assert.ok(result.slots.every(slot => service.parts(Date.parse(slot.start), context.profile.timezone).time >= '14:00'));
  await assert.rejects(service.availability(context, { date: '2026-11-23', afterTime: '99:00' }), error => error.status === 400);
});
