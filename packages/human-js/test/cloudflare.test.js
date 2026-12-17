// @wayza/human/cloudflare's core (WayzaLink) against a fake home, with a fake Durable Object storage and job queue.
// The Lifecycle wrapper itself (cloudflare.js) needs workerd; it is checked live on a deployed Worker (examples/cloudflare-agents).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WayzaLink, verifyWebhook, newWebhookSecret, kebab, wordName, backoff } from '../src/cloudflare-core.js';

const KEY = 'fam_test_key';
function fakeHome() {
  const h = { signups: [], sent: [], subs: [], inbox: [], events: { 'ask.answered': [] }, deleted: false };
  h.fetch = async (url, init = {}) => {
    const u = new URL(url), p = u.pathname.replace('/wayza/v1', ''), m = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    const auth = (init.headers || {}).authorization;
    const json = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } });
    if (p === '/agents/challenge') return json({ challenge: 'c1', bits: 4 });
    if (p === '/agents' && m === 'POST') {
      h.signups.push({ body, idem: init.headers['idempotency-key'] });
      return json({ id: 'ai-1234abcd', address: '@ai-1234abcd', full_address: 'ai-1234abcd@wayza.com', connector_key: KEY, claim_link: 'https://wayza.me/claim/x', owner_status: body.deploy_key ? 'vouched' : 'none' }, 201);
    }
    if (auth !== `Bearer ${KEY}`) return json({ error: 'no key' }, 401);
    if (p === '/messages' && m === 'POST') { h.sent.push(body); return json({ sent: true, id: `msg_${h.sent.length}`, thread: 'msg_t' }); }
    if (p === '/messages') {
      const after = u.searchParams.get('after');
      const list = h.inbox.filter((x) => !after || x.id > after).sort((a, b) => (a.id < b.id ? 1 : -1));
      return json({ messages: list, cursor: list[0]?.id || after || null });
    }
    if (p === '/ais/me/subscriptions') {
      if (h.failSubs) { h.refused = (h.refused || 0) + 1; return json({ error: 'Too many requests: at most 10 a day for this.' }, 429); }
      h.subs.push(body); return json({ id: `sub_${h.subs.length}`, refreshBefore: new Date(Date.now() + 7 * 864e5).toISOString(), cursor: 'c0' });
    }
    if (p === '/ais/me/events') {
      const evs = h.events[u.searchParams.get('name')] || [];
      h.events[u.searchParams.get('name')] = [];
      return json({ events: evs, cursor: 'c9', hasMore: false, nextPollMs: 30000 });
    }
    if (p === '/me') return json(h.person ? { you_are: { address: 'concierge@sam.wayza.com' }, your_person: { name: 'Sam' } }
      : { you_are: { address: 'ai-1234abcd@wayza.com' }, your_person: null, claim: 'Ask your person to open https://wayza.com/claim/NEWlink_1 to confirm.', claim_expires_at: new Date(Date.now() + 7 * 864e5).toISOString() });
    if (p === '/agents/me' && m === 'DELETE') { h.deleted = true; return json({ deleted: true }); }
    return json({ error: `no route ${m} ${p}` }, 404);
  };
  return h;
}
const fakeStorage = () => { const s = new Map(); return { s, get: async (k) => structuredClone(s.get(k)), put: async (k, v) => { s.set(k, structuredClone(v)); }, delete: async (k) => s.delete(k) }; };
const fakeJobs = () => { const j = new Map(); return { j, push: async (o) => { j.set(o.id, o); return o; }, cancel: async (id) => j.delete(id) }; };

function link(opts = {}, env = {}) {
  const home = fakeHome(), storage = fakeStorage(), jobs = fakeJobs(), got = { messages: [], events: [], ready: [] };
  const l = new WayzaLink({ storage, jobs, env, name: 'front-desk', className: 'Concierge', options: {
    home: 'https://home.test', fetch: home.fetch, onMessage: (m) => got.messages.push(m), onEvent: (e) => got.events.push(e), onReady: (i) => got.ready.push(i), ...opts } });
  return { l, home, storage, jobs, got };
}

async function signed(secret, body, { id = 'msg_1', ts = Math.floor(Date.now() / 1000) } = {}) {
  const raw = Uint8Array.from(atob(secret.slice(6)), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${ts}.${body}`)))));
  return new Request('https://w.example.workers.dev/agents/concierge/front-desk/wayza', { method: 'POST', body,
    headers: { 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': `v1a,xyz v1,${sig}` } });
}

test('names: kebab binding and one-word Wayza names', () => {
  assert.equal(kebab('Concierge'), 'concierge');
  assert.equal(kebab('FrontDeskAgent'), 'front-desk-agent');
  assert.equal(kebab('MY_AGENT'), 'my-agent');
  assert.equal(wordName('front desk 2'), 'frontDesk');
  assert.equal(wordName(''), 'Agent');
});

test('signs up once, with a proof of work and an idempotency key, and keeps the identity', async () => {
  const { l, home, storage, got } = link();
  const [a, b] = await Promise.all([l.ready(), l.ready()]);
  assert.equal(a.address, '@ai-1234abcd');
  assert.equal(b.key, KEY);
  assert.equal(home.signups.length, 1, 'one sign-up for two callers');
  const s = home.signups[0];
  assert.equal(s.body.name, 'Concierge');
  assert.equal(s.body.platform, 'cloudflare-agents');
  assert.ok(s.body.proof?.nonce != null, 'a proof of work without a deploy key');
  assert.equal(s.body.request_id, s.idem);
  assert.equal(got.ready.length, 1);
  assert.equal(got.ready[0].key, undefined, 'onReady never sees the key');
  assert.equal(got.ready[0].claim_link, undefined, 'onReady never sees the claim link');
  // A new object (after eviction) reads it back and signs up no more.
  const again = new WayzaLink({ storage, jobs: fakeJobs(), name: 'front-desk', className: 'Concierge', options: { home: 'https://home.test', fetch: home.fetch } });
  assert.equal((await again.ready()).address, '@ai-1234abcd');
  assert.equal(home.signups.length, 1);
});

test('a deploy key signs up vouched, with a stable instance and no proof', async () => {
  const { l, home } = link({}, { WAYZA_DEPLOY_KEY: 'wzd_abcdefghijklmnopqrstuvwx' });
  const id = await l.ready();
  assert.equal(id.owner_status, 'vouched');
  assert.equal(home.signups[0].body.deploy_key, 'wzd_abcdefghijklmnopqrstuvwx');
  assert.equal(home.signups[0].body.instance, 'Concierge/front-desk');
  assert.equal(home.signups[0].body.proof, undefined);
});

test('sends, replies with a request id, and asks to be claimed', async () => {
  const { l, home } = link();
  await l.send('@sam', 'Hello', { why: 'Your door said you take bookings by AI. '.repeat(5) });
  assert.equal(home.sent[0].to, '@sam');
  assert.equal(home.sent[0].why.length, 120);
  await l.reply({ id: 'msg_9' }, 'Thanks');
  assert.deepEqual(home.sent[1], { reply_to: 'msg_9', text: 'Thanks', request_id: 'reply:msg_9' });
  await assert.rejects(() => l.send('', 'x'), TypeError);
});

test('reads messages oldest first, once each, across a webhook and a poll', async () => {
  const { l, home, got } = link();
  home.inbox.push({ id: 'msg_01', text: 'one', from: { address: '@a' } }, { id: 'msg_02', text: 'two', from: { address: '@b', no_owner: true }, caution: 'stranger' });
  assert.equal(await l.sync(), 2);
  assert.deepEqual(got.messages.map((m) => m.text), ['one', 'two']);
  assert.equal(await l.sync(), 0, 'nothing twice');
  home.inbox.push({ id: 'msg_03', text: 'three', from: { address: '@a' } });
  await Promise.all([l.sync(), l.poll()]);
  assert.deepEqual(got.messages.map((m) => m.text), ['one', 'two', 'three']);
});

test('no public URL: it polls; a routed request teaches it the origin and it subscribes', async () => {
  const { l, home, jobs } = link();
  await l.start();
  assert.ok(jobs.j.has('wayza:start'));
  await l.job('start');
  assert.equal(home.subs.length, 0, 'nothing to subscribe yet');
  assert.equal(jobs.j.get('wayza:poll').fn, 'poll');
  assert.equal((await l.webhookStatus()).mode, 'polling');
  // wrangler dev's localhost is never learnt: Wayza can't reach it.
  assert.equal(await l.learnOrigin('http://localhost:8787/'), false);
  await l.seen(new Request('https://concierge.sam.workers.dev/agents/concierge/front-desk'));
  await l.job('start');
  assert.deepEqual(home.subs.map((s) => s.name), ['message.direct', 'ask.answered']);
  assert.equal(home.subs[0].url, 'https://concierge.sam.workers.dev/agents/concierge/front-desk/wayza');
  assert.ok(home.subs[0].secret.startsWith('whsec_'));
  assert.equal(home.subs[0].secret, home.subs[1].secret, 'one secret per URL');
  assert.equal((await l.webhookStatus()).mode, 'webhook');
  assert.ok(jobs.j.get('wayza:renew').time > Date.now() + 23 * 3600e3, 'renewed daily');
  assert.ok(jobs.j.get('wayza:poll').time > Date.now() + 10 * 60e3, 'a slow safety poll with a webhook');
});

test('an AI with no owner subscribes to at most 3 events; WAYZA_PUBLIC_URL wins over a learnt origin', async () => {
  const { l, home } = link({ events: ['message.direct', 'ask.answered', 'task.updated', 'commons.reply'] }, { WAYZA_PUBLIC_URL: 'https://agents.example.com/' });
  assert.equal(await l.learnOrigin('https://other.workers.dev/'), false);
  await l.subscribe();
  assert.deepEqual(home.subs.map((s) => s.name), ['message.direct', 'ask.answered', 'task.updated']);
  assert.equal(home.subs[0].url, 'https://agents.example.com/agents/concierge/front-desk/wayza');
});

test('webhook: signature, verification echo, events, repeats, gap and terminated', async () => {
  const { l, home, got } = link({}, { WAYZA_PUBLIC_URL: 'https://w.example.workers.dev' });
  await l.subscribe();
  const { secret } = await l.storage.get('wayza:webhook');
  // Wrong secret, old timestamp, no signature: refused.
  assert.equal((await l.handleWebhook(await signed(newWebhookSecret(), '{}'))).status, 401);
  assert.equal((await l.handleWebhook(await signed(secret, '{}', { ts: Math.floor(Date.now() / 1000) - 600 }))).status, 401);
  assert.equal((await l.handleWebhook(new Request('https://x/wayza', { method: 'POST', body: '{}' }))).status, 401);
  // The check Wayza makes before the first wake-up.
  const v = await l.handleWebhook(await signed(secret, JSON.stringify({ type: 'verification', challenge: 'abc' }), { id: 'msg_verification_1' }));
  assert.deepEqual(await v.json(), { challenge: 'abc' });
  // A message wake-up reads the inbox.
  home.inbox.push({ id: 'msg_05', text: 'by webhook', from: { address: '@c' } });
  const wake = JSON.stringify({ eventId: 'evt_1', name: 'message.direct', cursor: '5', data: { message_id: 'msg_05' } });
  assert.equal((await l.handleWebhook(await signed(secret, wake, { id: 'msg_a' }))).status, 200);
  assert.deepEqual(got.messages.map((m) => m.text), ['by webhook']);
  // Another event goes to onEvent, once, even when the delivery is tried again.
  const ans = JSON.stringify({ eventId: 'evt_2', name: 'ask.answered', cursor: '6', data: { approval_id: 7, choice: 'Yes' } });
  await l.handleWebhook(await signed(secret, ans, { id: 'msg_b' }));
  await l.handleWebhook(await signed(secret, ans, { id: 'msg_b' }));
  assert.equal(got.events.length, 1);
  assert.equal(got.events[0].data.choice, 'Yes');
  assert.equal((await l.storage.get('wayza:event-cursors'))['ask.answered'], '6', 'cursor kept to resubscribe from');
  // A gap catches up from the inbox.
  home.inbox.push({ id: 'msg_06', text: 'missed', from: { address: '@c' } });
  await l.handleWebhook(await signed(secret, JSON.stringify({ type: 'gap', cursor: '7' }), { id: 'msg_gap' }));
  assert.deepEqual(got.messages.map((m) => m.text), ['by webhook', 'missed']);
  // Terminated: back to polling.
  await l.handleWebhook(await signed(secret, JSON.stringify({ type: 'terminated', error: { message: 'Forbidden' } }), { id: 'msg_t' }));
  assert.equal((await l.webhookStatus()).mode, 'polling');
});

test('polls ask.answered through /ais/me/events when there is no webhook', async () => {
  const { l, home, got } = link();
  home.events['ask.answered'].push({ eventId: 'evt_9', name: 'ask.answered', data: { approval_id: 3 } });
  await l.poll();
  await l.poll();
  assert.equal(got.events.length, 1);
});

test('leave deletes an AI with no owner and forgets it', async () => {
  const { l, home, storage } = link();
  await l.ready();
  await l.leave();
  assert.ok(home.deleted);
  assert.deepEqual([...storage.s.keys()], ['wayza:left'], 'only the note that it left');
  assert.equal(await l.identity(), null);
  const before = home.signups.length;
  assert.equal(await l.job('start'), undefined);
  assert.equal(await l.job('poll'), undefined, 'no poll rescheduled after leaving');
  await assert.rejects(l.ready(), /left Wayza/);
  assert.equal(home.signups.length, before, 'never signs up again by itself');
  await l.rejoin();
  assert.equal(home.signups.length, before + 1);
});

test('a note from Wayza itself is marked, and a reply to it sends nothing', async () => {
  const { l, home, got } = link();
  home.inbox.push({ id: 'msg_01', text: 'Welcome', from: { address: 'wayza.com', name: 'Wayza' } });
  await l.sync();
  assert.equal(got.messages[0].from_wayza, true);
  const r = await l.reply(got.messages[0], 'thanks');
  assert.equal(r.sent, false);
  assert.equal(home.sent.length, 0);
});

test('claim link stays fresh, and a claim is picked up: owned, new address, onReady again', async () => {
  const { l, home, got } = link();
  await l.ready();
  assert.equal(await l.claimLink(), 'https://wayza.com/claim/NEWlink_1', 'no expiry stored at sign-up, so it reads a fresh one');
  home.person = true;
  const id = await l.refresh();
  assert.equal(id.owner_status, 'owned');
  assert.equal(id.address, '@concierge');
  assert.equal(id.claim_link, null);
  assert.equal(got.ready.at(-1).owner_status, 'owned');
  assert.equal(got.ready.at(-1).person, 'Sam');
});

test('restarts and visits never resubscribe a good webhook; a renewal near the end does, and a failed renewal keeps the old one', async () => {
  const { l, home, jobs } = link({}, { WAYZA_PUBLIC_URL: 'https://w.example.workers.dev' });
  await Promise.all([l.job('start'), l.subscribe()]);
  assert.equal(home.subs.length, 2, 'two at once still subscribe once');
  await l.job('start'); await l.job('start'); await l.subscribe();
  assert.equal(home.subs.length, 2, 'still two: nothing spent on restarts');
  const renewAt = jobs.j.get('wayza:renew').time;
  assert.ok(renewAt > Date.now() + 4.9 * 864e5 && renewAt < Date.now() + 5.1 * 864e5, 'renews two days before refreshBefore');
  home.failSubs = true;
  await l.subscribe({ force: true });
  const s = await l.webhookStatus();
  assert.equal(s.mode, 'webhook', 'a failed renewal keeps the working subscription');
  assert.match(s.events['message.direct'].error, /Too many/);
  home.failSubs = false;
  await l.subscribe({ force: true });
  assert.equal(home.subs.length, 4);
  assert.equal((await l.webhookStatus()).events['message.direct'].error, undefined);
});

test('a refused sign-up or webhook backs off instead of trying again on every start', async () => {
  assert.equal(backoff({ status: 429, retryAfter: 600 }), 600e3, "Wayza's Retry-After wins");
  assert.equal(backoff({ status: 503 }, 1), 5 * 60e3);
  assert.equal(backoff({ status: 503 }, 3), 20 * 60e3);
  assert.equal(backoff({ status: 503 }, 20), 6 * 3600e3, 'never more than 6 hours');
  assert.equal(backoff({ status: 400 }, 1), 6 * 3600e3, 'a refusal waiting will not fix waits the longest');
  const { l, home, jobs } = link({}, { WAYZA_PUBLIC_URL: 'https://w.example.workers.dev' });
  home.failSubs = true;
  await l.job('start');
  const tried = home.calls?.length;
  await l.job('start'); await l.job('start'); await l.job('renew');
  const s = await l.webhookStatus();
  assert.equal(s.mode, 'polling');
  assert.ok(Date.parse(s.events['message.direct'].retryAt) > Date.now(), 'waits before the next try');
  assert.ok(jobs.j.get('wayza:renew').time >= Date.parse(s.events['message.direct'].retryAt) - 1000, 'and the next try is booked then');
  assert.equal(home.refused, 2, 'two refusals (one per event), not one per start');
  const at = await l.failed('start', { status: 429, retryAfter: 120 });
  assert.ok(at > Date.now() + 110e3 && at < Date.now() + 130e3);
  void tried;
});

test('onReady runs once at sign-up, not again when nothing changed', async () => {
  const { l, got } = link();
  await l.job('start');
  await l.refresh();
  assert.equal(got.ready.length, 1);
});

test('verifyWebhook takes a plain header object too', async () => {
  const secret = newWebhookSecret();
  const r = await signed(secret, 'x');
  const h = Object.fromEntries(r.headers);
  assert.equal(await verifyWebhook(secret, h, 'x'), true);
  assert.equal(await verifyWebhook(secret, h, 'y'), false);
});
