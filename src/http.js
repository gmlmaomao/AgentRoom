// HTTP front of the hub: the web UI's REST API and event stream, the MCP
// endpoint agents talk to, and the static files of the UI.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION, cliCommand } from './config.js';
import { HubError } from './hub.js';
import { batchText, handleMcp } from './mcp.js';
import { joinLine } from './texts.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const CLI_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agentroom.js');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};
const MAX_BODY = 2 * 1024 * 1024;

function send(res, status, body, headers = {}) {
  const data = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(data);
}

function readJson(req, t) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HubError(413, t('The request body is too large')));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HubError(400, t('The request body is not valid JSON'))); }
    });
    req.on('error', reject);
  });
}

/** An AbortSignal that fires when the client goes away before the reply. */
function goneSignal(res) {
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ac.abort(); });
  return ac.signal;
}

function sse(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  const beat = setInterval(() => res.write(': keep-alive\n\n'), 25_000);
  res.on('close', () => clearInterval(beat));
  return (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
}

export function createServer(hub, config) {
  /**
   * The hub can start agents that edit files, so a web page the user happens
   * to have open must not be able to talk to it. Browsers cannot forge Host
   * or Origin: requiring a local Host defeats DNS rebinding, and refusing a
   * foreign Origin defeats cross-site requests.
   */
  const trusted = (req) => {
    const port = server.address()?.port ?? config.port;
    const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, ...config.allowedHosts]);
    if (!hosts.has(req.headers.host || '')) return false;
    const origin = req.headers.origin;
    if (origin && ![...hosts].some((h) => origin === `http://${h}` || origin === `https://${h}`)) return false;
    return true;
  };

  const routes = [];
  const route = (method, pattern, handler) => routes.push({ method, pattern, handler });

  // ------------------------------------------------------------------ state
  route('GET', /^\/api\/state$/, () => ({ version: VERSION, ...hub.state() }));
  // How `agentroom start / stop / status` recognise a running hub.
  route('GET', /^\/api\/health$/, () => ({ agentroom: true, version: VERSION, pid: process.pid, home: hub.config.home, lang: hub.lang }));
  // The one setting so far: the language of the page, the hub's messages and the CLI.
  route('PATCH', /^\/api\/settings$/, ({ body }) => hub.setLang(body.lang));

  route('GET', /^\/api\/events$/, ({ res }) => {
    const push = sse(res);
    hub.on('event', push);
    res.on('close', () => hub.off('event', push));
    push({ type: 'hello', version: VERSION });
    return undefined;
  });

  // ------------------------------------------------------------------ rooms
  route('POST', /^\/api\/rooms$/, ({ body }) => hub.createRoom(body));
  route('GET', /^\/api\/rooms\/([^/]+)$/, ({ m }) => hub.roomSnapshot(m[1]));
  route('PATCH', /^\/api\/rooms\/([^/]+)$/, ({ m, body }) => hub.updateRoom(m[1], body));
  route('DELETE', /^\/api\/rooms\/([^/]+)$/, ({ m }) => { hub.deleteRoom(m[1]); return { ok: true }; });

  route('GET', /^\/api\/rooms\/([^/]+)\/messages$/, ({ m, query }) => {
    if (!hub.getRoom(m[1])) throw new HubError(404, hub.t('No such room'));
    return { messages: hub.history(m[1], { limit: query.get('limit') || 100, before: query.get('before') }) };
  });
  route('POST', /^\/api\/rooms\/([^/]+)\/messages$/, ({ m, body }) => {
    const sender = body.sender || hub.humanName();
    if (!sender) throw new HubError(400, hub.t('There is no sender to post as'));
    return hub.postMessage({ roomId: m[1], sender, text: body.text, to: body.to });
  });

  route('POST', /^\/api\/rooms\/([^/]+)\/members$/, ({ m, body }) => {
    hub.addMember(m[1], body.agent);
    return { members: hub.membersDetailed(m[1]) };
  });
  route('DELETE', /^\/api\/rooms\/([^/]+)\/members\/([^/]+)$/, ({ m }) => {
    hub.removeMember(m[1], m[2]);
    return { members: hub.membersDetailed(m[1]) };
  });
  route('POST', /^\/api\/rooms\/([^/]+)\/members\/([^/]+)\/reset$/, ({ m }) => {
    hub.resetSession(m[1], m[2]);
    return { ok: true };
  });

  route('POST', /^\/api\/rooms\/([^/]+)\/tasks$/, ({ m, body }) => hub.createTask(m[1], { ...body, createdBy: body.createdBy || hub.humanName() }));
  route('PATCH', /^\/api\/tasks\/(\d+)$/, ({ m, body }) => hub.updateTask(m[1], body));
  route('DELETE', /^\/api\/tasks\/(\d+)$/, ({ m }) => { hub.deleteTask(m[1]); return { ok: true }; });

  // ------------------------------------------------------------------ turns
  route('GET', /^\/api\/turns\/(\d+)\/activity$/, ({ m }) => ({ activity: hub.turnActivity(m[1]) }));
  route('POST', /^\/api\/turns\/(\d+)\/cancel$/, ({ m }) => ({ cancelled: hub.cancelTurn(m[1]) }));
  route('POST', /^\/api\/turns\/(\d+)\/retry$/, ({ m }) => { hub.retryTurn(m[1]); return { ok: true }; });

  // ----------------------------------------------------------------- agents
  route('POST', /^\/api\/agents$/, ({ body }) => {
    if (hub.getAgent(String(body.name || '').toLowerCase())) throw new HubError(409, hub.t('That name is taken'));
    return hub.saveAgent(body);
  });
  route('PATCH', /^\/api\/agents\/([^/]+)$/, ({ m, body }) => {
    if (!hub.getAgent(m[1])) throw new HubError(404, hub.t('No such member'));
    return hub.saveAgent({ ...body, name: m[1] });
  });
  route('DELETE', /^\/api\/agents\/([^/]+)$/, ({ m }) => { hub.deleteAgent(m[1]); return { ok: true }; });

  // Used by the CLI and the Claude Code Stop hook: what is waiting for an
  // agent. `targeted=1` answers only when something is addressed to it.
  route('GET', /^\/api\/inbox$/, ({ query }) => {
    const name = query.get('agent');
    const agent = name && hub.getAgent(name.toLowerCase());
    if (!agent) throw new HubError(404, hub.t('No such member: {name}', { name }));
    hub.touchAgent(agent.name);
    const ref = query.get('room');
    const rooms = ref ? [hub.findRoom(ref)].filter(Boolean) : hub.roomsOf(agent.name);
    const peek = query.get('peek') === '1';
    const batches = [];
    for (const r of rooms) {
      if (query.get('targeted') === '1' && !hub.hasPending(r.id, agent.name)) continue;
      const b = hub.deliver(r.id, agent.name, { peek });
      if (b) batches.push({ ...b, text: batchText(b, agent.name) });
    }
    return { agent: agent.name, batches };
  });

  // An open session joins by itself (`agentroom join`), and later finds out
  // again which member it is.
  route('POST', /^\/api\/attach$/, ({ body }) => hub.attach(body));
  route('GET', /^\/api\/whoami$/, ({ query }) => {
    const agent = hub.whoami({ kind: query.get('kind'), session: query.get('session') });
    if (!agent) throw new HubError(404, hub.t('This session has not joined a room yet. Run: agentroom join'));
    return { agent };
  });
  // The one line a person sends to an open session to make it join.
  route('GET', /^\/api\/prompt$/, ({ query }) => ({
    text: joinLine(hub.lang, { cmd: cliCommand(CLI_BIN), as: (query.get('agent') || '').toLowerCase(), room: query.get('room') || '' }),
  }));

  // Long-poll behind `agentroom wait`: holds until a message is addressed to
  // the agent or the (short) timeout passes; the command simply asks again.
  route('GET', /^\/api\/wait$/, async ({ query, res }) => {
    const name = String(query.get('agent') || '').toLowerCase();
    const agent = hub.getAgent(name);
    if (!agent) throw new HubError(404, hub.t('No such member: {name}. Run agentroom join first.', { name }));
    if (agent.driver === 'human') throw new HubError(403, hub.t('That is the name of the human member'));
    let roomId = null;
    if (query.get('room')) {
      const room = hub.findRoom(query.get('room'));
      if (!room) throw new HubError(404, hub.t('No such room: {name}', { name: query.get('room') }));
      if (!hub.member(room.id, agent.name)) hub.addMember(room.id, agent.name);
      roomId = room.id;
    } else if (!hub.roomsOf(agent.name).length) {
      throw new HubError(400, hub.t('@{name} is not in any room yet. Run: agentroom join', { name: agent.name }));
    }
    hub.touchAgent(agent.name);
    const secs = Math.max(1, Math.min(55, Number(query.get('timeout')) || 50));
    const batch = await hub.waitFor(agent.name, roomId, secs * 1000, goneSignal(res));
    return { text: batch ? batchText(batch, agent.name) : null, count: batch ? batch.messages.length : 0 };
  });

  // Push stream for the channel bridge of one agent.
  route('GET', /^\/api\/channel$/, ({ res, query }) => {
    const name = String(query.get('agent') || '').toLowerCase();
    if (!name) throw new HubError(400, hub.t('The agent parameter is missing'));
    if (hub.getAgent(name)?.driver === 'human') throw new HubError(403, hub.t('That is the name of the human member'));
    const push = sse(res);
    const detach = hub.attachChannel(name, (batch) => push({
      type: 'batch', roomId: batch.room.id, roomName: batch.room.name,
      count: batch.messages.length, from: batch.messages.at(-1)?.sender || '', text: batchText(batch, name),
    }));
    res.on('close', detach);
    return undefined;
  });

  // -------------------------------------------------------------------- mcp
  route('POST', /^\/mcp\/?$/, async ({ req, body, query, res }) => {
    const ctx = { agent: (query.get('agent') || '').toLowerCase() || null, room: query.get('room') || null };
    const signal = goneSignal(res);

    // room_wait can sit for minutes, but Claude Code gives an HTTP MCP server
    // 60 seconds to start answering. So that one call is answered as an event
    // stream: headers at once, a heartbeat while waiting, the result at the end.
    const longPoll = !Array.isArray(body) && body?.method === 'tools/call' && body.params?.name === 'room_wait'
      && /text\/event-stream/.test(req.headers.accept || '');
    if (longPoll) {
      ctx.stream = true;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.flushHeaders();
      const token = body.params?._meta?.progressToken;
      let n = 0;
      const beat = setInterval(() => {
        if (token === undefined) return res.write(': waiting\n\n');
        return res.write(`event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0', method: 'notifications/progress',
          params: { progressToken: token, progress: ++n, message: 'Waiting for room messages' },
        })}\n\n`);
      }, 15_000);
      try {
        const out = await handleMcp(hub, ctx, body, signal);
        if (!res.destroyed && out) res.write(`event: message\ndata: ${JSON.stringify(out)}\n\n`);
      } finally {
        clearInterval(beat);
        res.end();
      }
      return undefined;
    }

    const out = await handleMcp(hub, ctx, body, signal);
    if (res.destroyed) return undefined;
    if (out === null) {
      res.writeHead(202).end();
      return undefined;
    }
    return out;
  });

  function serveStatic(req, res, pathname) {
    const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
    const file = path.resolve(PUBLIC_DIR, rel);
    if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, { error: 'forbidden' });
    fs.readFile(file, (err, data) => {
      if (err) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
    return undefined;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    const { pathname } = url;
    try {
      if (!trusted(req)) return send(res, 403, { error: hub.t('Only requests from this machine are accepted') });
      const isApi = pathname.startsWith('/api/') || pathname === '/mcp' || pathname === '/mcp/';
      if (!isApi) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method not allowed' });
        return serveStatic(req, res, pathname);
      }
      if (pathname.startsWith('/mcp') && req.method !== 'POST') {
        // No server-initiated stream: every reply rides on its own POST.
        return send(res, 405, { error: 'method not allowed' }, { allow: 'POST' });
      }
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.pattern.exec(pathname);
        if (!m) continue;
        const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readJson(req, (text) => hub.t(text));
        const out = await r.handler({ req, res, m: m.map((s) => (s === undefined ? s : decodeURIComponent(s))), query: url.searchParams, body });
        if (out !== undefined && !res.headersSent) send(res, 200, out);
        return undefined;
      }
      return send(res, 404, { error: 'not found' });
    } catch (e) {
      if (res.headersSent) return res.end();
      if (e instanceof HubError) return send(res, e.status, { error: e.message });
      console.error('[http]', e);
      return send(res, 500, { error: e.message || 'internal error' });
    }
  });
  // Long-polls and event streams stay open far longer than the defaults allow.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;
  return server;
}
