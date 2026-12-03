// Translation for the admin WhatsApp inbox (Groq, same key as the bot): an Arabic customer message is shown to the
// admin with a Roman Urdu translation, and an admin reply typed in Roman Urdu / English goes to an Arabic customer in
// Arabic. Returns null when it cannot translate (no key, Groq down), so callers fall back to the original text.
const axios = require('axios');

const GROQ_API_KEY = process.env.GROQ_API_KEY;
// Groq's text models today are gpt-oss (120b / 20b) and Qwen; the 120b one translates Arabic and Roman Urdu well.
// The 20b one is the fallback when the 120b quota is busy (each model has its own per-minute limit).
const MODELS = [process.env.GROQ_TRANSLATE_MODEL || 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'];

const hasArabicScript = (text) => /[؀-ۿ]/.test(String(text || ''));

// A wrong day or time in a booking chat is worse than an awkward sentence: the model once turned الجمعة into Thursday.
const DAYS = 'Weekdays must be exact: السبت = Saturday (Hafta), الأحد = Sunday (Itwaar), الاثنين = Monday (Peer), الثلاثاء = Tuesday (Mangal), '
  + 'الأربعاء = Wednesday (Budh), الخميس = Thursday (Jumeraat), الجمعة / جمعه = Friday (Jumma). Keep every number, time, date and price unchanged.';

const PROMPTS = {
  ur: 'Translate the WhatsApp message below into Roman Urdu (Urdu written in Latin letters, the way Pakistanis text, e.g. "Mera AC thanda nahi kar raha"). '
    + 'It comes from a customer of an AC and home-appliance repair business in Jeddah. Translate the MEANING into natural Urdu words — never just '
    + 'write the Arabic words in Latin letters (e.g. "الفني تأخر" = "Technician late ho gaya", not "Fanni ta\'khir"). Keep names and addresses as they are. '
    + `${DAYS} Reply with the translation only — no quotes, notes or explanations.`,
  ar: 'Translate the WhatsApp message below into clear, polite Saudi-friendly Arabic. It is written by the staff of an AC and home-appliance '
    + 'repair business in Jeddah to a customer, in Roman Urdu (Urdu in Latin letters), Urdu or English. Keep names and addresses as they are. '
    + `${DAYS} Reply with the Arabic translation only — no quotes, notes or explanations.`,
};

const translate = async (text, to) => {
  const input = String(text || '').trim();
  if (!GROQ_API_KEY || !input || !PROMPTS[to]) return null;
  for (const model of MODELS) {
    try {
      const { data } = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
        model,
        temperature: 0.1,
        max_tokens: 1200,
        reasoning_effort: 'low',
        messages: [{ role: 'system', content: PROMPTS[to] }, { role: 'user', content: input.slice(0, 2000) }],
      }, { headers: { Authorization: `Bearer ${GROQ_API_KEY}`, 'Content-Type': 'application/json' }, timeout: 15000 });
      const out = String(data.choices?.[0]?.message?.content || '').trim().replace(/^["“«]|["”»]$/g, '');
      // A translation into Arabic must be Arabic; into Roman Urdu must not be Arabic script
      if (out && (to === 'ar' ? hasArabicScript(out) : !hasArabicScript(out))) return out;
    } catch (err) {
      console.error(`❌ Translation (${to}, ${model}) failed:`, err.response?.data?.error?.message || err.message);
    }
  }
  return null;
};

module.exports = { translate, hasArabicScript };
