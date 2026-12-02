// Hardened git (spec, section 6, workspace). The git folder sits outside the clone; every call names it by flag,
// loads no system or global config, runs no hook, uses no credential helper and never prompts.
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export interface GitPaths { gitDir: string; workTree: string }

export interface GitEnv {
  /** An empty folder used as HOME for git. */
  home: string;
  /** The ask-pass helper, written once by writeAskpass. */
  askpass: string;
  /** 'https' in production; tests use a file remote. */
  protocol: 'https' | 'file';
  /** The forward proxy on the machine, passed to git as HTTPS_PROXY. */
  proxy?: string;
}

export class GitError extends Error {}

export function writeAskpass(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'askpass.sh');
  // The token reaches git through this helper and one process's environment only: never a URL, an argument or a config file.
  writeFileSync(path, '#!/bin/sh\ncase "$1" in\n  Username*) printf \'%s\\n\' x-access-token ;;\n  *) printf \'%s\\n\' "$GOFER_GIT_TOKEN" ;;\nesac\n', { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

const hardening = (protocol: GitEnv['protocol']): string[] => [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.symlinks=false',
  '-c', 'credential.helper=',
  '-c', 'protocol.allow=never',
  '-c', `protocol.${protocol}.allow=always`,
  '-c', 'submodule.recurse=false',
  '-c', 'commit.gpgSign=false',
  '-c', 'tag.gpgSign=false',
];

export function gitEnv(env: GitEnv, token?: string): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
    HOME: env.home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: env.askpass,
    GIT_PROTOCOL_FROM_USER: '0',
    LC_ALL: 'C',
  };
  if (env.proxy) { e.HTTPS_PROXY = env.proxy; e.https_proxy = env.proxy; }
  if (token) e.GOFER_GIT_TOKEN = token;
  return e;
}

export function git(env: GitEnv, args: string[], o: { paths?: GitPaths; token?: string; input?: string; maxBuffer?: number } = {}): Promise<string> {
  const full = [...hardening(env.protocol), ...(o.paths ? ['--git-dir', o.paths.gitDir, '--work-tree', o.paths.workTree] : []), ...args];
  return new Promise((ok, fail) => {
    const child = execFile('git', full, { env: gitEnv(env, o.token), maxBuffer: o.maxBuffer ?? 32 * 1024 * 1024, timeout: 300_000, cwd: o.paths?.workTree ?? env.home }, (err, stdout, stderr) => {
      if (err) {
        const said = String(stderr || err.message).split('\n').filter((l) => l && !/token|password|authorization/i.test(l)).slice(-3).join(' ');
        fail(new GitError(`git ${args.find((a, k) => !a.startsWith('-') && !(k > 0 && args[k - 1] === '--git-dir')) ?? ''} failed: ${said}`));
      } else ok(stdout);
    });
    if (o.input !== undefined) child.stdin?.end(o.input);
  });
}

/** A shallow clone of one branch, with the git folder beside the work tree instead of inside it. */
export async function clone(env: GitEnv, url: string, branch: string, dir: string, token?: string): Promise<GitPaths> {
  const paths = { gitDir: join(dir, 'git'), workTree: join(dir, 'repo') };
  if (existsSync(paths.workTree)) throw new GitError(`the folder ${paths.workTree} exists already`);
  await git(env, ['clone', '--depth', '1', '--single-branch', '--no-tags', '--no-recurse-submodules', '--branch', branch,
    '--config', 'core.symlinks=false', '--config', 'core.hooksPath=/dev/null', '--separate-git-dir', paths.gitDir, url, paths.workTree], { token });
  return paths;
}

/** A bare mirror of one repository, kept warm across tasks. It lives outside every work tree the model can write. */
export async function syncMirror(env: GitEnv, url: string, branch: string, mirror: string, token?: string): Promise<void> {
  if (!/^[A-Za-z0-9._/-]{1,100}$/.test(branch) || branch.startsWith('-')) throw new GitError('the base branch name is not plain');
  await withLock(`${mirror}.lock`, () => syncMirrorUnlocked(env, url, branch, mirror, token));
}

/** One writer per mirror at a time: the timer and a task may both fetch. The lock is a folder; mkdir is atomic. A lock
 *  older than 10 min is taken as stale (a fetch has a 5 min limit). Waits up to 120 s. */
export async function withLock<T>(lock: string, fn: () => Promise<T>): Promise<T> {
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  const end = Date.now() + 120_000;
  for (;;) {
    try { mkdirSync(lock, { mode: 0o700 }); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      try { if (Date.now() - statSync(lock).mtimeMs > 600_000) { rmSync(lock, { recursive: true, force: true }); continue; } } catch { continue; }
      if (Date.now() > end) throw new GitError(`the mirror is busy: ${lock} is held`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  try { return await fn(); } finally { rmSync(lock, { recursive: true, force: true }); }
}

async function syncMirrorUnlocked(env: GitEnv, url: string, branch: string, mirror: string, token?: string): Promise<void> {
  if (!existsSync(join(mirror, 'HEAD'))) {
    mkdirSync(dirname(mirror), { recursive: true, mode: 0o700 });
    await git(env, ['clone', '--bare', '--no-tags', '--single-branch', '--branch', branch, '--config', 'core.symlinks=false', '--config', 'core.hooksPath=/dev/null', url, mirror], { token });
  }
  await git(env, ['--git-dir', mirror, 'fetch', '--no-tags', '--prune', '--no-recurse-submodules', url, `+refs/heads/${branch}:refs/heads/${branch}`], { token });
  await git(env, ['--git-dir', mirror, 'worktree', 'prune'], {});
}

/** A fresh, detached work tree of the base branch for one task. The git folder for it stays inside the mirror; its path
 *  is read from the new work tree's .git file at once, before any model runs, and every later call names it by flag. */
export async function addWorktree(env: GitEnv, mirror: string, branch: string, dir: string): Promise<GitPaths> {
  const workTree = join(dir, 'repo');
  if (existsSync(workTree)) throw new GitError(`the folder ${workTree} exists already`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  await git(env, ['--git-dir', mirror, 'worktree', 'add', '--detach', workTree, `refs/heads/${branch}`], {});
  const pointer = /^gitdir: (.+)$/m.exec(readFileSync(join(workTree, '.git'), 'utf8'))?.[1]?.trim() ?? '';
  const gitDir = isAbsolute(pointer) ? pointer : resolve(workTree, pointer);
  if (!gitDir.startsWith(join(mirror, 'worktrees'))) throw new GitError('the new work tree points outside its mirror');
  return { gitDir, workTree };
}

/** Removes a task's work tree and its record in the mirror. */
export async function removeWorktree(env: GitEnv, mirror: string, p: GitPaths): Promise<void> {
  await git(env, ['--git-dir', mirror, 'worktree', 'remove', '--force', p.workTree], {}).catch(() => {});
  rmSync(dirname(p.workTree), { recursive: true, force: true });
  await git(env, ['--git-dir', mirror, 'worktree', 'prune'], {}).catch(() => {});
}

/** Stages everything in the work tree. */
export const stageAll = (env: GitEnv, p: GitPaths) => git(env, ['add', '--all', '--', '.'], { paths: p });

export const diffCached = (env: GitEnv, p: GitPaths, extra: string[] = []) => git(env, ['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', ...extra], { paths: p });

export const showBase = async (env: GitEnv, p: GitPaths, path: string): Promise<string | null> => {
  try { return await git(env, ['show', `HEAD:${path}`], { paths: p }); } catch { return null; }
};

export async function commit(env: GitEnv, p: GitPaths, who: { name: string; email: string }, message: string): Promise<string> {
  await git(env, ['-c', `user.name=${who.name}`, '-c', `user.email=${who.email}`, 'commit', '--no-verify', '--signoff', '--file', '-'], { paths: p, input: message });
  return (await git(env, ['rev-parse', 'HEAD'], { paths: p })).trim();
}

/** Pushes HEAD to one new branch. Never a force push; the ref is built by the host. */
export async function pushBranch(env: GitEnv, p: GitPaths, url: string, branch: string, token: string): Promise<void> {
  if (!/^ops-agent\/[a-z0-9-]{1,80}$/.test(branch)) throw new GitError('the branch name is not one Gofer builds');
  await git(env, ['push', '--no-verify', '--porcelain', url, `HEAD:refs/heads/${branch}`], { paths: p, token });
}

/** Removes tracked files from the work tree before the model starts, and tells git to ignore their absence,
 *  so no tool can read them and no commit deletes them. Returns the paths hidden. */
export async function hideTracked(env: GitEnv, p: GitPaths, match: (name: string) => boolean): Promise<string[]> {
  const files = (await git(env, ['ls-files', '-z'], { paths: p })).split('\0').filter((f) => f && match(f.split('/').pop() ?? ''));
  if (!files.length) return [];
  await git(env, ['update-index', '--skip-worktree', '-z', '--stdin'], { paths: p, input: files.join('\0') });
  for (const f of files) rmSync(join(p.workTree, f), { force: true });
  return files;
}
