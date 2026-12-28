// leo-worlds: соединяет хозяина мира Minecraft и его друзей по коду.
// Мир работает на компьютере хозяина, здесь данные только передаются. Ничего из игры не сохраняется.
import { DurableObject } from 'cloudflare:workers';

const MAX_ROOMS = 30;                    // миров одновременно
const MAX_GUESTS = 7;                    // друзей в одном мире
const ROOM_LIFE = 12 * 3600e3;           // дольше мир не живёт
const HOST_WAIT = 3 * 60e3;              // столько ждём хозяина, если связь пропала
const ASK_WAIT = 2 * 60e3;               // столько гость ждёт ответа
const ABC = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';   // без похожих 0/O и 1/I
const MAX_MSG = 1 << 20;

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const rnd = n => { const b = crypto.getRandomValues(new Uint8Array(n)); return b; };
const hex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('');
const NICK = /^[A-Za-z0-9_]{1,16}$/, MC = /^\d+\.\d+(\.\d+)?$/, CODE = /^[2-9A-HJ-NP-Z]{6}$/;

/** Мод уже подтвердил вход у Mojang, здесь спрашиваем её сами. Нет ответа — верим моду: каждого друга всё равно проверит игра. */
async function licensed(name, nonce) {
  if (!/^[0-9a-f]{32}$/.test(nonce || '')) return false;
  const h = hex(new Uint8Array(await crypto.subtle.digest('SHA-1', new TextEncoder().encode('leovisuals-world:' + nonce))));
  try {
    const r = await fetch(`https://sessionserver.mojang.com/session/minecraft/hasJoined?username=${name}&serverId=${h}`, { signal: AbortSignal.timeout(5000) });
    if (r.status === 204) return false;
    return r.status !== 200 || (await r.json()).name === name;
  } catch { return true; }
}

export default {
  async fetch(q, env) {
    const u = new URL(q.url), p = u.pathname;
    if (p === '/') return new Response('Миры LeoVisuals работают', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    // сайтам здесь делать нечего: сюда ходит только мод
    if (q.headers.get('origin')) return json({ error: 'only-mod' }, 403);
    const hub = env.HUB.get(env.HUB.idFromName('hub'));
    const ip = q.headers.get('cf-connecting-ip') || '-';

    if (p === '/v1/new' && q.method === 'POST') {
      let b; try { b = JSON.parse((await q.text()).slice(0, 2000)); } catch { return json({ error: 'bad' }, 400); }
      if (!b || !NICK.test(b.host) || !MC.test(b.mc)) return json({ error: 'bad' }, 400);
      const max = Math.max(1, Math.min(MAX_GUESTS, b.max | 0));
      if (!(await licensed(b.host, b.nonce))) return json({ error: 'licence' }, 401);
      const r = await hub.create(ip);
      if (r.error) return json(r, 429);
      const key = hex(rnd(16));
      await env.ROOM.get(env.ROOM.idFromName(r.code)).setup({ code: r.code, key, host: b.host, mc: b.mc, max });
      return json({ code: r.code, key });
    }

    const m = p.match(/^\/v1\/(room|host|join)\/([A-Za-z0-9]{6})$/);
    if (!m || !CODE.test(m[2])) return json({ error: 'not-found' }, 404);
    if (m[1] !== 'host' && !(await hub.guess(ip))) return json({ error: 'slow' }, 429);
    // сам номер места, а не адрес гостя: комната его не видит
    const h = new Headers(q.headers); for (const k of ['cf-connecting-ip', 'x-real-ip', 'x-forwarded-for']) h.delete(k);
    return env.ROOM.get(env.ROOM.idFromName(m[2])).fetch(new Request(q.url, { method: q.method, headers: h }));
  },
};

/** Список открытых миров и защита от перебора кодов. Адреса только в памяти, на несколько минут. */
export class Hub extends DurableObject {
  hits = new Map();
  allow(k, n, ms) {
    const t = Date.now();
    if (this.hits.size > 5000) for (const [a, l] of this.hits) if (!l.length || t - l[l.length - 1] > 600e3) this.hits.delete(a);
    const l = (this.hits.get(k) || []).filter(x => t - x < ms);
    if (l.length >= n) { this.hits.set(k, l); return false; }
    l.push(t); this.hits.set(k, l); return true;
  }
  guess(ip) { return this.allow('g' + ip, 40, 600e3); }
  async create(ip) {
    if (!this.allow('n' + ip, 8, 600e3)) return { error: 'slow' };
    const t = Date.now(), all = await this.ctx.storage.list();
    let live = 0;
    for (const [k, at] of all) if (t - at > ROOM_LIFE + HOST_WAIT) await this.ctx.storage.delete(k); else live++;
    if (live >= MAX_ROOMS) return { error: 'full' };
    let code;
    do code = [...rnd(6)].map(x => ABC[x % 32]).join(''); while (all.has(code));
    await this.ctx.storage.put(code, t);
    return { code };
  }
  async done(code) { await this.ctx.storage.delete(code); }
}

/** Один мир. Хозяин на месте 0, друзья на местах 1…7. */
export class Room extends DurableObject {
  rate = new Map();
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => { this.room = await ctx.storage.get('room'); });
  }
  async setup(r) {
    this.room = { ...r, at: Date.now() };
    await this.ctx.storage.put('room', this.room);
    await this.ctx.storage.setAlarm(Date.now() + HOST_WAIT);
  }
  host() { return this.ctx.getWebSockets('host').find(w => w.readyState === 1 && !w.deserializeAttachment()?.off); }
  guests() { return this.ctx.getWebSockets('guest').filter(w => w.readyState === 1 && !w.deserializeAttachment()?.off); }
  say(ws, o) { try { ws.send(JSON.stringify(o)); } catch { /* уже закрыт */ } }
  drop(ws, why) { const a = ws.deserializeAttachment(); if (a.off) return; ws.serializeAttachment({ ...a, off: true }); this.rate.delete(a.ch); try { ws.close(1000, why); } catch { /* уже закрыт */ } }

  async fetch(q) {
    const u = new URL(q.url), kind = u.pathname.split('/')[2], r = this.room;
    if (!r) return json({ error: 'not-found' }, 404);
    if (kind === 'room') {
      if (!this.host()) return json({ error: 'not-found' }, 404);
      const n = this.guests().filter(w => w.deserializeAttachment().ok).length;
      return json({ host: r.host, mc: r.mc, max: r.max, now: n });
    }
    if (q.headers.get('upgrade') !== 'websocket') return json({ error: 'ws' }, 426);
    const [a, b] = Object.values(new WebSocketPair());
    if (kind === 'host') {
      if (q.headers.get('x-key') !== r.key) return json({ error: 'key' }, 403);
      const old = this.host();
      if (old) { this.drop(old, 'again'); for (const g of this.guests()) this.bye(g, 'lost'); }
      this.ctx.acceptWebSocket(b, ['host']);
      b.serializeAttachment({ ch: 0, ok: true });
      await this.ctx.storage.setAlarm(r.at + ROOM_LIFE);
      return new Response(null, { status: 101, webSocket: a });
    }
    const h = this.host(), name = u.searchParams.get('name') || '';
    if (!h) return json({ error: 'not-found' }, 404);
    if (!NICK.test(name)) return json({ error: 'bad' }, 400);
    if (u.searchParams.get('mc') !== r.mc) return json({ error: 'version', mc: r.mc }, 409);
    const t = Date.now();
    for (const g of this.guests()) { const x = g.deserializeAttachment(); if (!x.ok && t - x.at > ASK_WAIT) this.leave(g, 'time'); }
    const l = this.guests().map(w => w.deserializeAttachment());
    if (l.some(x => x.name.toLowerCase() === name.toLowerCase())) return json({ error: 'twice' }, 409);
    if (l.length >= r.max) return json({ error: 'full' }, 409);
    let ch = 1; while (l.some(x => x.ch === ch)) ch++;
    this.ctx.acceptWebSocket(b, ['guest', 'c' + ch]);
    b.serializeAttachment({ ch, name, ok: false, at: t });
    this.say(h, { t: 'ask', ch, name });
    return new Response(null, { status: 101, webSocket: a });
  }

  guest(ch) { return this.ctx.getWebSockets('c' + ch).find(w => w.readyState === 1 && !w.deserializeAttachment()?.off); }
  bye(g, why) { this.say(g, { t: 'bye', why }); this.drop(g, why); }
  /** Гость ушёл сам или его убрали: хозяин должен узнать. */
  leave(g, why) { const a = g.deserializeAttachment(); if (a.off) return; this.bye(g, why); const h = this.host(); if (h) this.say(h, { t: 'gone', ch: a.ch }); }

  /** Не больше 150 сообщений и 12 МБ в секунду, в среднем за 5 секунд. */
  fast(ch, size) {
    const t = Date.now(); let r = this.rate.get(ch);
    if (!r || t - r.t > 5000) this.rate.set(ch, r = { t, n: 0, b: 0 });
    r.n++; r.b += size;
    return r.n > 750 || r.b > 60e6;
  }

  async webSocketMessage(ws, m) {
    const a = ws.deserializeAttachment();
    if (a.off) return;
    const size = typeof m === 'string' ? m.length : m.byteLength;
    if (size > MAX_MSG || this.fast(a.ch, size)) { if (a.ch) this.leave(ws, 'fast'); else this.hostGone(ws, 'fast'); return; }
    if (a.ch) {
      if (typeof m === 'string' || !a.ok) return;
      const h = this.host(); if (!h) return;
      // место + данные: кто прислал, решает сервер, а не гость
      const o = new Uint8Array(size + 1); o[0] = a.ch; o.set(new Uint8Array(m), 1);
      try { h.send(o); } catch { /* уже закрыт */ }
      return;
    }
    if (typeof m !== 'string') {
      // от хозяина: [место][длина ×4][данные]… — одно сообщение сразу для нескольких друзей
      const v = new DataView(m); let i = 0; const parts = [];
      while (i + 5 <= size) { const ch = v.getUint8(i), n = v.getUint32(i + 1); if (i + 5 + n > size) break; parts.push([ch, i + 5, n]); i += 5 + n; }
      for (const [ch, at, n] of parts) { const g = this.guest(ch); if (g && g.deserializeAttachment().ok) try { g.send(new Uint8Array(m, at, n)); } catch { /* уже закрыт */ } }
      return;
    }
    let o; try { o = JSON.parse(m); } catch { return; }
    if (o?.t === 'end') return this.end();
    const g = Number.isInteger(o?.ch) && this.guest(o.ch);
    if (!g) return;
    if (o.t === 'ok') { g.serializeAttachment({ ...g.deserializeAttachment(), ok: true }); this.say(g, { t: 'ok' }); }
    if (o.t === 'no') this.bye(g, 'no');
    if (o.t === 'drop') this.bye(g, 'closed');
    if (o.t === 'kick') this.bye(g, 'kick');
  }

  async hostGone(ws, why) {
    this.drop(ws, why);
    if (this.host()) return;
    // поток данных оборвался, продолжить его нельзя: друзья зайдут заново по тому же коду
    for (const g of this.guests()) this.bye(g, 'lost');
    if (this.room) await this.ctx.storage.setAlarm(Date.now() + HOST_WAIT);
  }
  async webSocketClose(ws) {
    const a = ws.deserializeAttachment(); if (a.off) return;
    if (a.ch) { ws.serializeAttachment({ ...a, off: true }); this.rate.delete(a.ch); try { ws.close(1000); } catch { /* уже закрыт */ } const h = this.host(); if (h) this.say(h, { t: 'gone', ch: a.ch }); }
    else await this.hostGone(ws, 'gone');
  }
  webSocketError(ws) { return this.webSocketClose(ws); }

  async alarm() {
    if (!this.room) return;
    const left = this.room.at + ROOM_LIFE - Date.now();
    // хозяин успел вернуться
    if (this.host() && left > 0) { await this.ctx.storage.setAlarm(Date.now() + left); return; }
    await this.end();
  }
  async end() {
    const code = this.room?.code; this.room = undefined;
    for (const g of this.guests()) this.bye(g, 'end');
    const h = this.host(); if (h) { this.say(h, { t: 'bye', why: 'end' }); this.drop(h, 'end'); }
    await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll();
    if (code) await this.env.HUB.get(this.env.HUB.idFromName('hub')).done(code);
  }
}
