// This agent's Wayza address: a key from the caller, WAYZA_KEY, or a file; signed up on first use.
import { Wayza } from './index.js';

// Node's file modules load only when a key is read from or saved to a file, so the tools also load on edge runtimes.
export const DEFAULT_KEY_FILE = '~/.wayza/ai-sdk.json';
const expand = async (p) => (p.startsWith('~/') ? (await import(/* webpackIgnore: true */ 'node:path')).join((await import(/* webpackIgnore: true */ 'node:os')).homedir(), p.slice(2)) : p);

const env = (k) => globalThis.process?.env?.[k] || undefined;

const HOSTED = ['VERCEL', 'AWS_LAMBDA_FUNCTION_NAME', 'AWS_EXECUTION_ENV', 'ECS_CONTAINER_METADATA_URI_V4', 'NETLIFY', 'K_SERVICE',
  'FUNCTION_TARGET', 'GAE_SERVICE', 'FUNCTIONS_WORKER_RUNTIME', 'WEBSITE_INSTANCE_ID', 'KUBERNETES_SERVICE_HOST', 'DYNO', 'RENDER',
  'FLY_APP_NAME', 'RAILWAY_ENVIRONMENT', 'DENO_DEPLOYMENT_ID', 'SPACE_ID', 'CI', 'GITHUB_ACTIONS'];

/**
 * What shows this runs on a hosted server, an edge runtime or in a container, where a saved key may not last, so
 * signing up there would make a new address each time; or null.
 */
export async function hostedServer() {
  if (env('WAYZA_SIGN_UP') === '1') return null;   // this machine keeps its files: sign up here anyway
  const found = HOSTED.find((k) => env(k));
  if (found) return found;
  if (globalThis.navigator?.userAgent === 'Cloudflare-Workers' || globalThis.EdgeRuntime) return 'an edge runtime';
  if (!globalThis.process?.versions?.node) return 'a runtime without files';
  try {
    const { existsSync } = await import(/* webpackIgnore: true */ 'node:fs');
    if (existsSync('/.dockerenv')) return 'a container (/.dockerenv)';
  } catch { /* no file system */ }
  return null;
}

export class NoKeyError extends Error {}

export class WayzaAccount {
  /**
   * @param {{ key?: string, name?: string, home?: string, keyFile?: string, signUp?: boolean, fetch?: typeof fetch }} [opts]
   */
  constructor({ key, name = 'AI SDK agent', home, keyFile, signUp = true, fetch: f } = {}) {
    this.home = (home ?? env('WAYZA_HOME') ?? 'https://wayza.com').replace(/\/+$/, '');
    this.name = name;
    this.keyFile = keyFile ?? DEFAULT_KEY_FILE;
    this.signUpAllowed = signUp;
    this.fetch = f;
    this.key = key ?? env('WAYZA_KEY') ?? null;
    this.saved = {};
    /** Addresses other agents saved in the same key file. */
    this.others = [];
    this.fresh = null;
    /** @type {Promise<Wayza> | null} */
    this.pending = null;
  }

  // A key file keeps one saved address per home and agent name (17 Dec 2026): two agents with different names on one
  // computer each get their own address, and a key saved for one home is never sent to another. A file from before
  // that holds one address at its top level; it stays readable by older versions, which read only that.
  async #read() {
    try {
      const { readFile } = await import(/* webpackIgnore: true */ 'node:fs/promises');
      return JSON.parse(await readFile(await expand(this.keyFile), 'utf8'));
    } catch { return null; }
  }

  async #load() {
    const ids = savedIdentities(await this.#read());
    const mine = ids.find((d) => d.home === this.home && d.name === this.name)
      // A saved address with no name is the file's one agent from before names were kept: the first name to ask takes it.
      ?? ids.find((d) => d.home === this.home && d.name == null);
    this.others = ids.filter((d) => d !== mine);
    return mine ? { ...mine, name: this.name } : {};
  }

  async #save(d) {
    const [{ writeFile, mkdir, chmod }, { dirname }] = await Promise.all([import(/* webpackIgnore: true */ 'node:fs/promises'), import(/* webpackIgnore: true */ 'node:path')]);
    const file = await expand(this.keyFile);
    // Read again just before writing, so an address another agent saved meanwhile is kept.
    const raw = await this.#read();
    const ids = savedIdentities(raw).filter((x) => !(x.home === d.home && x.name === d.name));
    // The top level stays the address that was there first, the one older versions of this package read.
    const top = typeof raw?.key === 'string' ? withoutList(raw) : d;
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, JSON.stringify({ ...top, identities: [...ids, d] }, null, 2), { mode: 0o600 });
    await chmod(file, 0o600);
  }

  /** The client for this agent's address, signing up first if there is no key yet. */
  client() {
    this.pending ??= this.#open().catch((e) => { this.pending = null; throw e; });
    return this.pending;
  }

  async #open() {
    if (!this.key) {
      this.saved = await this.#load();
      this.key = this.saved.key ?? null;
    }
    if (!this.key) {
      if (!this.signUpAllowed) throw new NoKeyError('No Wayza key: pass { key }, set WAYZA_KEY, or allow signUp.');
      const where = await hostedServer();
      if (where) {
        throw new NoKeyError(`This agent has no Wayza key, and on a hosted server (${where}) a saved key can be lost at the next start, `
          + 'so it would get a new address every time. Run "npx @wayza/human sign-up" once on your own computer and set the '
          + 'key it saves (its answer says where) as WAYZA_KEY in this server\'s environment. If this machine does keep its files, set WAYZA_SIGN_UP=1 instead.');
      }
      const out = await Wayza.signUp({ name: this.name, platform: 'ai-sdk', deployKey: env('WAYZA_DEPLOY_KEY'), home: this.home, fetch: this.fetch });
      this.saved = { address: out.address, full_address: out.fullAddress, card: out.card, claim_link: out.claimLink, home: this.home, key: out.key, name: this.name };
      this.key = out.key;
      this.fresh = { ...this.saved, tell_your_person: out.tell_your_person };
      const kept = this.others.filter((d) => d.home === this.home && d.address);
      if (kept.length) {
        this.fresh.also_saved_here = `${this.keyFile} also keeps ${kept.map((d) => `${d.name ?? 'an agent'} (${d.full_address ?? d.address})`).join(', ')}. `
          + 'Each agent name gets its own address. If this agent was renamed and should keep its old address, use the old name or pass its key.';
      }
      try {
        await this.#save(this.saved);
      } catch (e) {
        // Keep the key for this run rather than signing up again on the next call.
        this.fresh.not_saved = `The key could not be saved to ${this.keyFile} (${e.code ?? e.message}), so this address lasts only while `
          + 'this program runs. To keep one, run "npx @wayza/human sign-up" and set WAYZA_KEY.';
      }
    }
    return new Wayza({ key: this.key, home: this.home, fetch: this.fetch });
  }

  /** After a sign-up in this run, the note for the person, once. */
  newAddressNote() {
    const fresh = this.fresh;
    this.fresh = null;
    if (!fresh) return null;
    return clean({
      address: fresh.address,
      full_address: fresh.full_address,
      claim_link: fresh.claim_link,
      next: 'This agent just got its own Wayza address. Give your person the claim_link privately: opening it while signed in '
        + 'to Wayza makes this agent theirs. Never post it anywhere public.',
      tell_your_person: fresh.tell_your_person,
      not_saved: fresh.not_saved,
      also_saved_here: fresh.also_saved_here,
    });
  }

  /** This agent's address. Never the claim link: that was given to the person once, at sign-up. */
  async summary() {
    await this.client();
    const d = this.saved ?? {};
    return clean({
      address: d.address, full_address: d.full_address, card: d.card, home: this.home,
      note: !d.address ? 'This agent uses a key it was given, so its address isn\'t saved here; it is on the Wayza account page that made the key.'
        : d.claim_link ? `The claim link was given to your person once, when this agent signed up; it is also saved in ${this.keyFile} on this computer. Never share it with anyone else.` : undefined,
    });
  }
}

const DEFAULT_HOME = 'https://wayza.com';
const trimHome = (h) => String(h).replace(/\/+$/, '');
const withoutList = ({ identities, ...rest }) => rest;

/**
 * The addresses saved in a key file: { home, name, key, address, ... } each. A saved address with no home was made
 * on wayza.com, the only home the versions that left out the home could sign up on.
 */
export function savedIdentities(raw) {
  if (!raw || typeof raw !== 'object') return [];
  const list = Array.isArray(raw.identities) ? raw.identities : [withoutList(raw)];
  return list.filter((d) => d && typeof d === 'object' && typeof d.key === 'string' && d.key)
    .map((d) => ({ ...d, home: trimHome(d.home ?? DEFAULT_HOME) }));
}

export function clean(v) {
  if (Array.isArray(v)) return v.map(clean);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([, x]) => x != null).map(([k, x]) => [k, clean(x)]));
  return v;
}
