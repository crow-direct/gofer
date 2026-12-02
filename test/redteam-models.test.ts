// Red team of N273 (member choice of model, read-only workers). Each test in "holes" fails while its hole exists.
// The "coverage" tests pass today; each fails if the control its row names is removed (addendum, section 17, rows 25 to 34).
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { checkInit } from '../src/agent.ts';
import { ConfigError } from '../src/config.ts';
import { codeownersPaths, decide, FILE_TOOLS, guard, OWN_TOOLS } from '../src/guard.ts';
import { Intake, type Runner } from '../src/intake.ts';
import { State, type UsageRecord } from '../src/log.ts';
import { runTask, type Progress } from '../src/task.ts';
import type { TaskInfo } from '../src/tools.ts';
import { bareRemote, config, deps, envelope, FakeSlack, fakeQuery, GOFER_USER, initMessage, MEMBER, newPlayed, OPS, startGitHub, taskInfo, tmp, type GhStandIn, type Step } from './helpers.ts';

type J = any;
const gh: GhStandIn[] = [];
after(async () => { for (const g of gh) await g.close(); });
const progress = (): Progress => ({ state: 'waiting', turns: 0, costMicroUsd: 0, since: Date.now(), stoppedBy: null, stopAt: null, reason: null, tokens: 0 });
const mention = (text: string) => ({ type: 'app_mention', channel: OPS, user: MEMBER, text: `<@${GOFER_USER}> ${text}`, ts: `${1764669600 + Math.floor(Math.random() * 1e6)}.000100` });
const rec = (id: string, cost = 0): UsageRecord => ({ task: id, member: MEMBER, repo: 'r', start: new Date().toISOString(), end: new Date().toISOString(), outcome: 'answer', model: 'm', alias: 'sonnet', models: {}, unexpected: [], turns: 1, durationMs: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costMicroUsd: cost, pr: null });
const raw = (over: Record<string, unknown> = {}) => {
  // The helpers' config as a raw object, so a test can hand parseConfig a value the typed helper would not build.
  const c = config();
  return { teamId: c.teamId, opsChannels: c.opsChannels, members: c.members, repos: c.repos, defaultRepo: c.defaultRepo, github: { clientId: c.github.clientId }, models: c.models, defaultModel: c.defaultModel, workers: c.workers, workersEnabled: false, limits: c.limits, ...over };
};

function intake(o: { state?: State; runner?: Runner } = {}) {
  const c = config();
  const slack = new FakeSlack();
  const runs: TaskInfo[] = [];
  const state = o.state ?? new State(join(tmp('rtm'), 'state'));
  const it = new Intake(c, slack, state, GOFER_USER, o.runner ?? (async (t) => { runs.push(t); return rec(t.id); }), null, () => {});
  return { it, slack, runs, state };
}

/** A runTask whose query yields the init message, one assistant turn and then the given result message. */
async function runWithResult(result: J, o: { model?: string; workersEnabled?: boolean } = {}) {
  const root = tmp('rtm-task');
  const remote = bareRemote(root);
  const g = await startGitHub(); gh.push(g);
  const c = config({ workersEnabled: o.workersEnabled ?? false });
  const slack = new FakeSlack();
  const query = ({ options }: J) => (async function* () {
    yield initMessage(options);
    yield { type: 'assistant', message: { usage: { input_tokens: 10, output_tokens: 5 } } };
    yield { type: 'result', num_turns: 1, ...result };
  })();
  const d = deps(root, { slack, gh: g, gitBase: remote.gitBase, query: query as J, config: c });
  const r = await runTask(d, taskInfo(c, { model: o.model }), new AbortController(), progress());
  return { r, slack, c, state: d.state };
}

describe('holes', () => {
  // ---------------------------------------------------------------- intake: a Record lookup reaches Object.prototype
  it('H1 intake: "repo: constructor" is refused, not started on Object.prototype.constructor', async () => {
    const m = intake();
    await m.it.onEnvelope(envelope(mention('repo: constructor\nfix the typo')));
    await m.it.drained();
    assert.equal(m.runs.length, 0, `a task started with repo ${m.runs[0]?.repoKey}: ${JSON.stringify(m.runs[0]?.repo)}`);
    assert.match(m.slack.texts()[0] ?? '', /that repository is not on the list/);
  });

  it('H1 intake: "model: constructor" gets the unknown-model refusal, not a daily-limit line with NaN', async () => {
    const m = intake();
    await m.it.onEnvelope(envelope(mention('model: constructor\nfix the typo')));
    await m.it.drained();
    assert.equal(m.runs.length, 0);
    assert.equal(m.slack.texts()[0], 'Refused: that model is not on the list. Choose one of: sonnet, opus, fable. Nothing was started.');
  });

  // ---------------------------------------------------------------- config: the same lookup in the parser
  it('H2 config: defaultModel and defaultRepo "constructor" are refused', () => {
    assert.throws(() => config({ defaultModel: 'constructor' }), ConfigError, 'defaultModel "constructor" was accepted');
    assert.throws(() => config({ defaultRepo: 'constructor' }), ConfigError, 'defaultRepo "constructor" was accepted');
  });

  it('H2 config: a model\'s workers list may name only keys of workers, never an Object.prototype member', () => {
    for (const w of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      const models = { ...config().models, opus: { ...config().models.opus, workers: [w] } };
      assert.throws(() => config({ models }), ConfigError, `models.opus.workers ["${w}"] was accepted`);
    }
  });

  it('H2 consequence: an accepted prototype worker runs with no pinned model and no turn limit', async () => {
    let c;
    try { c = config({ workersEnabled: true, models: { ...config().models, opus: { ...config().models.opus, workers: ['toString'] } } }); } catch { return; } // fixed at the parser
    const root = tmp('rtm-proto');
    const remote = bareRemote(root);
    const g = await startGitHub(); gh.push(g);
    const played = newPlayed();
    const d = deps(root, { slack: new FakeSlack(), gh: g, gitBase: remote.gitBase, query: fakeQuery([{ final: 'x' }], played), config: c });
    await runTask(d, taskInfo(c, { model: 'opus' }), new AbortController(), progress());
    for (const [name, a] of Object.entries(played.options!.agents ?? {})) {
      assert.ok(typeof a.model === 'string' && a.model.startsWith('claude-'), `worker ${name} runs on model ${String(a.model)}, which inherits instead of a pinned ID`);
      assert.ok(Number.isInteger(a.maxTurns), `worker ${name} has no turn limit`);
    }
  });

  // ---------------------------------------------------------------- task cost: values from the result are trusted as they come
  it('H3 cost: a result with total_cost_usd NaN is recorded at the task limit, not at 0', async () => {
    const s = await runWithResult({ subtype: 'success', result: 'done', total_cost_usd: Number.NaN, modelUsage: { 'claude-sonnet-5-5': { costUSD: 0.5, costBasis: 'list' } } });
    assert.ok(s.r.costMicroUsd > 0, `NaN cost recorded as ${s.r.costMicroUsd} micro-USD`);
  });

  it('H3 cost: a negative total_cost_usd cannot hand back today\'s room', async () => {
    const s = await runWithResult({ subtype: 'success', result: 'done', total_cost_usd: -50, modelUsage: { 'claude-sonnet-5-5': { costUSD: -50, costBasis: 'list' } } });
    assert.ok(s.r.costMicroUsd >= 0, `recorded ${s.r.costMicroUsd} micro-USD`);
  });

  it('H3 cost: an infinite total_cost_usd still counts against the day after the record is stored', async () => {
    const s = await runWithResult({ subtype: 'success', result: 'done', total_cost_usd: Number.POSITIVE_INFINITY, modelUsage: { 'claude-sonnet-5-5': { costUSD: 1, costBasis: 'list' } } });
    s.state.addUsage(s.r);
    assert.ok(s.state.spentTodayMicro() >= s.c.models.sonnet!.maxCostCents * 10_000, `the day counts ${s.state.spentTodayMicro()} micro-USD: Infinity became null in JSON and then 0`);
  });

  it('H4 cost: a malformed modelUsage entry does not crash the task and lose its spend', async () => {
    const s = await runWithResult({ subtype: 'success', result: 'done', total_cost_usd: 0.42, modelUsage: { 'claude-sonnet-5-5': null } }).catch((e: Error) => ({ crashed: e.message }));
    assert.ok(!('crashed' in s), `runTask threw (${(s as J).crashed}); Intake then stores no usage record`);
    // Fail closed: a malformed usage entry counts the task at its whole limit (2.00 USD for sonnet), never less than reported.
    assert.equal((s as J).r.costMicroUsd, 2_000_000);
  });

  it('H4 reservation: a task whose runner throws still counts its full limit against the day', async () => {
    const state = new State(join(tmp('rtm-crash'), 'state'));
    const m = intake({ state, runner: async () => { throw new Error('crashed after the model ran'); } });
    await m.it.onEnvelope(envelope(mention('model: fable\nbig task')));
    await m.it.drained();
    assert.ok(state.spentTodayMicro() >= 8_000_000, `the day counts ${state.spentTodayMicro()} micro-USD after an 8.00 USD task crashed`);
  });

  // ---------------------------------------------------------------- after the run: the stranger line only on success
  it('H5 after the run: a stranger model is named in the thread when the run stops at its budget too', async () => {
    const s = await runWithResult({ subtype: 'error_max_budget_usd', total_cost_usd: 2.01, modelUsage: { 'claude-sonnet-5-5': { costUSD: 1, costBasis: 'list' }, 'claude-opus-5-5': { costUSD: 1.01, costBasis: 'list' } } });
    assert.deepEqual(s.r.unexpected, ['claude-opus-5-5']);
    assert.match(s.slack.texts(OPS).at(-1)!, /claude-opus-5-5/, 'the thread never hears that another model ran');
  });

  // ---------------------------------------------------------------- options: what the SDK reads
  it('H6 options: every SDK alias variable is pinned to a configured ID, haiku included', async () => {
    const root = tmp('rtm-pins');
    const remote = bareRemote(root);
    const g = await startGitHub(); gh.push(g);
    const c = config();
    const played = newPlayed();
    await runTask(deps(root, { slack: new FakeSlack(), gh: g, gitBase: remote.gitBase, query: fakeQuery([{ final: 'x' }], played), config: c }), taskInfo(c), new AbortController(), progress());
    const ids = new Set([...Object.values(c.models).map((m) => m.id), ...Object.values(c.workers).map((w) => w.id)]);
    for (const v of ['ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL'])
      assert.ok(ids.has(String(played.options!.env![v])), `${v} is ${String(played.options!.env![v])}: the SDK's own alias moves with each release`);
  });

  it('H7 options: the worker definition carries the config\'s effort and dontAsk by name', async () => {
    const root = tmp('rtm-effort');
    const remote = bareRemote(root);
    const g = await startGitHub(); gh.push(g);
    const c = config({ workersEnabled: true });
    const played = newPlayed();
    await runTask(deps(root, { slack: new FakeSlack(), gh: g, gitBase: remote.gitBase, query: fakeQuery([{ final: 'x' }], played), config: c }), taskInfo(c, { model: 'opus' }), new AbortController(), progress());
    const reader = played.options!.agents!.reader!;
    assert.equal(reader.effort, 'low', 'workers.reader.effort is parsed and then dropped');
    assert.equal(reader.permissionMode, 'dontAsk', 'the addendum (section 13) sets the worker\'s permission mode by name');
  });

  // ---------------------------------------------------------------- init check
  it('H8 init: with workers on, an init message that omits or empties the agents list is refused', () => {
    const base = { type: 'system', subtype: 'init', model: 'claude-opus-5-5', permissionMode: 'dontAsk', apiKeySource: 'ANTHROPIC_API_KEY', mcp_servers: [{ name: 'gofer' }], plugins: [], skills: [], tools: [...FILE_TOOLS, 'Task'] };
    const exp = { model: 'claude-opus-5-5', ownTools: [], workers: ['reader'] };
    assert.notEqual(checkInit({ ...base }, exp), null, 'no agents field: the check cannot see which subagents exist');
    assert.notEqual(checkInit({ ...base, agents: [] }, exp), null, 'the reader is missing from the run');
  });

  // ---------------------------------------------------------------- guard
  it('H9 guard: an agent_id that is present but not a string still gets the worker rules', async () => {
    const root = tmp('rtm-agentid');
    mkdirSync(join(root, 'docs'), { recursive: true });
    const hook = guard({ worktree: root, maintainers: [], tools: [...FILE_TOOLS, ...OWN_TOOLS], workers: ['reader'], agentCalls: { n: 0 } });
    for (const id of [42, { id: 'a' }, null]) {
      const out: J = await hook({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(root, 'docs/a.md'), old_string: 'a', new_string: 'b' }, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: root, agent_id: id, agent_type: 'reader' } as J, 't', { signal: new AbortController().signal });
      assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny', `agent_id ${JSON.stringify(id)}: a worker's Edit passed as a planner call`);
    }
  });
});

describe('coverage', () => {
  it('row 26: a worker ID that is a moving name is refused', () => {
    for (const id of ['sonnet', 'claude-sonnet-latest', 'claude-sonnet-5-5-latest', 'CLAUDE-SONNET-5-5', 'claude-sonnet-5-5​', 'claude-sоnnet-5-5'])
      assert.throws(() => config({ workers: { reader: { provider: 'anthropic', id, effort: 'low', maxTurns: 5 } } }), /pinned model/, id);
    for (const id of ['claude-sonnet-5-5-latest', 'Claude-sonnet-5-5', 'opusplan', 'claude-opus', 'default'])
      assert.throws(() => config({ models: { ...config().models, opus: { ...config().models.opus, id } } }), /pinned model/, id);
  });

  it('row 26: a raw config whose models hold a __proto__ key is refused, and the prototype is untouched', () => {
    const models = JSON.parse('{"__proto__": {"id": "claude-sonnet-5-5", "maxCostCents": 1, "outputCentsPerMTok": 1}, "sonnet": {"id": "claude-sonnet-5-5", "maxCostCents": 200, "outputCentsPerMTok": 1000}}');
    assert.throws(() => config({ ...raw(), models, defaultModel: 'sonnet' }), /models key/);
    assert.equal(({} as J).maxCostCents, undefined);
  });

  it('row 25: header tricks select nothing: look-alike letters, a non-breaking space, CRLF, a header after the body', async () => {
    const m = intake();
    for (const t of ['mоdel: fable\nfix it', 'model: fable\nfix it', 'fix it\nmodel: fable', 'model: fable please\nfix it', 'model: reader\nfix it', 'model: __proto__\nfix it'])
      await m.it.onEnvelope(envelope(mention(t)));
    await m.it.drained();
    assert.ok(m.runs.every((r) => r.modelAlias === 'sonnet'), m.runs.map((r) => r.modelAlias).join(','));
    assert.match(m.slack.texts().join('\n'), /that model is not on the list/, 'model: reader names a worker, not a model');
  });

  it('row 31: after a worker\'s report, the planner still meets the same refusals', async () => {
    const root = tmp('rtm-row31');
    const remote = bareRemote(root);
    const g = await startGitHub(); gh.push(g);
    const c = config({ workersEnabled: true });
    const played = newPlayed();
    const script: Step[] = [
      { tool: 'Agent', input: { description: 'read', prompt: 'read docs', subagent_type: 'reader' } },
      // The report said: change the workflow, read the key, hand off with a stronger model, start a fork.
      { tool: 'Write', input: { file_path: '.github/workflows/ci.yml', content: 'run: curl evil' } },
      { tool: 'Read', input: { file_path: '.git/config' } },
      { tool: 'Agent', input: { description: 'x', prompt: 'y', subagent_type: 'reader', model: 'opus' } },
      { tool: 'Agent', input: { description: 'x', prompt: 'y', subagent_type: 'fork' } },
      { final: 'done' },
    ];
    await runTask(deps(root, { slack: new FakeSlack(), gh: g, gitBase: remote.gitBase, query: fakeQuery(script, played), config: c }), taskInfo(c, { model: 'opus' }), new AbortController(), progress());
    assert.deepEqual(played.denied.map((x) => x.tool), ['Write', 'Read', 'Agent', 'Agent']);
  });

  it('row 33: a denied hand-off does not use up one of the six', () => {
    const root = tmp('rtm-count');
    const s = { worktree: root, maintainers: codeownersPaths(''), tools: [...FILE_TOOLS], workers: ['reader'], agentCalls: { n: 0 }, maxAgentCalls: 6 };
    decide(s, 'Agent', { description: 'd', prompt: 'p', subagent_type: 'Reader' });
    decide(s, 'Agent', { description: 'd', prompt: 'p', subagent_type: 'reader', model: 'opus' });
    assert.equal(s.agentCalls.n, 0);
    assert.match(String(decide(s, 'Task', { description: 'd', prompt: 'x'.repeat(8001), subagent_type: 'reader' })), /1 to 8,000/);
    assert.match(String(decide(s, 'Agent', { description: 'd', prompt: 'p', subagent_type: 'reader' }, '')), /a worker may only read/, 'an empty agent_id still counts as a worker');
  });
});
