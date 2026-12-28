// A small stand-in for Twitch chat (IRC over WebSocket) for the tests: answers the anonymous login,
// confirms joins, records the join rate and lets a test push chat lines into channels.
// Needs a WebSocket server: the 'ws' package, or the copy bundled with Playwright.
function loadWs() {
  try { return require('ws'); } catch (e) { /* not installed */ }
  const paths = [process.env.PLAYWRIGHT_DIR, '/home/claude/.npm-global/lib/node_modules/playwright', '/opt/node-tools', '/opt/npm-tools'].filter(Boolean);
  for (const p of paths) {
    try { const u = require(require.resolve('playwright-core/lib/utilsBundle', { paths: [p] })); return { WebSocketServer: u.wsServer, WebSocket: u.ws }; } catch (e) { /* next */ }
  }
  return null;
}

class IrcMock {
  constructor(port = 0) {
    const WS = loadWs();
    if (!WS) throw new Error('no WebSocket server module (install ws or Playwright)');
    this.server = new WS.WebSocketServer({ port, host: '127.0.0.1' });
    this.clients = new Set();
    this.joins = [];          // { at, channel, nick }
    this.parts = [];
    this.received = [];       // every line from the clients
    this.refuse = new Set();  // channels answered with "suspended"
    this.welcomeDelay = 0;    // ms before the welcome (001) after NICK
    this.silent = false;      // never send the welcome
    this.dropOnce = new Set();   // channels whose next join gets no answer
    this.dropAlways = new Set(); // channels whose joins never get an answer
    this.server.on('connection', ws => {
      const client = { ws, nick: null, channels: new Set() };
      this.clients.add(client);
      ws.on('message', data => {
        for (const line of String(data).split('\r\n').filter(Boolean)) this.onLine(client, line);
      });
      ws.on('close', () => this.clients.delete(client));
    });
  }
  get port() { return this.server.address().port; }
  get url() { return `ws://127.0.0.1:${this.port}`; }
  send(client, line) { if (client.ws.readyState === 1) client.ws.send(line + '\r\n'); }
  onLine(client, line) {
    this.received.push(line);
    if (line.startsWith('CAP REQ')) this.send(client, ':tmi.twitch.tv CAP * ACK :twitch.tv/tags twitch.tv/commands');
    else if (line.startsWith('NICK ')) {
      client.nick = line.slice(5).trim();
      if (this.silent) return;
      const welcome = () => { client.welcomedAt = Date.now(); this.send(client, `:tmi.twitch.tv 001 ${client.nick} :Welcome, GLHF!`); };
      if (this.welcomeDelay) setTimeout(welcome, this.welcomeDelay); else welcome();
    } else if (line.startsWith('JOIN ')) {
      for (const ch of line.slice(5).split(',').map(s => s.trim().replace(/^#/, ''))) {
        this.joins.push({ at: Date.now(), channel: ch, nick: client.nick, early: !client.welcomedAt });
        if (this.dropAlways.has(ch)) continue;
        if (this.dropOnce.has(ch)) { this.dropOnce.delete(ch); continue; }
        if (this.refuse.has(ch)) { this.send(client, `@msg-id=msg_channel_suspended :tmi.twitch.tv NOTICE #${ch} :This channel has been suspended.`); continue; }
        client.channels.add(ch);
        this.send(client, `:${client.nick}!${client.nick}@${client.nick}.tmi.twitch.tv JOIN #${ch}`);
        this.send(client, `@emote-only=0;followers-only=-1;r9k=0;room-id=1;slow=0;subs-only=0 :tmi.twitch.tv ROOMSTATE #${ch}`);
      }
    } else if (line.startsWith('PART ')) {
      const ch = line.slice(5).trim().replace(/^#/, '');
      this.parts.push(ch);
      for (const c of this.clients) c.channels.delete(ch);
    } else if (line.startsWith('PING')) this.send(client, `:tmi.twitch.tv PONG tmi.twitch.tv ${line.slice(5)}`);
  }
  // push a raw line to every client that joined the channel
  toChannel(channel, line) { for (const c of this.clients) if (c.channels.has(channel)) this.send(c, line); }
  privmsg(channel, user, text, tags = {}) {
    const t = { 'badge-info': '', badges: '', 'display-name': user, 'first-msg': '0', id: Math.random().toString(16).slice(2), 'room-id': '1', 'tmi-sent-ts': Date.now(), 'user-id': 'u_' + user, ...tags };
    this.toChannel(channel, `@${Object.entries(t).map(([k, v]) => `${k}=${v}`).join(';')} :${user}!${user}@${user}.tmi.twitch.tv PRIVMSG #${channel} :${text}`);
  }
  raid(channel, from, viewers) { this.toChannel(channel, `@msg-id=raid;msg-param-login=${from};msg-param-viewerCount=${viewers};room-id=1 :tmi.twitch.tv USERNOTICE #${channel}`); }
  ping() { for (const c of this.clients) this.send(c, 'PING :tmi.twitch.tv'); }
  reconnectAll() { for (const c of this.clients) this.send(c, ':tmi.twitch.tv RECONNECT'); }
  dropAll() { for (const c of this.clients) c.ws.terminate(); }
  close() { for (const c of this.clients) c.ws.terminate(); return new Promise(r => this.server.close(r)); }
}

module.exports = { IrcMock };
