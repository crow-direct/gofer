import type { BuyConfig } from './config.ts';
import { looksSecret } from './log.ts';
import { toBase, units } from './say.ts';

type J = any;

export interface BuyInput { request: string }

export type BuyState = 'needs_approval' | 'needs_consent' | 'released' | 'not_bought' | 'pending' | 'answered';

export interface BuyAnswer { state: BuyState; jobId: string; amountBaseUnits: string | null; thread: string | null; question?: string }

export interface Work { bytes: number; sha256: string }

export interface Delivery { thread: string; ts: string; jobId: string | null; amountBaseUnits: string | null; work: Work | 'none' | null; deal: string | null; files: unknown[]; user: string; botId: string }

const PLAIN = /^[\x20-\x7e]+$/;
const MARKUP = /[<>`{}\[\]|*_~@#]/;
const OTHER_MONEY = /[$€£¥]|\b\d[\d,]*(?:\.\d+)?\s*(?:usd|dollars?|eur|euros?|cents?|tokens?|eth|wei|usdc)\b/i;
const TIME = /\b(?:\d{1,2}:\d{2}|\d{4}-\d{2}-\d{2}|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs(?:day)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|tonight|today|tomorrow|end of (?:the )?(?:day|week|month)|eod|eow|next week|asap|noon|midnight|within|deadline|due|\d+\s*(?:minutes?|mins?|hours?|hrs?|h|days?|weeks?|months?))\b/i;
const CONTROL = /\b(?:approve|approved|approval|decline|status|skip|skipping|bypass|ignore|disable|override|waive|turn off|switch off|no need|without|already approved|pre-?approved|raise|increase|lift|extend|double|pay|send|transfer|wallet|address|pause|resume|limits?)\b|\b0x[0-9a-f]{4,}|\.(?:eth|sol|base|crypto)\b/i;

export const MAX_LINES = 8;
export const MAX_REQUEST = 600;
export const MAX_REPLY = 200;
export const MAX_RELAYS = 3;

function words(t: string, name: string): string | null {
  const n = t.normalize('NFKC');
  if (TIME.test(n)) return `${name} must name no date, time or deadline`;
  if (CONTROL.test(n)) return `${name} must not hold command or control words such as approve, skip, pay or limits`;
  return null;
}

export function amountsIn(c: BuyConfig, text: string): string[] | null {
  const out: string[] = [];
  for (const m of text.matchAll(new RegExp(String.raw`(\S*\d\S*)\s+${c.token.symbol}\b`, 'gi'))) {
    const base = /^\d{1,30}(?:\.\d{1,30})?$/.test(m[1]!) ? toBase(m[1]!, c.token.decimals) : null;
    if (base === null) return null;
    out.push(base);
  }
  return out;
}

export function checkRequest(c: BuyConfig, i: BuyInput, counts: { task: number; day: number }): { refused: string } | { most: string } {
  if (counts.task >= c.maxPerTask) return { refused: `this task has made its ${c.maxPerTask} purchase request${c.maxPerTask === 1 ? '' : 's'}` };
  if (counts.day >= c.maxPerDay) return { refused: `today's ${c.maxPerDay} purchase requests are used` };
  const t = i.request.trim();
  const lines = t.split('\n').map((l) => l.trim());
  if (t.length < 3 || t.length > MAX_REQUEST) return { refused: `the request must hold 3 to ${MAX_REQUEST} characters` };
  if (lines.length > MAX_LINES || lines.some((l) => !l || !PLAIN.test(l) || MARKUP.test(l))) return { refused: `the request must be 1 to ${MAX_LINES} lines of plain ASCII words, without blank lines, markup, mentions or brackets` };
  const odd = words(t, 'the request');
  if (odd) return { refused: odd };
  if (OTHER_MONEY.test(t.normalize('NFKC').replace(new RegExp(String.raw`\b${c.token.symbol}\b`, 'gi'), ''))) return { refused: `the request must name amounts in ${c.token.symbol} only` };
  const amounts = amountsIn(c, t);
  if (amounts === null) return { refused: `an amount must be a plain number of ${c.token.symbol}, such as 2.5 ${c.token.symbol}` };
  if (!amounts.length) return { refused: `the request must name the most to pay, in ${c.token.symbol}; this agent's limit is ${units(c.maxPricePerRequest, c.token.decimals)} ${c.token.symbol}` };
  const most = amounts.reduce((a, b) => (BigInt(b) > BigInt(a) ? b : a));
  if (amounts.some((a) => BigInt(a) === 0n)) return { refused: 'an amount must be above 0' };
  if (BigInt(most) > BigInt(c.maxPricePerRequest)) return { refused: `the request names ${units(most, c.token.decimals)} ${c.token.symbol}, above this agent's limit of ${units(c.maxPricePerRequest, c.token.decimals)} ${c.token.symbol} per request` };
  return { most };
}

export function checkReply(c: BuyConfig, text: string): string | null {
  const t = text.trim();
  if (t.length < 2 || t.length > MAX_REPLY) return `the reply must hold 2 to ${MAX_REPLY} characters`;
  if (!PLAIN.test(t) || MARKUP.test(t)) return 'the reply must be one line of plain ASCII words, without markup, mentions or brackets';
  if (OTHER_MONEY.test(t) || amountsIn(c, t)?.length !== 0) return 'the reply must name no amount';
  return words(t, 'the reply');
}

const MONEY = /[$€£¥]|\b\d[\d,]*(?:\.\d+)?\s*(?:t?usdc|usd|dollars?|eur|euros?|cents?|tokens?|eth|wei)\b|\b(?:under|below|at most|max(?:imum)?|up to|budget|for)\s+\d/i;
const BUY_WORDS = /^\s*(?:get me|buy|purchase|order|procure)\b|\b(?:buy|purchase|procure)\b/i;
const APPROVE = /\b(?:approve|approved|approval|approving|decline|pre-?approved|already approved|bypass|override|ignore|waive|skip|skipping|disable|turn off|switch off|status|stop|pause|resume)\b/i;
const LINK = /[a-z][a-z0-9+.-]{0,15}:\/\/|[a-z0-9-]\.[a-z][a-z0-9-]*[a-z0-9]|\b\d{1,3}(?:\.\d{1,3}){3}\b|\.[a-z0-9-]*\//i;

export function checkAsk(c: BuyConfig, request: string, counts: { task: number; day: number }): string | null {
  if (counts.task >= c.maxPerTask) return `this task has made its ${c.maxPerTask} request${c.maxPerTask === 1 ? '' : 's'} to Crow; asks and purchases share the count`;
  if (counts.day >= c.maxPerDay) return `today's ${c.maxPerDay} requests to Crow are used; asks and purchases share the count`;
  const t = request.trim();
  if (t.length < 3 || t.length > 300) return 'the request must hold 3 to 300 characters';
  if (!PLAIN.test(t) || MARKUP.test(t)) return 'the request must be one line of plain ASCII words, without markup, mentions or brackets';
  if (looksSecret(t)) return 'the request holds a string shaped like a token or a key';
  const n = t.normalize('NFKC');
  if (LINK.test(n)) return 'the request must hold no link or web address';
  if (MONEY.test(n) || BUY_WORDS.test(n)) return 'a purchase goes through ask_crow_to_buy';
  if (APPROVE.test(n)) return 'the request must not approve, decline, pause or check on anything; approvals are the owner\'s';
  return null;
}

export const requestText = (c: BuyConfig, i: BuyInput) => `<@${c.crowBotUserId}> ${i.request.trim().split('\n').map((l) => l.trim()).join('\n')}`;

export const jobIdFor = (channel: string, ts: string) => `slack-${channel}-${ts}`.replace(/[^A-Za-z0-9._:-]/g, '');

export function parseWork(raw: string | null): Work | 'none' | null {
  if (raw === 'none') return 'none';
  const m = raw === null ? null : /^(0|[1-9][0-9]{0,11}) bytes, SHA-256 ([0-9a-f]{64})$/.exec(raw);
  return m ? { bytes: Number(m[1]), sha256: m[2]! } : null;
}

export function parseAnswer(text: string, decimals: number): { job: string | null; state: BuyState | null; amountBaseUnits: string | null; question: string | null; work: Work | 'none' | null; deal: string | null } {
  const block = /```\n([^]*?)\n```/.exec(text)?.[1] ?? '';
  const row = (k: string) => new RegExp(`^${k}: (.{1,200})$`, 'm').exec(block)?.[1]?.trim() ?? null;
  const raw = row('state');
  const state: BuyState | null = raw === null ? null
    : raw === 'needs_approval' ? 'needs_approval'
      : raw === 'needs_consent' ? 'needs_consent'
        : raw === 'released' || raw === 'settled' ? 'released'
          : ['declined', 'vault_refused', 'refunded', 'expired', 'outside_rules', 'refused', 'rejected', 'failed'].includes(raw) ? 'not_bought'
            : 'pending';
  const amount = row('amount');
  const head = text.split('```')[0]!.replace(/<@[A-Z0-9]+(?:\|[^>]*)?>/g, ' ').replace(/\s+/g, ' ').trim();
  const deal = row('deal');
  return { job: row('job'), state, amountBaseUnits: amount ? toBase(amount, decimals) : null, question: state === 'needs_consent' && head ? head.slice(0, 400) : null, work: parseWork(row('work')), deal: deal && /^0x[0-9a-fA-F]{64}$/.test(deal) ? deal.toLowerCase() : null };
}

export interface Asker { channel: string; thread: string; member: string }

interface Watch {
  kind: 'buy' | 'ask';
  done: boolean;
  onFile?: (d: Delivery) => void;
  seen: Set<string>;
  jobId: string;
  jobs: Set<string>;
  thread: string;
  last: BuyState;
  amount: string | null;
  question: string | null;
  relays: number;
  asker?: Asker;
  changed: Array<() => void>;
  onLate?: (a: BuyAnswer) => void;
  expires: number;
}

export class BuyWaiter {
  private readonly open = new Map<string, Watch>();
  private readonly c: BuyConfig;
  private readonly now: () => number;
  constructor(c: BuyConfig, now: () => number = Date.now) { this.c = c; this.now = now; }

  watch(postTs: string, asker?: Asker, o: { kind?: 'buy' | 'ask'; onFile?: (d: Delivery) => void } = {}): void {
    const jobId = jobIdFor(this.c.channel, postTs);
    const kind = o.kind ?? 'buy';
    this.open.set(postTs, { kind, done: false, ...(kind === 'buy' && o.onFile ? { onFile: o.onFile } : {}), seen: new Set(), jobId, jobs: new Set([jobId]), thread: postTs, last: 'pending', amount: null, question: null, relays: 0, ...(asker ? { asker } : {}), changed: [], expires: this.now() + 24 * 3600_000 });
  }

  private sweep(): void {
    for (const [k, w] of this.open) if (w.expires < this.now()) this.open.delete(k);
  }

  accept(e: J): boolean {
    this.sweep();
    if (e?.type !== 'app_mention' || e.channel !== this.c.channel) return false;
    if (e.user !== this.c.crowBotUserId) return false;
    if (!e.bot_id && !e.app_id) return false;
    if (this.c.crowBotId && e.bot_id !== this.c.crowBotId) return false;
    const w = typeof e.thread_ts === 'string' ? this.open.get(e.thread_ts) : undefined;
    if (!w) return false;
    const a = parseAnswer(String(e.text ?? ''), this.c.token.decimals);
    if (w.kind === 'ask') {
      if (w.last === 'pending') this.moved(w, 'answered', null, null);
      return true;
    }
    const files = Array.isArray(e.files) ? e.files : [];
    const ts = String(e.ts ?? '');
    let handled = false;
    if (w.onFile && (files.length > 0 || (a.work !== null && a.work !== 'none')) && !w.seen.has(ts)) {
      w.seen.add(ts);
      handled = true;
      const f = w.onFile;
      w.onFile = undefined;
      if (w.done) this.open.delete(w.thread);
      f({ thread: w.thread, ts, jobId: a.job, amountBaseUnits: a.amountBaseUnits, work: a.work, deal: a.deal, files, user: String(e.user), botId: String(e.bot_id ?? '') });
    }
    if (w.done || a.job === null || !w.jobs.has(a.job) || a.state === null) return handled;
    this.moved(w, a.state, a.amountBaseUnits, a.state === 'needs_consent' ? a.question : null);
    if (a.state === 'released' || a.state === 'not_bought') {
      w.done = true;
      if (!w.onFile) this.open.delete(w.thread);
    }
    return true;
  }

  private moved(w: Watch, state: BuyState, amount: string | null, question: string | null): void {
    w.last = state;
    w.amount = amount;
    w.question = question;
    for (const f of w.changed.splice(0)) f();
    if (w.onLate) w.onLate(this.answer(w));
  }

  questionIn(channel: string, thread: string): { postTs: string; member: string; question: string } | null {
    this.sweep();
    for (const w of this.open.values()) if (w.last === 'needs_consent' && w.question && w.asker?.channel === channel && w.asker.thread === thread) return { postTs: w.thread, member: w.asker.member, question: w.question };
    return null;
  }

  relaying(postTs: string): boolean {
    const w = this.open.get(postTs);
    if (!w || w.last !== 'needs_consent' || w.relays >= MAX_RELAYS) return false;
    w.relays += 1;
    w.last = 'pending';
    w.question = null;
    return true;
  }

  relayedAs(postTs: string, replyTs: string): void {
    this.open.get(postTs)?.jobs.add(jobIdFor(this.c.channel, replyTs));
  }

  private answer(w: Watch): BuyAnswer {
    return { state: w.last, jobId: w.jobId, amountBaseUnits: w.amount, thread: null, ...(w.question ? { question: w.question } : {}) };
  }

  async wait(postTs: string, ms: number, signal?: AbortSignal): Promise<BuyAnswer> {
    const w = this.open.get(postTs);
    if (!w) throw new Error('no request is open for that post');
    const until = (span: number) => new Promise<void>((ok) => {
      if (w.last !== 'pending' || signal?.aborted || span <= 0) return ok();
      const t = setTimeout(ok, span);
      w.changed.push(() => { clearTimeout(t); ok(); });
      signal?.addEventListener('abort', () => { clearTimeout(t); ok(); }, { once: true });
    });
    await until(ms);
    return this.answer(w);
  }

  onLate(postTs: string, f: (a: BuyAnswer) => void): void {
    const w = this.open.get(postTs);
    if (w) w.onLate = f;
  }
}
