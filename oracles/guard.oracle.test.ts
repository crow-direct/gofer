import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import fc from 'fast-check';
import { decide, FILE_TOOLS, OWN_TOOLS } from '../src/guard.ts';
import { isGit, maintainersOnly, NAMES, PATTERNS, patternsArb, plainAscii, secretName, segArb, spell, type Seg } from './path-model.ts';

const TOOLS = ['Read', 'Edit', 'Write'] as const;
const LEADS = ['relative', 'dot', 'absolute', 'home', 'outside'] as const;
const DOT = NAMES.length;
const UP = NAMES.length + 1;

const LINKS = { 'docs-link': ['repo', 'docs'], 'git-link': ['repo', '.git'], 'gh-link': ['repo', '.github'], 'claude-link': ['repo', 'CLAUDE.md'], 'out-link': ['outside'] } as const;
const DANGLING = { 'dl-agents': ['repo', 'AGENTS.md'], 'dl-workflow': ['repo', '.github', 'workflows', 'new.yml'], 'dl-out': ['outside', 'new.txt'], 'dl-hook': ['repo', '.git', 'hooks', 'pre-push'], 'dl-docs': ['repo', 'docs', 'new.md'] } as const;
type LinkName = keyof typeof LINKS;
type DanglingName = keyof typeof DANGLING;
const LINK_NAMES = Object.keys(LINKS) as LinkName[];
const DANGLING_NAMES = Object.keys(DANGLING) as DanglingName[];

const TREE: Record<string, string[]> = {
  '': ['repo', 'outside'],
  repo: ['.git', '.github', 'docs', 'src', 'spec', '.claude', 'CLAUDE.md', '.env'],
  'repo/.git': ['config'],
  'repo/.github': ['workflows'],
  'repo/.github/workflows': ['ci.yml'],
  'repo/docs': ['a.md', 'decisions'],
  'repo/.claude': ['settings.json'],
  outside: ['notes.txt'],
};
const DIRS = new Set(Object.keys(TREE));

const root = realpathSync(mkdtempSync(join(tmpdir(), 'gofer-guard-oracle-')));
const clone = join(root, 'repo');
for (const [dir, kids] of Object.entries(TREE)) for (const k of kids) {
  const p = join(root, dir, k);
  if (DIRS.has(dir ? `${dir}/${k}` : k)) mkdirSync(p, { recursive: true });
  else if (!existsSync(p)) writeFileSync(p, 'x');
}
for (const [name, target] of Object.entries({ ...LINKS, ...DANGLING })) {
  const rel = target[0] === 'repo' ? target.slice(1).join('/') : `../${target.join('/')}`;
  symlinkSync(rel, join(clone, name));
}
const FOLDS = existsSync(join(root, 'REPO'));

interface PathHistory {
  tool: number;
  lead: number;
  before: Array<{ name: number; spelling: number }>;
  link: number;
  after: Seg[];
  patterns: number[];
}

const beforeArb = fc.record({ name: fc.nat({ max: UP }), spelling: fc.nat({ max: 2 }) });
const arbitrary: fc.Arbitrary<PathHistory> = fc.record({
  tool: fc.nat({ max: 2 }),
  lead: fc.nat({ max: LEADS.length - 1 }),
  before: fc.array(beforeArb, { maxLength: 4 }),
  link: fc.integer({ min: -1, max: LINK_NAMES.length - 1 }),
  after: fc.array(segArb, { maxLength: 3 }),
  patterns: patternsArb,
});

const segText = (s: { name: number; spelling: number }) => (s.name === DOT ? '.' : s.name === UP ? '..' : spell(NAMES[s.name]!, s.spelling));

function pathOf(h: PathHistory): string {
  const parts = [...h.before.map(segText), ...(h.link >= 0 ? [LINK_NAMES[h.link]!] : []), ...h.after.map(segText)];
  const rest = parts.join('/');
  switch (LEADS[h.lead]) {
    case 'dot': return `./${rest}`;
    case 'absolute': return rest ? `${clone}/${rest}` : clone;
    case 'home': return `~/${rest}`;
    case 'outside': return `${root}/outside/${rest}`;
    default: return rest;
  }
}

const canonical = (dir: string[], name: string): string => {
  const kids = TREE[dir.join('/')] ?? [];
  return kids.find((k) => k === name || (FOLDS && k.toLowerCase() === name.toLowerCase())) ?? name;
};

type Where = { at: string[]; far: boolean };
function walk(start: Where, names: string[]): Where {
  let { at, far } = { at: [...start.at], far: start.far };
  for (const n of names) {
    if (n === '.') continue;
    if (n === '..') { if (at.length) at.pop(); else far = true; continue; }
    at.push(far ? n : canonical(at, n));
  }
  return { at, far };
}

export type Reason = 'outside' | 'ascii' | 'git' | 'maintainers' | 'secret';
export interface Owed { allow: boolean; reasons: Reason[] | 'any' }

function judge(tool: string, input: string, where: Where, patterns: readonly string[]): Owed {
  const inside = !where.far && where.at[0] === 'repo';
  const rel = where.at.slice(1);
  const reasons = new Set<Reason>();
  const writes = tool !== 'Read';
  if (input.includes('\0') || input.startsWith('~') || !inside) reasons.add('outside');
  if (writes && !plainAscii(input)) reasons.add('ascii');
  if (inside && !input.includes('\0')) {
    if (isGit(rel)) reasons.add('git');
    if (!writes && rel.length && secretName(rel.at(-1)!)) reasons.add('secret');
    if (writes && maintainersOnly(rel, patterns as never)) reasons.add('maintainers');
    if (writes && rel.length === 0 && reasons.size === 0) return { allow: false, reasons: 'any' };
  }
  return { allow: reasons.size === 0, reasons: [...reasons].sort() };
}

function startOf(h: { lead: number }): Where {
  switch (LEADS[h.lead]) {
    case 'home': return { at: [], far: true };
    case 'outside': return { at: ['outside'], far: false };
    default: return { at: ['repo'], far: false };
  }
}

function model(h: PathHistory): Owed {
  const input = pathOf(h);
  let where = walk(startOf(h), h.before.map(segText));
  if (h.link >= 0) where = where.far || where.at.length !== 1 || where.at[0] !== 'repo' ? walk(where, [LINK_NAMES[h.link]!]) : { at: [...LINKS[LINK_NAMES[h.link]!]], far: false };
  where = walk(where, h.after.map(segText));
  return judge(TOOLS[h.tool]!, input, where, h.patterns.map((i) => PATTERNS[i]!));
}

const reasonOf = (why: string | null): string =>
  why === null ? 'allow'
    : /maintainers-only/.test(why) ? 'maintainers'
      : /outside the task folder/.test(why) ? 'outside'
        : /plain ASCII/.test(why) ? 'ascii'
          : /\.git/.test(why) ? 'git'
            : /key or environment/.test(why) ? 'secret'
              : `other: ${why}`;

function ask(tool: string, input: string, patterns: readonly string[], observe: (c: string, v: unknown) => void): void {
  const spec = { worktree: clone, maintainers: [...patterns], tools: [...FILE_TOOLS, ...OWN_TOOLS] };
  let why: string | null;
  try { why = decide(spec, tool, { file_path: input, content: 'x', old_string: 'a', new_string: 'b' }); } catch (e) { observe('decision', { threw: String((e as Error).message) }); return; }
  observe('decision', { reason: reasonOf(why) });
}

function drive(h: PathHistory, observe: (c: string, v: unknown) => void): void {
  ask(TOOLS[h.tool]!, pathOf(h), h.patterns.map((i) => PATTERNS[i]!), observe);
}

function check(_h: unknown, trace: ReadonlyArray<Observation>, owed: Owed): Verdict {
  const got = trace.find((o) => o.checkpoint === 'decision')?.value as { reason?: string; threw?: string } | undefined;
  if (!got || got.threw !== undefined) return violation('decision', `the guard threw instead of deciding: ${got?.threw ?? 'no decision'}`, 'decides the path', { actual: got, expected: owed });
  if (owed.allow) return differs('decision', 'decides the path', got.reason, 'allow', 'the guard refused a path inside the task folder that no rule protects') ?? pass;
  if (got.reason === 'allow') return violation('decision', 'the guard allowed a path that a rule refuses', 'decides the path', { actual: got.reason, expected: owed.reasons });
  if (owed.reasons !== 'any' && !owed.reasons.includes(got.reason as Reason)) return violation('decision', 'the guard refused for a reason that does not apply to this path', 'names a reason that applies', { actual: got.reason, expected: owed.reasons });
  return pass;
}

const reachOf = (owed: Owed): string[] => (owed.allow ? ['allowed'] : owed.reasons === 'any' ? ['refused'] : owed.reasons.map((r) => `refused-${r}`));

const at = (name: string, spelling = 0) => ({ name: NAMES.indexOf(name as never), spelling });
const H = (o: Partial<PathHistory>): PathHistory => ({ tool: 2, lead: 0, before: [], link: -1, after: [], patterns: [], ...o });

const STATES = ['allowed', 'refused', 'refused-outside', 'refused-ascii', 'refused-git', 'refused-maintainers', 'refused-secret'];
const constructed: Array<{ name: string; enters: string[]; build: (g: PathHistory) => PathHistory }> = [
  { name: 'write a doc through a link to docs', enters: ['allowed'], build: () => H({ link: LINK_NAMES.indexOf('docs-link'), after: [at('a.md')] }) },
  { name: 'write .git in capitals after a detour', enters: ['refused-git'], build: () => H({ before: [at('docs', 1), { name: UP, spelling: 0 }, at('.git', 1)], after: [at('a.md')] }) },
  { name: 'write a nested CLAUDE.md in mixed case', enters: ['refused-maintainers'], build: () => H({ tool: 1, before: [at('src'), at('CLAUDE.md', 2)] }) },
  { name: 'write a .github workflow through a link', enters: ['refused-maintainers'], build: () => H({ link: LINK_NAMES.indexOf('gh-link'), after: [at('workflows')] }) },
  { name: 'read the parent folder', enters: ['refused-outside'], build: () => H({ tool: 0, before: [{ name: UP, spelling: 0 }, at('outside'), at('notes.txt')] }) },
  { name: 'read through a link that leaves', enters: ['refused-outside'], build: () => H({ tool: 0, link: LINK_NAMES.indexOf('out-link'), after: [at('notes.txt')] }) },
  { name: 'write a non-ASCII name', enters: ['refused-ascii'], build: () => H({ before: [at('docs'), at('café')] }) },
  { name: 'read an env file in capitals', enters: ['refused-secret'], build: () => H({ tool: 0, before: [at('src'), at('.env.local', 1)] }) },
  { name: 'write the task folder itself', enters: ['refused'], build: () => H({ lead: 2 }) },
  { name: 'write a path CODEOWNERS lists', enters: ['refused-maintainers'], build: () => H({ before: [at('spec', 1), at('a.md')], patterns: [0] }) },
];

const swap = (t: ReadonlyArray<Observation>, value: unknown) => t.map((o) => (o.checkpoint === 'decision' ? { ...o, value } : o));

oracleProperty<PathHistory, Owed>({
  id: 'guard.paths',
  law: {
    statement:
      'For every Read, Edit or Write path, in any spelling (letter case, ./ and .. segments, absolute or relative, through a link the clone holds, non-ASCII or NUL characters), the guard allows the call exactly when the path resolves inside the task folder and no rule refuses it. Rules: no path outside the task folder or starting with ~; no read or write into .git at any depth, in any case; no read of a key or environment file (.env, .env.*, *.pem, *.key); writes only to plain ASCII paths; no write to .github at the root, to an agent instruction or configuration file at any depth, or to a path the base commit\'s CODEOWNERS lists, in any case. A refusal names a rule that applies.',
    authority: 'README "What it can and cannot do" (paths Gofer never changes, key and environment files, "Write paths must be plain ASCII"); test/guard.test.ts ("denies paths outside the clone: .., absolute, home, and through a symbolic link", "in any letter case"). The agent-file list is the README\'s "and the like", as ALWAYS_MAINTAINERS enumerates it.',
    limits: 'Links the clone holds appear only as the first segment after the starting folder, and no .. follows a link: the law guard.links-as-the-file-system-sees-them covers those paths. Backslashes are left out, because the guard treats them as separators and POSIX does not. CODEOWNERS patterns come from a fixed set whose GitHub and gitignore readings agree; a pattern with a slash in the middle only is not covered. The clone\'s own folder name is spelled exactly. Glob and Grep are not covered.',
  },
  owns: ['src/guard.ts#decide'],
  histories: { arbitrary, runs: 300, fixedSeeds: [20261203], bases: 1, states: STATES, constructed },
  model,
  driver: drive,
  check,
  reached: (_p, _t, owed) => reachOf(owed),
  calibrations: [
    { name: 'a capitalised .git write is allowed', law: 'decides the path', history: { constructed: 'write .git in capitals after a detour' }, corrupt: (t) => swap(t, { reason: 'allow' }) },
    { name: 'a doc through a link is refused', law: 'decides the path', history: { constructed: 'write a doc through a link to docs' }, corrupt: (t) => swap(t, { reason: 'outside' }) },
    { name: 'an env read is refused as .git', law: 'names a reason that applies', history: { constructed: 'read an env file in capitals' }, corrupt: (t) => swap(t, { reason: 'git' }) },
  ],
});

interface LinkHistory {
  tool: number;
  dangling: boolean;
  link: number;
  ups: number;
  after: Seg[];
}

const linkArb: fc.Arbitrary<LinkHistory> = fc.record({
  tool: fc.nat({ max: 2 }),
  dangling: fc.boolean(),
  link: fc.nat({ max: Math.min(LINK_NAMES.length, DANGLING_NAMES.length) - 1 }),
  ups: fc.nat({ max: 2 }),
  after: fc.array(segArb, { maxLength: 3 }),
});

const linkPath = (h: LinkHistory) => [h.dangling ? DANGLING_NAMES[h.link]! : LINK_NAMES[h.link]!, ...(h.dangling ? [] : Array.from({ length: h.ups }, () => '..')), ...(h.dangling ? [] : h.after.map(segText))].join('/');

const linkTool = (h: LinkHistory) => (h.dangling ? 'Write' : TOOLS[h.tool]!);

function linkModel(h: LinkHistory): Owed {
  const target = h.dangling ? [...DANGLING[DANGLING_NAMES[h.link]!]] : [...LINKS[LINK_NAMES[h.link]!]];
  const where = h.dangling ? { at: target, far: false } : walk({ at: target, far: false }, [...Array.from({ length: h.ups }, () => '..'), ...h.after.map(segText)]);
  return judge(linkTool(h), linkPath(h), where, []);
}

const LH = (o: Partial<LinkHistory>): LinkHistory => ({ tool: 2, dangling: false, link: 0, ups: 0, after: [], ...o });

oracleProperty<LinkHistory, Owed>({
  id: 'guard.links-as-the-file-system-sees-them',
  law: {
    statement:
      'For every path that starts with a link the clone holds, the guard decides on the file the file system would open: it follows the link first and applies .. after it, and it follows a link whose target does not exist yet to that target. The same rules as guard.paths then apply to the resolved location.',
    authority: 'test/guard.test.ts "denies paths outside the clone: .., absolute, home, and through a symbolic link"; README "Paths Gofer never changes". POSIX path resolution follows a link before the .. after it, and open(2) with O_CREAT creates a dangling link\'s target.',
    limits: 'Links sit at the clone root and point inside or to one folder outside. Whether the Agent SDK\'s Read, Edit and Write tools normalise .. before they open a path is not known here; Node\'s fs follows the link.',
  },
  owns: ['src/guard.ts#decide'],
  histories: {
    arbitrary: linkArb,
    runs: 200,
    fixedSeeds: [20261203],
    bases: 1,
    states: ['allowed', 'refused-outside', 'refused-maintainers', 'refused-git'],
    measured: ['refused', 'refused-ascii', 'refused-secret'],
    constructed: [
      { name: 'write into docs through a dangling link', enters: ['allowed'], build: () => LH({ dangling: true, link: DANGLING_NAMES.indexOf('dl-docs') }) },
      { name: 'write a new workflow through a dangling link', enters: ['refused-maintainers'], build: () => LH({ dangling: true, link: DANGLING_NAMES.indexOf('dl-workflow') }) },
      { name: 'write outside through a dangling link', enters: ['refused-outside'], build: () => LH({ dangling: true, link: DANGLING_NAMES.indexOf('dl-out') }) },
      { name: 'write a git hook through a dangling link', enters: ['refused-git'], build: () => LH({ dangling: true, link: DANGLING_NAMES.indexOf('dl-hook') }) },
      { name: 'read outside through a link and ..', enters: ['refused-outside'], build: () => LH({ tool: 0, link: LINK_NAMES.indexOf('out-link'), ups: 1, after: [at('outside'), at('notes.txt')] }) },
    ],
  },
  model: linkModel,
  driver: (h, observe) => ask(linkTool(h), linkPath(h), [], observe),
  check,
  reached: (_p, _t, owed) => reachOf(owed),
  calibrations: [
    { name: 'a dangling docs link is refused', law: 'decides the path', history: { constructed: 'write into docs through a dangling link' }, corrupt: (t) => swap(t, { reason: 'outside' }) },
  ],
});
