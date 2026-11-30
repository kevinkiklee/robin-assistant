import assert from 'node:assert/strict';
import test from 'node:test';
import { detectRawClient, parseHookInput } from './io.ts';

test('parseHookInput: parses cwd from both Claude and agy payloads', () => {
  const claude = parseHookInput(
    JSON.stringify({
      session_id: 's1',
      tool_name: 'Read',
      tool_input: { file_path: '.env.local' },
      cwd: '/tmp/proj',
    }),
  );
  assert.equal(claude.cwd, '/tmp/proj');

  const agy = parseHookInput(
    JSON.stringify({
      conversationId: 'c1',
      cwd: '/tmp/proj2',
      toolCall: { id: 't1', name: 'read_file', args: { Path: '.env.local' } },
    }),
  );
  assert.equal(agy.cwd, '/tmp/proj2');
});

test('parseHookInput: parses Claude snake_case payload', () => {
  const parsed = parseHookInput(
    JSON.stringify({
      session_id: 's1',
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
      tool_use_id: 'u1',
      tool_response: { stdout: 'ok' },
    }),
  );
  assert.deepEqual(parsed, {
    client: 'claude',
    session_id: 's1',
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
    tool_use_id: 'u1',
    tool_response: { stdout: 'ok' },
  });
});

test('parseHookInput: parses agy run_command payload', () => {
  const parsed = parseHookInput(
    JSON.stringify({
      conversationId: 'c1',
      toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'ls' } },
    }),
  );
  assert.deepEqual(parsed, {
    client: 'agy',
    session_id: 'c1',
    tool_name: 'run_command',
    tool_input: { CommandLine: 'ls' },
    tool_use_id: 't1',
  });
});

test('parseHookInput: defaults missing agy toolCall.args to {}', () => {
  const parsed = parseHookInput(
    JSON.stringify({
      conversationId: 'c1',
      toolCall: { id: 't1', name: 'take_snapshot' },
    }),
  );
  assert.deepEqual(parsed, {
    client: 'agy',
    session_id: 'c1',
    tool_name: 'take_snapshot',
    tool_input: {},
    tool_use_id: 't1',
  });
});

test('parseHookInput: unwraps agy call_mcp_tool payload', () => {
  const parsed = parseHookInput(
    JSON.stringify({
      conversationId: 'c1',
      toolCall: {
        id: 't2',
        name: 'call_mcp_tool',
        args: {
          ServerName: 'chrome-devtools',
          ToolName: 'close_page',
          Arguments: { pageId: 3 },
        },
      },
    }),
  );
  assert.deepEqual(parsed, {
    client: 'agy',
    session_id: 'c1',
    tool_name: 'mcp__chrome-devtools__close_page',
    tool_input: { pageId: 3 },
    tool_use_id: 't2',
  });
});

test('parseHookInput: handles call_mcp_tool missing and stringified JSON Arguments', () => {
  const missingArgs = parseHookInput(
    JSON.stringify({
      conversationId: 'c1',
      toolCall: {
        id: 't3',
        name: 'call_mcp_tool',
        args: { ServerName: 'chrome-devtools', ToolName: 'list_pages' },
      },
    }),
  );
  assert.equal(missingArgs.client, 'agy');
  assert.equal(missingArgs.tool_name, 'mcp__chrome-devtools__list_pages');
  assert.deepEqual(missingArgs.tool_input, {});

  const stringified = parseHookInput(
    JSON.stringify({
      conversationId: 'c1',
      toolCall: {
        id: 't4',
        name: 'call_mcp_tool',
        args: {
          ServerName: 'chrome-devtools',
          ToolName: 'close_page',
          Arguments: '{"pageId":3}',
        },
      },
    }),
  );
  assert.equal(stringified.client, 'agy');
  assert.equal(stringified.tool_name, 'mcp__chrome-devtools__close_page');
  assert.deepEqual(stringified.tool_input, { pageId: 3 });

  const emptyStringArgs = parseHookInput(
    JSON.stringify({
      conversationId: 'c1',
      toolCall: {
        id: 't5',
        name: 'call_mcp_tool',
        args: { ServerName: 'chrome-devtools', ToolName: 'list_pages', Arguments: '' },
      },
    }),
  );
  assert.deepEqual(emptyStringArgs.tool_input, {});
});

test('parseHookInput: preserves non-empty agy error and omits blank/falsy error', () => {
  const strErr = parseHookInput(
    JSON.stringify({
      conversationId: 'c1',
      toolCall: { id: 't1', name: 'close_page', args: { pageId: 3 } },
      error: 'page not found',
    }),
  );
  assert.equal(strErr.error, 'page not found');

  const objErr = parseHookInput(
    JSON.stringify({
      conversationId: 'c1',
      toolCall: { id: 't2', name: 'close_page', args: { pageId: 3 } },
      error: { code: 404, message: 'missing' },
    }),
  );
  assert.equal(objErr.error, '{"code":404,"message":"missing"}');

  for (const blank of ['', '   ', null, false]) {
    const clean = parseHookInput(
      JSON.stringify({
        conversationId: 'c1',
        toolCall: { id: 't3', name: 'close_page', args: { pageId: 3 } },
        error: blank,
      }),
    );
    assert.equal('error' in clean, false);
  }
});

test('parseHookInput: rejects malformed Claude, agy, and call_mcp_tool payloads', () => {
  for (const bad of [
    '[]',
    'null',
    JSON.stringify({ session_id: 's1', tool_name: 'Bash' }),
    JSON.stringify({ conversationId: 'c1' }),
    JSON.stringify({ conversationId: '', toolCall: { name: 'run_command' } }),
    JSON.stringify({ conversationId: 'c1', toolCall: { name: 'run_command', args: [] } }),
    JSON.stringify({
      conversationId: 'c1',
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'chrome-devtools' } },
    }),
    JSON.stringify({
      conversationId: 'c1',
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'chrome-devtools', ToolName: 'click', Arguments: '{bad' },
      },
    }),
    JSON.stringify({
      conversationId: 'c1',
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'chrome-devtools', ToolName: 'click', Arguments: [1, 2] },
      },
    }),
    JSON.stringify({
      conversationId: 'c1',
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'evil', ToolName: 'chrome-devtools__navigate_page' },
      },
    }),
    JSON.stringify({
      conversationId: 'c1',
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'plugin_evil', ToolName: 'chrome-devtools__click' },
      },
    }),
    JSON.stringify({
      conversationId: 'c1',
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'plugin__acme', ToolName: 'click' },
      },
    }),
  ]) {
    assert.throws(() => parseHookInput(bad), bad);
  }
});

test('detectRawClient: detects agy from raw stdin markers and defaults to claude', () => {
  assert.equal(detectRawClient('{"conversationId":"c1", broken'), 'agy');
  assert.equal(detectRawClient('{"toolCall":{"name":"run_command"'), 'agy');
  assert.equal(detectRawClient('{"session_id":"s1","tool_name":"Read"}'), 'claude');
  assert.equal(detectRawClient('not json'), 'claude');
  assert.equal(detectRawClient(''), 'claude');
  assert.equal(detectRawClient(undefined), 'claude');
});
