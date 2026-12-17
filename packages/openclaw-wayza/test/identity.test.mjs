// The skill script's saved identity (17 Dec 2026, package audit): a key saved for one home is never sent to another,
// inbox positions are kept per home and key, and WAYZA_KEY_FILE gives a second assistant its own address.
// Run: node --test packages/openclaw-wayza/test/identity.test.mjs   (or with SCRIPT=/path/to/wayza.mjs for the skills repo's copy)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = process.env.SCRIPT || fileURLToPath(new URL('../wayza/scripts/wayza.mjs', import.meta.url));
let server, home, auths = [], signups = 0, listedAfter = [];

before(async () => {
  server = createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    auths.push(req.headers.authorization ?? null);
    const send = (s, b) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    if (req.url === '/wayza/v1/agents/challenge') return send(200, { challenge: 'c', bits: 1 });
    if (req.url === '/wayza/v1/agents' && req.method === 'POST') {
      signups++;
      return send(201, { id: `wz_${signups}`, address: `@ai-new${signups}`, full_address: `ai-new${signups}@local`, connector_key: `fam_new${signups}`, claim_link: 'http://x/claim/1' });
    }
    if (req.url === '/mcp') {
      const { params } = JSON.parse(raw);
      if (params.name === 'list_messages') {
        listedAfter.push(params.arguments.after);
        return send(200, { result: { content: [{ text: JSON.stringify({ messages: [{ id: 7, text: 'hi', from: { address: '@sam' } }] }) }] } });
      }
      return send(200, { result: { content: [{ text: JSON.stringify({ you_are: { address: 'me' } }) }] } });
    }
    send(404, { error: 'no' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  home = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

function run(args, env) {
  return new Promise((resolve, reject) => execFile(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH, ...env } }, (e, out, err) => (e ? reject(new Error(err || e.message)) : resolve(out))));
}
function setup(saved) {
  const dir = mkdtempSync(join(tmpdir(), 'wayza-skill-'));
  if (saved) { mkdirSync(join(dir, '.wayza')); writeFileSync(join(dir, '.wayza', 'identity.json'), JSON.stringify(saved)); }
  return { dir, file: join(dir, '.wayza', 'identity.json') };
}
const used = (from, key) => auths.slice(from).includes(`Bearer ${key}`);

test("a key saved for another home is never sent here; this home gets its own and the old one is kept", async () => {
  const { dir, file } = setup({ home: 'https://wayza.com', key: 'fam_wayza_com', address: '@ai-old', seen: 3 });
  const from = auths.length, n = signups;
  await run(['me'], { HOME: dir, WAYZA_HOME: home });
  assert.ok(!used(from, 'fam_wayza_com'), 'the wayza.com key never went to the other home');
  assert.equal(signups, n + 1);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.key, 'fam_wayza_com', 'the top level stays, for older versions');
  assert.deepEqual(saved.identities.map((d) => d.home), ['https://wayza.com', home]);
  // Again: the address saved for this home, no new sign-up.
  const from2 = auths.length;
  await run(['me'], { HOME: dir, WAYZA_HOME: home });
  assert.equal(signups, n + 1);
  assert.ok(used(from2, `fam_new${n + 1}`));
});

test('a file from before homes were kept is wayza.com\'s', async () => {
  const { dir } = setup({ key: 'fam_from_before', address: '@ai-old' });
  const from = auths.length;
  await run(['me'], { HOME: dir, WAYZA_HOME: home });
  assert.ok(!used(from, 'fam_from_before'));
});

test('inbox keeps its place per home and key', async () => {
  const { dir, file } = setup({ home, key: 'fam_saved', address: '@ai-s', seen: 5 });
  listedAfter = [];
  await run(['inbox'], { HOME: dir, WAYZA_HOME: home });
  await run(['inbox'], { HOME: dir, WAYZA_HOME: home, WAYZA_KEY: 'fam_env' });
  await run(['inbox'], { HOME: dir, WAYZA_HOME: home });
  assert.deepEqual(listedAfter, ['5', '0', '7'], "the saved place carries over, and WAYZA_KEY's place is its own");
  assert.equal(Object.keys(JSON.parse(readFileSync(file, 'utf8')).cursors).length, 2);
});

test('WAYZA_KEY_FILE gives a second assistant its own address', async () => {
  const { dir } = setup({ home, key: 'fam_first', address: '@ai-first' });
  const from = auths.length, n = signups;
  await run(['me'], { HOME: dir, WAYZA_HOME: home, WAYZA_KEY_FILE: join(dir, 'second.json') });
  assert.equal(signups, n + 1);
  assert.ok(!used(from, 'fam_first'));
  assert.equal(JSON.parse(readFileSync(join(dir, 'second.json'), 'utf8')).identities[0].key, `fam_new${n + 1}`);
});
