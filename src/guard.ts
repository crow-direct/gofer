// The PreToolUse hook (spec, section 6, guard rules). It answers deny or nothing; on nothing the SDK's own rules decide,
// so two separate layers must both agree before a file call runs.
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { HookCallback, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';

export const FILE_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write'] as const;
export const OWN_TOOLS = ['mcp__gofer__repo_diff', 'mcp__gofer__open_pr', 'mcp__gofer__ask_crow_to_buy'] as const;

/** Paths the agent may never change, whatever the repository says. CODEOWNERS paths of the base commit are added. */
export const ALWAYS_MAINTAINERS = ['/.github/', '/.claude/', '/CLAUDE.md', '/.gitmodules', '/.gitattributes'];

export interface GuardSpec {
  worktree: string;
  maintainers: string[];
  tools: string[];
}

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

const SECRET_FILE = (name: string) => { const n = name.toLowerCase(); return n === '.env' || n.startsWith('.env.') || n.endsWith('.pem') || n.endsWith('.key'); };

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
export function decide(spec: GuardSpec, tool: string, input: unknown): string | null {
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
    if (rel === '' || gitPath(rel)) return 'Gofer does not write into .git';
    if (protectedPath(rel, spec.maintainers)) return `${rel} is a maintainers-only path`;
    return null;
  }
  if (tool === 'Glob' || tool === 'Grep') {
    for (const key of ['path']) {
      if (i[key] === undefined) continue;
      if (typeof i[key] !== 'string') return `${key} must be text`;
      if (insideClone(spec.worktree, i[key] as string) === null) return 'the path is outside the task folder';
      if (gitPath(insideClone(spec.worktree, i[key] as string)!)) return 'Gofer does not search the .git folder';
    }
    for (const key of ['pattern', 'glob']) {
      const v = i[key];
      if (v === undefined) continue;
      if (typeof v !== 'string') return `${key} must be text`;
      if (tool === 'Grep' && key === 'pattern') continue; // a regular expression over contents, not a path
      if (v.startsWith('/') || v.startsWith('~') || v.split(/[\\/]/).includes('..')) return `${key} must stay inside the task folder`;
    }
    return null;
  }
  return `${tool} is not one of Gofer's tools`;
}

export function guard(spec: GuardSpec, onDeny?: (tool: string, why: string) => void): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const why = decide(spec, input.tool_name, input.tool_input);
    if (why === null) return {};
    onDeny?.(input.tool_name, why);
    return deny(why);
  };
}
