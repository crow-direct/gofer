// The diff gate (spec, section 9). It runs on the staged diff before any token exists.
import { gitPath, protectedPath } from './guard.ts';
import { looksSecret } from './log.ts';
import { allowedUrl, decodeEntities, HIDDEN, linkHosts } from './say.ts';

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

/** Inline images, and HTML that loads a resource: src, srcset, data, poster, background. */
const IMAGE = /!\[[^\]]*\]\(\s*<?([^)\s>]+)|<(?:img|source|video|audio|iframe|embed|object|input|image|track|link|body|table|td)\b[^>]*?\b(?:src|srcset|data|poster|background|href)\s*=\s*["']?([^"'>]+)/gi;
/** A reference definition, "[r]: address", which a reference-style image ("![x][r]" or "![r]") loads. */
const REFDEF = /^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/gm;

/** Splits a unified diff into added and removed lines, reading hunks, so an added line that starts with "++" is not taken for a file header. */
export function hunkLines(patch: string): { added: string[]; removed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) { inHunk = false; continue; }
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (!inHunk) continue;
    if (line.startsWith('+')) added.push(line.slice(1));
    else if (line.startsWith('-')) removed.push(line.slice(1));
  }
  return { added, removed };
}

const remote = (src: string) => /^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//') || src.startsWith('\\\\');

export function gate(i: GateInput): GateResult {
  const entries = parseRaw(i.raw);
  const paths = [...new Set(entries.flatMap((e) => e.paths))].sort();
  let added = 0;
  let removed = 0;
  let binary = false;
  for (const rec of i.numstat.split('\0')) {
    const m = /^(\d+|-)\t(\d+|-)\t/.exec(rec);
    if (!m) continue;
    if (m[1] === '-' || m[2] === '-') binary = true;
    added += m[1] === '-' ? 0 : Number(m[1]);
    removed += m[2] === '-' ? 0 : Number(m[2]);
  }
  const lines = hunkLines(i.patch);
  const addedRaw = lines.added.join('\n');
  const addedText = decodeEntities(addedRaw);
  const removedText = decodeEntities(lines.removed.join('\n'));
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
  if (binary || addedRaw.includes('\0') || /^Binary files /m.test(i.patch)) return result('the change adds binary content, which the gate cannot read');
  if (HIDDEN.test(addedRaw) || HIDDEN.test(addedText)) return result('the change adds invisible characters (Unicode tags, zero-width or bidi controls)');
  if (paths.length > i.limits.maxFiles) return result(`the change touches ${paths.length} files; the limit is ${i.limits.maxFiles}`);
  if (added + removed > i.limits.maxLines) return result(`the change has ${added + removed} changed lines; the limit is ${i.limits.maxLines}`);
  const offList = (src: string) => remote(src) && !allowedUrl(src.startsWith('//') ? `https:${src}` : src, i.linkAllowlist);
  for (const m of addedText.matchAll(IMAGE)) {
    // srcset holds several addresses, each followed by a size.
    for (const src of (m[1] ?? m[2] ?? '').split(',').map((x) => x.trim().split(/\s+/)[0] ?? '')) {
      if (offList(src)) return result('the change adds a remote image or embed from outside the link allowlist');
    }
  }
  if (/!\[[^\]]*\](?!\()/.test(addedText)) {
    for (const m of addedText.matchAll(REFDEF)) if (offList(m[1] ?? '')) return result('the change adds a reference-style image from outside the link allowlist');
  }
  if (looksSecret(addedText)) return result('the change adds a string shaped like a token or a private key');
  return result();
}
