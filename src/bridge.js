// Pieces that run inside an agent's own session rather than in the hub:
// the Claude Code Stop hook and the stdio channel bridge.

import readline from 'node:readline';

async function getJson(url, init) {
  const res = await fetch(url, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { data += c; });
    process.stdin.on('end', () => resolve(data));
  });
}

/**
 * Claude Code Stop hook. When the session is about to stop and the room holds
 * messages addressed to this agent, keep it going and hand them over.
 * It never fails the session: a hub that is down means "nothing to say".
 */
export async function stopHook({ url, agent, room }) {
  await readStdin(); // the hook payload; nothing in it is needed
  let batches = [];
  try {
    const q = new URLSearchParams({ agent, targeted: '1' });
    if (room) q.set('room', room);
    ({ batches } = await getJson(`${url}/api/inbox?${q}`, { signal: AbortSignal.timeout(4000) }));
  } catch {
    return;
  }
  if (!batches.length) return;
  const text = batches.map((b) => b.text).join('\n\n---\n\n');
  process.stdout.write(JSON.stringify({
    decision: 'block',
    reason: `Messages addressed to you (@${agent}) arrived in AgentRoom while you were working:\n\n${text}\n\nAct on them now and answer in the room as usual.`,
  }));
}

/**
 * stdio MCP server for an interactive Claude Code session. It forwards tool
 * calls to the hub and, as a Claude Code "channel", pushes room messages into
 * the session the moment they arrive, which starts a turn even when idle.
 */
export async function channelBridge({ url, agent, room }) {
  const q = new URLSearchParams({ agent });
  if (room) q.set('room', room);
  const mcpUrl = `${url}/mcp?${q}`;
  const write = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

  const forward = async (msg) => {
    const res = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(msg),
    });
    return res.status === 202 ? null : res.json();
  };

  let listening = false;
  const listen = async () => {
    if (listening) return;
    listening = true;
    let delay = 1000;
    for (;;) {
      try {
        const res = await fetch(`${url}/api/channel?${q}`, { headers: { accept: 'text/event-stream' } });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        delay = 1000;
        let buf = '';
        const dec = new TextDecoder();
        for await (const chunk of res.body) {
          buf += dec.decode(chunk, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const data = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
            if (!data) continue;
            let evt;
            try { evt = JSON.parse(data); } catch { continue; }
            if (evt.type !== 'batch') continue;
            write({
              jsonrpc: '2.0',
              method: 'notifications/claude/channel',
              params: {
                content: evt.text,
                meta: { room: String(evt.roomId), room_name: String(evt.roomName), count: String(evt.count), from: String(evt.from) },
              },
            });
          }
        }
      } catch { /* hub not up yet, or it restarted: retry */ }
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 15_000);
    }
  };

  const rl = readline.createInterface({ input: process.stdin });
  rl.on('close', () => process.exit(0));
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    const hasId = msg.id !== undefined && msg.id !== null;
    try {
      if (msg.method === 'initialize') {
        const hub = await forward(msg).catch(() => null);
        const base = hub?.result?.instructions
          || `AgentRoom is a shared chat room for AI coding agents and a human. You are @${agent} here.`;
        write({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: hub?.result?.protocolVersion || msg.params?.protocolVersion || '2025-06-18',
            capabilities: { tools: {}, experimental: { 'claude/channel': {} } },
            serverInfo: { name: 'agentroom', title: 'AgentRoom', version: hub?.result?.serverInfo?.version || '0' },
            instructions: `${base}\n\nIn this session room messages addressed to you are pushed to you as <channel source="agentroom" room="..." from="..."> events, so you do not need room_wait. When one arrives, act on it and answer with room_send.`,
          },
        });
      } else if (msg.method === 'notifications/initialized') {
        listen();
      } else if (hasId) {
        const out = await forward(msg);
        if (out) write(out);
      }
    } catch (e) {
      if (!hasId) continue;
      if (msg.method === 'tools/call') {
        write({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: `AgentRoom hub is not reachable at ${url} (${e.message}). Ask the human to start it with: agentroom serve` }] } });
      } else if (msg.method === 'tools/list') {
        write({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } });
      } else {
        write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: e.message } });
      }
    }
  }
}
