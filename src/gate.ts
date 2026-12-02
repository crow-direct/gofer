// The diff gate (spec, section 9). It runs on the staged diff before any token exists.
import { gitPath, protectedPath } from './guard.ts';
import { looksSecret } from './log.ts';
import { allowedUrl, linkHosts } from './say.ts';

export interface GateLimits { maxLines: number; maxFiles: number }

export interface GateInput {
  /** `git diff --cached --raw -z` output. */
  raw: string;
  /** `git diff --cached --numstat -z` output. */
  numstat: string;
  /** `git diff --cached -U0` output. */
  patch: string;
  maintainers: string[];
  linkAllowlist: string[];
  limits: GateLimits;
}

export interface GateResult {
  ok: boolean;
  refusal?: string;
  paths: string[];
  added: number;
  removed: number;
  newHosts: string[];
}

/** Parses `--raw -z`: ":oldmode newmode oldsha newsha status\0path\0[path2\0]". */
export function parseRaw(raw: string): Array<{ oldMode: string; newMode: string; status: string; paths: string[] }> {
  const parts = raw.split('\0');
  const out: Array<{ oldMode: string; newMode: string; status: string; paths: string[] }> = [];
  for (let i = 0; i < parts.length; i++) {
    const head = parts[i]!;
    if (!head.startsWith(':')) continue;
    const [oldMode, newMode, , , status] = head.slice(1).split(' ');
    const two = /^[RC]/.test(status ?? '');
    const paths = two ? [parts[i + 1]!, parts[i + 2]!] : [parts[i + 1]!];
    i += two ? 2 : 1;
    out.push({ oldMode: oldMode!, newMode: newMode!, status: status!, paths });
  }
  return out;
}

const IMAGE = /!\[[^\]]*\]\(\s*<?([^)\s>]+)|<img\b[^>]*\bsrc\s*=\s*["']?([^"'\s>]+)|<(?:source|video|audio|iframe|embed|object)\b[^>]*\b(?:src|srcset|data)\s*=\s*["']?([^"'\s>]+)/gi;

export function gate(i: GateInput): GateResult {
  const entries = parseRaw(i.raw);
  const paths = [...new Set(entries.flatMap((e) => e.paths))].sort();
  let added = 0;
  let removed = 0;
  for (const rec of i.numstat.split('\0')) {
    const m = /^(\d+|-)\t(\d+|-)\t/.exec(rec);
    if (!m) continue;
    added += m[1] === '-' ? 0 : Number(m[1]);
    removed += m[2] === '-' ? 0 : Number(m[2]);
  }
  const addedText = i.patch.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1)).join('\n');
  const removedText = i.patch.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---')).map((l) => l.slice(1)).join('\n');
  const before = new Set(linkHosts(removedText));
  const newHosts = linkHosts(addedText).filter((h) => !before.has(h));
  const result = (refusal?: string): GateResult => ({ ok: !refusal, refusal, paths, added, removed, newHosts });

  if (entries.length === 0) return result('the change is empty');
  for (const e of entries) {
    for (const p of e.paths) {
      if (gitPath(p)) return result(`the change touches ${p}, inside .git`);
      if (protectedPath(p, i.maintainers)) return result(`the change touches ${p}, a maintainers-only path`);
    }
    for (const mode of [e.oldMode, e.newMode]) {
      if (mode === '120000') return result(`the change touches ${e.paths[0]}, a symbolic link`);
      if (mode === '160000') return result(`the change touches ${e.paths[0]}, a submodule`);
    }
    if (e.newMode !== '000000' && e.newMode !== '100644' && e.newMode !== '100755') return result(`the change gives ${e.paths[0]} the unusual mode ${e.newMode}`);
  }
  if (paths.length > i.limits.maxFiles) return result(`the change touches ${paths.length} files; the limit is ${i.limits.maxFiles}`);
  if (added + removed > i.limits.maxLines) return result(`the change has ${added + removed} changed lines; the limit is ${i.limits.maxLines}`);
  for (const m of addedText.matchAll(IMAGE)) {
    const src = m[1] ?? m[2] ?? m[3] ?? '';
    if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//')) {
      if (!allowedUrl(src.startsWith('//') ? `https:${src}` : src, i.linkAllowlist)) return result(`the change adds a remote image or embed from outside the link allowlist`);
    }
  }
  if (looksSecret(addedText)) return result('the change adds a string shaped like a token or a private key');
  return result();
}
