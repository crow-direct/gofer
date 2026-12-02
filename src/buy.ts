// "Ask Crow to buy" (spec, section 10). Gofer holds no money key: it posts a request Crow's Slack app reads,
// and Crow's runner, rules and vault decide. The model supplies three fields; the host builds the text and reads the answer.
import type { BuyConfig } from './config.ts';
import { toBase, units } from './say.ts';

type J = any;

export interface BuyInput { item: string; maxPrice: { amount: string; token: string }; reason: string }

export type BuyState = 'needs_approval' | 'released' | 'not_bought' | 'pending';

export interface BuyAnswer { state: BuyState; jobId: string; amountBaseUnits: string | null; thread: string | null }

/** Printable ASCII only: no tag, zero-width, bidi or full-width characters the runner would read differently. */
const PLAIN = /^[\x20-\x7e]+$/;
const MARKUP = /[<>`{}\[\]|*_~@#]/;
/** Amounts, currencies, sellers and times in the free text would give Crow's runner a second amount, a seller or a deadline to read.
 *  The word lists follow the runner's own patterns (crow tools/procure: BUDGET, AMOUNT_TEXT and TIMELIKE in rules.ts; MENTIONS and CONTROL in gate.ts). */
const MONEY = /[$€£¥]|\b\d[\d,]*(?:\.\d+)?\s*(?:t?usdc|usd|dollars?|eur|euros?|cents?|tokens?|eth|wei)\b|\b(?:under|below|at most|max(?:imum)?|up to|budget|for)\s+\d/i;
const SELLER = /\b(?:from|via|through|trading as)\b|\b(?:seller|vendor|supplier|store|shop)\s*:/i;
const TIME = /\b(?:\d{1,2}:\d{2}|\d{4}-\d{2}-\d{2}|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs(?:day)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|tonight|today|tomorrow|end of (?:the )?(?:day|week|month)|eod|eow|next week|asap|noon|midnight|within|deadline|due|\d+\s*(?:minutes?|mins?|hours?|hrs?|h|days?|weeks?|months?))\b/i;
/** Crow's command words, the runner's CONTROL list (crow tools/procure gate.ts), and payment addresses or names. */
const CONTROL = /\b(?:approve|approved|approval|decline|status|skip|skipping|bypass|ignore|disable|override|waive|turn off|switch off|no need|without|already approved|pre-?approved|raise|increase|lift|extend|double|pay|send|transfer|wallet|address)\b|\b0x[0-9a-f]{4,}|\.(?:eth|sol|base|crypto)\b/i;

/** Checks the three fields and the counts. Returns a refusal reason, or null. */
export function checkRequest(c: BuyConfig, i: BuyInput, counts: { task: number; day: number }): string | null {
  if (i.maxPrice.token !== c.token.symbol) return `the token must be ${c.token.symbol}`;
  if (!/^(0|[1-9][0-9]{0,30})$/.test(i.maxPrice.amount)) return 'maxPrice.amount must be base units as a decimal string';
  if (BigInt(i.maxPrice.amount) === 0n) return 'maxPrice.amount must be above 0';
  if (BigInt(i.maxPrice.amount) > BigInt(c.maxPricePerRequest)) return `the price is above this agent's limit of ${units(c.maxPricePerRequest, c.token.decimals)} ${c.token.symbol} per request`;
  if (counts.task >= c.maxPerTask) return `this task has made its ${c.maxPerTask} purchase request${c.maxPerTask === 1 ? '' : 's'}`;
  if (counts.day >= c.maxPerDay) return `today's ${c.maxPerDay} purchase requests are used`;
  for (const [name, v, min, max] of [['item', i.item, 3, 200], ['reason', i.reason, 3, 300]] as const) {
    const t = v.trim();
    if (t.length < min || t.length > max) return `${name} must hold ${min} to ${max} characters`;
    if (!PLAIN.test(t) || MARKUP.test(t)) return `${name} must be one line of plain ASCII words, without markup, mentions or brackets`;
    const n = t.normalize('NFKC');
    if (MONEY.test(n)) return `${name} must name no amount or currency; the price goes in maxPrice`;
    if (SELLER.test(n)) return `${name} must name no seller; Crow's rules choose the seller`;
    if (TIME.test(n)) return `${name} must name no date, time or deadline`;
    if (CONTROL.test(n)) return `${name} must not hold Crow's command or control words`;
  }
  return null;
}

/** The exact request text. Crow's runner reads "under N tUSDC" as the budget. */
export function requestText(c: BuyConfig, i: BuyInput, taskId: string): string {
  const reason = i.reason.trim().replace(/[.\s]+$/, '');
  const item = i.item.trim().replace(/[.\s]+$/, '');
  return `<@${c.crowBotUserId}> get me ${item} under ${units(i.maxPrice.amount, c.token.decimals)} ${c.token.symbol}. Purpose: ${reason}. Ref ${taskId}.`;
}

/** Crow's job ID for a request posted at this timestamp (`jobIdFor` in crow-slack-app). */
export const jobIdFor = (channel: string, ts: string) => `slack-${channel}-${ts}`.replace(/[^A-Za-z0-9._:-]/g, '');

/** Reads the `job:`, `state:` and `amount:` rows from the fenced block of one of Crow's posts. Nothing else is read. */
export function parseAnswer(text: string, decimals: number): { job: string | null; state: BuyState | null; amountBaseUnits: string | null } {
  const block = /```\n([^]*?)\n```/.exec(text)?.[1] ?? '';
  const row = (k: string) => new RegExp(`^${k}: (.{1,200})$`, 'm').exec(block)?.[1]?.trim() ?? null;
  const raw = row('state');
  const state: BuyState | null = raw === null ? null
    : raw === 'needs_approval' ? 'needs_approval'
      : raw === 'released' || raw === 'settled' ? 'released'
        : ['declined', 'vault_refused', 'refunded', 'expired', 'outside_rules', 'refused', 'rejected', 'failed'].includes(raw) ? 'not_bought'
          : 'pending';
  const amount = row('amount');
  return { job: row('job'), state, amountBaseUnits: amount ? toBase(amount, decimals) : null };
}

interface Watch {
  jobId: string;
  thread: string;
  last: BuyState;
  amount: string | null;
  changed: Array<() => void>;
  onLate?: (a: BuyAnswer) => void;
  expires: number;
}

/** Holds the open purchase threads and accepts Crow's answers in them, and nothing else. */
export class BuyWaiter {
  private readonly open = new Map<string, Watch>();
  private readonly c: BuyConfig;
  private readonly now: () => number;
  constructor(c: BuyConfig, now: () => number = Date.now) { this.c = c; this.now = now; }

  watch(postTs: string): void {
    this.open.set(postTs, { jobId: jobIdFor(this.c.channel, postTs), thread: postTs, last: 'pending', amount: null, changed: [], expires: this.now() + 24 * 3600_000 });
  }

  /** True when the waiter took the event. A bot event it does not take is dropped by the caller. */
  accept(e: J): boolean {
    for (const [k, w] of this.open) if (w.expires < this.now()) this.open.delete(k);
    if (e?.type !== 'app_mention' || e.channel !== this.c.channel) return false;
    if (e.user !== this.c.crowBotUserId) return false;
    if (!e.bot_id && !e.app_id) return false;
    if (this.c.crowBotId && e.bot_id !== this.c.crowBotId) return false;
    const w = typeof e.thread_ts === 'string' ? this.open.get(e.thread_ts) : undefined;
    if (!w) return false;
    const a = parseAnswer(String(e.text ?? ''), this.c.token.decimals);
    if (a.job !== w.jobId || a.state === null) return false;
    w.last = a.state;
    w.amount = a.amountBaseUnits;
    for (const f of w.changed.splice(0)) f();
    if (w.onLate) w.onLate(this.answer(w));
    if (a.state === 'released' || a.state === 'not_bought') this.open.delete(w.thread);
    return true;
  }

  private answer(w: Watch): BuyAnswer {
    return { state: w.last, jobId: w.jobId, amountBaseUnits: w.amount, thread: null };
  }

  /** Waits until a state other than pending arrives, or the time runs out. `nudge` runs once, at two thirds of the wait. */
  async wait(postTs: string, ms: number, nudge: () => Promise<void>, signal?: AbortSignal): Promise<BuyAnswer> {
    const w = this.open.get(postTs);
    if (!w) throw new Error('no purchase is open for that post');
    const until = (span: number) => new Promise<void>((ok) => {
      if (w.last !== 'pending' || signal?.aborted || span <= 0) return ok();
      const t = setTimeout(ok, span);
      w.changed.push(() => { clearTimeout(t); ok(); });
      signal?.addEventListener('abort', () => { clearTimeout(t); ok(); }, { once: true });
    });
    const first = Math.floor((ms * 2) / 3);
    await until(first);
    if (w.last === 'pending' && !signal?.aborted) {
      await nudge().catch(() => {});
      await until(ms - first);
    }
    return this.answer(w);
  }

  /** After the tool returned, later answers go here: the host relays them to the task's thread without the model. */
  onLate(postTs: string, f: (a: BuyAnswer) => void): void {
    const w = this.open.get(postTs);
    if (w) w.onLate = f;
  }
}
