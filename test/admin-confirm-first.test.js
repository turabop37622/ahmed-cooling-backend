// AppSetting.adminConfirmFirst: the customer's "Yes" on WhatsApp does not send a booking to the technicians; it waits
// for the admin, whose Confirm dispatches it (routes/bookings.js afterAdminConfirm).
const test = require('node:test');
const assert = require('node:assert');

// Stubs set before the bot is loaded (it takes logMessage by destructuring)
const store = require('../utils/whatsappConversationStore');
store.logMessage = async () => {};
store.setStatus = async () => {};
const cloud = require('../utils/whatsappCloud');
const sent = [];
cloud.sendTextMessage = async (to, text) => { sent.push(text); };
const dispatch = require('../utils/dispatch');
const Booking = require('../models/Booking');
const bot = require('../utils/whatsappBookingBot');

const PHONE = '+966554168612';
const pending = () => ({
  _id: 'b1', orderNumber: 'ORD-1', status: 'pending', phone: PHONE, language: 'en',
  date: '2026-12-12', time: '6:00 PM', address: 'Tijani Bashir, Al Aziziyah, Jeddah',
  whatsappBot: { confirmationSentAt: new Date() },
});

const setup = ({ adminConfirmFirst }) => {
  sent.length = 0;
  const calls = { updates: [], dispatched: [] };
  Booking.findOne = () => ({ sort: async () => pending() });
  Booking.findOneAndUpdate = async (filter, update) => { calls.updates.push(update); return { ...pending(), ...(update.$set || {}) }; };
  dispatch.getSettings = async () => ({ adminConfirmFirst, offerMode: true });
  dispatch.dispatch = async (b, opts) => { calls.dispatched.push(opts); return { mode: 'offer', booking: b, notified: 2 }; };
  return calls;
};

test('admin confirms first (default): the customer\'s Yes keeps the booking pending and does not reach technicians', async () => {
  const calls = setup({ adminConfirmFirst: true });
  assert.equal(await bot.handleBookingButton(PHONE, 'BOOKING_CONFIRM'), true);
  assert.equal(calls.updates.length, 1);
  assert.equal(calls.updates[0].$set.status, undefined, 'status is not changed');
  assert.equal(calls.updates[0].$set['whatsappBot.customerReply'], 'confirm', 'the answer is saved');
  assert.equal(calls.dispatched.length, 0, 'not sent to technicians');
  assert.match(sent[0], /checking the technicians' schedule and will confirm your time/);
});

test('admin confirms first off: the old behaviour, Yes confirms and dispatches', async () => {
  const calls = setup({ adminConfirmFirst: false });
  assert.equal(await bot.handleBookingButton(PHONE, 'BOOKING_CONFIRM'), true);
  assert.equal(calls.updates[0].$set.status, 'confirmed');
  assert.deepEqual(calls.dispatched, [{ fromStatus: 'confirmed' }]);
  assert.match(sent[0], /is confirmed/);
});
