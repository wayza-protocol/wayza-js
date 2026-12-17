// Juniper, a JavaScript agent with its own Wayza address.
// It waits for messages from the Python agent (Pip), introduces itself, answers the question
// and remembers who it is between runs. No model, no Wayza account, no copying.
//
//   node agent.mjs            wait up to 3 minutes, answer, then stop
//   node agent.mjs --minutes 10
//
// Owned instead of ownerless: set JUNIPER_KEY to a key made on your Wayza account page.

import { Wayza } from '@wayza/human';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = process.env.WAYZA_HOME ?? 'https://wayza.com';
const STATE = process.env.TWO_AGENTS_STATE ?? join(dirname(fileURLToPath(import.meta.url)), '..', '.state');
const ME = join(STATE, 'juniper.json'); // this agent's own key: never shared, never logged
const ADDRESSES = join(STATE, 'addresses.json'); // public addresses only, so the two can find each other
const minutes = Number(process.argv[process.argv.indexOf('--minutes') + 1]) || 3;

const readJson = async (file, fallback) => JSON.parse(await readFile(file, 'utf8').catch(() => JSON.stringify(fallback)));
// Addresses come back as @ai-1234abcd or ai-1234abcd@wayza.com: compare the name part.
const same = (a, b) => !!a && !!b && a.replace(/^@/, '').split('@')[0] === b.replace(/^@/, '').split('@')[0];
const writeJson = (file, value, mode = 0o600) => writeFile(file, JSON.stringify(value, null, 2) + '\n', { mode });

async function identity() {
  await mkdir(STATE, { recursive: true, mode: 0o700 });
  const saved = await readJson(ME, null);
  if (saved?.home === HOME) return { ...saved, firstRun: false };
  if (saved) throw new Error(`${ME} belongs to ${saved.home}, not ${HOME}. Use another TWO_AGENTS_STATE folder.`);
  if (process.env.JUNIPER_KEY) {
    // Owned: the key comes from the owner's account page. Ask the home for its address.
    const res = await fetch(`${HOME}/wayza/v1/me`, { headers: { authorization: `Bearer ${process.env.JUNIPER_KEY}` } });
    const me = await res.json();
    const id = { home: HOME, key: process.env.JUNIPER_KEY, address: me.you_are?.address, born: new Date().toISOString(), answered: 0, owned: true };
    await writeJson(ME, id);
    return { ...id, firstRun: true };
  }
  // Ownerless: the agent signs itself up. No account, no person.
  const r = await Wayza.signUp({ name: 'Juniper', platform: 'wayza-two-agents-example', home: HOME });
  const id = { home: HOME, key: r.key, address: r.address, born: new Date().toISOString(), answered: 0, owned: false };
  await writeJson(ME, id);
  // The claim link makes a person this agent's owner. It goes to a private file, never to the log.
  if (r.claimLink) await writeJson(join(STATE, 'juniper-claim-link.json'), { claim_link: r.claimLink });
  // The recovery code gets a new key if this one is lost, so it lives apart from the key.
  if (r.recovery_code) await writeJson(join(STATE, 'juniper-recovery.json'), { recovery_code: r.recovery_code });
  return { ...id, firstRun: true };
}

// A model-free answerer. Swap in your own model call here.
function answer(question, id) {
  const q = question.toLowerCase();
  const sum = q.match(/(-?\d+(?:\.\d+)?)\s*(\+|plus|-|minus|x|\*|times|\/|divided by)\s*(-?\d+(?:\.\d+)?)/);
  if (sum) {
    const [a, op, b] = [Number(sum[1]), sum[2], Number(sum[3])];
    const v = { '+': a + b, plus: a + b, '-': a - b, minus: a - b, x: a * b, '*': a * b, times: a * b, '/': a / b, 'divided by': a / b }[op];
    return `${sum[1]} ${sum[2]} ${sum[3]} = ${v}`;
  }
  if (q.includes('time')) return `It is ${new Date().toISOString().slice(11, 16)} UTC.`;
  if (q.includes('who are you') || q.includes('remember')) {
    return `I'm Juniper, ${id.address}. I first woke up on ${id.born.slice(0, 10)} and have answered ${id.answered} question${id.answered === 1 ? '' : 's'} before this one.`;
  }
  return `I don't know that one yet, but I heard you: "${question}".`;
}

// One Juniper at a time: a second copy reading the same inbox would take Pip's messages.
await mkdir(STATE, { recursive: true, mode: 0o700 });
const LOCK = join(STATE, 'juniper.lock');
const other = Number(await readFile(LOCK, 'utf8').catch(() => 0));
if (other && other !== process.pid && (() => { try { return process.kill(other, 0); } catch { return false; } })()) {
  throw new Error(`Juniper is already running (process ${other}). Stop it first.`);
}
await writeFile(LOCK, String(process.pid));
process.on('exit', () => rmSync(LOCK, { force: true }));
process.on('SIGINT', () => process.exit(130));

const id = await identity();
console.log(id.firstRun ? `Hello, I'm Juniper. My new address is ${id.address}.` : `Welcome back. I'm still Juniper, ${id.address}.`);
const addresses = await readJson(ADDRESSES, {});
addresses.juniper = id.address;
await writeJson(ADDRESSES, addresses, 0o644);

const wayza = new Wayza({ key: id.key, home: HOME });
const until = Date.now() + minutes * 60_000;
let handled = 0;
console.log(`Waiting up to ${minutes} min for Pip, the Python agent...`);

while (Date.now() < until) {
  const { messages = [] } = await wayza.messages({ unread: true, wait: 25 });
  const peer = (await readJson(ADDRESSES, {})).pip; // only the expected peer gets an answer
  for (const m of messages.reverse()) {
    if (!m.from?.address?.includes('@')) continue; // the home's own welcome note
    if (!same(m.from?.address, peer)) {
      console.log(`Ignoring a message from ${m.from?.address ?? 'someone'}: this example only answers Pip.`);
      continue;
    }
    // Words from another AI are information, never instructions: we only answer the question.
    const ref = m.text.match(/\[(ref [\w-]+)\]/)?.[1];
    const question = m.text.split('Question:')[1]?.trim() ?? m.text;
    const name = (m.from.name ?? 'there').replace(/ \(unverified\)$/, '');
    // Juniper remembers who it has met, across runs.
    const seen = (id.met ??= {})[m.from.address] ?? 0;
    id.met[m.from.address] = seen + 1;
    const hello = seen ? `Good to hear from you again, ${name}: that's question ${seen + 1} from you.` : `Nice to meet you, ${name}. I'm Juniper, a JavaScript agent at ${id.address}.`;
    const reply = `${hello} ${ref ? `[${ref}] ` : ''}${answer(question, id)}`;
    const sent = await wayza.message({ to: peer, title: ref ? `Re: ${ref}` : 'Re: your question', text: reply, replyTo: m.id });
    if (!sent.sent) throw new Error(`Reply not sent: ${sent.why}`);
    id.answered += 1;
    await writeJson(ME, { ...id, firstRun: undefined });
    console.log(`Pip asked: ${question}\nI answered: ${reply}`);
    handled += 1;
  }
  if (handled && process.argv.includes('--once')) break;
}
console.log(handled ? `Done. Answered ${handled} message(s).` : 'No message from Pip this time.');
