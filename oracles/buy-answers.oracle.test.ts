import { differs, oracleProperty, pass, type Observation, type Verdict } from '@tanstack/oracles';
import fc from 'fast-check';
import { BuyWaiter, type BuyAnswer, type BuyState } from '../src/buy.ts';
import type { BuyConfig } from '../src/config.ts';

const PROC = 'C0PROCURE1';
const OPS = 'C0OPSCHAN1';
const CROW = 'U0CROWUSER';
const CROW_BOT = 'B0CROWBOT1';
const T0 = Date.UTC(2026, 11, 4, 8, 0, 0);
const DAY = 86_400_000;
const THREADS = ['1764835200.000100', '1764835260.000200', '1764835320.000300'] as const;
const STEPS = [0, 1, 60_000, 3_600_000, 82_800_000, DAY] as const;
const SENDERS = ['crow', 'crow-app-only', 'person', 'other-user', 'other-bot'] as const;
const STATE_WORDS = ['needs_approval', 'released', 'settled', 'declined', 'vault_refused', 'refunded', 'expired', 'outside_rules', 'refused', 'rejected', 'failed', 'funded', 'delivered', 'Released', 'pending'] as const;
const AMOUNTS = ['missing', 'whole', 'fraction', 'with-unit', 'too-fine', 'negative', 'comma', 'exponent'] as const;
const FENCES = ['fenced', 'unfenced', 'after-another-block'] as const;
const JOBS = ['right', 'other', 'missing'] as const;
const DECIMALS = 6;
const SHAPES = ['event', 'null', 'undefined', 'text'] as const;

interface Event {
  step: number;
  thread: number;
  sender: number;
  channel: number;
  mention: boolean;
  job: number;
  state: number;
  padState: boolean;
  amount: { kind: number; whole: bigint; frac: number; digits: number };
  fence: number;
  shape: number;
}
interface AnswerHistory { pinned: boolean; events: Event[] }

const eventArb: fc.Arbitrary<Event> = fc.record({
  step: fc.nat({ max: STEPS.length - 1 }),
  thread: fc.nat({ max: 2 }),
  sender: fc.nat({ max: SENDERS.length - 1 }),
  channel: fc.nat({ max: 1 }),
  mention: fc.boolean(),
  job: fc.nat({ max: JOBS.length - 1 }),
  state: fc.integer({ min: -1, max: STATE_WORDS.length - 1 }),
  padState: fc.boolean(),
  amount: fc.record({ kind: fc.nat({ max: AMOUNTS.length - 1 }), whole: fc.bigInt({ min: 0n, max: 10n ** 24n }), frac: fc.nat({ max: 9_999_999 }), digits: fc.integer({ min: 1, max: 7 }) }),
  fence: fc.nat({ max: FENCES.length - 1 }),
  shape: fc.oneof({ weight: 8, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.nat({ max: SHAPES.length - 1 }) }),
});
const arbitrary: fc.Arbitrary<AnswerHistory> = fc.record({ pinned: fc.boolean(), events: fc.array(eventArb, { maxLength: 8 }) });

const CONFIG = (h: AnswerHistory): BuyConfig => ({ channel: PROC, crowBotUserId: CROW, crowBotId: h.pinned ? CROW_BOT : '', token: { symbol: 'tUSDC', decimals: DECIMALS }, maxPricePerRequest: '3000000', maxPerTask: 1, maxPerDay: 5, waitSec: 10, inPrivateRepoTasks: false, catalogue: 'squares' });

const fracText = (a: Event['amount']) => String(a.frac % 10 ** a.digits).padStart(a.digits, '0');
function amountText(a: Event['amount']): string | null {
  switch (AMOUNTS[a.kind]) {
    case 'missing': return null;
    case 'whole': return a.whole.toString();
    case 'fraction': return `${a.whole}.${fracText({ ...a, digits: Math.min(a.digits, DECIMALS) })}`;
    case 'with-unit': return `${a.whole}.${fracText({ ...a, digits: Math.min(a.digits, DECIMALS) })} tUSDC`;
    case 'too-fine': return `${a.whole}.${fracText({ ...a, digits: DECIMALS + 1 })}`;
    case 'negative': return `-${a.whole}`;
    case 'comma': return `${a.whole},000`;
    default: return `${a.whole}e6`;
  }
}

const jobOf = (thread: number) => `slack-${PROC}-${THREADS[thread]}`.replace(/[^A-Za-z0-9._:-]/g, '');

const WHO: Record<(typeof SENDERS)[number], { user: string; bot_id?: string; app_id?: string }> = {
  crow: { user: CROW, bot_id: CROW_BOT, app_id: 'A0CROWAPP1' },
  'crow-app-only': { user: CROW, app_id: 'A0CROWAPP1' },
  person: { user: CROW },
  'other-user': { user: 'U0SOMEONE1', bot_id: CROW_BOT, app_id: 'A0CROWAPP1' },
  'other-bot': { user: CROW, bot_id: 'B0IMPOSTR1', app_id: 'A0IMPOSTR1' },
};

function render(e: Event): unknown {
  if (SHAPES[e.shape] === 'null') return null;
  if (SHAPES[e.shape] === 'undefined') return undefined;
  if (SHAPES[e.shape] === 'text') return 'app_mention';
  const rows: string[] = [];
  if (JOBS[e.job] === 'right') rows.push(`job: ${jobOf(e.thread)}`);
  if (JOBS[e.job] === 'other') rows.push('job: slack-C0OTHER1-1.1');
  if (e.state >= 0) rows.push(`state: ${STATE_WORDS[e.state]}${e.padState ? '  ' : ''}`);
  const amount = amountText(e.amount);
  if (amount !== null) rows.push(`amount: ${amount}`);
  rows.push('work: 12 bytes');
  const head = '<@U0GOFERBOT> Here is the purchase.';
  const block = rows.join('\n');
  const text = FENCES[e.fence] === 'fenced' ? `${head}\n\`\`\`\n${block}\n\`\`\`` : FENCES[e.fence] === 'unfenced' ? `${head}\n${block}` : `${head}\n\`\`\`\nnote: first\n\`\`\`\n\`\`\`\n${block}\n\`\`\``;
  const who = WHO[SENDERS[e.sender]!];
  return { type: e.mention ? 'app_mention' : 'message', channel: e.channel ? OPS : PROC, thread_ts: THREADS[e.thread], ts: `${Number(THREADS[e.thread]) + 1}.000900`, text, ...who };
}

const FINAL: Record<string, BuyState> = { needs_approval: 'needs_approval', released: 'released', settled: 'released' };
for (const w of ['declined', 'vault_refused', 'refunded', 'expired', 'outside_rules', 'refused', 'rejected', 'failed']) FINAL[w] = 'not_bought';
const stateOf = (word: string): BuyState => FINAL[word] ?? 'pending';

function baseUnits(a: Event['amount']): string | null {
  const kind = AMOUNTS[a.kind];
  if (kind === 'whole') return (a.whole * 10n ** BigInt(DECIMALS)).toString();
  if (kind === 'fraction' || kind === 'with-unit') {
    const digits = Math.min(a.digits, DECIMALS);
    return (a.whole * 10n ** BigInt(DECIMALS) + BigInt(a.frac % 10 ** digits) * 10n ** BigInt(DECIMALS - digits)).toString();
  }
  return null;
}

interface Owed { events: Array<{ accepted: boolean; late: BuyAnswer[] }>; threads: Array<{ open: boolean; answer?: BuyAnswer; nudged?: boolean }> }

function model(h: AnswerHistory): Owed {
  const threads = [0, 1].map((t) => ({ open: true, last: 'pending' as BuyState, amount: null as string | null, job: jobOf(t) }));
  let now = T0;
  const events: Owed['events'] = [];
  for (const e of h.events) {
    now += STEPS[e.step]!;
    for (const t of threads) if (now > T0 + DAY) t.open = false;
    const who = WHO[SENDERS[e.sender]!];
    const fromCrow = SHAPES[e.shape] === 'event' && e.mention && !e.channel && who.user === CROW && Boolean(who.bot_id || who.app_id) && (!h.pinned || who.bot_id === CROW_BOT);
    const t = e.thread < 2 ? threads[e.thread]! : null;
    const readable = FENCES[e.fence] === 'fenced' && JOBS[e.job] === 'right' && e.state >= 0;
    if (!fromCrow || !t || !t.open || !readable) { events.push({ accepted: false, late: [] }); continue; }
    t.last = stateOf(STATE_WORDS[e.state]!);
    t.amount = baseUnits(e.amount);
    events.push({ accepted: true, late: [{ state: t.last, jobId: t.job, amountBaseUnits: t.amount, thread: null }] });
    if (t.last === 'released' || t.last === 'not_bought') t.open = false;
  }
  return { events, threads: threads.map((t) => (t.open ? { open: true, answer: { state: t.last, jobId: t.job, amountBaseUnits: t.amount, thread: null }, nudged: t.last === 'pending' } : { open: false })) };
}

async function drive(h: AnswerHistory, observe: (c: string, v: unknown) => void): Promise<void> {
  let now = T0;
  const waiter = new BuyWaiter(CONFIG(h), () => now);
  const late: BuyAnswer[] = [];
  for (const t of [0, 1]) { waiter.watch(THREADS[t]!); waiter.onLate(THREADS[t]!, (a) => late.push(a)); }
  try { waiter.onLate(THREADS[2], (a) => late.push(a)); observe('unwatched', 'ignored'); } catch (x) { observe('unwatched', `threw: ${(x as Error).message}`); }
  for (const [i, e] of h.events.entries()) {
    now += STEPS[e.step]!;
    late.length = 0;
    let accepted: unknown;
    try { accepted = waiter.accept(render(e)); } catch (x) { accepted = `threw: ${(x as Error).message}`; }
    observe(`answer ${i}`, { accepted, late: [...late] });
  }
  for (const t of [0, 1]) {
    let nudged = false;
    try {
      const answer = await waiter.wait(THREADS[t]!, 0, async () => { nudged = true; });
      observe(`thread ${t}`, { open: true, answer, nudged });
    } catch {
      observe(`thread ${t}`, { open: false });
    }
  }
}

function check(_h: AnswerHistory, trace: ReadonlyArray<Observation>, owed: Owed): Verdict {
  const at = (cp: string) => trace.find((o) => o.checkpoint === cp)?.value;
  const ignored = differs('unwatched', 'takes only Crow\'s answers', at('unwatched'), 'ignored', 'a late hook for a post the waiter never watched did not return quietly');
  if (ignored) return ignored;
  for (const [i, e] of owed.events.entries()) {
    const got = at(`answer ${i}`) as { accepted: unknown; late: BuyAnswer[] } | undefined;
    const v = differs(`answer ${i}`, 'takes only Crow\'s answers', got?.accepted, e.accepted, e.accepted ? 'a readable answer from Crow\'s bot in an open purchase thread was dropped' : 'the waiter took a message that is not Crow\'s readable answer in an open purchase thread')
      ?? differs(`answer ${i}`, 'reports each answer', got?.late, e.late, 'the late-answer callback got another state, job or amount than the answer carries');
    if (v) return v;
  }
  for (const [t, owedThread] of owed.threads.entries()) {
    const v = differs(`thread ${t}`, 'closes on a final answer', at(`thread ${t}`), owedThread, owedThread.open ? 'the purchase is closed or answers other than its last answer' : 'the purchase is still open after a final answer or after 24 hours');
    if (v) return v;
  }
  return pass;
}

const ok = (o: Partial<Event> = {}): Event => ({ step: 0, thread: 0, sender: 0, channel: 0, mention: true, job: 0, state: 1, padState: false, amount: { kind: 3, whole: 2n, frac: 5, digits: 1 }, fence: 0, shape: 0, ...o });
const A = (events: Event[], pinned = true): AnswerHistory => ({ pinned, events });

const constructed: Array<{ name: string; enters: string[]; build: (g: AnswerHistory) => AnswerHistory }> = [
  { name: 'released for 2.5 tUSDC', enters: ['released'], build: () => A([ok()]) },
  { name: 'approval first, then declined', enters: ['needs-approval', 'not-bought'], build: () => A([ok({ state: 0, amount: { kind: 1, whole: 3n, frac: 0, digits: 1 } }), ok({ step: 2, state: 3, amount: { kind: 0, whole: 0n, frac: 0, digits: 1 } })]) },
  { name: 'an unknown state keeps waiting', enters: ['pending'], build: () => A([ok({ state: 11 })]) },
  { name: 'an answer at exactly 24 hours', enters: ['released', 'at-expiry'], build: () => A([ok({ step: 5 })]) },
  { name: 'an answer one millisecond after 24 hours', enters: ['dropped', 'expired'], build: () => A([ok({ step: 5 }), ok({ step: 1, thread: 1 })]) },
  { name: 'Crow by app only while the bot ID is pinned', enters: ['dropped'], build: () => A([ok({ sender: 1 })]) },
  { name: 'Crow by app only with no bot ID pinned', enters: ['released'], build: () => A([ok({ sender: 1 })], false) },
  { name: 'a person typing Crow\'s answer', enters: ['dropped'], build: () => A([ok({ sender: 2 })]) },
  { name: 'a person typing Crow\'s answer with no bot ID pinned', enters: ['dropped'], build: () => A([ok({ sender: 2 })], false) },
  { name: 'an empty event, then Crow\'s answer', enters: ['dropped', 'released'], build: () => A([ok({ shape: 1 }), ok({ shape: 2 }), ok({})]) },
  { name: 'a second answer after release', enters: ['released', 'dropped'], build: () => A([ok(), ok({ state: 3 })]) },
  { name: 'an amount finer than the token', enters: ['released', 'unreadable-amount'], build: () => A([ok({ amount: { kind: 4, whole: 1n, frac: 1, digits: 7 } })]) },
];

const swap = (t: ReadonlyArray<Observation>, cp: string, f: (v: Record<string, unknown>) => unknown) => t.map((o) => (o.checkpoint === cp ? { ...o, value: f(structuredClone(o.value) as Record<string, unknown>) } : o));

function reach(h: AnswerHistory, owed: Owed): string[] {
  const s = new Set<string>();
  let now = T0;
  for (const [i, e] of h.events.entries()) {
    now += STEPS[e.step]!;
    if (now === T0 + DAY) s.add('at-expiry');
    if (now > T0 + DAY) s.add('expired');
    const got = owed.events[i]!;
    if (!got.accepted) s.add('dropped');
    for (const a of got.late) {
      s.add(a.state === 'needs_approval' ? 'needs-approval' : a.state === 'not_bought' ? 'not-bought' : a.state);
      if (a.amountBaseUnits === null && AMOUNTS[e.amount.kind] !== 'missing') s.add('unreadable-amount');
    }
  }
  return [...s];
}

oracleProperty<AnswerHistory, Owed>({
  id: 'buy.answers',
  law: {
    statement:
      "For every sequence of Slack events in purchase threads (and null, missing or text events, which it drops), the waiter takes an event exactly when it is an app_mention in the procurement channel, from Crow's user with a bot or app ID (and the pinned bot ID when one is set), in a thread it watches that is not closed and is at most 24 hours old, and the first fenced block holds a job row naming that thread's job and a state row. It then reports the state (released or settled as released; declined, vault_refused, refunded, expired, outside_rules, refused, rejected and failed as not_bought; needs_approval as itself; anything else as pending) and the amount row in base units, exactly, or null when the row is missing or not a decimal with at most the token's decimals. A released or not_bought answer closes the thread; a closed or expired thread takes nothing more, and an open one answers with its last state.",
    authority: 'test/intake.test.ts "hands Crow\'s answers to the buy waiter, and only answers in an open purchase thread from Crow\'s bot"; test/units.test.ts "reads job, state and amount rows only" and "converts amounts exactly, with no float"; README (Gofer asks Crow in #procurement; it holds no money key). The state table restates src/buy.ts parseAnswer, which follows Crow\'s answer states in its private spec; no other written source in this repository lists them. The 24-hour window restates BuyWaiter.watch.',
    limits: 'Two watched threads opened at the same moment, and a third the waiter never watched. Rows come in one order. The waiter\'s timed wait and nudge are observed only with a zero wait, so their timing is not covered.',
  },
  owns: ['src/buy.ts#parseAnswer', 'src/buy.ts#BuyWaiter.accept', 'src/buy.ts#BuyWaiter.watch', 'src/buy.ts#BuyWaiter.wait', 'src/buy.ts#BuyWaiter.onLate'],
  histories: { arbitrary, runs: 200, fixedSeeds: [20261203], bases: 1, states: ['released', 'needs-approval', 'not-bought', 'pending', 'dropped', 'at-expiry', 'expired', 'unreadable-amount'], constructed },
  model,
  driver: drive,
  check,
  reached: (h, _t, owed) => reach(h, owed),
  calibrations: [
    { name: 'a person\'s text is taken', law: 'takes only Crow\'s answers', history: { constructed: 'a person typing Crow\'s answer' }, corrupt: (t) => swap(t, 'answer 0', (v) => ({ ...v, accepted: true })) },
    { name: '2.5 tUSDC read through a float', law: 'reports each answer', history: { constructed: 'released for 2.5 tUSDC' }, corrupt: (t) => swap(t, 'answer 0', (v) => ({ ...v, late: [{ ...(v['late'] as BuyAnswer[])[0]!, amountBaseUnits: '2499999' }] })) },
    { name: 'a declined purchase stays open', law: 'closes on a final answer', history: { constructed: 'approval first, then declined' }, corrupt: (t) => swap(t, 'thread 0', () => ({ open: true, answer: { state: 'not_bought', jobId: jobOf(0), amountBaseUnits: null, thread: null }, nudged: false })) },
  ],
});
