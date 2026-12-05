// "Your technician" message an admin sends to a customer from the WhatsApp inbox: the technician's name and number,
// and that the technician will contact them soon. Arabic for a customer who writes in Arabic, English otherwise.
const { canonicalSaudiMobile, toAsciiDigits } = require('./phone');

// +966553762426 -> "+966 55 376 2426" (easy to read and to tap); other numbers are kept as typed.
const displayPhone = (phone) => {
  const saudi = canonicalSaudiMobile(String(phone || ''));
  if (!saudi) return toAsciiDigits(String(phone || '')).trim();
  const d = saudi.slice(4); // 9 digits: 5XXXXXXXX
  return `+966 ${d.slice(0, 2)} ${d.slice(2, 5)} ${d.slice(5)}`;
};

const buildTechnicianDetailsMessage = ({ customerName, technicianName, technicianPhone, arabic }) => {
  const name = String(customerName || '').trim();
  const tech = String(technicianName || '').trim();
  const phone = displayPhone(technicianPhone);
  if (arabic) {
    return [
      `مرحباً${name ? ` ${name}` : ''} 👋`,
      '',
      'بيانات الفني المسؤول عن طلبك:',
      `👤 الاسم: ${tech}`,
      `📞 الجوال: ⁦${phone}⁩`, // left-to-right isolate: the number stays in order inside Arabic text
      '',
      'سيتواصل معك الفني قريباً.',
      'شكراً لاختيارك ورشة أحمد للتبريد 🙏',
    ].join('\n');
  }
  return [
    `Hello${name ? ` ${name}` : ''} 👋`,
    '',
    'Your technician details:',
    `👤 Name: ${tech}`,
    `📞 Phone: ${phone}`,
    '',
    'Our technician will contact you soon.',
    'Thank you for choosing Ahmed Cooling Workshop 🙏',
  ].join('\n');
};

module.exports = { buildTechnicianDetailsMessage, displayPhone };
