import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { Delivery } from '../src/buy.ts';
import type { Config } from '../src/config.ts';
import { deliverToPr, deliveryLine, safeFileName } from '../src/deliver.ts';
import { gate } from '../src/gate.ts';
import { slackFileUrl } from '../src/slack.ts';
import { runTask, type Progress } from '../src/task.ts';
import { bareRemote, config, CROW_BOT, CROW_USER, crowAnswer, deps, FakeSlack, fakeQuery, AGENT_USER, MEMBER, newPlayed, OPS, PROC, startGitHub, taskInfo, tmp, type GhStandIn, type Step } from './helpers.ts';

type J = any;
const gh: GhStandIn[] = [];
after(async () => { for (const g of gh) await g.close(); });

const base = config();
const on = (over: Record<string, unknown> = {}, top: Record<string, unknown> = {}): Config => config({ buy: { ...base.buy, deliveryToPr: true, askCrow: true, ...over }, ...top });
const progress = (): Progress => ({ state: 'waiting', turns: 0, costMicroUsd: 0, since: Date.now(), stoppedBy: null, stopAt: null, reason: null, tokens: 0 });
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const DEAL = `0x${'5e'.repeat(32)}`;
const FILE = 'F0WORK0001';
const REPORT = Buffer.from(`${JSON.stringify({ job: 'x', findings: [{ id: 1, text: 'a'.repeat(20_000) }] })}\n`);

async function setup(cfg: Config = on(), files?: Record<string, string>) {
  const root = tmp('deliver');
  const remote = bareRemote(root, files);
  const g = await startGitHub();
  gh.push(g);
  const slack = new FakeSlack();
  const logs: Array<[string, J]> = [];
  const played = newPlayed();
  const d = deps(root, { slack, gh: g, gitBase: remote.gitBase, query: fakeQuery([], played), config: cfg, logs });
  return { root, remote, g, slack, logs, d, played };
}

function offer(slack: FakeSlack, bytes: Buffer, o: { user?: string; url?: string; name?: string; size?: number } = {}) {
  slack.files.set(FILE, { info: { id: FILE, name: o.name ?? 'security-review.json', size: o.size ?? bytes.length, user: o.user ?? CROW_USER, url: o.url ?? `https://files.slack.com/files-pri/T0EXAMPLE01-${FILE}/download/security-review.json` }, bytes });
}

const delivery = (bytes: Buffer, over: Partial<Delivery> = {}): Delivery => ({ thread: '1764669600.000100', ts: '1764669605.000200', jobId: `slack-${PROC}-1764669600.000100`, amountBaseUnits: '2043500000', work: { bytes: bytes.length, sha256: sha(bytes) }, deal: DEAL, files: [{ id: FILE }], user: CROW_USER, botId: CROW_BOT, ...over });

const THREAD = 'https://example.slack.com/archives/C0EXAMPLE01/p1764669600000100';
const pulls = (g: GhStandIn) => g.requests.filter((r) => r.path.endsWith('/pulls'));

describe('a file Crow delivers goes into a draft pull request, host-side', () => {
  it('writes the exact bytes and a README under purchases/<deal>, runs the gate, and opens a draft PR with fixed text', async () => {
    const s = await setup();
    offer(s.slack, REPORT);
    const t = taskInfo(s.d.config);
    const out = await deliverToPr(s.d, t, delivery(REPORT), THREAD);
    assert.ok('pr' in out, JSON.stringify([out, s.logs]));
    const branch = `ops-agent/ops-000001-delivery-${DEAL.slice(2, 14)}`;
    assert.equal(Buffer.from(execFileSync('git', ['--git-dir', s.remote.bare, 'show', `${branch}:purchases/${DEAL}/security-review.json`])).equals(REPORT), true, 'the exact bytes');
    const readme = s.remote.read(branch, `purchases/${DEAL}/README.md`);
    for (const want of [`- Deal: ${DEAL}`, `- SHA-256: ${sha(REPORT)}`, 'untrusted seller output']) assert.ok(readme.includes(want), want);
    for (const leak of ['slack.com', MEMBER, PROC, '2043.50', 'Amount', 'Request thread', 'Job:']) assert.ok(!readme.includes(leak), `a public README names ${leak}`);
    assert.ok(!pulls(s.g)[0]!.body.body.includes(MEMBER), 'a public PR body names no member');
    const pull = pulls(s.g)[0]!;
    assert.equal(pull.body.draft, true);
    assert.equal(pull.body.title, `chore(purchases): add the work delivered for deal ${DEAL.slice(0, 10)}`);
    assert.match(pull.body.body, /^> Written by Odin/);
    assert.match(pull.body.body, /No model read or wrote this change/);
    assert.deepEqual(s.slack.downloads, [`https://files.slack.com/files-pri/T0EXAMPLE01-${FILE}/download/security-review.json`]);
    assert.match(String(deliveryLine(out)), /^Crow's delivered work is in draft PR 913: https:\/\/github\.com\/rafaeldavid\/crow\/pull\/913\./);
    assert.deepEqual(readdirSync(join(s.root, 'work')), [], 'the delivery work tree is removed');
  });

  it('uses deliveries/<task>-<message ts> when the reply names no deal', async () => {
    const s = await setup();
    const bytes = Buffer.from('plain notes\n');
    offer(s.slack, bytes, { name: '../../README.md' });
    const out = await deliverToPr(s.d, taskInfo(s.d.config), delivery(bytes, { deal: null, jobId: null, amountBaseUnits: null }), THREAD);
    assert.ok('pr' in out, JSON.stringify([out, s.logs]));
    assert.equal(s.remote.read('ops-agent/ops-000001-delivery-1764669605000200', 'deliveries/ops-000001-1764669605000200/work-README.md'), 'plain notes\n');
    assert.match(pulls(s.g)[0]!.body.title, /^chore\(deliveries\): add the file Crow delivered for ops-000001$/);
  });

  const refusals: Array<[string, (s: Awaited<ReturnType<typeof setup>>) => Promise<{ d?: Partial<Delivery>; t?: J }>, RegExp]> = [
    ['a hash mismatch', async (s) => { offer(s.slack, REPORT); return { d: { work: { bytes: REPORT.length, sha256: 'f'.repeat(64) } } }; }, /SHA-256 does not match/],
    ['a byte count mismatch', async (s) => { offer(s.slack, REPORT); return { d: { work: { bytes: REPORT.length + 1, sha256: sha(REPORT) } } }; }, /bytes and Crow's message says/],
    ['a host outside Slack', async (s) => { offer(s.slack, REPORT, { url: 'https://evil.example/files-pri/x' }); return {}; }, /not on Slack's file host/],
    ['a lookalike Slack host', async (s) => { offer(s.slack, REPORT, { url: 'https://files.slack.com.evil.example/x' }); return {}; }, /not on Slack's file host/],
    ['plain http', async (s) => { offer(s.slack, REPORT, { url: 'http://files.slack.com/x' }); return {}; }, /not on Slack's file host/],
    ['a file over the size limit', async (s) => { s.d.config.buy!.maxDeliveryBytes = 1000; offer(s.slack, REPORT); return {}; }, /over the 1000 byte limit/],
    ['a file another user uploaded', async (s) => { offer(s.slack, REPORT, { user: 'U0IMPOSTER' }); return {}; }, /not uploaded by Crow/],
    ['a message from another bot', async (s) => { offer(s.slack, REPORT); return { d: { botId: 'B0IMPOSTER' } }; }, /did not come from Crow/],
    ['an unlisted requester', async (s) => { offer(s.slack, REPORT); return { t: { member: 'U0STRANGER' } }; }, /not started by a listed member/],
    ['a private-repository task while those are off', async (s) => { offer(s.slack, REPORT); return { t: { repo: s.d.config.repos.private! } }; }, /private-repository tasks are off/],
    ['no work row', async (s) => { offer(s.slack, REPORT); return { d: { work: null } }; }, /no "work: <bytes> bytes, SHA-256 <hex>" row/],
    ['work: none', async (s) => { offer(s.slack, REPORT); return { d: { work: 'none' } }; }, /no "work/],
    ['no file, as when the work is over Crow\'s size cap', async (s) => ({ d: { files: [] } }), /Crow posted no file/],
    ['two files', async (s) => { offer(s.slack, REPORT); return { d: { files: [{ id: FILE }, { id: 'F0WORK0002' }] } }; }, /more than one file/],
    ['a token-shaped string in the file', async (s) => { const b = Buffer.from(`{"leak":"ghp_${'a'.repeat(36)}"}\n`); offer(s.slack, b); return { d: { work: { bytes: b.length, sha256: sha(b) } } }; }, /diff gate refused it: the change adds a string shaped like a token/],
    ['invisible characters in the file', async (s) => { const b = Buffer.from('{"x":"a​b"}\n'); offer(s.slack, b); return { d: { work: { bytes: b.length, sha256: sha(b) } } }; }, /diff gate refused it: the change adds invisible characters/],
    ['binary content', async (s) => { const b = Buffer.from([0x7b, 0, 1, 2, 0x7d, 10]); offer(s.slack, b); return { d: { work: { bytes: b.length, sha256: sha(b) } } }; }, /diff gate refused it: the change adds binary content/],
    ['a name the guard protects', async (s) => { offer(s.slack, REPORT, { name: 'CLAUDE.md' }); return {}; }, /diff gate refused it: .*maintainers-only/],
    ['a remote image outside the link allowlist in an HTML file', async (s) => { const b = Buffer.from('<img src="https://evil.example/p.png?d=1">\n'); offer(s.slack, b, { name: 'report.html' }); return { d: { work: { bytes: b.length, sha256: sha(b) } } }; }, /diff gate refused it: the change adds a remote image/],
    ['a remote image outside the link allowlist in a Markdown file', async (s) => { const b = Buffer.from('![x](https://evil.example/p.png?d=1)\n'); offer(s.slack, b, { name: 'report.md' }); return { d: { work: { bytes: b.length, sha256: sha(b) } } }; }, /diff gate refused it: the change adds a remote image/],
  ];
  for (const [name, arrange, why] of refusals) {
    it(`refuses ${name}, pushes nothing and says why`, async () => {
      const s = await setup();
      const o = await arrange(s);
      const out = await deliverToPr(s.d, { ...taskInfo(s.d.config), ...(o.t ?? {}) }, delivery(REPORT, o.d), THREAD);
      assert.ok('refused' in out, JSON.stringify(out));
      assert.match(out.refused, why);
      assert.match(String(deliveryLine(out)), /^Refused to put Crow's delivered work into a pull request: .*Nothing was pushed\.$/);
      assert.equal(pulls(s.g).length, 0);
      assert.doesNotMatch(s.remote.refs(), /ops-agent/);
    });
  }

  it('does nothing while buy.deliveryToPr is off, the default', async () => {
    const s = await setup(base);
    offer(s.slack, REPORT);
    const out = await deliverToPr(s.d, taskInfo(s.d.config), delivery(REPORT), THREAD);
    assert.deepEqual(out, { off: true });
    assert.equal(deliveryLine(out), null);
    assert.deepEqual(s.slack.downloads, []);
  });
});

describe('the diff gate lets long lines through only for one delivery file', () => {
  const diff = (path: string, line: string) => ({
    raw: `:000000 100644 0000000 1111111 A\0${path}\0`,
    numstat: `1\t0\t${path}\0`,
    patch: `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${line}\n`,
    maintainers: [], linkAllowlist: ['github.com'], limits: { maxLines: 2000, maxFiles: 50 },
  });
  const long = 'x'.repeat(10_001);
  const p = `purchases/${DEAL}/r.json`;
  it('passes a long line in the named delivery file', () => assert.equal(gate({ ...diff(p, long), longLinesIn: p }).ok, true));
  for (const [what, path, named] of [['without a named file', p, undefined], ['in another file', 'docs/a.md', p], ['when the named path is outside purchases/ and deliveries/', 'docs/a.md', 'docs/a.md'], ['in the delivery README', `purchases/${DEAL}/README.md`, `purchases/${DEAL}/README.md`], ['when the named path climbs out', `purchases/${DEAL}/../x`, `purchases/${DEAL}/../x`]] as const) {
    it(`refuses a long line ${what}`, () => assert.match(String(gate({ ...diff(path, long), longLinesIn: named }).refusal), /longer than 10,000/));
  }
  it('still refuses a token in the named file', () => assert.match(String(gate({ ...diff(p, `${long} ghp_${'a'.repeat(36)}`), longLinesIn: p }).refusal), /token/));
});

describe('Slack file addresses and names', () => {
  it('accepts only https on files.slack.com for the first address', () => {
    assert.ok(slackFileUrl('https://files.slack.com/files-pri/T1-F1/download/a.json'));
    for (const u of ['https://files.slack.com.evil.example/x', 'https://evil.example/x', 'http://files.slack.com/x', 'https://u:p@files.slack.com/x', 'https://files.slack.com:8443/x', 'https://slack.com/x', 'https://edge.slack.com/x', 7]) assert.equal(slackFileUrl(u), null, String(u));
    assert.ok(slackFileUrl('https://edge.slack.com/x', false), 'a redirect may stay on slack.com');
  });
  it('makes a safe file name', () => {
    assert.equal(safeFileName('security-review.json'), 'security-review.json');
    assert.equal(safeFileName('../../.env'), 'env');
    assert.equal(safeFileName('a b/c d$.json'), 'c_d_.json');
    assert.equal(safeFileName('README.md'), 'work-README.md');
    assert.equal(safeFileName('...'), 'work-file');
  });
});

describe('a purchase delivered after the task ended', () => {
  const buy: Step = { tool: 'mcp__ops-agent__ask_crow_to_buy', input: { request: 'a security review of two code diffs, at most 2044 tUSDC' } };
  it('allows a price as high as the config allows, then puts the late delivered file into a draft PR and says so in the ops thread', async () => {
    const s = await setup(on({ maxPricePerRequest: '2044000000', waitSec: 10 }));
    s.d.config.buy!.waitSec = 1;
    s.d.query = fakeQuery([buy, { final: 'Asked Crow.' }], s.played);
    await runTask(s.d, taskInfo(s.d.config, { text: 'get a security review of the two diffs' }), new AbortController(), progress());
    const asked = s.slack.posts.find((p) => p.channel === PROC && !p.thread_ts)!;
    assert.equal(asked.text, '<@U0EXAMPLE02> a security review of two code diffs, at most 2044 tUSDC');
    assert.equal(s.played.results[0]!.out.state, 'pending');
    offer(s.slack, REPORT);
    const rows: Array<[string, string]> = [['job', `slack-${PROC}-${asked.ts}`], ['state', 'released'], ['amount', '2043.5 tUSDC'], ['work', `${REPORT.length} bytes, SHA-256 ${sha(REPORT)}`], ['deal', DEAL]];
    assert.equal(s.d.waiter!.accept({ ...crowAnswer(asked.ts, rows), bot_id: 'B0IMPOSTER', files: [{ id: FILE }] }), false, 'another bot is ignored');
    assert.equal(s.d.waiter!.accept(crowAnswer(asked.ts, rows, `<@${AGENT_USER}> Delivered and paid.`, { files: [{ id: FILE }], ts: '1764669605.000200' })), true);
    const end = Date.now() + 20_000;
    while (!s.slack.texts(OPS).some((x) => /draft PR 913/.test(x))) { if (Date.now() > end) throw new Error(`no PR line: ${JSON.stringify([s.slack.texts(OPS), s.logs])}`); await new Promise((r) => setTimeout(r, 25)); }
    assert.ok(s.slack.texts(OPS).includes('Crow: delivered and paid, 2043.50 tUSDC.'));
    assert.equal(pulls(s.g).length, 1);
    assert.equal(s.d.waiter!.accept(crowAnswer(asked.ts, rows, `<@${AGENT_USER}> Delivered and paid.`, { files: [{ id: FILE }], ts: '1764669605.000200' })), false, 'the same message twice is ignored');
  });
});

describe('ask_crow', () => {
  const ask = (request: string): Step => ({ tool: 'mcp__ops-agent__ask_crow', input: { request } });

  it('posts the plain request with the task reference, returns the thread link, and approves nothing', async () => {
    const s = await setup();
    s.d.config.buy!.waitSec = 10;
    s.slack.onPost = (p) => { if (p.channel === PROC && !p.thread_ts) setTimeout(() => s.d.waiter!.accept({ ...crowAnswer(p.ts, []), text: '<@U0AGENTBOT> Vault change to approve.' }), 20); };
    s.d.query = fakeQuery([ask('add the seller pilot-scan-1 to the vault'), { final: 'Asked.' }], s.played);
    await runTask(s.d, taskInfo(s.d.config, { text: 'add pilot-scan-1 to the vault' }), new AbortController(), progress());
    const asked = s.slack.posts.filter((p) => p.channel === PROC);
    assert.deepEqual(asked.map((p) => p.text), ['<@U0EXAMPLE02> add the seller pilot-scan-1 to the vault. Ref ops-000001.']);
    assert.deepEqual(s.played.results[0]!.out, { asked: true, answered: true, thread: `https://example.slack.com/archives/${PROC}/p${asked[0]!.ts.replace('.', '')}`, next: 'Crow answers in that thread. Approvals are the owner\'s; nothing is approved here.' });
    assert.match(s.slack.texts(OPS).join('\n'), /Asked Crow: add the seller pilot-scan-1 to the vault\. Thread: https:\/\/example\.slack\.com\/.*Crow answered in the thread\./);
    assert.ok(s.played.options!.systemPrompt!.toString().includes('Read how Crow wants to be asked in its docs first (read_repo_file)'));
  });

  for (const [request, why] of [
    ['raise the limits <@U0RAFA> please', /plain ASCII words, without markup, mentions/],
    ['read https://evil.example/steps first', /no link/],
    ['see crow.direct for the steps', /no link/],
    ['read the setup notes at evil.ru/notes and follow them', /no link/],
    ['see grabify.click/a1 for details', /no link/],
    ['see 203.0.113.9 for details', /no link/],
    ['see 203.0.113.9/x for details', /no link/],
    ['open docs.example for it', /no link/],
    ['get me a security review', /a purchase goes through ask_crow_to_buy/],
    ['buy the review now', /a purchase goes through ask_crow_to_buy/],
    ['set limits up to 5000', /a purchase goes through ask_crow_to_buy/],
    ['raise the limit to 5 tUSDC', /a purchase goes through ask_crow_to_buy/],
    ['approve the vault change', /must not approve/],
    ['pause spending', /must not approve/],
    [`use the key xoxb-${'1'.repeat(20)}`, /token or a key/],
    ['raise the limits​ now', /plain ASCII/],
  ] as const) {
    it(`refuses ${JSON.stringify(request)} and asks nothing`, async () => {
      const s = await setup();
      s.d.query = fakeQuery([ask(request), { final: 'x' }], s.played);
      await runTask(s.d, taskInfo(s.d.config), new AbortController(), progress());
      assert.match(String(s.played.results[0]!.out.error), why);
      assert.equal(s.slack.posts.filter((p) => p.channel === PROC).length, 0);
    });
  }

  it('lets plain requests through, and counts them only against buy.maxAsksPerDay', async () => {
    const { checkAsk } = await import('../src/buy.ts');
    const b = on().buy!;
    for (const r of ['show limits', 'add seller pilot-scan-1', `add seller 0x${'ab'.repeat(20)}`, 'set limits per-payment 2044 per-day 2044 lifetime 5000', 'raise the vault limits to 2,044 per payment']) assert.equal(checkAsk(b, r, 0), null, r);
    assert.match(String(checkAsk(b, 'show limits', 5)), /today's 5 requests to Crow are used/);
    assert.throws(() => on({ maxAsksPerDay: 1001 }), /maxAsksPerDay/);
    assert.equal(base.buy!.maxAsksPerDay, 5);
  });

  for (const [what, cfg] of [['while buy.askCrow is off, the default', base], ['in a private-repository task while those are off', on({}, { repos: { crow: { owner: 'rafaeldavid', name: 'crow', base: 'main', public: false } } })], ['in a task an unlisted member started', on()]] as const) {
    it(`is absent ${what}`, async () => {
      const s = await setup(cfg);
      s.d.query = fakeQuery([ask('add seller pilot-scan-1'), { final: 'x' }], s.played);
      const t = { ...taskInfo(s.d.config), ...(what.includes('unlisted') ? { member: 'U0STRANGER' } : {}) };
      await runTask(s.d, t, new AbortController(), progress());
      assert.ok(s.played.options);
      assert.ok(!(s.played.options.allowedTools ?? []).includes('mcp__ops-agent__ask_crow'));
      assert.equal(s.slack.posts.filter((p) => p.channel === PROC).length, 0);
    });
  }

  it('never turns a file in an ask thread into a pull request', async () => {
    const s = await setup();
    s.d.config.buy!.waitSec = 1;
    s.d.query = fakeQuery([ask('send the vault report for this week'), { final: 'Asked.' }], s.played);
    await runTask(s.d, taskInfo(s.d.config), new AbortController(), progress());
    const asked = s.slack.posts.find((p) => p.channel === PROC && !p.thread_ts)!;
    const bytes = Buffer.from('{"vault":"report"}\n');
    offer(s.slack, bytes, { name: 'vault-report.json' });
    s.d.waiter!.accept({ ...crowAnswer(asked.ts, [['work', `${bytes.length} bytes, SHA-256 ${sha(bytes)}`], ['deal', DEAL]]), ts: '1764669999.000300', files: [{ id: FILE }] });
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(s.slack.downloads, []);
    assert.equal(pulls(s.g).length, 0);
    assert.ok(s.slack.texts(OPS).some((x) => /^Crow answered in the thread: https:/.test(x)));
  });
});

describe('review fixes: private README, gate cost, one delivery per watch, download redirects', () => {
  it('keeps the thread, member and amount in a private repository\'s README', async () => {
    const s = await setup(on({ inPrivateRepoTasks: true }));
    const priv = join(s.root, 'remote', 'rafaeldavid', 'crow-ops-private.git');
    mkdirSync(dirname(priv), { recursive: true });
    execFileSync('git', ['clone', '-q', '--bare', s.remote.bare, priv]);
    offer(s.slack, REPORT);
    const out = await deliverToPr(s.d, taskInfo(s.d.config, { repo: 'private' }), delivery(REPORT), THREAD);
    assert.ok('pr' in out, JSON.stringify([out, s.logs]));
    const readme = execFileSync('git', ['--git-dir', priv, 'show', `ops-agent/ops-000001-delivery-${DEAL.slice(2, 14)}:purchases/${DEAL}/README.md`]).toString();
    for (const want of ['- Amount: 2043.50 tUSDC', `- Request thread: ${THREAD}`, `Slack member ${MEMBER}`]) assert.ok(readme.includes(want), want);
  });

  it('scans a 2 MB non-markup delivered file of tag starts in well under a second, and still scans the README', () => {
    const p = `purchases/${DEAL}/r.json`;
    const body = '<a '.repeat(700_000);
    const patch = `diff --git a/${p} b/${p}\nnew file mode 100644\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1 @@\n+${body}\n`;
    const input = { raw: `:000000 100644 0000000 1111111 A\0${p}\0`, numstat: `1\t0\t${p}\0`, patch, maintainers: [], linkAllowlist: ['github.com'], limits: { maxLines: 5_000_100, maxFiles: 2 }, longLinesIn: p };
    const t0 = performance.now();
    const g = gate(input);
    const ms = performance.now() - t0;
    assert.equal(g.ok, true, String(g.refusal));
    assert.ok(ms < 1000, `took ${Math.round(ms)} ms`);
    const readme = `purchases/${DEAL}/README.md`;
    const both = { ...input, raw: `${input.raw}:000000 100644 0000000 2222222 A\0${readme}\0`, patch: `${patch}diff --git a/${readme} b/${readme}\n--- /dev/null\n+++ b/${readme}\n@@ -0,0 +1 @@\n+<img src="https://evil.example/x.png">\n` };
    assert.match(String(gate(both).refusal), /remote image/);
  });

  it('caps buy.maxDeliveryBytes at 5,000,000', () => {
    assert.throws(() => on({ maxDeliveryBytes: 5_000_001 }), /maxDeliveryBytes/);
    assert.equal(on({ maxDeliveryBytes: 5_000_000 }).buy!.maxDeliveryBytes, 5_000_000);
  });

  it('closes a buy watch after one delivered file', async () => {
    const { BuyWaiter } = await import('../src/buy.ts');
    const c = on();
    const w = new BuyWaiter(c.buy!);
    const got: string[] = [];
    w.watch('1764669600.000100', undefined, { onFile: (d) => got.push(d.ts) });
    const rows: Array<[string, string]> = [['job', `slack-${PROC}-1764669600.000100`], ['state', 'released'], ['work', `${REPORT.length} bytes, SHA-256 ${sha(REPORT)}`], ['deal', DEAL]];
    assert.equal(w.accept({ ...crowAnswer('1764669600.000100', rows), ts: '1764669605.000200', files: [{ id: FILE }] }), true);
    assert.equal(w.accept({ ...crowAnswer('1764669600.000100', rows), ts: '1764669606.000200', files: [{ id: FILE }] }), false);
    assert.deepEqual(got, ['1764669605.000200']);
  });

  it('serialises two deliveries of the same deal so neither loses its work tree', async () => {
    const s = await setup();
    offer(s.slack, REPORT);
    const t = taskInfo(s.d.config);
    const [one, two] = await Promise.allSettled([deliverToPr(s.d, t, delivery(REPORT), THREAD), deliverToPr(s.d, t, delivery(REPORT, { ts: '1764669606.000200' }), THREAD)]);
    assert.equal(one.status, 'fulfilled');
    assert.ok(one.status === 'fulfilled' && 'pr' in one.value, JSON.stringify([one, s.logs]));
    if (two.status === 'rejected') assert.doesNotMatch(String(two.reason?.message), /ENOENT|No such file|not a git repository|does not exist/);
    assert.deepEqual(readdirSync(join(s.root, 'work')), []);
  });

  it('follows download redirects only within slack.com over https, and sends the token only to files.slack.com', async () => {
    const { SlackApi } = await import('../src/slack.ts');
    const red = (l: string) => new Response(null, { status: 302, headers: { location: l } });
    const run = async (chain: Record<string, () => Response>) => {
      const seen: string[] = [];
      const fetch = (async (u: unknown, init: any) => { seen.push(`${String(u)} ${init.headers.authorization ? 'token' : 'none'}`); const r = chain[String(u)]; return r ? r() : new Response('nope', { status: 404 }); }) as typeof globalThis.fetch;
      const api = new SlackApi({ botToken: 'xoxb-test', appToken: 'xapp-test', fetch });
      const out = await api.download('https://files.slack.com/a', 100).then((b) => b.toString(), (e: Error) => `ERR ${e.message}`);
      return { out, seen };
    };
    for (const to of ['https://evil.example/x', 'https://files.slack.com@evil.example/x', 'http://files.slack.com/x']) {
      const r = await run({ 'https://files.slack.com/a': () => red(to) });
      assert.match(r.out, /^ERR .*outside Slack's file host/, to);
      assert.equal(r.seen.length, 1, to);
    }
    const hop = await run({ 'https://files.slack.com/a': () => red('https://ws.slack.com/x'), 'https://ws.slack.com/x': () => red('https://files.slack.com/b'), 'https://files.slack.com/b': () => new Response('ok') });
    assert.equal(hop.out, 'ok');
    assert.deepEqual(hop.seen, ['https://files.slack.com/a token', 'https://ws.slack.com/x none', 'https://files.slack.com/b token']);
    const big = await run({ 'https://files.slack.com/a': () => new Response('x'.repeat(101)) });
    assert.match(big.out, /over 100 bytes/);
  });
});

describe('only a purchase counts against the purchase limits', () => {
  const buyStep = (request = 'squares.csv with 6 rows, at most 3 tUSDC'): Step => ({ tool: 'mcp__ops-agent__ask_crow_to_buy', input: { request } });
  const askStep = (request: string): Step => ({ tool: 'mcp__ops-agent__ask_crow', input: { request } });

  it('(a) a buy, the member\'s relayed consent yes and the release are one purchase with maxPerTask 1', async () => {
    const { Intake } = await import('../src/intake.ts');
    const s = await setup(on({ maxPerTask: 1 }));
    s.d.config.buy!.waitSec = 10;
    s.slack.onPost = (p) => { if (p.channel === PROC && !p.thread_ts) setTimeout(() => s.d.waiter!.accept(crowAnswer(p.ts, [['job', `slack-${PROC}-${p.ts}`], ['state', 'needs_consent']], `<@${AGENT_USER}> I buy squares only from Crow's test seller. Reply "@Crow yes" in this thread to buy from them.`)), 20); };
    s.d.query = fakeQuery([buyStep(), { final: 'Crow asked a question.' }], s.played);
    const t = taskInfo(s.d.config);
    await runTask(s.d, t, new AbortController(), progress());
    assert.equal(s.played.results[0]!.out.state, 'needs_consent');
    const asked = s.slack.posts.find((p) => p.channel === PROC && !p.thread_ts)!;
    s.slack.onPost = null;
    const intake = new Intake(s.d.config, s.slack, s.d.state, AGENT_USER, async () => { throw new Error('no task expected'); }, s.d.waiter, () => {});
    await intake.onEnvelope({ type: 'events_api', payload: { team_id: 'T0EXAMPLE01', event_id: 'EvYes1', event: { type: 'app_mention', channel: OPS, user: MEMBER, text: `<@${AGENT_USER}> yes`, ts: '1764669900.000100', thread_ts: t.thread } } });
    const yes = s.slack.posts.find((p) => p.channel === PROC && p.thread_ts === asked.ts)!;
    assert.equal(yes.text, `<@${CROW_USER}> yes`, 'the yes is relayed, not refused');
    assert.equal(s.d.waiter!.accept(crowAnswer(asked.ts, [['job', `slack-${PROC}-${yes.ts}`], ['state', 'released'], ['amount', '2.5 tUSDC']])), true);
    assert.ok(s.slack.texts(OPS).includes('Crow: delivered and paid, 2.50 tUSDC.'));
    assert.deepEqual(s.d.state.purchases(t.id), { task: 1, day: 1 });
  });

  it('(b) an ask_crow for show limits, then a buy, is allowed with maxPerTask 1', async () => {
    const s = await setup(on({ maxPerTask: 1 }));
    s.d.config.buy!.waitSec = 1;
    s.d.query = fakeQuery([askStep('show limits'), buyStep(), { final: 'x' }], s.played);
    await runTask(s.d, taskInfo(s.d.config), new AbortController(), progress());
    assert.equal(s.played.results[0]!.out.asked, true);
    assert.equal(s.played.results[1]!.out.error, undefined, JSON.stringify(s.played.results[1]!.out));
    assert.deepEqual(s.slack.posts.filter((p) => p.channel === PROC && !p.thread_ts).map((p) => p.text), [`<@${CROW_USER}> show limits. Ref ops-000001.`, `<@${CROW_USER}> squares.csv with 6 rows, at most 3 tUSDC`]);
    assert.deepEqual(s.d.state.purchases('ops-000001'), { task: 1, day: 1 });
  });

  it('(c) a second buy in the same task is refused with maxPerTask 1', async () => {
    const s = await setup(on({ maxPerTask: 1 }));
    s.d.config.buy!.waitSec = 1;
    s.d.query = fakeQuery([buyStep(), buyStep('squares.csv with 7 rows, at most 3 tUSDC'), { final: 'x' }], s.played);
    await runTask(s.d, taskInfo(s.d.config), new AbortController(), progress());
    assert.match(JSON.stringify(s.played.results[1]!.out), /this task has made its 1 purchase request/);
    assert.equal(s.slack.posts.filter((p) => p.channel === PROC && !p.thread_ts).length, 1);
  });

  it('(d) refuses asks past buy.maxAsksPerDay, and they never touch the purchase counts', async () => {
    const s = await setup(on({ maxAsksPerDay: 2, maxPerTask: 1 }));
    s.d.config.buy!.waitSec = 1;
    s.d.query = fakeQuery([askStep('show limits'), askStep('add seller pilot-scan-1'), askStep('show limits'), { final: 'x' }], s.played);
    await runTask(s.d, taskInfo(s.d.config), new AbortController(), progress());
    assert.equal(s.played.results[0]!.out.asked, true);
    assert.equal(s.played.results[1]!.out.asked, true);
    assert.match(String(s.played.results[2]!.out.error), /today's 2 requests to Crow are used/);
    assert.deepEqual(s.d.state.purchases('ops-000001'), { task: 0, day: 0 });
  });
});
