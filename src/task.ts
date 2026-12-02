// One task: workspace, query(), reports, records (spec, section 4, "An engineering task").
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
  now?: () => number;
}

export interface Progress { state: string; turns: number; costMicroUsd: number; since: number; stoppedBy: string | null; stopAt: number | null; reason: string | null; tokens: number }

/** The member's text inside the one block the host writes. A closing tag in the text cannot end the block early. */
export const taskPrompt = (t: TaskInfo) => `<task id="${t.id}" repo="${t.repo.owner}/${t.repo.name}" asked_by="${t.member}">\n${t.text.replace(/<\/?task\b/gi, (m) => m.replace('<', '&lt;'))}\n</task>`;

export async function runTask(d: Deps, t: TaskInfo, abort: AbortController, progress: Progress): Promise<UsageRecord> {
  const now = d.now ?? Date.now;
  const c = d.config;
  const post = (text: string) => d.slack.post({ channel: t.channel, thread_ts: t.thread, text }).catch((e) => d.log('slack.post_failed', { task: t.id, why: (e as Error).message }));
  const start = now();
  let pr: { number: number; url: string; files: number; added: number; removed: number } | null = null;
  let outcome = 'failed';
  let pushed: string | null = null;
  let result: any = null;
  const dir = join(d.dirs.work, t.id);
  const inflight = new Set<Promise<unknown>>();
  let worktree: { mirror: string; paths: GitPaths } | null = null;
  const wall = setTimeout(() => { progress.reason = 'wall'; abort.abort(); }, c.limits.maxWallSec * 1000);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const url = `${d.gitBase}/${t.repo.owner}/${t.repo.name}.git`;
    progress.state = 'preparing';
    // A warm mirror per repository, fetched before each task; a fresh work tree per task.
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
      task: t, config: c, paths, env: d.git, maintainers, github: d.github, slack: d.slack, state: d.state, waiter: d.waiter, gitBase: d.gitBase, log: d.log,
      usage: () => ({ turns: progress.turns, costMicroUsd: progress.costMicroUsd, tokens: progress.tokens }),
      onPushed: (b) => { pushed = b; },
      onPr: (p) => { pr = { number: p.number, url: p.url, files: p.gate.paths.length, added: p.gate.added, removed: p.gate.removed }; },
      onBuy: (asked, a) => void post(`Asked Crow to buy ${fromModel(asked.text.replace(/^<@[A-Z0-9]+> get me /, '').replace(/ Ref ops-\d+\.$/, ''), c.linkAllowlist, 300)} Thread: ${asked.link ?? `<#${c.buy!.channel}>`}. ${buyLine(a.state, a.amountBaseUnits, c)}`),
      onLateBuy: (a) => void post(buyLine(a.state, a.amountBaseUnits, c)),
    });
    const hook = guard({ worktree: paths.workTree, maintainers, tools: [...FILE_TOOLS, ...names] }, (tool, why) => d.log('guard.denied', { task: t.id, tool, why }));
    const catalogue = names.includes('mcp__gofer__ask_crow_to_buy') ? c.buy!.catalogue : null;
    const options = buildOptions({ worktree: paths.workTree, limits: c.limits, anthropicKey: d.anthropicKey, home: d.dirs.home, claudeConfig: d.dirs.claudeConfig, server, ownTools: names, hook, abort, catalogue });
    if (abort.signal.aborted) throw new Error('stopped before the model started');
    progress.state = 'running';
    let first = true;
    for await (const m of d.query({ prompt: taskPrompt(t), options }) as AsyncIterable<any>) {
      if (first) {
        first = false;
        const bad = checkInit(m, { model: c.limits.model, ownTools: names });
        if (bad) { progress.reason = `init: ${bad}`; d.log('init.refused', { task: t.id, why: bad }); abort.abort(); break; }
        continue;
      }
      if (m.type === 'assistant') { progress.turns += 1; const u = m.message?.usage ?? {}; progress.tokens += (Number(u.input_tokens) || 0) + (Number(u.output_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0); }
      if (m.type === 'result') { result = m; progress.costMicroUsd = Math.round((Number(m.total_cost_usd) || 0) * 1e6); progress.turns = Number(m.num_turns) || progress.turns; }
    }
  } catch (e) {
    if (!abort.signal.aborted) { progress.reason = progress.reason ?? `error: ${(e as Error).message}`; d.log('task.error', { task: t.id, why: (e as Error).message }); }
  } finally {
    clearTimeout(wall);
  }
  // A tool call that started before a stop finishes (or refuses) before the task reports what was pushed.
  await Promise.race([Promise.allSettled([...inflight]), new Promise((ok) => setTimeout(ok, 60_000).unref())]);
  if (!result && progress.tokens > 0) {
    // No result message, so no cost from the SDK: estimate it from the tokens seen, at Sonnet 5.5's prices (spec, section 13),
    // counting every token at the output price, capped at the task's own limit, so the daily limit does not undercount.
    progress.costMicroUsd = Math.max(progress.costMicroUsd, Math.min(progress.tokens * 10, c.limits.maxCostCents * 10_000));
  }

  const elapsed = now() - start;
  const nothing = pr ? `Draft PR ${(pr as any).number} stays open: ${(pr as any).url}.` : pushed ? `Branch ${pushed} was pushed; no pull request was opened.` : 'Nothing was pushed.';
  if (progress.stoppedBy) { outcome = 'stopped'; await post(`Stopped by <@${progress.stoppedBy}> at ${hhmm(progress.stopAt ?? now())} UTC. ${nothing}`); }
  else if (progress.reason === 'wall') { outcome = 'stopped'; await post(`Stopped: reached the ${Math.round(c.limits.maxWallSec / 60)} min limit. ${nothing}`); }
  else if (progress.reason?.startsWith('init: ')) { outcome = 'refused'; await post(`Refused: ${progress.reason.slice(6)}. The run was stopped before any tool call. Nothing was pushed.`); }
  else if (result?.subtype === 'error_max_turns') { outcome = 'stopped'; await post(`Stopped: reached ${c.limits.maxTurns} turns. ${nothing}`); }
  else if (result?.subtype === 'error_max_budget_usd') { outcome = 'stopped'; await post(`Stopped: reached the ${usd(c.limits.maxCostCents)} limit. ${nothing}`); }
  else if (result?.subtype === 'success') {
    outcome = pr ? 'pr' : 'answer';
    const summary = fromModel(result.result, c.linkAllowlist, 1200);
    const p = pr as any;
    const head = p ? `Done. Draft PR ${p.number} is open: ${p.url}. ${p.files} file${p.files === 1 ? '' : 's'} changed, ${p.added} lines added, ${p.removed} removed. CI runs next; a maintainer merges.` : 'Done. No change was pushed.';
    await post(`${head}\n${summary}\n${costLine(result, elapsed)}`);
  } else {
    outcome = 'failed';
    const why = progress.reason?.startsWith('error: ') ? fromModel(progress.reason.slice(7), c.linkAllowlist, 300) : result ? `the run ended with ${result.subtype}` : 'the run ended without a result';
    await post(`Failed: ${why}. ${nothing}`);
  }

  if (outcome === 'pr' || outcome === 'answer') {
    if (worktree) await removeWorktree(d.git, worktree.mirror, worktree.paths);
    rmSync(dir, { recursive: true, force: true });
  }
  const u = tokens(result);
  return {
    task: t.id, member: t.member, repo: `${t.repo.owner}/${t.repo.name}`, start: new Date(start).toISOString(), end: new Date(now()).toISOString(), outcome,
    model: c.limits.model, turns: progress.turns, durationMs: elapsed, ...u, costMicroUsd: progress.costMicroUsd, pr: (pr as any)?.url ?? null,
  };
}

function tokens(r: any) {
  const out = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  for (const m of Object.values((r?.modelUsage ?? {}) as Record<string, any>)) {
    out.inputTokens += Number(m.inputTokens) || 0;
    out.outputTokens += Number(m.outputTokens) || 0;
    out.cacheReadTokens += Number(m.cacheReadInputTokens) || 0;
    out.cacheWriteTokens += Number(m.cacheCreationInputTokens) || 0;
  }
  return out;
}

const costLine = (r: any, ms: number) => {
  const t = tokens(r);
  const all = t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens;
  return `Cost: ${usdMicro(Math.round((Number(r.total_cost_usd) || 0) * 1e6))} (estimate), ${thousands(all)} tokens, ${Number(r.num_turns) || 0} turns, ${minSec(ms)}.`;
};

export function buyLine(state: string, amount: string | null, c: Config): string {
  const sym = c.buy?.token.symbol ?? '';
  const dec = c.buy?.token.decimals ?? 0;
  const amt = amount ? ` ${units(amount, dec)} ${sym}` : '';
  if (state === 'needs_approval') return 'Crow: needs approval. An approver decides in #procurement.';
  if (state === 'released') return `Crow: delivered and paid,${amt || ' amount not read'}.`;
  if (state === 'not_bought') return 'Crow: not bought.';
  return 'Crow: no answer yet. The answer will follow here.';
}

