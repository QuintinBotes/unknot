import { EXTRACTOR } from './config.mjs';
// JavaScript / TypeScript discovery adapter (spec §9, §11.1, §15A.10, §22).
//
// Reads text only: it never executes repository code and never touches the network. The
// tokenizer, structural pass, framework detectors and resolver live beside this file; this
// module is the adapter contract (adapters/README.md) that ties them together.

import { extractFile } from './extract.mjs';
import { linkFacts } from './link.mjs';
import { LANGUAGE_IDS, adapterGlobs } from '../../../runtime/graph/languages.mjs';

export default {
  id: LANGUAGE_IDS.JAVASCRIPT,
  version: '0.1.21',
  kind: 'language',
  capabilities: {
    statement_flow: true,
    get files() {
      return [...adapterGlobs(LANGUAGE_IDS.JAVASCRIPT), '**/package.json', '**/tsconfig*.json', '**/jsconfig.json'];
    },
    executes: [],
    network: false,
  },

  /** Per-file extraction: pure, deterministic, cached by the runtime. */
  extract(file, text, ctx) {
    return extractFile(file, text, ctx);
  },

  // Link reads only the files this adapter extracted, each when needed (#145 M4).
  linkFactSource: { extractor: EXTRACTOR },
  linkInput: { own: true, single: true, indexed: true },

  /** Cross-file linking over the cached per-file facts. */
  link(ctx) {
    return linkFacts(ctx);
  },
};
