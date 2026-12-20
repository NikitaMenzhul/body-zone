// Body-Zone AI proxy v3 — Cloudflare Worker (streaming, быстрые модели)
// Secrets: GEMINI_KEY (ключ Gemini), BOT_TOKEN (токен бота). Variables: ORIGIN (адрес сайта), ALLOW_WEB="1" (по желанию)
// Быстрые модели первыми; «размышления» модели выключены — ответ начинается через 1–3 секунды.
const MODELS = ['gemini-flash-lite-latest', 'gemini-flash-latest', 'gemini-3.5-flash-lite', 'gemini-3.8-flash'];
const API = 'https://generativelanguage.googleapis.com/v1beta/models/';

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

// один запрос к модели; fast=true выключает «размышления»
function callModel(m, env, contents, json, stream, fast) {
  const generationConfig = {};
  if (json) generationConfig.responseMimeType = 'application/json';
  if (fast) generationConfig.thinkingConfig = { thinkingBudget: 0 };
  const url = API + m + (stream ? ':streamGenerateContent?alt=sse' : ':generateContent');
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_KEY },
    body: JSON.stringify({ contents, generationConfig }),
    signal: AbortSignal.timeout(20000),
  });
}

// перебор моделей: сначала без «размышлений», если модель такое не принимает — как есть
async function firstOk(env, contents, json, stream, tried) {
  for (const m of MODELS) {
    for (const fast of [true, false]) {
      let r;
      try { r = await callModel(m, env, contents, json, stream, fast); }
      catch { tried.push(`${m}: таймаут`); break; }
      if (r.ok) return { r, m };
      tried.push(`${m}: ${r.status}`);
      if (r.status === 401 || r.status === 403) return { fatal: 'Google не принял ключ сервера' };
      if (r.status === 400 && fast) continue;      // модель не понимает thinkingConfig — пробуем без него
      if (r.status === 503 || r.status === 429) { await new Promise(s => setTimeout(s, 600)); }
      break;
    }
  }
  return null;
}

export default {
  async fetch(req, env, ctx) {
    const cors = {
      'Access-Control-Allow-Origin': env.ORIGIN || '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };
    const out = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' } });
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (req.method !== 'POST') return out({ ok: true, service: 'Body-Zone AI', v: 3 });

    let body;
    try { body = await req.json(); } catch { return out({ error: 'неверный запрос' }, 400); }
    const user = await checkInitData(body.initData, env.BOT_TOKEN);
    if (!user && env.ALLOW_WEB !== '1') return out({ error: 'откройте приложение через Telegram-бота' }, 403);

    const prompt = String(body.prompt || '').slice(0, 30000);
    if (!prompt) return out({ error: 'пустой запрос' }, 400);
    const images = (body.images || []).slice(0, 3);
    const parts = [{ text: prompt }, ...images.map(im => ({ inline_data: { mime_type: im.type || 'image/jpeg', data: im.data } }))];
    const contents = [{ role: 'user', parts }];
    const json = !!body.json, stream = !!body.stream;
    const tried = [];
    const got = await firstOk(env, contents, json, stream, tried);
    if (!got) return out({ error: 'Gemini не ответил: ' + tried.join('; ') }, 502);
    if (got.fatal) return out({ error: got.fatal }, 502);

    if (!stream) {
      const j = await got.r.json().catch(() => ({}));
      const text = (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
      return text ? out({ text, model: got.m }) : out({ error: 'пустой ответ модели' }, 502);
    }

    // поток: пересылаем только текст, кусками, в формате SSE
    const { readable, writable } = new TransformStream();
    const w = writable.getWriter(), enc = new TextEncoder(), dec = new TextDecoder();
    const send = o => w.write(enc.encode('data: ' + JSON.stringify(o) + '\n\n'));
    ctx.waitUntil((async () => {
      const rd = got.r.body.getReader(); let buf = '';
      try {
        for (;;) {
          const { value, done } = await rd.read(); if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            if (!line.startsWith('data:')) continue;
            try {
              const j = JSON.parse(line.slice(5));
              const t = (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
              if (t) await send({ t });
            } catch {}
          }
        }
        await send({ done: true, model: got.m });
      } catch (e) { await send({ error: 'обрыв ответа' }); }
      finally { await w.close(); }
    })());
    return new Response(readable, { headers: { ...cors, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' } });
  },
};
