import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const script = new URL('../scripts/osv-diff.mjs', import.meta.url).pathname;

type Group = { ids: string[]; aliases?: string[] };
const scan = (pkgs: { name: string; version: string; groups: Group[] }[]) => ({
  results: [{
    source: { path: 'pnpm-lock.yaml', type: 'lockfile' },
    packages: pkgs.map((p) => ({ package: { name: p.name, version: p.version, ecosystem: 'npm' }, vulnerabilities: [], groups: p.groups })),
  }],
});
const crossSpawn = { name: 'cross-spawn', version: '7.0.6', groups: [{ ids: ['GHSA-m6qr-m48x-3xhh'], aliases: ['CVE-2026-0001'] }] };
const lodash = { name: 'lodash', version: '4.17.20', groups: [{ ids: ['GHSA-35jh-r3h4-6jhm'] }] };

const dir = mkdtempSync(join(tmpdir(), 'osv-diff-'));
const file = (name: string, body: unknown) => {
  const p = join(dir, name);
  writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body));
  return p;
};
const run = (...args: string[]) => {
  try {
    return { code: 0, out: execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', stdio: 'pipe' }) };
  } catch (e) {
    const err = e as { status: number; stdout: string };
    return { code: err.status, out: err.stdout };
  }
};

describe('osv-diff: the dependency scan fails a pull request only on advisories it adds', () => {
  const base = file('base.json', scan([crossSpawn]));

  it('passes when the head keeps only the advisories the base has, a version bump and an alias included', () => {
    assert.equal(run(base, file('same.json', scan([crossSpawn]))).code, 0);
    assert.equal(run(base, file('bump.json', scan([{ name: 'cross-spawn', version: '7.0.7', groups: [{ ids: ['CVE-2026-0001'] }] }]))).code, 0);
  });

  it('fails on a package version the head adds with a known advisory, and names it', () => {
    const r = run(base, file('more.json', scan([crossSpawn, lodash])));
    assert.equal(r.code, 1);
    assert.match(r.out, /Advisories this pull request adds: 1\n {2}GHSA-35jh-r3h4-6jhm: npm lodash 4\.17\.20 in pnpm-lock\.yaml/);
  });

  it('fails on a new advisory for a package the base already has', () => {
    const r = run(base, file('new-id.json', scan([{ ...crossSpawn, groups: [...crossSpawn.groups, { ids: ['GHSA-ghv9-86vm-4v8m'] }] }])));
    assert.equal(r.code, 1);
    assert.match(r.out, /GHSA-ghv9-86vm-4v8m: npm cross-spawn/);
  });

  it('reads an empty file as no results, fails closed on a file that is not JSON, and exits 2 without both files', () => {
    assert.equal(run(file('empty.json', ''), file('empty2.json', '')).code, 0);
    assert.notEqual(run(base, file('text.json', 'Scanning dir ./')).code, 0);
    assert.equal(run(base).code, 2);
  });
});
