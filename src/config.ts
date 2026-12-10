import { readFileSync, statSync } from 'node:fs';

export interface RepoConfig { owner: string; name: string; base: string; public: boolean }

export interface BuyConfig {
  channel: string;
  crowBotUserId: string;
  crowBotId: string;
  token: { symbol: string; decimals: number };
  maxPricePerRequest: string;
  maxPerTask: number;
  maxPerDay: number;
  waitSec: number;
  inPrivateRepoTasks: boolean;
  deliveryToPr: boolean;
  maxDeliveryBytes: number;
  askCrow: boolean;
  maxAsksPerDay: number;
}

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelConfig {
  id: string;
  effort: Effort;
  maxCostCents: number;
  outputCentsPerMTok: number;
  inputCentsPerMTok: number;
  workers: string[];
}

export interface WorkerConfig { provider: 'anthropic'; id: string; effort: Effort; maxTurns: number }

export interface Limits {
  maxTurns: number;
  maxWallSec: number;
  maxCostCentsPerDay: number;
  maxTaskChars: number;
  queue: number;
}

export interface Config {
  name: string;
  teamId: string;
  opsChannels: string[];
  members: string[];
  repos: Record<string, RepoConfig>;
  defaultRepo: string;
  github: { clientId: string; botName: string; botEmail: string };
  buy: BuyConfig | null;
  models: Record<string, ModelConfig>;
  defaultModel: string;
  workers: Record<string, WorkerConfig>;
  workersEnabled: boolean;
  limits: Limits;
  linkAllowlist: string[];
}

export class ConfigError extends Error {}

export const CROW_OWNERS = ['rafaeldavid', 'crow-direct'] as const;
export const CROW_REPOS = ['crow', 'crow-ops-private'] as const;
export const DEFAULT_NAME = 'Odin';
const lower = (v: string) => v.toLowerCase();
export const crowOwner = (owner: string): boolean => (CROW_OWNERS as readonly string[]).includes(lower(owner));
export const sameOwner = (a: string, b: string): boolean => lower(a) === lower(b) || (crowOwner(a) && crowOwner(b));
export const crowRepo = (owner: string, name: string): boolean => crowOwner(owner) && (CROW_REPOS as readonly string[]).includes(lower(name));
export const crowFullName = (fullName: string): boolean => { const [owner, name, ...rest] = fullName.split('/'); return rest.length === 0 && !!owner && !!name && crowRepo(owner, name); };

const AGENT_NAME = /^[A-Z][A-Za-z]{1,19}$/;
const TEAM = /^T[A-Z0-9]{6,}$/;
const CHANNEL = /^[CG][A-Z0-9]{6,}$/;
const USER = /^[UW][A-Z0-9]{6,}$/;
const BOT = /^B[A-Z0-9]{6,}$/;
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const MODEL = /^claude-[a-z0-9]+(?:-[a-z0-9]+)+$/;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MOVING = /latest|^(?:claude-)?(?:sonnet|opus|haiku|fable)$|^claude-(?:sonnet|opus|haiku|fable)-latest$/;
const pinned = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !MODEL.test(v) || MOVING.test(v)) fail(`${name} must be a pinned model ID such as claude-sonnet-5-5, never an alias or latest`);
  return v as string;
};
const effortOf = (v: unknown, name: string) => {
  const e = v ?? 'medium';
  if (!EFFORTS.includes(e as string)) fail(`${name} must be one of ${EFFORTS.join(', ')}`);
  return e as Effort;
};

const fail = (why: string): never => { throw new ConfigError(`config: ${why}`); };
const int = (v: unknown, name: string, min: number, max: number): number => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) fail(`${name} must be a whole number from ${min} to ${max}`);
  return v as number;
};
const str = (v: unknown, name: string, re: RegExp): string => {
  if (typeof v !== 'string' || !re.test(v)) fail(`${name} is missing or malformed`);
  return v as string;
};
const list = (v: unknown, name: string, re: RegExp, min = 1): string[] => {
  if (!Array.isArray(v) || v.length < min) fail(`${name} must list at least ${min} value${min === 1 ? '' : 's'}`);
  return (v as unknown[]).map((x, i) => str(x, `${name}[${i}]`, re));
};

export function parseConfig(raw: unknown): Config {
  const c = raw as Record<string, any>;
  if (!c || typeof c !== 'object') fail('the file is not a JSON object');
  const name = c.name === undefined ? DEFAULT_NAME : c.name;
  if (typeof name !== 'string' || !AGENT_NAME.test(name)) fail('name must be 2 to 20 plain letters, the first a capital');
  if (lower(name) === 'crow') fail('name must not be Crow, which is another agent');
  const teamId = str(c.teamId, 'teamId', TEAM);
  const opsChannels = list(c.opsChannels, 'opsChannels', CHANNEL);
  if (Array.isArray(c.members) && c.members.some((m: unknown) => typeof m === 'string' && BOT.test(m))) fail('members must be people (U… IDs); a bot can never give this agent a task');
  const members = list(c.members, 'members', USER);
  if (!c.repos || typeof c.repos !== 'object') fail('repos is missing');
  const repos: Record<string, RepoConfig> = {};
  for (const [key, r] of Object.entries(c.repos as Record<string, any>)) {
    str(key, 'a repos key', /^[a-z0-9-]{1,40}$/);
    if (typeof r?.public !== 'boolean') fail(`repos.${key}.public must be true or false`);
    repos[key] = { owner: str(r.owner, `repos.${key}.owner`, NAME), name: str(r.name, `repos.${key}.name`, NAME), base: str(r.base, `repos.${key}.base`, /^[A-Za-z0-9._/-]{1,100}$/), public: r.public };
    if (!crowRepo(repos[key]!.owner, repos[key]!.name)) fail(`repos.${key} names ${repos[key]!.owner}/${repos[key]!.name}; this agent works only on ${CROW_REPOS.join(' and ')}, owned by ${CROW_OWNERS.join(' or ')}, and never on its own repository`);
  }
  if (Object.keys(repos).length === 0) fail('repos must list at least one repository');
  const defaultRepo = str(c.defaultRepo, 'defaultRepo', /^[a-z0-9-]{1,40}$/);
  if (!Object.hasOwn(repos, defaultRepo)) fail('defaultRepo must be a key of repos');
  const slug = `crow-${lower(name)}`;
  const github = {
    clientId: str(c.github?.clientId, 'github.clientId', /^(Iv[0-9a-zA-Z.]{4,40}|[0-9]{1,12})$/),
    botName: str(c.github?.botName ?? `${slug}[bot]`, 'github.botName', /^[a-z0-9-]{1,34}\[bot\]$/),
    botEmail: str(c.github?.botEmail ?? `${slug}[bot]@users.noreply.github.com`, 'github.botEmail', /^[0-9+]*[a-z0-9-]{1,34}\[bot\]@users\.noreply\.github\.com$/),
  };
  let buy: BuyConfig | null = null;
  if (c.buy) {
    const b = c.buy;
    const decimals = int(b.token?.decimals, 'buy.token.decimals', 0, 30);
    buy = {
      channel: str(b.channel, 'buy.channel', CHANNEL),
      crowBotUserId: str(b.crowBotUserId, 'buy.crowBotUserId', USER),
      crowBotId: b.crowBotId === undefined || b.crowBotId === '' ? '' : str(b.crowBotId, 'buy.crowBotId', BOT),
      token: { symbol: str(b.token?.symbol, 'buy.token.symbol', /^[A-Za-z]{2,12}$/), decimals },
      maxPricePerRequest: str(b.maxPricePerRequest, 'buy.maxPricePerRequest (base units, a decimal string)', /^(0|[1-9][0-9]{0,30})$/),
      maxPerTask: int(b.maxPerTask, 'buy.maxPerTask', 0, 10),
      maxPerDay: int(b.maxPerDay, 'buy.maxPerDay', 0, 1000),
      waitSec: int(b.waitSec, 'buy.waitSec', 10, 100),
      inPrivateRepoTasks: b.inPrivateRepoTasks === true,
      deliveryToPr: b.deliveryToPr === true,
      maxDeliveryBytes: b.maxDeliveryBytes === undefined ? 2_000_000 : int(b.maxDeliveryBytes, 'buy.maxDeliveryBytes', 1, 5_000_000),
      askCrow: b.askCrow === true,
      maxAsksPerDay: b.maxAsksPerDay === undefined ? 5 : int(b.maxAsksPerDay, 'buy.maxAsksPerDay', 0, 1000),
    };
    if (opsChannels.includes(buy.channel)) fail('buy.channel must not be an ops channel');
  }
  const l = c.limits ?? {};
  const limits: Limits = {
    maxTurns: int(l.maxTurns, 'limits.maxTurns', 1, 500),
    maxWallSec: int(l.maxWallSec, 'limits.maxWallSec', 30, 86_400),
    maxCostCentsPerDay: int(l.maxCostCentsPerDay, 'limits.maxCostCentsPerDay', 1, 1_000_000),
    maxTaskChars: int(l.maxTaskChars, 'limits.maxTaskChars', 1, 40_000),
    queue: int(l.queue, 'limits.queue', 0, 100),
  };
  const workers: Record<string, WorkerConfig> = {};
  for (const [name, w] of Object.entries((c.workers ?? {}) as Record<string, any>)) {
    str(name, 'a workers key', /^[a-z][a-z0-9-]{0,30}$/);
    if (w?.provider !== 'anthropic') fail(`workers.${name}.provider must be anthropic; workers at other providers come later`);
    workers[name] = { provider: 'anthropic', id: pinned(w.id, `workers.${name}.id`), effort: effortOf(w.effort, `workers.${name}.effort`), maxTurns: int(w.maxTurns, `workers.${name}.maxTurns`, 1, 100) };
  }
  if (!c.models || typeof c.models !== 'object' || Object.keys(c.models).length === 0) fail('models must list at least one model');
  const models: Record<string, ModelConfig> = {};
  for (const [alias, m] of Object.entries(c.models as Record<string, any>)) {
    str(alias, 'a models key', /^[a-z][a-z0-9-]{0,30}$/);
    const ws = m?.workers === undefined ? [] : Array.isArray(m.workers) ? m.workers : fail(`models.${alias}.workers must be a list`);
    for (const w of ws as unknown[]) if (typeof w !== 'string' || !Object.hasOwn(workers, w)) fail(`models.${alias}.workers names ${String(w)}, which is not in workers`);
    models[alias] = {
      id: pinned(m?.id, `models.${alias}.id`),
      effort: effortOf(m?.effort, `models.${alias}.effort`),
      maxCostCents: int(m?.maxCostCents, `models.${alias}.maxCostCents`, 1, 100_000),
      outputCentsPerMTok: int(m?.outputCentsPerMTok, `models.${alias}.outputCentsPerMTok`, 1, 1_000_000),
      inputCentsPerMTok: m?.inputCentsPerMTok === undefined ? Math.ceil(int(m?.outputCentsPerMTok, `models.${alias}.outputCentsPerMTok`, 1, 1_000_000) / 5) : int(m.inputCentsPerMTok, `models.${alias}.inputCentsPerMTok`, 1, 1_000_000),
      workers: ws as string[],
    };
  }
  const defaultModel = str(c.defaultModel, 'defaultModel', /^[a-z][a-z0-9-]{0,30}$/);
  if (!Object.hasOwn(models, defaultModel)) fail('defaultModel must be a key of models');
  for (const m of Object.values(models)) if (m.maxCostCents > limits.maxCostCentsPerDay) fail('a model\'s maxCostCents must fit inside limits.maxCostCentsPerDay');
  const workersEnabled = c.workersEnabled === true;
  const linkAllowlist = list(c.linkAllowlist ?? ['github.com'], 'linkAllowlist', HOST);
  return { name, teamId, opsChannels, members, repos, defaultRepo, github, buy, models, defaultModel, workers, workersEnabled, limits, linkAllowlist };
}

export function assertPrivateFile(path: string, what: string): void {
  let mode: number;
  try { mode = statSync(path).mode; } catch { throw new ConfigError(`${what} not found at ${path}`); }
  if ((mode & 0o077) !== 0) throw new ConfigError(`${what} at ${path} is readable by group or others; run: chmod 600 "${path}"`);
}

export function assertNotWritable(path: string, what: string): void {
  let st;
  try { st = statSync(path); } catch { throw new ConfigError(`${what} not found at ${path}`); }
  if ((st.mode & 0o022) !== 0) throw new ConfigError(`${what} at ${path} is writable by group or others; run: chmod go-w "${path}"`);
}

export function readConfig(path: string): Config {
  assertNotWritable(path, 'the config');
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new ConfigError(`config: ${path} is not valid JSON`); }
  return parseConfig(raw);
}
