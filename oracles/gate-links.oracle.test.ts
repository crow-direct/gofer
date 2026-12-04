import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import fc from 'fast-check';
import { gate } from '../src/gate.ts';

type Loads = 'yes' | 'no' | 'link';
const MARKUPS: ReadonlyArray<{ text: string; loads: Loads }> = [
  { text: 'see ADDR for details', loads: 'no' },
  { text: '[docs](ADDR)', loads: 'no' },
  { text: '![chart](ADDR)', loads: 'yes' },
  { text: '<img src="ADDR">', loads: 'yes' },
  { text: '<img alt="a>b" srcset="ADDR 1x">', loads: 'yes' },
  { text: '<p style="background:url(ADDR)">', loads: 'yes' },
  { text: '<video poster="ADDR">', loads: 'yes' },
  { text: '<a href="ADDR">x</a>', loads: 'link' },
  { text: '[r]: ADDR', loads: 'no' },
  { text: 'Chart: ![x][r]', loads: 'yes' },
  { text: '<div>ADDR</div>', loads: 'no' },
];

interface Address { text: string; scheme: string | null; user: boolean; port: boolean; host: string | null; linkHost: string | null }
const A = (text: string, scheme: string | null, host: string | null, o: Partial<Address> = {}): Address => ({ text, scheme, user: false, port: false, host, linkHost: scheme === 'https' || scheme === 'http' ? host : null, ...o });
const ADDRESSES: ReadonlyArray<Address | null> = [
  null,
  A('https://github.com/a/b.png', 'https', 'github.com'),
  A('https://raw.github.com/x.png', 'https', 'raw.github.com'),
  A('https://evil.example/p.png?d=abc', 'https', 'evil.example'),
  A('HTTPS://EVIL.EXAMPLE/P.PNG', 'https', 'evil.example'),
  A('http://github.com/x.png', 'http', 'github.com'),
  A('https://user@github.com/x.png', 'https', 'github.com', { user: true }),
  A('https://github.com@evil.example/x.png', 'https', 'evil.example', { user: true }),
  A('https://github.com:8443/x.png', 'https', 'github.com', { port: true }),
  A('https://github.com.evil.example/x.png', 'https', 'github.com.evil.example'),
  A('https://notgithub.com/x.png', 'https', 'notgithub.com'),
  A('//evil.example/p.png', 'relative', 'evil.example'),
  A('\\\\evil.example\\share\\p.png', 'unc', 'evil.example'),
  A('ftp://evil.example/x.png', 'ftp', 'evil.example'),
  A('https&#58;//evil.example/p.png', 'https', 'evil.example'),
  A('https&colon;&sol;&sol;evil.example/x.png', 'https', 'evil.example'),
  A('&#104;ttps://github.com/x.png', 'https', 'github.com'),
  A('https&#00000058;//evil.example/p.png', 'https', 'evil.example'),
  A('https://%zz/x.png', 'https', null, { linkHost: '(unreadable link)' }),
  A('docs/relative.png', null, null),
];
const ALLOWLISTS = [['github.com'], ['github.com', 'evil.example'], []] as const;
const SIDES = ['+', '-', ' '] as const;

interface Line { side: number; markup: number; addr: number; tail: number }
interface LinksHistory { files: Line[][]; allow: number }

const lineArb: fc.Arbitrary<Line> = fc.record({
  side: fc.nat({ max: SIDES.length - 1 }),
  markup: fc.nat({ max: MARKUPS.length - 1 }),
  addr: fc.nat({ max: ADDRESSES.length - 1 }),
  tail: fc.oneof({ weight: 3, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.nat({ max: ADDRESSES.length - 1 }) }),
});
const arbitrary: fc.Arbitrary<LinksHistory> = fc.record({ files: fc.array(fc.array(lineArb, { minLength: 1, maxLength: 4 }), { minLength: 1, maxLength: 2 }), allow: fc.nat({ max: ALLOWLISTS.length - 1 }) });

const rendered = (l: Line): Address[] => [MARKUPS[l.markup]!.text.includes('ADDR') ? ADDRESSES[l.addr] : null, ADDRESSES[l.tail]].filter((a): a is Address => a != null);

function lineText(l: Line): string {
  const a = ADDRESSES[l.addr];
  const t = ADDRESSES[l.tail];
  return `${SIDES[l.side]}${MARKUPS[l.markup]!.text.replace('ADDR', a ? a.text : '')}${t ? ` and ${t.text}` : ''}`;
}

function render(h: LinksHistory): { raw: string; numstat: string; patch: string } {
  let raw = '';
  let numstat = '';
  let patch = '';
  h.files.forEach((lines, i) => {
    const p = `docs/a${i}.md`;
    raw += `:100644 100644 1111111 2222222 M\0${p}\0`;
    numstat += `${lines.filter((l) => l.side === 0).length}\t${lines.filter((l) => l.side === 1).length}\t${p}\0`;
    patch += `diff --git a/${p} b/${p}\nindex 1111111..2222222 100644\n--- a/${p}\n+++ b/${p}\n@@ -1,4 +1,4 @@\n${lines.map(lineText).join('\n')}\n`;
  });
  return { raw, numstat, patch };
}

interface Owed { remote: 'must' | 'may' | 'no'; newHosts: string[] }

function insideAllowlist(a: Address, allow: readonly string[]): boolean {
  if ((a.scheme !== 'https' && a.scheme !== 'relative') || a.user || a.port || a.host === null) return false;
  return allow.some((d) => a.host === d || a.host!.endsWith(`.${d}`));
}

function model(h: LinksHistory): Owed {
  const allow = ALLOWLISTS[h.allow]!;
  const lines = h.files.flat();
  const added = lines.filter((l) => SIDES[l.side] === '+');
  const removed = lines.filter((l) => SIDES[l.side] === '-');
  const addrs = (ls: Line[]) => ls.flatMap(rendered);
  const outside = addrs(added).some((a) => a.scheme !== null && !insideAllowlist(a, allow));
  const loads = added.map((l) => MARKUPS[l.markup]!.loads);
  const remote = !outside ? 'no' : loads.includes('yes') ? 'must' : loads.includes('link') ? 'may' : 'no';
  const before = new Set(addrs(removed).map((a) => a.linkHost));
  const newHosts = [...new Set(addrs(added).map((a) => a.linkHost).filter((x): x is string => x !== null && !before.has(x)))].sort();
  return { remote, newHosts };
}

function drive(h: LinksHistory, observe: (c: string, v: unknown) => void): void {
  try {
    const g = gate({ ...render(h), maintainers: [], linkAllowlist: [...ALLOWLISTS[h.allow]!], limits: { maxFiles: 50, maxLines: 2000 } });
    const reason = g.refusal === undefined ? null : /remote image, embed or address from outside the link allowlist/.test(g.refusal) ? 'remote' : `other: ${g.refusal}`;
    observe('gate', { ok: g.ok, reason, newHosts: g.newHosts });
  } catch (e) {
    observe('gate', { threw: (e as Error).message });
  }
}

function check(_h: LinksHistory, trace: ReadonlyArray<Observation>, owed: Owed): Verdict {
  const got = trace.find((o) => o.checkpoint === 'gate')?.value as { ok: boolean; reason: string | null; newHosts: string[]; threw?: string } | undefined;
  if (!got || got.threw !== undefined) return violation('gate', `the gate threw: ${got?.threw ?? 'no result'}`, 'refuses remote resources', { actual: got, expected: owed });
  const refusedRemote = !got.ok && got.reason === 'remote';
  if (owed.remote === 'must' && !refusedRemote) return violation('gate', 'the gate let through an address outside the allowlist in a change that adds markup a renderer loads', 'refuses remote resources', { actual: got, expected: owed });
  if (owed.remote === 'no' && !got.ok) return violation('gate', 'the gate refused a change whose added addresses are all inside the allowlist, or that adds no markup that loads', 'refuses remote resources', { actual: got, expected: owed });
  if (owed.remote === 'may' && !got.ok && !refusedRemote) return violation('gate', 'the gate refused a link for a reason that does not apply', 'refuses remote resources', { actual: got, expected: owed });
  return differs('gate', 'reports new link hosts', got.newHosts, owed.newHosts, 'the gate reports other new link hosts than the added lines hold and the removed lines did not') ?? pass;
}

const L = (o: Partial<Line>): Line => ({ side: 0, markup: 2, addr: 3, tail: 0, ...o });
const D = (files: Line[][], allow = 0): LinksHistory => ({ files, allow });

const constructed: Array<{ name: string; enters: string[]; build: (g: LinksHistory) => LinksHistory }> = [
  { name: 'an image from outside the allowlist', enters: ['refused-remote'], build: () => D([[L({})]]) },
  { name: 'an image from github.com', enters: ['passed', 'new-host'], build: () => D([[L({ addr: 1 })]]) },
  { name: 'a reference-style image defined on another line', enters: ['refused-remote'], build: () => D([[L({ markup: 9, addr: 0 }), L({ markup: 8, addr: 3 })]]) },
  { name: 'an entity-encoded scheme in an image', enters: ['refused-remote'], build: () => D([[L({ markup: 3, addr: 14 })]]) },
  { name: 'an eight-digit numeric entity in an image', enters: ['refused-remote'], build: () => D([[L({ markup: 3, addr: 17 })]]) },
  { name: 'a protocol-relative srcset', enters: ['refused-remote'], build: () => D([[L({ markup: 4, addr: 11 })]]) },
  { name: 'a UNC path in a CSS url', enters: ['refused-remote'], build: () => D([[L({ markup: 5, addr: 12 })]]) },
  { name: 'github.com as the user part', enters: ['refused-remote'], build: () => D([[L({ markup: 6, addr: 7 })]]) },
  { name: 'an image over plain http from github.com', enters: ['refused-remote'], build: () => D([[L({ addr: 5 })]]) },
  { name: 'an outside address in plain text', enters: ['passed', 'new-host'], build: () => D([[L({ markup: 0, addr: 3 })]]) },
  { name: 'an outside image the removed lines already held', enters: ['refused-remote', 'old-host'], build: () => D([[L({ side: 1 }), L({})]]) },
  { name: 'a removed host in another file', enters: ['passed', 'old-host'], build: () => D([[L({ markup: 0, addr: 3 })], [L({ side: 1, markup: 0, addr: 4 })]]) },
  { name: 'an image in a context line', enters: ['passed'], build: () => D([[L({ side: 2 })]]) },
  { name: 'an outside image when the allowlist names it', enters: ['passed', 'new-host'], build: () => D([[L({})]], 1) },
  { name: 'an unreadable link', enters: ['refused-remote', 'new-host'], build: () => D([[L({ markup: 3, addr: 18 })]]) },
  { name: 'a link to an outside address', enters: ['link-only'], build: () => D([[L({ markup: 7 })]]) },
];

function reach(h: LinksHistory, owed: Owed): string[] {
  const s = new Set<string>();
  s.add(owed.remote === 'must' ? 'refused-remote' : owed.remote === 'may' ? 'link-only' : 'passed');
  if (owed.newHosts.length) s.add('new-host');
  const removed = h.files.flat().filter((l) => l.side === 1).flatMap(rendered).some((a) => a.linkHost);
  const added = h.files.flat().filter((l) => l.side === 0).flatMap(rendered).some((a) => a.linkHost);
  if (removed && added) s.add('old-host');
  return [...s];
}

const swap = (t: ReadonlyArray<Observation>, f: (v: Record<string, unknown>) => Record<string, unknown>) => t.map((o) => (o.checkpoint === 'gate' ? { ...o, value: f({ ...(o.value as Record<string, unknown>) }) } : o));

oracleProperty<LinksHistory, Owed>({
  id: 'gate.remote-resources-and-new-hosts',
  law: {
    statement:
      'For every staged diff of ordinary text files, after HTML entities are decoded: when the added lines hold an address outside the link allowlist (any absolute URL, a protocol-relative //host or a \\\\host share; inside the allowlist means https, or // which a page served over https resolves to https, to an allowlisted host or its subdomain, with no user, password or port) and the added lines anywhere in the change hold markup a renderer loads (an image, an src, srcset, poster or style attribute, a CSS url()), the gate refuses the change for that reason; with no such address or no such markup it passes. A link (<a href>) alone may be refused or passed. Whatever it decides, it reports as new link hosts the lowercase hosts of the http and https addresses in the added lines that no removed line holds, sorted, with "(unreadable link)" for an address it cannot parse.',
    authority: 'README "The diff gate also refuses ... any new address outside the link allowlist in a change that adds markup a renderer would load"; test/redteam.test.ts "attack: remote images and secrets past the diff gate" and "attack 2: remote images past the fixed gate" (reference-style images, srcset, entity-encoded schemes, eight-digit numeric entities, a > inside an earlier attribute); test/units.test.ts scrubLinks("http://github.com/") is removed, so plain http is outside the allowlist; src/tools.ts prBody "New link hosts in the diff"; test/units.test.ts prBody. The user, password and port rule restates src/say.ts allowedUrl; no written source names it.',
    limits: 'Addresses and markup come from fixed lists, one markup and at most two addresses per line, in one hunk per file. Header lines carry ordinary paths, so a header line counted as an added line changes nothing here. Whether a link alone should be refused is not written down, so the law allows both.',
  },
  owns: ['src/gate.ts#gate'],
  histories: { arbitrary, runs: 300, fixedSeeds: [20261203], bases: 1, states: ['passed', 'refused-remote', 'new-host', 'old-host', 'link-only'], constructed },
  model,
  driver: drive,
  check,
  reached: (h, _t, owed) => reach(h, owed),
  calibrations: [
    { name: 'an entity-encoded image passes', law: 'refuses remote resources', history: { constructed: 'an entity-encoded scheme in an image' }, corrupt: (t) => swap(t, (v) => ({ ...v, ok: true, reason: null })) },
    { name: 'a host the removed lines held counts as new', law: 'reports new link hosts', history: { constructed: 'a removed host in another file' }, corrupt: (t) => swap(t, (v) => ({ ...v, newHosts: ['evil.example'] })) },
    { name: 'plain text with an outside address is refused', law: 'refuses remote resources', history: { constructed: 'an outside address in plain text' }, corrupt: (t) => swap(t, (v) => ({ ...v, ok: false, reason: 'remote' })) },
  ],
});
