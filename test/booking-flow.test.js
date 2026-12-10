require('./helpers/quiet');
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const axios = require('axios');

process.env.JWT_SECRET = 'test-only-secret-for-booking-flow-tests';
process.env.ADMIN_EMAIL = 'admin@example.com';
process.env.BOOKING_RATE_LIMIT = '1000'; // the real default is 10 per hour per customer

const User = require('../models/User');
const Service = require('../models/Service');
const Booking = require('../models/Booking');
const Notification = require('../models/Notification');
const Technician = require('../models/Technician');
const AuditLog = require('../models/AuditLog');
const AppSetting = require('../models/AppSetting');
const autoAssign = require('../utils/autoAssign');
const router = require('../routes/bookings');

const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const IDS = { customer: '507f1f77bcf86cd799439011', other: '507f1f77bcf86cd799439012', admin: '507f1f77bcf86cd799439014', tech: '507f1f77bcf86cd799439015', booking: '507f1f77bcf86cd799439016' };
const accounts = {
  [IDS.customer]: { _id: IDS.customer, role: 'customer', isVerified: true, fullName: 'Customer', email: 'c@example.com' },
  [IDS.other]: { _id: IDS.other, role: 'customer', isVerified: true, fullName: 'Other', email: 'o@example.com' },
  [IDS.admin]: { _id: IDS.admin, role: 'admin', isVerified: true, fullName: 'Admin' },
  [IDS.tech]: { _id: IDS.tech, role: 'technician', isVerified: true, fullName: 'Tech' },
};
const token = (id) => jwt.sign({ id, role: accounts[id].role }, process.env.JWT_SECRET);
const makeBooking = (over = {}) => ({
  _id: IDS.booking, bookingId: 'BKTEST', orderNumber: 'ORD-1', user: IDS.customer, status: 'pending', statusHistory: [],
  customerName: 'Customer', phone: '+966512345678', email: 'c@example.com', date: day(2), time: '10:00 AM', currency: 'SAR',
  customerFeedback: { approved: false }, // a nested object is always "there", even when empty
  service: { name: 'AC Service' }, save: async function () { return this; }, ...over,
});

// Minimal stand-in for MongoDB's conditional update on the one booking in `db`: the filter must match
// (equality, null = missing, $in, $exists) and then $set / $unset / $push are applied.
const valueAt = (doc, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), doc);
const matchesFilter = (doc, filter) => Object.entries(filter).every(([key, cond]) => {
  const val = valueAt(doc, key);
  if (cond === null) return val === null || val === undefined;
  if (cond && typeof cond === 'object' && !cond._bsontype) {
    if ('$in' in cond) return cond.$in.map(String).includes(String(val));
    if ('$exists' in cond) return (val !== undefined) === cond.$exists;
  }
  return String(val) === String(cond);
});
const applyUpdate = (doc, update) => {
  for (const [k, v] of Object.entries(update.$set || {})) doc[k] = v;
  for (const k of Object.keys(update.$unset || {})) delete doc[k];
  for (const [k, v] of Object.entries(update.$push || {})) (doc[k] = doc[k] || []).push(...(v && Array.isArray(v.$each) ? v.$each : [v]));
};
let updates; // every conditional update that was applied
let notifications; // every in-app notification saved

let server;
let base;
let db; // the booking the mocked model returns
let emails;
let techProfile; // Technician profile returned for the assigned technician
let settingDoc; // AppSetting document (commission rate)
let autoAssignResult; // what utils/autoAssign returns for a new booking (or a function of the booking)
const originals = {};

test.before(async () => {
  for (const [obj, name] of [[User, 'findById'], [Service, 'findOne'], [Booking, 'findOne'], [Booking, 'findById'], [Booking, 'create'], [Booking, 'findOneAndUpdate'], [Technician, 'findOne'], [Technician, 'updateOne'], [axios, 'post']]) {
    originals[`${obj.modelName || 'axios'}.${name}`] = obj[name];
  }
  originals.notificationSave = Notification.prototype.save;
  originals.auditRecord = AuditLog.record;
  originals.userFindOne = User.findOne;
  originals.settingFindOne = AppSetting.findOne;
  originals.autoAssign = autoAssign.autoAssignBooking;
  AppSetting.findOne = () => ({ lean: async () => settingDoc });
  autoAssign.autoAssignBooking = async (booking) => (typeof autoAssignResult === 'function' ? autoAssignResult(booking) : autoAssignResult);
  User.findById = (id) => { const u = accounts[String(id)] || null; return { select: async () => u, then: (r, j) => Promise.resolve(u).then(r, j) }; };
  User.findOne = async (filter) => Object.values(accounts).find((a) => String(a._id) === String(filter._id) && a.role === filter.role) || null;
  Notification.prototype.save = async function () { notifications.push(this); return this; };
  AuditLog.record = async () => {};
  Technician.findOne = async (filter) => (techProfile && String(filter.user) === IDS.tech ? techProfile : null);
  Technician.updateOne = async () => ({});
  Booking.create = async (data) => ({ ...data, _id: 'new-id' });
  axios.post = async (url, payload) => { emails.push(payload); return { data: {} }; };

  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use('/api/bookings', router);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/api/bookings`;
});
test.after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  User.findById = originals['User.findById'];
  Service.findOne = originals['Service.findOne'];
  Booking.findOne = originals['Booking.findOne'];
  Booking.findById = originals['Booking.findById'];
  Booking.create = originals['Booking.create'];
  Booking.findOneAndUpdate = originals['Booking.findOneAndUpdate'];
  Technician.findOne = originals['Technician.findOne'];
  Technician.updateOne = originals['Technician.updateOne'];
  axios.post = originals['axios.post'];
  Notification.prototype.save = originals.notificationSave;
  AuditLog.record = originals.auditRecord;
  User.findOne = originals.userFindOne;
  AppSetting.findOne = originals.settingFindOne;
  autoAssign.autoAssignBooking = originals.autoAssign;
});
test.beforeEach(() => {
  emails = [];
  updates = [];
  notifications = [];
  techProfile = { user: IDS.tech, active: true, availability: true };
  settingDoc = null;
  autoAssignResult = null;
  db = makeBooking();
  Booking.findById = async () => db;
  Booking.findOne = async () => null;
  // Atomic conditional write (status changes, cancel, review, email links): applies only while the filter matches.
  Booking.findOneAndUpdate = async (filter, update) => {
    await new Promise((r) => setImmediate(r)); // let a concurrent request read the same state first
    if (!matchesFilter(db, filter)) return null;
    applyUpdate(db, update);
    updates.push({ filter, update });
    return db;
  };
  Service.findOne = async () => ({ _id: '507f1f77bcf86cd799439013', name: 'AC Service', nameAr: 'AC', icon: '🔧', basePrice: 150, category: 'ac' });
});

const call = async (method, path, who, body) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${token(who)}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
};
const goodBooking = { customerName: 'Customer', phone: '+966512345678', service: '1', date: day(3), time: '10:00 AM', address: 'Jeddah, Saudi Arabia' };

test('booking dates in the past, junk dates and junk times are rejected; "Anytime" is accepted', async () => {
  for (const bad of [{ date: '2020-01-01' }, { date: 'tomorrow' }, { date: '2026-02-31' }, { time: '25:99' }, { time: 'x'.repeat(50) }]) {
    const res = await call('POST', '/public', IDS.customer, { ...goodBooking, ...bad });
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
  const ok = await call('POST', '/public', IDS.customer, { ...goodBooking, time: 'Anytime' });
  assert.equal(ok.status, 201);
});

test('customer text is HTML-escaped inside the emails sent to the admin', async () => {
  const evil = '<script>alert(1)</script><a href="https://evil.example">click</a>';
  const res = await call('POST', '/public', IDS.customer, { ...goodBooking, customerName: `Bob ${evil}`, address: evil, comments: evil });
  assert.equal(res.status, 201);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(emails.length >= 1);
  for (const mail of emails) {
    assert.ok(!mail.htmlContent.includes('<script>'), 'script tag must be escaped');
    assert.ok(!mail.htmlContent.includes('href="https://evil.example"'), 'injected link must be escaped');
  }
  assert.ok(emails.some((m) => m.htmlContent.includes('&lt;script&gt;')));
});

test('bookings need a Saudi number and are always priced in SAR', async () => {
  for (const phone of ['+923001234567', '+97455123456']) {
    const res = await call('POST', '/public', IDS.customer, { ...goodBooking, phone });
    assert.equal(res.status, 400, phone);
  }
  let created;
  const realCreate = Booking.create;
  Booking.create = async (data) => { created = data; return { ...data, _id: 'x' }; };
  try {
    const ok = await call('POST', '/public', IDS.customer, goodBooking);
    assert.equal(ok.status, 201);
    assert.equal(created.currency, 'SAR');
    assert.equal(created.country, 'Saudi Arabia');
  } finally {
    Booking.create = realCreate;
  }
});

test('the same customer cannot book the same service and slot twice', async () => {
  Booking.findOne = async () => ({ _id: 'existing' });
  const res = await call('POST', '/public', IDS.customer, goodBooking);
  assert.equal(res.status, 409);
});

test('the old open POST /api/bookings route is gone', async () => {
  const res = await call('POST', '/', IDS.customer, { serviceId: '507f1f77bcf86cd799439013', technicianId: IDS.tech });
  assert.equal(res.status, 404);
});

test('a malformed booking id is a clean 404, not a server error', async () => {
  for (const path of ['/not-an-id', '/not-an-id/cancel', '/not-an-id/reschedule']) {
    const put = path.endsWith('cancel') || path.endsWith('reschedule');
    const res = await call(put ? 'PUT' : 'GET', path, IDS.customer, put ? {} : undefined);
    assert.equal(res.status, 404, path);
  }
});

test('reschedule validates the new date and time', async () => {
  const past = await call('PUT', `/${IDS.booking}/reschedule`, IDS.customer, { date: '2020-01-01', time: '10:00 AM' });
  assert.equal(past.status, 400);
  const ok = await call('PUT', `/${IDS.booking}/reschedule`, IDS.customer, { date: day(5), time: '11:00 AM' });
  assert.equal(ok.status, 200);
  assert.ok(db.scheduledDate instanceof Date);
  const stranger = await call('PUT', `/${IDS.booking}/reschedule`, IDS.other, { date: day(5), time: '11:00 AM' });
  assert.equal(stranger.status, 403);
});

test('feedback works once for a completed booking, validates the rating, and starts unapproved', async () => {
  db = makeBooking({ status: 'completed' });
  const badRating = await call('POST', `/${IDS.booking}/feedback`, IDS.customer, { rating: 9, comment: 'x' });
  assert.equal(badRating.status, 400);
  const stranger = await call('POST', `/${IDS.booking}/feedback`, IDS.other, { rating: 5 });
  assert.equal(stranger.status, 403);
  const ok = await call('POST', `/${IDS.booking}/feedback`, IDS.customer, { rating: 5, comment: 'Great' });
  assert.equal(ok.status, 200);
  assert.equal(db.customerFeedback.rating, 5);
  assert.equal(db.customerFeedback.approved, false);
  const again = await call('POST', `/${IDS.booking}/feedback`, IDS.customer, { rating: 4 });
  assert.equal(again.status, 400);
});

test('feedback is refused before the job is completed', async () => {
  const res = await call('POST', `/${IDS.booking}/feedback`, IDS.customer, { rating: 5 });
  assert.equal(res.status, 400);
});

const NONCE = 'a'.repeat(32);
const emailToken = (action, over = {}) => jwt.sign({ bookingId: 'BKTEST', action, nonce: NONCE, ...over }, process.env.JWT_SECRET, { audience: 'email-action', expiresIn: '7d' });
const postEmailAction = (action, id, tok) => fetch(`${base}/admin/${action}/${id}`, {
  method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `token=${encodeURIComponent(tok)}`,
}).then(async (r) => ({ status: r.status, text: await r.text() }));

test('admin email links: confirm only moves a pending booking, never a finished one, and the token is bound to the booking', async () => {
  const confirmToken = emailToken('confirm');
  Booking.findOne = async () => db;
  db = makeBooking({ status: 'in_progress', emailActionNonce: NONCE });
  assert.equal((await postEmailAction('confirm', 'BKTEST', confirmToken)).status, 409);
  assert.equal(db.status, 'in_progress');
  db = makeBooking({ status: 'completed', emailActionNonce: NONCE });
  assert.equal((await postEmailAction('confirm', 'BKTEST', confirmToken)).status, 409);
  assert.equal(db.status, 'completed');

  db = makeBooking({ status: 'pending', emailActionNonce: NONCE });
  assert.equal((await postEmailAction('confirm', 'OTHERBOOKING', confirmToken)).status, 403, 'token of a different booking');
  assert.equal((await postEmailAction('confirm', 'BKTEST', emailToken('cancel'))).status, 403, 'wrong action for this URL');
  assert.equal(db.status, 'pending');

  const ok = await postEmailAction('confirm', 'BKTEST', confirmToken);
  assert.equal(ok.status, 200);
  assert.equal(db.status, 'confirmed');
  assert.equal(db.statusHistory.at(-1).actorRole, 'admin');
});

test('admin email links: bad, legacy and expired tokens are 403 (not 200); a link works once', async () => {
  Booking.findOne = async () => db;
  db = makeBooking({ status: 'pending', emailActionNonce: NONCE });
  const legacy = jwt.sign({ bookingId: 'BKTEST', action: 'confirm' }, process.env.JWT_SECRET, { expiresIn: '7d' }); // no aud / nonce
  const otherAudience = jwt.sign({ bookingId: 'BKTEST', action: 'confirm', nonce: NONCE }, process.env.JWT_SECRET, { audience: 'login' });
  const expired = jwt.sign({ bookingId: 'BKTEST', action: 'confirm', nonce: NONCE, exp: Math.floor(Date.now() / 1000) - 10 }, process.env.JWT_SECRET, { audience: 'email-action' });
  const wrongNonce = emailToken('confirm', { nonce: 'b'.repeat(32) });
  for (const [label, tok] of [['garbage', 'not-a-token'], ['legacy', legacy], ['audience', otherAudience], ['expired', expired], ['nonce', wrongNonce]]) {
    assert.equal((await postEmailAction('confirm', 'BKTEST', tok)).status, 403, label);
    const page = await fetch(`${base}/admin/confirm/BKTEST?token=${encodeURIComponent(tok)}`);
    assert.equal(page.status, 403, `GET ${label}`);
  }
  assert.equal(db.status, 'pending');

  // GET shows the confirmation form for a good link without changing anything.
  const form = await fetch(`${base}/admin/confirm/BKTEST?token=${encodeURIComponent(emailToken('confirm'))}`);
  assert.equal(form.status, 200);
  assert.equal(db.status, 'pending');

  assert.equal((await postEmailAction('confirm', 'BKTEST', emailToken('confirm'))).status, 200);
  assert.equal(db.emailActionNonce, undefined, 'the nonce is consumed');
  await new Promise((r) => setTimeout(r, 30));
  const notesAfterFirst = notifications.length;
  const emailsAfterFirst = emails.length;
  assert.equal((await postEmailAction('confirm', 'BKTEST', emailToken('confirm'))).status, 403, 'second use of the same link');
  assert.equal((await postEmailAction('cancel', 'BKTEST', emailToken('cancel'))).status, 403, 'the other link of the same email is spent too');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(notifications.length, notesAfterFirst);
  assert.equal(emails.length, emailsAfterFirst);
  assert.equal(db.status, 'confirmed');

  Booking.findOne = async () => null;
  assert.equal((await postEmailAction('confirm', 'BKTEST', emailToken('confirm'))).status, 404);
});

test('admin email cancel link: cancels, emails and notifies the customer once', async () => {
  Booking.findOne = async () => db;
  db = makeBooking({ status: 'confirmed', emailActionNonce: NONCE });
  const res = await postEmailAction('cancel', 'BKTEST', emailToken('cancel'));
  assert.equal(res.status, 200);
  assert.equal(db.status, 'cancelled');
  assert.equal(db.cancellationReason, 'Cancelled by admin via email');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(emails.filter((m) => m.to?.[0]?.email === 'c@example.com' && /Cancelled/.test(m.subject)).length, 1, 'customer cancellation email');
  assert.equal(notifications.filter((n) => n.data?.event === 'cancelled').length, 1);
});

test('the email confirmation page escapes anything it prints', async () => {
  db = makeBooking({ status: 'pending', customerName: '<img src=x onerror=alert(1)>', emailActionNonce: NONCE });
  Booking.findOne = async () => db;
  const confirmToken = emailToken('confirm');
  const html = await fetch(`${base}/admin/confirm/BKTEST`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `token=${encodeURIComponent(confirmToken)}`,
  }).then((r) => r.text());
  assert.ok(!html.includes('<img src=x'), 'customer name must be escaped');
  assert.ok(html.includes('&lt;img'));
});

test('status changes: staff only, valid transitions only, assignment goes through the assign route', async () => {
  const asCustomer = await call('PUT', `/${IDS.booking}/status`, IDS.customer, { status: 'confirmed' });
  assert.equal(asCustomer.status, 403);

  const confirm = await call('PUT', `/${IDS.booking}/status`, IDS.admin, { status: 'confirmed' });
  assert.equal(confirm.status, 200);
  assert.equal(db.status, 'confirmed');

  const viaStatus = await call('PUT', `/${IDS.booking}/status`, IDS.admin, { status: 'assigned' });
  assert.equal(viaStatus.status, 400);

  const assign = await call('PUT', `/${IDS.booking}/assign`, IDS.admin, { technicianId: IDS.tech });
  assert.equal(assign.status, 200);
  assert.equal(db.status, 'assigned');
  assert.equal(String(db.technician), IDS.tech);

  const notAssigned = await call('PUT', `/${IDS.booking}/assign`, IDS.customer, { technicianId: IDS.tech });
  assert.equal(notAssigned.status, 403);

  const backwards = await call('PUT', `/${IDS.booking}/status`, IDS.admin, { status: 'pending' });
  assert.equal(backwards.status, 400);
  db.status = 'confirmed';
  const skipAhead = await call('PUT', `/${IDS.booking}/status`, IDS.admin, { status: 'in_progress' });
  assert.equal(skipAhead.status, 200, 'the admin panel\'s "In Progress" button works straight after confirming');
  db.status = 'assigned';
  const notTechnicianRole = await call('PUT', `/${IDS.booking}/assign`, IDS.admin, { technicianId: IDS.customer });
  assert.equal(notTechnicianRole.status, 400, 'only technician accounts can be assigned');

  const techMove = await call('PUT', `/${IDS.booking}/status`, IDS.tech, { status: 'on_the_way' });
  assert.equal(techMove.status, 200);
  db.technician = IDS.other;
  const wrongTech = await call('PUT', `/${IDS.booking}/status`, IDS.tech, { status: 'in_progress' });
  assert.equal(wrongTech.status, 403);
});

test('cancel: owner only, only while pending or confirmed, and the reason is length-limited', async () => {
  const stranger = await call('PUT', `/${IDS.booking}/cancel`, IDS.other, { reason: 'x' });
  assert.equal(stranger.status, 403);
  const ok = await call('PUT', `/${IDS.booking}/cancel`, IDS.customer, { reason: 'y'.repeat(5000) });
  assert.equal(ok.status, 200);
  assert.equal(db.cancellationReason.length, 500);
  const again = await call('PUT', `/${IDS.booking}/cancel`, IDS.customer, {});
  assert.equal(again.status, 400);
});

test('server errors never leak internal messages', async () => {
  Booking.findById = () => {
    const chain = { populate: () => chain, then: (resolve, reject) => Promise.reject(new Error('secret internal detail: mongodb://user:pass@host')).then(resolve, reject) };
    return chain;
  };
  const res = await call('GET', `/${IDS.booking}`, IDS.customer);
  assert.equal(res.status, 500);
  assert.ok(!res.text.includes('secret internal detail'));
});

// ---------------------------------------------------------------------------------------------------------------
// Status machine per role (FIX-CONTRACT): admin / technician transition tables, atomic updates, 409 on repeats.
// ---------------------------------------------------------------------------------------------------------------
const ALL = ['pending', 'confirmed', 'assigned', 'on_the_way', 'in_progress', 'completed', 'cancelled'];
const ADMIN_OK = {
  pending: ['confirmed', 'cancelled'],
  confirmed: ['in_progress', 'cancelled'],
  assigned: ['on_the_way', 'in_progress', 'cancelled'],
  on_the_way: ['in_progress', 'cancelled'],
  in_progress: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};
const TECH_OK = { assigned: ['on_the_way'], on_the_way: ['in_progress'], in_progress: ['completed'] };

test('status transitions follow the admin table exactly; "assigned" only via /assign', async () => {
  for (const from of ALL) {
    for (const to of ALL) {
      db = makeBooking({ status: from, technician: IDS.tech });
      const res = await call('PUT', `/${IDS.booking}/status`, IDS.admin, { status: to, reason: 'Customer asked' });
      let expected = ADMIN_OK[from].includes(to) ? 200 : 400;
      if (to === from) expected = to === 'assigned' ? 400 : 409; // a repeat of the current state is a conflict
      assert.equal(res.status, expected, `admin ${from} -> ${to}`);
      assert.equal(db.status, expected === 200 ? to : from, `admin ${from} -> ${to} stored`);
    }
  }
});

test('technicians: only their own bookings, only assigned -> on_the_way -> in_progress -> completed, never cancel', async () => {
  for (const from of ALL) {
    for (const to of ALL) {
      db = makeBooking({ status: from, technician: IDS.tech });
      const res = await call('PUT', `/${IDS.booking}/status`, IDS.tech, { status: to });
      let expected = (TECH_OK[from] || []).includes(to) ? 200 : 400;
      if (to === 'assigned') expected = 400;
      else if (to === from) expected = 409;
      else if (to === 'cancelled') expected = 403;
      assert.equal(res.status, expected, `technician ${from} -> ${to}`);
    }
  }
  db = makeBooking({ status: 'assigned', technician: IDS.other });
  assert.equal((await call('PUT', `/${IDS.booking}/status`, IDS.tech, { status: 'on_the_way' })).status, 403);
  assert.equal(db.status, 'assigned');
});

test('a double-clicked status change applies once: 409, one notification, one email', async () => {
  db = makeBooking({ status: 'pending' });
  const results = await Promise.all([
    call('PUT', `/${IDS.booking}/status`, IDS.admin, { status: 'confirmed' }),
    call('PUT', `/${IDS.booking}/status`, IDS.admin, { status: 'confirmed' }),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const again = await call('PUT', `/${IDS.booking}/status`, IDS.admin, { status: 'confirmed' });
  assert.equal(again.status, 409);
  assert.equal(again.json.message, 'Booking was already changed');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(notifications.filter((n) => n.data?.event === 'confirmed').length, 1);
  assert.equal(emails.filter((m) => /CONFIRMED/.test(m.subject)).length, 1);
  assert.equal(updates.length, 1);
  const entry = db.statusHistory.at(-1);
  assert.equal(entry.actorRole, 'admin');
  assert.equal(String(entry.actor), IDS.admin);
});

test('expectedStatus that no longer matches is a 409 and changes nothing', async () => {
  db = makeBooking({ status: 'confirmed' });
  const res = await call('PUT', `/${IDS.booking}/status`, IDS.admin, { status: 'cancelled', expectedStatus: 'pending', reason: 'x' });
  assert.equal(res.status, 409);
  assert.equal(db.status, 'confirmed');
  assert.equal((await call('PUT', `/${IDS.booking}/status`, IDS.admin, { status: 'cancelled', expectedStatus: 'bogus' })).status, 400);
  const ok = await call('PUT', `/${IDS.booking}/status`, IDS.admin, { status: 'cancelled', expectedStatus: 'confirmed' });
  assert.equal(ok.status, 200);
});

test('admin cancel records the reason (default "Cancelled by admin") and never touches technicianNotes', async () => {
  db = makeBooking({ status: 'assigned', technician: IDS.tech, technicianNotes: 'Bring ladder' });
  const res = await call('PUT', `/${IDS.booking}/status`, IDS.admin, { status: 'cancelled', reason: 'Customer travelling', notes: 'admin text' });
  assert.equal(res.status, 200);
  assert.equal(db.cancellationReason, 'Customer travelling');
  assert.equal(db.technicianNotes, 'Bring ladder');
  assert.ok(db.cancelledAt instanceof Date);
  db = makeBooking({ status: 'pending' });
  await call('PUT', `/${IDS.booking}/status`, IDS.admin, { status: 'cancelled' });
  assert.equal(db.cancellationReason, 'Cancelled by admin');
});

test('assign: technician must exist, be active and available; repeat assignment is a 409', async () => {
  db = makeBooking({ status: 'confirmed' });
  techProfile = { user: IDS.tech, active: true, availability: false };
  assert.equal((await call('PUT', `/${IDS.booking}/assign`, IDS.admin, { technicianId: IDS.tech })).status, 400, 'unavailable');
  techProfile = { user: IDS.tech, active: false, availability: true };
  assert.equal((await call('PUT', `/${IDS.booking}/assign`, IDS.admin, { technicianId: IDS.tech })).status, 400, 'inactive');
  techProfile = null;
  assert.equal((await call('PUT', `/${IDS.booking}/assign`, IDS.admin, { technicianId: IDS.tech })).status, 400, 'no technician profile');
  assert.equal(db.status, 'confirmed');

  techProfile = { user: IDS.tech, active: true, availability: true };
  const ok = await call('PUT', `/${IDS.booking}/assign`, IDS.admin, { technicianId: IDS.tech });
  assert.equal(ok.status, 200);
  assert.equal(db.status, 'assigned');
  const twice = await call('PUT', `/${IDS.booking}/assign`, IDS.admin, { technicianId: IDS.tech });
  assert.equal(twice.status, 409);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(notifications.filter((n) => n.data?.event === 'assigned' && n.data?.kind !== 'job').length, 1, 'customer told once');
  const pushes = notifications.filter((n) => n.data?.kind === 'job');
  assert.equal(pushes.length, 1, 'technician told once');
  assert.equal(String(pushes[0].user), IDS.tech);
  assert.equal(pushes[0].data.event, 'assigned');
  assert.equal(pushes[0].data.bookingId, IDS.booking);
  assert.ok(pushes[0].data.titleAr && pushes[0].data.messageAr, 'EN + AR text');
  assert.equal(db.assignedBy, 'admin');
  assert.ok(db.assignedAt instanceof Date);
});

test('assign from pending records the confirmation too; reassigning tells the previous technician', async () => {
  db = makeBooking({ status: 'pending' });
  const ok = await call('PUT', `/${IDS.booking}/assign`, IDS.admin, { technicianId: IDS.tech });
  assert.equal(ok.status, 200);
  assert.equal(db.status, 'assigned');
  assert.deepEqual(db.statusHistory.map((h) => h.status), ['confirmed', 'assigned']);
  assert.ok(db.statusHistory.every((h) => h.actorRole === 'admin'));

  // Hand the not-started job to another technician: the old one gets a 'reassigned' push.
  const OTHER_TECH = '507f1f77bcf86cd799439017';
  accounts[OTHER_TECH] = { _id: OTHER_TECH, role: 'technician', isVerified: true, fullName: 'Tech Two' };
  const realFindOne = Technician.findOne;
  Technician.findOne = async (filter) => ({ user: filter.user, active: true, availability: true });
  try {
    await new Promise((r) => setTimeout(r, 30));
    notifications = [];
    const re = await call('PUT', `/${IDS.booking}/assign`, IDS.admin, { technicianId: OTHER_TECH });
    assert.equal(re.status, 200);
    assert.equal(String(db.technician), OTHER_TECH);
    await new Promise((r) => setTimeout(r, 30));
    const pushes = notifications.filter((n) => n.data?.kind === 'job');
    assert.deepEqual(pushes.map((n) => `${n.user}:${n.data.event}`).sort(), [`${IDS.tech}:reassigned`, `${OTHER_TECH}:assigned`].sort());
  } finally {
    Technician.findOne = realFindOne;
    delete accounts[OTHER_TECH];
  }
  db.status = 'on_the_way';
  assert.equal((await call('PUT', `/${IDS.booking}/assign`, IDS.admin, { technicianId: IDS.tech })).status, 400, 'started jobs cannot be reassigned');
});

test('reschedule: date must be today..+60 days (Riyadh) and the time a real slot; who moved it is recorded', async () => {
  for (const bad of [{ date: day(-2), time: '10:00 AM' }, { date: day(75), time: '10:00 AM' }, { date: day(4), time: '25:00' }, { date: day(4), time: 'soon' }, { date: '2026-13-01' }]) {
    db = makeBooking();
    const res = await call('PUT', `/${IDS.booking}/reschedule`, IDS.customer, bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
  db = makeBooking();
  const own = await call('PUT', `/${IDS.booking}/reschedule`, IDS.customer, { date: day(4), time: '4:30pm' });
  assert.equal(own.status, 200);
  assert.equal(db.time, '04:30 PM');
  assert.equal(db.rescheduledBy, 'customer');
  assert.equal(db.previousSchedule.date, day(2));
  assert.equal(own.json.message, 'Booking rescheduled');

  db = makeBooking({ status: 'assigned', technician: IDS.tech });
  const byAdmin = await call('PUT', `/${IDS.booking}/reschedule`, IDS.admin, { date: day(6), time: '09:00 AM' });
  assert.equal(byAdmin.status, 200);
  assert.equal(db.rescheduledBy, 'admin');
  assert.match(byAdmin.json.message, /customer has been notified/);
  await new Promise((r) => setTimeout(r, 30));
  const note = notifications.find((n) => n.data?.event === 'rescheduled_admin');
  assert.match(note.message, /Our team moved your booking/);
  const techPush = notifications.find((n) => n.data?.kind === 'job');
  assert.equal(techPush.data.event, 'rescheduled', 'the assigned technician is told too');
  assert.equal(String(techPush.user), IDS.tech);
  assert.match(note.data.messageAr, /قام فريقنا/);

  // Customers may move an assigned job until the technician is on the way, but not after that
  db = makeBooking({ status: 'assigned' });
  assert.equal((await call('PUT', `/${IDS.booking}/reschedule`, IDS.customer, { date: day(6) })).status, 200, 'customers can move an assigned job');
  db = makeBooking({ status: 'on_the_way' });
  assert.equal((await call('PUT', `/${IDS.booking}/reschedule`, IDS.customer, { date: day(6) })).status, 400, 'customers cannot move a job once the technician is on the way');
});

test('booking create: time is normalised, and the duplicate check covers the whole day, the account and the phone, legacy service ids', async () => {
  let created;
  let duplicateQuery;
  const realCreate = Booking.create;
  Booking.create = async (data) => { created = data; return { ...data, _id: 'x' }; };
  Booking.findOne = async (q) => { if (q.$and) duplicateQuery = q; return null; };
  try {
    const ok = await call('POST', '/public', IDS.customer, { ...goodBooking, time: '10:00am' });
    assert.equal(ok.status, 201);
    assert.equal(created.time, '10:00 AM');
    assert.ok(!('emailActionNonce' in ok.json.data.booking), 'the email-link secret is not sent to the customer');
    assert.match(created.emailActionNonce, /^[a-f0-9]{32}$/);
    assert.match(created.orderNumber, /^ORD-\d{8}-[A-F0-9]{8}$/);
    assert.equal(duplicateQuery.time, undefined, 'any time on that day counts');
    assert.equal(duplicateQuery.date, goodBooking.date);
    const [who, svc] = duplicateQuery.$and;
    assert.ok(who.$or.some((c) => String(c.user) === IDS.customer), 'same account');
    assert.ok(who.$or.some((c) => c.phone && c.phone.$in.length > 0), 'same phone number');
    const ids = svc.$or[0]['service.id'].$in.map(String);
    assert.ok(ids.includes('507f1f77bcf86cd799439013'), 'string id');
    assert.ok(svc.$or[0]['service.id'].$in.some((v) => v && v._bsontype === 'ObjectId'), 'ObjectId');
    assert.deepEqual(duplicateQuery.deletedAt, null);
  } finally {
    Booking.create = realCreate;
  }
});

test('booking create: the same service again on the same day (another time) is refused while the first is open', async () => {
  let createdCount = 0;
  const realCreate = Booking.create;
  Booking.create = async (data) => { createdCount += 1; return { ...data, _id: 'x' }; };
  Booking.findOne = async (q) => (q.$and ? { orderNumber: 'ORD-20261207-78723471', date: goodBooking.date, time: '8:00 PM', status: 'assigned' } : null);
  try {
    const res = await call('POST', '/public', IDS.customer, { ...goodBooking, time: '6:00 PM' });
    assert.equal(res.status, 409);
    assert.equal(res.json.duplicate, true);
    assert.equal(res.json.existingOrderNumber, 'ORD-20261207-78723471');
    assert.match(res.json.message, /already have an open booking/);
    assert.equal(createdCount, 0, 'no second booking');
  } finally {
    Booking.create = realCreate;
  }
});

test('booking create: two identical requests at the same moment make one booking', async () => {
  let createdCount = 0;
  const realCreate = Booking.create;
  Booking.create = async (data) => { createdCount += 1; await new Promise((r) => setTimeout(r, 40)); return { ...data, _id: 'x' }; };
  Booking.findOne = async () => null; // neither request sees the other in the database yet
  try {
    const results = await Promise.all([
      call('POST', '/public', IDS.customer, { ...goodBooking }),
      call('POST', '/public', IDS.customer, { ...goodBooking }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    assert.equal(createdCount, 1);
  } finally {
    Booking.create = realCreate;
  }
});

test('soft-deleted bookings are invisible to customers', async () => {
  db = makeBooking({ deletedAt: new Date() });
  Booking.findById = () => { const q = { populate: () => q, then: (r, j) => Promise.resolve(db).then(r, j) }; return q; };
  assert.equal((await call('GET', `/${IDS.booking}`, IDS.customer)).status, 404);
  Booking.findById = async () => db;
  assert.equal((await call('PUT', `/${IDS.booking}/cancel`, IDS.customer, {})).status, 404);
  assert.equal((await call('PUT', `/${IDS.booking}/reschedule`, IDS.customer, { date: day(4) })).status, 404);
  assert.equal((await call('PUT', `/${IDS.booking}/status`, IDS.admin, { status: 'confirmed' })).status, 404);
});

test('report-issue sends a bilingual notification', async () => {
  const res = await call('PUT', `/${IDS.booking}/report-issue`, IDS.admin, { issueType: 'invalid_address' });
  assert.equal(res.status, 200);
  const note = notifications.at(-1);
  assert.equal(note.title, 'Invalid Address');
  assert.equal(note.data.titleAr, 'العنوان غير صحيح');
  assert.match(note.data.messageAr, /عنوانك/);
  assert.ok(note.expiresAt instanceof Date && note.expiresAt > new Date(Date.now() + 89 * 86400000));
});

// ---------------------------------------------------------------------------------------------------------------
// Technicians: auto-assign on create, one active job at a time, completion + commission (TECH-CONTRACT).
// ---------------------------------------------------------------------------------------------------------------
test('booking create (admin confirms first OFF): an auto-assigned booking is returned as assigned and the technician gets a job push', async () => {
  const dispatchMod = require('../utils/dispatch');
  const realGetSettings = dispatchMod.getSettings;
  dispatchMod.getSettings = async () => ({ ...(await realGetSettings()), adminConfirmFirst: false });
  try {
  autoAssignResult = (booking) => ({
    booking: { ...booking, status: 'assigned', technician: IDS.tech, assignedBy: 'auto', assignedAt: new Date() },
    technician: { _id: IDS.tech, fullName: 'Tech' },
  });
  const res = await call('POST', '/public', IDS.customer, goodBooking);
  assert.equal(res.status, 201);
  assert.equal(res.json.data.booking.status, 'assigned');
  assert.equal(res.json.data.booking.assignedBy, 'auto');
  await new Promise((r) => setTimeout(r, 30));
  const push = notifications.find((n) => n.data?.kind === 'job');
  assert.equal(String(push.user), IDS.tech);
  assert.equal(push.data.event, 'assigned');
  assert.match(push.message, /^New job: AC Service · .+ · Jeddah/);
  assert.ok(notifications.some((n) => n.data?.event === 'assigned' && String(n.user) === IDS.customer), 'customer told a technician was assigned');

  // Nobody matched: the booking stays pending and the request still succeeds.
  autoAssignResult = null;
  notifications = [];
  const pending = await call('POST', '/public', IDS.customer, { ...goodBooking, time: '11:00 AM' });
  assert.equal(pending.status, 201);
  assert.equal(pending.json.data.booking.status, 'pending');
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(!notifications.some((n) => n.data?.kind === 'job'));
  } finally {
    dispatchMod.getSettings = realGetSettings;
  }
});

test('booking create (admin confirms first, the default): the booking waits for the admin, nobody is assigned', async () => {
  let called = false;
  autoAssignResult = (booking) => { called = true; return { booking: { ...booking, status: 'assigned', technician: IDS.tech }, technician: { _id: IDS.tech } }; };
  const res = await call('POST', '/public', IDS.customer, { ...goodBooking, time: '3:00 PM' });
  assert.equal(res.status, 201);
  assert.equal(res.json.data.booking.status, 'pending');
  assert.equal(called, false, 'not sent to technicians before the admin confirms');
  autoAssignResult = null;
});

test('booking create with WhatsApp on: nothing goes to a technician until the customer confirms on WhatsApp', async () => {
  const whatsappCloud = require('../utils/whatsappCloud');
  const savedConfigured = whatsappCloud.isConfigured;
  whatsappCloud.isConfigured = () => true;
  try {
    // A technician WOULD be available, but the booking must stay pending so the bot can ask the customer first.
    autoAssignResult = (booking) => ({
      booking: { ...booking, status: 'assigned', technician: IDS.tech, assignedBy: 'auto', assignedAt: new Date() },
      technician: { _id: IDS.tech, fullName: 'Tech' },
    });
    notifications = [];
    const res = await call('POST', '/public', IDS.customer, goodBooking);
    assert.equal(res.status, 201);
    assert.equal(res.json.data.booking.status, 'pending', 'still pending, waiting for the customer\'s WhatsApp confirmation');
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(!notifications.some((n) => n.data?.kind === 'job'), 'no technician was told');
    assert.ok(!notifications.some((n) => n.data?.event === 'assigned'), 'the customer was not told a technician was assigned');
  } finally {
    whatsappCloud.isConfigured = savedConfigured;
    autoAssignResult = null;
  }
});

test('one active job: a technician cannot start a second job while one is on the way / in progress (409)', async () => {
  let busyQuery;
  Booking.findOne = async (filter) => {
    busyQuery = filter;
    return String(filter.technician) === IDS.tech && filter.status?.$in?.includes('in_progress') ? { _id: '507f1f77bcf86cd799439099' } : null;
  };
  for (const to of ['on_the_way']) {
    db = makeBooking({ status: 'assigned', technician: IDS.tech });
    const res = await call('PUT', `/${IDS.booking}/status`, IDS.tech, { status: to });
    assert.equal(res.status, 409, `assigned -> ${to}`);
    assert.equal(res.json.message, 'Finish your current job first');
    assert.equal(res.json.activeJobId, '507f1f77bcf86cd799439099');
    assert.equal(db.status, 'assigned', 'nothing changed');
  }
  assert.deepEqual(busyQuery._id, { $ne: IDS.booking }, 'the job itself does not count');
  assert.deepEqual(busyQuery.status, { $in: ['on_the_way', 'in_progress'] });
  assert.equal(busyQuery.deletedAt, null);

  // An admin is not limited by the rule.
  db = makeBooking({ status: 'assigned', technician: IDS.tech });
  assert.equal((await call('PUT', `/${IDS.booking}/status`, IDS.admin, { status: 'in_progress' })).status, 200);

  // Moving the current job forward is always allowed.
  db = makeBooking({ status: 'on_the_way', technician: IDS.tech });
  assert.equal((await call('PUT', `/${IDS.booking}/status`, IDS.tech, { status: 'in_progress' })).status, 200);
  db = makeBooking({ status: 'in_progress', technician: IDS.tech, totalAmount: 100 });
  assert.equal((await call('PUT', `/${IDS.booking}/status`, IDS.tech, { status: 'completed' })).status, 200);

  // Once the other job is done the technician can start the next one.
  Booking.findOne = async () => null;
  db = makeBooking({ status: 'assigned', technician: IDS.tech });
  assert.equal((await call('PUT', `/${IDS.booking}/status`, IDS.tech, { status: 'on_the_way' })).status, 200);
});

test('completion: 7% commission of the booking price; an amount sent by the technician is ignored', async () => {
  const complete = async (body, over = {}, who = IDS.tech) => {
    db = makeBooking({ status: 'in_progress', technician: IDS.tech, totalAmount: 180, ...over });
    return call('PUT', `/${IDS.booking}/status`, who, { status: 'completed', ...body });
  };
  let res = await complete({ note: 'Gas refill' });
  assert.equal(res.status, 200);
  assert.deepEqual({ ...db.commission }, { rate: 0.07, base: 180, amount: 12.6, technicianShare: 167.4 });
  assert.equal(db.completion.amountCollected, 180);
  assert.equal(db.completion.note, 'Gas refill');
  assert.equal(db.completion.completedByRole, 'technician');
  assert.equal(String(db.completion.completedBy), IDS.tech);
  assert.ok(db.completion.completedAt instanceof Date);

  // An old app still sending an amount: lower, higher or junk, the booking price is used.
  for (const sent of [100, 0, 250, -1, 'abc']) {
    res = await complete({ amountCollected: sent });
    assert.equal(res.status, 200, JSON.stringify(sent));
    assert.equal(db.completion.amountCollected, 180);
    assert.equal(db.commission.amount, 12.6);
  }
  await complete({}, { totalAmount: 99.99 });
  assert.deepEqual({ ...db.commission }, { rate: 0.07, base: 99.99, amount: 7, technicianShare: 92.99 }, 'rounded');
  await complete({}, { totalAmount: 0 });
  assert.deepEqual({ ...db.commission }, { rate: 0.07, base: 0, amount: 0, technicianShare: 0 });
  // Accepted in offer mode at 10%: that rate stays, even if the admin changed the rate since.
  await complete({}, { commissionHold: { status: 'held', rate: 0.1, amount: 18 } });
  assert.deepEqual({ ...db.commission }, { rate: 0.1, base: 180, amount: 18, technicianShare: 162, prepaid: true });

  // An admin completing uses the booking total.
  await complete({ amountCollected: 999 }, {}, IDS.admin);
  assert.equal(db.completion.amountCollected, 180);
  assert.equal(db.completion.completedByRole, 'admin');
  assert.equal(db.commission.amount, 12.6);

  // No technician on the booking: completion is recorded, no commission.
  await complete({}, { technician: undefined }, IDS.admin);
  assert.equal(db.status, 'completed');
  assert.equal(db.commission, undefined);
});

test('completion: the commission rate is read at completion time and frozen on the booking', async () => {
  settingDoc = { key: 'app', commissionRate: 0.1 };
  db = makeBooking({ status: 'in_progress', technician: IDS.tech, totalAmount: 200 });
  assert.equal((await call('PUT', `/${IDS.booking}/status`, IDS.tech, { status: 'completed' })).status, 200);
  const first = db;
  assert.deepEqual({ ...first.commission }, { rate: 0.1, base: 200, amount: 20, technicianShare: 180 });

  settingDoc = { key: 'app', commissionRate: 0.05 }; // the admin changes the rate afterwards
  db = makeBooking({ status: 'in_progress', technician: IDS.tech, totalAmount: 200 });
  await call('PUT', `/${IDS.booking}/status`, IDS.tech, { status: 'completed' });
  assert.equal(db.commission.rate, 0.05);
  assert.equal(db.commission.amount, 10);
  assert.equal(first.commission.rate, 0.1, 'the earlier booking keeps its rate');

  settingDoc = { key: 'app', commissionRate: 7 }; // corrupt value -> default 7%
  db = makeBooking({ status: 'in_progress', technician: IDS.tech, totalAmount: 100 });
  await call('PUT', `/${IDS.booking}/status`, IDS.tech, { status: 'completed' });
  assert.equal(db.commission.rate, 0.07);
});

test('admin cancel of an assigned booking pushes the technician', async () => {
  db = makeBooking({ status: 'assigned', technician: IDS.tech });
  assert.equal((await call('PUT', `/${IDS.booking}/status`, IDS.admin, { status: 'cancelled', reason: 'Customer away' })).status, 200);
  await new Promise((r) => setTimeout(r, 30));
  const push = notifications.find((n) => n.data?.kind === 'job');
  assert.equal(push.data.event, 'cancelled');
  assert.equal(String(push.user), IDS.tech);
});

test('WhatsApp booking for a number an unproven app account typed in: phone-only booking, no crash', async () => {
  const dispatch = require('../utils/dispatch');
  const saved = { findOne: User.findOne, create: Booking.create, dispatch: dispatch.dispatch };
  let created = null;
  User.findOne = async () => ({ _id: IDS.other, role: 'customer', authProvider: 'local', email: 'o@example.com', password: 'x', fullName: 'Other' });
  Booking.create = async (data) => { created = data; return { ...data, _id: IDS.booking }; };
  dispatch.dispatch = async () => null;
  try {
    const booking = await router.createBookingForPhone({
      customerName: 'Walk-in', phone: '0565635279', serviceRecord: { _id: 'svc1', name: 'AC Repair', basePrice: 150, category: 'ac' },
      date: day(1), time: 'Anytime', address: 'Al Faiha, Jeddah', language: 'ar',
    });
    assert.equal(created.user, undefined, 'not attached to the unproven account');
    assert.equal(created.statusHistory[0].actor, undefined);
    assert.equal(created.email, '');
    assert.equal(booking.status, 'pending');
  } finally {
    User.findOne = saved.findOne; Booking.create = saved.create; dispatch.dispatch = saved.dispatch;
  }
});

test('admin confirms first: a WhatsApp booking waits for the admin, and the admin\'s Confirm sends it to the technicians', async () => {
  const dispatch = require('../utils/dispatch');
  const saved = { findOne: User.findOne, create: Booking.create, dispatch: dispatch.dispatch };
  let created = null;
  const dispatched = [];
  User.findOne = async () => null;
  Booking.create = async (data) => { created = data; return { ...data, _id: IDS.booking }; };
  dispatch.dispatch = async (b, opts) => { dispatched.push(opts || {}); return null; };
  try {
    const realUserCreate = User.create;
    User.create = async (d) => ({ ...d, _id: IDS.other });
    await router.createBookingForPhone({
      customerName: 'Ayesha', phone: '0554168612', serviceRecord: { _id: 'svc2', name: 'Microwave Repair', basePrice: 150, category: 'appliance' },
      date: day(2), time: '6:00 PM', address: 'Al Aziziyah, Jeddah', language: 'en',
    });
    User.create = realUserCreate;
    assert.equal(created.status, 'pending');
    assert.equal(created.whatsappBot.customerReply, 'confirm', 'no "please confirm" template for it');
    assert.equal(dispatched.length, 0, 'not sent to technicians on creation');

    // The admin confirms it on the Bookings page: now it goes to the technicians
    db = makeBooking({ status: 'pending' });
    assert.equal((await call('PUT', `/${IDS.booking}/status`, IDS.admin, { status: 'confirmed' })).status, 200);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(dispatched, [{ fromStatus: 'confirmed' }]);
  } finally {
    User.findOne = saved.findOne; Booking.create = saved.create; dispatch.dispatch = saved.dispatch;
  }
});

test('WhatsApp booking: the same number cannot book the same service twice on one day', async () => {
  const saved = { findOne: Booking.findOne, create: Booking.create };
  let createdCount = 0;
  Booking.findOne = async (q) => (q.$and ? { orderNumber: 'ORD-1', date: day(1), time: '8:00 PM', status: 'pending' } : null);
  Booking.create = async (data) => { createdCount += 1; return { ...data, _id: IDS.booking }; };
  try {
    await assert.rejects(
      router.createBookingForPhone({
        customerName: 'Ayesha', phone: '0554168612', serviceRecord: { _id: 'svc1', name: 'Microwave Repair', basePrice: 150, category: 'appliance' },
        date: day(1), time: '6:00 PM', address: 'Al Aziziyah, Jeddah', language: 'en',
      }),
      (err) => err.code === 'DUPLICATE_BOOKING' && err.existing.orderNumber === 'ORD-1'
    );
    assert.equal(createdCount, 0);
  } finally {
    Booking.findOne = saved.findOne; Booking.create = saved.create;
  }
});
