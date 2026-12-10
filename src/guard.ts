import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { HookCallback, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';

export const FILE_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write'] as const;
export const READ_TOOLS = ['Read', 'Glob', 'Grep'] as const;
export const TOOL_SERVER = 'ops-agent';
export const OWN_TOOLS = ['mcp__ops-agent__repo_diff', 'mcp__ops-agent__open_pr', 'mcp__ops-agent__read_repo_file', 'mcp__ops-agent__ask_crow_to_buy', 'mcp__ops-agent__ask_crow'] as const;

export const ALWAYS_MAINTAINERS = ['/.github/', '.claude/', 'CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'GEMINI.md', '.mcp.json', '.cursor/', '.cursorrules', '.windsurfrules', 'copilot-instructions.md', '.gitmodules', '.gitattributes', 'CODEOWNERS'];

export interface GuardSpec {
  worktree: string;
  maintainers: string[];
  tools: string[];
  workers?: string[];
  agentCalls?: { n: number };
  maxAgentCalls?: number;
}

const AGENT_KEYS = new Set(['description', 'prompt', 'subagent_type']);

export function codeownersPaths(text: string): string[] {
  return text.split('\n').map((l) => l.replace(/#.*$/, '').trim()).filter(Boolean).map((l) => l.split(/\s+/)[0]!).filter(Boolean);
}

export function protectedPath(rel: string, patterns: string[]): boolean {
  const p = `/${rel.replace(/\\/g, '/').replace(/^\/+/, '')}`.toLowerCase();
  return [...ALWAYS_MAINTAINERS, ...patterns].some((raw) => {
    const anchored = raw.startsWith('/');
    const body = raw.toLowerCase().replace(/^\/+/, '').replace(/\/+$/, '');
    if (!body) return true;
    const glob = body.split('**').map((part) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')).join('.*');
    return new RegExp(`${anchored ? '^/' : '(?:^|/)'}${glob}(?:/.*)?$`).test(p);
  });
}

export const gitPath = (rel: string): boolean => rel.split(/[\\/]/).some((s) => s.toLowerCase() === '.git');

const SECRET_SEGMENT = (glob: string) => glob.toLowerCase().split(/[\\/]/).some((seg) => seg === '.git' || /^\.env($|[.*?[{])/.test(seg) || /\.(pem|key)$/.test(seg));
export const SECRET_FILE = (name: string) => { const n = name.toLowerCase(); return n === '.env' || n.startsWith('.env.') || n.endsWith('.pem') || n.endsWith('.key'); };
const ASCII_PATH = /^[\x20-\x7e]+$/;

function landing(start: string, segments: string[]): string | null {
  let at = start;
  for (const seg of segments) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { at = dirname(at); continue; }
    const next = join(at, seg);
    let link: boolean;
    try { link = lstatSync(next).isSymbolicLink(); } catch { at = next; continue; }
    if (!link) { at = next; continue; }
    try { at = realpathSync(next); } catch { return null; }
  }
  return at;
}

export function insideClone(root: string, p: string): string | null {
  if (typeof p !== 'string' || p.includes('\0')) return null;
  if (p.startsWith('~')) return null;
  let base: string;
  try { base = realpathSync(root); } catch { return null; }
  const parts = p.split(sep === '\\' ? /[\\/]/ : '/');
  const real = isAbsolute(p) ? landing(realpathSync(sep), parts) : landing(base, parts);
  if (real === null) return null;
  const rel = relative(base, real);
  if (rel === '') return '';
  if (rel.startsWith('..') || isAbsolute(rel)) return null;
  return rel.split(sep).join('/');
}

const deny = (why: string): HookJSONOutput => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } });

export function decide(spec: GuardSpec, tool: string, input: unknown, agentId?: string): string | null {
  if (agentId !== undefined) {
    if (!(READ_TOOLS as readonly string[]).includes(tool)) return `a worker may only read; ${tool} is refused`;
    return decide({ ...spec, tools: [...READ_TOOLS] }, tool, input);
  }
  if (tool === 'Agent' || tool === 'Task') {
    const workers = spec.workers ?? [];
    if (workers.length === 0) return `${tool} is not one of this agent's tools`;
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
  if (!spec.tools.includes(tool)) return `${tool} is not one of this agent's tools`;
  if (tool.startsWith('mcp__ops-agent__')) return null;
  const i = (input ?? {}) as Record<string, unknown>;
  if (tool === 'Read' || tool === 'Edit' || tool === 'Write') {
    if (typeof i.file_path !== 'string') return 'file_path is missing';
    const rel = insideClone(spec.worktree, i.file_path);
    if (rel === null) return 'the path is outside the task folder';
    if (tool === 'Read') {
      if (SECRET_FILE(basename(rel))) return 'this agent does not read key or environment files';
      if (gitPath(rel)) return 'this agent does not read the .git folder';
      return null;
    }
    if (!ASCII_PATH.test(i.file_path)) return 'this agent writes only plain ASCII paths';
    if (rel === '' || gitPath(rel)) return 'this agent does not write into .git';
    if (protectedPath(rel, spec.maintainers)) return `${rel} is a maintainers-only path`;
    return null;
  }
  if (tool === 'Glob' || tool === 'Grep') {
    if (i.path !== undefined) {
      if (typeof i.path !== 'string') return 'path must be text';
      const rel = insideClone(spec.worktree, i.path);
      if (rel === null) return 'the path is outside the task folder';
      if (gitPath(rel)) return 'this agent does not search the .git folder';
      if (SECRET_FILE(basename(rel))) return 'this agent does not read key or environment files';
    }
    for (const key of ['pattern', 'glob']) {
      const v = i[key];
      if (v === undefined) continue;
      if (typeof v !== 'string') return `${key} must be text`;
      if (tool === 'Grep' && key === 'pattern') continue;
      if (v.startsWith('/') || v.startsWith('~') || v.split(/[\\/]/).includes('..')) return `${key} must stay inside the task folder`;
      if (SECRET_SEGMENT(v)) return `${key} must not select key, environment or .git files`;
    }
    return null;
  }
  return `${tool} is not one of this agent's tools`;
}

export function guard(spec: GuardSpec, onDeny?: (tool: string, why: string, agentId?: string) => void): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const raw = (input as any).agent_id;
    const agentId = raw === undefined ? undefined : String(raw);
    const why = decide(spec, input.tool_name, input.tool_input, agentId);
    if (why === null) return {};
    onDeny?.(input.tool_name, why, agentId);
    return deny(why);
  };
}
