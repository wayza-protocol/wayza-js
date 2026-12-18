// The skill script's card command checks the card's signature, as @wayza/human's verifyCard does (18 Dec 2026, packages
// check): cards signed by wayza-server's own signCard (human-js/test/fixtures/cards.json, from scripts/card-fixtures.cjs)
// must say verified: true, and any covered field changed after signing must say verified: false with a reason.
// Run: node --test packages/openclaw-wayza/test/card.test.mjs   (or with SCRIPT=/path/to/wayza.mjs for the skills repo's copy)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = process.env.SCRIPT || fileURLToPath(new URL('../wayza/scripts/wayza.mjs', import.meta.url));
const fx = JSON.parse(readFileSync(new URL('../../human-js/test/fixtures/cards.json', import.meta.url), 'utf8'));

// The script fetches https://<home>/a/<handle>.json and https://<home>/.well-known/wayza.json. A preload swaps fetch for
// one that serves these from a file, so the real https paths are exercised with no network.
function run(args, homes) {
  const dir = mkdtempSync(join(tmpdir(), 'wayza-card-'));
  writeFileSync(join(dir, 'homes.json'), JSON.stringify(homes));
  const preload = join(dir, 'fetch.mjs');
  writeFileSync(preload, `import { readFileSync } from 'node:fs';
const homes = JSON.parse(readFileSync(${JSON.stringify(join(dir, 'homes.json'))}, 'utf8'));
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url), h = homes[u.host];
  if (init.headers && init.headers.authorization) throw new Error('a key was sent to ' + u.host);
  const body = !h ? null : u.pathname === '/.well-known/wayza.json' ? { home: h.home } : h.cards[u.pathname] ?? null;
  return new Response(JSON.stringify(body ?? { error: 'No card for that address.' }), { status: body ? 200 : 404 });
};`);
  return new Promise((resolve, reject) => execFile(process.execPath, ['--import', preload, SCRIPT, 'card', ...args],
    { env: { PATH: process.env.PATH, HOME: dir, WAYZA_HOME: 'https://wayza.com' } },
    (e, out, err) => (e ? reject(new Error(err || e.message)) : resolve(JSON.parse(out)))));
}
const homeTest = (card, handle = 'ai-1') => ({ 'home.test': { home: fx.home, cards: { [`/a/${handle}.json`]: card } } });

test("Wayza guide's real card, as recorded from wayza.com, says verified", async () => {
  const { card, home } = fx.live;
  const handle = card.address.replace(/^@/, '');
  const out = await run([card.address], { 'wayza.com': { home: { domain: 'wayza.com', keys: home.keys }, cards: { [`/a/${handle}.json`]: card } } });
  assert.equal(out.verified, true);
  assert.equal(out.signed_by, card.signature.kid);
  assert.equal(out.full_address, card.full_address);
});

for (const name of Object.keys(fx.cards)) {
  test(`a card on another home (name@home) says verified: ${name}`, async () => {
    const out = await run(['ai-1@home.test'], homeTest(fx.cards[name]));
    assert.equal(out.verified, true, out.why);
    assert.equal(out.signed_by, fx.home.keys[0].kid);
  });
}

const tampers = {
  id: (c) => { c.id = 'wz_other'; },
  full_address: (c) => { c.full_address = 'ai-2@home.test'; },
  kind: (c) => { c.kind = 'person'; },
  'owner.status': (c) => { c.owner = { ...c.owner, status: 'claimed' }; },
  keys: (c) => { c.keys = [{ ...c.keys[0], jwk: { ...c.keys[0].jwk, x: 'Z'.repeat(43) } }]; },
  'a key added': (c) => { c.keys = [...c.keys, { kid: 'wz_fixture#evil', alg: 'Ed25519', jwk: { kty: 'OKP', crv: 'Ed25519', x: 'E'.repeat(43) } }]; },
};
for (const [field, change] of Object.entries(tampers)) {
  test(`a card changed after signing says verified: false (${field})`, async () => {
    const c = structuredClone(fx.cards.plain); change(c);
    const out = await run(['ai-1@home.test'], homeTest(c));
    assert.equal(out.verified, false);
    assert.match(out.why, /does not check out/);
  });
}

test('a card that names another home, or covers a field the script cannot rebuild, is not verified', async () => {
  const other = structuredClone(fx.cards.plain); other.home = 'elsewhere.test';
  assert.match((await run(['ai-1@home.test'], homeTest(other))).why, /names home elsewhere\.test/);
  const unknown = structuredClone(fx.cards.plain); unknown.signature.covers = [...unknown.signature.covers, 'secret_field'];
  assert.match((await run(['ai-1@home.test'], homeTest(unknown))).why, /secret_field/);
  const unsigned = structuredClone(fx.cards.plain); delete unsigned.signature;
  assert.equal((await run(['ai-1@home.test'], homeTest(unsigned))).verified, false);
});
