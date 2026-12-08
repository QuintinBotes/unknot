// Reads a headless Claude Code session's stream-json transcript for scripts/live-suite.mjs.

export const CRASH = /node:internal|Unhandled 'error' event|\b(TypeError|RangeError|ReferenceError|SyntaxError): |Traceback \(most recent call last\)|UK_INTERNAL/;
// A map notice, or the fallback notice itself. Not "read lexically" alone: languages without
// a full parser (Rust, Go) are always read lexically, and their findings say so.
const DEGRADED = /"notices"\s*:|were read lexically, with lower confidence/;

export function analyze(stdout) {
  const a = { result: null, cost: 0, turns: 0, failures: [], warnings: [], terminal: null, last: null };
  for (const line of String(stdout ?? '').split('\n')) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === 'result') Object.assign(a, { result: e.subtype, cost: e.total_cost_usd ?? 0, turns: e.num_turns ?? 0, terminal: e.terminal_reason ?? null });
    if (e.type === 'assistant') {
      const text = (e.message?.content ?? []).map((c) => c?.text ?? '').join(' ').trim();
      if (text) a.last = text;
    }
    if (e.type !== 'user') continue;
    for (const c of e.message?.content ?? []) {
      if (c?.type !== 'tool_result') continue;
      const text = typeof c.content === 'string' ? c.content : (c.content ?? []).map((x) => x?.text ?? '').join(' ');
      const short = text.replace(/\s+/g, ' ').slice(0, 200);
      if (CRASH.test(text)) a.failures.push(`crash: ${short}`);
      else if (DEGRADED.test(text)) a.failures.push(`degraded analysis: ${short}`);
      else if (c.is_error) a.warnings.push(/hook error/.test(text) ? `hook denial: ${short}` : `tool error: ${short}`);
    }
  }
  return a;
}

/** Why a session exited non-zero: its stderr, else the transcript's end reason and last message (#637). */
export function exitReason(status, stderr, a) {
  const why = String(stderr ?? '').trim().slice(-200)
    || [a.terminal && a.terminal !== 'completed' ? a.terminal : null, a.last?.replace(/\s+/g, ' ').slice(0, 200)].filter(Boolean).join(': ');
  return `exit ${status}: ${why || 'no stderr and no transcript'}`;
}
