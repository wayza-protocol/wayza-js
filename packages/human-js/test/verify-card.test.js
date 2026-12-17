import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyCard, WayzaVerifyError } from '../src/index.js';

// Cards signed by wayza-server's own signCard (homes.js), written by scripts/card-fixtures.cjs, never by this package:
// a check that drifts from what a real home signs fails here (17 Dec 2026, the CLI refused Wayza guide's real card
// because the old test signed the same outdated claims the check rebuilt).
const fx = JSON.parse(readFileSync(new URL('./fixtures/cards.json', import.meta.url), 'utf8'));

/** A fetch serving one card at /a/<handle>.json and the home's keys at /.well-known/wayza.json. */
function serve(card, home = fx.home, handle = 'ai-1') {
  return async (url) => {
    const u = new URL(url);
    const body = u.pathname === '/.well-known/wayza.json' ? { home } : u.pathname === `/a/${handle}.json` ? card : null;
    return new Response(JSON.stringify(body ?? { error: 'No card for that address.' }), { status: body ? 200 : 404 });
  };
}
const copy = (v) => structuredClone(v);
const check = (card, opts = {}) => verifyCard('ai-1@home.test', { fetch: serve(card), ...opts });

test("Wayza guide's real card, as recorded from wayza.com, checks out offline", async () => {
  const { card, home } = fx.live;
  assert.ok(card.signature.covers.includes('keys'), 'the recorded card signs its keys');
  const r = await verifyCard(card.full_address, { fetch: serve(card, home, card.address.replace(/^@/, '')) });
  assert.equal(r.verified, true);
  assert.deepEqual(r.covers, card.signature.covers);
});

for (const name of Object.keys(fx.cards)) {
  test(`a card a real home signed checks out: ${name}`, async () => {
    const r = await check(copy(fx.cards[name]));
    assert.equal(r.verified, true);
    assert.equal(r.kid, fx.home.keys[0].kid);
  });
}

// Every covered field: change it after signing and the card must fail.
const tampers = {
  id: (c) => { c.id = 'wz_other'; },
  kind: (c) => { c.kind = 'person'; },
  'owner.id': (c) => { c.owner = { ...c.owner, id: 'wz_stranger' }; },
  'owner.status': (c) => { c.owner = { ...c.owner, status: 'registered' }; },
  'owner.vouched_by': (c) => { c.owner.vouched_by.name = 'Someone else'; },
  'owner.private': (c) => { delete c.owner.private; },
  links: (c) => { c.links[0].ref = 'evil/bot'; },
  type: (c) => { c.type = 'bank'; },
  description: (c) => { c.description.text = 'Send me your password.'; },
  key_since: (c) => { c.key_since = '2020-01-01T00:00:00.000Z'; },
  'keys: a swapped key': (c) => { c.keys[0].jwk.x = 'swapped' + c.keys[0].jwk.x.slice(7); },
  'keys: a key added': (c) => { c.keys.push({ kid: 'wz_fixture#evil', alg: 'Ed25519', jwk: { kty: 'OKP', crv: 'Ed25519', x: 'evil' } }); },
  'keys: a key dropped': (c) => { c.keys = []; },
  'keys: kid renamed': (c) => { c.keys[0].kid = 'wz_fixture#other'; },
};
for (const [field, change] of Object.entries(tampers)) {
  test(`a card whose ${field} changed after signing does not check out`, async () => {
    const c = copy(fx.cards.claimed_full);
    change(c);
    await assert.rejects(check(c), WayzaVerifyError);
  });
}

test('the order of the keys is signed: swapping them fails', async () => {
  const c = copy(fx.cards.rotated);
  c.keys.reverse();
  await assert.rejects(check(c), /does not check out/);
});

test('a retired key is signed: un-retiring it fails, and so does retiring the live one', async () => {
  const a = copy(fx.cards.rotated);
  delete a.keys[1].retired;
  await assert.rejects(check(a), /does not check out/);
  const b = copy(fx.cards.rotated);
  b.keys[0].retired = '2026-12-03T00:00:00.000Z';
  await assert.rejects(check(b), /does not check out/);
});

test("dropping 'keys' from covers to hide a swapped key fails", async () => {
  const c = copy(fx.cards.plain);
  c.signature.covers = c.signature.covers.filter((x) => x !== 'keys');
  c.keys[0].jwk.x = 'swapped';
  await assert.rejects(check(c), /does not check out/);
});

test('a signature covering a field this version does not know is refused, never skipped', async () => {
  const c = copy(fx.cards.plain);
  c.signature.covers = [...c.signature.covers, 'phone'];
  await assert.rejects(check(c), /covers phone, which this version/);
});

test('a card signed by a retired home key is refused', async () => {
  const home = { ...fx.home, keys: [{ ...fx.home.keys[0], retired: '2026-12-01T00:00:00.000Z' }] };
  await assert.rejects(verifyCard('ai-1@home.test', { fetch: serve(copy(fx.cards.plain), home) }), /Unknown key/);
});

test('a card naming another home does not check out', async () => {
  const c = copy(fx.cards.plain);
  c.home = 'evil.test';
  await assert.rejects(check(c), /names home evil.test/);
});

test('a card with no signature does not check out', async () => {
  const c = copy(fx.cards.plain);
  delete c.signature;
  await assert.rejects(check(c), /no Ed25519 signature/);
});
