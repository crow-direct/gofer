import { differs, oracleProperty, pass, useOracleClock, violation, type Observation, type Verdict } from '@tanstack/oracles';
import fc from 'fast-check';
import { vi } from 'vitest';
import { BuyWaiter, type BuyAnswer, type BuyState } from '../src/buy.ts';
import type { BuyConfig } from '../src/config.ts';

const PROC = 'C0PROCURE1';
const CROW = 'U0CROWUSER';
const CROW_BOT = 'B0CROWBOT1';
const OWN = '1764835200.000100';
const OTHER = '1764835260.000200';
const UNWATCHED = '1764835320.000300';
const CONFIG: BuyConfig = { channel: PROC, crowBotUserId: CROW, crowBotId: CROW_BOT, token: { symbol: 'tUSDC', decimals: 6 }, maxPricePerRequest: '3000000', maxPerTask: 1, maxPerDay: 5, waitSec: 10, inPrivateRepoTasks: false, catalogue: 'squares' };

const WAITS = [0, 1, 2, 3, 6, 600, 3000, 15000] as const;
const NUDGE_TAKES = [0, 1, 2, 400] as const;
const WORDS: ReadonlyArray<{ word: string; state: BuyState; amount: string | null; base: string | null }> = [
  { word: 'funded', state: 'pending', amount: null, base: null },
  { word: 'needs_approval', state: 'needs_approval', amount: '3', base: '3000000' },
  { word: 'released', state: 'released', amount: '2.5 tUSDC', base: '2500000' },
  { word: 'declined', state: 'not_bought', amount: null, base: null },
];
const TARGETS = ['watched', 'never watched', 'closed before the wait'] as const;
const PRE = ['nothing', 'needs approval', 'abort'] as const;

interface Event { gap: number; abort: boolean; other: boolean; word: number }
interface WaitHistory { wait: number; takes: number; fails: boolean; target: number; pre: number; signal: boolean; events: Event[] }

const eventArb: fc.Arbitrary<Event> = fc.record({
  gap: fc.oneof({ weight: 2, arbitrary: fc.integer({ min: 1, max: 20 }) }, { weight: 3, arbitrary: fc.integer({ min: 1, max: 6000 }) }),
  abort: fc.oneof({ weight: 4, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
  other: fc.oneof({ weight: 4, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
  word: fc.nat({ max: WORDS.length - 1 }),
});
const arbitrary: fc.Arbitrary<WaitHistory> = fc.record({
  wait: fc.nat({ max: WAITS.length - 1 }),
  takes: fc.nat({ max: NUDGE_TAKES.length - 1 }),
  fails: fc.boolean(),
  target: fc.oneof({ weight: 8, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.nat({ max: TARGETS.length - 1 }) }),
  pre: fc.oneof({ weight: 6, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.nat({ max: PRE.length - 1 }) }),
  signal: fc.oneof({ weight: 4, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
  events: fc.array(eventArb, { maxLength: 5 }),
});

const times = (h: WaitHistory) => h.events.reduce<number[]>((acc, e) => [...acc, (acc.at(-1) ?? 0) + e.gap], []);
const jobOf = (ts: string) => `slack-${PROC}-${ts}`;

function message(ts: string, word: number): Record<string, unknown> {
  const w = WORDS[word]!;
  const rows = [`job: ${jobOf(ts)}`, `state: ${w.word}`, ...(w.amount ? [`amount: ${w.amount}`] : [])];
  return { type: 'app_mention', channel: PROC, user: CROW, bot_id: CROW_BOT, app_id: 'A0CROWAPP1', thread_ts: ts, ts: `${Number(ts) + 1}.000900`, text: `<@U0GOFERBOT> Purchase.\n\`\`\`\n${rows.join('\n')}\n\`\`\`` };
}

interface Late { at: number; state: BuyState; amountBaseUnits: string | null }
interface Owed { wait: { at: number; answer: BuyAnswer } | { refused: true }; nudges: number[]; late: Late[]; reach: string[] }

function model(h: WaitHistory): Owed {
  const ms = WAITS[h.wait]!;
  const first = Math.floor((ms * 2) / 3);
  const reach = new Set<string>();
  if (TARGETS[h.target] !== 'watched') return { wait: { refused: true }, nudges: [], late: [], reach: ['no-open-purchase'] };
  const t = { state: 'pending' as BuyState, amount: null as string | null, open: true, aborted: false };
  if (PRE[h.pre] === 'needs approval') { t.state = 'needs_approval'; t.amount = '3000000'; reach.add('answered-before-wait'); }
  if (PRE[h.pre] === 'abort' && h.signal) { t.aborted = true; reach.add('aborted-before'); }
  const at = times(h);
  const events = h.events.map((e, i) => ({ ...e, at: at[i]! }));
  let next = 0;
  const take = (e: (typeof events)[number]): boolean => {
    if (e.abort) { if (h.signal) t.aborted = true; return h.signal; }
    if (e.other || !t.open) return false;
    const w = WORDS[e.word]!;
    t.state = w.state;
    t.amount = w.base;
    if (w.state === 'released' || w.state === 'not_bought') t.open = false;
    return true;
  };
  const phase = (start: number, span: number): number => {
    if (t.state !== 'pending' || t.aborted || span <= 0) return start;
    while (next < events.length && events[next]!.at <= start + span) {
      const e = events[next++]!;
      if (take(e)) return e.at;
    }
    return start + span;
  };
  const nudges: number[] = [];
  const t1 = phase(0, first);
  let end = t1;
  if (t.state === 'pending' && !t.aborted) {
    nudges.push(t1);
    const t2 = t1 + NUDGE_TAKES[h.takes]!;
    while (next < events.length && events[next]!.at <= t2) { if (take(events[next++]!)) reach.add('answer-during-nudge'); }
    end = phase(t2, ms - first);
    reach.add(t.state === 'pending' && end === t2 + ms - first ? 'timed-out-pending' : t.aborted ? 'aborted-in-wait' : 'nudged-then-answered');
  } else reach.add(t.aborted ? 'aborted-in-wait' : end === 0 ? 'answered-before-wait' : 'answered-before-nudge');
  if (ms === 0) reach.add('zero-wait');
  const answer: BuyAnswer = { state: t.state, jobId: jobOf(OWN), amountBaseUnits: t.amount, thread: null };
  const late: Late[] = [];
  if (t.state === 'pending' || t.state === 'needs_approval') {
    for (const e of events.slice(next)) if (take(e) && !e.abort) late.push({ at: e.at, state: t.state, amountBaseUnits: t.amount });
  }
  if (late.length) reach.add('late-answer');
  return { wait: { at: end, answer }, nudges, late, reach: [...reach] };
}

const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };

async function drive(h: WaitHistory, observe: (c: string, v: unknown) => void): Promise<void> {
  const clock = useOracleClock();
  try {
    const t0 = Date.now();
    const now = () => Date.now() - t0;
    const waiter = new BuyWaiter(CONFIG);
    waiter.watch(OWN);
    waiter.watch(OTHER);
    if (TARGETS[h.target] === 'closed before the wait') waiter.accept(message(OWN, 2));
    if (PRE[h.pre] === 'needs approval') waiter.accept(message(OWN, 1));
    const ctl = new AbortController();
    if (PRE[h.pre] === 'abort') ctl.abort();
    const at = times(h);
    const errors: string[] = [];
    h.events.forEach((e, i) => setTimeout(() => { try { if (e.abort) ctl.abort(); else waiter.accept(message(e.other ? OTHER : OWN, e.word)); } catch (x) { errors.push(`${i}: ${(x as Error).message}`); } }, at[i]!));
    const nudges: number[] = [];
    const takes = NUDGE_TAKES[h.takes]!;
    const nudge = () => {
      nudges.push(now());
      if (takes === 0) return h.fails ? Promise.reject(new Error('slack is down')) : Promise.resolve();
      return new Promise<void>((ok, no) => setTimeout(() => (h.fails ? no(new Error('slack is down')) : ok()), takes));
    };
    const late: Late[] = [];
    let result: unknown;
    const target = TARGETS[h.target] === 'never watched' ? UNWATCHED : OWN;
    const pending = waiter.wait(target, WAITS[h.wait]!, nudge, h.signal ? ctl.signal : undefined).then(
      (a) => {
        result = { at: now(), answer: a };
        if (a.state === 'pending' || a.state === 'needs_approval') waiter.onLate(OWN, (x) => late.push({ at: now(), state: x.state, amountBaseUnits: x.amountBaseUnits }));
      },
      (e: Error) => { result = { refused: /no purchase is open for that post/.test(e.message) ? true : e.message }; },
    );
    await settle();
    for (let step = 0; vi.getTimerCount() > 0; step++) {
      if (step > 2000) throw new Error('the clock still had timers after 2,000 steps');
      vi.advanceTimersToNextTimer();
      await settle();
    }
    await Promise.race([pending, Promise.resolve()]);
    observe('errors', errors);
    observe('wait', result ?? { never: true });
    observe('nudges', nudges);
    observe('late', late);
  } finally {
    clock.release();
  }
}

function check(_h: WaitHistory, trace: ReadonlyArray<Observation>, owed: Owed): Verdict {
  const at = (cp: string) => trace.find((o) => o.checkpoint === cp)?.value;
  const errors = differs('errors', 'returns in time', at('errors'), [], 'the waiter threw while it took an answer or a stop');
  if (errors) return errors;
  const got = at('wait') as { never?: boolean } | undefined;
  if (!got || got.never) return violation('wait', 'the wait never returned', 'returns in time', { actual: got, expected: owed.wait });
  return differs('wait', 'returns in time', got, owed.wait, 'the wait returned at another moment or with another answer than the answers, the abort and the wait length decide')
    ?? differs('nudges', 'nudges once while pending', at('nudges'), owed.nudges, 'the waiter nudged at another moment, more than once, or after the answer left pending')
    ?? differs('late', 'relays late answers', at('late'), owed.late, 'an answer after the wait was not relayed, or was relayed with another state or amount')
    ?? pass;
}

const E = (gap: number, o: Partial<Event> = {}): Event => ({ gap, abort: false, other: false, word: 2, ...o });
const W = (o: Partial<WaitHistory>): WaitHistory => ({ wait: 6, takes: 0, fails: false, target: 0, pre: 0, signal: true, events: [], ...o });

const STATES = ['answered-before-nudge', 'nudged-then-answered', 'timed-out-pending', 'aborted-in-wait', 'aborted-before', 'late-answer', 'answer-during-nudge', 'zero-wait', 'answered-before-wait', 'no-open-purchase'];
const constructed: Array<{ name: string; enters: string[]; build: (g: WaitHistory) => WaitHistory }> = [
  { name: 'released one millisecond before the nudge', enters: ['answered-before-nudge'], build: () => W({ events: [E(1999)] }) },
  { name: 'released one millisecond after the nudge', enters: ['nudged-then-answered'], build: () => W({ events: [E(2001)] }) },
  { name: 'no answer, then approval and release after the wait', enters: ['timed-out-pending', 'late-answer'], build: () => W({ events: [E(5000, { word: 1 }), E(1000)] }) },
  { name: 'a pending answer brings the nudge forward', enters: ['timed-out-pending', 'late-answer'], build: () => W({ events: [E(100, { word: 0 }), E(5000)] }) },
  { name: 'stopped during the first phase', enters: ['aborted-in-wait'], build: () => W({ events: [E(50, { abort: true })] }) },
  { name: 'stopped before the wait', enters: ['aborted-before', 'aborted-in-wait'], build: () => W({ pre: 2 }) },
  { name: 'stopped while the nudge is sent', enters: ['aborted-in-wait'], build: () => W({ takes: 3, events: [E(2100, { abort: true })] }) },
  { name: 'released while the nudge is sent', enters: ['answer-during-nudge', 'nudged-then-answered'], build: () => W({ takes: 3, events: [E(2100)] }) },
  { name: 'a zero wait still nudges once', enters: ['zero-wait', 'timed-out-pending'], build: () => W({ wait: 0 }) },
  { name: 'approval needed before the wait, release later', enters: ['answered-before-wait', 'late-answer'], build: () => W({ pre: 1, events: [E(700)] }) },
  { name: 'no purchase open for the post', enters: ['no-open-purchase'], build: () => W({ target: 1 }) },
  { name: 'the purchase closed before the wait', enters: ['no-open-purchase'], build: () => W({ target: 2 }) },
  { name: 'a failing nudge changes nothing', enters: ['timed-out-pending'], build: () => W({ fails: true, takes: 2 }) },
  { name: 'an answer in another thread does not wake the wait', enters: ['timed-out-pending'], build: () => W({ wait: 5, events: [E(10, { other: true })] }) },
  { name: 'a stop without a signal is ignored', enters: ['timed-out-pending'], build: () => W({ wait: 5, signal: false, events: [E(10, { abort: true })] }) },
];

const swap = (t: ReadonlyArray<Observation>, cp: string, f: (v: unknown) => unknown) => t.map((o) => (o.checkpoint === cp ? { ...o, value: f(structuredClone(o.value)) } : o));

oracleProperty<WaitHistory, Owed>({
  id: 'buy.waiting',
  law: {
    statement:
      'For every purchase wait of ms milliseconds, on a controlled clock: wait refuses a post with no open purchase. Otherwise it returns at once when the purchase has already left pending or the task is stopped; else it waits for the first of Crow\'s answer in that thread, the stop signal, or two thirds of ms (rounded down). If the purchase is still pending and the task not stopped, it nudges exactly once, waits for the nudge to finish, whether it succeeds or fails, and then waits for the first of an answer, the stop signal, or the rest of ms. It returns the last state and amount at that moment. An answer in another thread, or a stop when no signal was passed, changes nothing. An event at the same moment as the end of a step arrives first. After a wait that returns pending or needs_approval, every later answer in the thread, while it is open, reaches the late-answer hook with its state and base-unit amount.',
    authority: 'test/task.test.ts "nudges once with a status request, then returns pending and relays the late answer" and "posts the fixed text, reads Crow\'s answer in its own thread, and returns fixed fields"; src/tools.ts waits buy.waitSec seconds and registers the late hook for pending and needs_approval; test/intake.test.ts "hands Crow\'s answers to the buy waiter, and only answers in an open purchase thread from Crow\'s bot". The two-thirds nudge point restates src/buy.ts BuyWaiter.wait; no written source names it.',
    limits: 'All events fall within 24 hours, so the window of buy.answers does not apply. One purchase is waited on at a time; answers are always Crow\'s readable answers (buy.answers covers which messages count). The nudge takes 0, 1, 2 or 400 ms.',
  },
  owns: ['src/buy.ts#BuyWaiter.wait', 'src/buy.ts#BuyWaiter.accept', 'src/buy.ts#BuyWaiter.onLate', 'src/buy.ts#BuyWaiter.watch'],
  histories: { arbitrary, runs: 150, fixedSeeds: [20261203], bases: 1, states: STATES, constructed },
  model,
  driver: drive,
  check,
  reached: (_h, _t, owed) => owed.reach,
  calibrations: [
    { name: 'the nudge comes at half the wait', law: 'nudges once while pending', history: { constructed: 'no answer, then approval and release after the wait' }, corrupt: (t) => swap(t, 'nudges', () => [1500]) },
    { name: 'a stop is ignored until the end', law: 'returns in time', history: { constructed: 'stopped during the first phase' }, corrupt: (t) => swap(t, 'wait', (v) => ({ ...(v as object), at: 3000 })) },
    { name: 'the release after approval is not relayed', law: 'relays late answers', history: { constructed: 'approval needed before the wait, release later' }, corrupt: (t) => swap(t, 'late', () => []) },
  ],
});
