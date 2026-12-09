import { gitPath, protectedPath } from './guard.ts';
import { looksSecret } from './log.ts';
import { allowedUrl, decodeEntities, HIDDEN, linkHosts } from './say.ts';

export interface GateLimits { maxLines: number; maxFiles: number }

export interface GateInput {
  raw: string;
  numstat: string;
  patch: string;
  maintainers: string[];
  linkAllowlist: string[];
  limits: GateLimits;
  longLinesIn?: string;
}

export interface GateResult {
  ok: boolean;
  refusal?: string;
  paths: string[];
  added: number;
  removed: number;
  newHosts: string[];
}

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

const LOADS = /!\[|<\s*(?:img|picture|source|video|audio|track|iframe|frame|embed|object|image|svg|use|link|input|meta|body|table|td|th|div|span|p|a)\b[^\n]{0,4000}?\b(?:src|srcset|data|poster|background|href|xlink:href|style)\s*=|\bsrcset\s*=|url\s*\(/i;
const ABSOLUTE = /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s"'<>()\]]{1,2000}|(?<![:\w/])\/\/[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){1,8}[^\s"'<>()\]]{0,2000}|\\\\[a-z0-9.-]{1,253}\\[^\s"'<>]{0,2000}/gi;
const MAX_LINE = 10_000;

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

export const DELIVERY_FILE = /^(?:purchases\/0x[0-9a-f]{64}|deliveries\/ops-[0-9]{6}-[0-9]{10,20})\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function addedByPath(patch: string): Array<{ path: string | null; line: string }> {
  const out: Array<{ path: string | null; line: string }> = [];
  let inHunk = false;
  let path: string | null = null;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) { inHunk = false; path = null; continue; }
    if (!inHunk && line.startsWith('+++ ')) { const p = line.slice(4); path = p.startsWith('b/') ? p.slice(2) : null; continue; }
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (inHunk && line.startsWith('+')) out.push({ path, line: line.slice(1) });
  }
  return out;
}

export const longLineOutside = (patch: string, exempt: string | null): boolean => addedByPath(patch).some((a) => a.line.length > MAX_LINE && (exempt === null || a.path !== exempt));

const MARKUP_FILE = /\.(?:html?|xhtml|svg|xml|md|markdown|mdx|rst|adoc)$/i;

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
  const exempt = i.longLinesIn !== undefined && DELIVERY_FILE.test(i.longLinesIn) && !/README\.md$/i.test(i.longLinesIn) ? i.longLinesIn : null;
  const byPath = addedByPath(i.patch);
  const longLine = byPath.some((a) => a.line.length > MAX_LINE && (exempt === null || a.path !== exempt)) ? true : undefined;
  const addedRaw = lines.added.join('\n');
  const addedText = decodeEntities(addedRaw);
  const loadText = exempt !== null && !MARKUP_FILE.test(exempt) ? decodeEntities(byPath.filter((a) => a.path !== exempt).map((a) => a.line).join('\n')) : addedText;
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
  if (longLine !== undefined) return result(`the change adds a line longer than ${MAX_LINE.toLocaleString('en-US')} characters, which the gate does not read`);
  if (binary || addedRaw.includes('\0') || /^Binary files /m.test(i.patch)) return result('the change adds binary content, which the gate cannot read');
  if (HIDDEN.test(addedRaw) || HIDDEN.test(addedText)) return result('the change adds invisible characters (Unicode tags, zero-width or bidi controls)');
  if (paths.length > i.limits.maxFiles) return result(`the change touches ${paths.length} files; the limit is ${i.limits.maxFiles}`);
  if (added + removed > i.limits.maxLines) return result(`the change has ${added + removed} changed lines; the limit is ${i.limits.maxLines}`);
  if (LOADS.test(loadText)) {
    for (const m of loadText.matchAll(ABSOLUTE)) {
      const u = m[0].startsWith('//') ? `https:${m[0]}` : m[0];
      if (!allowedUrl(u, i.linkAllowlist)) return result('the change adds a remote image, embed or address from outside the link allowlist next to markup that loads resources');
    }
  }
  if (looksSecret(addedText)) return result('the change adds a string shaped like a token or a private key');
  return result();
}
