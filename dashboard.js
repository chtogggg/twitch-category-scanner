/* global Chart, ScannerDB, BotSigns */
(function () {
  const $ = id => document.getElementById(id);
  const hasRuntime = typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id;
  const send = msg => (hasRuntime ? chrome.runtime.sendMessage(msg) : Promise.resolve({}));
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

  const LEVELS = ['low', 'high', 'once', 'never', 'few'];
  const COLORS = { low: '#ff2d55', high: '#a72741', once: '#c8861a', never: '#0f9d91', few: 'rgba(107,107,118,0.45)' };
  const LEVEL_NAMES = { low: 'системно, подтверждено', high: 'системно, без подтверждения', once: 'разово', never: 'ни разу', few: 'мало стримов' };
  const SHORT_NAMES = { ...LEVEL_NAMES, low: 'подтверждено', high: 'системно' };
  const SIGN_NAMES = { chatOver: 'чат выше онлайна', apart: 'онлайн отдельно от чата', timer: 'чат по таймеру', dead: 'мёртвый чат', chatJump: 'чат скакнул без онлайна', blind: 'пишущие не идут за онлайном' };
  const fmtInt = n => (n === null || n === undefined ? '—' : Math.round(n).toLocaleString('ru-RU'));
  const fmt = (x, d) => (x === null || x === undefined ? '—' : x.toFixed(d).replace(/^-(0\.0*)$/, '$1'));
  const fmtShare = (a, b) => { const p = b ? 100 * a / b : 0; return p > 0 && p < 1 ? '<1%' : `${Math.round(p)}%`; };
  const fmtTime = ts => new Date(ts).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const plural = (n, one, few, many) => { const a = Math.abs(n) % 100, m = a % 10; return m === 1 && a !== 11 ? one : m >= 2 && m <= 4 && (a < 12 || a > 14) ? few : many; };
  const count = (n, one, few, many) => `${fmtInt(n)} ${plural(n, one, few, many)}`;

  const CAT_COLORS = ['#9147ff', '#00b5ad', '#e0c341', '#e05aa8', '#5b8cff'];
  const MAX_POINTS = 80000;   // the comet is thinned above this
  const ROWS = 50;           // rows of the channel table shown at once
  const state = { settings: null, status: {}, own: null, file: null, result: null, allCats: [], viewCats: null, selected: null, hiddenLevels: new Set(), rows: ROWS, showFew: false, cache: new Map() };
  try { const v = JSON.parse(localStorage.getItem('viewCats') || 'null'); if (Array.isArray(v)) state.viewCats = new Set(v); } catch (e) { /* storage unavailable */ }
  const charts = {};

  const colorOfCat = cat => CAT_COLORS[Math.max(0, state.allCats.indexOf(cat)) % CAT_COLORS.length];
  const shownCats = () => (state.result ? state.result.categories.filter(c => viewedCats().includes(c.cat)) : []);
  const allRows = () => shownCats().flatMap(c => c.channels);
  const findRow = key => allRows().find(c => c.key === key) || null;
  const officialSet = () => new Set(state.file ? state.file.official : (state.settings && state.settings.official) || []);
  const byLevel = (a, b) => (LEVELS.indexOf(a.status) - LEVELS.indexOf(b.status)) || (b.confirmed - a.confirmed) || (b.marked - a.marked) || ((b.online || 0) - (a.online || 0));

  // Measurements below this many viewers are not analysed and not drawn; they stay in the base
  function minViewers() {
    const v = $('s-analysisMin').value;
    return v !== '' && Number.isFinite(Number(v)) ? Number(v) : 500;
  }

  // ---------- settings / status ----------
  function fillSettings(s) {
    if (!s) return;
    $('s-category').value = (s.categories || (s.category ? [s.category] : [])).join(', ');
    $('s-topN').value = s.topN;
    $('s-minViewers').value = s.minViewers ?? 100;
    $('s-analysisMin').value = s.analysisMinViewers ?? 500;
    $('s-languages').value = s.languages;
    $('s-interval').value = s.intervalMin;
    $('s-official').value = (s.official || []).join(', ');
    $('s-chatEnabled').checked = s.chatEnabled !== false;
    $('s-chatMin').value = s.chatMinViewers ?? 100;
  }
  function readSettings() {
    return {
      categories: $('s-category').value.split(',').map(x => x.trim()).filter(Boolean),
      topN: $('s-topN').value,
      minViewers: $('s-minViewers').value,
      languages: $('s-languages').value,
      intervalMin: $('s-interval').value,
      official: $('s-official').value.split(/[\s,;]+/).filter(Boolean),
      chatEnabled: $('s-chatEnabled').checked,
      chatMinViewers: $('s-chatMin').value
    };
  }
  function renderStatus() {
    const el = $('status');
    el.textContent = '';
    const s = state.settings || {};
    const st = state.status || {};
    const add = (text, cls, href) => { const span = document.createElement(href ? 'a' : 'span'); span.textContent = text; if (cls) span.className = cls; if (href) { span.href = href; span.title = 'к панели «Активность чата»'; } el.appendChild(span); el.appendChild(document.createTextNode(' • ')); };
    if (!hasRuntime) add('просмотр без расширения');
    else add(s.running ? `сканирование включено, каждые ${s.intervalMin} мин` : 'сканирование выключено', s.running ? 'on' : null);
    if (st.lastScanAt) {
      const per = st.perCategory
        ? Object.entries(st.perCategory).map(([n, c]) => `${n}: ${c.channels} кан.${c.skippedSmall ? `, ${c.skippedSmall} мельче ${s.minViewers ?? 100} зрителей пропущено` : ''}`).join('; ')
        : `${st.lastChannels} каналов из ${st.available} живых`;
      add(`последний снимок ${fmtTime(st.lastScanAt)} (${per}, ${Math.round((st.lastScanMs || 0) / 100) / 10} с)`);
    }
    if (st.snapshots !== undefined) add(`снимков в базе: ${st.snapshots}`);
    if (st.lastError) add(`ошибка: ${st.lastError}`, 'err');
    if (st.languageNote) add(st.languageNote, 'err');
    if (st.variants && (st.variants.streams || st.variants.chat)) add(`запросы: ${st.variants.streams || '?'} / ${st.variants.chat || '?'}`);
    if (s.running && s.chatEnabled !== false && st.chat) {
      const c = st.chat;
      const quiet = c.joined && c.lastMessageAt && Date.now() - c.lastMessageAt > 5 * 60000;
      add(c.connections
        ? `чат: читается ${c.joined} из ${c.channels} каналов${c.pending ? `, ${c.pending} в очереди` : ''}${c.open < c.connections ? ', переподключение' : ''}, сообщений ${fmtInt(c.messages)}${c.refused ? `, ${c.refused} закрыты` : ''}${quiet ? ' — сообщений нет 5+ минут' : ''}`
        : 'чат: подключится со следующим снимком', quiet || (c.connections && !c.open) ? 'err' : 'chat', '#activity-panel');
    }
    if (el.lastChild) el.removeChild(el.lastChild);
    const cats = s.categories || (s.category ? [s.category] : []);
    $('cat-name').textContent = cats.length ? `— ${cats.join(', ')}` : '';
  }
  async function refreshState() {
    const r = await send({ type: 'getState' });
    if (r && r.settings) {
      const first = !state.settings;
      state.settings = r.settings;
      state.status = r.status || {};
      if (first) fillSettings(r.settings);
    }
    renderStatus();
  }

  // ---------- data ----------
  // The base is read page by page into typed columns (BotSigns.Base), so that a season of several GB of JSON fits
  // into the page. New scans are added to the columns, nothing is read twice.
  const nextFrame = () => new Promise(r => setTimeout(r, 0));
  async function loadOwn(from) {
    if (typeof ScannerDB === 'undefined' || typeof indexedDB === 'undefined') return new BotSigns.Base();
    if (!state.own || state.own.loadedFrom > (from ?? -Infinity)) { state.own = { base: new BotSigns.Base(), loadedFrom: from ?? -Infinity }; }
    const base = state.own.base;
    for (;;) {
      const page = await ScannerDB.page(base.last !== null ? base.last : from !== null ? from - 1 : null, 200);
      if (!page.length) return base;
      for (const s of page) base.add(s);
      if (base.snaps > 400) work(`Читаю базу: ${fmtInt(base.snaps)} снимков…`);
    }
  }
  const work = text => { $('work-note').textContent = text; };

  let running = false, again = false;
  // One run at a time; a request that comes meanwhile starts another run when this one ends
  async function refresh() {
    if (running) { again = true; return; }
    running = true;
    try {
      do {
        again = false;
        const period = Number($('v-period').value) * 60000;
        let base, from = null;
        if (state.file) { base = state.file.base; if (period && base.last !== null) from = base.last - period; }
        else { from = period ? Date.now() - period : null; base = await loadOwn(from); }
        const t0 = Date.now();
        state.base = base;
        state.result = await BotSigns.analyze(base, { minViewers: minViewers(), from }, {
          cache: state.cache,
          pause: async share => { if (Date.now() - t0 > 300) work(`Считаю признаки: ${Math.round(share * 100)}%`); await nextFrame(); }
        });
        state.allCats = state.result.categories.map(c => c.cat);
        if (state.selected && !findRow(state.selected)) state.selected = null;
        work('');
        render();
      } while (again);
    } catch (e) {
      work('');
      $('view-note').textContent = `Ошибка анализа: ${e.message}`;
      console.error(e);
    } finally { running = false; }
  }

  function viewedCats() {
    const cats = state.allCats.filter(c => !state.viewCats || state.viewCats.has(c));
    return cats.length ? cats : state.allCats;
  }
  function renderCategoryPicker() {
    const box = $('v-cats');
    box.textContent = '';
    const shown = new Set(viewedCats());
    for (const cat of state.allCats) {
      const label = el('label', 'chip'), check = el('input'), sw = el('span', 'swatch');
      check.type = 'checkbox'; check.checked = shown.has(cat); sw.style.background = colorOfCat(cat);
      label.append(check, sw, document.createTextNode(cat));
      check.addEventListener('change', () => {
        const next = new Set(viewedCats());
        if (check.checked) next.add(cat); else next.delete(cat);
        if (!next.size) { check.checked = true; return; }   // at least one category
        state.viewCats = next.size === state.allCats.length ? null : next;
        try { localStorage.setItem('viewCats', JSON.stringify(state.viewCats ? [...state.viewCats] : null)); } catch (e) { /* ignore */ }
        if (state.selected && !findRow(state.selected)) state.selected = null;
        render();
      });
      box.appendChild(label);
    }
    if (!state.allCats.length) box.textContent = 'данных пока нет';
  }

  // ---------- rendering ----------
  function render() {
    for (const e of document.querySelectorAll('.min-viewers')) e.textContent = fmtInt(minViewers());
    renderCategoryPicker();
    const some = allRows().length > 0;
    for (const e of document.querySelectorAll('[data-needs-data]')) e.hidden = !some;
    renderSummary();
    renderTable();
    renderDetail();
    renderQ();
    renderBeta();
    renderActivity();
    renderComet();
  }

  // Per category: a bar of its channels by status, and the streams of the lower and the upper bound
  function renderSummary() {
    const box = $('summary');
    box.textContent = '';
    const cats = shownCats();
    if (!cats.length) { box.appendChild(el('p', 'hint', 'Данных пока нет. Нажмите «Старт» или откройте файл выгрузки.')); return; }
    const legend = el('div', 'legend');
    for (const [k, name] of [['low', 'Системно, нижняя граница'], ['high', 'Системно, до верхней границы'], ['once', 'Разово'], ['never', 'Ни разу']]) {
      const item = el('span'), sw = el('i', `fill ${k}`); item.append(sw, document.createTextNode(name)); legend.appendChild(item);
    }
    box.appendChild(legend);
    for (const { cat, summary: s } of cats) {
      const row = el('div', 'sum-row'), name = el('div', 'sum-name', cat);
      name.style.borderLeftColor = colorOfCat(cat);
      name.appendChild(el('small', null, s.channels ? `${count(s.channels, 'канал', 'канала', 'каналов')}, ${count(s.streams, 'стрим', 'стрима', 'стримов')}` : 'мало данных'));
      const range = el('div', 'sum-range', s.channels ? (s.low === s.high ? fmtShare(s.low, s.channels) : `${fmtShare(s.low, s.channels).replace('%', '')}–${fmtShare(s.high, s.channels)}`) : '—');
      const bar = el('div', 'sum-bar');
      for (const [k, n, label] of [['low', s.low, fmtShare(s.low, s.channels)], ['high', s.high - s.low, `до ${fmtShare(s.high, s.channels)}`], ['once', s.once, fmtShare(s.once, s.channels)], ['never', s.never, fmtShare(s.never, s.channels)]]) {
        if (!n) continue;
        const part = el('div', `fill ${k}`);
        part.style.width = `${100 * n / s.channels}%`;
        part.title = `${label}: ${count(k === 'high' ? s.high : n, 'канал', 'канала', 'каналов')}`;
        if (n / s.channels >= 0.06) part.append(el('b', null, label), el('small', null, fmtInt(k === 'high' ? s.high : n)));
        bar.appendChild(part);
      }
      if (!s.channels) bar.appendChild(el('span', 'hint', `Ни у одного канала пока нет трёх стримов от двух часов. Каналов в базе: ${fmtInt(s.few)}.`));
      const streams = el('div', 'sum-streams', s.streams ? `стримы: ${fmtInt(s.streamsLow)}–${fmtInt(s.streamsHigh)} (${fmtShare(s.streamsLow, s.streams).replace('%', '')}–${fmtShare(s.streamsHigh, s.streams)})` : '');
      row.append(name, range, bar, streams);
      box.appendChild(row);
    }
    const b = state.base;
    if (b && b.snaps) box.appendChild(el('p', 'hint', `В базе ${count(b.snaps, 'снимок', 'снимка', 'снимков')}, ${fmtTime(Math.max(b.first, state.result.options.from ?? 0))} – ${fmtTime(b.last)}. Это оценка доверия к счётчикам, а не число ботов. Канал с двумя играми посчитан в каждой.`));
  }

  const markerLines = {
    id: 'markerLines',
    afterDatasetsDraw(chart, args, opts) {
      const { top, bottom } = chart.chartArea;
      const ctx = chart.ctx;
      (opts.lines || []).forEach((line, i) => {
        if (line.index === null || line.index === undefined) return;
        const x = chart.scales.x.getPixelForValue(line.index);
        ctx.save();
        ctx.strokeStyle = line.color; ctx.setLineDash(line.dash || [5, 4]); ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, bottom); ctx.stroke();
        ctx.fillStyle = line.color; ctx.font = '12px system-ui'; ctx.fillText(line.label, x + 4, top + 12 + i * 14);
        ctx.restore();
      });
    }
  };

  const baseOptions = () => ({
    responsive: true, maintainAspectRatio: false, animation: false,
    plugins: { legend: { labels: { color: '#adadb8', boxWidth: 12 } } },
    scales: {
      x: { ticks: { color: '#adadb8' }, grid: { color: 'rgba(173,173,184,0.08)' } },
      y: { ticks: { color: '#adadb8' }, grid: { color: 'rgba(173,173,184,0.08)' } }
    }
  });

  function selectChannel(key) {
    state.selected = state.selected === key ? null : key;
    renderDetail();
    if (state.selected) $('detail').scrollIntoView({ block: 'start', behavior: 'smooth' });
    renderTable();
  }

  function signText(c) {
    const parts = ['chatOver', 'apart', 'timer', 'dead'].filter(k => c.signs[k]).map(k => `${SIGN_NAMES[k]} (${c.signs[k]})`);
    const amp = ['chatJump', 'blind'].filter(k => c.signs[k]).map(k => `${SIGN_NAMES[k]} (${c.signs[k]})`);
    return parts.join(', ') + (parts.length && amp.length ? `; усилители: ${amp.join(', ')}` : '');
  }
  function verdict(c) {
    if (c.status === 'few' && !c.sample) return c.reruns === c.streams.length ? 'повтор трансляции, не судим' : 'стримов от двух часов пока нет';
    const n = count(c.sample, 'стрима', 'стримов', 'стримов');
    if (!c.marked) return `признаков нет ни в одном из ${n}`;
    return `признаки в ${fmtInt(c.marked)} из ${n}, подтверждены в ${fmtInt(c.confirmed)}: ${signText(c)}`;
  }

  function renderTable() {
    const t = $('t-channels');
    t.textContent = '';
    const cats = shownCats(), multi = cats.length > 1, official = officialSet();
    const cols = [['Вывод', 'l'], ['Канал', 'l'], ...(multi ? [['Категория', 'l']] : []), ['Язык', 'l'],
      ['Стримов', '', 'стримы от двух часов, без повторов'], ['С признаком', '', 'верхняя граница: хотя бы один сильный признак'], ['Подтверждено', '', 'нижняя граница: два сильных признака или один сильный с усилителем'],
      ['Чат выше онлайна', '', 'в чате больше аккаунтов, чем зрителей, больше чем на 10 и дольше 30 минут подряд; начало и конец стрима и время после резкого падения онлайна не в счёт'],
      ['Отдельно от чата', '', 'β ниже 0.3 или скачки онлайна от полутора раз, на которые чат не ответил'],
      ['Таймер', '', 'сообщения идут ровнее, чем бывает при независимых людях'], ['Мёртвый чат', '', 'в открытом чате сотни аккаунтов, и за час и больше почти ни одного сообщения'],
      ['Усилители', '', 'чат скакнул, а онлайн стоит, или пишущие не идут за онлайном; сами по себе не признак'],
      ['Онлайн', '', 'медиана'], ['Чат', '', 'медиана'], ['q', '', 'зрителей на один аккаунт в чате, медиана'], ['β', '', 'медиана по стримам'], ['Пишут из 100', '', 'за 30 минут, из 100 сидящих в чате']];
    const head = t.createTHead().insertRow();
    for (const [name, cls, title] of cols) { const th = el('th', cls, name); if (title) th.title = title; head.appendChild(th); }
    const all = allRows().sort(byLevel), judged = all.filter(c => c.inSample), few = all.length - judged.length;
    // a young base has no channel with three long streams yet: then everything there is, is shown
    const showFew = state.showFew || !judged.length;
    const list = showFew ? all : judged, rows = list.slice(0, state.rows);
    const sel = state.selected && !rows.some(c => c.key === state.selected) ? all.find(c => c.key === state.selected) : null;
    if (sel) rows.unshift(sel);
    const body = t.createTBody();
    for (const c of rows) {
      const tr = body.insertRow();
      tr.className = 'row' + (state.selected === c.key ? ' sel' : '');
      tr.addEventListener('click', () => selectChannel(c.key));
      const cell = (text, cls, title) => { const td = tr.insertCell(); td.textContent = text; if (cls) td.className = cls; if (title) td.title = title; return td; };
      const st = cell('', 'l status'); st.append(el('span', `lvl ${c.status}`), document.createTextNode(SHORT_NAMES[c.status])); st.title = verdict(c);
      const name = cell(c.name, 'l');
      if (official.has(c.login)) name.appendChild(el('span', 'tag', 'офиц.'));
      if (multi) cell(c.category, 'l cat');
      cell(c.lang || '—', 'l');
      const num = (n, cls) => cell(n ? fmtInt(n) : '·', n ? cls : 'zero');
      num(c.sample); num(c.marked, 'hit'); num(c.confirmed, 'hit strong');
      num(c.signs.chatOver); num(c.signs.apart).title = `β ниже 0.3: ${c.signs.beta}, скачки без чата: ${c.signs.jumps}`; num(c.signs.timer); num(c.signs.dead);
      num(c.signs.chatJump + c.signs.blind).title = `чат скакнул без онлайна: ${c.signs.chatJump}, пишущие не идут за онлайном: ${c.signs.blind}`;
      cell(fmtInt(c.online)); cell(fmtInt(c.chat)); cell(fmt(c.q, 2)); cell(fmt(c.beta, 2)); cell(fmt(c.writers30, 1));
    }
    const left = list.length - Math.min(list.length, state.rows);
    $('b-more').hidden = !left; $('b-more').textContent = `Показать ещё ${fmtInt(Math.min(left, ROWS))} из ${fmtInt(left)}`;
    $('b-few').hidden = !few || !judged.length;
    $('b-few').textContent = state.showFew ? 'Скрыть каналы, где стримов мало' : `Показать каналы, где меньше трёх длинных стримов (${fmtInt(few)})`;
  }

  // ---------- one channel ----------
  function renderDetail() {
    const c = state.selected ? findRow(state.selected) : null;
    $('detail').hidden = !c;
    if (!c) return;
    $('detail-title').textContent = `${c.name} (${c.category})`;
    const v = $('detail-verdict');
    v.className = `detail-verdict ${c.status}`;
    v.textContent = `${LEVEL_NAMES[c.status][0].toUpperCase()}${LEVEL_NAMES[c.status].slice(1)}: ${verdict(c)}.`;
    // all readings from the threshold up, a gap between streams
    const r = state.base.by, at = state.base.at, min = minViewers(), rows = [];
    for (const s of c.streams) {
      if (rows.length) rows.push({ ts: rows[rows.length - 1].ts + 60000, total: null, chat: null, cover: 0 });
      for (let k = at[s.i]; k < at[s.i + 1]; k++) {
        if (r.total[k] < min) continue;
        rows.push({ ts: r.ts[k], total: r.total[k], chat: r.chat[k] || null, cover: r.cover[k], listen: r.listen[k], msgs: r.msgs[k], a10: r.a10[k], a30: r.a30[k], raid: r.raid[k] });
      }
    }
    const inside = parts => { const p = parts.slice().sort((a, b) => a[0] - b[0]); let k = 0; return ts => { while (k < p.length && p[k][1] < ts) k++; return k < p.length && p[k][0] <= ts; }; };
    const labels = rows.map(p => fmtTime(p.ts));
    const datasets = [
      { label: 'Общий онлайн', data: rows.map(p => p.total), borderColor: '#efeff1', borderWidth: 1.5, pointRadius: 0 },
      { label: 'В чате', data: rows.map(p => p.chat), borderColor: '#9147ff', backgroundColor: 'rgba(145,71,255,0.12)', fill: true, borderWidth: 1.5, pointRadius: 0 }
    ];
    const over = c.streams.flatMap(s => (s.over ? s.over.parts : [])), quiet = c.streams.flatMap(s => (s.jumps ? s.jumps.moves : []));
    if (over.length) { const f = inside(over); datasets.push({ label: 'Чат выше онлайна', data: rows.map(p => (f(p.ts) ? p.chat : null)), borderColor: '#ff9f1c', borderWidth: 3, pointRadius: 0, order: -1 }); }
    if (quiet.length) { const f = inside(quiet); datasets.push({ label: `Скачки без ответа чата (${quiet.length})`, data: rows.map(p => (f(p.ts) ? p.total : null)), borderColor: '#ff2d55', borderWidth: 3, pointRadius: 0, order: -2 }); }
    if (rows.some(p => p.raid)) datasets.push({ label: `Рейды (${rows.filter(p => p.raid).length})`, data: rows.map(p => (p.raid ? p.total : null)), showLine: false, pointStyle: 'triangle', rotation: 180, pointRadius: 7, pointHoverRadius: 9, borderColor: '#00c878', backgroundColor: '#00c878' });
    const opts = baseOptions();
    opts.interaction = { mode: 'index', intersect: false };
    opts.plugins.legend.labels.sort = (a, b) => a.datasetIndex - b.datasetIndex;   // `order` above is for drawing only
    if (charts.detail) charts.detail.destroy();
    charts.detail = new Chart($('c-detail'), { type: 'line', data: { labels, datasets }, options: opts });
    renderDetailChat(rows, labels);
    renderStreams(c);
    setZoomRows(c.key, rows);
  }

  function renderStreams(c) {
    const t = $('t-streams');
    t.textContent = '';
    const head = t.createTHead().insertRow();
    for (const [name, cls, title] of [['', 'l'], ['Начало', 'l'], ['Часов', '', 'под наблюдением при онлайне от порога'], ['Онлайн', ''], ['Чат', ''], ['q', ''], ['β', ''], ['Пишут из 100', ''], ['Что нашлось', 'l']]) { const th = el('th', cls, name); if (title) th.title = title; head.appendChild(th); }
    const body = t.createTBody();
    for (const s of c.streams.slice().reverse()) {
      const tr = body.insertRow(); tr.className = 'row';
      const cell = (text, cls) => { const td = tr.insertCell(); td.textContent = text; if (cls) td.className = cls; return td; };
      const level = !s.sample ? 'few' : s.level === 2 ? 'low' : s.level === 1 ? 'high' : 'never';
      cell('', 'l').appendChild(el('span', `lvl ${level}`));
      cell(fmtTime(s.start), 'l'); cell(fmt(s.minutes / 60, 1)); cell(fmtInt(s.online)); cell(fmtInt(s.chat)); cell(fmt(s.q, 2)); cell(fmt(s.beta, 2)); cell(fmt(s.writers30, 1));
      const found = [];
      if (s.signs.chatOver) found.push(`чат выше онлайна ${fmt(s.over.minutes / 60, 1)} ч подряд`);
      if (s.signs.jumps) found.push(s.jumps.silent ? `скачки без ответа чата: ${s.jumps.silent} из ${s.jumps.big}` : 'частые мелкие скачки без ответа чата');
      if (s.signs.beta) found.push('низкая β');
      if (s.signs.timer) found.push('сообщения по таймеру');
      if (s.signs.dead) found.push(`${count(s.dead.msgs, 'сообщение', 'сообщения', 'сообщений')} за ${fmt(s.dead.hours, 1)} ч`);
      if (s.level) for (const k of ['chatJump', 'blind']) if (s.signs[k]) found.push(SIGN_NAMES[k]);
      cell(s.rerun ? 'повтор, не судим' : !s.sample ? `коротко или мало замеров${found.length ? `: ${found.join(', ')}` : ''}` : found.join(', ') || '—', 'l wrap');
      tr.addEventListener('click', () => { setRange(state.base.by.ts[state.base.at[s.i]], state.base.by.ts[state.base.at[s.i + 1] - 1]); $('zoom-bar').scrollIntoView({ block: 'start', behavior: 'smooth' }); });
    }
  }

  // ---------- period of the channel's time charts ----------
  // The three time charts of a channel (online, writers, messages) share one window: buttons for the
  // last 6 h / 24 h / 3 / 7 days, arrows to move it, a selection with the mouse, Ctrl + wheel to zoom
  // around the cursor, a double click for the whole period. The window is kept while the same channel is
  // open and the page refreshes after a scan.
  const zoom = { key: null, rows: [], range: null };
  const timeCharts = () => [charts.detail, charts.detailWriters, charts.detailMsgs].filter(Boolean);
  function setZoomRows(key, rows) {
    if (zoom.key !== key) zoom.range = null;
    zoom.key = key; zoom.rows = rows;
    applyZoom();
  }
  function zoomIndexes() {
    const r = zoom.rows, n = r.length;
    if (!n) return null;
    if (!zoom.range) return [0, n - 1];
    let a = r.findIndex(p => p.ts >= zoom.range[0]);
    let b = n - 1; while (b > 0 && r[b].ts > zoom.range[1]) b--;
    if (a < 0) a = n - 1;
    if (b - a < 2) { const mid = Math.round((a + b) / 2); a = Math.max(0, mid - 1); b = Math.min(n - 1, mid + 1); }
    return [a, b];
  }
  function applyZoom() {
    const ix = zoomIndexes();
    for (const ch of timeCharts()) {
      ch.options.scales.x.min = ix ? ix[0] : undefined;
      ch.options.scales.x.max = ix ? ix[1] : undefined;
      ch.update('none');
    }
    const r = zoom.rows;
    $('zoom-range').textContent = ix ? `${fmtTime(r[ix[0]].ts)} — ${fmtTime(r[ix[1]].ts)}` : '';
    const span = zoom.range ? zoom.range[1] - zoom.range[0] : null;
    for (const b of document.querySelectorAll('#zoom-bar button[data-h]')) {
      const h = Number(b.dataset.h);
      b.classList.toggle('active', h ? span !== null && Math.abs(span - h * 3600000) < 60000 : !zoom.range);
    }
  }
  function setRange(from, to) {
    const r = zoom.rows;
    if (!r.length) return;
    const first = r[0].ts, last = r[r.length - 1].ts;
    if (to - from >= last - first) { zoom.range = null; applyZoom(); return; }
    // keep the window inside the data
    if (from < first) { to += first - from; from = first; }
    if (to > last) { from -= to - last; to = last; }
    zoom.range = [from, to];
    applyZoom();
  }
  function tsAtPixel(chart, x) {
    const i = Math.round(chart.scales.x.getValueForPixel(x));
    const r = zoom.rows;
    return r[Math.max(0, Math.min(r.length - 1, i))].ts;
  }
  function initZoom() {
    $('zoom-bar').addEventListener('click', e => {
      const b = e.target.closest('button');
      if (!b || !zoom.rows.length) return;
      const r = zoom.rows, last = r[r.length - 1].ts;
      if (b.dataset.h !== undefined) {
        const h = Number(b.dataset.h);
        if (!h) { zoom.range = null; applyZoom(); return; }
        // the new window ends where the current one ends (the latest data when nothing is selected)
        const end = zoom.range ? zoom.range[1] : last;
        setRange(end - h * 3600000, end);
      } else if (zoom.range && (b.id === 'z-back' || b.id === 'z-fwd')) {
        const step = (zoom.range[1] - zoom.range[0]) / 2 * (b.id === 'z-back' ? -1 : 1);
        setRange(zoom.range[0] + step, zoom.range[1] + step);
      }
    });
    for (const id of ['c-detail', 'c-detail-writers', 'c-detail-msgs']) {
      const canvas = $(id);
      canvas.classList.add('zoomable');
      const chartOf = () => ({ 'c-detail': charts.detail, 'c-detail-writers': charts.detailWriters, 'c-detail-msgs': charts.detailMsgs })[id];
      let x0 = null, sel = null;
      const pos = e => e.clientX - canvas.getBoundingClientRect().left;
      canvas.addEventListener('mousedown', e => {
        if (e.button !== 0 || !chartOf()) return;
        x0 = pos(e);
        sel = document.createElement('div'); sel.className = 'zoom-sel'; sel.style.left = `${x0}px`; sel.style.width = '0px';
        canvas.parentElement.appendChild(sel);
      });
      window.addEventListener('mousemove', e => {
        if (x0 === null || !sel) return;
        const x = Math.max(0, Math.min(canvas.clientWidth, pos(e)));
        sel.style.left = `${Math.min(x, x0)}px`; sel.style.width = `${Math.abs(x - x0)}px`;
      });
      window.addEventListener('mouseup', e => {
        if (x0 === null) return;
        const x = Math.max(0, Math.min(canvas.clientWidth, pos(e))), chart = chartOf();
        if (sel) sel.remove();
        sel = null;
        const from = x0; x0 = null;
        if (!chart || Math.abs(x - from) < 6) return;   // a click, not a selection
        const a = tsAtPixel(chart, Math.min(x, from)), b = tsAtPixel(chart, Math.max(x, from));
        if (b > a) setRange(a, b);
      });
      canvas.addEventListener('dblclick', () => { zoom.range = null; applyZoom(); });
      canvas.addEventListener('wheel', e => {
        const chart = chartOf();
        if (!e.ctrlKey || !chart || !zoom.rows.length) return;
        e.preventDefault();
        const r = zoom.rows;
        const cur = zoom.range || [r[0].ts, r[r.length - 1].ts];
        const at = tsAtPixel(chart, pos(e));
        const k = e.deltaY > 0 ? 1.25 : 0.8;
        const from = at - (at - cur[0]) * k, to = at + (cur[1] - at) * k;
        if (to - from < 20 * 60000) return;   // not narrower than 20 minutes
        setRange(from, to);
      }, { passive: false });
    }
  }

  // Accounts in the chat against the authors of 10 and 30 minutes (log scale: they differ tenfold), messages per minute
  function renderDetailChat(rows, labels) {
    const has = rows.some(p => p.cover);
    $('detail-chat').hidden = !has;
    for (const k of ['detailWriters', 'detailMsgs']) if (charts[k]) { charts[k].destroy(); charts[k] = null; }
    if (!has) return;
    const ow = baseOptions();
    ow.interaction = { mode: 'index', intersect: false };
    ow.scales.y = { type: 'logarithmic', ticks: { color: '#adadb8', callback: logTick }, grid: { color: 'rgba(173,173,184,0.08)' } };
    const pos = v => (v > 0 ? v : null);
    charts.detailWriters = new Chart($('c-detail-writers'), { type: 'line', data: { labels, datasets: [
      { label: 'В чате', data: rows.map(p => (p.cover ? pos(p.chat) : null)), borderColor: '#9147ff', borderWidth: 1.5, pointRadius: 0 },
      { label: 'Авторов за 30 мин', data: rows.map(p => (p.cover && p.listen >= 1800 ? pos(p.a30) : null)), borderColor: '#efeff1', borderWidth: 1.5, pointRadius: 0 },
      { label: 'Авторов за 10 мин', data: rows.map(p => (p.cover && p.listen >= 600 ? pos(p.a10) : null)), borderColor: '#ff9f1c', borderWidth: 1.5, pointRadius: 0 }
    ] }, options: ow });
    const om = baseOptions();
    om.interaction = { mode: 'index', intersect: false };
    om.plugins.legend.display = false;
    charts.detailMsgs = new Chart($('c-detail-msgs'), { type: 'line', data: { labels, datasets: [
      { label: 'Сообщений в минуту', data: rows.map(p => (p.cover ? Math.round(p.msgs / (p.cover / 60) * 10) / 10 : null)), borderColor: '#3fa9f5', borderWidth: 1.5, pointRadius: 0 }
    ] }, options: om });
  }

  // ---------- distributions, a chart per category ----------
  // log axes: label only 1, 2, 5 x 10^n
  const logTick = v => { const m = v / Math.pow(10, Math.floor(Math.log10(v) + 1e-9)); return [1, 2, 5].some(x => Math.abs(m - x) < 1e-6) ? fmtInt(v) : ''; };
  function chartGrid(boxId, key, draw) {
    const box = $(boxId);
    (charts[key] || []).forEach(ch => ch.destroy());
    charts[key] = [];
    box.textContent = '';
    for (const c of shownCats()) {
      const d = draw(c);
      if (!d) continue;
      const wrap = el('div'), holder = el('div', 'chart'), canvas = el('canvas');
      holder.appendChild(canvas); wrap.append(el('h3', null, c.cat), el('p', 'sub', d.sub), holder); box.appendChild(wrap);
      const opts = baseOptions();
      opts.scales.x.title = { display: true, text: d.x, color: '#adadb8' };
      opts.scales.x.ticks.callback = function (value) { return d.label(value); };
      if (d.ticks) { opts.scales.x.ticks.autoSkip = true; opts.scales.x.ticks.maxTicksLimit = d.ticks; }
      opts.scales.y.title = { display: true, text: d.y, color: '#adadb8' };
      opts.plugins.legend.display = false;
      opts.plugins.markerLines = { lines: d.lines || [] };
      opts.plugins.tooltip = { callbacks: { title: items => (items.length ? d.label(items[0].dataIndex) : ''), label: x => `${x.parsed.y.toFixed(1)}%` } };
      charts[key].push(new Chart(canvas, { type: 'bar', data: { labels: d.data.map((_, i) => String(i)), datasets: [{ data: d.data, backgroundColor: colorOfCat(c.cat) + '99', barPercentage: 1, categoryPercentage: 1 }] }, options: opts, plugins: [markerLines] }));
    }
    return charts[key].length;
  }
  function renderQ() {
    const W = 0.04, N = 50, idx = q => Math.min(N - 1, Math.max(0, Math.floor((Math.log10(q) + 1) / W + 1e-9)));
    const r = state.base.by, at = state.base.at, min = minViewers();
    chartGrid('q-charts', 'q', ({ channels }) => {
      const sum = new Float64Array(N); let n = 0, below = 0;
      for (const c of channels) {
        const h = new Float64Array(N); let k = 0, b = 0;
        for (const s of c.streams) for (let p = at[s.i]; p < at[s.i + 1]; p++) if (r.total[p] >= min && r.chat[p] > 0) { const q = r.total[p] / r.chat[p]; h[idx(q)]++; k++; if (q < 1) b++; }
        if (k < 10) continue;
        n++; below += b / k; for (let i = 0; i < N; i++) sum[i] += h[i] / k;
      }
      if (!n) return null;
      const med = BotSigns.median(channels.map(c => c.q).filter(v => v !== null));
      return { data: Array.from(sum, v => 100 * v / n), sub: `${count(n, 'канал', 'канала', 'каналов')} · медиана ${med.toFixed(2)} · q<1 в ${Math.round(100 * below / n)}% замеров`, x: 'зрителей на один аккаунт в чате', y: '% замеров', ticks: 13,
        label: i => (i === 0 ? '≤0.1' : i === N - 1 ? '≥10' : Math.pow(10, -1 + (i + 0.5) * W).toFixed(2)), lines: [{ index: 24.5, color: '#3fa9f5', dash: [2, 3], label: 'q = 1' }] };
    });
  }
  function renderBeta() {
    const LO = -0.5, W = 0.05, N = 60, idx = b => Math.min(N - 1, Math.max(0, Math.floor((b - LO) / W + 1e-9)));
    chartGrid('beta-charts', 'beta', ({ channels }) => {
      const v = channels.filter(c => c.inSample || !channels.some(x => x.inSample)).map(c => c.beta).filter(b => b !== null);
      if (!v.length) return null;
      const h = new Array(N).fill(0);
      for (const b of v) h[idx(b)]++;
      return { data: h.map(x => 100 * x / v.length), sub: `${count(v.length, 'канал', 'канала', 'каналов')} · медиана ${BotSigns.median(v).toFixed(2)} · ниже 0.3 у ${fmtShare(v.filter(b => b < 0.3).length, v.length)}`, x: 'β канала', y: '% каналов', ticks: 13,
        label: i => (i === 0 ? `≤${LO}` : i === N - 1 ? '≥2.5' : (LO + (i + 0.5) * W).toFixed(2)), lines: [{ index: (0.3 - LO) / W - 0.5, color: '#ff2d55', label: 'β = 0.3' }] };
    });
  }
  function renderActivity() {
    const E = [0, 0.5, 1, 2, 3, 5, 7, 10, 15, 20, 30, 50, 100, Infinity];
    const drawn = chartGrid('activity-charts', 'activity', ({ channels }) => {
      const v = channels.map(c => c.writers30).filter(x => x !== null);
      if (!v.length) return null;
      const h = new Array(E.length - 1).fill(0);
      for (const x of v) { let i = 0; while (i < E.length - 2 && x >= E[i + 1]) i++; h[i]++; }
      return { data: h.map(x => 100 * x / v.length), sub: `${count(v.length, 'канал', 'канала', 'каналов')} · медиана: пишут ${BotSigns.median(v).toFixed(1)} из 100`, x: 'авторов за 30 минут на 100 аккаунтов в чате', y: '% каналов', label: i => (i === E.length - 2 ? `≥${E[i]}` : `${E[i]}–${E[i + 1]}`) };
    });
    const s = state.settings || {};
    let note = '';
    if (!drawn && allRows().length) note = state.file ? 'В открытом файле нет чтения чатов.' : s.chatEnabled === false ? 'Чтение чата выключено: поставьте галочку «Читать чат» и нажмите «Сохранить».' : 'Пока нечего показать: чат нужно читать 30 минут подряд. Что он читается, видно в строке статуса вверху.';
    $('activity-note').textContent = note;
  }

  function renderComet() {
    const r = state.base.by, at = state.base.at, min = minViewers(), rows = allRows();
    let total = 0, lo = Infinity, hi = 0;
    for (const c of rows) for (const s of c.streams) total += s.readings;
    const step = Math.max(1, Math.ceil(total / MAX_POINTS)), sets = Object.fromEntries(LEVELS.map(k => [k, []]));
    let n = 0;
    for (const c of rows) for (const s of c.streams) for (let p = at[s.i]; p < at[s.i + 1]; p++) {
      if (r.total[p] < min || !(r.chat[p] > 0) || n++ % step) continue;
      sets[c.status].push({ x: r.total[p], y: r.chat[p], ts: r.ts[p], c });
      if (r.total[p] < lo) lo = r.total[p];
      if (r.total[p] > hi) hi = r.total[p];
    }
    const datasets = LEVELS.slice().reverse().filter(k => sets[k].length).map(k => ({ type: 'scatter', label: `${LEVEL_NAMES[k]} (${fmtInt(rows.filter(c => c.status === k).length)})`, level: k, data: sets[k], backgroundColor: COLORS[k], borderColor: COLORS[k], pointRadius: k === 'few' ? 1.3 : 1.8, pointHoverRadius: 5, hidden: state.hiddenLevels.has(k) }));
    if (hi) datasets.push({ type: 'line', label: 'чат = онлайн', data: [{ x: lo / 1.2, y: lo / 1.2 }, { x: hi * 1.2, y: hi * 1.2 }], borderColor: '#3fa9f5', borderDash: [2, 3], borderWidth: 1.5, pointRadius: 0 });
    const opts = baseOptions();
    const axis = text => ({ type: 'logarithmic', title: { display: true, text, color: '#adadb8' }, ticks: { color: '#adadb8', callback: logTick, autoSkip: false, maxRotation: 0 }, grid: { color: 'rgba(173,173,184,0.08)' } });
    opts.scales = { x: axis('общий онлайн'), y: axis('в чате') };
    opts.plugins.legend.onClick = (evt, item, legend) => {
      const chart = legend.chart, d = chart.data.datasets[item.datasetIndex], hide = chart.isDatasetVisible(item.datasetIndex);
      if (d.level) { if (hide) state.hiddenLevels.add(d.level); else state.hiddenLevels.delete(d.level); }
      chart.setDatasetVisibility(item.datasetIndex, !hide); chart.update();
    };
    opts.plugins.tooltip = { callbacks: { label: x => { const p = x.raw; return p.c ? `${p.c.name} (${p.c.category}): онлайн ${fmtInt(p.x)}, чат ${fmtInt(p.y)}, q ${(p.x / p.y).toFixed(2)}, ${fmtTime(p.ts)}` : 'чат = онлайн'; } } };
    opts.onClick = (evt, items) => { const p = items.length && charts.comet.data.datasets[items[0].datasetIndex].data[items[0].index]; if (p && p.c && p.c.key !== state.selected) setTimeout(() => selectChannel(p.c.key), 0); };
    if (charts.comet) charts.comet.destroy();
    charts.comet = new Chart($('c-comet'), { type: 'scatter', data: { datasets }, options: opts });
    $('comet-thin').textContent = step > 1 ? `Точек ${fmtInt(total)}, показана каждая ${step}-я.` : '';
  }

  // ---------- export / import ----------
  // An export is written piece by piece straight into a file the user picks (File System Access API): a base of
  // several GB fits neither in one string nor in the page's memory. JSON is gzipped. Without the file picker the
  // export is downloaded in parts of up to PART_CHARS, each part a complete export of its own.
  const PART_CHARS = 256 * 1024 * 1024;
  const EXPORT_BATCH = 200;
  const CSV_HEAD = 'timestamp,category,rank,login,total_viewers,chat_count,language,started_at,chat_read_sec,messages,authors,authors_10min,authors_30min,raids,raid_viewers';
  const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  function download(name, parts, type) {
    const url = URL.createObjectURL(new Blob(parts, { type }));
    const a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  function csvRow(s, c) {
    return [new Date(s.ts).toISOString(), JSON.stringify((c.category || s.category)), c.rank ?? '', c.login, c.total ?? '', c.chat ?? '', c.lang ?? '', c.startedAt ?? '',
      c.chatCover ?? '', c.chatCover ? c.msgs ?? 0 : '', c.chatCover ? c.authors ?? 0 : '', c.chatCover ? c.authors10 ?? 0 : '', c.chatCover ? c.authors30 ?? 0 : '', c.raids ?? '', c.raidViewers ?? ''].join(',');
  }
  // Start of the export period from the date field (local midnight); null — the whole base
  function exportFrom() {
    const v = $('v-export-from') ? $('v-export-from').value : '';
    const t = v ? new Date(v + 'T00:00:00').getTime() : NaN;
    return Number.isFinite(t) ? t : null;
  }
  // Snapshots of the scanner's own base in batches, oldest first
  async function* snapshotBatches(from) {
    let after = from != null ? from - 1 : null;
    for (;;) {
      const batch = await ScannerDB.page(after, EXPORT_BATCH);
      if (!batch.length) return;
      yield batch;
      after = batch[batch.length - 1].ts;
    }
  }
  // Where the export goes. head and tail open and close every file, sep goes between records.
  // Returns null when the user closed the save dialog.
  async function openSink({ name, mime, gzip, head, sep, tail }) {
    const enc = new TextEncoder();
    if (window.showSaveFilePicker) {
      let handle;
      try {
        const ext = gzip ? '.gz' : name.slice(name.lastIndexOf('.'));
        handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: gzip ? 'JSON, сжатый gzip' : 'CSV', accept: { [gzip ? 'application/gzip' : mime]: [ext] } }] });
      } catch (e) {
        if (e && e.name === 'AbortError') return null;
        throw e;
      }
      const file = await handle.createWritable();
      let piped = null, stream = file;
      if (gzip) { const cs = new CompressionStream('gzip'); piped = cs.readable.pipeTo(file); stream = cs.writable; }
      const writer = stream.getWriter();
      const put = text => writer.write(enc.encode(text));
      let first = true;
      await put(head);
      return {
        files: [handle.name || name],
        async add(chunk) { await put((first ? '' : sep) + chunk); first = false; },
        async finish() { await put(tail); await writer.close(); if (piped) await piped; },
        async abort(err) { try { await writer.abort(err); } catch (e) { /* already closed */ } }
      };
    }
    // no file picker: downloads in parts, each a complete export; the first part keeps the plain name
    const files = [];
    const dot = name.endsWith('.json.gz') ? name.length - 8 : name.lastIndexOf('.');
    const base = name.slice(0, dot), ext = name.slice(dot);
    let parts = [], size = 0;
    const flush = async () => {
      parts.push(tail);
      let blob = new Blob(parts, { type: mime });
      if (gzip) blob = await new Response(blob.stream().pipeThrough(new CompressionStream('gzip'))).blob();
      const fname = files.length ? `${base}-part${files.length + 1}${ext}` : name;
      download(fname, [blob], gzip ? 'application/gzip' : mime);
      files.push(fname);
      parts = []; size = 0;
    };
    return {
      files,
      async add(chunk) {
        if (!parts.length) parts.push(head);
        else parts.push(sep);
        parts.push(chunk); size += chunk.length;
        if (size >= (window.__exportPartChars || PART_CHARS)) await flush();     // the hook is for test/export.js
      },
      async finish() { if (parts.length || !files.length) { if (!parts.length) parts.push(head); await flush(); } },
      async abort() { parts = []; }
    };
  }
  let exporting = false;
  async function runExport(kind) {
    if (exporting) return;
    const json = kind === 'json';
    const from = exportFrom();
    const name = `category-scan-${stamp()}${json ? '.json.gz' : '.csv'}`;
    const head = json
      ? JSON.stringify({ type: 'category_scan', version: 1, exportedAt: new Date().toISOString(), official: state.settings?.official || [] }).slice(0, -1) + ',"snapshots":[\n'
      : CSV_HEAD + '\n';
    const note = $('export-note');
    let sink;
    try {
      // the dialog comes first: the browser opens it only right after the click
      sink = await openSink({ name, mime: json ? 'application/json' : 'text/csv', gzip: json, head, sep: json ? ',\n' : '\n', tail: json ? '\n]}\n' : '\n' });
    } catch (err) {
      note.textContent = `Не удалось начать выгрузку: ${err.message}`;
      return;
    }
    if (!sink) return;
    exporting = true;
    $('b-export-json').disabled = $('b-export-csv').disabled = true;
    let snaps = 0, rows = 0;
    try {
      for await (const batch of snapshotBatches(from)) {
        const recs = json ? batch.map(s => JSON.stringify(s)) : batch.flatMap(s => (s.channels || []).map(c => csvRow(s, c)));
        snaps += batch.length; rows += recs.length;
        if (recs.length) await sink.add(recs.join(json ? ',\n' : '\n'));
        note.textContent = `Выгрузка: ${snaps} снимков…`;
      }
      await sink.finish();
      note.textContent = `Выгружено ${snaps} снимков${json ? '' : `, ${rows} строк`}${from != null ? ` с ${$('v-export-from').value}` : ''}: ${sink.files.join(', ')}.`;
    } catch (err) {
      await sink.abort(err);
      note.textContent = `Выгрузка прервалась: ${err.message}`;
    } finally {
      exporting = false;
      $('b-export-json').disabled = $('b-export-csv').disabled = false;
    }
  }
  // ---------- import ----------
  const LOGIN = /^[a-z0-9_]{1,25}$/;
  const NUMBERS = ['total', 'chat', 'rank', 'chatCover', 'listenSec', 'msgs', 'authors', 'authors10', 'authors30', 'raids', 'raidViewers'];
  // Only known fields of the expected type get in
  function cleanSnapshot(s) {
    if (!s || !Number.isFinite(s.ts) || !Array.isArray(s.channels)) return null;
    const text = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);
    return { ts: s.ts, category: text(s.category, 100) || '', channels: s.channels.filter(c => c && LOGIN.test(String(c.login || '').toLowerCase())).map(c => {
      const o = { login: String(c.login).toLowerCase(), displayName: text(c.displayName, 40), category: text(c.category, 100), lang: text(c.lang, 5), title: text(c.title, 140), startedAt: text(c.startedAt, 30), chatModes: typeof c.chatModes === 'string' && /^[a-z0-9,-]{1,80}$/.test(c.chatModes) ? c.chatModes : null };
      for (const k of NUMBERS) o[k] = Number.isFinite(c[k]) && c[k] >= 0 ? c[k] : null;
      return o;
    }) };
  }
  // Reads an export, plain or gzipped, snapshot by snapshot (a line each) straight into the columns: the text of the
  // file is never held as a whole. The one-line files of versions before 0.6.1 are parsed at once.
  async function readFile(file, onProgress) {
    const base = new BotSigns.Base(), magic = new Uint8Array(await file.slice(0, 2).arrayBuffer());
    let read = 0, head = null, whole = null, tail = '', shown = 0;
    const meter = new TransformStream({ transform(chunk, c) { read += chunk.byteLength; c.enqueue(chunk); } });
    let stream = file.stream().pipeThrough(meter);
    if (magic[0] === 0x1f && magic[1] === 0x8b) stream = stream.pipeThrough(new DecompressionStream('gzip'));
    const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
    const early = [];      // snapshots are added in the order of time; a file merged from parts may break it
    const take = s => { const c = cleanSnapshot(s); if (!c) return; if (base.last !== null && c.ts <= base.last) early.push(c.ts); else base.add(c); };
    const line = l => {
      if (whole !== null) { whole.push(l); return; }
      if (head === null) {
        if (!/,"snapshots":\[$/.test(l)) { whole = [l]; return; }
        head = JSON.parse(l.replace(/,"snapshots":\[$/, '}'));
        if (head.type !== 'category_scan') throw new Error('это не выгрузка сканера категорий');
        return;
      }
      const t = l.trim().replace(/^,/, '').replace(/,$/, '');
      if (t && t !== ']}') take(JSON.parse(t));
    };
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const parts = (tail + value).split('\n');
      tail = parts.pop();
      for (const l of parts) line(l);
      if (Date.now() - shown > 200) { onProgress(read / file.size, base.snaps); shown = Date.now(); await nextFrame(); }
    }
    if (tail.trim()) line(tail);
    if (whole !== null) {
      head = JSON.parse(whole.join('\n'));
      if (!head || head.type !== 'category_scan' || !Array.isArray(head.snapshots)) throw new Error('это не выгрузка сканера категорий');
      head.snapshots.sort((a, b) => a.ts - b.ts).forEach(take);
    }
    if (!head) throw new Error('пустой файл');
    if (!base.snaps) throw new Error('в файле нет снимков');
    return { base, name: file.name, skipped: early.length, official: Array.isArray(head.official) ? head.official.map(String).filter(l => LOGIN.test(l)) : [] };
  }
  async function openFile(file) {
    $('view-note').textContent = '';
    try {
      const f = await readFile(file, (share, snaps) => work(`Читаю файл: ${Math.min(100, Math.round(share * 100))}%, ${fmtInt(snaps)} снимков`));
      showFile(f);
      await refresh();
    } catch (err) {
      work('');
      $('view-note').textContent = `Не удалось открыть файл: ${err.message}`;
    }
  }
  function showFile(f) {
    state.file = f; state.selected = null; state.cache = new Map(); state.rows = ROWS;
    if (f) $('v-period').value = '0';
    $('b-own').hidden = !f;
    for (const id of ['b-export-json', 'b-export-csv', 'b-clear']) $(id).disabled = Boolean(f);
    $('view-note').textContent = f ? `Показан файл ${f.name}: ${count(f.base.snaps, 'снимок', 'снимка', 'снимков')}, ${count(f.base.n, 'замер', 'замера', 'замеров')}.${f.skipped ? ` Пропущено повторов и снимков не по порядку: ${f.skipped}.` : ''} В свою базу он не записан, сканирование в фоне продолжается.` : '';
  }

  // ---------- events ----------
  function bind() {
    $('b-save').addEventListener('click', async () => { const r = await send({ type: 'saveSettings', settings: readSettings() }); if (r.settings) { state.settings = r.settings; fillSettings(r.settings); } await refreshState(); refresh(); });
    $('b-start').addEventListener('click', async () => { await send({ type: 'saveSettings', settings: readSettings() }); await send({ type: 'start' }); await refreshState(); });
    $('b-stop').addEventListener('click', async () => { await send({ type: 'stop' }); await refreshState(); });
    $('b-scan').addEventListener('click', async () => { $('b-scan').disabled = true; await send({ type: 'scanNow' }); $('b-scan').disabled = false; await refreshState(); refresh(); });
    $('s-analysisMin').addEventListener('change', async () => {
      const r = await send({ type: 'saveSettings', settings: { analysisMinViewers: $('s-analysisMin').value } });
      if (r && r.settings) state.settings = r.settings;
      refresh();
    });
    $('v-period').addEventListener('change', refresh);
    $('b-export-json').addEventListener('click', () => runExport('json'));
    $('b-export-csv').addEventListener('click', () => runExport('csv'));
    $('b-import').addEventListener('change', async e => { const f = e.target.files && e.target.files[0]; if (f) await openFile(f); e.target.value = ''; });
    $('b-own').addEventListener('click', () => { showFile(null); $('v-period').value = '20160'; refresh(); });
    $('b-more').addEventListener('click', () => { state.rows += ROWS; renderTable(); });
    $('b-few').addEventListener('click', () => { state.showFew = !state.showFew; renderTable(); });
    $('b-detail-close').addEventListener('click', () => { state.selected = null; renderDetail(); renderTable(); });
    initZoom();
    let armed = null;
    $('b-clear').addEventListener('click', async () => {
      const b = $('b-clear');
      if (!armed) { b.textContent = 'Точно удалить? Нажми ещё раз'; armed = setTimeout(() => { armed = null; b.textContent = 'Удалить данные'; }, 4000); return; }
      clearTimeout(armed); armed = null; b.textContent = 'Удалить данные';
      await send({ type: 'clear' });
      state.own = null; state.cache = new Map();
      await refreshState(); refresh();
    });
  }

  async function init() {
    Chart.defaults.color = '#adadb8';
    Chart.defaults.locale = 'ru-RU';
    bind();
    await refreshState();
    await refresh();
    // Re-analyse only when the scanner has taken a new snapshot
    let lastSeen = state.status.lastScanAt;
    setInterval(async () => {
      await refreshState();
      if (!state.file && state.status.lastScanAt !== lastSeen) { lastSeen = state.status.lastScanAt; refresh(); }
    }, 30000);
  }
  window.CategoryDashboard = { state, openFile, refresh };
  init();
})();
