// Analysis of the scanner (0.8.0): the signs of the study "В поиске ботов на Twitch".
// Extension: window.BotSigns, Node: module.exports.
//
// Everything is judged stream by stream, on readings with 500+ viewers (options.minViewers).
//
// Strong signs of a stream:
//   chatOver  more accounts in the chat than viewers, by more than 10, for 30+ minutes in a row. The first and the
//             last 30 minutes and the time while the chat catches up with a sharp fall of the online do not count.
//   apart     the online lives apart from the chat: beta below 0.3 over the stream, or jumps of the online from
//             1.5 times that the chat does not answer. Both come from the same two counters, so this is ONE sign.
//   timer     messages come by a timer: their number per scan varies less than pure chance allows.
//   dead      hundreds of accounts in an open chat and next to no messages for an hour or more.
// Amplifiers (work only together with a strong sign):
//   chatJump  the chat jumped and stayed on the new level, the online did not notice.
//   blind     the authors of messages do not follow the online.
// A stream is "high" with one strong sign, "low" with two of them or with one and an amplifier. A channel is judged
// in one category by streams of 2+ hours, from three of them: systemic when three or more are marked. The two
// levels are the upper and the lower bound of the estimate.
(function (root) {
  const DEFAULTS = {
    minViewers: 500, minReadings: 40, gapMin: 10,
    sampleMin: 120, sampleStreams: 3, systemicStreams: 3,
    overAccounts: 10, overMin: 30, overEdgeMin: 30,
    fall: 0.2, fallMaxMin: 30, catchUpMin: 30, fallShare: 0.5,
    turn: 0.2, jump: Math.log(1.5), answerWindowMin: 6, answerShare: 0.5, jumpsMin: 3,
    sawMin: 5, sawShare: 0.8, bigShare: 0.25,
    betaLow: 0.3, betaMaxError: 0.15, betaPairs: 20000, betaResamples: 50, betaResamplePairs: 1500, betaBlock: 10,
    timerMinPairs: 30, timerMinMessages: 3, timerSigma: 3, timerFromMin: 30,
    deadMinChat: 300, deadMinReadings: 8, deadMinHours: 1, deadMaxHours: 20, deadRate: 2,
    chatJumpAccounts: 100, chatJumpHold: 0.6,
    blindMinPairs: 4, blindSlope: 0.7, blindFromMin: 120, blindMinAuthors: 20
  };
  // Ads of Twitch jerk the online while the chat stands still. In Russian and Chinese there are almost none, so there
  // small frequent jerks count as well; elsewhere they do not, and in the two games below no jump does.
  const NO_ADS = new Set(['ru', 'zh']);
  const AD_GAMES = new Set(['League of Legends', 'VALORANT']);
  // the audience of a big broadcast has left, its chat has not: reruns are not judged
  const RERUN = /rerun|повтор|запис|replay|ретрансл|retrans|24\/7|vods?\b|highlight/i;
  const CLOSED = /(^|,)subs(,|$)/;
  const MIN = 60000;

  // ---------- storage: all readings in typed columns, a stream is a slice ----------
  const COLS = { ts: Float64Array, total: Int32Array, chat: Int32Array, cover: Int32Array, listen: Int32Array, msgs: Int32Array, authors: Int32Array, a10: Int32Array, a30: Int32Array, raid: Int32Array };
  const NAMES = Object.keys(COLS);
  const int = v => (Number.isFinite(v) && v > 0 ? Math.min(2147483647, Math.round(v)) : 0);
  class Base {
    constructor() {
      this.n = 0; this.cap = 4096; this.snaps = 0; this.first = null; this.last = null;
      this.sid = new Int32Array(this.cap);
      this.col = Object.fromEntries(NAMES.map(k => [k, new COLS[k](this.cap)]));
      this.meta = []; this.index = new Map(); this.dirty = true; this.gaps = new Int32Array(61);
    }
    grow() {
      this.cap *= 2;
      const wider = a => { const b = new a.constructor(this.cap); b.set(a); return b; };
      this.sid = wider(this.sid);
      for (const k of NAMES) this.col[k] = wider(this.col[k]);
    }
    // one snapshot of the scanner; snapshots come oldest first
    add(snap) {
      if (!snap || !Number.isFinite(snap.ts) || !Array.isArray(snap.channels)) return;
      if (this.last !== null && snap.ts <= this.last) return;
      if (this.last !== null) this.gaps[Math.min(60, Math.round((snap.ts - this.last) / MIN))]++;
      this.snaps++; this.last = snap.ts; if (this.first === null) this.first = snap.ts;
      for (const c of snap.channels) {
        const start = Date.parse(c.startedAt);
        const login = String(c.login || '');
        if (!login || !Number.isFinite(start) || !(c.total > 0)) continue;
        const key = `${login}|${start}`;
        let i = this.index.get(key);
        if (i === undefined) {
          i = this.meta.length; this.index.set(key, i);
          this.meta.push({ login, name: login, start, cats: new Map(), langs: new Map(), rerun: 0, closed: 0, count: 0 });
        }
        const m = this.meta[i];
        if (c.displayName) m.name = c.displayName;
        const cat = c.category || snap.category || '—';
        m.cats.set(cat, (m.cats.get(cat) || 0) + 1);
        if (c.lang) m.langs.set(c.lang, (m.langs.get(c.lang) || 0) + 1);
        if (c.title && RERUN.test(c.title)) m.rerun++;
        if (c.chatModes && CLOSED.test(c.chatModes)) m.closed++;
        if (this.n === this.cap) this.grow();
        const p = this.n++, q = this.col;
        this.sid[p] = i; m.count++;
        q.ts[p] = snap.ts; q.total[p] = int(c.total); q.chat[p] = int(c.chat); q.cover[p] = int(c.chatCover); q.listen[p] = int(c.listenSec);
        q.msgs[p] = int(c.msgs); q.authors[p] = int(c.authors); q.a10[p] = int(c.authors10); q.a30[p] = int(c.authors30);
        q.raid[p] = c.raids > 0 ? Math.max(1, int(c.raidViewers)) : 0;
      }
      this.dirty = true;
    }
    // usual time between scans, minutes
    step() { let b = 3, n = 0; for (let i = 1; i < 60; i++) if (this.gaps[i] > n) { n = this.gaps[i]; b = i; } return b; }
    // readings regrouped by stream; the order in time is kept
    build(from = null) {
      if (!this.dirty && this.from === from) return this;
      const k = this.meta.length, at = new Int32Array(k + 1), ts = this.col.ts;
      let p0 = 0;
      if (from !== null) while (p0 < this.n && ts[p0] < from) p0++;
      for (let p = p0; p < this.n; p++) at[this.sid[p] + 1]++;
      for (let i = 0; i < k; i++) at[i + 1] += at[i];
      const next = at.slice(0, k), pos = new Int32Array(this.n);
      for (let p = p0; p < this.n; p++) pos[p] = next[this.sid[p]]++;
      this.by = {};
      for (const name of NAMES) {
        const src = this.col[name], dst = new COLS[name](this.n - p0);
        for (let p = p0; p < this.n; p++) dst[pos[p]] = src[p];
        this.by[name] = dst;
      }
      this.at = at; this.from = from; this.dirty = false;
      return this;
    }
  }
  const top = m => { let b = null, n = -1; for (const [k, v] of m) if (v > n) { b = k; n = v; } return b; };

  // ---------- statistics ----------
  function median(a) {
    if (!a.length) return null;
    const s = Float64Array.from(a).sort(), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }
  // k-th smallest of a[0..n), reorders it
  function selectK(a, n, k) {
    let lo = 0, hi = n - 1;
    while (lo < hi) {
      const pivot = a[(lo + hi) >> 1];
      let i = lo, j = hi;
      while (i <= j) {
        while (a[i] < pivot) i++;
        while (a[j] > pivot) j--;
        if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j--; }
      }
      if (k <= j) hi = j; else if (k >= i) lo = i; else return a[k];
    }
    return a[k];
  }
  const medianOf = (a, n) => { const m = n >> 1, x = selectK(a, n, m); if (n % 2) return x; let y = -Infinity; for (let i = 0; i < m; i++) if (a[i] > y) y = a[i]; return (x + y) / 2; };
  let buf = new Float64Array(40000);
  // the slope of ln chat over ln online: the median over pairs of readings (Theil-Sen)
  function theilSen(x, y, opts) {
    const n = x.length, all = n * (n - 1) / 2, stride = Math.max(1, Math.ceil(all / opts.betaPairs));
    let c = 0, k = 0;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      if (stride > 1 && c++ % stride) continue;
      const dx = x[j] - x[i];
      if (Math.abs(dx) > 1e-9) buf[k++] = (y[j] - y[i]) / dx;
    }
    return k >= 30 ? medianOf(buf, k) : null;
  }
  function seedOf(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  function random(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
  // the error of beta: blocks of neighbouring readings are drawn again and again; the seed makes it repeatable
  function betaError(x, y, seed, opts) {
    const n = x.length, L = opts.betaBlock, nb = Math.max(1, Math.floor(n / L)), rnd = random(seed), idx = new Int32Array(nb * L), out = [];
    for (let r = 0; r < opts.betaResamples; r++) {
      let m = 0;
      for (let b = 0; b < nb; b++) { const s = Math.floor(rnd() * Math.max(1, n - L + 1)); for (let i = s; i < Math.min(n, s + L); i++) idx[m++] = i; }
      let k = 0;
      for (let p = 0; p < opts.betaResamplePairs; p++) {
        const i = idx[Math.floor(rnd() * m)], j = idx[Math.floor(rnd() * m)], dx = x[j] - x[i];
        if (Math.abs(dx) > 1e-9) buf[k++] = (y[j] - y[i]) / dx;
      }
      if (k >= 30) out.push(medianOf(buf, k));
    }
    if (out.length < 10) return null;
    const mu = out.reduce((a, b) => a + b, 0) / out.length;
    return Math.sqrt(out.reduce((a, b) => a + (b - mu) ** 2, 0) / out.length);
  }

  // ---------- moves of a counter ----------
  // The series is cut at its turning points (directional change): a move ends when the counter steps back by `turn`.
  // t in minutes, v in logs; returns [{ a, b, d }], indexes of the ends and the size
  function moves(t, v, turn, gap) {
    const out = [], n = t.length;
    for (let s = 0; s < n;) {
      let e = s + 1;
      while (e < n && t[e] - t[e - 1] <= gap) e++;
      if (e - s >= 3) {
        let piv = [s], lo = s, hi = s, dir = 0;
        for (let k = s + 1; k < e; k++) {
          if (dir === 0) {
            if (v[k] < v[lo]) lo = k;
            if (v[k] > v[hi]) hi = k;
            if (v[k] - v[lo] >= turn) { dir = 1; piv = lo === s ? [s] : [s, lo]; hi = k; }
            else if (v[hi] - v[k] >= turn) { dir = -1; piv = hi === s ? [s] : [s, hi]; lo = k; }
          } else if (dir === 1) {
            if (v[k] > v[hi]) hi = k; else if (v[hi] - v[k] >= turn) { piv.push(hi); dir = -1; lo = k; }
          } else if (v[k] < v[lo]) lo = k; else if (v[k] - v[lo] >= turn) { piv.push(lo); dir = 1; hi = k; }
        }
        if (dir) piv.push(dir === 1 ? hi : lo);
        for (let k = 0; k + 1 < piv.length; k++) { const d = v[piv[k + 1]] - v[piv[k]]; if (Math.abs(d) >= turn) out.push({ a: piv[k], b: piv[k + 1], d }); }
      }
      s = e;
    }
    return out;
  }
  // The largest move of the other counter in the same direction that begins and ends within w minutes of this one
  function answer(t, y, m, w) {
    const sg = m.d > 0 ? 1 : -1, ta = t[m.a], tb = t[m.b], n = t.length, eps = 1e-3;
    let s = m.a;
    while (s > 0 && t[s - 1] >= ta - w - eps) s--;
    let low = Infinity, best = null, p = s;
    for (let e = s; e < n && t[e] <= tb + w + eps; e++) {
      while (p < e && t[p] <= ta + w + eps) { const v = sg * y[p]; if (v < low) low = v; p++; }
      if (t[e] >= tb - w - eps && low < Infinity) { const v = sg * y[e] - low; if (best === null || v > best) best = v; }
    }
    return best;
  }
  const silent = (t, y, m, opts) => { const r = answer(t, y, m, opts.answerWindowMin); return r !== null && r < opts.answerShare * Math.abs(m.d); };

  // ---------- signs of a stream ----------
  // readings to excuse: from the start of a sharp fall of the online until the chat, falling too, reaches its bottom
  function catchUp(t, y, mv, opts) {
    const out = new Uint8Array(t.length);
    for (const m of mv) {
      if (m.d > -opts.fall || t[m.b] - t[m.a] > opts.fallMaxMin) continue;
      let w = m.b;
      while (w + 1 < t.length && t[w + 1] - t[m.b] <= opts.catchUpMin) w++;
      let lo = Infinity, hi = -Infinity;
      for (let i = m.a; i <= w; i++) { if (y[i] < lo) lo = y[i]; if (i <= m.b && y[i] > hi) hi = y[i]; }
      if (hi - lo < -opts.fallShare * m.d) continue;     // the chat did not follow: nothing to excuse
      let r = m.a;
      while (y[r] > lo + 0.1 * (hi - lo)) r++;
      for (let i = m.a; i <= Math.max(r, m.b); i++) out[i] = 1;
    }
    return out;
  }
  // the longest time with the chat above the online, and the stretches that made the sign
  function chatOver(t, T, C, last, excused, opts) {
    let run = 0, best = 0, from = -1;
    const parts = [];
    const close = i => { if (run >= opts.overMin) parts.push([from, i]); run = 0; from = -1; };
    for (let k = 0; k < t.length; k++) {
      const over = C[k] - T[k] > opts.overAccounts, near = k > 0 && t[k] - t[k - 1] <= opts.gapMin;
      if (!over || (k > 0 && !near)) close(k - 1);
      if (!over) continue;
      if (from < 0) from = k;
      const use = i => t[i] >= opts.overEdgeMin && t[i] <= last - opts.overEdgeMin && !excused[i];
      if (near && C[k - 1] - T[k - 1] > opts.overAccounts && use(k) && use(k - 1)) { run += t[k] - t[k - 1]; if (run > best) best = run; }
    }
    close(t.length - 1);
    return { minutes: best, parts };
  }
  function jumpsWithoutChat(t, y, mv, lang, cat, opts) {
    const all = mv.length, big = mv.filter(m => Math.abs(m.d) >= opts.jump), quiet = new Set(mv.filter(m => silent(t, y, m, opts)));
    const bigQuiet = big.filter(m => quiet.has(m)).length;
    const plain = bigQuiet >= opts.jumpsMin && bigQuiet > big.length / 2;
    const flag = NO_ADS.has(lang)
      ? plain || (all >= opts.sawMin && quiet.size >= opts.sawShare * all)
      : plain && bigQuiet >= opts.bigShare * quiet.size && !AD_GAMES.has(cat);
    return { flag, big: big.length, silent: bigQuiet, moves: [...quiet].filter(m => Math.abs(m.d) >= opts.jump || (flag && !plain)).map(m => [m.a, m.b]) };
  }
  // Messages per scan: for people who write independently the variance is at least the mean (Poisson); a timer has less
  function timerChat(r, a, b, start, opts) {
    const n = b - a;
    if (n < opts.timerMinPairs) return null;
    const gaps = [];
    for (let i = a + 1; i < b; i++) gaps.push(r.ts[i] - r.ts[i - 1]);
    const step = Math.max(1, Math.round(median(gaps) / MIN));
    let sq = 0, sum = 0, pairs = 0, prev = null;
    for (let i = a; i < b; i++) {
      const dt = i > a ? (r.ts[i] - r.ts[i - 1]) / MIN : 99, read = i > a ? r.listen[i] - r.listen[i - 1] : 0;
      const full = dt >= step * 5 / 6 && dt <= step * 1.2 && read >= 0.93 * 60 * dt && (r.ts[i] - start) / MIN >= opts.timerFromMin;
      const v = full ? r.msgs[i] * step / Math.max(dt, 1) : null;
      if (v !== null && prev !== null) { sq += (v - prev) ** 2; sum += v + prev; pairs++; }
      prev = v;
    }
    if (pairs < opts.timerMinPairs) return null;
    const mean = sum / pairs / 2;
    if (mean < opts.timerMinMessages) return null;
    const spread = sq / pairs / 2 / mean;
    return { flag: spread < 1 - opts.timerSigma * Math.sqrt(3 / pairs), spread, mean, step };
  }
  function deadChat(r, a, b, m, opts) {
    // closed to all but subscribers, or on the air for a day like a 24/7 rerun: silence says nothing there
    if (m.closed > m.count / 2 || (r.ts[b - 1] - m.start) / 3600000 >= opts.deadMaxHours) return null;
    let sec = 0, msgs = 0, n = 0;
    const chats = [];
    for (let i = a; i < b; i++) {
      if (r.total[i] < opts.minViewers || r.chat[i] < opts.deadMinChat || !(r.cover[i] > 0) || r.listen[i] < 600) continue;
      n++; sec += r.cover[i]; msgs += r.msgs[i]; chats.push(r.chat[i]);
    }
    const hours = sec / 3600;
    if (n < opts.deadMinReadings || hours < opts.deadMinHours) return null;
    return { flag: 1000 * msgs / hours / median(chats) < opts.deadRate, hours, msgs };
  }
  // The chat jumped 1.5+ times by 100+ accounts, the online did not repeat it, and the chat stayed there
  function chatJump(t, x, y, C, opts) {
    const level = (from, to) => median(Array.from(y.subarray(from, to)));
    const first = at => { let i = 0; while (i < t.length && t[i] < at) i++; return i; };
    return moves(t, y, opts.turn, opts.gapMin).some(m => {
      if (Math.abs(m.d) < opts.jump || Math.abs(C[m.b] - C[m.a]) < opts.chatJumpAccounts || !silent(t, x, m, opts)) return false;
      const f0 = first(t[m.a] - 10.5), f1 = first(t[m.b] + 3), f2 = first(t[m.b] + 20);
      if (f2 - f1 < 3) return false;
      return (level(f1, f2) - level(f0, m.a + 1)) * Math.sign(m.d) / Math.abs(m.d) >= opts.chatJumpHold;
    });
  }
  // Authors of 30 minutes against the online, neighbouring half-hours of the stream, after two hours and without raids
  function writersBlind(r, a, b, start, opts) {
    const n = b - a;
    if (n < 20) return null;
    const t = new Float64Array(n);
    for (let i = 0; i < n; i++) t[i] = (r.ts[a + i] - start) / MIN;
    const at = u => { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (t[m] < u) lo = m + 1; else hi = m; } return lo - 1; };
    const mean = (from, to) => { let s = 0, k = 0; for (let i = 0; i < n; i++) if (t[i] > from && t[i] <= to && r.chat[a + i] > 0) { s += Math.log(r.total[a + i]); k++; } return k < 6 ? null : s / k; };
    const xs = [], ys = [];
    for (let u = t[0] + 30; u + 30 <= t[n - 1] + 0.5; u += 30) {
      const i = at(u + 0.01), h = at(u + 30.01);
      if (t[i] < opts.blindFromMin || u - t[i] > 4 || u + 30 - t[h] > 4 || r.listen[a + i] < 1790 || r.listen[a + h] < 1790) continue;
      let raid = false;
      for (let k = 0; k < n; k++) if (t[k] > t[i] - 30 && t[k] <= t[h] && r.raid[a + k] > 0) { raid = true; break; }
      if (raid) continue;
      const p = mean(t[i] - 30, t[i]), q = mean(t[i], t[h]), w0 = r.a30[a + i], w1 = r.a30[a + h];
      if (p === null || q === null || w0 + w1 < opts.blindMinAuthors || Math.min(w0, w1) <= 0) continue;
      xs.push(q - p); ys.push(Math.log(w1 / w0));
    }
    const m = xs.length;
    if (m < opts.blindMinPairs) return null;
    const mx = xs.reduce((s, v) => s + v, 0) / m, my = ys.reduce((s, v) => s + v, 0) / m;
    let sxx = 0, sxy = 0;
    for (let i = 0; i < m; i++) { sxx += (xs[i] - mx) ** 2; sxy += (xs[i] - mx) * (ys[i] - my); }
    if (!(sxx > 0)) return null;
    const slope = sxy / sxx;
    let e = 0;
    for (let i = 0; i < m; i++) e += (ys[i] - my - slope * (xs[i] - mx)) ** 2;
    return { flag: slope + 2 * Math.sqrt(e / Math.max(m - 2, 1) / sxx) < opts.blindSlope, slope, pairs: m };
  }

  // One stream: null when it has too few readings from minViewers
  function stream(base, i, channelLang, options) {
    const opts = { ...DEFAULTS, ...options }, r = base.by, m = base.meta[i], a = base.at[i], b = base.at[i + 1];
    let n = 0;
    for (let k = a; k < b; k++) if (r.total[k] >= opts.minViewers && r.chat[k] > 0) n++;
    if (n < 5) return null;
    const t = new Float64Array(n), T = new Float64Array(n), C = new Float64Array(n), x = new Float64Array(n), y = new Float64Array(n), q = new Float64Array(n);
    let j = 0;
    for (let k = a; k < b; k++) {
      if (!(r.total[k] >= opts.minViewers && r.chat[k] > 0)) continue;
      t[j] = (r.ts[k] - m.start) / MIN; T[j] = r.total[k]; C[j] = r.chat[k]; x[j] = Math.log(T[j]); y[j] = Math.log(C[j]); q[j] = T[j] / C[j];
      j++;
    }
    const cat = top(m.cats), lang = top(m.langs), rerun = m.rerun > m.count / 2;
    const w10 = [], w30 = [], mpm = [];
    for (let k = a; k < b; k++) {
      if (r.total[k] < opts.minViewers || !(r.chat[k] > 0) || !(r.cover[k] > 0)) continue;
      mpm.push(r.msgs[k] / (r.cover[k] / 60));
      if (r.listen[k] >= 1800) w30.push(100 * r.a30[k] / r.chat[k]);
      if (r.listen[k] >= 600) w10.push(100 * r.a10[k] / r.chat[k]);
    }
    const s = {
      i, login: m.login, start: m.start, cat, lang, rerun, readings: n, minutes: t[n - 1] - t[0],
      online: median(T), chat: median(C), q: median(q), writers30: median(w30), writers10: median(w10), msgsPerMin: median(mpm),
      beta: null, betaError: null, over: null, jumps: null, timer: null, dead: null, chatJump: false, blind: null
    };
    // 40 readings are two hours at 3 minutes between scans; with rarer scans two hours are enough
    s.judged = !rerun && n >= Math.min(opts.minReadings, opts.sampleMin / base.step());
    s.sample = s.judged && s.minutes >= opts.sampleMin;
    if (n >= 10) s.beta = theilSen(x, y, opts);
    if (!s.judged) return finish(s);
    const mv = moves(t, x, opts.turn, opts.gapMin);
    s.over = chatOver(t, T, C, (r.ts[b - 1] - m.start) / MIN, catchUp(t, y, mv, opts), opts);
    s.over.flag = s.over.minutes >= opts.overMin;
    s.jumps = jumpsWithoutChat(t, y, mv, channelLang || lang, cat, opts);
    const when = p => m.start + t[p] * MIN;
    s.over.parts = s.over.flag ? s.over.parts.map(p => p.map(when)) : [];
    s.jumps.moves = s.jumps.flag ? s.jumps.moves.map(p => p.map(when)) : [];
    if (s.beta !== null && s.beta < opts.betaLow) s.betaError = betaError(x, y, seedOf(m.login + m.start), opts);
    s.timer = timerChat(r, a, b, m.start, opts);
    s.dead = deadChat(r, a, b, m, opts);
    s.chatJump = chatJump(t, x, y, C, opts);
    s.blind = writersBlind(r, a, b, m.start, opts);
    return finish(s);
    function finish(o) {
      const lowBeta = o.betaError !== null && o.betaError <= opts.betaMaxError;
      o.signs = {
        chatOver: Boolean(o.over && o.over.flag), beta: lowBeta, jumps: Boolean(o.jumps && o.jumps.flag),
        apart: lowBeta || Boolean(o.jumps && o.jumps.flag), timer: Boolean(o.timer && o.timer.flag), dead: Boolean(o.dead && o.dead.flag),
        chatJump: Boolean(o.chatJump), blind: Boolean(o.blind && o.blind.flag)
      };
      const strong = ['chatOver', 'apart', 'timer', 'dead'].filter(k => o.signs[k]).length;
      o.level = !strong ? 0 : strong >= 2 || o.signs.chatJump || o.signs.blind ? 2 : 1;      // 2 = lower bound, 1 = upper bound only
      return o;
    }
  }

  // ---------- channels ----------
  const STATUS = { low: 'low', high: 'high', once: 'once', never: 'never', few: 'few' };
  function channels(streams, opts) {
    const by = new Map();
    for (const s of streams) {
      const k = `${s.cat}|${s.login}`;
      if (!by.has(k)) by.set(k, { key: k, login: s.login, name: s.login, category: s.cat, streams: [] });
      by.get(k).streams.push(s);
    }
    for (const c of by.values()) {
      c.streams.sort((p, q) => p.start - q.start);
      const sample = c.streams.filter(s => s.sample), hi = sample.filter(s => s.level >= 1), lo = sample.filter(s => s.level === 2);
      const live = c.streams.filter(s => !s.rerun), use = sample.length ? sample : live.length ? live : c.streams;
      const med = f => median(use.map(f).filter(v => v !== null && v !== undefined));
      c.sample = sample.length; c.marked = hi.length; c.confirmed = lo.length; c.reruns = c.streams.length - live.length;
      c.inSample = sample.length >= opts.sampleStreams;
      c.status = !c.inSample ? STATUS.few : lo.length >= opts.systemicStreams ? STATUS.low : hi.length >= opts.systemicStreams ? STATUS.high : hi.length ? STATUS.once : STATUS.never;
      c.signs = {};
      for (const k of ['chatOver', 'apart', 'beta', 'jumps', 'timer', 'dead', 'chatJump', 'blind']) c.signs[k] = sample.filter(s => s.signs[k] && (s.level || k === 'chatJump' || k === 'blind')).length;
      c.online = med(s => s.online); c.chat = med(s => s.chat); c.q = med(s => s.q); c.beta = med(s => s.beta);
      c.writers30 = med(s => s.writers30); c.writers10 = med(s => s.writers10); c.msgsPerMin = med(s => s.msgsPerMin);
      c.lang = top(use.reduce((m, s) => (s.lang ? m.set(s.lang, (m.get(s.lang) || 0) + 1) : m), new Map()));
      c.hours = use.reduce((a, s) => a + s.minutes, 0) / 60;
    }
    return [...by.values()];
  }
  // Counts of a category: streams of the sample and those marked in systemic channels, channels by status
  function summary(chans, opts) {
    const inS = chans.filter(c => c.inSample), n = k => inS.filter(c => c.status === k).length;
    const sum = f => inS.reduce((a, c) => a + f(c), 0), sys = opts.systemicStreams;
    return {
      channels: inS.length, low: n('low'), high: n('low') + n('high'), once: n('once'), never: n('never'), few: chans.length - inS.length,
      streams: sum(c => c.sample), streamsLow: sum(c => (c.confirmed >= sys ? c.confirmed : 0)), streamsHigh: sum(c => (c.marked >= sys ? c.marked : 0))
    };
  }
  // The language most streams of the login carry (all games together): decides whether ads explain small jerks
  function languages(base) {
    const by = new Map();
    for (const m of base.meta) { const l = top(m.langs); if (!l) continue; if (!by.has(m.login)) by.set(m.login, new Map()); const x = by.get(m.login); x.set(l, (x.get(l) || 0) + 1); }
    return new Map([...by].map(([k, v]) => [k, top(v)]));
  }
  // The whole base. `pause` (optional, async) is called between pieces with the share done; `cache` keeps the results
  // of streams that have not changed since the last run
  async function analyze(base, options = {}, { pause = null, cache = null } = {}) {
    const opts = { ...DEFAULTS, ...options };
    base.build(options.from ?? null);
    const langs = languages(base), out = [], n = base.meta.length;
    let t0 = Date.now();
    for (let i = 0; i < n; i++) {
      const m = base.meta[i], lang = langs.get(m.login) || null, size = base.at[i + 1] - base.at[i], tag = `${size}|${size ? base.by.ts[base.at[i]] : 0}|${lang}|${opts.minViewers}|${base.step()}`, key = `${m.login}|${m.start}`;
      const old = cache && cache.get(key);
      let s;
      if (old && old.tag === tag) { s = old.s; if (s) s.i = i; } else { s = stream(base, i, lang, opts); if (cache) cache.set(key, { tag, s }); }
      if (s) out.push(s);
      if (pause && Date.now() - t0 > 40) { await pause(i / n); t0 = Date.now(); }
    }
    const names = new Map(base.meta.map(m => [m.login, m.name]));
    const all = channels(out, opts), cats = new Map();
    for (const c of all) { c.name = names.get(c.login) || c.login; if (!cats.has(c.category)) cats.set(c.category, []); cats.get(c.category).push(c); }
    return { options: opts, streams: out, categories: [...cats].map(([cat, list]) => ({ cat, channels: list, summary: summary(list, opts) })).sort((a, b) => b.channels.length - a.channels.length) };
  }

  const api = { DEFAULTS, Base, analyze, stream, moves, answer, median, theilSen, betaError, isRerun: t => RERUN.test(t || '') };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.BotSigns = api;
})(typeof window !== 'undefined' ? window : null);
