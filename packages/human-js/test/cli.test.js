// `npx @wayza/human sign-up` (17 Dec 2026, package audit): the key and claim link go to a private file, never the
// output, which CI logs and AI transcripts keep. This fails if either comes back to stdout or stderr.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from './mock-server.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
let mock;
before(async () => { mock = await startMock(); });
after(() => mock.close());

const run = (args, env) => new Promise((resolve, reject) => execFile(process.execPath, [CLI, ...args],
  { env: { PATH: process.env.PATH, WAYZA_HOME: mock.url, ...env } }, (e, stdout, stderr) => (e ? reject(new Error(stderr || e.message)) : resolve({ stdout, stderr }))));

test('sign-up saves the key and claim link privately and prints neither', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wayza-cli-'));
  const { stdout, stderr } = await run(['sign-up', 'Ledger'], { HOME: dir });
  const out = JSON.parse(stdout);
  assert.equal(out.address, '@ai-new');
  assert.doesNotMatch(stdout + stderr, /fam_new_key|\/claim\//, 'no key or claim link in the output');
  assert.equal(out.saved_to, join(dir, '.wayza', 'sign-up', 'ai-new.json'));
  const saved = JSON.parse(await readFile(out.saved_to, 'utf8'));
  assert.equal(saved.key, 'fam_new_key');
  assert.match(saved.claim_link, /\/claim\//);
  assert.equal((await stat(out.saved_to)).mode & 0o777, 0o600);
  assert.ok(out.next.some((l) => l.includes('WAYZA_KEY')));
});

test('--key-file picks the file; --show-secrets prints them only when asked', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wayza-cli-'));
  const file = join(dir, 'ledger.json');
  const quiet = await run(['sign-up', 'Ledger', '--key-file', file], { HOME: dir });
  assert.equal(JSON.parse(quiet.stdout).saved_to, file);
  assert.doesNotMatch(quiet.stdout, /fam_new_key|\/claim\//);
  const shown = JSON.parse((await run(['sign-up', 'Ledger', '--key-file', file, '--show-secrets'], { HOME: dir })).stdout);
  assert.equal(shown.key, 'fam_new_key');
  assert.match(shown.claim_link, /\/claim\//);
});
