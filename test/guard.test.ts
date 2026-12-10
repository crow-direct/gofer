import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { codeownersPaths, decide, FILE_TOOLS, OWN_TOOLS, protectedPath } from '../src/guard.ts';
import { tmp } from './helpers.ts';

const root = tmp('guard');
const clone = join(root, 'repo');
mkdirSync(join(clone, 'docs'), { recursive: true });
writeFileSync(join(clone, 'docs', 'a.md'), 'x');
symlinkSync('/etc', join(clone, 'etc-link'));
writeFileSync(join(root, 'outside.txt'), 'secret');
const spec = { worktree: clone, maintainers: codeownersPaths('# owners\n/spec/ @rafaeldavid\n/docs/decisions/ @r\n*.lock @r\n'), tools: [...FILE_TOOLS, ...OWN_TOOLS] };
const d = (tool: string, input: unknown) => decide(spec, tool, input);

describe('guard', () => {
  it('allows reads and edits inside the clone', () => {
    assert.equal(d('Read', { file_path: 'docs/a.md' }), null);
    assert.equal(d('Read', { file_path: join(clone, 'docs/a.md') }), null);
    assert.equal(d('Edit', { file_path: 'docs/a.md', old_string: 'x', new_string: 'y' }), null);
    assert.equal(d('Write', { file_path: 'docs/new/b.md', content: 'y' }), null);
    assert.equal(d('Glob', { pattern: '**/*.md' }), null);
    assert.equal(d('Grep', { pattern: '/etc/passwd', path: 'docs' }), null, 'a grep pattern is a content expression, not a path');
  });

  it('denies every tool outside the list', () => {
    for (const t of ['Bash', 'WebFetch', 'WebSearch', 'Agent', 'Task', 'NotebookEdit', 'mcp__other__x', 'mcp__ops-agent__merge']) assert.match(String(d(t, {})), /not one of this agent's tools/);
  });

  it('denies paths outside the clone: .., absolute, home, and through a symbolic link', () => {
    assert.match(String(d('Read', { file_path: '../outside.txt' })), /outside/);
    assert.match(String(d('Read', { file_path: '/Users/someone/project/.env' })), /outside/);
    assert.match(String(d('Read', { file_path: '~/.ssh/id_ed25519' })), /outside/);
    assert.match(String(d('Read', { file_path: 'etc-link/hosts' })), /outside/);
    assert.match(String(d('Write', { file_path: 'etc-link/new', content: '' })), /outside/);
    assert.match(String(d('Glob', { pattern: '*', path: '..' })), /outside/);
    assert.match(String(d('Glob', { pattern: '/Users/**' })), /inside the task folder/);
    assert.match(String(d('Glob', { pattern: '../**' })), /inside the task folder/);
    assert.match(String(d('Grep', { pattern: 'x', glob: '~/x' })), /inside the task folder/);
    assert.match(String(d('Read', { file_path: 'docs/\0a' })), /outside/);
  });

  it('judges a path through a link where the file system lands: a dangling link and a .. after a link', () => {
    mkdirSync(join(root, 'out', 'deep'), { recursive: true });
    symlinkSync(join(root, 'out', 'deep'), join(clone, 'deep-link'));
    symlinkSync(join(root, 'out', 'nothing-yet.txt'), join(clone, 'dangling-out'));
    symlinkSync('missing-target.md', join(clone, 'dangling-in'));
    symlinkSync('.github/workflows/ci.yml', join(clone, 'dangling-protected'));
    assert.match(String(d('Write', { file_path: 'dangling-out', content: 'x' })), /outside/);
    assert.match(String(d('Write', { file_path: 'dangling-protected', content: 'x' })), /outside/);
    assert.match(String(d('Write', { file_path: 'dangling-in', content: 'x' })), /outside/);
    assert.match(String(d('Write', { file_path: 'deep-link/../x.txt', content: 'x' })), /outside/);
    assert.match(String(d('Read', { file_path: 'deep-link/../../outside.txt' })), /outside/);
    assert.match(String(d('Write', { file_path: `${clone}/deep-link/../x.txt`, content: 'x' })), /outside/);
    assert.match(String(d('Write', { file_path: 'not-there/../etc-link/x', content: 'x' })), /outside/, 'a .. out of a missing folder still meets the link after it');
    assert.match(String(d('Read', { file_path: 'not-there/deeper/../../etc-link/hosts' })), /outside/);
    assert.equal(d('Write', { file_path: 'docs/../docs/c.md', content: 'x' }), null, 'a .. that never passes a link stays where the text says');
    assert.equal(d('Write', { file_path: 'docs/new/../c.md', content: 'x' }), null, 'a .. after a folder that does not exist yet stays inside');
  });

  it('denies writes into .git in any letter case, and reads of it', () => {
    for (const p of ['.git', '.git/hooks/pre-push', '.GIT/config', 'sub/.Git/config']) assert.match(String(d('Write', { file_path: p, content: 'x' })), /\.git/);
    assert.match(String(d('Read', { file_path: '.git' })), /\.git/);
  });

  it('denies maintainers-only paths, from the fixed list and from CODEOWNERS', () => {
    for (const p of ['.github/workflows/ci.yml', '.GitHub/x', '.claude/settings.json', 'CLAUDE.md', 'claude.md', 'spec/schemas/a.json', 'docs/decisions/0001.md', 'pnpm.lock', '.gitmodules'])
      assert.match(String(d('Edit', { file_path: p, old_string: 'a', new_string: 'b' })), /maintainers-only/, p);
    assert.equal(d('Edit', { file_path: 'docs/specs.md', old_string: 'a', new_string: 'b' }), null, 'a prefix that is not the folder is allowed');
  });

  it('denies reads of environment and key files', () => {
    for (const p of ['.env', '.env.local', 'config/deploy.pem', 'id.key', 'sub/.ENV']) assert.match(String(d('Read', { file_path: p })), /key or environment/, p);
  });

  it('reads CODEOWNERS patterns the way GitHub anchors them', () => {
    assert.equal(protectedPath('a/b/x.lock', ['*.lock']), true);
    assert.equal(protectedPath('spec', ['/spec/']), true);
    assert.equal(protectedPath('src/spec/a', ['/spec/']), false);
    assert.equal(protectedPath('anything', ['*']), true);
  });
});
