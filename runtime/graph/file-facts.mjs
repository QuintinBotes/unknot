// Every mapped file's facts as a Map in path order, each file decoded when first read (#145 M4).
// Iterating the whole map decodes every file (counted as `all`); `get` decodes one. A linker that
// drops link-only attributes from the files it reads registers `finish(fn)`, which runs on every
// file read later too, so a file no linker read projects as a full link leaves it.
export class FileFacts extends Map {
  #src; #paths; #finishers = []; #handed = new Map();
  #pageRewrites = new Map();
  #staged; #edits = new Map();
  /** `src` is lazyExtractions' reader; `paths` the mapped paths, sorted. */
  constructor(src, paths, staged) {
    super();
    this.#src = src;
    this.#paths = paths;
    this.#staged = staged;
  }
  get size() { return this.#paths.length; }
  has(path) { return super.has(path) || this.#src.has(path); }
  get(path) {
    if (super.has(path)) return super.get(path);
    if (!this.#src.has(path)) return undefined;
    const edit = this.#edits.get(path);
    let facts = edit === undefined ? this.#src.of(path) : JSON.parse(this.#staged.get(path, ''));
    for (const { fn, rewrite } of this.#finishers.slice(edit ?? 0)) {
      if (rewrite) facts = rewrite.has(path) ? fn(path, facts) : facts;
      else fn(path, facts);
    }
    if (!this.#staged) this.#handed.set(path, [facts, facts.length]);
    this.#remember(path, facts);
    return facts;
  }
  #remember(path, facts) {
    super.set(path, facts);
    if (this.#staged && super.size > 64) super.delete(super.keys().next().value);
    return this;
  }
  set(path, facts) {
    if (this.#staged) {
      this.#staged.put(path, '', JSON.stringify(facts));
      this.#edits.set(path, this.#finishers.length);
    }
    return this.#remember(path, facts);
  }
  release() { if (this.#staged) super.clear(); }
  get staged() { return Boolean(this.#staged); }
  keys() { return this.#paths.values(); }
  *entries() {
    if (this.#staged) {
      for (const path of this.#paths) yield [path, this.#src.asAll(() => this.get(path))];
      return;
    }
    this.#src.decodeAll(this.#paths.filter((p) => !super.has(p)));
    for (const path of this.#paths) yield [path, this.get(path)];
  }
  *values() { for (const [, facts] of this.entries()) yield facts; }
  [Symbol.iterator]() { return this.entries(); }
  forEach(fn, self) { for (const [k, v] of this.entries()) fn.call(self, v, k, this); }
  /** Runs `fn(path, facts)` on every file read so far and every file read from now on. */
  finish(fn) {
    this.#finishers.push({ fn });
    for (const [path, facts] of super.entries()) fn(path, facts);
  }
  /** Replay a linker's page replacements on demand, with their own projection signatures. */
  rewritePages(signatures, fn) {
    if (!signatures.size) return;
    this.#finishers.push({ fn, rewrite: signatures });
    for (const [path, sig] of signatures) {
      this.#pageRewrites.set(path, `${this.pageSignature(path)}@${sig}`);
      if (!super.has(path)) continue;
      const facts = super.get(path);
      const replacement = fn(path, facts);
      const handed = this.#handed.get(path);
      // Other linkers' edits still need the ordinary mutation tracking.
      if (handed?.[0] === facts && handed[1] === facts.length) this.#handed.set(path, [replacement, replacement.length]);
      super.set(path, replacement);
    }
  }
  get hasPageRewrites() { return this.#pageRewrites.size > 0; }
  pageSignature(path) { return this.#pageRewrites.get(path) ?? ''; }
  /** Runs the registered finishers on `facts`, a copy of some of `path`'s. */
  finishing(path, facts) {
    for (const { fn, rewrite } of this.#finishers) if (!rewrite) fn(path, facts);
    return facts;
  }
  /** Files read whose fact list a linker replaced or extended. */
  mutated() {
    if (this.#staged) return new Set(this.#edits.keys());
    const out = new Set();
    for (const [path, facts] of super.entries()) {
      const h = this.#handed.get(path);
      if (!h || h[0] !== facts || h[1] !== facts.length) out.add(path);
    }
    return out;
  }
  /** Adapter `id`'s facts of `path` alone: the same objects the file's facts hold once read (#145 M4). */
  part(path, id) {
    if (this.#staged) return this.finishing(path, this.#src.part(path, id));
    return super.has(path) ? this.#src.part(path, id) : this.finishing(path, this.#src.part(path, id));
  }
  /** The files adapter `id` extracted facts from. */
  extractedBy(id) { return this.#paths.filter((p) => this.#src.hasPart(p, id)); }
  /** Files read so far. */
  loaded() { return super.keys(); }
  /** The files in `paths` (sorted), read and written through this map; `part` reads only that adapter's facts. */
  subset(paths, part, read) { return new FactsView(this, paths, read ?? (part && ((path) => this.part(path, part)))); }
  /** Every file, for a step that reads them all: what it decodes is counted as `all`. */
  every() { return new FactsView(this, this.#paths, (path) => this.#src.asAll(() => this.get(path)), true); }
}

class FactsView extends Map {
  #all; #paths; #in; #get; #whole;
  constructor(all, paths, get, whole = false) {
    super();
    this.#all = all;
    this.#paths = paths;
    this.#in = new Set(paths);
    this.#get = get ?? ((path) => all.get(path));
    this.#whole = whole;
  }
  get size() { return this.#paths.length; }
  get staged() { return this.#all.staged; }
  has(path) { return this.#in.has(path); }
  get(path) { return this.#in.has(path) ? this.#get(path) : undefined; }
  set(path, facts) { this.#all.set(path, facts); return this; }
  keys() { return this.#paths.values(); }
  *entries() {
    if (this.#whole) yield* this.#all.entries(); // in page order
    else for (const path of this.#paths) yield [path, this.get(path)];
  }
  *values() { for (const [, facts] of this.entries()) yield facts; }
  [Symbol.iterator]() { return this.entries(); }
  forEach(fn, self) { for (const [k, v] of this.entries()) fn.call(self, v, k, this); }
  finish(fn) { this.#all.finish(fn); }
  rewritePages(signatures, fn) { this.#all.rewritePages(signatures, fn); }
}
