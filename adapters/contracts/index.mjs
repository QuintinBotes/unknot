// Contracts adapter: API, event and schema definitions (spec §9.4 step 6, §10.1). It declares
// what the system promises; `link` compares that promise with the endpoints language adapters
// found in code and marks the gaps either way:
//   undocumented   an endpoint in code that no contract of the same family lists
//   unimplemented  a contract endpoint with no implementation in code
// Both are heuristic (path styles differ between frameworks), hence confidence 'medium'.

import { parseYAML } from '../../runtime/core/yaml.mjs';
import { digest } from '../../runtime/core/canonical.mjs';
import { nodeFact } from '../../runtime/graph/facts.mjs';
import { fileSummaries } from '../../runtime/graph/link-state.mjs';
import {
  ID, VERSION, EXTRACTOR, P, isObj, basename, uniqSorted, capFacts,
} from './util.mjs';
import {
  parseOpenApi, parseAsyncApi, parsePact, parseAvro, parseJsonSchema,
} from './structured.mjs';
import { parseGraphql, parseProto } from './idl.mjs';
import { languageForPath, globsFor, codeLanguageIds } from '../../runtime/graph/languages.mjs';
import { messagingCandidates, channelFacts, constantResolver, constantsOf } from '../language/messaging-ops.mjs';
import { MAX_TEXT } from '../language/contract-scan.mjs';
import { graphqlCandidates, rpcCandidates, queryClientFacts } from '../language/rpc-ops.mjs';

/** Endpoints only compare within a family: HTTP verbs, GRAPHQL, RPC. */
function family(id) {
  const m = /^endpoint:([A-Z]+) /.exec(id);
  if (!m) return null;
  return m[1] === 'GRAPHQL' || m[1] === 'RPC' ? m[1] : 'HTTP';
}

// Bump when what `summaryOf` keeps changes: a kept state of another version reads every file again.
const STATE = 1;
const ownModule = (f) => f.kind === 'node' && f.type === 'module' && f.provenance.extractor === EXTRACTOR;
const isChannel = (f) => f.provenance.extractor === EXTRACTOR && (f.attrs?.kind === 'messaging_channel'
  || (f.kind === 'edge' && ['PUBLISHES', 'CONSUMES'].includes(f.type) && f.attrs?.channel_type));

/**
 * What link reads of a file, kept between maps so a re-map reads only the files that changed (#569): `e` its
 * endpoints, `m` the candidates of this adapter's module, `k` the constants it defines. Null when none.
 */
function summaryOf(facts) {
  const s = {};
  const e = facts.filter((f) => f.kind === 'node' && f.type === 'endpoint');
  if (e.length) s.e = structuredClone(e);
  const module = facts.find(ownModule);
  if (module) s.m = structuredClone({ messaging: module.attrs.messaging_candidates ?? [], clients: module.attrs.query_clients ?? [] });
  const k = constantsOf(facts);
  if (k.length) s.k = k;
  return Object.keys(s).length ? s : null;
}

export default {
  id: ID,
  version: VERSION,
  kind: 'contracts',
  capabilities: {
    get files() { return [
      '**/openapi*.{yaml,yml,json}', '**/swagger*.{yaml,yml,json}', '**/*.openapi.{yaml,yml,json}', '**/asyncapi*.{yaml,yml,json}',
      ...globsFor(codeLanguageIds()), '**/*.graphql', '**/*.gql', '**/schema.graphqls', '**/*.proto', '**/*.avsc', '**/*.schema.json', '**/pact*/**/*.json', '**/pacts/*.json',
    ]; },
    executes: [],
    network: false,
  },

  extract(file, text) {
    const { path } = file;
    if (/\.(graphql|gql|graphqls)$/.test(path)) {
      const candidates = graphqlCandidates(text);
      return capFacts([...parseGraphql(path, text), ...(candidates.length ? [nodeFact('module', path, { path, attrs: { query_clients: candidates } }, P(path, 1, 'medium', 'inference'))] : [])]);
    }
    if (path.endsWith('.proto')) return parseProto(path, text);
    const lang = languageForPath(path)?.id;
    if (lang && codeLanguageIds().includes(lang)) {
      const messaging = messagingCandidates(path, text, lang);
      const clients = rpcCandidates(text, lang);
      if (!messaging.length && !clients.length) return [];
      const pv = (line) => P(path, line, 'medium', 'inference');
      return capFacts([nodeFact('module', path, { path, attrs: { messaging_candidates: messaging, query_clients: clients, ...(text.length > MAX_TEXT ? { truncated: true } : {}) } }, pv(1)),
        ...messaging.flatMap((c) => channelFacts(path, c, pv))]);
    }
    if (path.endsWith('.avsc')) return parseAvro(path, JSON.parse(text));
    const doc = path.endsWith('.json') ? JSON.parse(text) : parseYAML(text, { filename: path });
    if (!isObj(doc)) return [];
    // Content decides: a file named openapi-config.json is not a contract.
    if (typeof doc.openapi === 'string' || typeof doc.swagger === 'string') return parseOpenApi(path, doc);
    if (typeof doc.asyncapi === 'string') return parseAsyncApi(path, doc);
    if (isObj(doc.consumer) && isObj(doc.provider)) return parsePact(path, doc);
    if (basename(path).endsWith('.schema.json')) return parseJsonSchema(path, doc);
    return [];
  },

  // Without facts of its own link makes nothing (#145 M4); with them it reads every file.
  linkInput: { gate: (f) => f.provenance?.extractor === EXTRACTOR },

  link(ctx) {
    // No facts of its own: nothing to compare, and the kept summaries stay those of the last link.
    if (!ctx.factsByFile?.size) return [];
    const { sums, save } = fileSummaries(ctx, STATE, summaryOf);
    const paths = [...sums.keys()].sort();
    const nodes = paths.flatMap((path) => sums.get(path).e ?? []);
    const isContract = (n) => n.provenance.extractor === EXTRACTOR && n.attrs.from_contract;
    // Neither this adapter nor ownership (Backstage `endpoint:api:`) describes code.
    const isCode = (n) => !n.provenance.extractor.startsWith('contracts@') && !n.provenance.extractor.startsWith('ownership@');

    const contract = new Map(); // id -> artifacts declaring it (non-concrete only)
    const pact = new Set();
    const contractNodes = new Map();
    for (const n of nodes.filter(isContract)) {
      if (n.attrs.concrete) { pact.add(n.id); continue; }
      if (!contract.has(n.id)) contract.set(n.id, new Set());
      contract.get(n.id).add(n.attrs.declared_in);
      contractNodes.set(n.id, n);
    }
    const code = new Map(nodes.filter(isCode).map((n) => [n.id, n]));
    const contractFamilies = new Set([...contract.keys()].map(family));
    const codeFamilies = new Set([...code.keys()].map(family));
    const out = [];
    const channels = new Map();
    const constants = new Map(paths.filter((path) => sums.get(path).k).map((path) => [path, sums.get(path).k]));
    for (const path of paths) {
      const module = sums.get(path).m;
      if (!module) continue;
      const pv = (line) => P(path, line, 'medium', 'inference');
      if (module.messaging.length) {
        // Rebuild only this adapter's channel facts; literals/constant definitions are now available.
        const resolve = constantResolver(constants, path);
        channels.set(path, module.messaging.flatMap((c) => channelFacts(path, c, pv, resolve)));
      }
      const clientFacts = [];
      for (const c of module.clients) {
        if (clientFacts.length + 2 > 5000) { clientFacts[0].attrs.truncated = true; break; }
        clientFacts.push(...queryClientFacts(path, c, nodes, pv, 5000 - clientFacts.length));
      }
      out.push(...clientFacts);
    }
    const drop = (path, facts) => {
      const module = facts.find(ownModule);
      if (!module) return;
      delete module.attrs.messaging_candidates;
      delete module.attrs.query_clients;
    };
    if (ctx.factsByFile.finish) ctx.factsByFile.finish(drop);
    else for (const [path, facts] of ctx.factsByFile) drop(path, facts);
    const rebuilt = (path, facts) => [...facts.filter((f) => !isChannel(f)), ...structuredClone(channels.get(path))];
    if (ctx.factsByFile.rewritePages) ctx.factsByFile.rewritePages(new Map([...channels].map(([path, fs]) => [path, digest(fs).slice(7, 23)])), rebuilt);
    else for (const path of channels.keys()) ctx.factsByFile.set(path, rebuilt(path, ctx.factsByFile.get(path)));
    save({});
    const key = (id) => id.slice('endpoint:'.length);

    for (const [id, n] of [...code].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const fam = family(id);
      if (!fam) continue;
      const arts = contract.get(id);
      if (arts) {
        const list = uniqSorted([...arts]);
        out.push(nodeFact('endpoint', key(id), {
          name: n.name,
          path: n.path,
          attrs: { contract: list[0], ...(list.length > 1 ? { contracts: list } : {}), ...(pact.has(id) ? { contract_tested: true } : {}) },
        }, P(list[0], 1, 'medium', 'inference')));
      } else if (contractFamilies.has(fam)) {
        out.push(nodeFact('endpoint', key(id), {
          name: n.name,
          path: n.path,
          attrs: { undocumented: true, ...(pact.has(id) ? { contract_tested: true } : {}) },
        }, P(n.path ?? '', 1, 'medium', 'inference')));
      } else if (pact.has(id)) {
        out.push(nodeFact('endpoint', key(id), { name: n.name, path: n.path, attrs: { contract_tested: true } }, P(n.path ?? '', 1, 'medium', 'inference')));
      }
    }
    for (const [id, arts] of [...contract].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (code.has(id) || !codeFamilies.has(family(id))) continue;
      const list = uniqSorted([...arts]);
      out.push(nodeFact('endpoint', key(id), {
        name: contractNodes.get(id).name,
        attrs: { unimplemented: true },
      }, P(list[0], 1, 'medium', 'inference')));
    }
    return out;
  },
};
