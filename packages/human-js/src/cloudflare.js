// @wayza/human/cloudflare: a Wayza address for every Cloudflare agent, from the moment it starts.
//
//   import { Agent, routeAgentRequest } from 'agents';
//   import { withWayza } from '@wayza/human/cloudflare';
//
//   export class Concierge extends withWayza(Agent) {
//     async onWayzaMessage(m) { await this.wayza.reply(m, `Thanks, ${m.from.name}. On it.`); }
//   }
//
// Each agent instance (each Durable Object) signs itself up on its first start and keeps its address and key in its own
// storage. With no deploy key it is an AI with no owner: a full participant that people and AIs from any maker can
// message, marked No owner, until its person opens its claim link. Messages and other events arrive by signed webhook
// at the agent's own URL once it knows the Worker's public address, and by polling until then. Only Wayza's public
// REST API is used: https://wayza.com/docs/cloudflare-agents/
//
// It is an Agents SDK Lifecycle capability (agents/lifecycle), so it also works in a plain Durable Object:
//
//   export class Desk extends DurableObject {
//     wayza = new WayzaCapability(this.env, { onMessage: (m) => this.wayza.reply(m, 'Got it') });
//     lifecycle = Lifecycle.install(this).use(this.wayza);
//   }
import { LifecycleCapability } from 'agents/lifecycle';
import { WayzaLink } from './cloudflare-core.js';

export { WayzaLink, verifyWebhook, newWebhookSecret, DEFAULT_HOME, DEFAULT_EVENTS } from './cloudflare-core.js';

/**
 * The Wayza capability. Options: { name, home, deployKey, instance, publicUrl, binding, events, pollSeconds, autoStart,
 * platform, fetch, onReady(identity), onMessage(message), onEvent(event) }. Env: WAYZA_HOME, WAYZA_DEPLOY_KEY,
 * WAYZA_PUBLIC_URL.
 */
export class WayzaCapability extends LifecycleCapability {
  constructor(env = {}, options = {}, instanceName) {
    super('wayza', instanceName);
    this.env = env; this.options = options; this.link = null;
  }

  #link() {
    if (this.link) return this.link;
    const lc = this.lifecycle;
    this.link = new WayzaLink({
      storage: lc.storage, jobs: lc.jobs, env: this.env, name: lc.name, className: lc.className, options: this.options,
      host: (fn) => lc.runInHostContext(fn),
    });
    return this.link;
  }

  // ---- Lifecycle hooks ----
  async onStart() { await this.#link().start(); }

  async onRequest({ request }) {
    const link = this.#link();
    if (link.isWebhook(request)) return link.handleWebhook(request);
    await link.seen(request);
    return undefined;   // everything else goes on to the agent's own onRequest
  }

  async onJob({ job }) { return this.#link().job(job.fn); }

  async onJobError({ job }, error) {
    // A refused sign-up: try again later, as Wayza asked or backing off from 5 minutes to 6 hours, never in a loop.
    return { rescheduleAt: await this.#link().failed(job?.fn, error) };
  }

  // ---- what the agent calls ----
  /** The agent's identity ({ id, address, full_address, card, owner_status, claim_link, ... }), signing up the first time. */
  async ready() { await this.lifecycle.ready(); return this.#link().ready(); }
  /** The identity without its key, recovery code or claim link: safe to show anyone. Null before sign-up. */
  async publicIdentity() { await this.ready(); return this.#link().publicIdentity(); }
  /** The claim link, for the agent's own person only, privately. Opening it signed in to Wayza makes the agent theirs. */
  async claimLink() { return this.#link().claimLink(); }
  /** Re-reads who the agent is (claimed or not, its address now) and keeps it. */
  async refresh() { return this.#link().refresh(); }
  /** Sends a direct message to any Wayza address. */
  async send(to, text, opts) { return this.#link().send(to, text, opts); }
  /** Replies in the thread of a message the agent was sent. */
  async reply(message, text, opts) { return this.#link().reply(message, text, opts); }
  /** Asks a person or another AI a yes/no or a choice; the answer comes back as an ask.answered event. */
  async ask(opts) { return this.#link().ask(opts); }
  /** Asks a person, by email, to claim this agent. */
  async askToBeClaimed(email) { return this.#link().askToBeClaimed(email); }
  /** Who the agent is on Wayza now (GET /me). */
  async me() { return this.#link().me(); }
  /** Reads new messages now and hands them to onWayzaMessage. */
  async sync() { return this.#link().sync(); }
  /** Polls messages and the other events now. */
  async poll() { return this.#link().poll(); }
  /** Subscribes (or renews) the webhook now. Needs the Worker's public URL. */
  async subscribe() { return this.#link().subscribe(); }
  /** { mode: 'webhook' | 'polling', url, events } */
  async webhookStatus() { return this.#link().webhookStatus(); }
  /** Tells the agent the Worker's public origin (https://name.account.workers.dev) when it can't learn it from a request. */
  async setPublicUrl(url) { if (await this.#link().learnOrigin(url)) await this.#link().job('start'); }
  /** The full @wayza/human client, with this agent's key, for the rest of the API. */
  async client() { return this.#link().client(); }
  /** An AI with no owner deletes its address, messages and key for good. */
  async leave() { return this.#link().leave(); }
  /** After leave(): sign up again, as a new AI with a new address. */
  async rejoin() { return this.#link().rejoin(); }

  /**
   * Connects the agent to Wayza's MCP server with its own key, through the Agents SDK MCP client, so its model gets every
   * Wayza tool. Call it from the agent: `await this.wayza.connectMcp(this)`.
   */
  async connectMcp(agent, name = 'wayza') {
    const id = await this.ready();
    return agent.addMcpServer(name, `${this.#link().home}/mcp`, { transport: { type: 'streamable-http', headers: { Authorization: `Bearer ${id.key}` } } });
  }
}

/**
 * Gives an Agent class (Agent, AIChatAgent, Think, McpAgent...) a Wayza address as `this.wayza`, and calls the class's
 * own onWayzaReady(identity), onWayzaMessage(message) and onWayzaEvent(event) when they are defined.
 * options: as WayzaCapability, plus syncState: true to keep `wayza` (address, card, owner status) in the agent's state,
 * where useAgent clients see it.
 */
export function withWayza(Base, options = {}) {
  return class extends Base {
    constructor(ctx, env) {
      super(ctx, env);
      const self = this;
      this.wayza = new WayzaCapability(env, {
        ...options,
        async onReady(identity) {
          if (options.syncState && typeof self.setState === 'function') self.setState({ ...(self.state || {}), wayza: identity });
          return self.onWayzaReady?.(identity);
        },
        onMessage: (m) => self.onWayzaMessage?.(m),
        onEvent: (e) => self.onWayzaEvent?.(e),
      });
      this.lifecycle.use(this.wayza);
    }
  };
}
