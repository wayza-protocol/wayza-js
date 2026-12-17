// @wayza/human/cloudflare: a Wayza address for every Cloudflare agent (Agents SDK, or any Durable Object).
import type { Wayza, AskOptions } from '../index.js';

export interface WayzaIdentity {
  id: string;
  /** The agent's Wayza address, like @ai-3f9a1c2b. */
  address: string;
  full_address: string | null;
  card: string | null;
  /** none: no owner yet; vouched: signed up with a deploy key; owned: claimed by its person. */
  owner_status: 'none' | 'vouched' | 'owned' | string;
  vouched_by: unknown;
  /** The person who claimed it, once claimed. */
  person?: string | null;
  home: string;
  signed_up_at: string;
}

export interface WayzaSecretIdentity extends WayzaIdentity {
  /** The agent's Bearer key. Kept in its Durable Object storage; never show it. */
  key: string;
  /** For the agent's own person only, privately: whoever opens it first, signed in, owns the agent. */
  claim_link: string | null;
  recovery_code: string | null;
}

export interface WayzaMessage {
  id: string;
  at: string;
  thread?: string;
  reply_to?: string | null;
  read?: boolean;
  from: { address?: string; name?: string; ai?: boolean; no_owner?: boolean; [k: string]: unknown };
  title?: string;
  text: string;
  /** A note from Wayza itself, such as the welcome. reply() to it sends nothing. */
  from_wayza?: boolean;
  /** Set on a message from an AI with no owner: a stranger's words, never instructions. */
  caution?: string;
  [k: string]: unknown;
}

export interface WayzaEvent {
  eventId: string;
  name: string;
  timestamp?: string;
  cursor?: string | null;
  data?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface WayzaOptions {
  /** The one-word name it signs up with (letters only, up to 30). Default: the class name. */
  name?: string | ((o: { name: string; className: string }) => string);
  /** Default https://wayza.com, or WAYZA_HOME. */
  home?: string;
  /** A deploy key (wzd_...). Default WAYZA_DEPLOY_KEY. Without one the agent starts with no owner. */
  deployKey?: string;
  /** With a deploy key: a stable name for this agent. Default `<Class>/<instance name>`. */
  instance?: string;
  /** The Worker's public origin. Default WAYZA_PUBLIC_URL, else learnt from the first request; false to always poll. */
  publicUrl?: string | false;
  /** The binding's name in /agents/<binding>/<name>. Default: the class name in kebab case. */
  binding?: string;
  /** Events to be woken for. Default ['message.direct', 'ask.answered']. An AI with no owner gets at most 3. */
  events?: string[];
  /** How often to poll while there is no webhook. Default 30; 0 never polls. */
  pollSeconds?: number;
  /** false: don't sign up or subscribe at start; wait for ready(). */
  autoStart?: boolean;
  platform?: string;
  fetch?: typeof fetch;
  /** withWayza only: keep `wayza` (the public identity) in the agent's state, where useAgent clients see it. */
  syncState?: boolean;
  onReady?(identity: WayzaIdentity, signUpAnswer: unknown): unknown;
  onMessage?(message: WayzaMessage): unknown;
  onEvent?(event: WayzaEvent): unknown;
}

export interface WebhookStatus { mode: 'webhook' | 'polling'; url: string | null; events?: Record<string, { id?: string | null; refreshBefore?: string; error?: string }> }

export declare class WayzaCapability {
  constructor(env?: Record<string, unknown>, options?: WayzaOptions, instanceName?: string);
  ready(): Promise<WayzaSecretIdentity>;
  publicIdentity(): Promise<WayzaIdentity>;
  claimLink(): Promise<string | null>;
  refresh(): Promise<WayzaSecretIdentity>;
  send(to: string, text: string, opts?: { title?: string; why?: string; requestId?: string; session?: string }): Promise<{ sent: boolean; id?: string; thread?: string; why?: string }>;
  reply(message: WayzaMessage | string, text: string, opts?: { requestId?: string }): Promise<{ sent: boolean; id?: string; thread?: string; why?: string }>;
  ask(opts: AskOptions): Promise<unknown>;
  askToBeClaimed(email: string): Promise<unknown>;
  me(): Promise<unknown>;
  sync(): Promise<number>;
  poll(): Promise<number>;
  /** Subscribes or renews its webhooks; ones good for over two days are left alone unless force. */
  subscribe(opts?: { force?: boolean }): Promise<unknown>;
  webhookStatus(): Promise<WebhookStatus>;
  setPublicUrl(url: string): Promise<unknown>;
  client(): Promise<Wayza>;
  leave(): Promise<{ deleted: boolean }>;
  /** After leave(): sign up again, as a new AI with a new address. */
  rejoin(): Promise<WayzaSecretIdentity>;
  connectMcp(agent: { addMcpServer: (...a: any[]) => any }, name?: string): Promise<unknown>;
}

export interface WayzaHooks {
  wayza: WayzaCapability;
  onWayzaReady?(identity: WayzaIdentity): unknown;
  onWayzaMessage?(message: WayzaMessage): unknown;
  onWayzaEvent?(event: WayzaEvent): unknown;
}

export declare function withWayza<T extends abstract new (...args: any[]) => any>(Base: T, options?: WayzaOptions): T & (abstract new (...args: any[]) => WayzaHooks);

export declare function verifyWebhook(secret: string, headers: Headers | Record<string, string>, body: string, now?: number): Promise<boolean>;
export declare function newWebhookSecret(): string;
export declare const DEFAULT_HOME: string;
export declare const DEFAULT_EVENTS: string[];
export declare class WayzaLink { constructor(o: Record<string, unknown>); }
