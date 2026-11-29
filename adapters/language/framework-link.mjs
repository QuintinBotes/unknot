// Only build cross-file route, ORM and interface indexes for the kinds of evidence
// produced by this extractor. Active passes still see the full graph, including
// declarations in files that do not themselves register a route or perform a query.
import { routeGroups, serverInterfaces } from './http-ops.mjs';
import { ormAccess } from './orm-maps.mjs';

export function* linkFrameworks(files, prefix, normalize, ormSource, interfaceSource, opts) {
  let routes = false, orm = false, clients = false;
  for (const facts of files.values()) {
    for (const f of facts) {
      if (f.kind !== 'node') continue;
      const a = f.attrs;
      if (f.type === 'module') {
        if (!String(f.provenance?.extractor ?? '').startsWith(prefix)) continue;
        routes ||= Boolean(a.route_calls || a.route_mounts);
        // Presence matters even for empty evidence: the ORM linker removes these
        // extraction-only fields from the projected module.
        orm ||= 'orm_classes' in a || 'orm_entities' in a || 'orm_members' in a || 'orm_access' in a;
      } else if (f.type === 'endpoint' && a?.route_group) {
        routes ||= String(f.provenance?.extractor ?? '').startsWith(prefix);
      } else if (f.type === 'contract' && a?.kind === 'http_client') {
        clients ||= String(f.provenance?.extractor ?? '').startsWith(prefix);
      }
    }
    if (routes && orm && clients) break;
  }
  if (routes) routeGroups(files, prefix, normalize);
  if (orm) yield* ormAccess(files, prefix, ormSource, opts);
  if (clients) yield* serverInterfaces(files, prefix, interfaceSource);
}
