// Body-Zone AI proxy — Cloudflare Worker
// Secrets (Settings → Variables and Secrets):
//   GEMINI_KEY  — ключ Gemini из aistudio.google.com
//   BOT_TOKEN   — токен бота от @BotFather (проверяет, что запрос пришёл из вашего мини-приложения)
// Variables (optional):
//   ALLOW_WEB   — "1", чтобы ИИ работал и при открытии сайта в обычном браузере (без Telegram)
//   ORIGIN      — адрес сайта, например https://ваш-логин.github.io
// порядок: быстрые модели первыми; на каждую попытку — не дольше 25 секунд
const MODELS = ['gemini-flash-latest', 'gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-flash-lite-latest'];
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function checkInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const p = new URLSearchParams(initData), hash = p.get('hash');
  if (!hash) return null;
  p.delete('hash');
  const dcs = [...p.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const enc = new TextEncoder();
  const k1 = await crypto.subtle.importKey('raw', enc.encode('WebAppData'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const secret = await crypto.subtle.sign('HMAC', k1, enc.encode(botToken));
  const k2 = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = [...new Uint8Array(await crypto.subtle.sign('HMAC', k2, enc.encode(dcs)))].map(b => b.toString(16).padStart(2, '0')).join('');
  if (sig !== hash) return null;
  if (Date.now() / 1000 - Number(p.get('auth_date') || 0) > 86400 * 7) return null;
  try { return JSON.parse(p.get('user') || '{}'); } catch { return {}; }
}

export default {
  async fetch(req, env) {
    const cors = {
      'Access-Control-Allow-Origin': env.ORIGIN || '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };
    const out = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' } });
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (req.method !== 'POST') return out({ ok: true, service: 'Body-Zone AI' });

    let body;
    try { body = await req.json(); } catch { return out({ error: 'неверный запрос' }, 400); }
    const user = await checkInitData(body.initData, env.BOT_TOKEN);
    if (!user && env.ALLOW_WEB !== '1') return out({ error: 'откройте приложение через Telegram-бота' }, 403);

    const prompt = String(body.prompt || '').slice(0, 30000);
    const images = (body.images || []).slice(0, 3);
    if (!prompt) return out({ error: 'пустой запрос' }, 400);
    const parts = [{ text: prompt }, ...images.map(im => ({ inline_data: { mime_type: im.type || 'image/jpeg', data: im.data } }))];
    const payload = JSON.stringify({ contents: [{ role: 'user', parts }] });

    const tried = [];
    for (const m of MODELS) {
      for (let attempt = 0; attempt < 2; attempt++) {
        let r;
        try {
          r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_KEY }, body: payload,
            signal: AbortSignal.timeout(25000),
          });
        } catch (e) { tried.push(`${m}: таймаут`); break; }
        const j = await r.json().catch(() => ({}));
        if (r.ok) {
          const text = (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
          if (text) return out({ text, model: m });
          tried.push(`${m}: пустой ответ`); break;
        }
        tried.push(`${m}: ${r.status}`);
        if (r.status === 401 || r.status === 403) return out({ error: 'Google не принял ключ сервера' }, 502);
        if ((r.status === 503 || r.status === 429) && attempt === 0) { await sleep(1500); continue; }
        break;
      }
    }
    return out({ error: 'Gemini не ответил: ' + tried.join('; ') }, 502);
  },
};
