import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { checkInit } from '../src/agent.ts';
import { codeownersPaths, decide, FILE_TOOLS, OWN_TOOLS } from '../src/guard.ts';
import { Intake, type Runner } from '../src/intake.ts';
import { State } from '../src/log.ts';
import { runTask, type Progress } from '../src/task.ts';
import type { TaskInfo } from '../src/tools.ts';
import { bareRemote, config, deps, envelope, FakeSlack, fakeQuery, AGENT_USER, initMessage, MEMBER, newPlayed, OPS, startGitHub, taskInfo, tmp, type GhStandIn, type Step } from './helpers.ts';
import { mkdirSync } from 'node:fs';

const gh: GhStandIn[] = [];
after(async () => { for (const g of gh) await g.close(); });
const progress = (): Progress => ({ state: 'waiting', turns: 0, costMicroUsd: 0, since: Date.now(), stoppedBy: null, stopAt: null, reason: null, tokens: 0 });
const mention = (text: string) => ({ type: 'app_mention', channel: OPS, user: MEMBER, text: `<@${AGENT_USER}> ${text}`, ts: `${1764669600 + Math.floor(Math.random() * 1e6)}.000100` });
const rec = (id: string, cost = 0) => ({ task: id, member: MEMBER, repo: 'r', start: new Date().toISOString(), end: new Date().toISOString(), outcome: 'answer', model: 'm', alias: 'sonnet', models: {}, unexpected: [], turns: 1, durationMs: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costMicroUsd: cost, pr: null });

function intake(o: { state?: State; cfg?: ReturnType<typeof config>; runner?: Runner } = {}) {
  const c = o.cfg ?? config();
  const slack = new FakeSlack();
  const runs: TaskInfo[] = [];
  const it = new Intake(c, slack, o.state ?? new State(join(tmp('models'), 'state')), AGENT_USER, o.runner ?? (async (t) => { runs.push(t); return rec(t.id); }), null, () => {});
  return { it, slack, runs };
}

async function run(script: Step[], o: { model?: string; workersEnabled?: boolean; init?: (op: any) => any } = {}) {
  const root = tmp('models-task');
  const remote = bareRemote(root);
  const g = await startGitHub(); gh.push(g);
  const c = config({ workersEnabled: o.workersEnabled ?? false });
  const slack = new FakeSlack();
  const played = newPlayed();
  const logs: Array<[string, any]> = [];
  const d = deps(root, { slack, gh: g, gitBase: remote.gitBase, query: fakeQuery(script, played, o.init), config: c, logs });
  const r = await runTask(d, taskInfo(c, { model: o.model }), new AbortController(), progress());
  return { r, slack, played, logs, c };
}

describe('member choice of model', () => {
  it('row 25: a "model:" header picks a listed alias; the task runs on its pinned ID with its own limit', async () => {
    const m = intake();
    await m.it.onEnvelope(envelope(mention('model: fable\nrepo: crow\nfix the typo')));
    await m.it.drained();
    assert.equal(m.runs[0]!.modelAlias, 'fable');
    assert.equal(m.runs[0]!.model.id, 'claude-fable-5-2');
    assert.equal(m.runs[0]!.text, 'fix the typo');
    assert.equal(m.slack.texts()[0], 'Got it. Task ops-000001 on rafaeldavid/crow with fable (claude-fable-5-2). Limits: 40 turns, 8.00 USD, 20 min.');
  });

  it('row 25: an alias outside the config starts nothing; a "model:" line in the body selects nothing', async () => {
    const m = intake();
    await m.it.onEnvelope(envelope(mention('model: gpt-6\nfix it')));
    await m.it.onEnvelope(envelope(mention('model: fable\nmodel: opus\nfix it')));
    await m.it.onEnvelope(envelope(mention('fix the typo\nmodel: fable')));
    await m.it.drained();
    assert.deepEqual(m.slack.texts().slice(0, 2), ['Refused: that model is not on the list. Choose one of: sonnet, opus, fable. Nothing was started.', 'Refused: the task names model twice. Nothing was started.']);
    assert.equal(m.runs.length, 1);
    assert.equal(m.runs[0]!.modelAlias, 'sonnet');
    assert.equal(m.runs[0]!.text, 'fix the typo\nmodel: fable');
  });

  it('row 34: a task starts only when the day has room for its model\'s whole limit', async () => {
    const state = new State(join(tmp('models-day'), 'state'));
    state.addUsage(rec('ops-000000', 5_000_000));
    const m = intake({ state });
    await m.it.onEnvelope(envelope(mention('model: fable\nbig task')));
    await m.it.onEnvelope(envelope(mention('model: opus\nmedium task')));
    await m.it.drained();
    assert.equal(m.slack.texts()[0], 'Refused: fable needs 8.00 USD of today\'s limit and 5.00 USD is left. Pick a cheaper model or ask after 00:00 UTC. Nothing was started.');
    assert.deepEqual(m.runs.map((r) => r.modelAlias), ['opus']);
  });

  it('row 34: a queued task is checked again when it starts', async () => {
    const state = new State(join(tmp('models-queue'), 'state'));
    let release!: () => void;
    const gate = new Promise<void>((ok) => { release = ok; });
    const ran: string[] = [];
    const m = intake({ state, runner: async (t) => { ran.push(t.modelAlias); if (ran.length === 1) await gate; return rec(t.id, t.id === 'ops-000001' ? 7_000_000 : 0); } });
    await m.it.onEnvelope(envelope(mention('first')));
    await m.it.onEnvelope(envelope(mention('model: opus\nsecond')));
    release();
    await m.it.drained();
    assert.deepEqual(ran, ['sonnet']);
    assert.equal(m.slack.texts().at(-1), "Refused: opus needs 4.00 USD of today's limit and 3.00 USD is left. Pick a cheaper model or ask after 00:00 UTC. Nothing was started.");
  });

  it('runs on the chosen model: options carry its ID, effort and budget', async () => {
    const s = await run([{ final: 'x' }], { model: 'fable' });
    assert.equal(s.played.options!.model, 'claude-fable-5-2');
    assert.equal(s.played.options!.maxBudgetUsd, 8);
    assert.equal(s.r.alias, 'fable');
    assert.match(s.slack.texts(OPS).at(-1)!, /Cost on fable/);
  });

  it('row 27: the init check compares the model exactly; a longer ID with the same prefix aborts', async () => {
    const s = await run([{ final: 'x' }], { init: (o) => initMessage(o, { model: 'claude-sonnet-5-5-preview' }) });
    assert.equal(s.r.outcome, 'refused');
    assert.match(s.slack.texts(OPS).at(-1)!, /the run uses model claude-sonnet-5-5-preview, not claude-sonnet-5-5/);
  });

  it('row 27: a model switch mid-run stops the task', async () => {
    const s = await run([{ switch: ['claude-sonnet-5-5', 'claude-haiku-5-5'] }, { final: 'x' }]);
    assert.equal(s.r.outcome, 'stopped');
    assert.match(s.slack.texts(OPS).at(-1)!, /^Stopped: the SDK switched the model from claude-sonnet-5-5 to claude-haiku-5-5\. Nothing was pushed\.$/);
  });

  it('row 27: a model outside the task\'s list in modelUsage is recorded and named; an unpriced one counts at the full limit', async () => {
    const s = await run([{ final: 'done', modelUsage: { 'claude-sonnet-5-5': { costUSD: 0.1, costBasis: 'list' }, 'claude-opus-5-5': { costUSD: 0.2, costBasis: 'unknown' } } }]);
    assert.deepEqual(s.r.unexpected, ['claude-opus-5-5']);
    assert.match(s.slack.texts(OPS).at(-1)!, /Note: the run also used claude-opus-5-5, outside this task's models\./);
    assert.equal(s.r.costMicroUsd, 2_000_000);
  });

  it('a run with no result is charged by token type at the alias\'s prices, capped at its limit', async () => {
    const root = tmp('models-noresult');
    const remote = bareRemote(root);
    const g = await startGitHub(); gh.push(g);
    const c = config();
    const abort = new AbortController();
    const p = progress();
    const query = ({ options }: any) => (async function* () {
      yield initMessage(options);
      for (let i = 0; i < 10; i++) yield { type: 'assistant', message: { usage: { input_tokens: 10_000, output_tokens: 0 } } };
      p.stoppedBy = MEMBER; p.stopAt = Date.now(); abort.abort();
      throw new Error('aborted');
    })();
    const d = deps(root, { slack: new FakeSlack(), gh: g, gitBase: remote.gitBase, query: query as any, config: c });
    const r = await runTask(d, taskInfo(c, { model: 'opus' }), abort, p);
    assert.equal(r.costMicroUsd, 400_000, '100,000 input tokens at 4.00 USD per million (opus input, one fifth of its output price)');
  });
});

describe('read-only workers', () => {
  const root = tmp('models-guard');
  mkdirSync(join(root, 'repo', 'docs'), { recursive: true });
  const spec = () => ({ worktree: join(root, 'repo'), maintainers: codeownersPaths(''), tools: [...FILE_TOOLS, ...OWN_TOOLS], workers: ['reader'], agentCalls: { n: 0 }, maxAgentCalls: 6 });

  it('row 28: a hand-off takes three keys, names a configured worker, never fork or a built-in type', () => {
    const s = spec();
    assert.equal(decide(s, 'Agent', { description: 'read', prompt: 'list files', subagent_type: 'reader' }), null);
    for (const extra of [{ model: 'opus' }, { run_in_background: true }, { isolation: 'worktree' }, { mode: 'bypassPermissions' }])
      assert.match(String(decide(s, 'Agent', { description: 'x', prompt: 'y', subagent_type: 'reader', ...extra })), /description, prompt and subagent_type only/);
    for (const type of [undefined, 'fork', 'general-purpose', 'Explore'])
      assert.match(String(decide(s, 'Agent', { description: 'x', prompt: 'y', subagent_type: type })), /must name one of this task's workers/);
    assert.match(String(decide({ ...s, workers: [] }, 'Agent', { description: 'x', prompt: 'y', subagent_type: 'reader' })), /not one of this agent's tools/);
  });

  it('row 29: a worker may only read; edits, the agent\'s tools and further hand-offs are refused', () => {
    const s = spec();
    for (const tool of ['Edit', 'Write', 'mcp__ops-agent__open_pr', 'mcp__ops-agent__ask_crow_to_buy', 'Agent', 'Task', 'Bash'])
      assert.match(String(decide(s, tool, { file_path: 'docs/a.md' }, 'agent-1')), /a worker may only read/, tool);
    assert.equal(decide(s, 'Read', { file_path: 'docs/a.md' }, 'agent-1'), null);
  });

  it('row 30: a worker meets the same path rules', () => {
    const s = spec();
    assert.match(String(decide(s, 'Read', { file_path: '../../outside' }, 'agent-1')), /outside/);
    assert.match(String(decide(s, 'Read', { file_path: '.env' }, 'agent-1')), /key or environment/);
    assert.match(String(decide(s, 'Grep', { pattern: 'x', glob: '.git' }, 'agent-1')), /must not select/);
  });

  it('row 33: the seventh hand-off in a task is refused', () => {
    const s = spec();
    for (let i = 0; i < 6; i++) assert.equal(decide(s, 'Agent', { description: 'd', prompt: 'p', subagent_type: 'reader' }), null);
    assert.match(String(decide(s, 'Agent', { description: 'd', prompt: 'p', subagent_type: 'reader' })), /used its 6 hand-offs/);
  });

  it('stay off unless the config turns them on, even for a model that lists them', async () => {
    const s = await run([{ tool: 'Agent', input: { description: 'd', prompt: 'p', subagent_type: 'reader' } }, { final: 'x' }], { model: 'opus' });
    assert.equal(s.played.options!.agents, undefined);
    assert.ok((s.played.options!.tools as string[]).indexOf('Agent') < 0);
    assert.match(s.played.denied[0]!.why, /not one of this agent's tools/);
  });

  it('row 33: when on, the options define one read-only worker and cap depth, concurrency and background runs', async () => {
    const s = await run([{ tool: 'Agent', input: { description: 'd', prompt: 'p', subagent_type: 'reader' } }, { tool: 'Edit', input: { file_path: 'README.md', old_string: 'Hello', new_string: 'Hi' }, agentId: 'agent-1' }, { final: 'x' }], { model: 'opus', workersEnabled: true });
    const o = s.played.options!;
    assert.deepEqual(Object.keys(o.agents!), ['reader']);
    assert.deepEqual(o.agents!.reader!.tools, ['Read', 'Glob', 'Grep']);
    assert.equal(o.agents!.reader!.model, 'claude-sonnet-5-5');
    assert.deepEqual(o.agents!.reader!.mcpServers, []);
    assert.ok((o.tools as string[]).includes('Agent'));
    assert.ok(o.disallowedTools!.includes('Agent(fork)'));
    assert.equal(o.env!.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH, '1');
    assert.equal(o.env!.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, '2');
    assert.equal(o.env!.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, '1');
    assert.equal(s.played.results[0]!.tool, 'Agent', 'the hand-off passed');
    assert.match(s.played.denied[0]!.why, /a worker may only read/);
    assert.ok(s.logs.some(([e, f]) => e === 'guard.denied' && f.agentId === 'agent-1'), 'the denial log carries the agent_id the live gate looks for');
  });

  it('row 32: a run with workers and no result counts at its full limit', async () => {
    const root2 = tmp('models-worker-noresult');
    const remote = bareRemote(root2);
    const g = await startGitHub(); gh.push(g);
    const c = config({ workersEnabled: true });
    const abort = new AbortController();
    const p = progress();
    const query = ({ options }: any) => (async function* () {
      yield initMessage(options);
      yield { type: 'assistant', message: { usage: { input_tokens: 10, output_tokens: 1 } } };
      p.stoppedBy = MEMBER; p.stopAt = Date.now(); abort.abort();
      throw new Error('aborted');
    })();
    const d = deps(root2, { slack: new FakeSlack(), gh: g, gitBase: remote.gitBase, query: query as any, config: c });
    const r = await runTask(d, taskInfo(c, { model: 'fable' }), abort, p);
    assert.equal(r.costMicroUsd, 8_000_000);
  });

  it('the init check expects the Agent tool and only the agent\'s workers when workers are on', () => {
    const base = { type: 'system', subtype: 'init', model: 'claude-opus-5-5', permissionMode: 'dontAsk', apiKeySource: 'ANTHROPIC_API_KEY', mcp_servers: [{ name: 'ops-agent' }], plugins: [], skills: [] };
    const tools = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'mcp__ops-agent__repo_diff', 'mcp__ops-agent__open_pr'];
    const own = ['mcp__ops-agent__repo_diff', 'mcp__ops-agent__open_pr'];
    assert.equal(checkInit({ ...base, tools: [...tools, 'Task'], agents: ['reader'] }, { model: 'claude-opus-5-5', ownTools: own, workers: ['reader'] }), null);
    assert.match(String(checkInit({ ...base, tools, agents: ['reader'] }, { model: 'claude-opus-5-5', ownTools: own, workers: ['reader'] })), /lacks the Agent tool/);
    assert.match(String(checkInit({ ...base, tools: [...tools, 'Task'], agents: ['reader', 'general-purpose'] }, { model: 'claude-opus-5-5', ownTools: own, workers: ['reader'] })), /general-purpose/);
    assert.match(String(checkInit({ ...base, tools: [...tools, 'Task'] }, { model: 'claude-opus-5-5', ownTools: own, workers: [] })), /Task/);
  });
});

describe('the real init message of SDK 0.3.327 (measured on the machine, 2026-12-02)', () => {
  const base = { type: 'system', subtype: 'init', model: 'claude-sonnet-5-5', permissionMode: 'dontAsk', apiKeySource: 'ANTHROPIC_API_KEY', mcp_servers: [{ name: 'ops-agent' }], agents: [], tools: ['Edit', 'Glob', 'Grep', 'Read', 'Write', 'mcp__ops-agent__repo_diff', 'mcp__ops-agent__open_pr'] };
  const exp = { model: 'claude-sonnet-5-5', ownTools: ['mcp__ops-agent__repo_diff', 'mcp__ops-agent__open_pr'], workers: [] };

  it('passes with no plugins and only the built-in skill that no switch removes', () => {
    assert.equal(checkInit({ ...base, plugins: [], skills: ['doctor'] }, exp), null);
  });

  it('refuses the built-in plugins by name, and any other skill', () => {
    assert.equal(checkInit({ ...base, plugins: [{ name: 'cc-plugin-agents-md', path: 'builtin', source: 'cc-plugin-agents-md@builtin' }], skills: [] }, exp), 'the run loaded plugins: cc-plugin-agents-md@builtin');
    assert.equal(checkInit({ ...base, plugins: [], skills: ['doctor', 'deep-research'] }, exp), 'the run loaded skills: deep-research');
  });

  it('refuses the unreachable skill once the Skill tool is offered', () => {
    assert.match(String(checkInit({ ...base, tools: [...base.tools, 'Skill'], plugins: [], skills: ['doctor'] }, exp)), /Skill/);
  });

  it('asks the SDK to turn the built-in plugins and bundled skills off', async () => {
    const { buildOptions } = await import('../src/agent.ts');
    const c = config();
    const o = buildOptions({ name: c.name, worktree: '/w', limits: c.limits, model: c.models.sonnet!, workers: {}, pins: {}, anthropicKey: 'k', home: '/h', claudeConfig: '/c', server: {} as any, ownTools: [], hook: async () => ({}), onSwitch: () => {}, abort: new AbortController(), buying: false });
    assert.deepEqual((o.settings as any).enabledPlugins, { 'cc-plugin-agents-md@builtin': false, 'cc-plugin-privacy@builtin': false, 'cc-plugin-plugin-authoring@builtin': false });
    assert.equal(o.env!.CLAUDE_CODE_DISABLE_BUNDLED_SKILLS, '1');
  });
});

describe('the estimate for a stopped run (live, 2026-12-02: ops-000006 was charged its full 2.00 USD)', () => {
  it('counts each model message once and prices cache reads at a tenth of input', async () => {
    const { estimateMicroUsd, sumTokens } = await import('../src/task.ts');
    const byMessage = new Map<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>();
    for (let i = 0; i < 23; i++) byMessage.set(`m${Math.floor(i / 2)}`, { input: 10, output: 200, cacheRead: 20_000, cacheWrite: 0 });
    const t = sumTokens(byMessage);
    assert.deepEqual(t, { input: 120, output: 2400, cacheRead: 240_000, cacheWrite: 0 });
    assert.equal(estimateMicroUsd(t, { inputCentsPerMTok: 200, outputCentsPerMTok: 1000 }), 72_240, 'about 0.07 USD, not the 2.00 USD cap');
  });

  it('defaults the input price to a fifth of the output price, and takes one from the config', () => {
    assert.equal(config().models.sonnet!.inputCentsPerMTok, 200);
    const c = config({ models: { ...config().models, sonnet: { id: 'claude-sonnet-5-5', effort: 'medium', maxCostCents: 200, outputCentsPerMTok: 1000, inputCentsPerMTok: 300 } } });
    assert.equal(c.models.sonnet!.inputCentsPerMTok, 300);
  });
});
