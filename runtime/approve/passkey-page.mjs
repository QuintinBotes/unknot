// The local page a person approves on with a passkey (#647). One-shot: a server on 127.0.0.1 with a
// random port and path serves one page that shows exactly what is being signed, runs the WebAuthn
// ceremony in the person's browser, and takes back one answer. The assertion is verified here, before
// the caller records anything; registration (`create`) is only reached from an interactive terminal.

import { spawn } from 'node:child_process';
import { createPublicKey, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { UnknotError } from '../core/errors.mjs';
import { assertionProblems, batchChallenge, challengeFor, encodeAssertion, RP_ID } from '../core/webauthn.mjs';

const MAX_BODY = 64 * 1024;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function page({ mode, title, lines, challenge, credentialId, user, timeoutMs }) {
  const opts = mode === 'get'
    ? { challenge, allowCredentials: [{ type: 'public-key', id: credentialId }], userVerification: 'required', rpId: RP_ID, timeout: timeoutMs }
    : { challenge: randomBytes(32).toString('base64url'), rp: { id: RP_ID, name: 'Unknot' }, user: { id: randomBytes(16).toString('base64url'), name: user, displayName: user },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -8 }], authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' }, attestation: 'none', timeout: timeoutMs };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem;color:#1a1a1a}
pre{background:#f4f4f4;padding:1rem;white-space:pre-wrap;word-break:break-word;border-radius:6px}
button{font:inherit;padding:.6rem 1.2rem;margin-right:.6rem;border-radius:6px;border:1px solid #888;cursor:pointer}
#ok{background:#1a5fb4;color:#fff;border-color:#1a5fb4}#msg{margin-top:1rem;font-weight:600}</style></head><body>
<h1>${esc(title)}</h1><pre>${esc(lines.join('\n'))}</pre>
<p>${mode === 'get' ? 'Confirming signs exactly what is shown above with your passkey (Touch ID, Windows Hello or a security key).' : 'This registers a passkey on this device as your Unknot approver credential.'}</p>
<button id="ok">${mode === 'get' ? 'Approve with passkey' : 'Register passkey'}</button><button id="no">Decline</button><div id="msg" role="status"></div>
<script>
const opts = ${JSON.stringify(opts).replace(/</g, '\\u003c')};
const b = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const s = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
const msg = (t) => { document.getElementById('msg').textContent = t; };
const send = async (body) => { const r = await fetch(location.pathname, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return [r.ok, await r.text()]; };
const done = () => { for (const id of ['ok', 'no']) document.getElementById(id).disabled = true; };
document.getElementById('no').onclick = async () => { done(); await send({ decline: true }); msg('Declined. Nothing was signed; you can close this tab.'); };
document.getElementById('ok').onclick = async () => {
  try {
    let body;
    if (${JSON.stringify(mode)} === 'get') {
      const c = await navigator.credentials.get({ publicKey: { ...opts, challenge: b(opts.challenge), allowCredentials: opts.allowCredentials.map((x) => ({ ...x, id: b(x.id) })) } });
      body = { authenticatorData: s(c.response.authenticatorData), clientDataJSON: s(c.response.clientDataJSON), signature: s(c.response.signature) };
    } else {
      const c = await navigator.credentials.create({ publicKey: { ...opts, challenge: b(opts.challenge), user: { ...opts.user, id: b(opts.user.id) } } });
      const key = c.response.getPublicKey?.();
      if (!key) throw new Error('this passkey provider did not report its public key; use the browser or system passkey (Touch ID, Windows Hello), or run unknot setup --key');
      body = { credentialId: s(c.rawId), publicKey: s(key), alg: c.response.getPublicKeyAlgorithm?.() ?? null };
    }
    const [ok, text] = await send(body);
    done();
    msg(ok ? 'Done. You can close this tab and return to Claude.' : 'Refused: ' + text);
  } catch (e) { msg('Not completed: ' + e.message + '. You can try again.'); }
};
</script></body></html>`;
}

/** Open `url` in the person's browser; the URL is printed too, for when this cannot. */
function openBrowser(url) {
  if (process.env.UNKNOT_NO_BROWSER) return;
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch {
    // printed below
  }
}

/**
 * Run one passkey ceremony and resolve with its result: `{ signature }` for `get` (an assertion
 * over `text` by `passkey`, verified; with `texts`, one assertion over all of them that verifies for
 * each), `{ passkey }` for `create` (the new credential). Rejects when the person declines, or after
 * `timeoutMs`.
 */
export function passkeyCeremony({ mode, title, lines = [], text, texts, passkey, user, timeoutMs = 10 * 60_000, onUrl } = {}) {
  if (mode === 'get' && !passkey?.credential_id) throw new UnknotError('UK_POLICY_DENIED', 'no registered passkey to approve with');
  const token = randomBytes(18).toString('base64url');
  const challenge = mode !== 'get' ? null : texts ? batchChallenge(texts) : challengeFor(text);
  return new Promise((resolve, reject) => {
    let port;
    let finished = false;
    const server = createServer((req, res) => {
      const reply = (code, body, type = 'text/plain; charset=utf-8') => {
        res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' });
        res.end(body);
      };
      // Only this page, by its host as typed: another site's page cannot reach it through DNS rebinding.
      if (![`localhost:${port}`, `127.0.0.1:${port}`].includes(req.headers.host) || req.url !== `/${token}` || finished) return reply(404, 'not found');
      if (req.method === 'GET') return reply(200, page({ mode, title, lines, challenge, credentialId: passkey?.credential_id, user, timeoutMs }), 'text/html; charset=utf-8');
      if (req.method !== 'POST' || !/^application\/json\b/.test(req.headers['content-type'] ?? '')) return reply(405, 'method not allowed');
      let raw = '';
      req.on('data', (d) => {
        raw += d;
        if (raw.length > MAX_BODY) req.destroy();
      });
      req.on('end', () => {
        let body;
        try {
          body = JSON.parse(raw);
        } catch {
          return reply(400, 'not JSON');
        }
        if (body?.decline === true) {
          reply(200, 'declined');
          return finish(new UnknotError('UK_POLICY_DENIED', `${title}: declined on the passkey page; nothing recorded`));
        }
        if (mode === 'get') {
          const signature = encodeAssertion(body ?? {}, texts);
          const problems = [...new Set((texts ?? [text]).flatMap((t) => assertionProblems(passkey, t, signature, { origin: `http://localhost:${port}` })))];
          if (problems.length) return reply(400, problems.join('; '));
          reply(200, 'ok');
          return finish(null, { signature });
        }
        const created = registration(body);
        if (typeof created === 'string') return reply(400, created);
        reply(200, 'ok');
        return finish(null, { passkey: created });
      });
    });
    const timer = setTimeout(() => finish(new UnknotError('UK_POLICY_DENIED', `${title}: no passkey confirmation within ${Math.round(timeoutMs / 60_000)} minute(s); nothing recorded`)), timeoutMs);
    function finish(err, value) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      server.close();
      server.closeAllConnections?.();
      if (err) reject(err);
      else resolve(value);
    }
    server.on('error', (e) => finish(new UnknotError('UK_TOOL_FAILED', `could not serve the passkey page: ${e.message}`)));
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      const url = `http://localhost:${port}/${token}`;
      process.stderr.write(`${title}: confirm with your passkey at ${url}\n`);
      onUrl?.(url);
      openBrowser(url);
    });
  });
}

/**
 * The credential a registration answer describes, or why it is refused. The algorithm comes from the
 * key itself: some browsers and password managers report no algorithm, and a reported one must agree.
 */
function registration(body) {
  if (typeof body?.credentialId !== 'string' || !/^[A-Za-z0-9_-]{1,1024}$/.test(body.credentialId)) return 'bad credential id';
  if (!body.publicKey) return 'the passkey provider did not report a public key; use the browser or system passkey (Touch ID, Windows Hello), or run unknot setup --key';
  if (typeof body.publicKey !== 'string' || !/^[A-Za-z0-9_-]{40,2048}$/.test(body.publicKey)) return 'bad public key';
  let key;
  try {
    key = createPublicKey({ key: Buffer.from(body.publicKey, 'base64url'), format: 'der', type: 'spki' });
  } catch {
    return 'the public key does not parse';
  }
  const alg = key.asymmetricKeyType === 'ed25519' ? -8 : key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1' ? -7 : null;
  if (alg === null) return `the key (${key.asymmetricKeyType}${key.asymmetricKeyDetails?.namedCurve ? ` ${key.asymmetricKeyDetails.namedCurve}` : ''}) is not ES256 (P-256) or Ed25519`;
  if (body.alg != null && body.alg !== alg) return `the key does not match algorithm ${body.alg}`;
  return { credential_id: body.credentialId, public_key: body.publicKey, alg };
}
