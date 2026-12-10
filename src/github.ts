import { createSign } from 'node:crypto';
import { sameOwner } from './config.ts';

type J = any;

export class GitHubError extends Error {
  readonly status: number;
  readonly what: string;
  readonly detail: string;
  constructor(status: number, what: string, detail = '') { super(`GitHub answered ${status} on ${what}`); this.status = status; this.what = what; this.detail = detail; }
}

export const NO_DRAFTS_NOTE = '> Opened as a regular pull request, because this repository\'s GitHub plan has no draft pull requests. It is not ready until a maintainer says so; a maintainer reviews and merges, the agent never does.';

const detailOf = (j: any): string => [j?.message, ...(Array.isArray(j?.errors) ? j.errors.map((e: any) => e?.message ?? e?.code) : [])].filter((x) => typeof x === 'string').join('; ').slice(0, 300);

const ROUTES: Array<[string, RegExp]> = [
  ['POST', /^\/app\/installations\/\d+\/access_tokens$/],
  ['GET', /^\/app\/installations$/],
  ['GET', /^\/installation\/repositories$/],
  ['DELETE', /^\/installation\/token$/],
  ['POST', /^\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pulls$/],
  ['POST', /^\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+\/labels$/],
];

export const routeAllowed = (method: string, path: string): boolean => ROUTES.some(([m, re]) => m === method && re.test(path));

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export function appJwt(clientId: string, pem: string, nowSec: number = Math.floor(Date.now() / 1000)): string {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 120, iss: clientId }));
  const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(pem);
  return `${head}.${body}.${b64url(sig)}`;
}

export type Permissions = { contents?: 'read' | 'write'; pull_requests?: 'write'; metadata?: 'read' };

export interface GitHubOptions {
  clientId: string;
  readKey: () => string;
  base?: string;
  web?: string;
  fetch?: typeof fetch;
}

export class GitHub {
  private readonly base: string;
  private readonly f: typeof fetch;
  private installationId: number | null = null;
  private readonly o: GitHubOptions;
  constructor(o: GitHubOptions) {
    this.o = o;
    this.base = o.base ?? 'https://api.github.com';
    this.f = o.fetch ?? fetch;
  }

  private async call(method: string, path: string, auth: string, body?: unknown): Promise<J> {
    if (!routeAllowed(method, path)) throw new Error(`the agent's GitHub client refuses ${method} ${path}: not on its route list`);
    const res = await this.f(`${this.base}${path}`, {
      method,
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${auth}`, 'x-github-api-version': '2022-11-28', 'user-agent': 'crow-ops-agent', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 204) return null;
    const json = (await res.json().catch(() => null)) as J;
    if (!res.ok) throw new GitHubError(res.status, `${method} ${path.replace(/\d{3,}/g, '{id}')}`, detailOf(json));
    return json;
  }

  private jwt(): string { return appJwt(this.o.clientId, this.o.readKey()); }

  async installations(): Promise<Array<{ id: number; account: string }>> {
    const j = await this.call('GET', '/app/installations', this.jwt());
    return (Array.isArray(j) ? j : []).map((x: J) => ({ id: Number(x.id), account: String(x.account?.login ?? '') }));
  }

  async installationFor(owner: string): Promise<number> {
    if (this.installationId !== null) return this.installationId;
    const all = await this.installations();
    const found = all.find((i) => i.account.toLowerCase() === owner.toLowerCase()) ?? all.find((i) => sameOwner(i.account, owner));
    if (!found) throw new Error(`the GitHub App is not installed on ${owner}`);
    this.installationId = found.id;
    return found.id;
  }

  async mint(owner: string, repo: string, permissions: Permissions): Promise<string> {
    const id = await this.installationFor(owner);
    const j = await this.call('POST', `/app/installations/${id}/access_tokens`, this.jwt(), { repositories: [repo], permissions });
    if (typeof j?.token !== 'string' || !j.token) throw new Error('GitHub returned no token');
    return j.token;
  }

  async repositories(token: string): Promise<string[]> {
    const j = await this.call('GET', '/installation/repositories', token);
    return (j?.repositories ?? []).map((r: J) => String(r.full_name));
  }

  async revoke(token: string): Promise<void> { await this.call('DELETE', '/installation/token', token); }

  async draftPull(token: string, owner: string, repo: string, p: { title: string; head: string; base: string; body: string }): Promise<{ number: number; url: string; draft: boolean }> {
    let j: any;
    let draft = true;
    try {
      j = await this.call('POST', `/repos/${owner}/${repo}/pulls`, token, { ...p, draft: true, maintainer_can_modify: true });
    } catch (e) {
      if (!(e instanceof GitHubError) || e.status !== 422 || !/draft/i.test(e.detail)) throw e;
      draft = false;
      j = await this.call('POST', `/repos/${owner}/${repo}/pulls`, token, { ...p, body: `${NO_DRAFTS_NOTE}\n${p.body}`, draft: false, maintainer_can_modify: true });
    }
    const url = String(j?.html_url ?? '');
    const web = this.o.web ?? 'https://github.com/';
    const m = url.startsWith(web) ? /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)$/.exec(url.slice(web.length)) : null;
    if (!m || !sameOwner(m[1]!, owner) || m[2]!.toLowerCase() !== repo.toLowerCase() || Number(m[3]) !== Number(j.number)) throw new Error('GitHub returned an unexpected pull request address');
    return { number: Number(j.number), url, draft };
  }

  async label(token: string, owner: string, repo: string, n: number, label: string): Promise<void> {
    await this.call('POST', `/repos/${owner}/${repo}/issues/${n}/labels`, token, { labels: [label] });
  }

  async withToken<T>(owner: string, repo: string, permissions: Permissions, use: (token: string) => Promise<T>): Promise<T> {
    const token = await this.mint(owner, repo, permissions);
    try {
      return await use(token);
    } finally {
      await this.revoke(token).catch(() => {  });
    }
  }
}
