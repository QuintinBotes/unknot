// Optional statement-flow evidence is scoped to a single function. The adapters resolve names
// in that scope and admit only local operations. A missing or incomplete body cannot prove liveness.
export const FLOW_LIMIT = 256;
const binding = (name) => typeof name === 'string' && name.length > 0;
const incomplete = () => ({ reason: 'The adapter supplied incomplete statement or binding evidence.' });

export function extractionRegion(flow) {
  if (!flow) return { reason: 'No parser-backed statement and binding evidence is available.' };
  if (typeof flow.reason === 'string' && flow.reason) return { reason: flow.reason };
  const { statements, parameters } = flow;
  if (!Array.isArray(parameters) || !parameters.every(binding) || !Array.isArray(statements)) return incomplete();
  if (!statements.length || statements.length > FLOW_LIMIT) return { reason: 'Statement evidence is empty or exceeds the analysis limit.' };
  const bindings = new Map(parameters.map((name) => [name, -1]));
  const lastUse = [];
  const sources = [];
  for (const [index, statement] of statements.entries()) {
    if (!statement || !Array.isArray(statement.reads) || !statement.reads.every(binding) ||
        (statement.write !== null && !binding(statement.write))) return incomplete();
    if (statement.effect !== 'local') return { reason: 'An operation has unresolved or external effects.' };
    if (statement.exit !== 'next' && statement.write !== null) return incomplete();
    if (!['next', 'guard'].includes(statement.exit) && !(statement.exit === 'return' && index === statements.length - 1)) {
      return { reason: 'Control can leave the proposed sequence before its final statement.' };
    }
    if (!Number.isInteger(statement.start) || !Number.isInteger(statement.end) || statement.start < 1 || statement.end < statement.start ||
        (index && statements[index - 1].end >= statement.start)) return { reason: 'The statements do not have separate, complete source-line ranges.' };
    const dependencies = [];
    for (const name of statement.reads) {
      if (!bindings.has(name)) return { reason: 'The binding of ' + name + ' is unresolved.' };
      const definition = bindings.get(name);
      if (definition >= 0) lastUse[definition] = index;
      dependencies.push(definition);
    }
    sources.push(dependencies);
    if (statement.write) bindings.set(statement.write, index);
  }

  // Walk backward from each possible output through its reaching definitions. Only a contiguous
  // chain that contributes to that value is eligible. Constant setup remains in the caller.
  let best;
  for (let end = 1; end < statements.length - 1; end++) {
    if (!statements[end].write || !(lastUse[end] > end)) continue;
    const needed = new Set([end]);
    for (let start = end; start >= 0 && needed.has(start); start--) {
      const row = statements[start];
      if (!row.write || !row.reads.length || (start < end && lastUse[start] > end)) break;
      for (const dep of sources[start]) if (dep >= 0) needed.add(dep);
      if (start < end && (!best || end - start > best.end - best.start)) best = { start, end };
    }
  }
  if (!best) return { reason: 'No contiguous chain of local assignments has one live output.' };
  const inputs = new Set();
  for (let i = best.start; i <= best.end; i++) {
    statements[i].reads.forEach((name, k) => { if (sources[i][k] < best.start) inputs.add(name); });
  }
  return { start: statements[best.start].start, end: statements[best.end].end, inputs: [...inputs].sort(),
    outputs: [statements[best.end].write] };
}
