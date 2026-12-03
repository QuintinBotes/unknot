// Shared plumbing for the randomized incremental-link tests (#145).

/** In-memory stand-in for runtime/graph/link-state.mjs: one publication, replaced on commit. */
export function memory() {
  let state = null;
  return (factsByFile) => {
    const inputs = new Map([...factsByFile].map(([p, f]) => [p, JSON.stringify(f)]));
    const changed = state && new Set([...inputs.keys(), ...state.inputs.keys()].filter((p) => inputs.get(p) !== state.inputs.get(p)));
    const copy = (v) => JSON.parse(JSON.stringify(v));
    let next, files, counts, refs, sums, replaceSums, selective = false, single = false;
    return {
      inc: {
        previous: state?.data ?? null,
        changed,
        files: () => { selective = true; return new Map([...state.files].map(([p, r]) => [p, copy(r)])); },
        // One row per file (link-state.mjs `kept`): a changed file's row is dropped.
        kept: () => {
          if (!changed) return null;
          selective = single = true;
          return { index: new Map(state.counts), get: (p) => (state.files.has(p) ? copy(state.files.get(p)) : undefined) };
        },
        save: (d) => { next = d; },
        saveFiles: (m, c) => { files = m; counts = c; },
        saveRefs: (m) => { refs = m; },
        // Per-file summaries (link-state.mjs `summaries`): kept apart from the results, updated by path.
        summaries: () => (changed ? new Map([...state.sums].map(([p, s]) => [p, copy(s)])) : new Map()),
        saveSummaries: (m, replace) => { sums = m; replaceSums = replace; },
        refsTo: (keys) => new Set([...state.refs].filter(([, tos]) => tos.some((t) => keys.includes(t))).map(([from]) => from)),
      },
      commit() {
        const kept = selective ? [...state.files].filter(([p]) => inputs.has(p) && !(single && changed.has(p))) : [];
        const read = selective ? [...state.refs].filter(([p]) => !changed.has(p) && !refs.has(p)) : [];
        const n = new Map([...(selective ? state.counts : [])].filter(([p]) => kept.some(([k]) => k === p)));
        for (const p of files.keys()) n.set(p, counts?.get(p) ?? 0);
        const ks = new Map(replaceSums || !state ? [] : state.sums);
        for (const [p, s] of sums ?? []) if (s) ks.set(p, copy(s)); else ks.delete(p);
        for (const p of ks.keys()) if (!inputs.has(p)) ks.delete(p);
        state = { data: copy(next), inputs, files: new Map([...kept, ...[...files].map(([p, r]) => [p, copy(r)])]), counts: n, refs: new Map([...read, ...refs]), sums: ks };
      },
    };
  };
}

/** A factsByFile that records linkers' `finish` drops, as runtime/graph/file-facts.mjs does. */
export class Finishing extends Map {
  finishers = [];
  finish(fn) { this.finishers.push(fn); }
  /** Every file as a map leaves it: the drops run on files the link did not read too. */
  done() {
    for (const [p, f] of this) for (const fn of this.finishers) fn(p, f);
    return this;
  }
}

/** A linker's output with its pages (functions included) after it, in path order. */
export const withPages = (out) => [...out, ...[...(out.pages ?? [])].sort(([a], [b]) => (a < b ? -1 : 1)).flatMap(([, v]) => (typeof v === 'function' ? v() : v))];

/** mulberry32. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
