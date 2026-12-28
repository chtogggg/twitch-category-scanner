// Category scanner: every N minutes takes the top channels of a Twitch category and records for each
// the total viewer count and the number of logged-in accounts in chat. Since 0.5.0 it also reads the
// chats of these channels (anonymously, read-only) and stores with every measurement how many messages
// were written since the previous one and by how many authors.
import { getTopStreams, getChatCount, variants } from './lib/twitch.js';
import { ChatMonitor } from './lib/chat.js';
import './lib/db.js';

const DB = self.ScannerDB;
const ALARM = 'scan';

const DEFAULT_SETTINGS = {
  categories: ['Dota 2', 'Counter-Strike'],   // Twitch names; CS2 is "Counter-Strike" on Twitch
  topN: 20,
  minViewers: 100,           // scanning: smaller channels are not requested and not stored
  analysisMinViewers: 500,   // analysis and charts: measurements below this are left out
  languages: '',              // comma separated, e.g. "ru" or "ru,en"; empty = all
  intervalMin: 2,
  official: [],              // logins to tag as official in the table; judged like everybody else
  retentionDays: 0,          // 0 = keep forever
  chatEnabled: true,         // read the chats of the scanned channels (messages and authors, no texts)
  chatMinViewers: 100,       // ...of channels from this many viewers
  chatMaxChannels: 200,      // ...at most this many at once, the biggest first
  running: false
};

const chat = new ChatMonitor();

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  const merged = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  // 0.1.1: snapshots are kept forever (0.1.0 deleted them after 14 days)
  let changed = false;
  if (!merged.keepForeverMigrated) { merged.retentionDays = 0; merged.keepForeverMigrated = true; changed = true; }
  // 0.2.0: several categories; the old single category is kept and CS2 is added
  if (!Array.isArray(merged.categories) || !merged.categoriesMigrated) {
    const old = typeof merged.category === 'string' && merged.category.trim() ? [merged.category.trim()] : [];
    const list = [...(Array.isArray(merged.categories) ? merged.categories : []), ...old, 'Counter-Strike'];
    merged.categories = [...new Set(list.length ? list : DEFAULT_SETTINGS.categories)];
    delete merged.category;
    merged.categoriesMigrated = true;
    changed = true;
  }
  if (changed) await chrome.storage.local.set({ settings: merged });
  return merged;
}

function sanitizeSettings(input, current) {
  const s = { ...current };
  if (Array.isArray(input.categories)) {
    const list = [...new Set(input.categories.map(c => String(c).trim().slice(0, 100)).filter(Boolean))].slice(0, 5);
    if (list.length) s.categories = list;
  }
  if (Number.isFinite(Number(input.topN))) s.topN = Math.min(50, Math.max(5, Math.round(Number(input.topN))));
  if (input.minViewers !== undefined && input.minViewers !== '' && Number.isFinite(Number(input.minViewers))) s.minViewers = Math.min(100000, Math.max(0, Math.round(Number(input.minViewers))));
  if (input.analysisMinViewers !== undefined && input.analysisMinViewers !== '' && Number.isFinite(Number(input.analysisMinViewers))) s.analysisMinViewers = Math.min(100000, Math.max(0, Math.round(Number(input.analysisMinViewers))));
  if (typeof input.languages === 'string') s.languages = input.languages.toLowerCase().split(/[\s,;]+/).filter(l => /^[a-z]{2}$/.test(l)).join(',');
  if (Number.isFinite(Number(input.intervalMin))) s.intervalMin = Math.min(30, Math.max(1, Math.round(Number(input.intervalMin))));
  if (Array.isArray(input.official)) s.official = input.official.map(l => String(l).toLowerCase().trim()).filter(l => /^[a-z0-9_]{1,25}$/.test(l)).slice(0, 100);
  if (Number.isFinite(Number(input.retentionDays))) s.retentionDays = Math.max(0, Math.round(Number(input.retentionDays))); // 0 = forever
  if (typeof input.chatEnabled === 'boolean') s.chatEnabled = input.chatEnabled;
  if (input.chatMinViewers !== undefined && input.chatMinViewers !== '' && Number.isFinite(Number(input.chatMinViewers))) s.chatMinViewers = Math.min(100000, Math.max(0, Math.round(Number(input.chatMinViewers))));
  if (Number.isFinite(Number(input.chatMaxChannels))) s.chatMaxChannels = Math.min(300, Math.max(10, Math.round(Number(input.chatMaxChannels))));
  return s;
}

async function setStatus(patch) {
  const { status } = await chrome.storage.local.get('status');
  await chrome.storage.local.set({ status: { ...(status || {}), ...patch } });
}

async function schedule(settings) {
  await chrome.alarms.clear(ALARM);
  if (settings.running) chrome.alarms.create(ALARM, { periodInMinutes: settings.intervalMin, delayInMinutes: 0.1 });
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  });
  await Promise.all(workers);
  return out;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Zero accounts in the chat of a channel with 100+ viewers is a Twitch glitch, not a measurement:
// ask once more, and store null (unknown) if it is still empty.
async function chatCount(login) {
  const first = await getChatCount(login);
  if (first > 0) return { chat: first, retried: false };
  await sleep(1500);
  const second = await getChatCount(login);
  return { chat: second > 0 ? second : null, retried: true };
}

let scanning = false;
async function scan() {
  if (scanning) return;
  scanning = true;
  const started = Date.now();
  try {
    const settings = await getSettings();
    const langs = settings.languages ? settings.languages.split(',') : [];
    // One snapshot per scan; every channel carries its category (a stream is in one category)
    const channels = [];
    const perCategory = {};
    let languageNote = null;
    for (const category of settings.categories) {
      try {
        const top = await getTopStreams(category, settings.topN, langs);
        // Channels below the minimum are of no interest: no chat request, nothing stored
        const wanted = top.streams.filter(s => s.total >= (settings.minViewers || 0));
        let retried = 0;
        const rows = await mapLimit(wanted, 5, async s => {
          const r = await chatCount(s.login);
          if (r.retried) retried++;
          return { ...s, category: top.game, chat: r.chat, rank: top.streams.indexOf(s) + 1, chatAt: Date.now() };
        });
        const seen = new Set(channels.map(c => c.login));
        channels.push(...rows.filter(r => !seen.has(r.login)));
        const missing = rows.filter(c => c.chat === null).length;
        perCategory[top.game] = { channels: rows.length, skippedSmall: top.streams.length - wanted.length, available: top.available, missingChat: missing, retried, error: null };
        if (langs.length && !top.languageFilterApplied) languageNote = 'Twitch не отдал язык каналов - фильтр по языку не применён';
      } catch (e) {
        perCategory[category] = { channels: 0, skippedSmall: 0, available: 0, missingChat: 0, retried: 0, error: String(e && e.message || e) };
      }
    }
    // Chat activity of the interval that ends now, then the channels to read until the next scan
    if (settings.running && settings.chatEnabled) {
      const now = Date.now();
      for (const c of channels) {
        const st = chat.take(c.login, now);
        if (st) Object.assign(c, st);
      }
      const min = Number.isFinite(settings.chatMinViewers) ? settings.chatMinViewers : settings.minViewers;
      chat.setTargets(channels.filter(c => c.total >= min).sort((a, b) => b.total - a.total).slice(0, settings.chatMaxChannels).map(c => c.login), now);
    } else if (chat.enabled) chat.stop();
    if (channels.length) {
      await DB.put({ ts: started, category: Object.keys(perCategory).join(', '), channels });
      if (settings.retentionDays > 0) await DB.pruneOlderThan(Date.now() - settings.retentionDays * 86400000);
    }
    const errors = Object.entries(perCategory).flatMap(([name, c]) => [
      c.error ? `${name}: ${c.error}` : null,
      c.missingChat ? `${name}: нет числа чата у ${c.missingChat} из ${c.channels}` : null
    ]).filter(Boolean);
    await setStatus({
      lastScanAt: started,
      lastScanMs: Date.now() - started,
      lastError: errors.length ? errors.join('; ') : null,
      lastChannels: channels.length,
      perCategory,
      available: Object.values(perCategory).reduce((a, c) => a + (c.available || 0), 0),
      languageNote,
      variants: variants(),
      chat: chat.status(),
      snapshots: await DB.count()
    });
  } catch (e) {
    await setStatus({ lastErrorAt: Date.now(), lastError: String(e && e.message || e) });
  } finally {
    scanning = false;
  }
}

chrome.alarms.onAlarm.addListener(a => { if (a.name === ALARM) scan(); });
chrome.runtime.onStartup.addListener(async () => schedule(await getSettings()));
chrome.runtime.onInstalled.addListener(async () => schedule(await getSettings()));
chrome.action.onClicked.addListener(() => chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') }));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !msg || typeof msg.type !== 'string') return false;
  (async () => {
    let settings = await getSettings();
    switch (msg.type) {
      case 'getState': {
        const { status } = await chrome.storage.local.get('status');
        return { settings, status: { ...(status || {}), chat: chat.status() }, scanning };
      }
      case 'saveSettings':
        settings = sanitizeSettings(msg.settings || {}, settings);
        await chrome.storage.local.set({ settings });
        if (!settings.chatEnabled) chat.stop();
        await schedule(settings);
        return { settings };
      case 'start':
        settings.running = true;
        await chrome.storage.local.set({ settings });
        await schedule(settings);
        return { settings };
      case 'stop':
        settings.running = false;
        await chrome.storage.local.set({ settings });
        chat.stop();
        await schedule(settings);
        return { settings };
      case 'scanNow':
        await scan();
        return { ok: true };
      case 'clear':
        await DB.clear();
        await setStatus({ snapshots: 0 });
        return { ok: true };
      default:
        return { error: 'unknown message' };
    }
  })().then(sendResponse, e => sendResponse({ error: String(e && e.message || e) }));
  return true;
});
