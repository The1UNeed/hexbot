import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import hexbot from './extension.ts';
import oneShotProvider from './one-shot-provider.ts';
import { trustServer } from './server-certificate.ts';

const { fetch } = createRequire(import.meta.url)('undici');
const read = name => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const cert = read('own-certificate.crt.txt');
const { fingerprint256 } = new X509Certificate(cert);

async function serve(t) {
  const keys = [];
  const server = createServer({ cert, key: read('own-certificate.key.txt') }, (request, response) => {
    keys.push(request.headers.authorization);
    if (request.url === '/v1/moved') response.writeHead(307, { location: '/v1/models' });
    response.end('ok');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `https://127.0.0.1:${server.address().port}/v1`;
  const ask = (path = 'models') => fetch(`${base}/${path}`, { headers: { authorization: 'Bearer secret' } });
  return { base, keys, ask };
}

test('a server gets a request only while its own certificate is the trusted one', async t => {
  const server = await serve(t);
  const other = await serve(t);
  trustServer(server.base, fingerprint256);
  assert.equal(await (await server.ask()).text(), 'ok');
  // A redirect is not followed: only the first request arrives.
  await assert.rejects(server.ask('moved'), error => /redirected/.test(error.cause.message));
  // Trust belongs to one address, even for the same certificate.
  await assert.rejects(other.ask());
  // Another certificate than the trusted one never sees the key.
  trustServer(server.base, `00${fingerprint256.slice(2)}`);
  await assert.rejects(server.ask(), error => /not the one you trusted/.test(error.cause.message));
  // Forgetting it in Settings reaches a running Pi.
  trustServer(server.base, null);
  await assert.rejects(server.ask());
  assert.deepEqual([server.keys, other.keys], [['Bearer secret', 'Bearer secret'], []]);
});

test('a chat or one-shot call that cannot ask the daemon trusts no certificate', async t => {
  const home = mkdtempSync(join(tmpdir(), 'hexbot-certificate-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = JSON.stringify({ home, cwd: home, prompt: '', tools: [], provider: 'box', servers: ['box'] });
  writeFileSync(join(home, 'config.json'), config);
  process.env.HEXBOT_SESSION_CONFIG = join(home, 'config.json');
  process.env.HEXBOT_ONE_SHOT_PROVIDER = config;
  for (const extension of [hexbot, oneShotProvider]) {
    const server = await serve(t);
    const handlers = {};
    extension({ on: (name, handler) => { handlers[name] = handler; }, registerProvider() {}, registerTool() {}, getThinkingLevel: () => 'off' });
    let answer;
    const context = { model: { provider: 'box', baseUrl: server.base }, ui: { input: async () => answer() } };
    if (extension === oneShotProvider) handlers.session_start({}, context);
    // Pi reports a failed header hook and sends the request all the same.
    const request = async () => {
      await handlers.before_provider_headers({ headers: {} }, context).catch(() => {});
      return server.ask();
    };
    const trusted = () => JSON.stringify({ result: { headers: {}, certificate: fingerprint256 } });
    for (const failure of [() => JSON.stringify({ error: 'no', result: { certificate: fingerprint256 } }), () => undefined, () => '{', () => { throw new Error('gone'); }]) {
      answer = trusted;
      assert.equal((await request()).status, 200);
      answer = failure;
      await assert.rejects(request());
    }
    assert.equal(server.keys.length, 4);
  }
});
