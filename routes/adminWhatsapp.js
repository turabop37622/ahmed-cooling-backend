// Admin-facing WhatsApp inbox: lets an admin see conversations the bot has handed off (or any conversation) and
// reply as the business, from the browser — the only way to "manually use" the number now that it is not also
// sitting in a phone's WhatsApp app (see utils/whatsappChatbot.js for why).
const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const WhatsAppMessage = require('../models/WhatsAppMessage');
const WhatsAppConversation = require('../models/WhatsAppConversation');
const User = require('../models/User');
const Booking = require('../models/Booking');
const whatsappCloud = require('../utils/whatsappCloud');
const { logMessage, setStatus } = require('../utils/whatsappConversationStore');
const { phoneVariants } = require('../utils/phone');
const whatsappHealth = require('../utils/whatsappHealth');
const { translate, hasArabicScript } = require('../utils/translate');
const { buildTechnicianDetailsMessage, displayPhone } = require('../utils/technicianDetailsMessage');

const CUSTOMER_ASSIGNED_TEMPLATE = process.env.WHATSAPP_CUSTOMER_ASSIGNED_TEMPLATE || '';
const DISPATCH_TEMPLATE_LANG = process.env.WHATSAPP_DISPATCH_TEMPLATE_LANG || 'en';

const adminOnly = (req, res, next) => {
  if (req.user.role !== 'admin') return res.status(403).json({ success: false, message: 'Admin only' });
  next();
};

// Whether Meta currently accepts our WhatsApp token (see utils/whatsappHealth.js). `ok: false` = the bot is cut off.
router.get('/health', auth, adminOnly, (req, res) => {
  res.json({ success: true, health: whatsappHealth.getState() });
});

// List conversations, most recently active first. ?status=needs_human filters to just the ones waiting on a
// human; omit it to see everything.
router.get('/conversations', auth, adminOnly, async (req, res) => {
  try {
    const filter = {};
    if (['bot', 'needs_human', 'human'].includes(req.query.status)) filter.status = req.query.status;
    const conversations = await WhatsAppConversation.find(filter).sort({ lastMessageAt: -1 }).limit(200);
    res.json({ success: true, conversations });
  } catch (err) {
    console.error('❌ Admin WhatsApp conversations error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Does this customer write in Arabic? Their chosen bot language, else their most recent text message.
const customerWritesArabic = async (phone) => {
  const conv = await WhatsAppConversation.findOne({ phone }).select('language').lean();
  if (conv && conv.language === 'ar') return true;
  const last = await WhatsAppMessage.findOne({ phone, direction: 'in', messageType: 'text' }).sort({ createdAt: -1 }).select('body').lean();
  return !!(last && hasArabicScript(last.body));
};

// Meta only lets us send free text within 24h of the customer's last message to us.
const WINDOW_MS = 24 * 60 * 60 * 1000;
const windowFor = async (phone) => {
  const last = await WhatsAppMessage.findOne({ phone, direction: 'in' }).sort({ createdAt: -1 }).select('createdAt');
  const closesAt = last ? new Date(new Date(last.createdAt).getTime() + WINDOW_MS) : null;
  return { windowOpen: !!closesAt && closesAt.getTime() > Date.now(), windowClosesAt: closesAt };
};

// Message history for one phone number (oldest first, like a chat thread).
router.get('/conversations/:phone/messages', auth, adminOnly, async (req, res) => {
  try {
    const phone = decodeURIComponent(req.params.phone);
    const messages = await WhatsAppMessage.find({ phone }).sort({ createdAt: 1 }).limit(500);
    // Arabic customer messages get a Roman Urdu translation for the admin, once (saved), a few per request so the
    // inbox's polling never waits long; the next poll fills in the rest.
    const todo = messages.filter((m) => m.direction === 'in' && !m.translationUr && hasArabicScript(m.body) && !/^\[/.test(m.body)).slice(-6);
    for (const m of todo) {
      const ur = await translate(m.body.replace(/^🎤\s*/, ''), 'ur');
      if (ur) { m.translationUr = ur; await WhatsAppMessage.updateOne({ _id: m._id }, { $set: { translationUr: ur } }); }
    }
    res.json({ success: true, messages, ...(await windowFor(phone)) });
  } catch (err) {
    console.error('❌ Admin WhatsApp messages error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Who this phone number belongs to, if anyone, plus their recent bookings — shown at the top of the admin
// inbox's conversation view so an admin doesn't have to leave the page to look someone up.
router.get('/conversations/:phone/customer', auth, adminOnly, async (req, res) => {
  try {
    const phone = decodeURIComponent(req.params.phone);
    const variants = phoneVariants(phone);
    const user = await User.findOne({ phone: { $in: variants }, role: 'customer' })
      .select('fullName email phone createdAt authProvider');
    const bookings = await Booking.find({ phone: { $in: variants }, deletedAt: null })
      .select('orderNumber bookingId status service serviceDetails date time address city totalAmount createdAt')
      .sort({ createdAt: -1 })
      .limit(10);
    res.json({ success: true, user, bookings });
  } catch (err) {
    console.error('❌ Admin WhatsApp customer lookup error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Admin sends a freeform reply. Only valid within Meta's 24h customer-service window (i.e. the customer
// messaged first/recently) — Meta's API itself enforces that and returns an error otherwise, which we surface.
router.post('/conversations/:phone/reply', auth, adminOnly, async (req, res) => {
  try {
    const phone = decodeURIComponent(req.params.phone);
    const message = String(req.body.message || '').trim().slice(0, 4096);
    if (!message) return res.status(400).json({ success: false, message: 'Message is required' });

    const win = await windowFor(phone);
    if (!win.windowOpen) {
      return res.status(409).json({ success: false, windowOpen: false, message: 'The 24-hour reply window has closed: the customer has not written in the last 24 hours, so WhatsApp only allows an approved template message. Ask them to message us again, or call them.' });
    }
    // An Arabic customer gets the reply in Arabic: the admin may type Roman Urdu or English (translate: false sends as typed)
    let toSend = message;
    let originalText;
    if (req.body.translate !== false && !hasArabicScript(message) && await customerWritesArabic(phone)) {
      const arabic = await translate(message, 'ar');
      if (!arabic) {
        return res.status(502).json({ success: false, translateFailed: true, message: 'Could not translate the reply into Arabic right now. Try again, or send it as typed.' });
      }
      toSend = arabic;
      originalText = message;
    }
    await whatsappCloud.sendTextMessage(phone, toSend);
    await logMessage(phone, 'out', toSend, { messageType: 'text', sentBy: 'admin', adminUser: req.user.id });
    // keep what the admin typed next to the Arabic that was sent
    if (originalText) {
      await WhatsAppMessage.findOneAndUpdate({ phone, direction: 'out', sentBy: 'admin' }, { $set: { originalText } }, { sort: { createdAt: -1 } }).catch(() => {});
    }
    const conversation = await setStatus(phone, 'human');
    res.json({ success: true, conversation });
  } catch (err) {
    console.error('❌ Admin WhatsApp reply error:', err.response?.data || err.message);
    if (err.response?.data?.error?.code === 131047) {
      return res.status(409).json({ success: false, windowOpen: false, message: 'The 24-hour reply window has closed: WhatsApp only allows an approved template message now. Ask the customer to message us again, or call them.' });
    }
    res.status(500).json({ success: false, message: err.response?.data?.error?.message || 'Failed to send message' });
  }
});

// Sends the customer their technician's name and number ("the technician will contact you soon, thank you").
// Body: { technicianId } (a technician account) or { technicianName, technicianPhone } (typed by the admin).
// Inside the 24h window it is a normal message (Arabic for an Arabic customer). Outside it, Meta only allows an approved
// template: WHATSAPP_CUSTOMER_ASSIGNED_TEMPLATE (body {{1}} customer {{2}} order number {{3}} technician {{4}} phone) is
// used when it is configured. The conversation keeps its status (the bot goes on answering the customer).
router.post('/conversations/:phone/technician-details', auth, adminOnly, async (req, res) => {
  try {
    const phone = decodeURIComponent(req.params.phone);
    let technicianName = String(req.body.technicianName || '').trim().slice(0, 80);
    let technicianPhone = String(req.body.technicianPhone || '').trim().slice(0, 30);
    if (req.body.technicianId) {
      const tech = await User.findOne({ _id: req.body.technicianId, role: 'technician' }).select('fullName phone').lean().catch(() => null);
      if (!tech) return res.status(404).json({ success: false, message: 'Technician not found' });
      technicianName = technicianName || tech.fullName || '';
      technicianPhone = technicianPhone || tech.phone || '';
    }
    if (!technicianName || !technicianPhone) {
      return res.status(400).json({ success: false, message: 'Technician name and phone number are required' });
    }

    const variants = phoneVariants(phone);
    const [conv, account, booking] = await Promise.all([
      WhatsAppConversation.findOne({ phone }).select('customerName').lean(),
      User.findOne({ phone: { $in: variants }, role: 'customer' }).select('fullName').lean(),
      Booking.findOne({ phone: { $in: variants }, deletedAt: null }).sort({ createdAt: -1 }).select('orderNumber customerName').lean(),
    ]);
    const customerName = String(req.body.customerName || booking?.customerName || account?.fullName || conv?.customerName || '').trim().slice(0, 60);
    const arabic = await customerWritesArabic(phone);
    const text = buildTechnicianDetailsMessage({ customerName, technicianName, technicianPhone, arabic });

    const win = await windowFor(phone);
    if (win.windowOpen) {
      await whatsappCloud.sendTextMessage(phone, text);
      await logMessage(phone, 'out', text, { messageType: 'text', sentBy: 'admin', adminUser: req.user.id });
      return res.json({ success: true, sentAs: 'text', text });
    }
    if (!CUSTOMER_ASSIGNED_TEMPLATE) {
      return res.status(409).json({ success: false, windowOpen: false, templateMissing: true, message: 'The 24-hour reply window has closed and no approved WhatsApp template is set up for technician details (WHATSAPP_CUSTOMER_ASSIGNED_TEMPLATE), so WhatsApp will not deliver it. Call the customer, or wait for them to message again.' });
    }
    await whatsappCloud.sendTemplateMessage(phone, CUSTOMER_ASSIGNED_TEMPLATE, DISPATCH_TEMPLATE_LANG, [
      { type: 'body', parameters: [customerName || (arabic ? 'عميلنا' : 'Customer'), booking?.orderNumber || '-', technicianName, displayPhone(technicianPhone)].map((t) => ({ type: 'text', text: String(t).slice(0, 200) })) },
    ]);
    await logMessage(phone, 'out', `[Template: ${CUSTOMER_ASSIGNED_TEMPLATE}] ${text}`, { messageType: 'template', sentBy: 'admin', adminUser: req.user.id });
    res.json({ success: true, sentAs: 'template', text });
  } catch (err) {
    console.error('❌ Admin WhatsApp technician details error:', err.response?.data || err.message);
    if (err.response?.data?.error?.code === 131047) {
      return res.status(409).json({ success: false, windowOpen: false, message: 'The 24-hour reply window has closed: WhatsApp only allows an approved template message now. Call the customer, or wait for them to message again.' });
    }
    res.status(500).json({ success: false, message: err.response?.data?.error?.message || 'Failed to send technician details' });
  }
});

// Hands the conversation back to the automated bot (the next message from this customer gets an automatic reply
// again instead of staying silent).
router.post('/conversations/:phone/release', auth, adminOnly, async (req, res) => {
  try {
    const phone = decodeURIComponent(req.params.phone);
    await WhatsAppConversation.updateOne({ phone }, { $set: { botOff: false }, $unset: { botOffAt: 1 } });
    const conversation = await setStatus(phone, 'bot');
    res.json({ success: true, conversation });
  } catch (err) {
    console.error('❌ Admin WhatsApp release error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Switches the bot off (or on again) for one chat. Body: { enabled: boolean }. Off: the bot answers nothing in this
// chat, with no time limit, and the chat shows as "you are replying". On: the bot answers the customer's next message.
router.post('/conversations/:phone/bot', auth, adminOnly, async (req, res) => {
  try {
    const phone = decodeURIComponent(req.params.phone);
    if (typeof req.body.enabled !== 'boolean') return res.status(400).json({ success: false, message: 'enabled must be true or false' });
    const now = new Date();
    const conversation = await WhatsAppConversation.findOneAndUpdate(
      { phone },
      req.body.enabled
        ? { $set: { botOff: false, status: 'bot', statusChangedAt: now }, $unset: { botOffAt: 1 } }
        : { $set: { botOff: true, botOffAt: now, status: 'human', statusChangedAt: now }, $setOnInsert: { phone } },
      { upsert: !req.body.enabled, new: true }
    );
    res.json({ success: true, conversation });
  } catch (err) {
    console.error('❌ Admin WhatsApp bot switch error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

module.exports = router;
