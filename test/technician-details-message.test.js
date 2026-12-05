const test = require('node:test');
const assert = require('node:assert');
const { buildTechnicianDetailsMessage, displayPhone } = require('../utils/technicianDetailsMessage');

test('technician phone is shown in full international form', () => {
  assert.strictEqual(displayPhone('0553762426'), '+966 55 376 2426');
  assert.strictEqual(displayPhone('+966553762426'), '+966 55 376 2426');
  assert.strictEqual(displayPhone('٠٥٥٣٧٦٢٤٢٦'), '+966 55 376 2426');
  assert.strictEqual(displayPhone('+92 300 1234567'), '+92 300 1234567');
});

test('English message: name, number, will contact you soon, thank you', () => {
  const text = buildTechnicianDetailsMessage({ customerName: 'Ali', technicianName: 'Nishad', technicianPhone: '0553762426', arabic: false });
  assert.match(text, /^Hello Ali/);
  assert.match(text, /Name: Nishad/);
  assert.match(text, /Phone: \+966 55 376 2426/);
  assert.match(text, /will contact you soon/);
  assert.match(text, /Thank you/);
});

test('Arabic message for an Arabic customer, and no empty name', () => {
  const text = buildTechnicianDetailsMessage({ customerName: '', technicianName: 'نشاد', technicianPhone: '0553762426', arabic: true });
  assert.match(text, /^مرحباً 👋/);
  assert.match(text, /الاسم: نشاد/);
  assert.match(text, /\+966 55 376 2426/);
  assert.match(text, /سيتواصل معك الفني قريباً/);
  assert.match(text, /شكراً/);
});
