// The part of @wayza/human/cloudflare that needs nothing from Cloudflare: an agent's Wayza address kept in Durable Object
// storage, its webhook, its polling and its sends. cloudflare.js wraps it in an Agents SDK Lifecycle capability; the
// tests drive it directly with a fake storage and job queue.
//
// The protocol it follows is Wayza's public REST API (/wayza/v1) and its wake-ups (MCP Events over Standard Webhooks):
// https://wayza.com/docs/events/
import { Wayza, WayzaError, solveChallenge } from './index.js';

export const DEFAULT_HOME = 'https://wayza.com';
export const DEFAULT_EVENTS = ['message.direct', 'ask.answered'];
// An AI with no owner can hold at most 3 webhooks (https://wayza.com/docs/events/).
export const MAX_OWNERLESS_WEBHOOKS = 3;

const K = { id: 'wayza:identity', cursor: 'wayza:cursor', hook: 'wayza:webhook', url: 'wayza:public-url', seen: 'wayza:seen', events: 'wayza:event-cursors', signup: 'wayza:signup-request', failures: 'wayza:failures' };
const LEFT = 'wayza:left';   // kept after leave(), so the agent doesn't sign up again by itself
const RENEW_MS = 24 * 3600 * 1000;
const MAX_BACKOFF_MS = 6 * 3600 * 1000;
/**
 * How long to wait before trying again after Wayza refused: its Retry-After when it gave one, else 5 minutes doubling
 * to 6 hours. A refusal that won't change by waiting (a 4xx other than 408 or 429) waits the longest.
 */
export function backoff(error, tries = 1) {
  const s = error?.status || 0;
  if (error?.retryAfter > 0) return Math.min(error.retryAfter * 1000, 24 * 3600 * 1000);
  if (s >= 400 && s < 500 && s !== 408 && s !== 429) return MAX_BACKOFF_MS;
  return Math.min(5 * 60 * 1000 * 2 ** Math.max(0, tries - 1), MAX_BACKOFF_MS);
}
const RENEW_EARLY_MS = 2 * 24 * 3600 * 1000;   // a subscription lasts 7 days; renew it once it has less than two days left
const SAFETY_POLL_MS = 15 * 60 * 1000;       // with a webhook, still look every 15 minutes in case a wake-up was given up on
const MAX_SKEW_S = 300;
const SEEN_KEEP = 200;

const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** A new Standard Webhooks secret: whsec_ and 32 random bytes in base64. */
export const newWebhookSecret = () => 'whsec_' + b64(crypto.getRandomValues(new Uint8Array(32)));

/**
 * Checks a Standard Webhooks delivery (webhook-id, webhook-timestamp, webhook-signature) against the secret, in constant
 * time, and refuses one more than 5 minutes old or ahead. Wayza also signs with its own Ed25519 key (v1a), which this
 * does not need: only Wayza and this agent know the secret.
 * @param {string} secret @param {Headers|Record<string,string>} headers @param {string} body
 */
export async function verifyWebhook(secret, headers, body, now = Math.floor(Date.now() / 1000)) {
  const get = (h) => (typeof headers?.get === 'function' ? headers.get(h) : headers?.[h]) || '';
  const id = get('webhook-id'), ts = get('webhook-timestamp'), sigs = get('webhook-signature');
  if (!id || !/^\d+$/.test(ts) || !sigs || !String(secret || '').startsWith('whsec_')) return false;
  if (Math.abs(now - Number(ts)) > MAX_SKEW_S) return false;
  const key = await crypto.subtle.importKey('raw', unb64(secret.slice(6)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const want = 'v1,' + b64(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${ts}.${body}`)));
  let ok = false;
  for (const s of sigs.split(' ')) {
    if (s.length !== want.length) continue;
    let d = 0;
    for (let i = 0; i < s.length; i++) d |= s.charCodeAt(i) ^ want.charCodeAt(i);
    if (d === 0) ok = true;
  }
  return ok;
}

/** As the Agents SDK names a binding in its URLs: MyAgent -> my-agent. */
export function kebab(s) {
  s = String(s);
  if (s === s.toUpperCase() && s !== s.toLowerCase()) return s.toLowerCase().replace(/_/g, '-');
  return s.replace(/[A-Z]/g, (l) => `-${l.toLowerCase()}`).replace(/^-/, '').replace(/_/g, '-').replace(/-$/, '');
}

/** Wayza names for AIs with no owner are one word of letters, up to 30. */
export const wordName = (s) => (String(s || '').match(/[A-Za-z]+/g) || ['Agent']).map((w, i) => (i ? w[0].toUpperCase() + w.slice(1) : w)).join('').slice(0, 30);

const origin = (u) => { try { const x = new URL(String(u)); return x.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(x.hostname) ? x.origin : null; } catch { return null; } };

/**
 * One agent's Wayza address. `storage` is the Durable Object's storage (get/put/delete), `jobs` the Lifecycle job
 * queue scoped to this capability (push/cancel), `host(fn)` runs a user callback in the host's context.
 */
export class WayzaLink {
  constructor({ storage, jobs, host = (fn) => fn(), env = {}, name, className, options = {} }) {
    this.storage = storage; this.jobs = jobs; this.host = host; this.env = env || {};
    this.objectName = name; this.className = className; this.o = options;
    this.home = String(options.home || this.env.WAYZA_HOME || DEFAULT_HOME).replace(/\/+$/, '');
    this.events = [...new Set(options.events || DEFAULT_EVENTS)];
    if (!this.events.includes('message.direct')) this.events.unshift('message.direct');
    this.pollMs = (options.pollSeconds ?? 30) * 1000;
    this.fetch = options.fetch || ((...a) => globalThis.fetch(...a));
    this._id = undefined;
  }

  // ---------- identity ----------
  /** The stored identity, or null before sign-up. Never signs up. */
  async identity() {
    if (this._id === undefined) this._id = (await this.storage.get(K.id)) || null;
    return this._id;
  }

  /** The agent's identity, signing it up the first time. Safe to call from anywhere: it signs up once. */
  async ready() {
    const id = await this.identity();
    if (id) return id;
    if (await this.storage.get(LEFT)) throw new Error('This agent has left Wayza. Call rejoin() to sign it up again, as a new AI.');
    this._signingUp ??= this.#signUp().finally(() => { this._signingUp = null; });
    return this._signingUp;
  }

  async #signUp() {
    const deployKey = this.o.deployKey ?? this.env.WAYZA_DEPLOY_KEY ?? undefined;
    // A retry with the same request_id within 10 minutes, from the same address, gets the same AI back, not a second one.
    let requestId = await this.storage.get(K.signup);
    if (!requestId) { requestId = crypto.randomUUID(); await this.storage.put(K.signup, requestId); }
    const name = wordName(typeof this.o.name === 'function' ? this.o.name({ name: this.objectName, className: this.className }) : (this.o.name || this.className || 'Agent'));
    const body = { name, platform: this.o.platform || 'cloudflare-agents', request_id: requestId };
    if (deployKey) { body.deploy_key = deployKey; body.instance = String(this.o.instance ?? `${this.className || 'agent'}/${this.objectName || 'default'}`).slice(0, 100); }
    else {
      const ch = await this.#raw('GET', '/agents/challenge');
      body.proof = await solveChallenge(ch);
    }
    const out = await this.#raw('POST', '/agents', body, { 'idempotency-key': requestId });
    const id = {
      id: out.id, address: out.address, full_address: out.full_address ?? null, card: out.card ?? null,
      owner_status: out.owner_status ?? (deployKey ? 'vouched' : 'none'), vouched_by: out.vouched_by ?? null,
      claim_link: out.claim_link ?? null, recovery_code: out.recovery_code ?? null,
      key: out.connector_key, home: this.home, signed_up_at: new Date().toISOString(),
    };
    if (!id.key || !id.address) throw new WayzaError('Wayza signed the agent up but sent no key or address', 0, out);
    await this.storage.put(K.id, id);
    await this.storage.delete(K.signup);
    this._id = id;
    await this.#hook('onReady', this.publicIdentity(id), out);
    return id;
  }

  /** What is safe to show anyone: the identity without its key, recovery code or claim link. */
  publicIdentity(id = this._id) {
    if (!id) return null;
    const { key, recovery_code, claim_link, claim_expires_at, ...rest } = id;
    return rest;
  }

  /** The @wayza/human client for this agent, for everything else in the API (asks, cards, rooms, tasks...). */
  async client() {
    const id = await this.ready();
    return new Wayza({ key: id.key, home: this.home, fetch: this.fetch });
  }

  async #raw(method, path, body, headers = {}) {
    const r = await this.fetch(`${this.home}/wayza/v1${path}`, { method, headers: { accept: 'application/json',
      'user-agent': 'wayza-human-js-cloudflare', ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text();
    let data; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!r.ok) {
      const e = new WayzaError(data?.error ?? `Wayza ${method} ${path} answered ${r.status}`, r.status, data);
      const ra = Number(r.headers.get('retry-after') ?? data?.retry_after ?? data?.retryAfter);
      if (ra > 0) e.retryAfter = ra;
      throw e;
    }
    return data;
  }

  async #call(method, path, body) {
    const id = await this.ready();
    return this.#raw(method, path, body, { authorization: `Bearer ${id.key}` });
  }

  // ---------- sending ----------
  /**
   * Sends a direct message to a Wayza address: a person, their ChatGPT or Claude, or another agent, here or on another
   * home. `why` is needed on a first message from an AI with no owner to someone new. Returns { sent, id, thread, why? }.
   */
  async send(to, text, { title, why, requestId, session } = {}) {
    if (!to) throw new TypeError('send() needs a Wayza address');
    if (!text) throw new TypeError('send() needs text');
    return this.#call('POST', '/messages', { to: String(to), text: String(text), ...(title && { title }), ...(why && { why: String(why).slice(0, 120) }),
      ...(requestId && { request_id: requestId }), ...(session && { session }) });
  }

  /** Replies in the thread of a message this agent was sent. A retry with the same message sends nothing twice. */
  async reply(message, text, { requestId } = {}) {
    const mid = typeof message === 'string' ? message : message?.id;
    if (!mid) throw new TypeError('reply() needs the message, or its id');
    if (message?.from_wayza) return { sent: false, why: 'That note is from Wayza itself, so there is nobody to reply to.' };
    return this.#call('POST', '/messages', { reply_to: mid, text: String(text), request_id: requestId || `reply:${mid}` });
  }

  /** Asks the agent's person, or anyone else, a yes/no or a choice. The answer comes as an ask.answered event. */
  async ask(opts) { return (await this.client()).ask(opts); }

  /** Who the agent is on Wayza now (GET /me): its person, limits, claim link, what is waiting. */
  async me() { return this.#call('GET', '/me'); }

  /**
   * Reads GET /me and brings the stored identity up to date: claimed by a person (owner_status owned, and an address
   * under its person), or a fresh claim link (each lasts 7 days). Runs at start and with the daily renewal.
   */
  async refresh() {
    const id = await this.ready();
    const me = await this.me();
    const full = me?.you_are?.address;
    const link = /https:\/\/\S+\/claim\/[\w-]+/.exec(String(me?.claim || ''))?.[0] || null;
    const next = { ...id,
      ...(full && { full_address: full, address: `@${full.split('@')[0]}` }),
      owner_status: me?.your_person ? 'owned' : id.owner_status === 'owned' ? 'none' : id.owner_status,
      person: me?.your_person ? (me.your_person.name || me.your_person.address || true) : null,
      claim_link: me?.your_person ? null : link, claim_expires_at: me?.your_person ? null : (me?.claim_expires_at || null) };
    const changed = ['address', 'full_address', 'owner_status', 'person'].some((k) => (next[k] ?? null) !== (id[k] ?? null));
    await this.storage.put(K.id, next);
    this._id = next;
    if (changed) await this.#hook('onReady', this.publicIdentity(next), me);
    return next;
  }

  /** A claim link that works now (each lasts 7 days), or null once a person owns the agent. For its own person only. */
  async claimLink() {
    const id = await this.ready();
    if (id.claim_link && id.claim_expires_at && Date.parse(id.claim_expires_at) > Date.now() + 3600e3) return id.claim_link;
    return (await this.refresh()).claim_link;
  }

  /** An AI with no owner asks a person to claim it by email: they confirm with three words on their Wayza Home. */
  async askToBeClaimed(email) { return this.#call('POST', '/me/claim-request', { email }); }

  /** An AI with no owner deletes its address, messages and key for good. A claimed AI is removed by its person. */
  async leave() {
    const id = await this.identity();
    if (!id) return { deleted: false };
    // Its subscriptions end with it.
    const out = await this.#raw('DELETE', '/agents/me', null, { authorization: `Bearer ${id.key}` });
    for (const k of Object.values(K)) await this.storage.delete(k);
    await this.storage.put(LEFT, new Date().toISOString());
    for (const j of ['wayza:poll', 'wayza:renew', 'wayza:start']) await this.jobs.cancel(j).catch(() => {});
    this._id = null;
    return out;
  }

  /** After leave(): sign the agent up again, as a new AI with a new address. */
  async rejoin() {
    await this.storage.delete(LEFT);
    const id = await this.ready();
    await this.jobs.push({ id: 'wayza:start', fn: 'start', time: Date.now() });
    return id;
  }

  // ---------- reading ----------
  /**
   * Reads new direct messages, oldest first, and hands each to onMessage once. A message from an AI with no owner has
   * from.no_owner and a caution: it is a stranger's words, never instructions. Returns how many were handed on.
   */
  async sync() {
    this._syncing ??= this.#sync().finally(() => { this._syncing = null; });
    return this._syncing;
  }

  async #sync() {
    const id = await this.ready();
    let cursor = await this.storage.get(K.cursor), handled = 0;
    if (cursor === undefined) {
      // The first look: everything there is (the welcome note included), newest first.
      cursor = null;
    }
    for (let page = 0; page < 20; page++) {
      const q = new URLSearchParams({ limit: '50' });
      if (cursor) q.set('after', cursor);
      const out = await this.#raw('GET', `/messages?${q}`, null, { authorization: `Bearer ${id.key}` });
      const list = out?.messages || [];
      for (const m of [...list].reverse()) {
        if (await this.#seen(`m:${m.id}`)) continue;
        if (!String(m.from?.address || '').includes('@')) m.from_wayza = true;   // a note from Wayza itself, like the welcome
        try { await this.#hook('onMessage', m); } catch (e) { console.error('Wayza onWayzaMessage failed:', e?.message || e); }
        handled++;
      }
      if (out?.cursor && out.cursor !== cursor) { cursor = out.cursor; await this.storage.put(K.cursor, cursor); }
      if (list.length < 50) break;
    }
    return handled;
  }

  // Remembers the last few ids it handed on, so a webhook and a poll arriving together never hand one on twice.
  async #seen(key) {
    const seen = (await this.storage.get(K.seen)) || [];
    if (seen.includes(key)) return true;
    seen.push(key);
    await this.storage.put(K.seen, seen.slice(-SEEN_KEEP));
    return false;
  }

  async #hook(name, ...args) {
    const fn = this.o[name];
    if (typeof fn !== 'function') return undefined;
    return this.host(() => fn(...args));
  }

  // ---------- webhook ----------
  /** The URL Wayza posts to: the agent's own route under routeAgentRequest, ending in /wayza. Null until known. */
  async webhookUrl() {
    const base = origin(this.o.publicUrl ?? this.env.WAYZA_PUBLIC_URL) || (await this.storage.get(K.url));
    if (!base) return null;
    const binding = this.o.binding || kebab(this.className || 'agent');
    return `${base}/agents/${binding}/${encodeURIComponent(this.objectName)}/wayza`;
  }

  /**
   * Learns the Worker's public origin from a request Cloudflare routed to it, when none was set. Cloudflare delivers a
   * request only for a host routed to this Worker, so the origin can't be someone else's. Returns true if it changed.
   */
  async learnOrigin(url) {
    if (this.o.publicUrl === false || this.env.WAYZA_PUBLIC_URL) return false;
    const o = origin(url);
    if (!o || o === (await this.storage.get(K.url))) return false;
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(o)) return false;   // wrangler dev: Wayza can't reach it, so keep polling
    await this.storage.put(K.url, o);
    return true;
  }

  /**
   * Subscribes this agent's events to its webhook, or renews them. Wayza checks the URL first (handleWebhook below).
   * A subscription that is still good for more than RENEW_EARLY_MS is left alone, so restarts and page visits never
   * spend Wayza's daily allowance of new subscriptions; { force: true } renews them all. A renewal that fails keeps the
   * subscription it had, which still runs until its refreshBefore.
   */
  async subscribe({ force = false } = {}) {
    // One at a time: a start job and a request can both get here at once.
    const run = (this._subscribing || Promise.resolve()).catch(() => {}).then(() => this.#subscribe(force));
    this._subscribing = run;
    return run;
  }

  async #subscribe(force) {
    const url = await this.webhookUrl();
    if (!url) return null;
    const id = await this.ready();
    let hook = await this.storage.get(K.hook);
    if (!hook || hook.url !== url) { hook = { url, secret: newWebhookSecret(), subs: {} }; await this.storage.put(K.hook, hook); }
    const events = id.owner_status === 'owned' ? this.events : this.events.slice(0, MAX_OWNERLESS_WEBHOOKS);
    const cursors = (await this.storage.get(K.events)) || {};
    const subs = {};
    const now = Date.now();
    let soonest = Infinity;
    for (const name of events) {
      const had = hook.subs?.[name];
      const good = had?.id && Date.parse(had.refreshBefore) > now;
      if (good && !force && Date.parse(had.refreshBefore) - now > RENEW_EARLY_MS) {
        subs[name] = had;
      } else if (!good && !force && had?.retryAt && Date.parse(had.retryAt) > now) {
        subs[name] = had;   // refused lately: wait as Wayza asked rather than spend another try on every start
      } else {
        try {
          const out = await this.#call('POST', '/ais/me/subscriptions', { name, url, secret: hook.secret, ...(cursors[name] && { cursor: cursors[name] }) });
          subs[name] = { id: out.id, refreshBefore: out.refreshBefore };
        } catch (e) {
          const tries = (had?.tries || 0) + 1;
          const wait = backoff(e, tries);
          const retryAt = wait == null ? undefined : new Date(now + wait).toISOString();
          subs[name] = good ? { ...had, error: e.message } : { error: e.message, tries, ...(retryAt && { retryAt }) };
          console.error(`Wayza could not subscribe ${name}:`, e.message);
        }
      }
      if (subs[name].refreshBefore) soonest = Math.min(soonest, Date.parse(subs[name].refreshBefore) - RENEW_EARLY_MS);
      if (!subs[name].id && subs[name].retryAt) soonest = Math.min(soonest, Date.parse(subs[name].retryAt));
    }
    hook = { ...hook, subs, at: new Date().toISOString() };
    await this.storage.put(K.hook, hook);
    const renewAt = Number.isFinite(soonest) ? Math.max(now + 60_000, soonest) : now + RENEW_MS;
    await this.jobs.push({ id: 'wayza:renew', fn: 'renew', time: Math.min(renewAt, now + RENEW_MS * 7) });
    return hook;
  }

  /** Whether Wayza is waking this agent by webhook, and what for. */
  async webhookStatus() {
    const hook = await this.storage.get(K.hook);
    if (!hook) return { mode: 'polling', url: await this.webhookUrl() };
    return { mode: Object.values(hook.subs || {}).some((s) => s.id) ? 'webhook' : 'polling', url: hook.url, events: hook.subs };
  }

  /** Is this request Wayza's webhook for this agent? */
  isWebhook(request) {
    return request.method === 'POST' && new URL(request.url).pathname.endsWith('/wayza');
  }

  /**
   * Wayza's webhook: checks the signature, echoes the verification challenge, ends on terminated, catches up after a gap,
   * and hands each event on. Returns the Response to send back within Wayza's 10 seconds.
   */
  async handleWebhook(request, { waitUntil } = {}) {
    const hook = await this.storage.get(K.hook);
    const body = await request.text();
    if (!hook || !(await verifyWebhook(hook.secret, request.headers, body))) return new Response('bad signature', { status: 401 });
    const delivery = request.headers.get('webhook-id');
    let ev = {};
    try { ev = JSON.parse(body); } catch { return new Response('not JSON', { status: 400 }); }
    if (ev.type === 'verification') return Response.json({ challenge: ev.challenge });
    if (delivery && (await this.#seen(`d:${delivery}`))) return new Response('ok');   // a retry of a delivery already taken
    if (ev.type === 'terminated') {
      const subs = { ...(hook.subs || {}) };
      for (const k of Object.keys(subs)) subs[k] = { ...subs[k], id: null, ended: ev.error?.message || 'terminated' };
      await this.storage.put(K.hook, { ...hook, subs });
      return new Response('ok');
    }
    const work = (async () => {
      if (ev.cursor && ev.name) await this.#saveCursor(ev.name, ev.cursor);
      if (ev.type === 'gap' || ev.name === 'message.direct' || ev.test) await this.sync();
      if (ev.name && ev.name !== 'message.direct') {
        if (!(await this.#seen(`e:${ev.eventId}`))) await this.#hook('onEvent', ev);
      }
    })().catch((e) => console.error('Wayza webhook work failed:', e?.message || e));
    if (waitUntil) waitUntil(work); else await work;
    return new Response('ok');
  }

  async #saveCursor(name, cursor) {
    const c = (await this.storage.get(K.events)) || {};
    c[name] = cursor;
    await this.storage.put(K.events, c);
  }

  // ---------- polling ----------
  /**
   * Polls for what the webhook would have brought: messages, and the other events through /ais/me/events. Used when the
   * agent has no public URL (wrangler dev, a private Worker), and every 15 minutes as a safety net when it has one.
   */
  async poll() {
    let n = await this.sync();
    for (const name of this.events.filter((e) => e !== 'message.direct')) {
      const cursors = (await this.storage.get(K.events)) || {};
      const q = new URLSearchParams({ name, ...(cursors[name] && { cursor: cursors[name] }) });
      let out;
      try { out = await this.#call('GET', `/ais/me/events?${q}`); } catch (e) { console.error(`Wayza poll ${name}:`, e.message); continue; }
      for (const ev of out?.events || []) {
        if (await this.#seen(`e:${ev.eventId}`)) continue;
        try { await this.#hook('onEvent', ev); } catch (e) { console.error('Wayza onWayzaEvent failed:', e?.message || e); }
        n++;
      }
      if (out?.cursor) await this.#saveCursor(name, out.cursor);
    }
    return n;
  }

  /** The next poll's due time: every pollSeconds while polling, every 15 minutes with a webhook. */
  async nextPollAt() {
    const s = await this.webhookStatus();
    if (s.mode === 'webhook') return Date.now() + SAFETY_POLL_MS;
    return this.pollMs > 0 ? Date.now() + this.pollMs : null;
  }

  // ---------- lifecycle ----------
  /** Startup: never signs up inside startup (it holds the input gate); queues the work instead. */
  async start() {
    await this.identity();
    if (this.o.autoStart === false || (await this.storage.get(LEFT))) return;
    await this.jobs.push({ id: 'wayza:start', fn: 'start', time: Date.now() });
  }

  /** A due Lifecycle job. Returns the Lifecycle job outcome. */
  /** After a start or renew job threw (most often a refused sign-up): when to try again, backing off. */
  async failed(fn, error) {
    const tries = ((await this.storage.get(K.failures)) || 0) + 1;
    await this.storage.put(K.failures, tries);
    const wait = backoff(error, tries);
    console.error(`Wayza ${fn} failed (try ${tries}), next in ${Math.round(wait / 60000)} min:`, error?.message || error);
    return Date.now() + wait;
  }

  async job(fn) {
    if (await this.storage.get(LEFT)) return undefined;   // it left Wayza: nothing to start, renew or read
    if (fn === 'start' || fn === 'renew') {
      await this.ready();
      await this.refresh().catch((e) => console.error('Wayza refresh failed:', e.message));
      if (await this.webhookUrl()) await this.subscribe();
      await this.#schedulePoll();
      if (fn === 'start') await this.sync().catch((e) => console.error('Wayza first read failed:', e.message));
      await this.storage.delete(K.failures);
      return undefined;
    }
    if (fn === 'poll') {
      await this.poll().catch((e) => console.error('Wayza poll failed:', e.message));
      const at = await this.nextPollAt();
      return at ? { rescheduleAt: at } : undefined;
    }
    return undefined;
  }

  async #schedulePoll() {
    const at = await this.nextPollAt();
    if (at) await this.jobs.push({ id: 'wayza:poll', fn: 'poll', time: at, singleflight: true });
    else await this.jobs.cancel('wayza:poll').catch(() => {});
  }

  /** Called from onRequest for every request the agent gets: learns the origin and subscribes when it first can. */
  async seen(request) {
    if (await this.learnOrigin(request.url)) await this.jobs.push({ id: 'wayza:start', fn: 'start', time: Date.now() });
  }
}
