// GitHub App tokens and the few REST calls Gofer makes (spec, section 9). The documented steps, with node:crypto and fetch.
import { createSign } from 'node:crypto';

type J = any;

export class GitHubError extends Error {
  readonly status: number;
  readonly what: string;
  constructor(status: number, what: string) { super(`GitHub answered ${status} on ${what}`); this.status = status; this.what = what; }
}

/** The only requests the client sends. Anything else is refused before it leaves: there is no merge route. */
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

/** An App token: RS256, issuer the App's client ID, issued 60 s ago, expiring 120 s ahead. */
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
  /** Where pull request pages live; a returned address must start with it. */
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
    if (!routeAllowed(method, path)) throw new Error(`Gofer's GitHub client refuses ${method} ${path}: not on its route list`);
    const res = await this.f(`${this.base}${path}`, {
      method,
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${auth}`, 'x-github-api-version': '2022-11-28', 'user-agent': 'gofer-agent', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 204) return null;
    const json = (await res.json().catch(() => null)) as J;
    if (!res.ok) throw new GitHubError(res.status, `${method} ${path.replace(/\d{3,}/g, '{id}')}`);
    return json;
  }

  private jwt(): string { return appJwt(this.o.clientId, this.o.readKey()); }

  async installations(): Promise<Array<{ id: number; account: string }>> {
    const j = await this.call('GET', '/app/installations', this.jwt());
    return (Array.isArray(j) ? j : []).map((x: J) => ({ id: Number(x.id), account: String(x.account?.login ?? '') }));
  }

  async installationFor(owner: string): Promise<number> {
    if (this.installationId !== null) return this.installationId;
    const found = (await this.installations()).find((i) => i.account.toLowerCase() === owner.toLowerCase());
    if (!found) throw new Error(`the GitHub App is not installed on ${owner}`);
    this.installationId = found.id;
    return found.id;
  }

  /** A token for one repository with only the named permissions. GitHub expires it after 1 hour; Gofer revokes it sooner. */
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

  async draftPull(token: string, owner: string, repo: string, p: { title: string; head: string; base: string; body: string }): Promise<{ number: number; url: string }> {
    const j = await this.call('POST', `/repos/${owner}/${repo}/pulls`, token, { ...p, draft: true, maintainer_can_modify: true });
    const url = String(j?.html_url ?? '');
    if (!url.startsWith(this.o.web ?? 'https://github.com/')) throw new Error('GitHub returned an unexpected pull request address');
    return { number: Number(j.number), url };
  }

  async label(token: string, owner: string, repo: string, n: number, label: string): Promise<void> {
    await this.call('POST', `/repos/${owner}/${repo}/issues/${n}/labels`, token, { labels: [label] });
  }

  /** Mints a token, hands it to one use, and revokes it whatever happens. */
  async withToken<T>(owner: string, repo: string, permissions: Permissions, use: (token: string) => Promise<T>): Promise<T> {
    const token = await this.mint(owner, repo, permissions);
    try {
      return await use(token);
    } finally {
      await this.revoke(token).catch(() => { /* it expires after 1 hour anyway */ });
    }
  }
}
