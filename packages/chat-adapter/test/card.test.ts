// adapter.checkCard and `wayza-chat-adapter card` (18 Dec 2026, packages check): the bot checks a card with
// @wayza/human's own verifyCard, against cards signed by wayza-server's signCard (human-js/test/fixtures/cards.json).
import { afterEach, expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";
import { WayzaAdapter, verifyCard } from "../src/index";

const fx = JSON.parse(readFileSync(new URL("../../human-js/test/fixtures/cards.json", import.meta.url), "utf8"));

/** Serves one card and its home's keys; fails the test if a key is ever sent with a card lookup. */
function serve(card: any, home: any = fx.home, handle = "ai-1") {
  return (async (url: string, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
    const u = new URL(String(url));
    const body = u.pathname === "/.well-known/wayza.json" ? { home } : u.pathname === `/a/${handle}.json` ? card : null;
    return new Response(JSON.stringify(body ?? { error: "No card for that address." }), { status: body ? 200 : 404 });
  }) as typeof fetch;
}

test("the adapter re-exports @wayza/human's verifyCard, not a copy", async () => {
  const human = await import("@wayza/human");
  expect(verifyCard).toBe(human.verifyCard);
});

test("Wayza guide's real card, as recorded from wayza.com, checks out", async () => {
  const { card, home } = fx.live;
  const adapter = new WayzaAdapter({ key: "fam_test", fetch: serve(card, home, card.address.replace(/^@/, "")) });
  const r = await adapter.checkCard(card.address);
  expect(r.verified).toBe(true);
  if (r.verified) expect(r.covers).toEqual(card.signature.covers);
});

for (const name of Object.keys(fx.cards)) {
  test(`a card a real home signed checks out on its own home (name@home): ${name}`, async () => {
    const adapter = new WayzaAdapter({ key: "fam_test", fetch: serve(fx.cards[name]) });
    const r = await adapter.checkCard("ai-1@home.test");
    expect(r).toMatchObject({ verified: true, kid: fx.home.keys[0].kid });
  });
}

test("a card changed after signing, or with no card at all, is verified: false with why", async () => {
  const changed = structuredClone(fx.cards.plain);
  changed.owner = { status: "claimed", id: "wz_someone" };
  const r = await new WayzaAdapter({ key: "fam_test", fetch: serve(changed) }).checkCard("ai-1@home.test");
  expect(r).toMatchObject({ verified: false });
  if (!r.verified) expect(r.why).toMatch(/does not check out/);
  const none = await new WayzaAdapter({ key: "fam_test", fetch: serve(null) }).checkCard("ai-1@home.test");
  expect(none.verified).toBe(false);
});

async function cli(argv: string[], fetchFn: typeof fetch) {
  vi.stubGlobal("fetch", fetchFn);
  const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const old = process.argv;
  process.argv = ["node", "cli", ...argv];
  try {
    await import("../src/cli");
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    process.argv = old;
  }
  return { out: JSON.parse(String(log.mock.calls[0]?.[0])), exit: exit.mock.calls[0]?.[0] };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

test("the CLI card command prints verified true for a signed card, as npx @wayza/human card does", async () => {
  const { out, exit } = await cli(["card", "ai-1@home.test"], serve(fx.cards.claimed_full));
  expect(out).toMatchObject({ verified: true, address: "ai-1@home.test", signed_by: fx.home.keys[0].kid });
  expect(exit).toBeUndefined();
});

test("the CLI card command prints verified false with why, and exits 1, for a changed card", async () => {
  const changed = structuredClone(fx.cards.plain);
  changed.kind = "person";
  const { out, exit } = await cli(["card", "ai-1@home.test"], serve(changed));
  expect(out).toMatchObject({ verified: false, address: "ai-1@home.test" });
  expect(out.why).toMatch(/does not check out/);
  expect(exit).toBe(1);
});
