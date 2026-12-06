// A test adapter whose `extract` never returns on one file, as a catastrophic regex would (#616, #618).
import { nodeFact, prov } from '../../../runtime/graph/facts.mjs';

export default {
  id: 'hang-js', kind: 'language', version: '1', capabilities: { files: ['**/*.js'] },
  extract(file) {
    if (file.path.endsWith('/hang.js')) for (;;);
    return [nodeFact('module', file.path, { path: file.path }, prov({ source_type: 'ast', source_ref: `${file.path}:1`, extractor: 'hang-js' }))];
  },
};
