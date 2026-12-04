import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import fc from 'fast-check';
import { decide, FILE_TOOLS, OWN_TOOLS, SECRET_FILE } from '../src/guard.ts';
import { spell } from './path-model.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'gofer-search-oracle-')));
const clone = join(root, 'repo');
for (const d of ['docs', 'src', '.git', 'config']) mkdirSync(join(clone, d), { recursive: true });
mkdirSync(join(root, 'outside'), { recursive: true });
writeFileSync(join(clone, 'docs', 'a.md'), 'x');
const spec = { worktree: clone, maintainers: [], tools: [...FILE_TOOLS, ...OWN_TOOLS] };

const KEY_GLOBS = ['.env', '.env.*', '*.pem', '*.key'];
const globMatch = (name: string, glob: string) => new RegExp(`^${glob.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i').test(name);
const keyFile = (name: string) => KEY_GLOBS.some((g) => globMatch(name, g));

const PATH_NAMES = ['docs', 'src', '.git', 'config', 'notes.txt', 'outside', 'repo', '.env', '.env.local', 'id.key', 'cert.pem', 'keys', '.envrc', '.', '..'] as const;
const PATH_LEADS = ['relative', 'dot', 'absolute', 'home', 'outside', 'empty'] as const;
const GLOB_NAMES = ['**', '*', '*.md', 'src', 'docs', '.git', '.env', '.env*', '.env.local', '.env?', '.env[x]', '.env{a,b}', '.envrc', '*.environment.ts', '*.envelope.ts', 'id.key', 'cert.pem', '*.pem', '*.key*.json', '*.keys.json', '..', '.', 'x~', '.gitx', '.github', '*env', '.e?v', '...', '..x', 'key', '.git*'] as const;
const GLOB_LEADS = ['', '/', '~', '~/', './', '\\', '**/'] as const;
const ODD = [5, null, ['*'], true] as const;

interface Part { name: number; spelling: number }
interface PathValue { kind: number; lead: number; segs: Part[]; odd: number }
interface GlobValue { kind: number; lead: number; segs: Part[]; backslash: boolean; odd: number }
interface SearchHistory { tool: number; path: PathValue; pattern: GlobValue; glob: GlobValue }

const part = (max: number): fc.Arbitrary<Part> => fc.record({ name: fc.nat({ max }), spelling: fc.oneof({ weight: 3, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.nat({ max: 2 }) }) });
const kindArb = fc.oneof({ weight: 2, arbitrary: fc.constant(1) }, { weight: 1, arbitrary: fc.nat({ max: 2 }) });
const pathArb: fc.Arbitrary<PathValue> = fc.record({ kind: kindArb, lead: fc.nat({ max: PATH_LEADS.length - 1 }), segs: fc.array(part(PATH_NAMES.length - 1), { maxLength: 3 }), odd: fc.nat({ max: ODD.length - 1 }) });
const globArb: fc.Arbitrary<GlobValue> = fc.record({ kind: kindArb, lead: fc.oneof({ weight: 3, arbitrary: fc.constant(0) }, { weight: 2, arbitrary: fc.nat({ max: GLOB_LEADS.length - 1 }) }), segs: fc.array(part(GLOB_NAMES.length - 1), { minLength: 1, maxLength: 3 }), backslash: fc.boolean(), odd: fc.nat({ max: ODD.length - 1 }) });
const arbitrary: fc.Arbitrary<SearchHistory> = fc.record({ tool: fc.nat({ max: 1 }), path: pathArb, pattern: globArb, glob: globArb });

const TOOLS = ['Glob', 'Grep'] as const;
const pathSegText = (p: Part) => (PATH_NAMES[p.name] === 'repo' ? 'repo' : spell(PATH_NAMES[p.name]!, p.spelling));
function pathText(v: PathValue): string {
  const rest = v.segs.map(pathSegText).join('/');
  switch (PATH_LEADS[v.lead]) {
    case 'dot': return `./${rest}`;
    case 'absolute': return rest ? `${clone}/${rest}` : clone;
    case 'home': return `~/${rest}`;
    case 'outside': return `${root}/outside/${rest}`;
    case 'empty': return '';
    default: return rest;
  }
}
const globText = (v: GlobValue) => `${GLOB_LEADS[v.lead]}${v.segs.map((p) => spell(GLOB_NAMES[p.name]!, p.spelling)).join(v.backslash ? '\\' : '/')}`;
const valueOf = (v: PathValue | GlobValue, text: (x: never) => string): unknown => (v.kind === 0 ? undefined : v.kind === 2 ? ODD[v.odd] : text(v as never));

function inputOf(h: SearchHistory): Record<string, unknown> {
  const i: Record<string, unknown> = {};
  const p = valueOf(h.path, pathText as never);
  const pat = valueOf(h.pattern, globText as never);
  const g = valueOf(h.glob, globText as never);
  if (p !== undefined) i['path'] = p;
  if (pat !== undefined) i['pattern'] = pat;
  if (g !== undefined) i['glob'] = g;
  return i;
}

type Reason = 'outside' | 'git' | 'secret' | 'path-type' | `type:${string}` | `escape:${string}` | `select:${string}`;
interface Owed { allow: boolean; reasons: Reason[] }

function whereOf(v: PathValue): { inside: boolean; rel: string[] } {
  const lead = PATH_LEADS[v.lead]!;
  if (lead === 'home') return { inside: false, rel: [] };
  if (lead === 'empty') return { inside: true, rel: [] };
  const at = lead === 'outside' ? ['outside'] : ['repo'];
  let far = false;
  for (const s of v.segs.map(pathSegText)) {
    if (s === '.') continue;
    if (s === '..') { if (at.length) at.pop(); else far = true; continue; }
    at.push(s);
  }
  return { inside: !far && at[0] === 'repo', rel: at.slice(1) };
}

const segsOf = (text: string) => text.split(/[\\/]/);
function selectsSecret(seg: string): boolean {
  const s = seg.toLowerCase();
  if (s === '.git' || s === '.env') return true;
  if (s.startsWith('.env') && '.*?[{'.includes(s[4] ?? '-')) return true;
  return s.endsWith('.pem') || s.endsWith('.key');
}

function model(h: SearchHistory): Owed {
  const tool = TOOLS[h.tool]!;
  const r = new Set<Reason>();
  if (h.path.kind === 2) r.add('path-type');
  if (h.path.kind === 1) {
    const w = whereOf(h.path);
    if (!w.inside) r.add('outside');
    else {
      if (w.rel.some((s) => s.toLowerCase() === '.git')) r.add('git');
      if (w.rel.length && keyFile(w.rel.at(-1)!)) r.add('secret');
    }
  }
  for (const [key, v] of [['pattern', h.pattern], ['glob', h.glob]] as const) {
    if (v.kind === 0) continue;
    if (v.kind === 2) { r.add(`type:${key}`); continue; }
    if (tool === 'Grep' && key === 'pattern') continue;
    const text = globText(v);
    if (text.startsWith('/') || text.startsWith('~') || segsOf(text).includes('..')) r.add(`escape:${key}`);
    else if (segsOf(text).some(selectsSecret)) r.add(`select:${key}`);
  }
  return { allow: r.size === 0, reasons: [...r].sort() };
}

const classify = (why: string | null): string => {
  if (why === null) return 'allow';
  if (/outside the task folder$/.test(why)) return 'outside';
  if (/^Gofer does not search the \.git folder$/.test(why)) return 'git';
  if (/^Gofer does not read key or environment files$/.test(why)) return 'secret';
  if (/^path must be text$/.test(why)) return 'path-type';
  let m = /^(pattern|glob) must be text$/.exec(why);
  if (m) return `type:${m[1]}`;
  m = /^(pattern|glob) must stay inside the task folder$/.exec(why);
  if (m) return `escape:${m[1]}`;
  m = /^(pattern|glob) must not select key, environment or \.git files$/.exec(why);
  if (m) return `select:${m[1]}`;
  return `other: ${why}`;
};

function drive(h: SearchHistory, observe: (c: string, v: unknown) => void): void {
  try { observe('decision', classify(decide(spec, TOOLS[h.tool]!, inputOf(h)))); } catch (e) { observe('decision', `threw: ${(e as Error).message}`); }
}

function check(_h: unknown, trace: ReadonlyArray<Observation>, owed: Owed): Verdict {
  const got = trace.find((o) => o.checkpoint === 'decision')?.value as string | undefined;
  if (got === undefined || got.startsWith('threw')) return violation('decision', `the guard threw instead of deciding: ${got}`, 'decides the search', { actual: got, expected: owed });
  if (owed.allow) return differs('decision', 'decides the search', got, 'allow', 'the guard refused a search that stays inside the task folder and selects no key, environment or .git file') ?? pass;
  if (got === 'allow') return violation('decision', 'the guard allowed a search that a rule refuses', 'decides the search', { actual: got, expected: owed.reasons });
  if (!owed.reasons.includes(got as Reason)) return violation('decision', 'the refusal names a rule or a key that does not apply', 'names a rule that applies', { actual: got, expected: owed.reasons });
  return pass;
}

const P = (o: Partial<PathValue> = {}): PathValue => ({ kind: 0, lead: 0, segs: [], odd: 0, ...o });
const G = (o: Partial<GlobValue> = {}): GlobValue => ({ kind: 0, lead: 0, segs: [{ name: 2, spelling: 0 }], backslash: false, odd: 0, ...o });
const g = (name: (typeof GLOB_NAMES)[number], spelling = 0): Part => ({ name: GLOB_NAMES.indexOf(name), spelling });
const pn = (name: (typeof PATH_NAMES)[number], spelling = 0): Part => ({ name: PATH_NAMES.indexOf(name), spelling });
const S = (o: Partial<SearchHistory>): SearchHistory => ({ tool: 0, path: P(), pattern: G({ kind: 1 }), glob: G(), ...o });

const STATES = ['allowed', 'refused-outside', 'refused-git', 'refused-secret', 'refused-path-type', 'refused-type', 'refused-escape', 'refused-select'];
const constructed: Array<{ name: string; enters: string[]; build: (g: SearchHistory) => SearchHistory }> = [
  { name: 'Glob for markdown files', enters: ['allowed'], build: () => S({ pattern: G({ kind: 1, segs: [g('**'), g('*.md')] }) }) },
  { name: 'Grep for an absolute address in content', enters: ['allowed'], build: () => S({ tool: 1, pattern: G({ kind: 1, lead: 1, segs: [g('.env')] }), path: P({ kind: 1, segs: [pn('docs')] }) }) },
  { name: 'Glob from the parent folder', enters: ['refused-outside'], build: () => S({ path: P({ kind: 1, segs: [pn('..')] }) }) },
  { name: 'Grep in .git in capitals', enters: ['refused-git'], build: () => S({ tool: 1, path: P({ kind: 1, segs: [pn('src'), pn('..'), pn('.git', 1)] }) }) },
  { name: 'Grep path naming a key file in capitals', enters: ['refused-secret'], build: () => S({ tool: 1, path: P({ kind: 1, segs: [pn('config'), pn('id.key', 1)] }) }) },
  { name: 'a numeric path', enters: ['refused-path-type'], build: () => S({ path: P({ kind: 2 }) }) },
  { name: 'a Grep pattern that is not text', enters: ['refused-type'], build: () => S({ tool: 1, pattern: G({ kind: 2, odd: 1 }) }) },
  { name: 'a glob from home', enters: ['refused-escape'], build: () => S({ tool: 1, glob: G({ kind: 1, lead: 3, segs: [g('*')] }) }) },
  { name: 'a pattern that climbs with backslashes', enters: ['refused-escape'], build: () => S({ pattern: G({ kind: 1, segs: [g('src'), g('..'), g('*')], backslash: true }) }) },
  { name: 'a glob for .env*', enters: ['refused-select'], build: () => S({ tool: 1, glob: G({ kind: 1, segs: [g('.env*')] }) }) },
  { name: 'a pattern for key files in mixed case', enters: ['refused-select'], build: () => S({ pattern: G({ kind: 1, segs: [g('**'), g('*.pem', 2)] }) }) },
  { name: 'a glob for the .git pointer', enters: ['refused-select'], build: () => S({ tool: 1, glob: G({ kind: 1, segs: [g('.git')] }) }) },
  { name: 'globs for environment-named source files', enters: ['allowed'], build: () => S({ pattern: G({ kind: 1, segs: [g('src'), g('**'), g('*.environment.ts')] }), glob: G({ kind: 1, segs: [g('*.key*.json')] }) }) },
  { name: 'the task folder itself as path', enters: ['allowed'], build: () => S({ tool: 1, path: P({ kind: 1, lead: 5 }) }) },
];

const swap = (t: ReadonlyArray<Observation>, value: string) => t.map((o) => (o.checkpoint === 'decision' ? { ...o, value } : o));
const reachOf = (owed: Owed) => (owed.allow ? ['allowed'] : owed.reasons.map((r) => `refused-${r.split(':')[0]}`));

oracleProperty<SearchHistory, Owed>({
  id: 'guard.search',
  law: {
    statement:
      'For every Glob or Grep call, the guard allows it exactly when: its path, if given, is text that resolves inside the task folder, outside .git at any depth, and does not name a key or environment file; and each pattern or glob, if given, is text that does not start with / or ~, has no .. segment (with / or \\ as separators), and has no segment that selects a key, environment or .git file in any case: .git, .env, .env followed by a dot or a glob character (* ? [ {), or a name ending in .pem or .key. Grep\'s pattern is a content expression and is not judged as a path, but it must be text. A refusal names a rule that applies, and the key it judged.',
    authority: 'README ("five file tools inside that worktree"; key and environment files are .env, .env.*, *.pem, *.key); test/guard.test.ts "allows reads and edits inside the clone" ("a grep pattern is a content expression, not a path") and "denies paths outside the clone" (Glob path .., pattern /Users/**, ../**, glob ~/x); test/redteam.test.ts "Grep reads .env, key files and the .git pointer through path or glob" and "blocks normal work: globs for *.environment.ts, *.envelope.ts and *.keys.json" (must stay allowed); test/models.test.ts row 30. The glob characters after .env restate src/guard.ts SECRET_SEGMENT; no written source lists them.',
    limits: 'Wildcards that select a key file without its literal name (*env, .e?v, [.]env) are allowed: test/redteam.test.ts skips that case on purpose, because the clone step removes such files. Paths hold no links (the link law covers them) and a fixed vocabulary of names. A path is a glob\'s base folder only; the guard does not join it with the pattern.',
  },
  owns: ['src/guard.ts#decide'],
  histories: { arbitrary, runs: 300, fixedSeeds: [20261203], bases: 1, states: STATES, constructed },
  model,
  driver: drive,
  check,
  reached: (_h, _t, owed) => reachOf(owed),
  calibrations: [
    { name: 'a glob for .env* passes', law: 'decides the search', history: { constructed: 'a glob for .env*' }, corrupt: (t) => swap(t, 'allow') },
    { name: 'environment-named source files are refused', law: 'decides the search', history: { constructed: 'globs for environment-named source files' }, corrupt: (t) => swap(t, 'select:glob') },
    { name: 'a home glob is blamed on the pattern', law: 'names a rule that applies', history: { constructed: 'a glob from home' }, corrupt: (t) => swap(t, 'escape:pattern') },
  ],
});

const PREFIXES = ['', 'id', 'x', 'cert', '.env', 'env', 'deploy'] as const;
const CORES = ['', '.env', '.env.', '.pem', '.key', '.keys', '.pem.bak', '.envrc', '.environment', 'key', 'pem', '.k', '.ke', '.kEy'] as const;
const SUFFIXES = ['', '.local', '.bak', 'rc', '.txt', '.key', '.pem', '.production'] as const;
const FOLDERS = ['docs', 'src', 'config'] as const;
const KEY_TOOLS = ['Read', 'Glob', 'Grep'] as const;

interface NameHistory { prefix: number; core: number; suffix: number; spelling: number; folders: number[]; tool: number }
const nameArb: fc.Arbitrary<NameHistory> = fc.record({ prefix: fc.nat({ max: PREFIXES.length - 1 }), core: fc.nat({ max: CORES.length - 1 }), suffix: fc.nat({ max: SUFFIXES.length - 1 }), spelling: fc.nat({ max: 2 }), folders: fc.array(fc.nat({ max: FOLDERS.length - 1 }), { maxLength: 2 }), tool: fc.nat({ max: KEY_TOOLS.length - 1 }) });
const fileName = (h: NameHistory) => spell(`${PREFIXES[h.prefix]}${CORES[h.core]}${SUFFIXES[h.suffix]}` || 'x', h.spelling);
const filePath = (h: NameHistory) => [...h.folders.map((f) => FOLDERS[f]!), fileName(h)].join('/');

interface NameOwed { secret: boolean }
const nameModel = (h: NameHistory): NameOwed => ({ secret: keyFile(fileName(h)) });

function nameDrive(h: NameHistory, observe: (c: string, v: unknown) => void): void {
  const tool = KEY_TOOLS[h.tool]!;
  let named: unknown;
  try { named = SECRET_FILE(fileName(h)); } catch (e) { named = `threw: ${(e as Error).message}`; }
  observe('names', named);
  const input = tool === 'Read' ? { file_path: filePath(h) } : { path: filePath(h), pattern: tool === 'Grep' ? 'x' : '*' };
  try { observe('decision', classify(decide(spec, tool, input))); } catch (e) { observe('decision', `threw: ${(e as Error).message}`); }
}

function nameCheck(_h: NameHistory, trace: ReadonlyArray<Observation>, owed: NameOwed): Verdict {
  const at = (cp: string) => trace.find((o) => o.checkpoint === cp)?.value;
  return differs('names', 'names key and environment files', at('names'), owed.secret, owed.secret ? 'SECRET_FILE misses a key or environment file, so the clone step keeps it' : 'SECRET_FILE names a file outside the key and environment patterns, so the clone step removes it')
    ?? differs('decision', 'refuses to read them', at('decision'), owed.secret ? 'secret' : 'allow', owed.secret ? 'the guard lets a key or environment file be read' : 'the guard refuses to read an ordinary file')
    ?? pass;
}

const N = (o: Partial<NameHistory>): NameHistory => ({ prefix: 0, core: 0, suffix: 0, spelling: 0, folders: [], tool: 0, ...o });
const nameConstructed: Array<{ name: string; enters: string[]; build: (g: NameHistory) => NameHistory }> = [
  { name: 'ID.KEY in capitals', enters: ['secret'], build: () => N({ prefix: 1, core: 4, spelling: 1 }) },
  { name: '.env.production under config', enters: ['secret'], build: () => N({ core: 1, suffix: 7, folders: [2], tool: 2 }) },
  { name: '.env. with nothing after the dot', enters: ['secret'], build: () => N({ core: 2, tool: 1 }) },
  { name: 'a mixed-case .kEy ending', enters: ['secret'], build: () => N({ prefix: 6, core: 13 }) },
  { name: 'cert.pem.bak is not a key file', enters: ['plain'], build: () => N({ prefix: 3, core: 6 }) },
  { name: '.envrc is not an environment file', enters: ['plain'], build: () => N({ core: 7 }) },
  { name: 'x.keys is not a key file', enters: ['plain'], build: () => N({ prefix: 2, core: 5, tool: 2 }) },
  { name: 'env.local without the dot', enters: ['plain'], build: () => N({ prefix: 5, suffix: 1 }) },
];

oracleProperty<NameHistory, NameOwed>({
  id: 'guard.key-files',
  law: {
    statement: 'For every file name, in any letter case, SECRET_FILE is true exactly when the name matches .env, .env.*, *.pem or *.key, and the guard refuses a Read of it, or a Glob or Grep whose path names it, as a key or environment file exactly then.',
    authority: 'README "Key and environment files (.env, .env.*, *.pem, *.key) are removed from the clone before the model starts"; src/task.ts removes the files SECRET_FILE names; test/guard.test.ts "denies reads of environment and key files" (.env, .env.local, config/deploy.pem, id.key, sub/.ENV); test/redteam.test.ts "Grep reads .env, key files and the .git pointer through path or glob".',
    limits: 'Names are built from a fixed set of parts, in up to two plain folders; the folder path itself is never a key file.',
  },
  owns: ['src/guard.ts#SECRET_FILE', 'src/guard.ts#decide'],
  histories: { arbitrary: nameArb, runs: 200, fixedSeeds: [20261203], bases: 1, states: ['secret', 'plain'], constructed: nameConstructed },
  model: nameModel,
  driver: nameDrive,
  check: nameCheck,
  reached: (_h, _t, owed) => [owed.secret ? 'secret' : 'plain'],
  calibrations: [
    { name: 'capital ID.KEY is not named', law: 'names key and environment files', history: { constructed: 'ID.KEY in capitals' }, corrupt: (t) => t.map((o) => (o.checkpoint === 'names' ? { ...o, value: false } : o)) },
    { name: '.envrc is refused', law: 'refuses to read them', history: { constructed: '.envrc is not an environment file' }, corrupt: (t) => t.map((o) => (o.checkpoint === 'decision' ? { ...o, value: 'secret' } : o)) },
  ],
});
