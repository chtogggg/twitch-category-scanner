// Export and import in a real Chromium with the extension loaded: a seeded base is exported to JSON (gzip) and CSV
// through the file picker, with a start date, and through the fallback of downloaded parts; every file is read back.
// Run: node test/export.js   (needs Playwright; PLAYWRIGHT_DIR may point to its folder)
const path = require('path'), fs = require('fs'), os = require('os');
let pw;
try { pw = require('playwright'); } catch (e) { pw = require(path.join(process.env.PLAYWRIGHT_DIR || '', 'index.js')); }
const { readExport } = require('../tools/read-export.js');
const ROOT = path.resolve(__dirname, '..');
const N = Number(process.env.SNAPS || 1200), CH = 60, T0 = Date.UTC(2026, 10, 20), STEP = 150000;

function snap(i) {
  const channels = [];
  for (let k = 0; k < CH; k++) channels.push({ login: `ch_${k}`, displayName: `Ch_${k}`, category: k % 2 ? 'Dota 2' : 'Counter-Strike', total: 500 + ((i * 7 + k * 13) % 900), chat: 300 + ((i * 5 + k) % 400), lang: 'ru', title: 'стрим ' + k, startedAt: new Date(T0 - 3600e3).toISOString(), rank: k + 1, chatCover: 150, msgs: k, authors: k % 9, authors10: 5, authors30: 9, raids: 0 });
  return { ts: T0 + i * STEP, category: 'Dota 2', channels };
}
const fail = m => { console.error('FAIL:', m); process.exit(1); };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-export-'));
  const ctx = await pw.chromium.launchPersistentContext(path.join(dir, 'profile'), { channel: 'chromium', headless: true, acceptDownloads: true, args: [`--disable-extensions-except=${ROOT}`, `--load-extension=${ROOT}`] });
  let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const id = new URL(sw.url()).host;
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${id}/dashboard.html`);
  await page.waitForFunction(() => window.ScannerDB && window.CategoryDashboard);
  // seed the base in pieces
  for (let i = 0; i < N; i += 200) {
    const batch = []; for (let j = i; j < Math.min(N, i + 200); j++) batch.push(snap(j));
    await page.evaluate(b => ScannerDB.putMany(b), batch);
  }
  const fakePicker = () => page.evaluate(() => {
    window.__chunks = [];
    window.showSaveFilePicker = async o => ({ name: o.suggestedName, createWritable: async () => new WritableStream({ write(c) { window.__chunks.push(typeof c === 'string' ? new TextEncoder().encode(c) : c); } }) });
  });
  const waitDone = async () => { await page.waitForFunction(() => document.getElementById('b-export-json').disabled === false); await page.waitForFunction(() => /Выгружено|прервалась|Не удалось/.test(document.getElementById('export-note').textContent), null, { timeout: 600000 }); return page.textContent('#export-note'); };
  const pull = async name => { const b64 = await page.evaluate(async () => { const b = new Blob(window.__chunks); const u = new Uint8Array(await b.arrayBuffer()); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); }); const f = path.join(dir, name); fs.writeFileSync(f, Buffer.from(b64, 'base64')); return f; };

  // 1. JSON through the picker: gzipped, everything, read back by the tools and by the page
  await fakePicker();
  await page.evaluate(() => { document.getElementById('export-note').textContent = ''; }); await page.click('#b-export-json');
  let note = await waitDone();
  if (!note.includes(`Выгружено ${N} снимков`)) fail('json note: ' + note);
  const fj = await pull('all.json.gz');
  const buf = fs.readFileSync(fj); if (buf[0] !== 0x1f || buf[1] !== 0x8b) fail('json is not gzip');
  const d = await readExport(fj);
  if (d.snapshots.length !== N) fail(`tools read ${d.snapshots.length} of ${N}`);
  if (JSON.stringify(d.snapshots[N - 1]) !== JSON.stringify(snap(N - 1))) fail('last snapshot differs');
  console.log(`json: ${N} snapshots, ${(buf.length / 1e6).toFixed(1)} MB gz`);
  await page.setInputFiles('#b-import', fj);
  await page.waitForFunction(() => /Показан файл|Не удалось/.test(document.getElementById('view-note').textContent));
  note = await page.textContent('#view-note');
  if (!note.replace(/(\d)\s(?=\d{3})/g, '$1').includes(`${N} снимков`)) fail('import: ' + note);
  await page.click('#b-own');

  // 2. CSV through the picker from a start date: only snapshots from that day on
  const day = new Date(T0 + Math.floor(N / 2) * STEP); const ymd = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  const fromTs = new Date(ymd + 'T00:00:00').getTime(); let want = 0; for (let i = 0; i < N; i++) if (T0 + i * STEP >= fromTs) want++;
  await page.fill('#v-export-from', ymd);
  await fakePicker();
  await page.evaluate(() => { document.getElementById('export-note').textContent = ''; }); await page.click('#b-export-csv');
  note = await waitDone();
  const fc = await pull('from.csv');
  const lines = fs.readFileSync(fc, 'utf8').split('\n').filter(Boolean);
  if (lines.length !== 1 + want * CH) fail(`csv lines ${lines.length}, want ${1 + want * CH}`);
  console.log(`csv from ${ymd}: ${want} snapshots, ${lines.length - 1} rows`);
  await page.fill('#v-export-from', '');

  // 3. no file picker: parts, each a complete export
  await page.evaluate(() => { delete window.showSaveFilePicker; window.showSaveFilePicker = undefined; window.__exportPartChars = 3e6; });
  const files = [];
  page.on('download', async dl => { const f = path.join(dir, 'dl-' + dl.suggestedFilename()); await dl.saveAs(f); files.push(f); });
  await page.evaluate(() => { document.getElementById('export-note').textContent = ''; }); await page.click('#b-export-json');
  note = await waitDone();
  for (let k = 0; k < 100 && files.length < (note.match(/category-scan/g) || []).length; k++) await page.waitForTimeout(200);
  if (files.length < 2) fail(`fallback gave ${files.length} files: ${note}`);
  let total = 0; for (const f of files) total += (await readExport(f)).snapshots.length;
  if (total !== N) fail(`fallback parts hold ${total} of ${N}`);
  console.log(`fallback: ${files.length} parts, ${total} snapshots`);
  await ctx.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('PASS');
})().catch(e => fail(e.stack || e));
