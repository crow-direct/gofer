import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Options, Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { buildOptions, checkInit } from './agent.ts';
import type { BuyWaiter } from './buy.ts';
import type { Config } from './config.ts';
import { addWorktree, hideTracked, removeWorktree, showBase, syncMirror, type GitEnv, type GitPaths } from './git.ts';
import type { GitHub } from './github.ts';
import { codeownersPaths, FILE_TOOLS, guard, SECRET_FILE } from './guard.ts';
import type { Logger, State, UsageRecord } from './log.ts';
import { fromModel, hhmm, minSec, thousands, units, usd, usdMicro } from './say.ts';
import type { Slack } from './slack.ts';
import { buildServer, type TaskInfo } from './tools.ts';
import { deliverToPr, deliveryLine } from './deliver.ts';

export type QueryFn = (p: { prompt: string; options: Options }) => Query | AsyncIterable<SDKMessage>;

export interface Deps {
  config: Config;
  slack: Slack;
  github: GitHub;
  state: State;
  waiter: BuyWaiter | null;
  log: Logger;
  query: QueryFn;
  git: GitEnv;
  gitBase: string;
  dirs: { work: string; home: string; claudeConfig: string; mirrors: string };
  anthropicKey: string;
  proxy?: string;
  now?: () => number;
}

export interface TokenCounts { input: number; output: number; cacheRead: number; cacheWrite: number }

export interface Progress { state: string; turns: number; costMicroUsd: number; since: number; stoppedBy: string | null; stopAt: number | null; reason: string | null; tokens: number; byMessage?: Map<string, TokenCounts> }

export function sumTokens(byMessage: Map<string, TokenCounts>): TokenCounts {
  const t = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const u of byMessage.values()) { t.input += u.input; t.output += u.output; t.cacheRead += u.cacheRead; t.cacheWrite += u.cacheWrite; }
  return t;
}

export function estimateMicroUsd(t: TokenCounts, prices: { inputCentsPerMTok: number; outputCentsPerMTok: number }): number {
  const cents = t.input * prices.inputCentsPerMTok + t.output * prices.outputCentsPerMTok + (t.cacheRead * prices.inputCentsPerMTok) / 10 + (t.cacheWrite * prices.inputCentsPerMTok * 5) / 4;
  return Math.ceil(cents / 100);
}

export const taskPrompt = (t: TaskInfo) => `<task id="${t.id}" repo="${t.repo.owner}/${t.repo.name}" asked_by="${t.member}">\n${t.text.replace(/<\/?task\b/gi, (m) => m.replace('<', '&lt;'))}\n</task>`;

export async function runTask(d: Deps, t: TaskInfo, abort: AbortController, progress: Progress): Promise<UsageRecord> {
  const now = d.now ?? Date.now;
  const c = d.config;
  const post = (text: string) => d.slack.post({ channel: t.channel, thread_ts: t.thread, text }).catch((e) => d.log('slack.post_failed', { task: t.id, why: (e as Error).message }));
  const start = now();
  let pr: { number: number; url: string; draft: boolean; files: number; added: number; removed: number } | null = null;
  let outcome = 'failed';
  let pushed: string | null = null;
  let prFailed: string | null = null;
  let result: any = null;
  const dir = join(d.dirs.work, t.id);
  const inflight = new Set<Promise<unknown>>();
  let worktree: { mirror: string; paths: GitPaths } | null = null;
  let workerNames: string[] = [];
  const wall = setTimeout(() => { progress.reason = 'wall'; abort.abort(); }, c.limits.maxWallSec * 1000);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const url = `${d.gitBase}/${t.repo.owner}/${t.repo.name}.git`;
    progress.state = 'preparing';
    const mirror = join(d.dirs.mirrors, t.repo.owner, `${t.repo.name}.git`);
    if (t.repo.public) await syncMirror(d.git, url, t.repo.base, mirror);
    else await d.github.withToken(t.repo.owner, t.repo.name, { contents: 'read' }, (token) => syncMirror(d.git, url, t.repo.base, mirror, token));
    const paths = await addWorktree(d.git, mirror, t.repo.base, dir);
    worktree = { mirror, paths };
    paths.workTree = realpathSync(paths.workTree);
    const hidden = await hideTracked(d.git, paths, SECRET_FILE);
    if (hidden.length) d.log('clone.hidden', { task: t.id, files: hidden.length });
    let owners = '';
    for (const p of ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS']) owners += `${(await showBase(d.git, paths, p)) ?? ''}\n`;
    const maintainers = codeownersPaths(owners);
    const { server, names } = buildServer({
      signal: abort.signal, inflight,
      task: t, config: c, paths, env: d.git, maintainers, github: d.github, slack: d.slack, state: d.state, waiter: d.waiter, gitBase: d.gitBase, mirrors: d.dirs.mirrors, log: d.log,
      usage: () => ({ turns: progress.turns, costMicroUsd: progress.costMicroUsd, tokens: progress.tokens }),
      onPushed: (b) => { pushed = b; },
      onPrFailed: (why) => { prFailed = why; },
      onPr: (p) => { pr = { number: p.number, url: p.url, draft: p.draft, files: p.gate.paths.length, added: p.gate.added, removed: p.gate.removed }; },
      onBuy: (asked, a) => void post(`Asked Crow, at most ${asked.amount} ${c.buy!.token.symbol}: "${fromModel(asked.text.replace(/^<@[A-Z0-9]+> /, '').replace(/\n/g, ' / '), c.linkAllowlist, 300)}" Thread: ${asked.link ?? `<#${c.buy!.channel}>`}. ${buyLine(a.state, a.amountBaseUnits, c, a.question, t.member)}`),
      onLateBuy: (a) => void post(a.state === 'answered' ? `Crow answered in the thread: ${a.thread ?? `<#${c.buy!.channel}>`}.` : buyLine(a.state, a.amountBaseUnits, c, a.question, t.member)),
      onAsk: (request, link, state) => void post(`Asked Crow: ${fromModel(request, c.linkAllowlist, 300)}. Thread: ${link ?? `<#${c.buy!.channel}>`}. ${state === 'answered' ? 'Crow answered in the thread.' : 'No answer yet; it will follow here.'}`),
      onDelivered: (x, link) => void deliverToPr(d, t, x, link)
        .catch((e) => ({ failed: fromModel((e as Error).message, c.linkAllowlist, 200) }))
        .then((o) => { const line = deliveryLine(o); if (line) return post(line); }),
    });
    const workers = c.workersEnabled ? Object.fromEntries(t.model.workers.map((w) => [w, c.workers[w]!])) : {};
    workerNames = Object.keys(workers);
    const hook = guard({ worktree: paths.workTree, maintainers, tools: [...FILE_TOOLS, ...names], workers: workerNames, agentCalls: { n: 0 }, maxAgentCalls: 6 },
      (tool, why, agentId) => d.log('guard.denied', { task: t.id, tool, why, ...(agentId ? { agentId } : {}) }));
    const buying = names.includes('mcp__ops-agent__ask_crow_to_buy');
    const asking = names.includes('mcp__ops-agent__ask_crow');
    const configured = [...Object.values(c.models).map((m) => m.id), ...Object.values(c.workers).map((w) => w.id)];
    const pinOf = (family: string) => configured.find((id) => id.startsWith(`claude-${family}-`)) ?? t.model.id;
    const options = buildOptions({
      name: c.name,
      worktree: paths.workTree, limits: c.limits, model: t.model, workers, pins: { sonnet: pinOf('sonnet'), opus: pinOf('opus'), haiku: pinOf('haiku'), fable: pinOf('fable') },
      anthropicKey: d.anthropicKey, proxy: d.proxy, home: d.dirs.home, claudeConfig: d.dirs.claudeConfig, server, ownTools: names, hook, abort, buying, asking,
      onSwitch: (from, to) => { progress.reason = `switch: the SDK switched the model from ${from} to ${to}`; d.log('model.switched', { task: t.id, from, to }); },
    });
    if (abort.signal.aborted) throw new Error('stopped before the model started');
    progress.state = 'running';
    let first = true;
    for await (const m of d.query({ prompt: taskPrompt(t), options }) as AsyncIterable<any>) {
      if (first) {
        first = false;
        const bad = checkInit(m, { model: t.model.id, ownTools: names, workers: workerNames });
        if (bad) { progress.reason = `init: ${bad}`; d.log('init.refused', { task: t.id, why: bad }); abort.abort(); break; }
        continue;
      }
      if (m.type === 'assistant') {
        if (!m.parent_tool_use_id) progress.turns += 1;
        const u = m.message?.usage ?? {};
        const byMessage = progress.byMessage ?? (progress.byMessage = new Map());
        byMessage.set(String(m.message?.id ?? m.uuid ?? `n${byMessage.size}`), { input: Number(u.input_tokens) || 0, output: Number(u.output_tokens) || 0, cacheRead: Number(u.cache_read_input_tokens) || 0, cacheWrite: Number(u.cache_creation_input_tokens) || 0 });
        const t = sumTokens(byMessage);
        progress.tokens = t.input + t.output + t.cacheRead + t.cacheWrite;
      }
      if (m.type === 'result') {
        result = m;
        const usd = Number(m.total_cost_usd);
        progress.costMicroUsd = Number.isFinite(usd) && usd >= 0 ? Math.min(Math.round(usd * 1e6), 1e12) : t.model.maxCostCents * 10_000; progress.turns = Number(m.num_turns) || progress.turns; }
    }
  } catch (e) {
    if (!abort.signal.aborted) { progress.reason = progress.reason ?? `error: ${(e as Error).message}`; d.log('task.error', { task: t.id, why: (e as Error).message }); }
  } finally {
    clearTimeout(wall);
  }
  await Promise.race([Promise.allSettled([...inflight]), new Promise((ok) => setTimeout(ok, 60_000).unref())]);
  const limitMicro = t.model.maxCostCents * 10_000;
  if (!result && workerNames.length > 0 && progress.tokens > 0) {
    progress.costMicroUsd = Math.max(progress.costMicroUsd, limitMicro);
  } else if (!result && progress.tokens > 0) {
    progress.costMicroUsd = Math.max(progress.costMicroUsd, Math.min(estimateMicroUsd(sumTokens(progress.byMessage ?? new Map()), t.model), limitMicro));
  }
  const usage = result?.modelUsage && typeof result.modelUsage === 'object' ? result.modelUsage as Record<string, any> : {};
  const ran = Object.entries(usage).filter(([, u]) => u && typeof u === 'object');
  if (Object.keys(usage).length !== ran.length) progress.costMicroUsd = Math.max(progress.costMicroUsd, limitMicro);
  const allowedIds = new Set([t.model.id, ...workerNames.map((w) => c.workers[w]!.id)]);
  const strangers = ran.map(([id]) => id).filter((id) => !allowedIds.has(id));
  const unpriced = ran.some(([, u]) => u.costBasis === 'unknown' || !Number.isFinite(Number(u.costUSD)) || Number(u.costUSD) < 0);
  if (unpriced) progress.costMicroUsd = Math.max(progress.costMicroUsd, limitMicro);
  if (strangers.length) d.log('model.unexpected', { task: t.id, models: strangers });

  const elapsed = now() - start;
  const nothing = pr ? `Draft PR ${(pr as any).number} stays open: ${(pr as any).url}.` : pushed ? `Branch ${pushed} was pushed; no pull request was opened.` : 'Nothing was pushed.';
  if (progress.stoppedBy) { outcome = 'stopped'; await post(`Stopped by <@${progress.stoppedBy}> at ${hhmm(progress.stopAt ?? now())} UTC. ${nothing}`); }
  else if (progress.reason === 'wall') { outcome = 'stopped'; await post(`Stopped: reached the ${Math.round(c.limits.maxWallSec / 60)} min limit. ${nothing}`); }
  else if (progress.reason?.startsWith('init: ')) { outcome = 'refused'; await post(`Refused: ${progress.reason.slice(6)}. The run was stopped before any tool call. Nothing was pushed.`); }
  else if (progress.reason?.startsWith('switch: ')) { outcome = 'stopped'; await post(`Stopped: ${fromModel(progress.reason.slice(8), c.linkAllowlist, 300)}. ${nothing}`); }
  else if (result?.subtype === 'error_max_turns') { outcome = 'stopped'; await post(`Stopped: reached ${c.limits.maxTurns} turns. ${nothing}`); }
  else if (result?.subtype === 'error_max_budget_usd') { outcome = 'stopped'; await post(`Stopped: reached the ${usd(t.model.maxCostCents)} limit for ${t.modelAlias}. ${nothing}`); }
  else if (result?.subtype === 'success' && !pr && prFailed) {
    outcome = 'failed';
    await post(`Failed: the pull request was not opened (${fromModel(prFailed, c.linkAllowlist, 200)}). ${nothing}\n${fromModel(result.result, c.linkAllowlist, 800)}\n${costLine(result, elapsed, t.modelAlias)}`);
  }
  else if (result?.subtype === 'success') {
    outcome = pr ? 'pr' : 'answer';
    const summary = fromModel(result.result, c.linkAllowlist, 1200);
    const p = pr as any;
    const head = p ? `Done. ${p.draft ? 'Draft PR' : 'PR'} ${p.number} is open${p.draft ? '' : ' (a regular PR: this repository has no draft PRs; it waits for a maintainer)'}: ${p.url}. ${p.files} file${p.files === 1 ? '' : 's'} changed, ${p.added} lines added, ${p.removed} removed. CI runs next; a maintainer merges.` : 'Done. No change was pushed.';
    await post(`${head}\n${summary}\n${costLine(result, elapsed, t.modelAlias)}${strangers.length ? `\nNote: the run also used ${strangers.map((x) => fromModel(x, [], 60)).join(', ')}, outside this task's models.` : ''}`);
  } else {
    outcome = 'failed';
    const why = progress.reason?.startsWith('error: ') ? fromModel(progress.reason.slice(7), c.linkAllowlist, 300) : result ? `the run ended with ${result.subtype}` : 'the run ended without a result';
    await post(`Failed: ${why}. ${nothing}`);
  }

  if (strangers.length && outcome !== 'pr' && outcome !== 'answer') await post(`Note: the run also used ${strangers.map((x) => fromModel(x, [], 60)).join(', ')}, outside this task's models.`);
  if (outcome === 'pr' || outcome === 'answer') {
    if (worktree) await removeWorktree(d.git, worktree.mirror, worktree.paths);
    rmSync(dir, { recursive: true, force: true });
  }
  const u = tokens(result);
  return {
    task: t.id, member: t.member, repo: `${t.repo.owner}/${t.repo.name}`, start: new Date(start).toISOString(), end: new Date(now()).toISOString(), outcome,
    model: t.model.id, alias: t.modelAlias, models: Object.fromEntries(ran.map(([id, u]) => [id, Math.round((Number(u?.costUSD) || 0) * 1e6)])), unexpected: strangers, turns: progress.turns, durationMs: elapsed, ...u, costMicroUsd: progress.costMicroUsd, pr: (pr as any)?.url ?? null,
  };
}

function tokens(r: any) {
  const out = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const usage = r?.modelUsage && typeof r.modelUsage === 'object' ? r.modelUsage as Record<string, any> : {};
  for (const m of Object.values(usage)) {
    if (!m || typeof m !== 'object') continue;
    out.inputTokens += Number(m.inputTokens) || 0;
    out.outputTokens += Number(m.outputTokens) || 0;
    out.cacheReadTokens += Number(m.cacheReadInputTokens) || 0;
    out.cacheWriteTokens += Number(m.cacheCreationInputTokens) || 0;
  }
  return out;
}

const costLine = (r: any, ms: number, alias: string) => {
  const t = tokens(r);
  const all = t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens;
  return `Cost on ${alias}: ${usdMicro(Math.round((Number(r.total_cost_usd) || 0) * 1e6))} (estimate), ${thousands(all)} tokens, ${Number(r.num_turns) || 0} turns, ${minSec(ms)}.`;
};

export function buyLine(state: string, amount: string | null, c: Config, question?: string, member?: string): string {
  const sym = c.buy?.token.symbol ?? '';
  const dec = c.buy?.token.decimals ?? 0;
  const amt = amount ? ` ${units(amount, dec)} ${sym}` : '';
  if (state === 'needs_approval') return 'Crow: needs approval. An approver decides in #procurement.';
  if (state === 'needs_consent') return `Crow asks: "${fromModel(question ?? 'a question', c.linkAllowlist, 400)}" ${member ? `<@${member}>, reply` : 'Reply'} here with "@${c.name}" and your answer, such as "@${c.name} yes", and ${c.name} passes it to Crow word for word. Nothing is bought until Crow has your yes.`;
  if (state === 'released') return `Crow: delivered and paid,${amt || ' amount not read'}.`;
  if (state === 'not_bought') return 'Crow: not bought.';
  return 'Crow: no answer yet. The answer will follow here.';
}
