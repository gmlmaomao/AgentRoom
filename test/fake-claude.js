#!/usr/bin/env node
// Stands in for `claude -p --output-format stream-json` in the tests.
// FAKE_MODE: echo (default) | mention:<name> | silent | fail | stale | slow
import fs from 'node:fs';

const args = process.argv.slice(2);
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;

const mode = process.env.FAKE_MODE || 'echo';
const resumed = arg('--resume');
const sid = resumed || arg('--session-id') || 'no-session';
if (process.env.FAKE_LOG) {
  fs.appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ args, prompt, cwd: process.cwd(), claudecode: process.env.CLAUDECODE || null })}\n`);
}
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

if (mode === 'stale' && resumed) {
  process.stderr.write(`No conversation found with session ID: ${resumed}\n`);
  process.exit(1);
}

out({ type: 'system', subtype: 'hook_started', session_id: sid });
out({ type: 'system', subtype: 'init', session_id: sid, model: 'fake-model', permissionMode: arg('--permission-mode') });
out({ type: 'assistant', session_id: sid, parent_tool_use_id: null, message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'echo hi' } }] } });

if (mode === 'slow') await new Promise((r) => setTimeout(r, 60_000));
if (mode === 'fail') {
  out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom', session_id: sid });
  process.exit(1);
}

let text = `echo from ${process.env.AGENTROOM_AGENT}`;
if (mode === 'silent') text = '[silent]';
if (mode.startsWith('mention:')) text = `@${mode.slice(8)} your turn`;
// Like the real CLI, a resumed session reports the running total of the session.
out({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: sid, total_cost_usd: resumed ? 0.04 : 0.01 });
