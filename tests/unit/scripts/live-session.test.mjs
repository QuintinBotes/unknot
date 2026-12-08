import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyze, exitReason } from '../../../scripts/lib/live-session.mjs';

const lines = (...events) => events.map((e) => JSON.stringify(e)).join('\n');

test('a session that ends on an API error names it when stderr is empty (#637)', () => {
  const stdout = lines(
    { type: 'system', subtype: 'init' },
    { type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Credit balance is too low' }] } },
    { type: 'result', subtype: 'success', is_error: true, total_cost_usd: 0, num_turns: 1, terminal_reason: 'api_error' },
  );
  assert.equal(exitReason(1, '', analyze(stdout)), 'exit 1: api_error: Credit balance is too low');
});

test('stderr, when there is any, stays the reason; a session with neither says so', () => {
  const a = analyze(lines({ type: 'result', subtype: 'error_during_execution', terminal_reason: 'api_error' }));
  assert.equal(exitReason(2, 'boom\n', a), 'exit 2: boom');
  assert.equal(exitReason(1, '', analyze('')), 'exit 1: no stderr and no transcript');
});

test('a tool result with a crash is a failure, as before the move', () => {
  const a = analyze(lines({ type: 'user', message: { content: [{ type: 'tool_result', content: 'TypeError: x is undefined' }] } }));
  assert.deepEqual(a.failures, ['crash: TypeError: x is undefined']);
});
