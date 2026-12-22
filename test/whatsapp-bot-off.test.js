// The admin switched the bot off for one chat (WhatsApp Inbox): the bot answers nothing there, not even booking
// buttons, and does not take over again after the usual idle time. The message is still saved for the inbox.
require('./helpers/quiet');
const test = require('node:test');
const assert = require('node:assert/strict');

const store = require('../utils/whatsappConversationStore');
const cloud = require('../utils/whatsappCloud');
const bookingBot = require('../utils/whatsappBookingBot');

const sent = [];
const logged = [];
let conversation;
store.logMessage = async (phone, dir, body) => { logged.push(body); return conversation; };
store.setStatus = async () => conversation;
for (const fn of ['sendTextMessage', 'sendButtonsMessage', 'sendListMessage', 'sendTemplateMessage']) {
  cloud[fn] = async (to, body) => { sent.push(body); };
}
const botCalls = [];
for (const fn of ['handleBookingButton', 'handleBookingReasonText', 'handleAddressFixText', 'handleTypedReply', 'handleBookingNote']) {
  bookingBot[fn] = async () => { botCalls.push(fn); return false; };
}
const webhook = require('../routes/whatsappWebhook');

const msg = (extra) => ({ id: `m${Math.random()}`, from: '966500000009', type: 'text', text: { body: 'Hello, how much for AC service?' }, ...extra });

test('bot switched off for a chat: a text gets no reply, even long after the admin last wrote', async () => {
  conversation = { phone: '966500000009', status: 'human', botOff: true, statusChangedAt: new Date(Date.now() - 3 * 24 * 3600e3) };
  sent.length = 0; logged.length = 0; botCalls.length = 0;
  await webhook.handleMessage(msg(), '966500000009', 'Ali');
  assert.equal(logged.length, 1, 'the message is saved for the inbox');
  assert.equal(sent.length, 0, 'no reply');
  assert.deepEqual(botCalls, [], 'not even the booking handlers');
});

test('bot switched off: a booking button tap is not answered either', async () => {
  conversation = { phone: '966500000009', status: 'human', botOff: true, statusChangedAt: new Date() };
  sent.length = 0; botCalls.length = 0;
  await webhook.handleMessage(msg({ type: 'button', text: undefined, button: { payload: 'BOOKING_CONFIRM', text: 'Yes' } }), '966500000009');
  assert.equal(sent.length, 0);
  assert.deepEqual(botCalls, []);
});
