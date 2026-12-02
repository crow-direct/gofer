// Gofer's own tools: repo_diff, open_pr, ask_crow_to_buy (spec, sections 6, 9 and 10). They run in the host.
// None takes a repository, a branch, a channel, a URL or a recipient: the host fixes those per task.
import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { checkRequest, requestText, type BuyAnswer, type BuyWaiter } from './buy.ts';
import type { BuyConfig, Config, ModelConfig, RepoConfig } from './config.ts';
import { gate, type GateResult } from './gate.ts';
import { commit, diffCached, pushBranch, stageAll, type GitEnv, type GitPaths } from './git.ts';
import type { GitHub } from './github.ts';
import type { Logger, State } from './log.ts';
import { decodeEntities, HIDDEN, scrubLinks, stripHidden, units, usdMicro } from './say.ts';
import type { Slack } from './slack.ts';

export interface TaskInfo { id: string; member: string; text: string; repoKey: string; repo: RepoConfig; channel: string; thread: string; modelAlias: string; model: ModelConfig }

export interface ToolContext {
  task: TaskInfo;
  config: Config;
  paths: GitPaths;
  env: GitEnv;
  maintainers: string[];
  github: GitHub;
  slack: Slack;
  state: State;
  waiter: BuyWaiter | null;
  gitBase: string;
  log: Logger;
  usage: () => { turns: number; costMicroUsd: number; tokens: number };
  /** Aborted by a member's stop or the wall-time limit. A tool already running checks it before each step that leaves the machine. */
  signal: AbortSignal;
  /** Tool calls still running; the task waits for them before it reports. */
  inflight: Set<Promise<unknown>>;
  onPushed: (branch: string) => void;
  onPr: (pr: { number: number; url: string; gate: GateResult }) => void;
  onBuy: (asked: { text: string; link: string | null; amount: string }, answer: BuyAnswer) => void;
  onLateBuy: (answer: BuyAnswer) => void;
}

/** The tool definitions behind each server, so the tests' fake query can call the real handlers. */
export const toolDefs = new WeakMap<object, any[]>();

const reply = (v: unknown, isError = false) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v) }], isError });

const CONVENTIONAL = /^(feat|fix|docs|chore|refactor|test|ci|build|perf|style|revert)(\([a-z0-9._/-]{1,40}\))?!?: [^\n]{3,90}$/;

/** The branch Gofer pushes: ops-agent/<task>-<slug>, from the task ID and the first words of the member's text. */
export function branchName(taskId: string, text: string): string {
  const slug = text.toLowerCase().replace(/<[^>]*>/g, ' ').split(/[^a-z0-9]+/).filter(Boolean).slice(0, 6).join('-').slice(0, 40).replace(/-+$/, '');
  return `ops-agent/${taskId}${slug ? `-${slug}` : ''}`;
}

/** The T-number the member named, or null. Only the member's text counts, never the model's. */
export const ticketOf = (text: string): string | null => /\bT-(\d{2,5})\b/.exec(text)?.[0] ?? null;

/** One line of model text for the pull request: decoded, invisible characters removed, no image, no HTML, no off-list link, no ping, no issue closing. */
export const safeLine = (t: string, allow: string[]) => {
  let x = stripHidden(decodeEntities(t)).replace(/[\r\n\u0000-\u001f\u007f]/g, ' ').replace(/`/g, "'");
  x = x.replace(/!\[[^\]]*\](?:\([^)]*\)|\[[^\]]*\])?/g, '[image removed]').replace(/^\s{0,3}\[[^\]]+\]:\s*\S+/g, '[reference removed]').replace(/<\/?[a-z!][^>]*>?/gi, '');
  x = scrubLinks(x, allow);
  // Closing keywords followed by an issue or pull request reference go in a code span, so a merge closes nothing.
  x = x.replace(/\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b(?=\s*:?\s+(?:[\w./-]*#\d|https?:\/\/\S*\/(?:issues|pull)\/\d))/gi, '`$1`');
  // A full-width at sign looks the same to a reader and pings nobody.
  x = x.replace(/@/g, '＠');
  return x;
};

export function prBody(c: { task: TaskInfo; config: Config; gate: GateResult; usage: { turns: number; costMicroUsd: number; tokens: number } }, f: { why: string; changes: string[]; scope: string; verification: string }): string {
  const allow = c.config.linkAllowlist;
  const ticket = ticketOf(c.task.text);
  const head = [
    `> Written by Gofer, Crow's ops agent (a GitHub App, not a person), for Slack member ${c.task.member} in task ${c.task.id}. A maintainer reviews and merges; the agent never does.`,
    `> Model ${c.task.modelAlias} (${c.task.model.id}), chosen by the member or the default, ${c.usage.turns} turns, ${c.usage.tokens.toLocaleString('en-US')} tokens, ${usdMicro(c.usage.costMicroUsd)} (estimate) at the time of opening.`,
    `> Changed paths: ${c.gate.paths.map((p) => `\`${p.replace(/`/g, '')}\``).join(', ')}.`,
    `> New link hosts in the diff: ${c.gate.newHosts.length ? c.gate.newHosts.join(', ') : 'none'}.`,
    '',
    `Task: ${ticket ?? 'no ticket'}${ticket ? '' : ' (an ops task from Slack; the member named no task file)'}`,
    '',
    'Roadmap row: none',
  ];
  return [
    ...head,
    '',
    '## Why',
    safeLine(f.why, allow),
    '',
    '## What changed',
    ...f.changes.map((x) => `- ${safeLine(x, allow)}`),
    '',
    '## Scope',
    `- ${safeLine(f.scope, allow)}`,
    '',
    '## Verification',
    `- ${safeLine(f.verification, allow)}`,
    '- Nothing ran on the agent\'s machine: Gofer has no shell. CI is the gate (measured: the agent\'s tool list).',
  ].join('\n');
}

export function buildServer(ctx: ToolContext): { server: McpSdkServerConfigWithInstance; names: string[] } {
  let prOpened = false;
  const line = z.string().min(3).max(300).regex(/^[^\n\r]+$/);
  const tools: any[] = [
    tool('repo_diff', 'Show the files you changed and the patch, against the base commit. Optional: a path inside the repository to narrow it.', { path: z.string().max(300).optional() }, async ({ path }) => {
      if (path !== undefined && (path.startsWith('/') || path.split(/[\\/]/).includes('..') || /^\s*-/.test(path))) return reply({ error: 'path must be relative and inside the repository' }, true);
      await stageAll(ctx.env, ctx.paths);
      const stat = await diffCached(ctx.env, ctx.paths, ['--stat', ...(path ? ['--', path] : [])]);
      const patch = await diffCached(ctx.env, ctx.paths, path ? ['--', path] : []);
      const text = `${stat}\n${patch}`;
      return reply({ diff: text.length > 60_000 ? `${text.slice(0, 60_000)}\n[cut at 60,000 characters]` : text });
    }),
    tool('open_pr', 'Open one draft pull request with your change. Call it once, when the change is complete. The host commits, pushes a branch it names and opens the pull request; a maintainer reviews and merges.', {
      title: z.string().min(10).max(100),
      why: line,
      changes: z.array(line).min(1).max(5),
      scope: line,
      verification: line,
    }, async (a) => {
      if (prOpened) return reply({ error: 'this task has opened its one pull request' }, true);
      if ([a.title, a.why, a.scope, a.verification, ...a.changes].some((x) => HIDDEN.test(x))) return reply({ error: 'Refused: the text holds invisible characters. Nothing was pushed.' }, true);
      if (/#\d|\/(?:issues|pull)\/\d|@/.test(a.title) || !/^[\x20-\x7e]+$/.test(a.title)) return reply({ error: 'Refused: the title must be plain ASCII and name no issue, pull request or person. Nothing was pushed.' }, true);
      if (ctx.signal.aborted) return reply({ error: 'Refused: the task was stopped. Nothing was pushed.' }, true);
      if (!CONVENTIONAL.test(a.title)) return reply({ error: 'the title must have the Conventional Commits form, for example "docs(quickstart): fix the typo in step 3"' }, true);
      await stageAll(ctx.env, ctx.paths);
      const [raw, numstat, patch] = await Promise.all([
        diffCached(ctx.env, ctx.paths, ['--raw', '-z', '--no-renames']),
        diffCached(ctx.env, ctx.paths, ['--numstat', '-z', '--no-renames']),
        diffCached(ctx.env, ctx.paths, ['--text', '-U0', '--no-renames']),
      ]);
      const g = gate({ raw, numstat, patch, maintainers: ctx.maintainers, linkAllowlist: ctx.config.linkAllowlist, limits: { maxLines: 2000, maxFiles: 50 } });
      if (!g.ok) {
        ctx.log('gate.refused', { task: ctx.task.id, why: g.refusal });
        return reply({ error: `Refused: ${g.refusal}. Nothing was pushed.` }, true);
      }
      if (ctx.signal.aborted) return reply({ error: 'Refused: the task was stopped. Nothing was pushed.' }, true);
      prOpened = true;
      const branch = branchName(ctx.task.id, ctx.task.text);
      const { owner, name, base } = ctx.task.repo;
      await commit(ctx.env, ctx.paths, { name: ctx.config.github.botName, email: ctx.config.github.botEmail }, `${a.title}\n\nWritten by Gofer for task ${ctx.task.id}.\n`);
      const usage = ctx.usage();
      const body = prBody({ task: ctx.task, config: ctx.config, gate: g, usage }, a);
      if (ctx.signal.aborted) return reply({ error: 'Refused: the task was stopped. Nothing was pushed.' }, true);
      const pr = await ctx.github.withToken(owner, name, { contents: 'write', pull_requests: 'write' }, async (token) => {
        if (ctx.signal.aborted) throw new Error('the task was stopped before the push');
        await pushBranch(ctx.env, ctx.paths, `${ctx.gitBase}/${owner}/${name}.git`, branch, token);
        ctx.onPushed(branch);
        if (ctx.signal.aborted) throw new Error('the task was stopped after the push; no pull request was opened');
        const opened = await ctx.github.draftPull(token, owner, name, { title: a.title, head: branch, base, body });
        await ctx.github.label(token, owner, name, opened.number, 'agent').catch((e) => ctx.log('github.label_failed', { task: ctx.task.id, why: (e as Error).message }));
        return opened;
      });
      ctx.log('pr.opened', { task: ctx.task.id, number: pr.number, branch });
      ctx.onPr({ ...pr, gate: g });
      return reply({ opened: true, number: pr.number, url: pr.url, files: g.paths.length, added: g.added, removed: g.removed });
    }),
  ];
  const names = ['mcp__gofer__repo_diff', 'mcp__gofer__open_pr'];
  const buy = ctx.config.buy;
  if (buy && ctx.waiter && (ctx.task.repo.public || buy.inPrivateRepoTasks)) {
    tools.push(buyTool(ctx, buy, ctx.waiter));
    names.push('mcp__gofer__ask_crow_to_buy');
  }
  for (const t of tools) {
    const run = t.handler;
    t.handler = (args: unknown, extra: unknown) => {
      const p = run(args, extra);
      ctx.inflight.add(p);
      void p.finally(() => ctx.inflight.delete(p)).catch(() => {});
      return p;
    };
  }
  const server = createSdkMcpServer({ name: 'gofer', version: '0.1.0', tools, alwaysLoad: true, timeout: 120_000 });
  toolDefs.set(server, tools);
  return { server, names };
}

function buyTool(ctx: ToolContext, buy: BuyConfig, waiter: BuyWaiter) {
  return tool('ask_crow_to_buy', `Ask Crow, the company's purchasing agent, to buy one item from its catalogue. Crow's rules, vault and approvers decide; this is only a request. One request per task. maxPrice.amount is in base units (${buy.token.decimals} decimals) as a decimal string.`, {
    item: z.string().min(3).max(200),
    maxPrice: z.object({ amount: z.string().regex(/^(0|[1-9][0-9]{0,30})$/), token: z.literal(buy.token.symbol) }).strict(),
    reason: z.string().min(3).max(300),
  }, async (a) => {
    if (!ctx.config.members.includes(ctx.task.member)) return reply({ error: 'the task was not started by a listed member' }, true);
    if (ctx.signal.aborted) return reply({ error: 'Refused: the task was stopped. Nothing was asked.' }, true);
    const refusal = checkRequest(buy, a, ctx.state.purchases(ctx.task.id));
    if (refusal) return reply({ error: `Refused: ${refusal}. Nothing was asked.` }, true);
    const text = requestText(buy, a, ctx.task.id);
    ctx.state.countPurchase(ctx.task.id);
    const ts = await ctx.slack.post({ channel: buy.channel, text });
    waiter.watch(ts);
    const link = await ctx.slack.permalink(buy.channel, ts);
    ctx.log('buy.asked', { task: ctx.task.id, ts, amount: a.maxPrice.amount });
    const answer = await waiter.wait(ts, buy.waitSec * 1000, async () => { await ctx.slack.post({ channel: buy.channel, thread_ts: ts, text: `<@${buy.crowBotUserId}> status` }); });
    if (answer.state === 'pending' || answer.state === 'needs_approval') waiter.onLate(ts, (late) => ctx.onLateBuy({ ...late, thread: link }));
    ctx.onBuy({ text, link, amount: units(a.maxPrice.amount, buy.token.decimals) }, { ...answer, thread: link });
    return reply({ state: answer.state, jobId: answer.jobId, amountBaseUnits: answer.amountBaseUnits, thread: link });
  });
}
