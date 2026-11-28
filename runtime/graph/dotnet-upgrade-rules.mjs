// Legacy framework surfaces to review when moving to the modern .NET shared framework.
// Lexical matches can also refer to a compatibility package or an application-defined type.
export const RULESET_VERSION = 1;
const web = 'Review the ASP.NET Core request pipeline or System.Web adapters.';
const workflow = 'Review workflow hosting and the available workflow runtimes.';
const remoting = 'Review process boundaries and IPC or network transports.';

export const DOTNET_RULES = [
  // System.Web also contains portable types such as HttpUtility. Only the listed types
  // imply classic ASP.NET. A bare namespace import is recorded as supporting evidence.
  { symbol: 'System.Web', types: ['HttpContext', 'HttpApplication', 'HttpRuntime', 'HttpRequest', 'HttpResponse', 'IHttpModule', 'IHttpHandler', 'HttpServerUtility'], hint: web, mixed: true },
  { symbol: 'System.Web.Mvc', types: ['Controller', 'ActionResult'], hint: 'Review MVC controllers and filters in ASP.NET Core.' },
  { symbol: 'System.Web.Routing', types: ['RouteTable'], hint: 'Review endpoint routing in ASP.NET Core.' },
  { symbol: 'System.Web.Optimization', types: ['BundleTable', 'BundleCollection'], hint: 'Review bundling of web assets.' },
  { symbol: 'System.Web.Http', types: ['ApiController', 'HttpConfiguration'], hint: 'Review Web API controllers and configuration in ASP.NET Core.' },
  { symbol: 'System.Web.UI', types: ['Page', 'Control', 'UserControl'], hint: 'Review the Web Forms UI and page lifecycle.' },
  { symbol: 'System.Web.Hosting', types: ['HostingEnvironment', 'VirtualPathProvider'], hint: web },
  { symbol: 'System.Web.SessionState', types: ['HttpSessionState', 'IRequiresSessionState'], hint: 'Review ASP.NET Core session state.' },
  { symbol: 'System.Web.Caching', types: ['CacheDependency'], hint: 'Review the cache lifetime and invalidation model.' },
  { symbol: 'System.Web.Configuration', types: ['WebConfigurationManager'], hint: 'Review ASP.NET Core configuration.' },
  { symbol: 'System.EnterpriseServices', types: ['ServicedComponent'], hint: 'Review COM+ services and transaction boundaries.' },
  { symbol: 'System.Activities', types: ['WorkflowApplication', 'CodeActivity'], hint: workflow },
  { symbol: 'System.Workflow.Activities', types: ['SequentialWorkflowActivity'], hint: workflow },
  { symbol: 'System.Runtime.Remoting.Channels', types: ['ChannelServices'], hint: remoting },
  { symbol: 'System.Runtime.Remoting.Messaging', types: ['IMessageSink'], hint: remoting },
  { symbol: 'System.ServiceModel.ServiceHost', hint: 'Review server hosting with CoreWCF or ASP.NET Core.' },
  { symbol: 'System.AppDomain.CreateDomain', hint: 'Review process isolation or AssemblyLoadContext.' },
];

const webNamespace = DOTNET_RULES.find((rule) => rule.symbol === 'System.Web');
const bySpecificity = [...DOTNET_RULES].sort((a, b) => b.symbol.length - a.symbol.length);
const dotted = String.raw`[A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*`;
const compact = (value) => value.replace(/\s/g, '');
function matchRule(name) {
  for (const rule of bySpecificity) {
    if (name === rule.symbol) return rule;
    if (name.startsWith(rule.symbol + '.') && (!rule.mixed || rule.types.includes(name.slice(rule.symbol.length + 1).split('.')[0]))) return rule;
  }
}

// Work only on the generic lexer's comment- and literal-masked C# source. Store names
// and lines, never snippets. The report keeps this evidence lexical even on indexed files.
export function dotnetApiUses(lx) {
  if (!lx.code.includes('System')) return;
  const imports = new Map();
  const aliases = new Map();
  const locations = new Map();
  let truncated = false;
  function record(rule, line, kind) {
    const key = rule.symbol + '|' + line + '|' + kind;
    if (locations.has(key)) return;
    if (locations.size >= 4096) { truncated = true; return; }
    locations.set(key, { symbol: rule.symbol, line, kind });
  }
  const directives = new RegExp(String.raw`\busing\s+(?:(\w+)\s*=\s*)?(?:global\s*::\s*)?(${dotted})\s*;`, 'g');
  const ranges = [];
  for (const m of lx.code.matchAll(directives)) {
    ranges.push([m.index, m.index + m[0].length]);
    const name = compact(m[2]);
    if (!name.startsWith('System.') && name !== 'System') continue;
    const line = lx.lineOf(m.index);
    if (m[1]) aliases.set(m[1], { name, line });
    else imports.set(name, line);
    const rule = matchRule(name);
    if (rule) record(rule, line, 'import');
    else if (name.startsWith('System.Web.')) record(webNamespace, line, 'reference');
  }
  const prefixes = new Map();
  for (const [ns, line] of imports) {
    for (const rule of DOTNET_RULES) {
      let names;
      if (ns === rule.symbol) names = rule.types ?? [];
      else if (rule.symbol.startsWith(ns + '.')) names = [rule.symbol.slice(ns.length + 1).split('.')[0]];
      else continue;
      for (const first of names) {
        if (!prefixes.has(first)) prefixes.set(first, []);
        prefixes.get(first).push({ ns, line });
      }
    }
  }
  let range = 0;
  const names = new RegExp(dotted, 'g');
  for (const m of lx.code.matchAll(names)) {
    while (range < ranges.length && ranges[range][1] <= m.index) range++;
    if (range < ranges.length && ranges[range][0] <= m.index) continue;
    const name = compact(m[0]);
    const dot = name.indexOf('.');
    const first = dot < 0 ? name : name.slice(0, dot);
    let rule;
    let importLine;
    if (first === 'System') {
      rule = matchRule(name);
      if (!rule && name.startsWith('System.Web.')) record(webNamespace, lx.lineOf(m.index), 'reference');
    } else if (aliases.has(first)) {
      const alias = aliases.get(first);
      rule = matchRule(alias.name + name.slice(first.length));
      importLine = alias.line;
    } else {
      // Only expand a short spelling through an applicable namespace import.
      for (const { ns, line } of prefixes.get(first) ?? []) {
        const candidate = matchRule(ns + '.' + name);
        if (candidate) {
          rule = candidate;
          importLine = line;
          break;
        }
      }
    }
    if (rule) {
      if (importLine !== undefined) record(rule, importLine, 'import');
      record(rule, lx.lineOf(m.index), 'use');
    }
  }
  if (locations.size) return { locations: [...locations.values()], truncated };
}
