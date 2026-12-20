// Body-Zone AI proxy v4 — Cloudflare Worker
// Secrets: GEMINI_KEY (ключ Gemini), BOT_TOKEN (токен бота). Variable: ORIGIN (адрес сайта).
// Ускорение: к Gemini всегда идём потоком; если модель молчит дольше FIRST_MS — сразу берём следующую.
// «Размышления» моделей выключены. Длинный ответ больше не обрывается по таймауту.
const MODELS = ['gemini-flash-lite-latest', 'gemini-flash-latest', 'gemini-3.5-flash-lite', 'gemini-3.8-flash'];
const API = 'https://generativelanguage.googleapis.com/v1beta/models/';
const FIRST_MS = 7000;   // сколько ждём первые слова от модели
const TOTAL_MS = 90000;  // предел на весь ответ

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

// читает SSE от Gemini и отдаёт кусочки текста
async function* chunks(reader) {
  const dec = new TextDecoder(); let buf = '';
  for (;;) {
    const { value, done } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      try {
        const j = JSON.parse(line.slice(5));
        const t = (j.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
        if (t) yield t;
      } catch {}
    }
  }
}

// запускает модель и ждёт первые слова; возвращает {first, rest} или ошибку
async function start(m, env, contents, json, fast, ctrl) {
  const generationConfig = {};
  if (json) generationConfig.responseMimeType = 'application/json';
  if (fast) generationConfig.thinkingConfig = { thinkingBudget: 0 };
  const r = await fetch(API + m + ':streamGenerateContent?alt=sse', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_KEY },
    body: JSON.stringify({ contents, generationConfig }),
    signal: ctrl.signal,
  });
  if (!r.ok) return { status: r.status };
  const it = chunks(r.body.getReader());
  const first = await it.next();
  if (first.done) return { status: 'пусто' };
  return { first: first.value, it };
}

async function pick(env, contents, json, tried) {
  for (const m of MODELS) {
    for (const fast of [true, false]) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), FIRST_MS);
      let res;
      try { res = await start(m, env, contents, json, fast, ctrl); }
      catch { res = { status: 'долго молчит' }; }
      clearTimeout(timer);
      if (res.first !== undefined) {
        const all = setTimeout(() => ctrl.abort(), TOTAL_MS);
        return { ...res, m, done: () => clearTimeout(all) };
      }
      tried.push(`${m}: ${res.status}`);
      if (res.status === 401 || res.status === 403) return { fatal: 'Google не принял ключ сервера' };
      if (res.status === 400 && fast) continue;   // модель не понимает thinkingConfig — пробуем без него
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
    if (req.method !== 'POST') return out({ ok: true, service: 'Body-Zone AI', v: 4 });

    let body;
    try { body = await req.json(); } catch { return out({ error: 'неверный запрос' }, 400); }
    const user = await checkInitData(body.initData, env.BOT_TOKEN);
    if (!user) return out({ error: 'откройте приложение через Telegram-бота' }, 403);

    const prompt = String(body.prompt || '').slice(0, 30000);
    if (!prompt) return out({ error: 'пустой запрос' }, 400);
    const images = (body.images || []).slice(0, 3);
    const parts = [{ text: prompt }, ...images.map(im => ({ inline_data: { mime_type: im.type || 'image/jpeg', data: im.data } }))];
    const contents = [{ role: 'user', parts }];
    const tried = [];
    const got = await pick(env, contents, !!body.json, tried);
    if (!got) return out({ error: 'Gemini не ответил: ' + tried.join('; ') }, 502);
    if (got.fatal) return out({ error: got.fatal }, 502);

    if (!body.stream) {                     // ответ целиком (старые версии приложения)
      let text = got.first;
      try { for await (const t of got.it) text += t; } catch { got.done(); return out({ error: 'ответ оборвался, попробуйте ещё раз' }, 502); }
      got.done();
      return out({ text, model: got.m });
    }

    const { readable, writable } = new TransformStream();
    const w = writable.getWriter(), enc = new TextEncoder();
    const send = o => w.write(enc.encode('data: ' + JSON.stringify(o) + '\n\n'));
    ctx.waitUntil((async () => {
      try {
        await send({ t: got.first });
        for await (const t of got.it) await send({ t });
        await send({ done: true, model: got.m });
      } catch { await send({ error: 'ответ оборвался, попробуйте ещё раз' }); }
      finally { got.done(); await w.close(); }
    })());
    return new Response(readable, { headers: { ...cors, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' } });
  },
};
