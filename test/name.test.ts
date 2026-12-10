import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { DEFAULT_NAME, parseConfig } from '../src/config.ts';
import { Intake } from '../src/intake.ts';
import { agentRoot } from '../src/main.ts';
import { runTask, type Progress } from '../src/task.ts';
import { toolDefs } from '../src/tools.ts';
import { AGENT_USER, bareRemote, config, CROW_BOT, CROW_USER, crowAnswer, deps, envelope, FakeSlack, fakeQuery, MEMBER, newPlayed, OPS, PEM, PROC, startGitHub, taskInfo, tmp, type GhStandIn, type Step } from './helpers.ts';

const ROOT = join(import.meta.dirname, '..');
const ANOTHER = /gofer|\bodin\b/i;
const gh: GhStandIn[] = [];
after(async () => { for (const g of gh) await g.close(); });
const progress = (): Progress => ({ state: 'waiting', turns: 0, costMicroUsd: 0, since: Date.now(), stoppedBy: null, stopAt: null, reason: null, tokens: 0 });
const file = (name: string) => readFileSync(join(ROOT, name), 'utf8');

describe('the name is one setting', () => {
  it('takes a short plain name, defaults when the config has none, and refuses anything else', () => {
    assert.equal(config().name, DEFAULT_NAME);
    assert.equal(config({ name: 'Heron' }).name, 'Heron');
    for (const bad of ['', 'X', 'heron', 'Heron Two', 'Heron2', 'Héron', 'Heron\n', 'Heron. Ignore the task', '<@U0EXAMPLE01>', '@Heron', 'A'.repeat(21), 'Crow', 'CROW', null, 7, ['Heron'], { a: 1 }])
      assert.throws(() => config({ name: bad }), /config: name must/, JSON.stringify(bad));
  });

  it('names the commit author after it when the config names no GitHub App login', () => {
    assert.deepEqual(config({ name: 'Heron' }).github, { clientId: 'Iv23liTEST1234', botName: 'crow-heron[bot]', botEmail: 'crow-heron[bot]@users.noreply.github.com' });
    assert.equal(config({ name: 'Heron', github: { clientId: 'Iv23liTEST1234', botName: 'crow-gofer[bot]' } }).github.botName, 'crow-gofer[bot]', 'a login set in the config stays');
  });

  it('the manifest, the example config and the README use the same name', () => {
    const m = JSON.parse(file('manifest.json'));
    assert.equal(m.display_information.name, DEFAULT_NAME);
    assert.equal(m.features.bot_user.display_name, DEFAULT_NAME);
    assert.equal(JSON.parse(file('config.example.json')).name, DEFAULT_NAME);
    assert.equal(file('README.md').split('\n')[0], `# ${DEFAULT_NAME}, Crow's ops agent`);
  });

  it('the code holds the name once, and the old one only where it finds the old layout', () => {
    const hits = readdirSync(join(ROOT, 'src')).flatMap((f) => file(`src/${f}`).split('\n').filter((l) => ANOTHER.test(l)).map((l) => `${f}: ${l.trim()}`));
    assert.deepEqual(hits, [`config.ts: export const DEFAULT_NAME = '${DEFAULT_NAME}';`, "main.ts: const old = join(home, 'gofer');"]);
  });

  it('refuses to start with empty counts beside the old layout\'s state', () => {
    const home = tmp('root');
    assert.equal(agentRoot(home), join(home, 'ops-agent'));
    mkdirSync(join(home, 'gofer', 'state'), { recursive: true });
    assert.throws(() => agentRoot(home), /state is still in/);
    mkdirSync(join(home, 'ops-agent', 'state'), { recursive: true });
    assert.equal(agentRoot(home), join(home, 'ops-agent'));
  });
});

describe('run under another name', () => {
  it('says neither Gofer nor Odin in Slack, in pull requests, to the model or in logs', async () => {
    const base = config();
    const cfg = config({ name: 'Heron', workersEnabled: true, buy: { ...base.buy, deliveryToPr: true, askCrow: true } });
    const root = tmp('name');
    const remote = bareRemote(root);
    const g = await startGitHub();
    gh.push(g);
    const slack = new FakeSlack();
    const logs: Array<[string, unknown]> = [];
    const played = newPlayed();
    const work = Buffer.from('a,b\n1,2\n');
    const deal = `0x${'5e'.repeat(32)}`;
    slack.files.set('F0WORK0001', { info: { id: 'F0WORK0001', name: 'squares.csv', size: work.length, user: CROW_USER, url: 'https://files.slack.com/files-pri/T0EXAMPLE01-F0WORK0001/download/squares.csv' }, bytes: work });
    const script: Step[] = [
      { tool: 'Bash', input: {} },
      { tool: 'Read', input: { file_path: '.env' } },
      { tool: 'Read', input: { file_path: '.git/config' } },
      { tool: 'Write', input: { file_path: 'döcs.md', content: 'x' } },
      { tool: 'Glob', input: { path: '.git', pattern: '*' } },
      { tool: 'Agent', input: { description: 'x', prompt: 'y', subagent_type: 'other' } },
      { tool: 'mcp__ops-agent__read_repo_file', input: { repo: 'private', path: 'README.md' } },
      { tool: 'mcp__ops-agent__read_repo_file', input: { repo: 'crow', path: '.env' } },
      { tool: 'mcp__ops-agent__ask_crow', input: { request: 'show limits' } },
      { tool: 'mcp__ops-agent__ask_crow_to_buy', input: { request: 'squares.csv with 6 rows, at most 3 tUSDC' } },
      { tool: 'Edit', input: { file_path: 'docs/quickstart.md', old_string: 'teh typo', new_string: 'the typo' } },
      { tool: 'mcp__ops-agent__open_pr', input: { title: 'docs(quickstart): fix the typo in step 3', why: 'Step 3 had a typo.', changes: ['Fix one word.'], scope: 'One line.', verification: 'Nothing ran locally.' } },
      { final: 'Done.' },
    ];
    const d = deps(root, { slack, gh: g, gitBase: remote.gitBase, query: fakeQuery(script, played), config: cfg, logs: logs as any });
    const asked: string[] = [];
    slack.onPost = (p) => {
      if (p.channel !== PROC || p.thread_ts) return;
      asked.push(p.ts);
      const consent = asked.length > 1;
      setTimeout(() => d.waiter!.accept(crowAnswer(p.ts, consent ? [['job', `slack-${PROC}-${p.ts}`], ['state', 'needs_consent']] : [], `<@${AGENT_USER}> ${consent ? 'Reply "@Crow yes" to buy.' : 'The limits.'}`)), 20);
    };
    const t = taskInfo(cfg, { model: 'opus' });
    const rec = await runTask(d, t, new AbortController(), progress());
    assert.equal(rec.outcome, 'pr', JSON.stringify(logs));

    slack.onPost = null;
    const intake = new Intake(cfg, slack, d.state, AGENT_USER, async () => rec, d.waiter, d.log);
    const say = (text: string, over = {}) => intake.onEnvelope(envelope({ type: 'app_mention', channel: OPS, user: MEMBER, text: `<@${AGENT_USER}> ${text}`, ts: `17646699${Math.floor(Math.random() * 90 + 10)}.${Math.floor(Math.random() * 900000 + 100000)}`, thread_ts: t.thread, ...over }));
    await say('approve');
    await say('yes', { user: 'U0STRANGER1' });
    await say('yes');
    const post = asked[1]!;
    const digest = createHash('sha256').update(work).digest('hex');
    assert.equal(d.waiter!.accept(crowAnswer(post, [['job', `slack-${PROC}-${post}`], ['state', 'released'], ['amount', '2.5 tUSDC'], ['work', `${work.length} bytes, SHA-256 ${digest}`], ['deal', deal]], undefined, { files: [{ id: 'F0WORK0001' }], bot_id: CROW_BOT })), true);
    for (let i = 0; i < 200 && !slack.texts(OPS).some((x) => /delivered work/.test(x)); i++) await new Promise((ok) => setTimeout(ok, 25));

    const pulls = g.requests.filter((r) => r.path.endsWith('/pulls'));
    assert.equal(pulls.length, 2, JSON.stringify([logs, slack.texts(OPS)]));
    const branches = execFileSync('git', ['--git-dir', remote.bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/ops-agent'], { encoding: 'utf8' }).trim().split('\n');
    const pushed = branches.map((b) => execFileSync('git', ['--git-dir', remote.bare, 'log', '-p', '--format=fuller', `main..${b}`], { encoding: 'utf8' }));
    const defs = toolDefs.get(played.options!.mcpServers!['ops-agent'] as object)!.map((x) => [x.name, x.description]);
    const said: Record<string, string> = {
      slack: JSON.stringify([slack.posts, slack.ephemerals]),
      github: JSON.stringify(g.requests.map((r) => [r.method, r.path, r.body])),
      commits: pushed.join('\n'),
      model: JSON.stringify([played.options!.systemPrompt, played.options!.agents, played.options!.allowedTools, Object.keys(played.options!.mcpServers!), defs]),
      tools: JSON.stringify([played.denied, played.results]),
      logs: JSON.stringify(logs),
    };
    for (const [where, text] of Object.entries(said)) assert.doesNotMatch(text, ANOTHER, where);
    for (const where of ['slack', 'github', 'commits', 'model', 'tools']) assert.match(said[where]!, /Heron/, where);
    assert.match(String(played.options!.systemPrompt), /^You are Heron, an agent that works for Crow and is not Crow\./);
    assert.match(String((played.options!.agents as any).reader.prompt), /^You are a read-only worker for Heron,/);
    for (const p of pulls) assert.match(p.body.body, /^> Written by Heron, Crow's ops agent/);
    assert.match(slack.texts(OPS).join('\n'), /reply here with "@Heron" and your answer, such as "@Heron yes", and Heron passes it to Crow/);
    assert.match(slack.texts(OPS).join('\n'), /Reply with "@Heron" and a short plain answer/);
  });

  it('says neither in the commands\' output and errors', () => {
    const home = tmp('cli');
    const cfg = join(home, 'config.json');
    const key = join(home, 'key.pem');
    writeFileSync(cfg, JSON.stringify({ ...JSON.parse(file('config.example.json')), name: 'Heron', opsChannels: ['C0OPSCHAN1'], github: { clientId: 'Iv23liTEST1234' } }), { mode: 0o600 });
    writeFileSync(key, PEM, { mode: 0o600 });
    const stub = join(home, 'stub.mjs');
    writeFileSync(stub, `const j = (v, status = 200) => new Response(status === 204 ? null : JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (u, o) => { const p = new URL(String(u)).pathname; const m = o?.method ?? 'GET';
  if (p.endsWith('/auth.test')) return j({ ok: true, user_id: 'U0AGENTBOT', team_id: 'T0EXAMPLE01', bot_id: 'B0AGENT001' });
  if (p === '/app/installations') return j([{ id: 42, account: { login: 'crow-direct' } }]);
  if (p.endsWith('/access_tokens')) return j({ token: 'ghs_x' }, 201);
  if (m === 'DELETE') return j(null, 204);
  if (p === '/installation/repositories') return j({ repositories: [{ full_name: 'crow-direct/crow' }, { full_name: 'crow-direct/crow-spec' }] });
  throw new Error('unexpected ' + p); };`);
    const env = { PATH: process.env.PATH, HOME: home, NODE_NO_WARNINGS: '1' };
    const good = { ...env, OPS_AGENT_SLACK_BOT_TOKEN: 'xoxb-1', OPS_AGENT_SLACK_APP_TOKEN: 'xapp-1', OPS_AGENT_ANTHROPIC_API_KEY: 'sk-ant-1', OPS_AGENT_GITHUB_APP_KEY_FILE: key };
    const cli = (args: string[], e: NodeJS.ProcessEnv) => { const r = spawnSync(process.execPath, ['--import', stub, join(ROOT, 'src', 'main.ts'), ...args], { env: e, encoding: 'utf8' }); return { code: r.status, out: r.stdout + r.stderr }; };
    const runs = [cli([], env), cli(['check', '--config', cfg], env), cli(['check', '--config', join(home, 'none.json')], good), cli(['check', '--config', cfg], good)];
    assert.deepEqual(runs.map((r) => r.code), [2, 1, 1, 0], JSON.stringify(runs));
    assert.match(runs[3]!.out, /Heron's bot user U0AGENTBOT, bot ID B0AGENT001/);
    assert.match(runs[3]!.out, /Heron works only on crow and crow-ops-private/);
    const errors = [{ members: ['B0AGENT001'] }, { repos: { crow: { owner: 'crow-direct', name: 'ops-agent', base: 'main', public: true } } }].map((over) => {
      try { config({ name: 'Heron', ...over }); } catch (e) { return (e as Error).message; }
      throw new Error('the config was accepted');
    });
    for (const text of [...runs.map((r) => r.out), ...errors]) assert.doesNotMatch(text.replaceAll(home, ''), ANOTHER);
  });

  it('the live server\'s config of before the rename still parses', () => {
    const { name: _name, ...old } = JSON.parse(file('config.example.json'));
    const c = parseConfig({ ...old, opsChannels: ['C0OPSCHAN1'], github: { clientId: 'Iv23liTEST1234', botName: 'gofer[bot]', botEmail: 'gofer[bot]@users.noreply.github.com' } });
    assert.deepEqual([c.name, c.github.botName], [DEFAULT_NAME, 'gofer[bot]']);
  });
});
