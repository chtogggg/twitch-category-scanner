// The analysis of the page in the console.
// node tools/analyze.js export.json.gz [more files, oldest first] [--min-viewers 500] [--days N] [--category "Dota 2"] [--all] [--json out.json]
const fs = require('fs');
const S = require('../analysis/signs.js');
const { eachSnapshot } = require('./read-export.js');

const args = process.argv.slice(2), files = [], opt = {};
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--all') opt.all = true;
  else if (args[i].startsWith('--')) opt[args[i].slice(2)] = args[++i];
  else files.push(args[i]);
}
if (!files.length) { console.error('node tools/analyze.js export.json.gz [--min-viewers 500] [--days N] [--category "Dota 2"] [--all] [--json out.json]'); process.exit(1); }

const share = (a, b) => (b ? `${(100 * a / b).toFixed(1)}%` : '—');
const num = (v, d) => (v === null ? '—' : v.toFixed(d));
const STATUS = { low: 'systemic, confirmed', high: 'systemic', once: 'once', never: 'never', few: 'few streams' };
const ORDER = ['low', 'high', 'once', 'never', 'few'];

(async () => {
  const base = new S.Base();
  for (const f of files) await eachSnapshot(f, s => base.add(s));
  const from = opt.days ? base.last - Number(opt.days) * 86400000 : null;
  const res = await S.analyze(base, { minViewers: Number(opt['min-viewers'] || S.DEFAULTS.minViewers), from });
  console.log(`${base.snaps} snapshots, ${base.n} readings, ${new Date(base.first).toISOString()} - ${new Date(base.last).toISOString()}`);
  const cats = res.categories.filter(c => !opt.category || c.cat === opt.category);
  for (const { cat, channels, summary: s } of cats) {
    console.log(`\n${cat}: systemic ${s.low}-${s.high} of ${s.channels} channels (${share(s.low, s.channels)} - ${share(s.high, s.channels)}), streams ${s.streamsLow}-${s.streamsHigh} of ${s.streams} (${share(s.streamsLow, s.streams)} - ${share(s.streamsHigh, s.streams)}); once ${s.once}, never ${s.never}, few streams ${s.few}`);
    const rows = channels.filter(c => opt.all || c.status === 'low' || c.status === 'high')
      .sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || b.confirmed - a.confirmed || b.marked - a.marked);
    if (rows.length) console.table(rows.map(c => ({ channel: c.name, status: STATUS[c.status], lang: c.lang, streams: c.sample, marked: c.marked, confirmed: c.confirmed, chatOver: c.signs.chatOver, apart: c.signs.apart, timer: c.signs.timer, dead: c.signs.dead, chatJump: c.signs.chatJump, blind: c.signs.blind, online: Math.round(c.online), chat: Math.round(c.chat), q: num(c.q, 2), beta: num(c.beta, 2), 'write/100': num(c.writers30, 1) })));
  }
  if (opt.json) fs.writeFileSync(opt.json, JSON.stringify(cats));
})().catch(e => { console.error(e.message); process.exit(1); });
