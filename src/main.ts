import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { BuyWaiter } from './buy.ts';
import { assertPrivateFile, CROW_REPOS, crowFullName, readConfig, sameOwner, type Config } from './config.ts';
import { writeAskpass, type GitEnv } from './git.ts';
import { GitHub } from './github.ts';
import { Intake } from './intake.ts';
import { makeLogger, State, takeLock } from './log.ts';
import { SlackApi } from './slack.ts';
import { runSocket } from './socket.ts';
import { runTask } from './task.ts';

export const OWN_ENV = ['OPS_AGENT_SLACK_BOT_TOKEN', 'OPS_AGENT_SLACK_APP_TOKEN', 'OPS_AGENT_ANTHROPIC_API_KEY', 'OPS_AGENT_GITHUB_APP_KEY_FILE'] as const;

export interface Secrets { botToken: string; appToken: string; anthropicKey: string; keyFile: string }

export function startChecks(env: NodeJS.ProcessEnv): Secrets {
  const problems: string[] = [];
  const get = (k: string) => env[k] ?? '';
  if (!get('OPS_AGENT_SLACK_BOT_TOKEN').startsWith('xoxb-')) problems.push('OPS_AGENT_SLACK_BOT_TOKEN is missing or is not a bot token');
  if (!get('OPS_AGENT_SLACK_APP_TOKEN').startsWith('xapp-')) problems.push('OPS_AGENT_SLACK_APP_TOKEN is missing or is not an app-level token');
  if (!get('OPS_AGENT_ANTHROPIC_API_KEY').startsWith('sk-ant-')) problems.push('OPS_AGENT_ANTHROPIC_API_KEY is missing or is not an Anthropic API key');
  if (!get('OPS_AGENT_GITHUB_APP_KEY_FILE')) problems.push('OPS_AGENT_GITHUB_APP_KEY_FILE is missing');
  const foreign = Object.keys(env).filter((k) => !(OWN_ENV as readonly string[]).includes(k) && /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|MNEMONIC|SEED)/i.test(k));
  if (foreign.length) problems.push(`the environment holds other secrets (${foreign.sort().join(', ')}); start the agent with env -i and its own env file only`);
  if (problems.length) throw new Error(`The agent will not start:\n- ${problems.join('\n- ')}`);
  return { botToken: get('OPS_AGENT_SLACK_BOT_TOKEN'), appToken: get('OPS_AGENT_SLACK_APP_TOKEN'), anthropicKey: get('OPS_AGENT_ANTHROPIC_API_KEY'), keyFile: get('OPS_AGENT_GITHUB_APP_KEY_FILE') };
}

function args(argv: string[]) {
  const command = argv[0] ?? '';
  const at = argv.indexOf('--config');
  const config = at >= 0 ? argv[at + 1] ?? '' : join(homedir(), 'ops-agent', 'config.json');
  const ask = argv.indexOf('--ask');
  return { command, config, ask: ask >= 0 ? argv[ask + 1] ?? '' : '' };
}

export function agentRoot(home: string): string {
  const root = join(home, 'ops-agent');
  const old = join(home, 'gofer');
  if (!existsSync(join(root, 'state')) && existsSync(join(old, 'state'))) throw new Error(`the agent's state is still in ${old}. Stop the old agent and move its state to ${join(root, 'state')}, so the day's limits are kept`);
  return root;
}

function setup(configPath: string) {
  const config = readConfig(configPath);
  const secrets = startChecks(process.env);
  assertPrivateFile(secrets.keyFile, 'the GitHub App key');
  const root = agentRoot(homedir());
  const dirs = { root, state: join(root, 'state'), work: join(root, 'work'), home: join(root, 'home'), claudeConfig: join(root, 'claude-config'), mirrors: join(root, 'mirrors') };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true, mode: 0o700 });
  const slack = new SlackApi({ botToken: secrets.botToken, appToken: secrets.appToken });
  const github = new GitHub({ clientId: config.github.clientId, readKey: () => readFileSync(secrets.keyFile, 'utf8') });
  const proxy = proxyOf(process.env);
  const git: GitEnv = { home: dirs.home, askpass: writeAskpass(dirs.state), protocol: 'https', proxy };
  return { config, secrets, dirs, slack, github, git, proxy };
}

export function proxyOf(env: NodeJS.ProcessEnv): string | undefined {
  const p = env.HTTPS_PROXY ?? env.https_proxy;
  if (!p) return undefined;
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{2,5}\/?$/.test(p)) throw new Error('HTTPS_PROXY must be a local address such as http://127.0.0.1:3128');
  return p;
}

export const KEEP_FAILED_WORK_DAYS = 7;

export function pruneWork(workDir: string, now: number = Date.now()): string[] {
  const removed: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(workDir); } catch { return removed; }
  for (const name of names) {
    if (!/^ops-\d{6}$/.test(name)) continue;
    const path = join(workDir, name);
    try {
      if (now - statSync(path).mtimeMs > KEEP_FAILED_WORK_DAYS * 86_400_000) { rmSync(path, { recursive: true, force: true }); removed.push(name); }
    } catch { continue; }
  }
  return removed;
}

async function mirror(configPath: string): Promise<void> {
  const { config, dirs, github, git } = setup(configPath);
  const { syncMirror } = await import('./git.ts');
  const pruned = pruneWork(dirs.work);
  if (pruned.length) console.log(`mirror: removed ${pruned.length} task folder(s) older than ${KEEP_FAILED_WORK_DAYS} days`);
  let failed = 0;
  for (const [key, r] of Object.entries(config.repos)) {
    const url = `https://github.com/${r.owner}/${r.name}.git`;
    const dir = join(dirs.mirrors, r.owner, `${r.name}.git`);
    try {
      if (r.public) await syncMirror(git, url, r.base, dir);
      else await github.withToken(r.owner, r.name, { contents: 'read' }, (t) => syncMirror(git, url, r.base, dir, t));
      console.log(`mirror: ${key} fetched`);
    } catch (e) {
      failed++;
      console.error(`mirror: ${key} failed: ${(e as Error).message}`);
    }
  }
  if (failed) process.exit(1);
}

async function check(configPath: string): Promise<void> {
  const { config, slack, github } = setup(configPath);
  const me = await slack.authTest();
  if (me.teamId !== config.teamId) throw new Error(`the Slack token belongs to workspace ${me.teamId}, not ${config.teamId}`);
  console.log(`Slack: workspace ${me.teamId}, ${config.name}'s bot user ${me.userId}, bot ID ${me.botId}. Crow's requesters list needs the bot ID.`);
  const installs = await github.installations();
  if (installs.length === 0) console.log('GitHub: the App has no installation. Install it on the repositories of the config.');
  for (const i of installs) {
    const repo = Object.values(config.repos).find((r) => r.owner.toLowerCase() === i.account.toLowerCase()) ?? Object.values(config.repos).find((r) => sameOwner(r.owner, i.account));
    if (!repo) { console.log(`GitHub: installation on ${i.account}, which no repository of the config names.`); continue; }
    const repos = await github.withToken(repo.owner, repo.name, { metadata: 'read' }, (t) => github.repositories(t));
    console.log(`GitHub: installed on ${i.account}; this token reaches ${repos.join(', ') || 'no repository'}.`);
    const outside = repos.filter((r) => !crowFullName(r));
    if (outside.length) console.log(`GitHub: the installation also reaches ${outside.join(', ')}. ${config.name} works only on ${CROW_REPOS.join(' and ')}: take the others off the App's installation.`);
  }
  console.log(`Secrets: the four OPS_AGENT_ values are present (values not shown). Buy tool: ${config.buy ? `on, channel ${config.buy.channel}` : 'off'}.`);
}

async function pair(configPath: string, ask: string): Promise<void> {
  const { config, slack } = setup(configPath);
  if (!config.buy) throw new Error('the config has no buy section');
  if (!/^[a-z][a-z ]{1,30}$/i.test(ask)) throw new Error('pair needs --ask "<words>": a thread command from Crow\'s README that buys nothing, such as its status command');
  const buy = config.buy;
  const me = await slack.authTest();
  const stop = new AbortController();
  const ts = await slack.post({ channel: buy.channel, text: `${config.name} pairing check: one thread command follows. Nothing is bought.` });
  const done = new Promise<void>((ok) => {
    const t = setTimeout(() => { console.log(`No answer from Crow within 60 s. Check that Crow lists ${config.name}'s bot ID in requesters and that both apps are in the channel.`); ok(); }, 60_000);
    void runSocket(slack, async (env) => {
      const e = env?.payload?.event;
      if (e?.type === 'app_mention' && e.channel === buy.channel && e.thread_ts === ts && e.user !== me.userId) {
        console.log(`Crow answered: user ${e.user}, bot_id ${e.bot_id ?? 'none'}, app_id ${e.app_id ?? 'none'}. Put the bot_id in buy.crowBotId.`);
        clearTimeout(t);
        ok();
      }
    }, { signal: stop.signal });
  });
  await new Promise((r) => setTimeout(r, 2000));
  await slack.post({ channel: buy.channel, thread_ts: ts, text: `<@${buy.crowBotUserId}> ${ask}` });
  await done;
  stop.abort();
}

async function run(configPath: string): Promise<void> {
  const { config, secrets, dirs, slack, github, git, proxy } = setup(configPath);
  const release = takeLock(dirs.state);
  process.on('exit', release);
  const log = makeLogger(join(dirs.state, 'ops-agent.log'));
  const me = await slack.authTest();
  if (me.teamId !== config.teamId) throw new Error(`the Slack token belongs to workspace ${me.teamId}, not ${config.teamId}`);
  const state = new State(dirs.state);
  const waiter = config.buy ? new BuyWaiter(config.buy) : null;
  const deps = { config, slack, github, state, waiter, log, query, git, gitBase: 'https://github.com', dirs, anthropicKey: secrets.anthropicKey, proxy };
  const intake = new Intake(config, slack, state, me.userId, (t, abort, p) => runTask(deps, t, abort, p), waiter, log);
  await intake.noticeRestart();
  const stop = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { log('agent.stopping', { signal: sig }); stop.abort(); });
  log('agent.started', { name: config.name, bot: me.userId, repos: Object.keys(config.repos), channels: config.opsChannels });
  await runSocket(slack, (env) => intake.onEnvelope(env), { signal: stop.signal, log: (l) => log('socket', { line: l }) });
  release();
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const a = args(process.argv.slice(2));
  const go = a.command === 'run' ? run : a.command === 'check' ? check : a.command === 'pair' ? (p: string) => pair(p, a.ask) : a.command === 'mirror' ? mirror : null;
  if (!go) { console.error('Usage: node src/main.ts run|check|pair|mirror --config <path> [--ask "<words>" for pair]'); process.exit(2); }
  go(a.config).catch((e: Error) => { console.error(e.message); process.exit(1); });
}

export type { Config };
