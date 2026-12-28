// Read-only Twitch chat for the scanner: anonymous IRC over WebSocket (a justinfan login, nothing is
// ever sent to a channel). For every listened channel it counts messages and authors between two scans
// and keeps the authors of the last 30 minutes, so that the scan can store "how many accounts write"
// next to "how many accounts sit in chat". No message text and no user name is stored: only counters;
// texts are hashed in memory for one interval to count repeats and then dropped.
//
// Twitch limits: an unverified login may join ~20 channels per 10 seconds, so joins are queued; a
// connection holds up to MAX_PER_CONNECTION channels and a second one is opened when needed. The
// server sends PING every few minutes; the client sends its own PING every 20 seconds, which also keeps
// the extension's service worker awake (Chrome 116+ counts WebSocket traffic as activity).

const DEFAULTS = {
  url: 'wss://irc-ws.chat.twitch.tv:443',
  maxPerConnection: 100,
  maxConnections: 3,
  joinBatch: 15,               // joins per window (Twitch allows 20 per 10 s for unverified logins)
  joinWindowMs: 10500,
  keepaliveMs: 20000,
  loginTimeoutMs: 15000,       // no welcome from the server in this time: reconnect
  joinConfirmMs: 30000,        // a join without confirmation in this time is sent again
  maxJoinAttempts: 5,          // ...but not more often than this in a row
  partAfterMs: 10 * 60000,     // a channel that left the top is left after this long
  rollingMs: 30 * 60000,       // authors are remembered for the rolling windows
  maxDupHashes: 20000,
  reconnectMs: [2000, 5000, 15000, 30000, 60000]
};

// "@k=v;k2=v2 :prefix COMMAND #chan :text" -> { tags, prefix, command, params, text }
export function parseIrc(line) {
  let i = 0;
  const msg = { tags: {}, prefix: null, command: null, params: [], text: null };
  if (line[0] === '@') {
    const end = line.indexOf(' ');
    for (const kv of line.slice(1, end).split(';')) {
      const eq = kv.indexOf('=');
      msg.tags[eq < 0 ? kv : kv.slice(0, eq)] = eq < 0 ? '' : kv.slice(eq + 1);
    }
    i = end + 1;
  }
  if (line[i] === ':') {
    const end = line.indexOf(' ', i);
    msg.prefix = line.slice(i + 1, end);
    i = end + 1;
  }
  const textAt = line.indexOf(' :', i);
  const head = (textAt >= 0 ? line.slice(i, textAt) : line.slice(i)).split(' ').filter(Boolean);
  msg.command = head.shift() || null;
  msg.params = head;
  if (textAt >= 0) msg.text = line.slice(textAt + 2);
  return msg;
}

// FNV-1a: a 32-bit hash of the normalised text, enough to count repeats within one interval
function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

const SUB_IDS = new Set(['sub', 'resub', 'subgift', 'submysterygift', 'giftpaidupgrade', 'anongiftpaidupgrade', 'primepaidupgrade', 'standardpayforward', 'communitypayforward']);

function newCounters() {
  return { msgs: 0, authors: new Set(), subMsgs: 0, firstMsgs: 0, emoteMsgs: 0, dupMsgs: 0, hashes: new Set(), bits: 0, raids: 0, raidViewers: 0, subs: 0, bans: 0, clears: 0, deleted: 0 };
}

export class ChatMonitor {
  constructor(options = {}) {
    this.o = { ...DEFAULTS, ...options };
    this.WS = this.o.WebSocket || globalThis.WebSocket;
    this.now = this.o.now || (() => Date.now());
    this.conns = [];               // { id, ws, open, nick, channels: Set, pending: [], joinedAt: Map, timer... }
    this.channels = new Map();     // login -> channel state
    this.enabled = false;
    this.stats = { messages: 0, reconnects: 0, lastMessageAt: null, lastError: null, refused: 0 };
  }

  // the channels to listen to from now on (sorted by priority); others are left after partAfterMs
  setTargets(logins, now = this.now()) {
    this.enabled = true;
    const max = this.o.maxPerConnection * this.o.maxConnections;
    const wanted = logins.filter(l => /^[a-z0-9_]{1,25}$/.test(l)).slice(0, max);
    const set = new Set(wanted);
    for (const login of wanted) {
      let ch = this.channels.get(login);
      if (!ch) {
        ch = { login, conn: null, joined: false, refused: false, activeSince: null, continuousSince: null, accMs: 0, lastTake: now, wantedAt: now, c: newCounters(), rolling: new Map(), room: {} };
        this.channels.set(login, ch);
      }
      ch.wantedAt = now;
      if (!ch.conn && !ch.refused) this.assign(ch);
    }
    for (const ch of [...this.channels.values()]) {
      if (!set.has(ch.login) && now - ch.wantedAt > this.o.partAfterMs) this.leave(ch);
    }
    this.flushJoins();
  }

  assign(ch) {
    let conn = this.conns.find(k => k.channels.size < this.o.maxPerConnection);
    if (!conn) {
      if (this.conns.length >= this.o.maxConnections) return;
      conn = this.connect();
    }
    conn.channels.add(ch.login);
    conn.pending.push(ch.login);
    ch.conn = conn;
  }

  leave(ch) {
    if (ch.conn) {
      ch.conn.channels.delete(ch.login);
      ch.conn.pending = ch.conn.pending.filter(l => l !== ch.login);
      if (ch.joined && ch.conn.open) this.send(ch.conn, `PART #${ch.login}`);
    }
    this.channels.delete(ch.login);
  }

  connect(existing) {
    const conn = existing || { id: this.conns.length, ws: null, open: false, nick: null, channels: new Set(), pending: [], joinTimes: [], keepalive: null, attempts: 0, buffer: '' };
    if (!existing) this.conns.push(conn);
    conn.nick = `justinfan${10000 + Math.floor(Math.random() * 89999)}`;
    conn.buffer = '';
    conn.closing = false;
    conn.ready = false;            // joins are sent only after the server's welcome (001)
    let ws;
    try { ws = new this.WS(this.o.url); } catch (e) { this.stats.lastError = String(e && e.message || e); this.retry(conn); return conn; }
    conn.ws = ws;
    ws.onopen = () => {
      conn.open = true;
      conn.attempts = 0;
      this.send(conn, 'CAP REQ :twitch.tv/tags twitch.tv/commands');
      this.send(conn, 'PASS SCHMOOPIIE');
      this.send(conn, `NICK ${conn.nick}`);
      conn.pending = [...conn.channels];
      clearInterval(conn.keepalive);
      conn.keepalive = setInterval(() => { this.send(conn, 'PING :keepalive'); this.checkJoins(); }, this.o.keepaliveMs);
      clearTimeout(conn.loginTimer);
      conn.loginTimer = setTimeout(() => {
        if (conn.open && !conn.ready) { this.stats.lastError = 'чат не ответил на вход'; try { ws.close(); } catch (e) { /* ignore */ } }
      }, this.o.loginTimeoutMs);
    };
    ws.onmessage = ev => {
      const data = typeof ev.data === 'string' ? ev.data : String(ev.data);
      const lines = (conn.buffer + data).split('\r\n');
      conn.buffer = lines.pop();
      for (const line of lines) if (line) this.handle(conn, line);
    };
    ws.onerror = () => { this.stats.lastError = 'ошибка соединения с чатом'; };
    ws.onclose = () => {
      const now = this.now();
      conn.open = false;
      conn.ready = false;
      clearInterval(conn.keepalive);
      clearTimeout(conn.loginTimer);
      for (const login of conn.channels) {
        const ch = this.channels.get(login);
        if (!ch) continue;
        if (ch.activeSince !== null) ch.accMs += now - ch.activeSince;
        ch.activeSince = null; ch.continuousSince = null; ch.joined = false;
      }
      if (conn.closing) return;
      this.retry(conn);
    };
    return conn;
  }

  retry(conn) {
    if (!this.enabled) return;
    const delays = this.o.reconnectMs;
    const wait = delays[Math.min(conn.attempts, delays.length - 1)];
    conn.attempts++;
    this.stats.reconnects++;
    clearTimeout(conn.retryTimer);
    conn.retryTimer = setTimeout(() => { if (this.enabled && conn.channels.size) this.connect(conn); }, wait);
  }

  send(conn, line) {
    if (conn.ws && conn.open) { try { conn.ws.send(line + '\r\n'); } catch (e) { /* closed meanwhile */ } }
  }

  // joins in batches within the rate limit
  flushJoins() {
    const now = this.now();
    for (const conn of this.conns) {
      if (!conn.open || !conn.ready || !conn.pending.length) continue;
      conn.joinTimes = conn.joinTimes.filter(t => now - t < this.o.joinWindowMs);
      const room = this.o.joinBatch - conn.joinTimes.length;
      if (room <= 0) continue;
      const batch = conn.pending.splice(0, room);
      if (!batch.length) continue;
      for (const l of batch) {
        conn.joinTimes.push(now);
        const ch = this.channels.get(l);
        if (ch) { ch.joinSentAt = now; ch.joinAttempts = (ch.joinAttempts || 0) + 1; }
      }
      this.send(conn, `JOIN ${batch.map(l => '#' + l).join(',')}`);
    }
    // next flush: when the first connection with a queue may join again
    clearTimeout(this.joinTimer); this.joinTimer = null;
    let next = Infinity;
    for (const k of this.conns) {
      if (k.open && k.ready && k.pending.length) next = Math.min(next, k.joinTimes.length < this.o.joinBatch ? now : k.joinTimes[0] + this.o.joinWindowMs);
    }
    if (next < Infinity) this.joinTimer = setTimeout(() => { this.joinTimer = null; this.flushJoins(); }, Math.max(50, next - now + 5));
  }

  // Twitch sometimes drops a join without an answer: send it again, and after maxJoinAttempts
  // silent attempts in a row stop asking for that channel (as for a suspended one)
  checkJoins(now = this.now()) {
    for (const conn of this.conns) {
      if (!conn.open || !conn.ready) continue;
      for (const login of [...conn.channels]) {
        const ch = this.channels.get(login);
        if (!ch || ch.joined || !ch.joinSentAt || now - ch.joinSentAt < this.o.joinConfirmMs || conn.pending.includes(login)) continue;
        ch.joinSentAt = null;
        if (ch.joinAttempts >= this.o.maxJoinAttempts) {
          ch.refused = true; this.stats.refused++;
          conn.channels.delete(login); ch.conn = null;
        } else conn.pending.push(login);
      }
    }
    this.flushJoins();
  }

  handle(conn, line) {
    const m = parseIrc(line);
    const now = this.now();
    const login = m.params[0] && m.params[0][0] === '#' ? m.params[0].slice(1) : null;
    const ch = login ? this.channels.get(login) : null;
    switch (m.command) {
      case 'PING': this.send(conn, `PONG :${m.text || 'tmi.twitch.tv'}`); return;
      case '001': conn.ready = true; clearTimeout(conn.loginTimer); this.flushJoins(); return;
      case 'RECONNECT': try { conn.ws.close(); } catch (e) { /* ignore */ } return;
      case 'JOIN': {
        // our own join confirmation
        if (ch && m.prefix && m.prefix.startsWith(conn.nick + '!')) {
          ch.joined = true;
          ch.joinSentAt = null; ch.joinAttempts = 0;
          if (ch.activeSince === null) ch.activeSince = now;
          if (ch.continuousSince === null) ch.continuousSince = now;
        }
        return;
      }
      case 'NOTICE': {
        // a channel that cannot be joined (suspended, does not exist) is not asked for again
        const id = m.tags['msg-id'] || '';
        if (ch && /suspended|channel_not_found|msg_banned|msg_room_not_found/.test(id)) {
          ch.refused = true; this.stats.refused++;
          conn.channels.delete(ch.login); ch.conn = null;
        }
        return;
      }
      case 'ROOMSTATE': if (ch) Object.assign(ch.room, m.tags); return;
      case 'PRIVMSG': {
        if (!ch) return;
        const c = ch.c, t = m.tags;
        const user = t['user-id'] || (m.prefix ? m.prefix.split('!')[0] : '');
        c.msgs++;
        c.authors.add(user);
        ch.rolling.set(user, now);
        if (/(^|,)(subscriber|founder)\//.test(t.badges || '')) c.subMsgs++;
        if (t['first-msg'] === '1') c.firstMsgs++;
        if (t['emote-only'] === '1') c.emoteMsgs++;
        if (t.bits) c.bits += Number(t.bits) || 0;
        const norm = (m.text || '').toLowerCase().replace(/\s+/g, ' ').trim();
        if (norm) {
          const h = hash(norm);
          if (c.hashes.has(h)) c.dupMsgs++;
          else if (c.hashes.size < this.o.maxDupHashes) c.hashes.add(h);
        }
        this.stats.messages++;
        this.stats.lastMessageAt = now;
        return;
      }
      case 'USERNOTICE': {
        if (!ch) return;
        const id = m.tags['msg-id'] || '';
        if (id === 'raid') { ch.c.raids++; ch.c.raidViewers += Number(m.tags['msg-param-viewerCount']) || 0; }
        else if (SUB_IDS.has(id)) ch.c.subs += id === 'submysterygift' ? (Number(m.tags['msg-param-mass-gift-count']) || 1) : 1;
        return;
      }
      case 'CLEARCHAT': if (ch) { if (m.text) ch.c.bans++; else ch.c.clears++; } return;
      case 'CLEARMSG': if (ch) ch.c.deleted++; return;
      default: return;
    }
  }

  // counters of the interval since the previous take, plus the rolling authors; null when the channel
  // was not listened to at all in the interval
  take(login, now = this.now()) {
    const ch = this.channels.get(login);
    if (!ch) return null;
    if (ch.activeSince !== null) { ch.accMs += now - ch.activeSince; ch.activeSince = now; }
    // covered: some listening time in the interval, or listening right now (two takes in one ms)
    const covered = ch.accMs > 0 || ch.activeSince !== null;
    const coverSec = Math.max(1, Math.round(ch.accMs / 1000));
    const c = ch.c;
    ch.accMs = 0;
    ch.c = newCounters();
    ch.lastTake = now;
    // rolling authors: drop the old ones, count the windows
    let a10 = 0, a30 = 0;
    for (const [user, ts] of ch.rolling) {
      if (now - ts > this.o.rollingMs) { ch.rolling.delete(user); continue; }
      a30++;
      if (now - ts <= 10 * 60000) a10++;
    }
    if (!covered) return null;
    const out = {
      chatCover: coverSec,
      listenSec: ch.continuousSince !== null ? Math.round((now - ch.continuousSince) / 1000) : 0,
      msgs: c.msgs,
      authors: c.authors.size,
      authors10: a10,
      authors30: a30
    };
    // rare counters only when present (the export stays small)
    for (const k of ['subMsgs', 'firstMsgs', 'emoteMsgs', 'dupMsgs', 'bits', 'raids', 'raidViewers', 'subs', 'bans', 'clears', 'deleted']) if (c[k]) out[k] = c[k];
    const r = ch.room;
    const modes = [];
    if (r['subs-only'] === '1') modes.push('subs');
    if (r['emote-only'] === '1') modes.push('emote');
    if (r['followers-only'] !== undefined && r['followers-only'] !== '-1') modes.push(`followers${r['followers-only']}`);
    if (r.slow && r.slow !== '0') modes.push(`slow${r.slow}`);
    if (r.r9k === '1') modes.push('unique');
    if (modes.length) out.chatModes = modes.join(',');
    return out;
  }

  status() {
    const joined = [...this.channels.values()].filter(ch => ch.joined).length;
    return {
      enabled: this.enabled,
      connections: this.conns.length,
      open: this.conns.filter(k => k.open).length,
      channels: this.channels.size,
      joined,
      pending: this.conns.reduce((s, k) => s + k.pending.length, 0),
      refused: this.stats.refused,
      messages: this.stats.messages,
      reconnects: this.stats.reconnects,
      lastMessageAt: this.stats.lastMessageAt,
      lastError: this.stats.lastError
    };
  }

  stop() {
    this.enabled = false;
    clearTimeout(this.joinTimer); this.joinTimer = null;
    for (const conn of this.conns) {
      conn.closing = true;
      clearInterval(conn.keepalive);
      clearTimeout(conn.retryTimer);
      clearTimeout(conn.loginTimer);
      try { if (conn.ws) conn.ws.close(); } catch (e) { /* ignore */ }
    }
    this.conns = [];
    this.channels.clear();
  }
}
