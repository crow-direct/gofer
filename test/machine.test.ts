import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { assertNotWritable } from '../src/config.ts';
import { gitEnv, withLock } from '../src/git.ts';
import { proxyOf } from '../src/main.ts';
import { runTask, type Progress } from '../src/task.ts';
import { bareRemote, config, deps, FakeSlack, fakeQuery, newPlayed, startGitHub, taskInfo, tmp } from './helpers.ts';

describe('the machine', () => {
  it('takes only a local proxy address', () => {
    assert.equal(proxyOf({}), undefined);
    assert.equal(proxyOf({ HTTPS_PROXY: 'http://127.0.0.1:3128' }), 'http://127.0.0.1:3128');
    for (const bad of ['http://proxy.example:3128', 'http://user:pw@127.0.0.1:3128', 'socks5://127.0.0.1:1080', 'http://127.0.0.1:3128/x'])
      assert.throws(() => proxyOf({ HTTPS_PROXY: bad }), /local address/, bad);
  });

  it('passes the proxy to git and to the model subprocess, and nothing else of the host', async () => {
    assert.equal(gitEnv({ home: '/h', askpass: '/a', protocol: 'https', proxy: 'http://127.0.0.1:3128' }).HTTPS_PROXY, 'http://127.0.0.1:3128');
    assert.equal(gitEnv({ home: '/h', askpass: '/a', protocol: 'https' }).HTTPS_PROXY, undefined);
    const root = tmp('machine-task');
    const remote = bareRemote(root);
    const g = await startGitHub();
    const played = newPlayed();
    const d = { ...deps(root, { slack: new FakeSlack(), gh: g, gitBase: remote.gitBase, query: fakeQuery([{ final: 'x' }], played) }), proxy: 'http://127.0.0.1:3128' };
    const p: Progress = { state: '', turns: 0, costMicroUsd: 0, since: 0, stoppedBy: null, stopAt: null, reason: null, tokens: 0 };
    await runTask(d, taskInfo(config()), new AbortController(), p);
    assert.equal(played.options!.env!.HTTPS_PROXY, 'http://127.0.0.1:3128');
    assert.equal(played.options!.env!.NO_PROXY, 'localhost,127.0.0.1');
    await g.close();
  });

  it('refuses a config that group or others can write, and allows one they can only read', () => {
    const dir = tmp('machine-config');
    const f = join(dir, 'config.json');
    writeFileSync(f, '{}');
    chmodSync(f, 0o640);
    assertNotWritable(f, 'the config');
    chmodSync(f, 0o664);
    assert.throws(() => assertNotWritable(f, 'the config'), /writable by group or others/);
    chmodSync(f, 0o646);
    assert.throws(() => assertNotWritable(f, 'the config'), /writable by group or others/);
  });

  it('lets one writer at a time into a mirror, and takes over a stale lock', async () => {
    const dir = tmp('machine-lock');
    const lock = join(dir, 'm.git.lock');
    const order: string[] = [];
    let release!: () => void;
    const first = withLock(lock, async () => { order.push('a start'); await new Promise<void>((ok) => { release = ok; }); order.push('a end'); });
    await new Promise((r) => setTimeout(r, 50));
    const second = withLock(lock, async () => { order.push('b'); });
    await new Promise((r) => setTimeout(r, 600));
    assert.deepEqual(order, ['a start']);
    release();
    await Promise.all([first, second]);
    assert.deepEqual(order, ['a start', 'a end', 'b']);
    assert.equal(existsSync(lock), false);
    mkdirSync(lock);
    const old = (Date.now() - 11 * 60_000) / 1000;
    utimesSync(lock, old, old);
    await withLock(lock, async () => { order.push('after stale'); });
    assert.equal(order.at(-1), 'after stale');
  });
});

describe('kept task folders', () => {
  it('the mirror timer removes task folders older than 7 days and leaves newer ones and other names', async () => {
    const { pruneWork } = await import('../src/main.ts');
    const dir = tmp('machine-prune');
    for (const n of ['ops-000001', 'ops-000002', 'mirrors-not-a-task']) mkdirSync(join(dir, n));
    const old = (Date.now() - 8 * 86_400_000) / 1000;
    utimesSync(join(dir, 'ops-000001'), old, old);
    utimesSync(join(dir, 'mirrors-not-a-task'), old, old);
    assert.deepEqual(pruneWork(dir), ['ops-000001']);
    assert.equal(existsSync(join(dir, 'ops-000001')), false);
    assert.equal(existsSync(join(dir, 'ops-000002')), true);
    assert.equal(existsSync(join(dir, 'mirrors-not-a-task')), true);
  });
});
