// Twitch GQL client for the scanner. Uses the same public web Client-Id as the Twitch site.
// The exact GQL schema is not documented, so every request has several variants from the richest to
// the most basic; the first variant that works is remembered for the rest of the session.

const GQL_URL = 'https://gql.twitch.tv/gql';
const HEADERS = { 'Client-Id': 'kd1unb4b3q4t58fwlpcbzcbnm76a8fp', 'Content-Type': 'application/json' };
const LOGIN_RE = /^[a-z0-9_]{1,25}$/i;

let workingStreamsVariant = null;
let fullVariantFailedAt = 0;   // when the request with languages last failed
let workingChatVariant = null;

async function gql(body, { retries = 2 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(GQL_URL, { method: 'POST', headers: HEADERS, body: JSON.stringify(body), credentials: 'omit' });
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      const wait = Number(res.headers.get('Retry-After')) * 1000 || 2000 * Math.pow(2, attempt);
      await new Promise(r => setTimeout(r, Math.min(wait, 30000)));
      continue;
    }
    if (!res.ok) throw new Error(`GQL HTTP ${res.status}`);
    return res.json();
  }
}

const STREAM_FIELDS_FULL = 'id viewersCount createdAt broadcaster { id login displayName broadcastSettings { language title } }';
const STREAM_FIELDS_MIN = 'id viewersCount createdAt broadcaster { id login displayName }';

const STREAMS_VARIANTS = [
  { name: 'sorted+language', fields: STREAM_FIELDS_FULL, options: true },
  { name: 'unsorted+language', fields: STREAM_FIELDS_FULL, options: false },
  { name: 'sorted', fields: STREAM_FIELDS_MIN, options: true },
  { name: 'basic', fields: STREAM_FIELDS_MIN, options: false }
];

function streamsQuery(v) {
  const opts = v.options ? ', options: { sort: VIEWER_COUNT }' : '';
  return `query ScannerTopStreams($name: String!, $first: Int!) { game(name: $name) { id displayName streams(first: $first${opts}) { edges { node { ${v.fields} } } } } }`;
}

// Top streams of a category, sorted by viewers. Requests more than needed and sorts locally, so an
// ignored sort option or a language filter still leaves enough channels.
export async function getTopStreams(category, topN, languages = []) {
  // 0.6.0: one failed request used to switch the scanner to a variant without languages for the rest of
  // the session (79% of measurements 22-28.10 had no language); the richest variant is tried again
  // every 30 minutes
  let preferred = workingStreamsVariant;
  if (preferred && !preferred.fields.includes('language') && Date.now() - fullVariantFailedAt > 30 * 60000) preferred = null;
  const variants = preferred ? [preferred, ...STREAMS_VARIANTS.filter(v => v !== preferred)] : STREAMS_VARIANTS;
  let lastError = null;
  for (const v of variants) {
    try {
      const json = await gql({ query: streamsQuery(v), variables: { name: category, first: 100 } });
      if (json.errors && !json.data?.game) { lastError = new Error(json.errors.map(e => e.message).join('; ')); if (v.fields.includes('language')) fullVariantFailedAt = Date.now(); continue; }
      const game = json.data?.game;
      if (!game) throw new Error(`Категория "${category}" не найдена`);
      const edges = game.streams?.edges;
      if (!Array.isArray(edges)) { lastError = new Error('no streams in response'); continue; }
      workingStreamsVariant = v;
      const langs = languages.map(l => l.toLowerCase());
      let streams = edges.map(e => e?.node).filter(n => n && n.broadcaster && LOGIN_RE.test(n.broadcaster.login || '')).map(n => ({
        login: n.broadcaster.login.toLowerCase(),
        id: n.broadcaster.id,
        displayName: n.broadcaster.displayName || n.broadcaster.login,
        total: Number(n.viewersCount) || 0,
        startedAt: n.createdAt || null,
        lang: n.broadcaster.broadcastSettings?.language ? String(n.broadcaster.broadcastSettings.language).toLowerCase() : null,
        title: n.broadcaster.broadcastSettings?.title ? String(n.broadcaster.broadcastSettings.title).slice(0, 140) : null
      }));
      let languageFilterApplied = false;
      if (langs.length && streams.some(s => s.lang)) {
        streams = streams.filter(s => s.lang && langs.includes(s.lang));
        languageFilterApplied = true;
      }
      streams.sort((a, b) => b.total - a.total);
      return { game: game.displayName || category, streams: streams.slice(0, topN), variant: v.name, languageFilterApplied, available: edges.length };
    } catch (e) {
      lastError = e;
      if (v.fields.includes('language')) fullVariantFailedAt = Date.now();
      if (/не найдена/.test(e.message)) throw e;
    }
  }
  throw lastError || new Error('top streams request failed');
}

const CHAT_VARIANTS = [
  {
    name: 'raw',
    body: login => ({ query: 'query ScannerChatCount($login: String!) { user(login: $login) { channel { chatters { count } } } }', variables: { login } }),
    read: json => json?.data?.user?.channel?.chatters?.count
  },
  {
    name: 'CommunityTab',
    body: login => ([{ operationName: 'CommunityTab', variables: { login }, extensions: { persistedQuery: { version: 1, sha256Hash: '92168b4434c8f4d32df14510052131c3544b929723d5f8b69bb96c96207e483e' } } }]),
    read: json => (Array.isArray(json) ? json[0] : json)?.data?.user?.channel?.chatters?.count
  }
];

// Number of logged-in accounts in the channel's chat, or null when unknown
export async function getChatCount(login) {
  if (!LOGIN_RE.test(login)) return null;
  const variants = workingChatVariant ? [workingChatVariant, ...CHAT_VARIANTS.filter(v => v !== workingChatVariant)] : CHAT_VARIANTS;
  for (const v of variants) {
    try {
      const json = await gql(v.body(login));
      const count = v.read(json);
      if (Number.isFinite(count)) { workingChatVariant = v; return count; }
    } catch (e) {
      // try the next variant
    }
  }
  return null;
}

export function variants() {
  return { streams: workingStreamsVariant?.name || null, chat: workingChatVariant?.name || null };
}
