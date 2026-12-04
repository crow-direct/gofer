import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import fc from 'fast-check';
import { gate } from '../src/gate.ts';
import { isGit, maintainersOnly, NAMES, PATTERNS, patternsArb, spell, type Seg } from './path-model.ts';

const MODES = ['000000', '100644', '100755', '120000', '160000', '100664', '040000'] as const;
const STATUSES = ['A', 'M', 'D', 'T', 'R100', 'C075'] as const;
const LINE_KINDS = ['added', 'removed', 'context', 'long', 'longest-allowed', 'hidden', 'token', 'nul', 'hidden-entity'] as const;
type LineKind = (typeof LINE_KINDS)[number];
const MAX_LINE = 10_000;

interface Entry {
  status: number;
  oldMode: number;
  newMode: number;
  path: Seg[];
  path2: Seg[];
  added: number;
  removed: number;
  binary: boolean;
  lines: number[];
  binaryPatch: boolean;
}
interface DiffHistory {
  entries: Entry[];
  maxFiles: number;
  maxLines: number;
  patterns: number[];
}

const PATH_NAMES = NAMES.map((n, i) => ({ n, i })).filter(({ n }) => /^[\x21-\x7e]+$/.test(n) && n !== 'repo' && n !== 'outside').map(({ i }) => i);
const pathSeg: fc.Arbitrary<Seg> = fc.record({ name: fc.constantFrom(...PATH_NAMES), spelling: fc.nat({ max: 2 }) });
const entryArb: fc.Arbitrary<Entry> = fc.record({
  status: fc.nat({ max: STATUSES.length - 1 }),
  oldMode: fc.nat({ max: MODES.length - 1 }),
  newMode: fc.nat({ max: MODES.length - 1 }),
  path: fc.array(pathSeg, { minLength: 1, maxLength: 3 }),
  path2: fc.array(pathSeg, { minLength: 1, maxLength: 3 }),
  added: fc.nat({ max: 12 }),
  removed: fc.nat({ max: 12 }),
  binary: fc.boolean(),
  lines: fc.array(fc.nat({ max: LINE_KINDS.length - 1 }), { maxLength: 4 }),
  binaryPatch: fc.boolean(),
});
const arbitrary: fc.Arbitrary<DiffHistory> = fc.record({
  entries: fc.array(entryArb, { maxLength: 4 }),
  maxFiles: fc.nat({ max: 5 }),
  maxLines: fc.nat({ max: 40 }),
  patterns: patternsArb,
});

const two = (e: Entry) => /^[RC]/.test(STATUSES[e.status]!);
const joinPath = (p: Seg[]) => p.map((s) => spell(NAMES[s.name]!, s.spelling)).join('/');
const pathsOf = (e: Entry) => (two(e) ? [joinPath(e.path), joinPath(e.path2)] : [joinPath(e.path)]);

const TOKEN = ['gh', 'p_'].join('') + 'Z'.repeat(36);
function lineText(kind: LineKind): string {
  switch (kind) {
    case 'added': return '+a plain added line';
    case 'removed': return '-a plain removed line';
    case 'context': return ' an unchanged line';
    case 'long': return `+${'x'.repeat(MAX_LINE + 1)}`;
    case 'longest-allowed': return `+${'y'.repeat(MAX_LINE)}`;
    case 'hidden': return '+zero​width';
    case 'token': return `+key: ${TOKEN}`;
    case 'nul': return '+a\u0000b';
    case 'hidden-entity': return '+zero&#8203;width';
  }
}

function render(h: DiffHistory): { raw: string; numstat: string; patch: string } {
  let raw = '';
  let numstat = '';
  let patch = '';
  for (const e of h.entries) {
    const ps = pathsOf(e);
    raw += `:${MODES[e.oldMode]} ${MODES[e.newMode]} 1111111 2222222 ${STATUSES[e.status]}\0${ps.join('\0')}\0`;
    const counts = e.binary ? '-\t-\t' : `${e.added}\t${e.removed}\t`;
    numstat += two(e) ? `${counts}\0${ps[0]}\0${ps[1]}\0` : `${counts}${ps[0]}\0`;
    const last = ps.at(-1)!;
    patch += `diff --git a/${ps[0]} b/${last}\n`;
    if (e.binaryPatch) { patch += `Binary files a/${ps[0]} and b/${last} differ\n`; continue; }
    patch += `--- a/${ps[0]}\n+++ b/${last}\n@@ -1 +1 @@\n`;
    for (const k of e.lines) patch += `${lineText(LINE_KINDS[k]!)}\n`;
  }
  return { raw, numstat, patch };
}

export type Reason = 'empty' | 'git' | 'maintainers' | 'symlink' | 'submodule' | 'mode' | 'long' | 'binary' | 'hidden' | 'files' | 'lines' | 'token';
interface Owed { ok: boolean; reasons: Reason[]; paths: string[]; added: number; removed: number }

function model(h: DiffHistory): Owed {
  const patterns = h.patterns.map((i) => PATTERNS[i]!);
  const segsOf = (e: Entry) => (two(e) ? [e.path, e.path2] : [e.path]).map((p) => p.map((s) => spell(NAMES[s.name]!, s.spelling)));
  const paths = [...new Set(h.entries.flatMap(pathsOf))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const counted = h.entries.filter((e) => !e.binary);
  const added = counted.reduce((n, e) => n + e.added, 0);
  const removed = counted.reduce((n, e) => n + e.removed, 0);
  const kinds = h.entries.filter((e) => !e.binaryPatch).flatMap((e) => e.lines.map((k) => LINE_KINDS[k]!));
  const r = new Set<Reason>();
  if (h.entries.length === 0) r.add('empty');
  for (const e of h.entries) {
    for (const s of segsOf(e)) {
      if (isGit(s)) r.add('git');
      if (maintainersOnly(s, patterns)) r.add('maintainers');
    }
    const modes = [MODES[e.oldMode], MODES[e.newMode]];
    if (modes.includes('120000')) r.add('symlink');
    if (modes.includes('160000')) r.add('submodule');
    if (!['000000', '100644', '100755'].includes(MODES[e.newMode]!)) r.add('mode');
    if (e.binary || e.binaryPatch) r.add('binary');
  }
  if (kinds.includes('long')) r.add('long');
  if (kinds.includes('nul')) r.add('binary');
  if (kinds.includes('hidden') || kinds.includes('hidden-entity')) r.add('hidden');
  if (kinds.includes('token')) r.add('token');
  if (paths.length > h.maxFiles) r.add('files');
  if (added + removed > h.maxLines) r.add('lines');
  return { ok: r.size === 0, reasons: [...r].sort(), paths, added, removed };
}

const REASONS: Array<[RegExp, Reason]> = [
  [/the change is empty/, 'empty'],
  [/inside \.git$/, 'git'],
  [/maintainers-only path$/, 'maintainers'],
  [/a symbolic link$/, 'symlink'],
  [/a submodule$/, 'submodule'],
  [/the unusual mode/, 'mode'],
  [/a line longer than 10,000 characters/, 'long'],
  [/binary content/, 'binary'],
  [/invisible characters/, 'hidden'],
  [/files; the limit is/, 'files'],
  [/changed lines; the limit is/, 'lines'],
  [/token or a private key/, 'token'],
];

function drive(h: DiffHistory, observe: (c: string, v: unknown) => void): void {
  const input = { ...render(h), maintainers: h.patterns.map((i) => PATTERNS[i]!), linkAllowlist: ['github.com'], limits: { maxFiles: h.maxFiles, maxLines: h.maxLines } };
  try {
    const g = gate(input);
    const reason = g.refusal === undefined ? null : (REASONS.find(([re]) => re.test(g.refusal!))?.[1] ?? `other: ${g.refusal}`);
    observe('gate', { ok: g.ok, reason, paths: g.paths, added: g.added, removed: g.removed });
  } catch (e) {
    observe('gate', { threw: (e as Error).message });
  }
}

function check(_h: DiffHistory, trace: ReadonlyArray<Observation>, owed: Owed): Verdict {
  const got = trace.find((o) => o.checkpoint === 'gate')?.value as { ok: boolean; reason: string | null; paths: string[]; added: number; removed: number; threw?: string } | undefined;
  if (!got || got.threw !== undefined) return violation('gate', `the gate threw: ${got?.threw ?? 'no result'}`, 'decides the diff', { actual: got, expected: owed });
  return (
    differs('gate', 'decides the diff', got.ok, owed.ok, owed.ok ? 'the gate refused a diff that breaks no rule and fits the limits' : 'the gate passed a diff that breaks a rule or a limit') ??
    (owed.ok ? undefined : got.reason !== null && owed.reasons.includes(got.reason as Reason) ? undefined : violation('gate', 'the refusal names a rule this diff does not break', 'names a reason that applies', { actual: got.reason, expected: owed.reasons })) ??
    differs('gate', 'reports the diff', { paths: got.paths, added: got.added, removed: got.removed }, { paths: owed.paths, added: owed.added, removed: owed.removed }, 'the gate reports other paths or line counts than the diff holds') ??
    pass
  );
}

const name = (n: string, spelling = 0): Seg => ({ name: NAMES.indexOf(n as never), spelling });
const E = (o: Partial<Entry>): Entry => ({ status: 1, oldMode: 1, newMode: 1, path: [name('docs'), name('a.md')], path2: [name('src')], added: 1, removed: 1, binary: false, lines: [0, 1], binaryPatch: false, ...o });
const D = (entries: Entry[], o: Partial<DiffHistory> = {}): DiffHistory => ({ entries, maxFiles: 5, maxLines: 40, patterns: [], ...o });

const constructed: Array<{ name: string; enters: string[]; build: (g: DiffHistory) => DiffHistory }> = [
  { name: 'a doc edit at both limits', enters: ['passed'], build: () => D([E({ added: 3, removed: 2 }), E({ path: [name('src'), name('notes.txt')], added: 0, removed: 0, lines: [4] })], { maxFiles: 2, maxLines: 5 }) },
  { name: 'one file over the file limit', enters: ['refused-files'], build: () => D([E({}), E({ path: [name('src'), name('new')] })], { maxFiles: 1 }) },
  { name: 'a rename counts both paths', enters: ['refused-files'], build: () => D([E({ status: 4, path: [name('docs'), name('a.md')], path2: [name('src'), name('a.md')] })], { maxFiles: 1 }) },
  { name: 'one line over the line limit', enters: ['refused-lines'], build: () => D([E({ added: 3, removed: 3 })], { maxLines: 5 }) },
  { name: 'binary counts no lines', enters: ['refused-binary'], build: () => D([E({ binary: true, added: 0, removed: 0 })], { maxLines: 0 }) },
  { name: 'a workflow in capitals', enters: ['refused-maintainers'], build: () => D([E({ path: [name('.github', 1), name('workflows'), name('a.md')] })]) },
  { name: 'a nested .git', enters: ['refused-git'], build: () => D([E({ path: [name('src'), name('.git', 2), name('notes.txt')] })]) },
  { name: 'a new symbolic link', enters: ['refused-symlink'], build: () => D([E({ status: 0, oldMode: 0, newMode: 3 })]) },
  { name: 'a symbolic link turned into a file', enters: ['refused-symlink'], build: () => D([E({ status: 3, oldMode: 3, newMode: 1 })]) },
  { name: 'a binary patch with text counts', enters: ['refused-binary'], build: () => D([E({ binaryPatch: true })]) },
  { name: 'a submodule removed', enters: ['refused-submodule'], build: () => D([E({ status: 2, oldMode: 4, newMode: 0 })]) },
  { name: 'a group-writable file', enters: ['refused-mode'], build: () => D([E({ newMode: 5 })]) },
  { name: 'nothing changed', enters: ['refused-empty'], build: () => D([]) },
  { name: 'a line over ten thousand characters', enters: ['refused-long'], build: () => D([E({ lines: [3] })]) },
  { name: 'a zero-width space', enters: ['refused-hidden'], build: () => D([E({ lines: [5] })]) },
  { name: 'a zero-width space written as an entity', enters: ['refused-hidden'], build: () => D([E({ lines: [8] })]) },
  { name: 'a NUL byte in an added line of a text file', enters: ['refused-binary'], build: () => D([E({ lines: [7] })]) },
  { name: 'a token-shaped string', enters: ['refused-token'], build: () => D([E({ lines: [6] })]) },
];

const swap = (t: ReadonlyArray<Observation>, f: (v: Record<string, unknown>) => Record<string, unknown>) => t.map((o) => (o.checkpoint === 'gate' ? { ...o, value: f({ ...(o.value as Record<string, unknown>) }) } : o));

oracleProperty<DiffHistory, Owed>({
  id: 'gate.diff',
  law: {
    statement:
      'For every staged diff, as git prints it with --raw -z, --numstat -z and a unified patch, the gate passes it exactly when no rule refuses it: the diff is not empty; no path is inside .git at any depth or maintainers-only (the guard\'s rules, in any case); no entry is a symbolic link or a submodule, before or after; every new mode is 000000, 100644 or 100755; no added line is longer than 10,000 characters (a refusal that says so names the limit as 10,000), binary (a NUL byte, whatever numstat says), invisible (raw, or written as an HTML entity) or token-shaped; the distinct paths, both sides of a rename counted, number at most maxFiles; and added plus removed lines, binary files counted as zero, number at most maxLines. The result reports those paths, sorted, and those two sums, and a refusal names a rule that applies.',
    authority: 'README "What it can and cannot do" (paths Gofer never changes; "The diff gate also refuses symbolic links, submodules, binary content, lines over 10,000 characters, invisible characters ... token-shaped strings"); src/tools.ts calls gate with maxLines 2000 and maxFiles 50, the limits a pull request must fit.',
    limits: 'Paths are plain ASCII names from the guard vocabulary, without links. The remote-resource rule (an address outside the link allowlist next to markup that loads resources) is not covered, so added lines carry no markup or addresses. Hidden characters are a zero-width space only, and tokens one GitHub token shape. The patch has one hunk per file, and numstat and the patch are generated independently, as the gate reads them independently.',
  },
  owns: ['src/gate.ts#gate'],
  histories: {
    arbitrary,
    runs: 300,
    fixedSeeds: [20261203],
    bases: 1,
    states: ['passed', 'refused-files', 'refused-lines', 'refused-binary', 'refused-maintainers', 'refused-git', 'refused-symlink', 'refused-submodule', 'refused-mode', 'refused-empty', 'refused-long', 'refused-hidden', 'refused-token'],
    constructed,
  },
  model,
  driver: drive,
  check,
  reached: (_p, _t, owed) => (owed.ok ? ['passed'] : owed.reasons.map((r) => `refused-${r}`)),
  calibrations: [
    { name: 'the file limit lets one more through', law: 'decides the diff', history: { constructed: 'one file over the file limit' }, corrupt: (t) => swap(t, (v) => ({ ...v, ok: true, reason: null })) },
    { name: 'a binary file counts its dashes', law: 'reports the diff', history: { constructed: 'binary counts no lines' }, corrupt: (t) => swap(t, (v) => ({ ...v, added: 1 })) },
    { name: 'a nested .git is refused as a symbolic link', law: 'names a reason that applies', history: { constructed: 'a nested .git' }, corrupt: (t) => swap(t, (v) => ({ ...v, reason: 'symlink' })) },
  ],
});
