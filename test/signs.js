// The signs on made-up streams: each one must fire on its own case and stay silent on the honest twin.
// Run: node test/signs.js
const S = require('../analysis/signs.js');
const MIN = 60000, STEP = 3, T0 = Date.UTC(2026, 10, 1, 12);

let seed = 7;
const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
const gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
const poisson = m => { if (m > 50) return Math.max(0, Math.round(m + Math.sqrt(m) * gauss())); const l = Math.exp(-m); let k = 0, p = 1; do { k++; p *= rnd(); } while (p > l); return k - 1; };

// An honest stream: the online walks, the chat follows it, people write independently
const live = n => { let v = Math.log(1500); return Array.from({ length: n }, (_, k) => { v += 0.05 * gauss() + 0.03 * (Math.log(1500) - v); const total = Math.exp(v + 0.25 * Math.sin(k / 25)); return { total, chat: total * 0.85 * Math.exp(0.01 * gauss()), msgs: poisson(40), a30: 90 * total / 1500 }; }); };
// authors of the last 30 minutes in step with the online of those 30 minutes
const follow = rows => rows.map((p, k) => { const w = rows.slice(Math.max(0, k - 9), k + 1); return { ...p, a30: 0.06 * w.reduce((s, x) => s + x.total, 0) / w.length }; });
const CASES = {
  honest: { make: () => live(100), level: 0 },
  // chat above the online
  over: { make: () => live(100).map(p => ({ ...p, chat: p.total * 1.2 })), sign: 'chatOver', level: 1 },
  overStart: { make: () => live(100).map((p, k) => (k * STEP < 40 ? { ...p, chat: p.total * 1.3 } : p)), not: 'chatOver', level: 0 },
  overShort: { make: () => live(100).map((p, k) => (k > 40 && k < 49 ? { ...p, chat: p.total * 1.2 } : p)), not: 'chatOver', level: 0 },
  overFew: { make: () => live(100).map(p => ({ ...p, chat: p.total + 8 })), not: 'chatOver', level: 0 },
  // the online falls in 6 minutes, the chat needs 30 to follow: not a sign
  overFall: { make: () => live(100).map((p, k) => { const f = k < 50 ? 1 : 0.5, g = k < 50 ? 1 : k < 59 ? 1 - 0.5 * (k - 50) / 9 : 0.5; return { ...p, total: 3000 * f, chat: 2700 * g }; }), not: 'chatOver', level: 0 },
  // the online lives apart from the chat
  beta: { make: () => live(100).map(p => ({ ...p, chat: 700 * Math.exp(0.01 * gauss()) })), sign: 'beta', level: 1 },
  // (the writers follow the online here, or the amplifier would fire too)
  jumps: { make: () => follow(live(100).map((p, k) => ({ ...p, total: k % 20 < 10 ? 1000 : 1900, chat: 800 * Math.exp(0.004 * gauss()) }))), sign: 'jumps', level: 1 },
  jumpsAnswered: { make: () => live(100).map((p, k) => { const total = k % 20 < 10 ? 1000 : 1900; return { ...p, total, chat: total * 0.8 }; }), not: 'jumps', level: 0 },
  jumpsAds: { make: () => live(100).map((p, k) => ({ ...p, total: k % 20 < 10 ? 1000 : 1900, chat: 800 * Math.exp(0.004 * gauss()) })), cat: 'League of Legends', lang: 'en', not: 'jumps' },
  // the chat itself
  timer: { make: () => live(100).map(p => ({ ...p, msgs: 30 + (rnd() < 0.5 ? 0 : 1) })), sign: 'timer', level: 1 },
  dead: { make: () => live(100).map((p, k) => ({ ...p, msgs: k % 50 === 0 ? 1 : 0, a30: 1 })), sign: 'dead', level: 1 },
  deadSubs: { make: () => live(100).map(p => ({ ...p, msgs: 0, a30: 0 })), modes: 'subs', not: 'dead', level: 0 },
  // amplifiers: alone nothing, with a strong sign the lower bound
  chatJump: { make: () => live(100).map((p, k) => ({ ...p, total: 3000 * Math.exp(0.01 * gauss()), chat: (k < 50 ? 1000 : 2000) * Math.exp(0.01 * gauss()) })), sign: 'chatJump', level: 0 },
  overJump: { make: () => live(100).map((p, k) => ({ ...p, total: 1500 * Math.exp(0.01 * gauss()), chat: (k < 50 ? 2000 : 4000) * Math.exp(0.01 * gauss()) })), sign: 'chatJump', level: 2 },
  blind: { make: () => live(200).map((p, k) => { const total = 1500 * Math.exp(0.5 * Math.sin(k / 12)); return { ...p, total, chat: total * 0.85, a30: 80 }; }), sign: 'blind', level: 0 },
  // a rerun is not judged
  rerun: { make: () => live(100).map(p => ({ ...p, chat: p.total * 1.2 })), title: 'RERUN: finals', not: 'chatOver', level: 0 }
};

(async () => {
  let bad = 0;
  const check = (ok, text) => { if (!ok) { bad++; console.error('FAIL:', text); } };
  // every case is a channel with four such streams on four days
  const base = new S.Base(), names = Object.keys(CASES), DAYS = 4;
  for (let day = 0; day < DAYS; day++) {
    const rows = names.map(n => CASES[n].make()), start = T0 + day * 86400000, len = Math.max(...rows.map(r => r.length));
    for (let k = 0; k < len; k++) {
      const channels = [];
      names.forEach((name, i) => {
        const p = rows[i][k], c = CASES[name];
        if (!p) return;
        channels.push({ login: name.toLowerCase(), category: c.cat || 'Dota 2', lang: c.lang || 'ru', title: c.title || 'game', startedAt: new Date(start).toISOString(), total: Math.round(p.total), chat: Math.round(p.chat), chatModes: c.modes || null, chatCover: k ? STEP * 60 : 60, listenSec: 60 + k * STEP * 60, msgs: p.msgs, authors: 5, authors10: Math.round(p.a30 / 2), authors30: Math.round(p.a30), raids: 0, raidViewers: 0 });
      });
      base.add({ ts: start + (1 + k * STEP) * MIN, category: 'Dota 2', channels });
    }
  }
  const res = await S.analyze(base), find = n => res.categories.flatMap(c => c.channels).find(c => c.login === n.toLowerCase());
  for (const [name, c] of Object.entries(CASES)) {
    const ch = find(name);
    if (!ch) { check(false, `${name}: no channel`); continue; }
    const on = Object.keys(ch.signs).filter(k => ch.signs[k]).map(k => `${k} ${ch.signs[k]}`).join(', ') || 'nothing';
    if (c.sign) check(ch.signs[c.sign] === DAYS, `${name}: ${c.sign} expected in ${DAYS} streams, got ${on}`);
    if (c.not) check(ch.streams.every(s => !s.signs[c.not]), `${name}: ${c.not} must stay silent, got ${on}`);
    if (c.level !== undefined) {
      const want = name === 'rerun' ? 'few' : ['never', 'high', 'low'][c.level];
      check(ch.status === want, `${name}: status ${want} expected, got ${ch.status} (${on})`);
    }
  }
  // two measures of one thing are one sign: low beta and silent jumps together stay at the upper bound
  const both = find('jumps').streams.filter(s => s.signs.beta && s.signs.jumps);
  check(both.length > 0 && both.every(s => s.level === 1), 'beta and jumps together must count as one sign');
  // the cache gives the same answer, a later start of the period leaves out the earlier streams
  const cache = new Map(), a = await S.analyze(base, {}, { cache }), b = await S.analyze(base, {}, { cache });
  check(JSON.stringify(a.categories) === JSON.stringify(b.categories) && JSON.stringify(a.categories) === JSON.stringify(res.categories), 'cache changes the result');
  const late = await S.analyze(base, { from: T0 + 86400000 }, { cache });
  check(late.categories.every(c => c.channels.every(x => x.streams.length === DAYS - 1)), 'the start of the period is ignored');
  if (bad) process.exit(1);
  console.log(`PASS: ${names.length} cases`);
})();
