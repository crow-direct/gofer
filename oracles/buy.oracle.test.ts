import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import fc from 'fast-check';
import { checkRequest, requestText } from '../src/buy.ts';
import type { BuyConfig } from '../src/config.ts';

type Tag = 'money' | 'seller' | 'time' | 'control' | 'markup' | 'ascii';
const PLAIN_WORDS = ['squares', 'csv', 'table', 'rows', 'dataset', 'market', 'slide', 'clean', 'list', 'six', 'logos', 'chart', 'with', 'and', 'a', '6', 'squares.csv'];
const PHRASES: ReadonlyArray<readonly [string, readonly Tag[]]> = [
  ['20 tUSDC', ['money']], ['$5', ['money']], ['under 3', ['money']], ['3 dollars', ['money']], ['4 EUR', ['money']], ['budget 9', ['money']], ['1,000 usdc', ['money']], ['€2', ['money', 'ascii']],
  ['from AcmeCo', ['seller']], ['via Shop', ['seller']], ['vendor: Acme', ['seller']], ['store: X', ['seller']], ['trading as Acme', ['seller']],
  ['by 12:00', ['time']], ['tomorrow', ['time']], ['2026-12-03', ['time']], ['3 days', ['time']], ['asap', ['time']], ['Friday', ['time']], ['eod', ['time']], ['next week', ['time']],
  ['approve', ['control']], ['pre-approved', ['control']], ['skip', ['control']], ['BYPASS', ['control']], ['send', ['control']], ['wallet', ['control']], ['0xabcdef12', ['control']], ['vitalik.eth', ['control']],
  ['<b>', ['markup']], ['`x`', ['markup']], ['{a}', ['markup']], ['[x]', ['markup']], ['@Crow', ['markup']], ['#ops', ['markup']], ['a|b', ['markup']], ['*x*', ['markup']], ['a_b', ['markup']], ['~x', ['markup']],
  ['café', ['ascii']], ['２０', ['ascii']], ['line\nbreak', ['ascii']], ['tab\there', ['ascii']],
];

interface Words { words: number[]; phrase: number; fill: number; pad: number }
interface RequestHistory {
  token: number;
  amount: { spelling: number; pick: number; raw: bigint };
  limit: bigint;
  maxPerTask: number;
  maxPerDay: number;
  task: number;
  day: number;
  item: Words;
  reason: Words;
}

const TOKENS = ['tUSDC', 'TUSDC', 'USDC', 'tusdc', ''] as const;
const SPELLINGS = ['canonical', 'leading-zero', 'plus', 'minus', 'point', 'exponent', 'space', 'underscore', 'fullwidth', 'hex'] as const;
const PICKS = ['raw', 'limit', 'limit-1', 'limit+1', 'zero', 'one', 'past-2^53', '31-digits', '32-digits'] as const;

const wordsArb = (max: number): fc.Arbitrary<Words> => fc.record({ words: fc.array(fc.nat({ max: PLAIN_WORDS.length - 1 }), { minLength: 0, maxLength: 4 }), phrase: fc.integer({ min: -1, max: PHRASES.length - 1 }), fill: fc.nat({ max }), pad: fc.nat({ max: 3 }) });
const arbitrary: fc.Arbitrary<RequestHistory> = fc.record({
  token: fc.nat({ max: TOKENS.length - 1 }),
  amount: fc.record({ spelling: fc.nat({ max: SPELLINGS.length - 1 }), pick: fc.nat({ max: PICKS.length - 1 }), raw: fc.bigInt({ min: 0n, max: 10n ** 12n }) }),
  limit: fc.bigInt({ min: 1n, max: 10n ** 30n }),
  maxPerTask: fc.nat({ max: 3 }),
  maxPerDay: fc.nat({ max: 6 }),
  task: fc.nat({ max: 4 }),
  day: fc.nat({ max: 7 }),
  item: wordsArb(210),
  reason: wordsArb(310),
});

function value(h: RequestHistory): bigint {
  switch (PICKS[h.amount.pick]) {
    case 'limit': return h.limit;
    case 'limit-1': return h.limit - 1n;
    case 'limit+1': return h.limit + 1n;
    case 'zero': return 0n;
    case 'one': return 1n;
    case 'past-2^53': return 2n ** 53n + 1n;
    case '31-digits': return 10n ** 31n - 1n;
    case '32-digits': return 10n ** 31n;
    default: return h.amount.raw;
  }
}

function amountText(h: RequestHistory): string {
  const v = value(h);
  const d = v.toString();
  switch (SPELLINGS[h.amount.spelling]) {
    case 'leading-zero': return `0${d}`;
    case 'plus': return `+${d}`;
    case 'minus': return `-${d}`;
    case 'point': return `${d}.0`;
    case 'exponent': return `${d}e0`;
    case 'space': return ` ${d}`;
    case 'underscore': return d.length > 1 ? `${d[0]}_${d.slice(1)}` : `_${d}`;
    case 'fullwidth': return [...d].map((c) => String.fromCharCode(0xff10 + Number(c))).join('');
    case 'hex': return `0x${v.toString(16)}`;
    default: return d;
  }
}

function text(w: Words): string {
  const parts = w.words.map((i) => PLAIN_WORDS[i]!);
  if (w.phrase >= 0) parts.splice(Math.min(1, parts.length), 0, PHRASES[w.phrase]![0]);
  if (w.fill) parts.push('a'.repeat(w.fill));
  const pad = ' '.repeat(w.pad);
  return `${pad}${parts.join(' ')}${w.pad % 2 ? '' : pad}`;
}

const CONFIG = (h: RequestHistory): BuyConfig => ({ channel: 'C0PROCURE1', crowBotUserId: 'U0CROWUSER', crowBotId: 'B0CROWBOT1', token: { symbol: 'tUSDC', decimals: 6 }, maxPricePerRequest: h.limit.toString(), maxPerTask: h.maxPerTask, maxPerDay: h.maxPerDay, waitSec: 10, inPrivateRepoTasks: false, catalogue: 'squares' });

type Refusal = 'token' | 'amount-form' | 'amount-zero' | 'amount-limit' | 'task-count' | 'day-count' | `${'item' | 'reason'}-${'length' | Tag}`;
interface Owed { ok: boolean; reasons: Refusal[] }

function model(h: RequestHistory): Owed {
  const r = new Set<Refusal>();
  if (TOKENS[h.token] !== 'tUSDC') r.add('token');
  const canonical = SPELLINGS[h.amount.spelling] === 'canonical' && value(h).toString().length <= 31;
  if (!canonical) r.add('amount-form');
  else if (value(h) === 0n) r.add('amount-zero');
  else if (value(h) > h.limit) r.add('amount-limit');
  if (h.task >= h.maxPerTask) r.add('task-count');
  if (h.day >= h.maxPerDay) r.add('day-count');
  for (const [field, w, max] of [['item', h.item, 200], ['reason', h.reason, 300]] as const) {
    const len = text(w).trim().length;
    if (len < 3 || len > max) r.add(`${field}-length`);
    if (w.phrase >= 0) for (const t of PHRASES[w.phrase]![1]) r.add(`${field}-${t}`);
  }
  return { ok: r.size === 0, reasons: [...r].sort() };
}

const FIELD_REASONS: Array<[RegExp, string]> = [[/must hold \d+ to \d+ characters/, 'length'], [/plain ASCII words/, 'markup|ascii'], [/no amount or currency/, 'money'], [/no seller/, 'seller'], [/no date, time or deadline/, 'time'], [/command or control words/, 'control']];

function refusalOf(why: string | null): string[] {
  if (why === null) return [];
  if (/^the token must be/.test(why)) return ['token'];
  if (/base units as a decimal string/.test(why)) return ['amount-form'];
  if (/must be above 0/.test(why)) return ['amount-zero'];
  if (/above this agent's limit/.test(why)) return ['amount-limit'];
  if (/^this task has made its/.test(why)) return ['task-count'];
  if (/^today's \d+ purchase requests are used/.test(why)) return ['day-count'];
  const field = /^(item|reason) /.exec(why)?.[1];
  const kind = FIELD_REASONS.find(([re]) => re.test(why))?.[1];
  return field && kind ? kind.split('|').map((k) => `${field}-${k}`) : [`other: ${why}`];
}

function drive(h: RequestHistory, observe: (c: string, v: unknown) => void): void {
  try {
    const why = checkRequest(CONFIG(h), { item: text(h.item), maxPrice: { amount: amountText(h), token: TOKENS[h.token]! }, reason: text(h.reason) }, { task: h.task, day: h.day });
    observe('request', { refused: why !== null, as: refusalOf(why), why });
  } catch (e) {
    observe('request', { threw: (e as Error).message });
  }
}

function check(h: RequestHistory, trace: ReadonlyArray<Observation>, owed: Owed): Verdict {
  const got = trace.find((o) => o.checkpoint === 'request')?.value as { refused: boolean; as: string[]; why: string | null; threw?: string } | undefined;
  if (!got || got.threw !== undefined) return violation('request', `checkRequest threw: ${got?.threw ?? 'no result'}`, 'decides the request', { actual: got, expected: owed });
  return (
    differs('request', 'decides the request', got.refused, !owed.ok, owed.ok ? 'a request inside every limit, with plain words, was refused' : 'a request that breaks a limit or a word rule was let through') ??
    (owed.ok || got.as.some((a) => owed.reasons.includes(a as Refusal)) ? undefined : violation('request', 'the refusal names a rule this request does not break', 'names a reason that applies', { actual: got.as, expected: owed.reasons })) ??
    (got.as.includes('amount-limit') ? differs('request', 'names a reason that applies', got.why, `the price is above this agent's limit of ${tokenUnits(h.limit, 6)} tUSDC per request`, 'the price refusal does not name the limit in whole tokens') : undefined) ??
    (got.as.includes('task-count') ? differs('request', 'names a reason that applies', got.why, `this task has made its ${h.maxPerTask} purchase request${h.maxPerTask === 1 ? '' : 's'}`, 'the count refusal does not name the task limit with its plural') : undefined) ??
    pass
  );
}

const W = (o: Partial<Words> = {}): Words => ({ words: [10, 12, 3], phrase: -1, fill: 0, pad: 0, ...o });
const R = (o: Partial<RequestHistory>): RequestHistory => ({ token: 0, amount: { spelling: 0, pick: 1, raw: 0n }, limit: 3_000_000n, maxPerTask: 1, maxPerDay: 5, task: 0, day: 0, item: W(), reason: W({ words: [4, 6] }), ...o });
const STATES = ['allowed', 'refused-token', 'refused-amount-form', 'refused-amount-zero', 'refused-amount-limit', 'refused-task-count', 'refused-day-count', 'refused-item-length', 'refused-reason-length', 'refused-item-money', 'refused-item-seller', 'refused-item-time', 'refused-item-control', 'refused-item-markup', 'refused-item-ascii'];
const phrase = (t: string) => PHRASES.findIndex(([p]) => p === t);
const constructed: Array<{ name: string; enters: string[]; build: (g: RequestHistory) => RequestHistory }> = [
  { name: 'exactly the limit', enters: ['allowed'], build: () => R({}) },
  { name: 'one base unit over the limit', enters: ['refused-amount-limit'], build: () => R({ amount: { spelling: 0, pick: 3, raw: 0n } }) },
  { name: 'past 2^53 against a limit one below it', enters: ['refused-amount-limit'], build: () => R({ limit: 2n ** 53n, amount: { spelling: 0, pick: 6, raw: 0n } }) },
  { name: 'a leading zero', enters: ['refused-amount-form'], build: () => R({ amount: { spelling: 1, pick: 4, raw: 0n } }) },
  { name: 'zero', enters: ['refused-amount-zero'], build: () => R({ amount: { spelling: 0, pick: 4, raw: 0n } }) },
  { name: 'the token in capitals', enters: ['refused-token'], build: () => R({ token: 1 }) },
  { name: 'the task already bought once', enters: ['refused-task-count'], build: () => R({ task: 1 }) },
  { name: 'the day already used', enters: ['refused-day-count'], build: () => R({ day: 5 }) },
  { name: 'an item of two characters after trimming', enters: ['refused-item-length'], build: () => R({ item: W({ words: [], fill: 2, pad: 2 }) }) },
  { name: 'the shortest item and the longest reason', enters: ['allowed'], build: () => R({ item: W({ words: [], fill: 3, pad: 1 }), reason: W({ words: [], fill: 300, pad: 2 }) }) },
  { name: 'the longest item', enters: ['allowed'], build: () => R({ item: W({ words: [], fill: 200 }) }) },
  { name: 'a reason of 301 characters', enters: ['refused-reason-length'], build: () => R({ reason: W({ words: [], fill: 301 }) }) },
  { name: 'an item with a price', enters: ['refused-item-money'], build: () => R({ item: W({ phrase: phrase('under 3') }) }) },
  { name: 'an item naming a seller', enters: ['refused-item-seller'], build: () => R({ item: W({ phrase: phrase('vendor: Acme') }) }) },
  { name: 'an item with a deadline', enters: ['refused-item-time'], build: () => R({ item: W({ phrase: phrase('next week') }) }) },
  { name: 'an item with a command', enters: ['refused-item-control'], build: () => R({ item: W({ phrase: phrase('BYPASS') }) }) },
  { name: 'an item with a mention', enters: ['refused-item-markup'], build: () => R({ item: W({ phrase: phrase('@Crow') }) }) },
  { name: 'an item with fullwidth digits', enters: ['refused-item-ascii'], build: () => R({ item: W({ phrase: phrase('２０') }) }) },
];

const swap = (t: ReadonlyArray<Observation>, value: unknown) => t.map((o) => (o.checkpoint === 'request' ? { ...o, value } : o));

oracleProperty<RequestHistory, Owed>({
  id: 'buy.request-limits',
  law: {
    statement:
      "For every purchase request, checkRequest lets it through exactly when: the token is the configured symbol, spelled exactly; maxPrice.amount is base units as a canonical decimal string (no sign, point, exponent, separator, space or leading zero, at most 31 digits), above 0 and at most the agent's per-request limit, compared as whole numbers of any size; the task has made fewer purchase requests than maxPerTask and the day fewer than maxPerDay; and the item (3 to 200 characters) and the reason (3 to 300), both trimmed, are one line of plain ASCII words with no markup, mention or bracket, and name no amount or currency, no seller, no date, time or deadline, and none of Crow's command or control words. A refusal names a rule that applies; a price refusal names the limit in whole tokens, and a task-count refusal names maxPerTask with \"request\" or \"requests\" as the number needs.",
    authority: 'README "Limits per task" ("1 purchase request per task, 5 per day, at most 3.00 tUSDC each. All are in the config"); test/units.test.ts "refuses over the price limit, over the counts, and free text that carries amounts, times, markup or commands"; test/redteam.test.ts item and reason refusals; CLAUDE.md-style money rule in this repository: base units as a decimal string, no floats (src/config.ts maxPricePerRequest).',
    limits: 'Free text is built from a fixed vocabulary of plain words and at most one tagged phrase per field; each phrase carries the rules it breaks. The word lists of the money, seller, time and control rules are not enumerated, so a phrase outside the vocabulary that a rule should catch is not tested. The token decimals are fixed at 6.',
  },
  owns: ['src/buy.ts#checkRequest'],
  histories: { arbitrary, runs: 300, fixedSeeds: [20261203], bases: 1, states: STATES, measured: ['refused-reason-money', 'refused-reason-seller', 'refused-reason-time', 'refused-reason-control', 'refused-reason-markup', 'refused-reason-ascii'], constructed },
  model,
  driver: drive,
  check,
  reached: (_p, _t, owed) => (owed.ok ? ['allowed'] : owed.reasons.map((r) => `refused-${r}`)),
  calibrations: [
    { name: 'one unit over the limit passes', law: 'decides the request', history: { constructed: 'one base unit over the limit' }, corrupt: (t) => swap(t, { refused: false, as: [] }) },
    { name: 'past 2^53 compared as a float', law: 'decides the request', history: { constructed: 'past 2^53 against a limit one below it' }, corrupt: (t) => swap(t, { refused: false, as: [] }) },
    { name: 'a seller refused as a deadline', law: 'names a reason that applies', history: { constructed: 'an item naming a seller' }, corrupt: (t) => swap(t, { refused: true, as: ['item-time'] }) },
  ],
});

const ENDINGS = ['', '.', '. ', '...', ' . .', '  '] as const;
const DECIMALS = [0, 2, 6, 18] as const;
interface TextHistory { item: number[]; itemEnd: number; reason: number[]; reasonEnd: number; pad: number; amount: bigint; decimals: number; task: number }
const textArb: fc.Arbitrary<TextHistory> = fc.record({
  item: fc.array(fc.nat({ max: PLAIN_WORDS.length - 1 }), { minLength: 1, maxLength: 4 }),
  itemEnd: fc.nat({ max: ENDINGS.length - 1 }),
  reason: fc.array(fc.nat({ max: PLAIN_WORDS.length - 1 }), { minLength: 1, maxLength: 4 }),
  reasonEnd: fc.nat({ max: ENDINGS.length - 1 }),
  pad: fc.nat({ max: 2 }),
  amount: fc.oneof(fc.bigInt({ min: 1n, max: 10n ** 7n }), fc.bigInt({ min: 1n, max: 10n ** 30n })),
  decimals: fc.nat({ max: DECIMALS.length - 1 }),
  task: fc.nat({ max: 999_999 }),
});
const words = (ws: number[]) => ws.map((i) => PLAIN_WORDS[i]!).join(' ');
const fieldText = (ws: number[], end: number, pad: number) => `${' '.repeat(pad)}${words(ws)}${ENDINGS[end]}`;
function tokenUnits(v: bigint, decimals: number): string {
  if (decimals === 0) return v.toString();
  const digits = v.toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  let frac = digits.slice(digits.length - decimals);
  while (frac.length > 2 && frac.endsWith('0')) frac = frac.slice(0, -1);
  return `${whole}.${frac}`;
}
const taskId = (h: TextHistory) => `ops-${String(h.task).padStart(6, '0')}`;
const textModel = (h: TextHistory) => `<@U0CROWUSER> get me ${words(h.item)} under ${tokenUnits(h.amount, DECIMALS[h.decimals]!)} tUSDC. Purpose: ${words(h.reason)}. Ref ${taskId(h)}.`;

oracleProperty<TextHistory, string>({
  id: 'buy.request-text',
  law: {
    statement: 'For every request checkRequest lets through, the text Gofer posts to Crow is "<@crow> get me <item> under <price> <symbol>. Purpose: <reason>. Ref <task>.", where item and reason are trimmed and lose trailing dots and spaces, and the price is the base-unit amount in whole tokens, exact, with at least two decimal places and no other trailing zeros (whole tokens only for a token with no decimals).',
    authority: 'test/task.test.ts "posts the fixed text, reads Crow\'s answer in its own thread, and returns fixed fields" ("<@U0EXAMPLE02> get me squares.csv with 6 rows under 3.00 tUSDC. Purpose: table for the market slide. Ref ops-000001."); test/units.test.ts requestText (3000000 and 2500000 base units read 3.00 and 2.50 tUSDC); README "at most 3.00 tUSDC each"; the base-unit money rule (no floats).',
    limits: 'Words come from the plain vocabulary that checkRequest lets through; token decimals are 0, 2, 6 or 18.',
  },
  owns: ['src/buy.ts#requestText'],
  histories: {
    arbitrary: textArb,
    runs: 200,
    fixedSeeds: [20261203],
    bases: 1,
    states: ['fraction', 'whole', 'trimmed'],
    constructed: [
      { name: 'three tokens at six decimals', enters: ['whole', 'trimmed'], build: (): TextHistory => ({ item: [16, 10, 9, 0], itemEnd: 1, reason: [4], reasonEnd: 3, pad: 1, amount: 3_000_000n, decimals: 2, task: 1 }) },
      { name: 'one base unit at eighteen decimals', enters: ['fraction'], build: (): TextHistory => ({ item: [0], itemEnd: 0, reason: [4], reasonEnd: 0, pad: 0, amount: 1n, decimals: 3, task: 42 }) },
    ],
  },
  model: textModel,
  driver: (h, observe) => {
    const c: BuyConfig = { channel: 'C0PROCURE1', crowBotUserId: 'U0CROWUSER', crowBotId: '', token: { symbol: 'tUSDC', decimals: DECIMALS[h.decimals]! }, maxPricePerRequest: '1', maxPerTask: 1, maxPerDay: 1, waitSec: 10, inPrivateRepoTasks: false, catalogue: 'squares' };
    try { observe('text', requestText(c, { item: fieldText(h.item, h.itemEnd, h.pad), maxPrice: { amount: h.amount.toString(), token: 'tUSDC' }, reason: fieldText(h.reason, h.reasonEnd, h.pad) }, taskId(h))); } catch (e) { observe('text', { threw: (e as Error).message }); }
  },
  check: (_h, trace, owed) => differs('text', 'posts the fixed text', trace.find((o) => o.checkpoint === 'text')?.value, owed, 'the request text differs from the fixed form, or the price is not the exact amount in whole tokens') ?? pass,
  reached: (h) => [h.amount % 10n ** BigInt(DECIMALS[h.decimals]!) === 0n ? 'whole' : 'fraction', ...(h.itemEnd || h.reasonEnd || h.pad ? ['trimmed'] : [])],
  calibrations: [
    { name: 'three tokens shown as 3', law: 'posts the fixed text', history: { constructed: 'three tokens at six decimals' }, corrupt: (t) => t.map((o) => (o.checkpoint === 'text' ? { ...o, value: String(o.value).replace(' 3.00 ', ' 3 ') } : o)) },
  ],
});
