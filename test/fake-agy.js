#!/usr/bin/env node
// Stands in for `agy --output-format stream-json -p <prompt>` in the tests.
import fs from 'node:fs';

const args = process.argv.slice(2);
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const cid = arg('--conversation') || 'conv-new';
const prompt = arg('-p') || '';
if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ args, prompt })}\n`);
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const step = (s) => out({ event: 'step_update', step_update: { conversation_id: cid, ...s } });

out({ event: 'init', conversation_id: cid, init: { cwd: process.cwd(), permission_mode: 'accept-edits' } });
step({ step_index: 0, state: 'DONE', step_type: 'user_input' });
const tool = { step_type: 'tool', tool_info: { name: 'read_file', parameters: { Path: '/tmp/notes.md' } } };
step({ step_index: 1, state: 'ACTIVE', ...tool });
step({ step_index: 1, state: 'DONE', ...tool });
// denied: every run stops at a permission prompt. denied-once: only the first.
if (process.env.FAKE_MODE === 'denied' || (process.env.FAKE_MODE === 'denied-once' && !arg('--conversation'))) {
  // What the real CLI does when a tool needs a permission nobody can grant.
  const call = { step_type: 'tool', tool_name: 'call_mcp_tool', tool_info: { name: 'call_mcp_tool', parameters: { ServerName: 'agentroom', ToolName: 'room_list', Arguments: {} } } };
  step({ step_index: 2, state: 'ACTIVE', ...call });
  step({ step_index: 2, state: 'ERROR', ...call, tool_info: { ...call.tool_info, error: { type: 'TOOL_ERROR', message: 'permission check failed for mcp "agentroom/room_list"\nDo not retry.' } } });
  out({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: '', denied_actions: [{ action: 'mcp', display_name: 'McpTool' }] } });
  process.exit(0);
}
step({ step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'reply from ' });
step({ step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'agy' });
out({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'reply from agy\n', num_turns: 1 } });
