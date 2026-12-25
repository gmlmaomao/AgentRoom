// Managed drivers: the hub starts the agent's own CLI for one turn, feeds it
// the new messages, and turns the CLI's event stream into room activity.
// Each turn is a fresh process that resumes the agent's saved conversation, so
// nothing has to stay alive (or poll) between messages.

import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { translate } from '../public/i18n.js';
import { carryOnPrompt, protocolText, wakePrompt } from './prompts.js';

const clip = (s, n = 400) => {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

// The argument that says most about a tool call, whatever the CLI calls it
// (Claude Code: file_path / command; Antigravity: Path / CommandLine).
const DETAIL_KEYS = ['command', 'commandline', 'file_path', 'filepath', 'path', 'absolutepath', 'targetfile',
  'pattern', 'query', 'url', 'text', 'title', 'description', 'prompt', 'skill'];

function toolDetail(input) {
  if (!input || typeof input !== 'object') return '';
  const lower = new Map(Object.entries(input).map(([k, v]) => [k.toLowerCase(), v]));
  for (const k of DETAIL_KEYS) {
    const v = lower.get(k);
    if (typeof v === 'string' && v) return clip(v);
  }
  const json = JSON.stringify(input);
  return json === '{}' ? '' : clip(json);
}

function toolLabel(name) {
  const m = /^mcp__(.+?)__(.+)$/.exec(name || '');
  return m ? `${m[1]} · ${m[2]}` : String(name || 'tool');
}

// ---------------------------------------------------------------- Claude Code

const claude = {
  systemPrompt: true,

  build({ bin, cfg, sessionRef, newSessionId, prompt, protocol, mcpUrl }) {
    const args = [
      '-p', '--output-format', 'stream-json', '--verbose',
      '--permission-mode', cfg.permissionMode || 'acceptEdits',
      '--mcp-config', JSON.stringify({ mcpServers: { agentroom: { type: 'http', url: mcpUrl } } }),
      '--allowedTools', 'mcp__agentroom',
      '--append-system-prompt', protocol,
    ];
    if (sessionRef) args.push('--resume', sessionRef);
    else args.push('--session-id', newSessionId);
    if (cfg.model) args.push('--model', cfg.model);
    if (cfg.effort) args.push('--effort', cfg.effort);
    args.push(...(cfg.extraArgs || []));
    // The prompt goes in on stdin: no argv length limit, no quoting.
    return { bin, args, stdin: prompt };
  },

  handle(evt, st, emit) {
    if (evt.session_id) st.session = evt.session_id;
    const sub = evt.parent_tool_use_id ? st.t('Subagent · ') : '';
    if (evt.type === 'system' && evt.subtype === 'init') {
      st.init = true;
      emit('info', st.t('Session ready'), [evt.model, evt.permissionMode].filter(Boolean).join(' · '));
    } else if (evt.type === 'assistant') {
      for (const b of evt.message?.content || []) {
        if (b.type === 'tool_use') emit('tool', sub + toolLabel(b.name), toolDetail(b.input));
        else if (b.type === 'text' && b.text?.trim()) emit('text', `${sub}${st.t('Note')}`, clip(b.text, 600));
      }
    } else if (evt.type === 'user') {
      const content = evt.message?.content;
      for (const b of Array.isArray(content) ? content : []) {
        if (b.type !== 'tool_result' || !b.is_error) continue;
        const text = Array.isArray(b.content) ? b.content.map((c) => c.text || '').join(' ') : b.content;
        emit('error', `${sub}${st.t('Tool error')}`, clip(text));
      }
    } else if (evt.type === 'result') {
      if (typeof evt.total_cost_usd === 'number') st.costUsd = evt.total_cost_usd;
      if (evt.is_error) st.error = clip(evt.result || evt.subtype || 'error', 1000);
      // A background task can end one turn and start another, so several
      // result events may arrive; keep them all, in order.
      else if (typeof evt.result === 'string' && evt.result.trim()) st.texts.push(evt.result.trim());
      st.done = true;
    }
  },
};

// ---------------------------------------------------------------- Antigravity

const AGY_META = new Set(['conversation_id', 'step_index', 'state', 'step_type', 'text_delta',
  'usage', 'duration_seconds']);

function agyStepDetail(step) {
  const parts = [];
  for (const [k, v] of Object.entries(step)) {
    if (AGY_META.has(k) || v == null || v === '') continue;
    parts.push(typeof v === 'string' ? v : `${k}=${JSON.stringify(v)}`);
  }
  return clip(parts.join(' · '));
}

const agy = {
  systemPrompt: false,

  build({ bin, cfg, sessionRef, prompt }) {
    const args = ['--output-format', 'stream-json', '--mode', cfg.permissionMode || 'accept-edits'];
    // Headless agy cannot ask for permission, so an MCP call without an allow
    // rule is denied. This session-only rule lets it use the room's tools,
    // provided the user registered the server as "agentroom" (agy mcp add).
    if (!(cfg.extraArgs || []).includes('--settings')) {
      args.push('--settings', JSON.stringify({ permissions: { allow: ['mcp(agentroom/*)'] } }));
    }
    if (sessionRef) args.push('--conversation', sessionRef);
    if (cfg.model) args.push('--model', cfg.model);
    if (cfg.effort) args.push('--effort', cfg.effort);
    args.push(...(cfg.extraArgs || []));
    // agy takes the prompt as the value of -p, so it must come last.
    args.push('-p', prompt);
    return { bin, args, stdin: null };
  },

  handle(evt, st, emit) {
    const cid = evt.conversation_id || evt.step_update?.conversation_id || evt.result?.conversation_id;
    if (cid) st.session = cid;
    if (evt.event === 'init') {
      st.init = true;
      emit('info', st.t('Session ready'), evt.init?.permission_mode || '');
    } else if (evt.event === 'step_update') {
      const s = evt.step_update || {};
      if (s.step_type === 'user_input') return;
      if (s.step_type === 'agent_response') {
        st.partial.set(s.step_index, (st.partial.get(s.step_index) || '') + (s.text_delta || ''));
        if (s.state === 'DONE') {
          const text = st.partial.get(s.step_index).trim();
          st.partial.delete(s.step_index);
          if (text) emit('text', st.t('Note'), clip(text, 600));
        }
        return;
      }
      if (s.step_type === 'system_message') return;
      // Tool steps look like {step_type:"tool", tool_name, tool_info:{name,
      // parameters, output | error}}; an MCP call is the tool "call_mcp_tool".
      const info = s.tool_info || {};
      const p = info.parameters || {};
      const isMcp = (s.tool_name || info.name) === 'call_mcp_tool' && p.ToolName;
      const label = isMcp ? `${p.ServerName} · ${p.ToolName}` : (s.tool_name || info.name || String(s.step_type || 'step'));
      const detail = s.tool_info ? toolDetail(isMcp ? p.Arguments : p) : agyStepDetail(s);
      if (!st.seen.has(s.step_index)) {
        st.seen.add(s.step_index);
        emit('tool', label, detail);
      }
      if (/ERROR|FAIL/i.test(s.state || '')) {
        emit('error', st.t('{label} failed', { label }), clip(String(info.error?.message || detail).split('\n')[0]));
      }
    } else if (evt.event === 'result') {
      const r = evt.result || {};
      const denied = [...new Set((r.denied_actions || []).map((d) => d.action || d.display_name))].join('、');
      if (r.status && r.status !== 'SUCCESS') st.error = clip(`${r.status}: ${r.error || r.response || ''}`, 1000);
      else if (typeof r.response === 'string' && r.response.trim()) {
        st.texts.push(r.response.trim());
        if (denied) emit('error', st.t('An action was refused automatically'), st.t('Needs permission: {what}', { what: denied }));
      } else if (denied) {
        // Nobody is there to approve a prompt, so agy denied the action and
        // gave up without a reply. runTurn asks it once to carry on without.
        st.denied = denied;
      }
      st.done = true;
    }
  },
};

// ---------------------------------------------------------------------- Codex

// `-c key=value` takes the value as TOML; a JSON string is a valid TOML string.
const tomlSet = (k, v) => ['-c', `${k}=${JSON.stringify(v)}`];

// Codex runs every command as `/bin/zsh -lc '<command>'`; show the command.
function shellCommand(cmd) {
  const m = /^\S*sh -l?c (['"])([\s\S]*)\1$/.exec(String(cmd || ''));
  return clip(m ? m[2] : cmd);
}

const kTokens = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

const codex = {
  systemPrompt: true,

  build({ bin, cfg, sessionRef, prompt, protocol, mcpUrl }) {
    const args = ['exec'];
    if (sessionRef) args.push('resume');
    args.push('--json', '--skip-git-repo-check',
      // `codex exec` is read-only unless told otherwise, and `resume` has no
      // --sandbox flag, so the mode goes in as a config override both times.
      ...tomlSet('sandbox_mode', cfg.permissionMode || 'workspace-write'),
      // The room's tools and rules exist for this run only; the user's own
      // Codex config is left alone.
      ...tomlSet('mcp_servers.agentroom.url', mcpUrl),
      ...tomlSet('developer_instructions', protocol));
    if (cfg.model) args.push('-m', cfg.model);
    if (cfg.effort) args.push(...tomlSet('model_reasoning_effort', cfg.effort));
    args.push(...(cfg.extraArgs || []));
    if (sessionRef) args.push(sessionRef);
    args.push('-'); // read the prompt from stdin
    return { bin, args, stdin: prompt };
  },

  handle(evt, st, emit) {
    // Without a `phase`, the last message of the turn is the reply and the
    // ones before it are commentary; hold each until the next one shows up.
    const flush = (asReply) => {
      if (!st.held) return;
      if (asReply) st.texts.push(st.held);
      else emit('text', st.t('Note'), clip(st.held, 600));
      st.held = null;
    };

    if (evt.type === 'thread.started') {
      st.session = evt.thread_id;
      st.init = true;
      emit('info', st.t('Session ready'), '');
    } else if (evt.type === 'item.started' || evt.type === 'item.updated' || evt.type === 'item.completed') {
      const it = evt.item || {};
      const ended = evt.type === 'item.completed';
      const first = !st.seen.has(it.id);
      st.seen.add(it.id);
      if (it.type === 'agent_message') {
        const text = String(it.text || '').trim();
        if (!ended || !text) return;
        flush(false);
        if (it.phase === 'final_answer') st.texts.push(text);
        else if (it.phase) emit('text', st.t('Note'), clip(text, 600));
        else st.held = text;
      } else if (it.type === 'reasoning') {
        // The model's private notes; not part of the room's record.
      } else if (it.type === 'command_execution') {
        if (first) emit('tool', 'shell', shellCommand(it.command));
        if (ended && typeof it.exit_code === 'number' && it.exit_code !== 0) {
          const tail = String(it.aggregated_output || '').trim().split('\n').at(-1);
          emit('error', st.t('Exit code {code}', { code: it.exit_code }), clip(tail || shellCommand(it.command)));
        }
      } else if (it.type === 'file_change') {
        if (!ended) return;
        const files = (it.changes || []).map((c) => `${c.kind || 'update'} ${c.path}`).join('，');
        emit(it.status === 'failed' ? 'error' : 'tool', it.status === 'failed' ? st.t('File edit failed') : st.t('Edit files'), clip(files));
      } else if (it.type === 'mcp_tool_call') {
        const label = `${it.server} · ${it.tool}`;
        if (first) emit('tool', label, toolDetail(it.arguments));
        if (ended && it.status === 'failed') {
          const said = it.error?.message || (it.result?.content || []).map((c) => c.text || '').join(' ');
          emit('error', st.t('{label} failed', { label }), clip(said));
        }
      } else if (it.type === 'web_search') {
        if (first) emit('tool', 'web_search', clip(it.query));
      } else if (it.type === 'todo_list') {
        if (first) emit('tool', st.t('Plan'), clip((it.items || []).map((i) => `${i.completed ? '☑' : '☐'} ${i.text}`).join('  ')));
      } else if (it.type === 'error') {
        if (ended || first) emit('error', st.t('Error'), clip(it.message));
      } else if (first) {
        const { id, type, status, ...rest } = it;
        emit('tool', String(type || 'step'), toolDetail(rest));
      }
    } else if (evt.type === 'turn.completed') {
      flush(true);
      const u = evt.usage;
      if (u) {
        const cached = u.cached_input_tokens ? st.t(' ({n} cached)', { n: kTokens(u.cached_input_tokens) }) : '';
        emit('info', st.t('Usage'), st.t('input {input}{cached} · output {output} tokens',
          { input: kTokens(u.input_tokens || 0), cached, output: kTokens(u.output_tokens || 0) }));
      }
      st.done = true;
    } else if (evt.type === 'turn.failed') {
      flush(false);
      st.error = clip(evt.error?.message || st.lastError || st.t('The Codex turn failed'), 1000);
      st.done = true;
    } else if (evt.type === 'error') {
      // Often a retry notice ("Reconnecting… 1/5"), so it does not end the turn.
      st.lastError = clip(evt.message, 600);
      emit('error', st.t('Error'), st.lastError);
    }
  },
};

export const DRIVERS = { 'claude-cli': claude, 'agy-cli': agy, 'codex-cli': codex };

// Variables that say "this process runs inside such-and-such agent session or
// terminal pane". A hub started from an agent's terminal must not pass them on:
// the agents it runs would think they are nested, or report their status to
// the wrong pane.
const STRIP_ENV = [
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_CHILD_NOTES_DIR',
  'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_PID',
  'CODEX_THREAD_ID',
  'ORCA_PANE_KEY', 'ORCA_TAB_ID', 'ORCA_TERMINAL_HANDLE', 'ORCA_AGENT_PANE',
];

function childEnv(cfg, extra) {
  const env = { ...process.env };
  for (const k of STRIP_ENV) delete env[k];
  // CLIs installed with npm start as `#!/usr/bin/env node`; make sure they
  // find the node that runs the hub even when PATH is a bare one.
  const nodeDir = path.dirname(process.execPath);
  const dirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  if (!dirs.includes(nodeDir)) env.PATH = [...dirs, nodeDir].join(path.delimiter);
  return { ...env, ...(cfg.env || {}), ...extra };
}

/**
 * Run one managed turn. Returns a controller with cancel().
 * Callbacks: onSession(ref|null), onActivity({kind,label,detail}),
 * onDone({text, error, costUsd, cancelled}).
 */
export function runTurn({ bin, room, agent, member, members, batch, mcpUrl, timeoutMs,
  newSessionId, onSession, onActivity, onDone, t = (text, params) => translate('en', text, params) }) {
  const driver = DRIVERS[agent.driver];
  const cfg = agent.config || {};
  let child = null;
  let cancelled = false;
  let cancelReason = null;
  let finished = false;
  let killTimer = null;

  const finish = (result) => {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);
    clearTimeout(killTimer);
    onDone(result);
  };

  const kill = (signal) => {
    if (!child?.pid) return;
    // The agent runs in its own process group so its shell tools die with it.
    try { process.kill(-child.pid, signal); } catch {
      try { child.kill(signal); } catch { /* already gone */ }
    }
  };

  const cancel = (reason = null) => {
    if (finished || cancelled) return;
    cancelled = true;
    cancelReason = reason;
    if (!child) return finish({ cancelled: !reason, error: reason });
    kill('SIGTERM');
    killTimer = setTimeout(() => kill('SIGKILL'), 4000);
  };

  const timeout = setTimeout(() => cancel(t('Stopped: not finished after {n} minutes', { n: Math.round(timeoutMs / 60000) })), timeoutMs);

  let askedToCarryOn = false;

  const attempt = (sessionRef, isRetry, followUp = null) => {
    // The protocol is part of the system prompt where the CLI allows it;
    // otherwise it rides in the first prompt of the conversation.
    const protocol = protocolText({ agent, room, members });
    const prompt = followUp || wakePrompt({
      agent, room, members, batch,
      includeProtocol: !driver.systemPrompt && !sessionRef,
    });
    const spec = driver.build({ bin, cfg, sessionRef, newSessionId, prompt, protocol, mcpUrl });
    const st = { init: false, done: false, session: null, texts: [], error: null, costUsd: null,
      partial: new Map(), seen: new Set(), held: null, lastError: null, denied: null, t };
    let stderrTail = '';
    let savedSession = sessionRef;

    try {
      child = spawn(spec.bin, spec.args, {
        cwd: room.cwd,
        env: childEnv(cfg, { AGENTROOM_AGENT: agent.name, AGENTROOM_ROOM: room.id }),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      });
    } catch (e) {
      return finish({ error: t('Could not start {bin}: {error}', { bin: spec.bin, error: e.message }) });
    }
    const proc = child;
    proc.on('error', (e) => finish({ error: t('Could not start {bin}: {error}', { bin: spec.bin, error: e.message }) }));
    proc.stdin.on('error', () => { /* the CLI may exit before reading stdin */ });
    proc.stdin.end(spec.stdin ?? '');
    proc.stderr.on('data', (d) => { stderrTail = (stderrTail + d).slice(-1500); });

    const emit = (kind, label, detail) => onActivity({ kind, label, detail: detail || '' });
    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      line = line.trim();
      if (!line.startsWith('{')) return;
      let evt;
      try { evt = JSON.parse(line); } catch { return; }
      try { driver.handle(evt, st, emit); } catch { /* one odd event must not end the turn */ }
      if (st.session && st.session !== savedSession) {
        savedSession = st.session;
        onSession(st.session);
      }
    });

    proc.on('close', (code, signal) => {
      if (finished) return;
      if (cancelled) return finish({ cancelled: !cancelReason, error: cancelReason, costUsd: st.costUsd });
      if (!st.done) {
        // A saved session the CLI no longer knows: start a fresh one, once.
        if (sessionRef && !st.init && !isRetry) {
          onSession(null);
          emit('info', t('The earlier conversation could not be resumed; started a new one'), clip(stderrTail, 200));
          return attempt(null, true);
        }
        const why = signal ? t('killed by signal {signal}', { signal }) : t('exit code {code}', { code });
        const said = st.lastError || stderrTail;
        const error = said
          ? t('{name} returned no result ({why}): {detail}', { name: agent.display, why, detail: clip(said, 600) })
          : t('{name} returned no result ({why})', { name: agent.display, why });
        return finish({ error, costUsd: st.costUsd });
      }
      if (st.denied && !st.error) {
        // The CLI stopped at a permission prompt nobody could answer. Rather
        // than end the turn empty-handed, have it finish what it can, once.
        if (!askedToCarryOn && st.session) {
          askedToCarryOn = true;
          emit('error', t('An action was refused automatically'), t('Needs permission: {what}. It was told to carry on without.', { what: st.denied }));
          return attempt(st.session, true, carryOnPrompt(st.denied));
        }
        st.error = t('An action needed permission ({what}) and was refused because nobody is there to approve it, so there is no reply. Switch its permission mode to Auto in the member settings, or allow the action in its extra arguments.', { what: st.denied });
      }
      finish({ text: st.texts.join('\n\n') || null, error: st.error, costUsd: st.costUsd });
    });
  };

  attempt(member.sessionRef || null, false);
  return { cancel };
}
