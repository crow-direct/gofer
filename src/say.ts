export const esc = (t: unknown): string => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const URL_RE = /\b(?:https?|ftp|file|data|javascript|mailto|slack):[^\s<>"'`)\]]*/gi;

export const HIDDEN = /[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}\uFE00-\uFE0F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u2028\u2029\uFEFF\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u3164\uFFA0]/u;
export const stripHidden = (t: string): string => t.replace(new RegExp(HIDDEN.source, 'gu'), '');

export function decodeEntities(t: string): string {
  const named: Record<string, string> = { colon: ':', sol: '/', period: '.', lpar: '(', rpar: ')', lsqb: '[', rsqb: ']', lbrack: '[', rbrack: ']', excl: '!', quot: '"', apos: "'", amp: '&', lt: '<', gt: '>', nbsp: ' ', tab: ' ', newline: ' ' };
  let out = t;
  for (let i = 0; i < 3; i++) {
    out = out.replace(/&#x0*([0-9a-f]{1,6});?/gi, (_, h) => safeChar(parseInt(h, 16))).replace(/&#0*(\d{1,7});?/g, (_, d) => safeChar(Number(d))).replace(/&([a-z]{2,8});/gi, (m, n) => named[n.toLowerCase()] ?? m);
  }
  return out;
}
const safeChar = (n: number) => (n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '');

const BARE = /\b(?:[a-z0-9-]{1,63}\.){1,8}[a-z]{2,24}(?=\/)[^\s<>"'`)\]]{0,2000}|\b(?:[a-z0-9-]{1,63}\.){1,8}(?:com|net|org|io|ai|co|dev|app|xyz|me|info|biz|example|link|site|online|top|ru|cn)\b/gi;

export function scrubLinks(text: string, allow: string[]): string {
  return text.replace(URL_RE, (u) => (allowedUrl(u, allow) ? u : '[link removed]'))
    .replace(BARE, (u, at: number, all: string) => (all[at - 1] === '/' || all.slice(Math.max(0, at - 3), at) === '://' || allowedUrl(`https://${u}`, allow) ? u : '[link removed]'));
}

export function allowedUrl(u: string, allow: string[]): boolean {
  let url: URL;
  try { url = new URL(u); } catch { return false; }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  return allow.some((a) => host === a || host.endsWith(`.${a}`));
}

export function linkHosts(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\bhttps?:\/\/[^\s<>"'`)\]]+/gi)) {
    try { out.add(new URL(m[0]).hostname.toLowerCase()); } catch { out.add('(unreadable link)'); }
  }
  return [...out].sort();
}

export const cut = (t: string, n: number): string => (t.length <= n ? t : `${t.slice(0, n - 1)}…`);

export const fromModel = (t: unknown, allow: string[], n = 1200): string => esc(cut(scrubLinks(stripHidden(decodeEntities(cut(String(t ?? ''), n * 2))).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ''), allow), n));

export function units(base: string, decimals: number): string {
  if (!/^\d+$/.test(base)) throw new Error('amount must be base units as a decimal string');
  const n = BigInt(base);
  if (decimals === 0) return n.toString();
  const d = 10n ** BigInt(decimals);
  const frac = (n % d).toString().padStart(decimals, '0').replace(/0+$/, '').padEnd(Math.min(2, decimals), '0');
  return `${n / d}.${frac}`;
}

export function toBase(text: string, decimals: number): string | null {
  const m = /^(\d{1,30})(?:\.(\d{1,30}))?(?:\s+[A-Za-z]{2,12})?$/.exec(text.trim());
  if (!m) return null;
  const frac = m[2] ?? '';
  if (frac.length > decimals) return null;
  return (BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt((frac || '0').padEnd(decimals, '0').slice(0, decimals) || '0')).toString();
}

export const usd = (cents: number): string => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')} USD`;
export const usdMicro = (micro: number): string => usd(Math.ceil(micro / 10_000));
export const hhmm = (ms: number): string => new Date(ms).toISOString().slice(11, 16);
export const minSec = (ms: number): string => { const s = Math.round(ms / 1000); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`; };
export const thousands = (n: number): string => n.toLocaleString('en-US');

export const say = {
  wrongChannel: 'Give tasks in #ops. Nothing was started.',
  notMember: 'Only listed members can give this agent a task. Nothing was started.',
  empty: 'Refused: the task is empty. Nothing was started.',
  tooLong: (n: number) => `Refused: the task is longer than ${thousands(n)} characters. Nothing was started.`,
  unknownRepo: (names: string[]) => `Refused: that repository is not on the list. Choose one of: ${names.join(', ')}. Nothing was started.`,
  received: (id: string, repo: string, alias: string, model: string, turns: number, cents: number, wallSec: number) => `Got it. Task ${id} on ${repo} with ${alias} (${model}). Limits: ${turns} turns, ${usd(cents)}, ${Math.round(wallSec / 60)} min.`,
  unknownModel: (names: string[]) => `Refused: that model is not on the list. Choose one of: ${names.join(', ')}. Nothing was started.`,
  twoHeaders: (name: string) => `Refused: the task names ${name} twice. Nothing was started.`,
  queued: (place: number, runningId: string, since: number) => `Queued as number ${place}. Task ${runningId} has run since ${hhmm(since)} UTC.`,
  queueFull: (n: number) => `Refused: ${n} tasks are waiting. Ask again later.`,
  dailyLimit: (cents: number) => `Refused: today's ${usd(cents)} limit is spent. It resets at 00:00 UTC.`,
  dailyRoom: (alias: string, need: number, left: number) => `Refused: ${alias} needs ${usd(need)} of today's limit and ${usd(left)} is left. Pick a cheaper model or ask after 00:00 UTC. Nothing was started.`,
  restarted: 'Stopped: the agent restarted during this task. Nothing was pushed.',
  noTask: 'No task runs in this thread.',
  stoppedWaiting: (id: string) => `Stopped: task ${id} was waiting and will not run. Nothing was pushed.`,
  status: (id: string, state: string, turns: number, tokens: number, since: number) => `Task ${id}: ${state}. ${turns} turns and ${thousands(tokens)} tokens so far, since ${hhmm(since)} UTC; the cost follows when it ends.`,
};
