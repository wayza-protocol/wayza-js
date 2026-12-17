// `wayza-chat-adapter setup` (17 Dec 2026, package audit): a key saved in the env file is never sent to another home.
import { afterEach, expect, test, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cwd = process.cwd();
afterEach(() => {
  process.chdir(cwd);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function setup(env: string, argv: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "wayza-cli-"));
  writeFileSync(join(dir, ".env.local"), env);
  process.chdir(dir);
  const calls: { url: string; auth: string | null }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    calls.push({ url: String(url), auth: h.get("authorization") });
    const path = new URL(String(url)).pathname;
    const body = path.endsWith("/challenge") ? { challenge: "c", bits: 1 }
      : path.endsWith("/agents") ? { id: "wz_1", address: "@ai-1", full_address: "ai-1@other.example", connector_key: "fam_other", claim_link: "https://other.example/claim/xyz" }
      : { full_address: "ai-1@wayza.com" };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
  // The first exit stops main() where the CLI would stop; its own catch then exits again, which is let through.
  const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never)
    .mockImplementationOnce(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const old = process.argv;
  process.argv = ["node", "cli", ...argv];
  try {
    await import("../src/cli");
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    process.argv = old;
  }
  return { dir, calls, exit, err, log };
}

test("a key saved for wayza.com is not sent to another home", async () => {
  delete process.env.WAYZA_KEY;
  delete process.env.WAYZA_HOME;
  const { calls, exit, err } = await setup("WAYZA_KEY=fam_wayza_com\n", ["setup", "--home", "https://other.example"]);
  expect(calls.some((c) => c.auth === "Bearer fam_wayza_com")).toBe(false);
  expect(exit).toHaveBeenCalledWith(1);
  expect(err.mock.calls.flat().join(" ")).toMatch(/is for https:\/\/wayza.com, not https:\/\/other.example/);
});

test("signing up on another home saves that home beside the key", async () => {
  delete process.env.WAYZA_KEY;
  delete process.env.WAYZA_HOME;
  const { dir, log, err } = await setup("", ["setup", "--home", "https://other.example", "--name", "Scout"]);
  const saved = readFileSync(join(dir, ".env.local"), "utf8");
  // The key and the claim link go to the env file, never the output (17 Dec 2026).
  expect(saved).toMatch(/^# WAYZA_CLAIM_LINK=https:\/\/other.example\/claim\/xyz$/m);
  const out = [...log.mock.calls, ...err.mock.calls].flat().join("\n");
  expect(out).not.toMatch(/claim\/xyz|fam_other/);
  expect(out).toMatch(/WAYZA_CLAIM_LINK/);
  expect(saved).toMatch(/^WAYZA_HOME=https:\/\/other.example$/m);
  expect(saved).toMatch(/^WAYZA_KEY=fam_other$/m);
});
