const mongoose = require('mongoose');

// One row per WhatsApp message (inbound from a customer, or outbound from the bot or an admin), keyed by the
// customer's phone number. This is the only persistent record of a WhatsApp conversation now that the number
// is not also sitting in a phone's WhatsApp app — see utils/whatsappChatbot.js and routes/adminWhatsapp.js.
const whatsAppMessageSchema = new mongoose.Schema({
  phone: { type: String, required: true }, // canonical +9665XXXXXXXX (see utils/phone.js)
  direction: { type: String, enum: ['in', 'out'], required: true },
  body: { type: String, default: '' },
  // 'text' | 'button' (a quick-reply tap) | 'template' (an approved template we sent) | 'system' (an internal note)
  messageType: { type: String, enum: ['text', 'button', 'template', 'system'], default: 'text' },
  // Who produced an outbound message: 'bot' (automated) or an admin User id. Unset for inbound messages.
  sentBy: { type: String, enum: ['bot', 'admin'] },
  adminUser: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  // Outbound only: Meta's message id, and what Meta later reported for it on the webhook. 'accepted' = Meta took it
  // but has not reported yet; 'failed' carries Meta's reason (e.g. number not on WhatsApp, account cannot pay).
  waMessageId: { type: String },
  delivery: { type: String, enum: ['accepted', 'sent', 'delivered', 'read', 'failed'] },
  deliveryAt: { type: Date },
  deliveryError: { code: Number, message: String },
  // Admin inbox translation (utils/translate.js): an Arabic customer message translated into Roman Urdu for the admin,
  // and, on an admin reply that was sent in Arabic, the Roman Urdu / English text the admin actually typed.
  translationUr: { type: String },
  originalText: { type: String },
}, { timestamps: true });

whatsAppMessageSchema.index({ phone: 1, createdAt: 1 });
whatsAppMessageSchema.index({ waMessageId: 1 }, { sparse: true });

module.exports = mongoose.model('WhatsAppMessage', whatsAppMessageSchema);
