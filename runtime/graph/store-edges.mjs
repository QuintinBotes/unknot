// SQLite BINARY orders UTF-8 by Unicode scalar value. JavaScript's default comparison
// has the same order for BMP strings, but supplementary characters sort differently.
function codePointOrder(a, b) {
  for (let i = 0; i < a.length && i < b.length; i++) {
    const x = a.codePointAt(i), y = b.codePointAt(i);
    if (x !== y) return x - y;
    if (x > 0xffff) i++;
  }
  return a.length - b.length;
}
const bmpOrder = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const supplementary = /[\u{10000}-\u{10ffff}]/u;

// Let SQLite filter by type before decoding rows. For a full traversal, read the name
// dictionary once and sort within each leading segment of the edge ID. Segments end
// at the first "|" so even a type containing that character is ordered correctly.
export function* storedEdges(store, nodes, types) {
  if (types || !store.get?.("SELECT 1 AS present FROM sqlite_master WHERE name='edge_rows' AND type IN ('table','view')")) {
    const only = types ? ` WHERE type IN (${types.map(() => '?').join(', ')})` : '';
    for (const r of store.iterate(`SELECT * FROM edges${only} ORDER BY id,src,type,dst`, ...(types ?? []))) {
      yield { id: r.id, type: r.type, from: r.src, to: r.dst, attrs: JSON.parse(r.attrs), label: r.label, fact_ids: JSON.parse(r.fact_ids) };
    }
    return;
  }

  const names = new Map();
  let unicode = false;
  for (const { n, name } of store.iterate('SELECT n,name FROM edge_names')) {
    names.set(n, nodes.get(name)?.id ?? name);
    unicode ||= supplementary.test(name);
  }
  let group = [];
  let prefix;
  const sortGroup = () => {
    const cmp = unicode ? codePointOrder : bmpOrder;
    return group.sort((a, b) => cmp(a.id, b.id) || cmp(a.from, b.from) || cmp(a.type, b.type) || cmp(a.to, b.to));
  };
  const rows = store.iterate(`SELECT src_key,type,dst_key,attrs,label,fact_ids,
    substr(type||'|',1,instr(type||'|','|')) AS prefix FROM edge_rows ORDER BY prefix`);
  for (const r of rows) {
    if (r.prefix !== prefix) {
      yield* sortGroup();
      group = [];
      prefix = r.prefix;
    }
    unicode ||= supplementary.test(r.type);
    const from = names.get(r.src_key), to = names.get(r.dst_key);
    group.push({ id: [r.type, from, to].join('|'), type: r.type, from, to, attrs: JSON.parse(r.attrs), label: r.label, fact_ids: JSON.parse(r.fact_ids) });
  }
  yield* sortGroup();
}
