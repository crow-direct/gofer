// The PreToolUse hook (spec, section 6, guard rules). It answers deny or nothing; on nothing the SDK's own rules decide,
// so two separate layers must both agree before a file call runs.
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { HookCallback, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';

export const FILE_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write'] as const;
export const READ_TOOLS = ['Read', 'Glob', 'Grep'] as const;
export const OWN_TOOLS = ['mcp__gofer__repo_diff', 'mcp__gofer__open_pr', 'mcp__gofer__ask_crow_to_buy'] as const;

/** Paths the agent may never change, whatever the repository says. CODEOWNERS paths of the base commit are added. */
/** Patterns without a leading slash match at any depth, so a nested CLAUDE.md or .gitattributes is caught too. */
export const ALWAYS_MAINTAINERS = ['/.github/', '.claude/', 'CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'GEMINI.md', '.mcp.json', '.cursor/', '.cursorrules', '.windsurfrules', 'copilot-instructions.md', '.gitmodules', '.gitattributes', 'CODEOWNERS'];

export interface GuardSpec {
  worktree: string;
  maintainers: string[];
  tools: string[];
  /** The task's worker names; empty when the task has none. */
  workers?: string[];
  /** Agent calls made so far in this task. */
  agentCalls?: { n: number };
  /** Hand-offs allowed per task. */
  maxAgentCalls?: number;
}

const AGENT_KEYS = new Set(['description', 'prompt', 'subagent_type']);

/** Turns CODEOWNERS text into path patterns. Comments, blank lines and owners are dropped. */
export function codeownersPaths(text: string): string[] {
  return text.split('\n').map((l) => l.replace(/#.*$/, '').trim()).filter(Boolean).map((l) => l.split(/\s+/)[0]!).filter(Boolean);
}

/** True when a repository-relative path (forward slashes) falls under one of the patterns. Case is ignored: macOS file systems ignore it too. */
export function protectedPath(rel: string, patterns: string[]): boolean {
  const p = `/${rel.replace(/\\/g, '/').replace(/^\/+/, '')}`.toLowerCase();
  return [...ALWAYS_MAINTAINERS, ...patterns].some((raw) => {
    const anchored = raw.startsWith('/');
    const body = raw.toLowerCase().replace(/^\/+/, '').replace(/\/+$/, '');
    if (!body) return true; // "/" or "*" alone owns the whole repository
    const glob = body.split('**').map((part) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')).join('.*');
    return new RegExp(`${anchored ? '^/' : '(?:^|/)'}${glob}(?:/.*)?$`).test(p);
  });
}

/** True when the path, or any segment of it, is a .git folder or file in any letter case. */
export const gitPath = (rel: string): boolean => rel.split(/[\\/]/).some((s) => s.toLowerCase() === '.git');

/** A glob segment that names an environment file, a key file or .git outright. Wildcard tricks are covered by the clone step, which removes such files. */
const SECRET_SEGMENT = (glob: string) => glob.toLowerCase().split(/[\\/]/).some((seg) => seg === '.git' || /^\.env($|[.*?[{])/.test(seg) || /\.(pem|key)$/.test(seg));
export const SECRET_FILE = (name: string) => { const n = name.toLowerCase(); return n === '.env' || n.startsWith('.env.') || n.endsWith('.pem') || n.endsWith('.key'); };
/** Write paths must be plain ASCII: the file system folds some letters (the long s, U+017F, becomes s), so a check on the typed name could miss the real one. */
const ASCII_PATH = /^[\x20-\x7e]+$/;

/** Resolves a path against the clone and follows symbolic links on the part that exists. Null when it leaves the clone. */
export function insideClone(root: string, p: string): string | null {
  if (typeof p !== 'string' || p.includes('\0')) return null;
  if (p.startsWith('~')) return null;
  const abs = resolve(root, p);
  let probe = abs;
  const rest: string[] = [];
  while (!existsSync(probe)) {
    const up = dirname(probe);
    if (up === probe) return null;
    rest.unshift(basename(probe));
    probe = up;
  }
  let real: string;
  try { real = join(realpathSync(probe), ...rest); } catch { return null; }
  const rel = relative(root, real);
  if (rel === '') return '';
  if (rel.startsWith('..') || isAbsolute(rel)) return null;
  return rel.split(sep).join('/');
}

const deny = (why: string): HookJSONOutput => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } });

/** The pure decision, so tests need no SDK. Returns a reason to deny, or null. */
export function decide(spec: GuardSpec, tool: string, input: unknown, agentId?: string): string | null {
  // Rule 1: a call from inside a worker may only read, under the same path rules.
  if (agentId !== undefined) {
    if (!(READ_TOOLS as readonly string[]).includes(tool)) return `a worker may only read; ${tool} is refused`;
    return decide({ ...spec, tools: [...READ_TOOLS] }, tool, input);
  }
  // Rule 2: the planner's hand-off to a worker.
  if (tool === 'Agent' || tool === 'Task') {
    const workers = spec.workers ?? [];
    if (workers.length === 0) return `${tool} is not one of Gofer's tools`;
    const i = (input ?? {}) as Record<string, unknown>;
    const extra = Object.keys(i).filter((k) => !AGENT_KEYS.has(k));
    if (extra.length) return `a hand-off takes description, prompt and subagent_type only; ${extra.join(', ')} refused`;
    if (typeof i.subagent_type !== 'string' || !workers.includes(i.subagent_type)) return `a hand-off must name one of this task's workers: ${workers.join(', ')}`;
    if (typeof i.prompt !== 'string' || i.prompt.length === 0 || i.prompt.length > 8000) return 'a hand-off prompt must hold 1 to 8,000 characters';
    const counter = spec.agentCalls ?? { n: 0 };
    if (counter.n >= (spec.maxAgentCalls ?? 6)) return `this task has used its ${spec.maxAgentCalls ?? 6} hand-offs`;
    counter.n += 1;
    return null;
  }
  if (!spec.tools.includes(tool)) return `${tool} is not one of Gofer's tools`;
  if (tool.startsWith('mcp__gofer__')) return null;
  const i = (input ?? {}) as Record<string, unknown>;
  if (tool === 'Read' || tool === 'Edit' || tool === 'Write') {
    if (typeof i.file_path !== 'string') return 'file_path is missing';
    const rel = insideClone(spec.worktree, i.file_path);
    if (rel === null) return 'the path is outside the task folder';
    if (tool === 'Read') {
      if (SECRET_FILE(basename(rel))) return 'Gofer does not read key or environment files';
      if (gitPath(rel)) return 'Gofer does not read the .git folder';
      return null;
    }
    if (!ASCII_PATH.test(i.file_path)) return 'Gofer writes only plain ASCII paths';
    if (rel === '' || gitPath(rel)) return 'Gofer does not write into .git';
    if (protectedPath(rel, spec.maintainers)) return `${rel} is a maintainers-only path`;
    return null;
  }
  if (tool === 'Glob' || tool === 'Grep') {
    if (i.path !== undefined) {
      if (typeof i.path !== 'string') return 'path must be text';
      const rel = insideClone(spec.worktree, i.path);
      if (rel === null) return 'the path is outside the task folder';
      if (gitPath(rel)) return 'Gofer does not search the .git folder';
      if (SECRET_FILE(basename(rel))) return 'Gofer does not read key or environment files';
    }
    for (const key of ['pattern', 'glob']) {
      const v = i[key];
      if (v === undefined) continue;
      if (typeof v !== 'string') return `${key} must be text`;
      if (tool === 'Grep' && key === 'pattern') continue; // a regular expression over contents, not a path
      if (v.startsWith('/') || v.startsWith('~') || v.split(/[\\/]/).includes('..')) return `${key} must stay inside the task folder`;
      if (SECRET_SEGMENT(v)) return `${key} must not select key, environment or .git files`;
    }
    return null;
  }
  return `${tool} is not one of Gofer's tools`;
}

export function guard(spec: GuardSpec, onDeny?: (tool: string, why: string, agentId?: string) => void): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    // Any agent_id at all, of any type, means the call comes from inside a worker: fail closed to the worker's rules.
    const raw = (input as any).agent_id;
    const agentId = raw === undefined ? undefined : String(raw);
    const why = decide(spec, input.tool_name, input.tool_input, agentId);
    if (why === null) return {};
    onDeny?.(input.tool_name, why, agentId);
    return deny(why);
  };
}
