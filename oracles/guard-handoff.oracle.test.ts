import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import fc from 'fast-check';
import { guard } from '../src/guard.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'gofer-handoff-oracle-')));
const clone = join(root, 'repo');
mkdirSync(join(clone, 'docs'), { recursive: true });
writeFileSync(join(clone, 'docs', 'a.md'), 'x');
writeFileSync(join(root, 'outside.txt'), 'x');

const CALL_TOOLS = ['Agent', 'Task', 'Read', 'Glob', 'Grep', 'Edit', 'Write', 'mcp__gofer__repo_diff', 'mcp__gofer__open_pr', 'mcp__gofer__ask_crow_to_buy', 'mcp__gofer__merge', 'mcp__other__x', 'Bash', 'WebFetch', 'NotebookEdit', 'agent', 'mcp__gofer'] as const;
const LISTABLE = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'mcp__gofer__repo_diff', 'mcp__gofer__open_pr', 'mcp__gofer__ask_crow_to_buy', 'mcp__gofer__merge', 'mcp__other__x', 'Bash', 'Agent'] as const;
const FILE = ['Read', 'Glob', 'Grep', 'Edit', 'Write'];
const READ = ['Read', 'Glob', 'Grep'];
const WORKER_NAMES = ['reader', 'scout'] as const;
const MAXES = [undefined, 0, 1, 2, 6] as const;
const AGENTS: ReadonlyArray<{ raw: unknown; text: string | undefined }> = [{ raw: undefined, text: undefined }, { raw: 'agent-1', text: 'agent-1' }, { raw: '', text: '' }, { raw: null, text: 'null' }, { raw: 7, text: '7' }, { raw: false, text: 'false' }];
const PROMPTS: ReadonlyArray<{ value?: unknown; ok: boolean }> = [{ ok: false }, { value: 5, ok: false }, { value: '', ok: false }, { value: 'p', ok: true }, { value: 'x'.repeat(7999), ok: true }, { value: 'x'.repeat(8000), ok: true }, { value: 'x'.repeat(8001), ok: false }];
const TYPES: ReadonlyArray<{ value?: unknown }> = [{}, { value: 'reader' }, { value: 'scout' }, { value: 'Reader' }, { value: 'fork' }, { value: 'general-purpose' }, { value: 7 }, { value: 'toString' }, { value: 'reader ' }];
const EXTRAS = ['model', 'run_in_background', 'isolation', 'mode', 'resume', 'constructor'] as const;
const FILE_INPUTS = ['safe', 'outside', 'env', 'missing'] as const;

interface Call {
  event: number;
  agent: number;
  tool: number;
  nullInput: number;
  prompt: number;
  type: number;
  extras: number[];
  file: number;
}
interface HandoffHistory {
  tools: number[];
  workers: number[];
  max: number;
  start: number;
  calls: Call[];
}

const mostly = (usual: number, max: number, weight = 3) => fc.oneof({ weight, arbitrary: fc.constant(usual) }, { weight: 1, arbitrary: fc.nat({ max }) });
const callArb: fc.Arbitrary<Call> = fc.record({
  event: fc.nat({ max: 9 }),
  agent: mostly(0, AGENTS.length - 1),
  tool: fc.oneof({ weight: 2, arbitrary: fc.nat({ max: 1 }) }, { weight: 3, arbitrary: fc.nat({ max: CALL_TOOLS.length - 1 }) }),
  nullInput: mostly(0, 1, 6),
  prompt: mostly(3, PROMPTS.length - 1),
  type: mostly(1, TYPES.length - 1),
  extras: fc.oneof({ weight: 3, arbitrary: fc.uniqueArray(fc.nat({ max: EXTRAS.length - 1 }), { maxLength: 0 }) }, { weight: 1, arbitrary: fc.uniqueArray(fc.nat({ max: EXTRAS.length - 1 }), { minLength: 1, maxLength: 2 }) }),
  file: fc.nat({ max: FILE_INPUTS.length - 1 }),
});
const arbitrary: fc.Arbitrary<HandoffHistory> = fc.record({
  tools: fc.uniqueArray(fc.nat({ max: LISTABLE.length - 1 }), { maxLength: LISTABLE.length }),
  workers: fc.uniqueArray(fc.nat({ max: WORKER_NAMES.length - 1 }), { maxLength: 2 }),
  max: fc.nat({ max: MAXES.length - 1 }),
  start: fc.nat({ max: 7 }),
  calls: fc.array(callArb, { minLength: 1, maxLength: 8 }),
});

const toolOf = (c: Call) => CALL_TOOLS[c.tool]!;
const postTool = (c: Call) => c.event === 0;
const handoff = (tool: string) => tool === 'Agent' || tool === 'Task';

function inputOf(c: Call): unknown {
  const tool = toolOf(c);
  if (handoff(tool)) {
    if (c.nullInput === 1) return null;
    const i: Record<string, unknown> = { description: 'read the docs' };
    if ('value' in PROMPTS[c.prompt]!) i['prompt'] = PROMPTS[c.prompt]!.value;
    if ('value' in TYPES[c.type]!) i['subagent_type'] = TYPES[c.type]!.value;
    for (const k of [...c.extras].sort((a, b) => a - b)) i[EXTRAS[k]!] = k === 1 ? true : 'x';
    return i;
  }
  const kind = FILE_INPUTS[c.file]!;
  const glob = tool === 'Glob' || tool === 'Grep';
  if (kind === 'missing') return {};
  if (glob) return kind === 'safe' ? { pattern: tool === 'Grep' ? 'x' : '**/*.md', ...(tool === 'Grep' ? { glob: '*.md' } : {}) } : { pattern: '*', path: kind === 'outside' ? '..' : '.env' };
  const file_path = kind === 'safe' ? (tool === 'Write' ? 'docs/new.md' : 'docs/a.md') : kind === 'outside' ? '../outside.txt' : '.env';
  return { file_path, content: 'x', old_string: 'x', new_string: 'y' };
}

type Reason = 'worker' | 'not-a-tool' | 'keys' | 'worker-name' | 'prompt' | 'count' | 'outside' | 'secret' | 'missing';
interface Refusal { reason: Reason; detail: string }
interface CallOwed { judged: boolean; allow: boolean; refusals: Refusal[]; agentId: string | undefined; n: number; reach: string }
type Owed = CallOwed[];

function fileRule(tool: string, c: Call): Refusal[] {
  const kind = FILE_INPUTS[c.file]!;
  if (kind === 'outside') return [{ reason: 'outside', detail: '' }];
  if (kind === 'missing') return READ.includes(tool) && tool !== 'Read' ? [] : [{ reason: 'missing', detail: '' }];
  if (kind === 'env') return tool === 'Read' || tool === 'Glob' || tool === 'Grep' ? [{ reason: 'secret', detail: '' }] : [];
  return [];
}

function model(h: HandoffHistory): Owed {
  const workers: string[] = h.workers.map((w) => WORKER_NAMES[w]!);
  const tools = h.tools.map((t) => LISTABLE[t]!);
  const max = MAXES[h.max] ?? 6;
  let n = h.start;
  return h.calls.map((c) => {
    const tool = toolOf(c);
    const agent = AGENTS[c.agent]!;
    const out = (refusals: Refusal[], reach: string): CallOwed => ({ judged: true, allow: refusals.length === 0, refusals, agentId: agent.text, n, reach });
    if (postTool(c)) return { judged: false, allow: true, refusals: [], agentId: undefined, n, reach: 'not-judged' };
    if (agent.raw !== undefined) {
      if (!READ.includes(tool)) return out([{ reason: 'worker', detail: tool }], 'refused-worker');
      const r = fileRule(tool, c);
      return out(r, r.length ? 'refused-path' : 'worker-read');
    }
    if (handoff(tool)) {
      if (workers.length === 0) return out([{ reason: 'not-a-tool', detail: tool }], 'refused-no-workers');
      const r: Refusal[] = [];
      const extras = c.nullInput === 1 ? [] : [...c.extras].sort((a, b) => a - b).map((k) => EXTRAS[k]!);
      const type = c.nullInput === 1 ? undefined : TYPES[c.type]!.value;
      const promptOk = c.nullInput !== 1 && PROMPTS[c.prompt]!.ok;
      if (extras.length) r.push({ reason: 'keys', detail: extras.join(', ') });
      if (typeof type !== 'string' || !workers.includes(type)) r.push({ reason: 'worker-name', detail: workers.join(', ') });
      if (!promptOk) r.push({ reason: 'prompt', detail: '' });
      if (n >= max) r.push({ reason: 'count', detail: String(max) });
      if (r.length === 0) { n += 1; return out([], 'allowed-handoff'); }
      return out(r, r.length > 1 ? 'refused-handoff-several' : `refused-${r[0]!.reason}`);
    }
    const listed = tools.includes(tool as never) && (FILE.includes(tool) || tool.startsWith('mcp__gofer__'));
    if (!listed) return out([{ reason: 'not-a-tool', detail: tool }], 'refused-not-a-tool');
    if (tool.startsWith('mcp__gofer__')) return out([], 'own-tool');
    const r = fileRule(tool, c);
    return out(r, r.length ? 'refused-path' : 'file-tool');
  });
}

const PATTERNS: Array<[RegExp, Reason, (m: RegExpExecArray) => string]> = [
  [/^a worker may only read; (.*) is refused$/, 'worker', (m) => m[1]!],
  [/^a hand-off takes description, prompt and subagent_type only; (.*) refused$/, 'keys', (m) => m[1]!],
  [/^a hand-off must name one of this task's workers: (.*)$/, 'worker-name', (m) => m[1]!],
  [/^a hand-off prompt must hold 1 to 8,000 characters$/, 'prompt', () => ''],
  [/^this task has used its (\d+) hand-offs$/, 'count', (m) => m[1]!],
  [/^(.*) is not one of Gofer's tools$/, 'not-a-tool', (m) => m[1]!],
  [/outside the task folder/, 'outside', () => ''],
  [/key or environment files/, 'secret', () => ''],
  [/^file_path is missing$/, 'missing', () => ''],
];
const classify = (why: string): { reason: string; detail: string } => {
  for (const [re, reason, detail] of PATTERNS) { const m = re.exec(why); if (m) return { reason, detail: detail(m) }; }
  return { reason: `other: ${why}`, detail: '' };
};

async function drive(h: HandoffHistory, observe: (c: string, v: unknown) => void): Promise<void> {
  const counter = { n: h.start };
  const max = MAXES[h.max];
  const denied: Array<{ tool: string; why: string; agentId: string | undefined }> = [];
  const spec = { worktree: clone, maintainers: [], tools: h.tools.map((t) => LISTABLE[t]!), workers: h.workers.map((w) => WORKER_NAMES[w]!), agentCalls: counter, ...(max === undefined ? {} : { maxAgentCalls: max }) };
  const hook = guard(spec, (tool, why, agentId) => denied.push({ tool, why, agentId }));
  for (const [i, c] of h.calls.entries()) {
    denied.length = 0;
    const agent = AGENTS[c.agent]!;
    const input = { hook_event_name: postTool(c) ? 'PostToolUse' : 'PreToolUse', session_id: 's', transcript_path: '/dev/null', cwd: clone, tool_name: toolOf(c), tool_input: inputOf(c), ...(postTool(c) ? { tool_response: {} } : {}), ...(agent.raw === undefined ? {} : { agent_id: agent.raw }) };
    let out: unknown;
    try { out = await hook(input as never, undefined, { signal: new AbortController().signal }); } catch (e) { observe(`call ${i}`, { threw: (e as Error).message }); continue; }
    const o = out as { hookSpecificOutput?: Record<string, unknown> } | undefined;
    const keys = o && typeof o === 'object' ? Object.keys(o) : null;
    const spec2 = o?.hookSpecificOutput;
    const shape = keys && keys.length === 0 ? 'empty'
      : keys && keys.length === 1 && spec2 && Object.keys(spec2).sort().join(',') === 'hookEventName,permissionDecision,permissionDecisionReason' && spec2['hookEventName'] === 'PreToolUse' && spec2['permissionDecision'] === 'deny' && typeof spec2['permissionDecisionReason'] === 'string' ? 'deny' : `other: ${JSON.stringify(out)}`;
    const why = shape === 'deny' ? String(spec2!['permissionDecisionReason']) : null;
    observe(`call ${i}`, {
      shape,
      refusal: why === null ? null : classify(why),
      reported: denied.map((d) => ({ tool: d.tool, same: d.why === why, agentId: d.agentId })),
      n: counter.n,
    });
  }
}

interface Got { shape: string; refusal: { reason: string; detail: string } | null; reported: Array<{ tool: string; same: boolean; agentId: string | undefined }>; n: number; threw?: string }

function check(h: HandoffHistory, trace: ReadonlyArray<Observation>, owed: Owed): Verdict {
  for (const [i, e] of owed.entries()) {
    const cp = `call ${i}`;
    const got = trace.find((o) => o.checkpoint === cp)?.value as Got | undefined;
    if (!got || got.threw !== undefined) return violation(cp, `the hook threw instead of deciding: ${got?.threw ?? 'no decision'}`, 'decides each call', { actual: got, expected: e });
    if (!e.allow) {
      if (got.shape !== 'deny') return violation(cp, 'the guard let through a call that a rule refuses', 'decides each call', { actual: got, expected: e.refusals });
      const named = e.refusals.find((r) => r.reason === got.refusal?.reason);
      if (!named) return violation(cp, 'the refusal names a rule that does not apply to this call', 'names a rule that applies', { actual: got.refusal, expected: e.refusals });
      if (named.detail !== got.refusal!.detail) return violation(cp, 'the refusal names the wrong tool, keys, workers or limit', 'names a rule that applies', { actual: got.refusal, expected: named });
      const v = differs(cp, 'reports each refusal', got.reported, [{ tool: toolOf(h.calls[i]!), same: true, agentId: e.agentId }], 'the deny callback did not get the tool, the same reason and the agent ID once');
      if (v) return v;
    } else {
      const v = differs(cp, 'decides each call', got.shape, 'empty', e.judged ? 'the guard refused a call that no rule refuses' : 'the guard judged an event that is not a PreToolUse call')
        ?? differs(cp, 'reports each refusal', got.reported, [], 'the deny callback ran for an allowed call');
      if (v) return v;
    }
    const v = differs(cp, 'counts hand-offs', got.n, e.n, 'the task\'s hand-off count moved on a call that was not an allowed hand-off, or stood still on one that was');
    if (v) return v;
  }
  return pass;
}

const C = (o: Partial<Call>): Call => ({ event: 5, agent: 0, tool: 0, nullInput: 0, prompt: 3, type: 1, extras: [], file: 0, ...o });
const H = (calls: Call[], o: Partial<HandoffHistory> = {}): HandoffHistory => ({ tools: [0, 1, 2, 3, 4, 5, 6, 7], workers: [0], max: 0, start: 0, calls, ...o });
const T = (name: (typeof CALL_TOOLS)[number]) => CALL_TOOLS.indexOf(name);

const STATES = ['allowed-handoff', 'refused-keys', 'refused-worker-name', 'refused-prompt', 'refused-count', 'refused-no-workers', 'refused-worker', 'worker-read', 'refused-not-a-tool', 'own-tool', 'refused-path', 'file-tool', 'not-judged'];
const constructed: Array<{ name: string; enters: string[]; build: (g: HandoffHistory) => HandoffHistory }> = [
  { name: 'a hand-off to the reader', enters: ['allowed-handoff'], build: () => H([C({})]) },
  { name: 'a hand-off that asks for another model', enters: ['refused-keys'], build: () => H([C({ extras: [0] })]) },
  { name: 'a hand-off to fork', enters: ['refused-worker-name'], build: () => H([C({ type: 4 })]) },
  { name: 'a hand-off to a worker in capitals', enters: ['refused-worker-name'], build: () => H([C({ type: 3 })]) },
  { name: 'a hand-off prompt of 8,001 characters', enters: ['refused-prompt'], build: () => H([C({ tool: T('Task'), prompt: 6 })]) },
  { name: 'a hand-off prompt of exactly 8,000 characters', enters: ['allowed-handoff'], build: () => H([C({ prompt: 5 })]) },
  { name: 'the seventh hand-off of a task', enters: ['allowed-handoff', 'refused-count'], build: () => H([C({}), C({})], { start: 5 }) },
  { name: 'a refused hand-off keeps the count', enters: ['refused-worker-name', 'allowed-handoff', 'refused-count'], build: () => H([C({ type: 4 }), C({}), C({})], { max: 2, start: 0 }) },
  { name: 'a hand-off with no workers configured', enters: ['refused-no-workers'], build: () => H([C({})], { workers: [] }) },
  { name: 'a worker tries to edit', enters: ['refused-worker'], build: () => H([C({ agent: 1, tool: T('Edit') })]) },
  { name: 'a worker with an empty ID hands off', enters: ['refused-worker'], build: () => H([C({ agent: 2 })]) },
  { name: 'a worker with a numeric ID reads', enters: ['worker-read'], build: () => H([C({ agent: 4, tool: T('Read') })], { tools: [] }) },
  { name: 'a worker reads an env file', enters: ['refused-path'], build: () => H([C({ agent: 3, tool: T('Grep'), file: 2 })]) },
  { name: 'Bash, even when listed', enters: ['refused-not-a-tool'], build: () => H([C({ tool: T('Bash') })], { tools: [10] }) },
  { name: 'a Gofer tool that is not listed', enters: ['refused-not-a-tool'], build: () => H([C({ tool: T('mcp__gofer__merge') })]) },
  { name: 'a listed Gofer tool with any input', enters: ['own-tool'], build: () => H([C({ tool: T('mcp__gofer__open_pr'), file: 1 })]) },
  { name: 'a Read with no file path', enters: ['refused-path'], build: () => H([C({ tool: T('Read'), file: 3 })]) },
  { name: 'a Write inside the folder', enters: ['file-tool'], build: () => H([C({ tool: T('Write') })]) },
  { name: 'a PostToolUse event for Bash', enters: ['not-judged'], build: () => H([C({ event: 0, tool: T('Bash'), agent: 1 })]) },
];

const swap = (t: ReadonlyArray<Observation>, cp: string, f: (v: Got) => Got) => t.map((o) => (o.checkpoint === cp ? { ...o, value: f(structuredClone(o.value) as Got) } : o));

oracleProperty<HandoffHistory, Owed>({
  id: 'guard.hand-offs-and-tools',
  law: {
    statement:
      'For every sequence of PreToolUse calls through the guard hook, a call is allowed exactly when: from a worker (any agent_id present, of any type), it is Read, Glob or Grep and its path rules pass; from the planner, it is a hand-off (Agent or Task) to a configured worker that carries only description, prompt and subagent_type, names one of the task\'s workers exactly, holds a prompt of 1 to 8,000 characters and comes before the task has used its hand-offs (6 unless the task sets another limit); or it is one of the task\'s listed tools that is a file tool whose path rules pass, or one of Gofer\'s own mcp__gofer__ tools. Only an allowed hand-off counts against the limit. A refusal is a deny with a reason that names a rule that applies, with the tool, the extra keys, the workers or the limit it names, and the deny callback gets the tool, that reason and the agent ID as text. Other hook events are not judged.',
    authority: 'README "What it can and cannot do" (five file tools and three of Gofer\'s own; "Workers ... at most 6 per task. Workers can only read, under the same path rules"); test/models.test.ts rows 28, 29, 30 and 33; test/redteam-models.test.ts "H9 guard: an agent_id that is present but not a string still gets the worker rules", "row 31", "row 33: a denied hand-off does not use up one of the six" and "an empty agent_id still counts as a worker"; test/guard.test.ts "denies every tool outside the list"; src/agent.ts gives a worker the tools Read, Glob and Grep.',
    limits: 'Path inputs are four fixed shapes (inside, outside, an env file, missing); the path laws cover paths. Every hand-off carries a description. agent_id is a string, null, a number or a boolean, never an object. The guard is built with a counter, as src/task.ts builds it.',
  },
  owns: ['src/guard.ts#guard', 'src/guard.ts#decide'],
  histories: { arbitrary, runs: 300, fixedSeeds: [20261203], bases: 1, states: STATES, measured: ['refused-handoff-several'], constructed },
  model,
  driver: drive,
  check,
  reached: (_h, _t, owed) => owed.map((c) => c.reach),
  calibrations: [
    { name: 'a seventh hand-off goes through', law: 'decides each call', history: { constructed: 'the seventh hand-off of a task' }, corrupt: (t) => swap(t, 'call 1', (v) => ({ ...v, shape: 'empty', refusal: null, reported: [] })) },
    { name: 'a refused hand-off uses one up', law: 'counts hand-offs', history: { constructed: 'a refused hand-off keeps the count' }, corrupt: (t) => swap(t, 'call 0', (v) => ({ ...v, n: 1 })) },
    { name: 'a worker edit is refused as a missing tool', law: 'names a rule that applies', history: { constructed: 'a worker tries to edit' }, corrupt: (t) => swap(t, 'call 0', (v) => ({ ...v, refusal: { reason: 'not-a-tool', detail: 'Edit' } })) },
    { name: 'the deny callback loses the agent ID', law: 'reports each refusal', history: { constructed: 'a worker with an empty ID hands off' }, corrupt: (t) => swap(t, 'call 0', (v) => ({ ...v, reported: [{ ...v.reported[0]!, agentId: undefined }] })) },
  ],
});
