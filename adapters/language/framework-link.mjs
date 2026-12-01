// Only build cross-file route, ORM and interface indexes for the kinds of evidence
// produced by this extractor. Active passes still see the full graph, including
// declarations in files that do not themselves register a route or perform a query.
import { routeGroups, serverInterfaces } from './http-ops.mjs';
import { ormAccess } from './orm-maps.mjs';

/**
 * Whether module attributes `a` hold ORM evidence that can link anything (ormAccess): an entity, a
 * member or access, or a mapped superclass. Classes with bases alone only make it drop the attributes.
 */
export const ormEvidence = (a) => Boolean(a?.orm_access?.length || a?.orm_entities?.length || a?.orm_members?.length || a?.orm_classes?.some((c) => c.ab?.length));
export const ORM_KEYS = ['orm_classes', 'orm_entities', 'orm_members', 'orm_access'];

export function* linkFrameworks(files, prefix, normalize, ormSource, interfaceSource, opts) {
  const routeInputs = [];
  let groupedEndpoints = false, orm = false, clients = false;
  for (const facts of files.values()) {
    for (const f of facts) {
      if (f.kind !== 'node') continue;
      const a = f.attrs;
      if (f.type === 'module') {
        if (!String(f.provenance?.extractor ?? '').startsWith(prefix)) continue;
        if (!groupedEndpoints && (a.route_calls || a.route_mounts)) routeInputs.push(a);
        // Presence matters even for empty evidence: the ORM linker removes these
        // extraction-only fields from the projected module.
        orm ||= 'orm_classes' in a || 'orm_entities' in a || 'orm_members' in a || 'orm_access' in a;
      } else if (f.type === 'endpoint' && a?.route_group) {
        groupedEndpoints ||= String(f.provenance?.extractor ?? '').startsWith(prefix);
      } else if (f.type === 'contract' && a?.kind === 'http_client') {
        clients ||= String(f.provenance?.extractor ?? '').startsWith(prefix);
      }
    }
    if (groupedEndpoints && orm && clients) break;
  }
  if (groupedEndpoints) {
    routeGroups(files, prefix, normalize);
  } else {
    // A call can be a router argument even in a repository that declares no
    // grouped endpoint. Consume its extraction fields before projection.
    for (const attrs of routeInputs) {
      delete attrs.route_calls;
      delete attrs.route_mounts;
    }
  }
  // `opts.orm === false`: the adapter links ORM access itself, file by file.
  if (orm && opts?.orm !== false) yield* ormAccess(files, prefix, ormSource, opts);
  if (clients) yield* serverInterfaces(files, prefix, interfaceSource);
}
