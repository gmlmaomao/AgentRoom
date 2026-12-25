#!/usr/bin/env node
// Stands in for `codex exec [resume] --json ... [<thread id>] -` in the tests.
// The events are copied from codex-cli 0.177.
import fs from 'node:fs';

const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE || 'codex';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;

const resume = args[1] === 'resume';
const thread = resume ? args.at(-2) : 'thread-new';
if (process.env.FAKE_LOG) {
  fs.appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ args, prompt, cwd: process.cwd(), path: process.env.PATH })}\n`);
}
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const item = (type, it) => out({ type, item: it });

if (resume && thread === 'gone-thread') {
  process.stderr.write(`Error: thread/resume: thread/resume failed: no rollout found for thread id ${thread} (code -32600)\n`);
  process.exit(1);
}

out({ type: 'thread.started', thread_id: thread });
out({ type: 'turn.started' });

if (mode === 'codex-fail') {
  out({ type: 'error', message: 'Reconnecting... 1/5' });
  out({ type: 'turn.failed', error: { message: 'stream disconnected before completion' } });
  process.exit(1);
}

item('item.completed', { id: 'item_0', type: 'agent_message', text: 'Looking at the notes first.', phase: mode === 'codex-nophase' ? undefined : 'commentary' });
const cmd = { id: 'item_1', type: 'command_execution', command: "/bin/zsh -lc 'cat notes.md'", aggregated_output: '', exit_code: null, status: 'in_progress' };
item('item.started', cmd);
item('item.completed', { ...cmd, aggregated_output: 'cat: notes.md: No such file or directory\n', exit_code: 1, status: 'failed' });
const call = { id: 'item_2', type: 'mcp_tool_call', server: 'agentroom', tool: 'task_create', arguments: { title: 'write notes' }, result: null, error: null, status: 'in_progress' };
item('item.started', call);
item('item.completed', { ...call, result: { content: [{ type: 'text', text: 'Created task #1.' }] }, status: 'completed' });
item('item.completed', { id: 'item_3', type: 'file_change', changes: [{ path: 'notes.md', kind: 'add' }], status: 'completed' });
item('item.completed', { id: 'item_4', type: 'agent_message', text: 'reply from codex', phase: mode === 'codex-nophase' ? undefined : 'final_answer' });
out({ type: 'turn.completed', usage: { input_tokens: 32861, cached_input_tokens: 27511, output_tokens: 53, reasoning_output_tokens: 0 } });
