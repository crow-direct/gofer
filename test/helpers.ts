import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { BuyWaiter } from '../src/buy.ts';
import { parseConfig, type Config } from '../src/config.ts';
import { writeAskpass, type GitEnv } from '../src/git.ts';
import { GitHub } from '../src/github.ts';
import { State } from '../src/log.ts';
import type { Slack, SlackFile } from '../src/slack.ts';
import type { Deps } from '../src/task.ts';
import { toolDefs } from '../src/tools.ts';

type J = any;

export const tmp = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), `ops-agent-${name}-`)));

export const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

export const MEMBER = 'U0EXAMPLE01';
export const OPS = 'C0OPSCHAN1';
export const PROC = 'C0EXAMPLE01';
export const CROW_USER = 'U0EXAMPLE02';
export const CROW_BOT = 'B0CROWBOT1';
export const AGENT_USER = 'U0AGENTBOT';

export function config(over: Record<string, unknown> = {}): Config {
  return parseConfig({
    teamId: 'T0EXAMPLE01',
    opsChannels: [OPS],
    members: [MEMBER],
    repos: { crow: { owner: 'rafaeldavid', name: 'crow', base: 'main', public: true }, private: { owner: 'rafaeldavid', name: 'crow-ops-private', base: 'main', public: false } },
    defaultRepo: 'crow',
    github: { clientId: 'Iv23liTEST1234' },
    buy: { channel: PROC, crowBotUserId: CROW_USER, crowBotId: CROW_BOT, token: { symbol: 'tUSDC', decimals: 6 }, maxPricePerRequest: '3000000', maxPerTask: 1, maxPerDay: 5, waitSec: 10, inPrivateRepoTasks: false },
    models: {
      sonnet: { id: 'claude-sonnet-5-5', effort: 'medium', maxCostCents: 200, outputCentsPerMTok: 1000 },
      opus: { id: 'claude-opus-5-5', effort: 'medium', maxCostCents: 400, outputCentsPerMTok: 2000, workers: ['reader'] },
      fable: { id: 'claude-fable-5-2', effort: 'medium', maxCostCents: 800, outputCentsPerMTok: 4000, workers: ['reader'] },
    },
    defaultModel: 'sonnet',
    workers: { reader: { provider: 'anthropic', id: 'claude-sonnet-5-5', effort: 'low', maxTurns: 15 } },
    workersEnabled: false,
    limits: { maxTurns: 40, maxWallSec: 1200, maxCostCentsPerDay: 1000, maxTaskChars: 4000, queue: 5 },
    linkAllowlist: ['github.com'],
    ...over,
  });
}

export class FakeSlack implements Slack {
  posts: Array<{ channel: string; text: string; thread_ts?: string; ts: string }> = [];
  ephemerals: Array<{ channel: string; user: string; text: string }> = [];
  private n = 1764669600;
  onPost: ((p: { channel: string; text: string; thread_ts?: string; ts: string }) => void) | null = null;
  async authTest() { return { userId: AGENT_USER, teamId: 'T0EXAMPLE01', botId: 'B0AGENT001' }; }
  async openSocket() { return 'ws://unused'; }
  async post(m: { channel: string; text: string; thread_ts?: string }) { const ts = `${this.n++}.000100`; const p = { ...m, ts }; this.posts.push(p); this.onPost?.(p); return ts; }
  async ephemeral(m: { channel: string; user: string; text: string }) { this.ephemerals.push(m); }
  async permalink(channel: string, ts: string) { return `https://example.slack.com/archives/${channel}/p${ts.replace('.', '')}`; }
  files = new Map<string, { info: SlackFile; bytes: Buffer }>();
  downloads: string[] = [];
  async fileInfo(id: string) { const f = this.files.get(id); if (!f) throw new Error('Slack files.info answered file_not_found'); return f.info; }
  async download(url: string, maxBytes: number) {
    this.downloads.push(url);
    const f = [...this.files.values()].find((x) => x.info.url === url);
    if (!f) throw new Error('Slack file download answered HTTP 404');
    if (f.bytes.length > maxBytes) throw new Error(`Slack file download answered a file over ${maxBytes} bytes`);
    return f.bytes;
  }
  texts(channel?: string) { return this.posts.filter((p) => !channel || p.channel === channel).map((p) => p.text); }
}

export interface GhStandIn { base: string; requests: Array<{ method: string; path: string; body: J; auth: string }>; tokens: string[]; failPush?: boolean; noDrafts?: boolean; installs?: string[]; prOwner?: string; close(): Promise<void>; status: Record<string, number> }

export async function startGitHub(): Promise<GhStandIn> {
  const requests: GhStandIn['requests'] = [];
  const tokens: string[] = [];
  let n = 0;
  const status: Record<string, number> = {};
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
      const path = (req.url ?? '').split('?')[0]!;
      requests.push({ method: req.method ?? '', path, body, auth: String(req.headers.authorization ?? '') });
      const send = (code: number, j: J) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(j === null ? '' : JSON.stringify(j)); };
      const forced = status[`${req.method} ${path.replace(/\d+/g, 'N')}`];
      if (forced) return send(forced, { message: 'forced' });
      if (req.method === 'GET' && path === '/app/installations') return send(200, (stand.installs ?? ['rafaeldavid']).map((login, i) => ({ id: 42 + i, account: { login } })));
      if (req.method === 'POST' && /^\/app\/installations\/4\d\/access_tokens$/.test(path)) { const t = `ghs_standin${String(++n).padStart(30, '0')}`; tokens.push(t); return send(201, { token: t, expires_at: '2026-12-02T23:00:00Z' }); }
      if (req.method === 'DELETE' && path === '/installation/token') { res.writeHead(204); res.end(); return; }
      if (req.method === 'GET' && path === '/installation/repositories') return send(200, { repositories: [{ full_name: 'rafaeldavid/crow' }] });
      if (req.method === 'POST' && /\/pulls$/.test(path) && body?.draft === true && stand.noDrafts) return send(422, { message: 'Validation Failed', errors: [{ resource: 'PullRequest', code: 'custom', message: 'Draft pull requests are not supported in this repository.' }] });
      const pulls = /^\/repos\/([^/]+)\/([^/]+)\/pulls$/.exec(path);
      if (req.method === 'POST' && pulls) return send(201, { number: 913, html_url: `https://github.com/${stand.prOwner ?? pulls[1]}/${pulls[2]}/pull/913` });
      if (req.method === 'POST' && /\/labels$/.test(path)) return send(200, [{ name: 'agent' }]);
      send(404, { message: 'Not Found' });
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const stand: GhStandIn = { base: `http://127.0.0.1:${(server.address() as J).port}`, requests, tokens, status, close: () => new Promise<void>((ok) => server.close(() => ok())) };
  return stand;
}

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, stdio: ['ignore', 'pipe', 'pipe'] }).toString();

export function bareRemote(root: string, files: Record<string, string> = {}): { gitBase: string; bare: string; read: (ref: string, path: string) => string; refs: () => string } {
  const seed = join(root, 'seed');
  mkdirSync(seed, { recursive: true });
  sh(seed, 'init', '-q', '-b', 'main');
  const all: Record<string, string> = { 'README.md': '# Crow\n\nHello.\n', 'docs/quickstart.md': 'Step 1.\nStep 3: teh typo.\n', 'CLAUDE.md': '# Rules\n', '.github/workflows/ci.yml': 'name: ci\n', '.github/CODEOWNERS': '/spec/ @rafaeldavid\n/contracts/ @rafaeldavid\n', 'spec/a.json': '{}\n', ...files };
  for (const [p, t] of Object.entries(all)) { mkdirSync(dirname(join(seed, p)), { recursive: true }); writeFileSync(join(seed, p), t); }
  symlinkSync('/etc/hosts', join(seed, 'hosts-link'));
  sh(seed, 'add', '-A');
  sh(seed, '-c', 'user.name=seed', '-c', 'user.email=seed@example.com', 'commit', '-q', '-m', 'seed');
  const bare = join(root, 'remote', 'rafaeldavid', 'crow.git');
  mkdirSync(dirname(bare), { recursive: true });
  sh(root, 'clone', '-q', '--bare', seed, bare);
  return {
    gitBase: `file://${join(root, 'remote')}`,
    bare,
    read: (ref, path) => sh(bare, 'show', `${ref}:${path}`),
    refs: () => sh(bare, 'for-each-ref', '--format=%(refname)'),
  };
}

export function deps(root: string, o: { slack: FakeSlack; gh: GhStandIn; gitBase: string; query: Deps['query']; config?: Config; state?: State; waiter?: BuyWaiter | null; logs?: Array<[string, J]> }): Deps {
  const c = o.config ?? config();
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const git: GitEnv = { home, askpass: writeAskpass(join(root, 'state')), protocol: 'file' };
  return {
    config: c,
    slack: o.slack,
    github: new GitHub({ clientId: c.github.clientId, readKey: () => PEM, base: o.gh.base }),
    state: o.state ?? new State(join(root, 'state')),
    waiter: o.waiter === undefined ? (c.buy ? new BuyWaiter(c.buy) : null) : o.waiter,
    log: (event, fields) => o.logs?.push([event, fields]),
    query: o.query,
    git,
    gitBase: o.gitBase,
    dirs: { work: join(root, 'work'), home, claudeConfig: join(root, 'claude'), mirrors: join(root, 'mirrors') },
    anthropicKey: 'sk-ant-test-not-a-real-key',
  };
}

export type Step = { tool: string; input: J; agentId?: string } | { final: string; modelUsage?: J } | { error: 'error_max_turns' | 'error_max_budget_usd' } | { switch: [string, string] };

export interface Played { options: Options | null; denied: Array<{ tool: string; why: string }>; results: Array<{ tool: string; out: J }> }

export const initMessage = (o: Options, over: J = {}) => ({
  type: 'system', subtype: 'init', apiKeySource: 'ANTHROPIC_API_KEY', cwd: o.cwd, model: o.model, permissionMode: o.permissionMode, agents: Object.keys(o.agents ?? {}),
  tools: [...(o.tools as string[]), ...(o.allowedTools ?? []).filter((t) => t.startsWith('mcp__'))],
  mcp_servers: [{ name: 'ops-agent', status: 'connected' }], slash_commands: [], output_style: 'default', skills: [], plugins: [], claude_code_version: 'fake', ...over,
});

export function fakeQuery(script: Step[], played: Played, init: (o: Options) => J = (o) => initMessage(o)): Deps['query'] {
  return ({ options }) => (async function* () {
    played.options = options;
    yield init(options) as J;
    const hook = (options.hooks!.PreToolUse![0]!.hooks[0])!;
    const defs = toolDefs.get(options.mcpServers!['ops-agent'] as object) ?? [];
    let turns = 0;
    for (const step of script) {
      if (options.abortController?.signal.aborted) throw new Error('aborted');
      if ('final' in step) { yield { type: 'result', subtype: 'success', result: step.final, num_turns: turns + 1, total_cost_usd: 0.42, modelUsage: step.modelUsage ?? { [String(options.model)]: { inputTokens: 1000, outputTokens: 200, cacheReadInputTokens: 5000, cacheCreationInputTokens: 0, costUSD: 0.42, costBasis: 'list' } } } as J; return; }
      if ('switch' in step) {
        const h = options.hooks!.PostModelSwitch![0]!.hooks[0]!;
        await h({ hook_event_name: 'PostModelSwitch', from_model: step.switch[0], to_model: step.switch[1], session_id: 's', transcript_path: '', cwd: options.cwd! } as J, undefined, { signal: new AbortController().signal });
        if (options.abortController?.signal.aborted) throw new Error('aborted');
        continue;
      }
      if ('error' in step) { yield { type: 'result', subtype: step.error, num_turns: turns, total_cost_usd: 2.01, modelUsage: {} } as J; return; }
      turns++;
      yield { type: 'assistant', message: { usage: { input_tokens: 10, output_tokens: 5 } } } as J;
      const out: J = await hook({ hook_event_name: 'PreToolUse', tool_name: step.tool, tool_input: step.input, tool_use_id: `t${turns}`, session_id: 's', transcript_path: '', cwd: options.cwd!, ...(step.agentId ? { agent_id: step.agentId, agent_type: 'reader' } : {}) } as J, `t${turns}`, { signal: new AbortController().signal });
      const d = out?.hookSpecificOutput;
      if (d?.permissionDecision === 'deny') { played.denied.push({ tool: step.tool, why: d.permissionDecisionReason }); continue; }
      if (step.tool === 'Agent' || step.tool === 'Task') { played.results.push({ tool: step.tool, out: 'worker report' }); continue; }
      if (step.tool.startsWith('mcp__ops-agent__')) {
        const def = defs.find((x) => `mcp__ops-agent__${x.name}` === step.tool);
        if (!def) { played.denied.push({ tool: step.tool, why: 'no such tool in this run' }); continue; }
        const args = z.object(def.inputSchema).parse(step.input);
        const r = await def.handler(args, {});
        played.results.push({ tool: step.tool, out: JSON.parse(r.content[0].text) });
        continue;
      }
      const path = join(options.cwd!, step.input.file_path ?? '.');
      if (step.tool === 'Write') writeFileSync(path, step.input.content);
      if (step.tool === 'Edit') writeFileSync(path, readFileSync(path, 'utf8').replace(step.input.old_string, step.input.new_string));
      if (step.tool === 'Read') played.results.push({ tool: 'Read', out: readFileSync(path, 'utf8') });
    }
    yield { type: 'result', subtype: 'success', result: 'Done.', num_turns: turns, total_cost_usd: 0.1, modelUsage: {} } as J;
  })();
}

export const newPlayed = (): Played => ({ options: null, denied: [], results: [] });

export const crowAnswer = (thread: string, rows: Array<[string, string]>, head = `<@${AGENT_USER}> Delivered and paid.`, over: J = {}) => ({
  type: 'app_mention', channel: PROC, user: CROW_USER, bot_id: CROW_BOT, app_id: 'A0CROWAPP1', thread_ts: thread, ts: `${Number(thread) + 5}.000200`,
  text: `${head}\n\`\`\`\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\`\`\``, ...over,
});

export const envelope = (event: J, over: J = {}) => ({ type: 'events_api', envelope_id: `env-${Math.random()}`, payload: { team_id: 'T0EXAMPLE01', event_id: `Ev${Math.random().toString(36).slice(2)}`, event, ...over } });

export function taskInfo(c: Config, o: { id?: string; text?: string; repo?: string; model?: string; channel?: string; thread?: string } = {}) {
  const alias = o.model ?? c.defaultModel;
  const repoKey = o.repo ?? c.defaultRepo;
  return { id: o.id ?? 'ops-000001', member: MEMBER, text: o.text ?? 'fix the typo in step 3 of docs/quickstart.md', repoKey, repo: c.repos[repoKey]!, channel: o.channel ?? OPS, thread: o.thread ?? '1764669000.000100', modelAlias: alias, model: c.models[alias]! };
}
