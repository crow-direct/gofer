import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function findings(report, root = '') {
  const out = [];
  const prefix = root ? `${resolve(root)}/` : '';
  for (const result of report?.results ?? []) {
    const path = String(result.source?.path ?? '');
    const source = prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path;
    for (const entry of result.packages ?? []) {
      const pkg = entry.package ?? {};
      const groups = entry.groups?.length
        ? entry.groups.map((g) => [...(g.ids ?? []), ...(g.aliases ?? [])])
        : (entry.vulnerabilities ?? []).map((v) => [v.id, ...(v.aliases ?? [])]);
      for (const group of groups) {
        const ids = [...new Set(group.filter(Boolean).map(String))].sort();
        if (ids.length) out.push({ ecosystem: String(pkg.ecosystem ?? ''), name: String(pkg.name ?? ''), version: String(pkg.version ?? ''), source, ids });
      }
    }
  }
  return out;
}

export function added(base, head) {
  const known = new Map();
  for (const f of base) {
    const key = `${f.ecosystem}\u0000${f.name}`;
    if (!known.has(key)) known.set(key, new Set());
    for (const id of f.ids) known.get(key).add(id);
  }
  return head.filter((f) => !f.ids.some((id) => known.get(`${f.ecosystem}\u0000${f.name}`)?.has(id)));
}

export function line(f) {
  return `${f.ids.join(', ')}: ${f.ecosystem} ${f.name} ${f.version} in ${f.source}`;
}

export function parse(text) {
  return text.trim() === '' ? { results: [] } : JSON.parse(text);
}

export function report(base, head) {
  const fresh = added(base, head);
  const list = (title, items) => [`${title}: ${items.length}`, ...items.map((f) => `  ${line(f)}`)];
  return {
    ok: fresh.length === 0,
    text: [
      ...list('Advisories on the base commit', base),
      ...list('Advisories on the head commit', head),
      ...list('Advisories this pull request adds', fresh),
    ].join('\n'),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [baseFile, headFile, baseRoot = '', headRoot = ''] = process.argv.slice(2);
  if (!baseFile || !headFile) {
    console.error('usage: node scripts/osv-diff.mjs <base.json> <head.json> [base-root] [head-root]');
    process.exit(2);
  }
  const base = findings(parse(readFileSync(baseFile, 'utf8')), baseRoot);
  const head = findings(parse(readFileSync(headFile, 'utf8')), headRoot);
  const r = report(base, head);
  console.log(r.text);
  if (!r.ok) {
    console.log('The dependency scan fails: the head commit has advisories the base commit lacks. Bump the package to a fixed version, or add an entry to the osv-scanner.toml beside the lockfile with an end date and a reason.');
    process.exit(1);
  }
  console.log('The dependency scan passes: the head commit adds no advisory.');
}
