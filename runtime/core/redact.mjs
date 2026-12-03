// Secret detection and redaction (spec §14.9, §16.3, §16.5). Runs on everything the
// runtime is about to hand to a model, write to a log, or store in a proof bundle.
// Detection favours recall for well-known token formats and uses entropy for generic
// `password = ...` assignments so documentation placeholders are left alone.

const RULES = [
  ['private-key', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g],
  ['aws-access-key-id', /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA)[0-9A-Z]{16}\b/g],
  ['aws-secret-access-key', /(?<=aws_secret_access_key\s*[=:]\s*["']?)[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=])/gi],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/g],
  ['gitlab-token', /\bglpat-[A-Za-z0-9_-]{20,}\b/g],
  ['slack-token', /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g],
  ['slack-webhook', /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,}/g],
  ['stripe-key', /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}\b/g],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['anthropic-key', /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g],
  ['openai-key', /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}\b/g],
  ['npm-token', /\bnpm_[A-Za-z0-9]{36}\b/g],
  ['azure-storage-key', /(?<=AccountKey=)[A-Za-z0-9+/=]{40,}/g],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
  ['url-credentials', /(?<=\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@'"]{1,128}:)(?!(?:password|postgres|secret|changeme|example|test|testing|dev|admin|root|guest|pass|user|mysql|redis|rabbit|local|\$\{?[A-Za-z_]+\}?|<[^>]+>)@)[^\s@'"]{3,256}(?=@)/gi],
];

const CREDENTIAL = 'password|passwd|pwd|secret|client[_-]?secret|api[_-]?key|apikey|access[_-]?key|auth[_-]?token|token|private[_-]?key';
// The value sits on the key's own line, or on the next line after a YAML block-scalar
// indicator (`token: |`, `>-`) or as an indented scalar (#201). A next line that is itself
// a `key:` opens a nested mapping (`launchdarkly-token:` then `description: ...`), no value (#159).
const VALUE = '(?:[ \\t]*[|>][-+]?[0-9]?[ \\t]*\\r?\\n[ \\t]+|[ \\t]*\\r?\\n[ \\t]+(?!["\']?[^\\s:"\']+["\']?:(?:\\s|$))|[ \\t]*)["\']?([^\\s"\'`,;)}\\]]{8,})';
const ASSIGNMENT = new RegExp(`\\b(${CREDENTIAL})\\b["']?\\s*[:=]${VALUE}`, 'gi');
// For findings the separator is `=` or `:`, never the start of `==`, `=>` or `::`
// (`$r == Password::RESET_LINK_SENT`); redaction keeps the broader form.
const ASSIGNMENT_PRECISE = new RegExp(`\\b(${CREDENTIAL})\\b["']?\\s*(?:=(?![=>])|:(?!:))${VALUE}`, 'gi');

const PLACEHOLDER = /^(?:\$\{?|<|%|\{\{|changeme|change_me|example|xxx+|\*+|your[_-]|replace|dummy|test|password|secret|null|none|true|false|undefined|env\.|process\.env)/i;

// Words that mark a credential as documentation or a dev default, not a live secret.
const PLACEHOLDER_WORD = /(change[_-]?(me|it|this|in[_-]?prod)|changeme|example|placeholder|dummy|sample|your[_-]|xxx|todo|fixme|redacted|insecure|not[_-]?a[_-]?secret|fake[_-])/i;

/**
 * Token-shaped matches that are fillers (`ghp_secretsecret…`), URL passwords that are
 * environment interpolations (`${DB_PASSWORD:-changeme}`), or dev defaults with
 * placeholder words (`change_in_production`). Real tokens are random, so a low-entropy
 * body is a placeholder. Found on unfamiliar repositories (tests, compose files, editor tasks).
 */
function looksPlaceholder(kind, value) {
  if (kind === 'url-credentials') return /^\$\{?[A-Za-z_]/.test(value) || PLACEHOLDER_WORD.test(value);
  if (kind === 'aws-access-key-id' || kind === 'jwt' || kind === 'slack-webhook') return false;
  const body = value.replace(/^(?:gh[pousr]_|github_pat_|glpat-|xox[abposr]-|sk_live_|rk_live_|AIza|sk-ant-|sk-(?:proj-|svcacct-)?|npm_)/, '');
  return body.length >= 12 && (entropy(body) < 3.0 || SEQUENTIAL.test(body));
}

// `abcdefghijklmnop…0123456789`: a filler made of runs, not a random token.
const SEQUENTIAL = /abcdefgh|bcdefghi|01234567|12345678|qwertyui|(.)\1{7}/i;

function entropy(s) {
  const counts = new Map();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/**
 * @param {string} text
 * @param {{extraPatterns?: string[], precise?: boolean, assignments?: boolean}} [opts] extra regex sources from config
 *   `security.redact_patterns`; `precise` drops placeholders (for findings, never for redaction);
 *   `assignments: false` skips `label = value` matches, for text whose values are prose
 * @returns {{kind: string, start: number, end: number}[]} non-overlapping, sorted
 */
export function findSecrets(text, { extraPatterns = [], precise = false, assignments = true } = {}) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const hits = [];
  for (const [kind, re] of RULES) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      // Redaction stays conservative (over-redacting is safe); findings ask for `precise`.
      if (precise && looksPlaceholder(kind, m[0])) continue;
      hits.push({ kind, start: m.index, end: m.index + m[0].length });
    }
  }
  const assignment = precise ? ASSIGNMENT_PRECISE : ASSIGNMENT;
  assignment.lastIndex = 0;
  for (const m of assignments ? text.matchAll(assignment) : []) {
    const value = m[2];
    if (PLACEHOLDER.test(value) || entropy(value) < 3.2) continue;
    // `token = secrets.token_urlsafe(32)` or `password: req.body.password` is code, not a
    // secret: a credential value has no call parentheses, member access chains or templates.
    if (/[()[\]{}$]|^[A-Za-z_][\w]*((\?|!)?\.[A-Za-z_]\w*)+$|^[A-Za-z_]+$/.test(value)) continue;
    // Findings only: a value that contains its own label (`token: 'jira-token'`) is a fixture.
    if (precise && value.toLowerCase().replace(/[_-]/g, '').includes(m[1].toLowerCase().replace(/[_-]/g, '').replace(/^(client|auth|access|private)/, ''))) continue;
    const start = m.index + m[0].length - value.length;
    hits.push({ kind: `assigned-${m[1].toLowerCase().replace(/[_-]/g, '')}`, start, end: start + value.length });
  }
  for (const src of extraPatterns) {
    const re = new RegExp(src, 'g');
    for (const m of text.matchAll(re)) if (m[0]) hits.push({ kind: 'custom', start: m.index, end: m.index + m[0].length });
  }
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const h of hits) {
    const last = merged.at(-1);
    if (last && h.start < last.end) last.end = Math.max(last.end, h.end);
    else merged.push({ ...h });
  }
  return merged;
}

/** Replace every detected secret with `[REDACTED:<kind>]`. */
export function redact(text, opts) {
  const hits = findSecrets(text, opts);
  if (hits.length === 0) return { text, count: 0, kinds: [] };
  let out = '';
  let pos = 0;
  for (const h of hits) {
    out += text.slice(pos, h.start) + `[REDACTED:${h.kind}]`;
    pos = h.end;
  }
  out += text.slice(pos);
  return { text: out, count: hits.length, kinds: [...new Set(hits.map((h) => h.kind))] };
}

// The same short strings recur across facts (paths, ids, labels): without options their redaction is looked up (#569).
const MEMO_SIZE = 65536;
const memo = new Map();
function redactString(text, opts) {
  if (opts || text.length > 256) return redact(text, opts).text;
  let out = memo.get(text);
  if (out === undefined) {
    if (memo.size >= MEMO_SIZE) memo.clear();
    out = redact(text).text;
    memo.set(text, out);
  }
  return out;
}

/** Redact every string inside a JSON-like value. */
export function redactDeep(value, opts) {
  if (typeof value === 'string') return redactString(value, opts);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, opts));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v, opts)]));
  }
  return value;
}
