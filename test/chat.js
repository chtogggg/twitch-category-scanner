// Checks of the chat reader (lib/chat.js) against a stand-in Twitch chat server.
//   node test/chat.js
const fs = require('fs'), os = require('os'), path = require('path'), url = require('url');
const { IrcMock } = require('./irc-mock.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const fails = [];
const expect = (cond, what) => { if (!cond) fails.push(what); else process.stdout.write('.'); };

(async () => {
  // lib/chat.js is an ES module for the extension: load a copy as .mjs
  const tmp = path.join(os.tmpdir(), `scanner-chat-${process.pid}.mjs`);
  fs.copyFileSync(path.join(__dirname, '../lib/chat.js'), tmp);
  const { ChatMonitor, parseIrc } = await import(url.pathToFileURL(tmp).href);
  fs.unlinkSync(tmp);

  // parser
  const p = parseIrc('@badges=subscriber/12,premium/1;first-msg=1;user-id=42;bits=100 :bob!bob@bob.tmi.twitch.tv PRIVMSG #chan :hello : world');
  expect(p.command === 'PRIVMSG' && p.params[0] === '#chan' && p.text === 'hello : world' && p.tags['user-id'] === '42' && p.prefix.startsWith('bob!'), 'parse PRIVMSG');
  const q = parseIrc('PING :tmi.twitch.tv');
  expect(q.command === 'PING' && q.text === 'tmi.twitch.tv', 'parse PING');
  const r = parseIrc('@msg-id=raid;msg-param-viewerCount=1234 :tmi.twitch.tv USERNOTICE #chan');
  expect(r.command === 'USERNOTICE' && r.tags['msg-param-viewerCount'] === '1234' && r.text === null, 'parse USERNOTICE');

  const mock = new IrcMock();
  await new Promise(res => mock.server.on('listening', res));
  mock.welcomeDelay = 150;
  const chat = new ChatMonitor({ url: mock.url, joinBatch: 15, joinWindowMs: 400, keepaliveMs: 200, partAfterMs: 300, maxPerConnection: 20, maxConnections: 2, reconnectMs: [100, 200] });

  // 45 channels: two connections of 20, five left without a connection
  const logins = Array.from({ length: 45 }, (_, i) => `ch_${String(i).padStart(2, '0')}`);
  mock.refuse.add('ch_03');
  chat.setTargets(logins);
  await sleep(1600);
  expect(mock.clients.size === 2, `two connections (${mock.clients.size})`);
  const joined = new Set(mock.joins.map(j => j.channel));
  expect(joined.size === 40, `40 channels joined (${joined.size})`);
  // never more than 15 joins per connection in a window (with 10% for the network jitter; in use the
  // client keeps 15 joins per 10.5 s against Twitch's 20 per 10 s)
  let worst = 0;
  for (const j of mock.joins) worst = Math.max(worst, mock.joins.filter(k => k.nick === j.nick && k.at >= j.at && k.at - j.at < 360).length);
  expect(worst <= 15, `join rate per window ${worst}`);
  expect(!mock.joins.some(j => j.early), 'no joins before the welcome');
  const st = chat.status();
  expect(st.joined === 39 && st.refused === 1, `joined ${st.joined}, refused ${st.refused}`);

  // chat lines into ch_00
  chat.take('ch_00');
  for (let i = 0; i < 30; i++) mock.privmsg('ch_00', `user${i % 10}`, i % 3 === 0 ? 'GG' : `message ${i}`, { badges: i % 2 ? 'subscriber/3' : '', 'first-msg': i === 5 ? '1' : '0', ...(i === 7 ? { bits: '50' } : {}) });
  mock.raid('ch_00', 'friend', 321);
  mock.toChannel('ch_00', '@ban-duration=600;room-id=1;target-user-id=9 :tmi.twitch.tv CLEARCHAT #ch_00 :spammer');
  mock.toChannel('ch_00', '@login=x;target-msg-id=abc :tmi.twitch.tv CLEARMSG #ch_00 :bad');
  mock.toChannel('ch_00', '@room-id=1;slow=30 :tmi.twitch.tv ROOMSTATE #ch_00');
  mock.toChannel('ch_00', '@msg-id=submysterygift;msg-param-mass-gift-count=5 :tmi.twitch.tv USERNOTICE #ch_00');
  mock.ping();
  await sleep(400);
  const a = chat.take('ch_00');
  expect(a && a.msgs === 30 && a.authors === 10 && a.authors10 === 10 && a.authors30 === 10, `counts ${JSON.stringify(a)}`);
  expect(a && a.dupMsgs === 9 && a.subMsgs === 15 && a.firstMsgs === 1 && a.bits === 50, `details ${JSON.stringify(a)}`);
  expect(a && a.raids === 1 && a.raidViewers === 321 && a.bans === 1 && a.deleted === 1 && a.subs === 5 && a.chatModes === 'slow30', `events ${JSON.stringify(a)}`);
  expect(a && a.chatCover > 0 && a.chatCover <= 2, `cover ${a && a.chatCover}`);
  expect(mock.received.some(l => l.startsWith('PONG')), 'answers PING');
  expect(mock.received.some(l => l === 'PING :keepalive'), 'sends keepalive');
  const b = chat.take('ch_00');
  expect(b && b.msgs === 0 && b.authors === 0 && b.authors10 === 10, `next interval ${JSON.stringify(b)}`);
  expect(chat.take('ch_44') === null, 'a channel without a connection gives nothing');

  // connection lost: rejoin, and the time without a connection is not counted
  const before = mock.joins.length;
  chat.take('ch_01');
  mock.dropAll();
  await sleep(1500);
  const rejoined = mock.joins.length - before;
  expect(rejoined >= 38, `rejoined after a drop (${rejoined})`);
  const c = chat.take('ch_01');
  expect(c && c.chatCover < 2, `cover after a drop ${c && c.chatCover}`);
  expect(chat.status().reconnects >= 2, 'reconnects counted');

  // the server asks to reconnect
  const before2 = mock.joins.length;
  mock.reconnectAll();
  await sleep(1500);
  expect(mock.joins.length - before2 >= 38, 'reconnects on RECONNECT');
  expect(!mock.joins.slice(before).some(j => j.channel === 'ch_03'), 'a refused channel is not asked for again');

  // channels that left the top are left after the grace time
  chat.setTargets(logins.slice(0, 10));
  await sleep(400);
  chat.setTargets(logins.slice(0, 10));
  await sleep(300);
  expect(mock.parts.includes('ch_20') && !mock.parts.includes('ch_05'), `parts ${mock.parts.length}`);

  chat.stop();
  await sleep(600);
  expect(mock.clients.size === 0, 'stop closes everything');
  const joinsAfterStop = mock.joins.length;
  await sleep(500);
  expect(mock.joins.length === joinsAfterStop, 'no reconnect after stop');

  // the server never welcomes: no joins, reconnect after the login timeout; then it does
  mock.silent = true;
  const chat2 = new ChatMonitor({ url: mock.url, loginTimeoutMs: 300, reconnectMs: [100] });
  chat2.setTargets(['solo']);
  await sleep(900);
  expect(!mock.joins.some(j => j.channel === 'solo'), 'no joins without the welcome');
  expect(chat2.status().reconnects >= 1 && chat2.status().lastError === 'чат не ответил на вход', `login timeout ${JSON.stringify(chat2.status())}`);
  mock.silent = false;
  await sleep(900);
  expect(mock.joins.some(j => j.channel === 'solo') && chat2.status().joined === 1, 'joins once welcomed');
  chat2.stop();
  await sleep(300);

  // joins that get no answer: sent again; after maxJoinAttempts silent ones the channel is given up
  mock.dropOnce.add('d1'); mock.dropAlways.add('d2');
  const chat3 = new ChatMonitor({ url: mock.url, keepaliveMs: 100, joinConfirmMs: 250, maxJoinAttempts: 3, joinWindowMs: 200 });
  chat3.setTargets(['d1', 'd2', 'd3']);
  await sleep(2500);
  const st3 = chat3.status();
  const d2joins = mock.joins.filter(j => j.channel === 'd2').length;
  expect(st3.joined === 2 && st3.refused === 1 && chat3.channels.get('d1').joined && chat3.channels.get('d2').refused, `dropped joins ${JSON.stringify(st3)}`);
  expect(mock.joins.filter(j => j.channel === 'd1').length === 2 && d2joins === 3, `join attempts d1 ${mock.joins.filter(j => j.channel === 'd1').length}, d2 ${d2joins}`);
  await sleep(600);
  expect(mock.joins.filter(j => j.channel === 'd2').length === 3, 'a given-up channel is not asked for again');
  chat3.stop();
  await sleep(300);
  await mock.close();
  console.log(fails.length ? `\nFAIL\n  ${fails.join('\n  ')}` : '\nPASS');
  process.exit(fails.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
