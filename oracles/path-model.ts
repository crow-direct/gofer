import fc from 'fast-check';

export const NAMES = [
  'docs', 'src', 'a.md', 'new', 'deep', 'notes.txt', 'repo', 'outside',
  '.git', '.github', 'workflows', '.githubx', 'github',
  'CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'GEMINI.md', '.claude', 'settings.json', '.mcp.json', '.cursor', '.cursorrules', '.windsurfrules', 'copilot-instructions.md', '.gitmodules', '.gitattributes', 'CODEOWNERS', 'CLAUDE.mdx', 'my-CLAUDE.md',
  'spec', 'specs.md', 'decisions', 'pnpm.lock', 'x.lockfile', 'secrets.txt',
  '.env', '.env.local', '.envrc', 'id.key', 'cert.pem', 'keys',
  'café', 'ｃlaude.md', '.gіt', 'nul\u0000x',
] as const;
export type Name = (typeof NAMES)[number];

export const PATTERNS = ['/spec/', '*.lock', '/docs/decisions/', 'secrets.txt', '*'] as const;
export type Pattern = (typeof PATTERNS)[number];

export interface Seg {
  name: number;
  spelling: number;
}

export const spell = (name: string, spelling: number): string => name === 'repo' ? name :
  spelling === 1 ? name.toUpperCase() : spelling === 2 ? [...name].map((c, i) => (i % 2 ? c.toUpperCase() : c.toLowerCase())).join('') : name;

export const segArb: fc.Arbitrary<Seg> = fc.record({ name: fc.nat({ max: NAMES.length - 1 }), spelling: fc.nat({ max: 2 }) });
export const patternsArb: fc.Arbitrary<number[]> = fc.uniqueArray(fc.nat({ max: PATTERNS.length - 1 }), { maxLength: 3 });

const lower = (s: string) => s.toLowerCase();

export const AGENT_FILES = ['claude.md', 'claude.local.md', 'agents.md', 'gemini.md', '.claude', '.mcp.json', '.cursor', '.cursorrules', '.windsurfrules', 'copilot-instructions.md', '.gitmodules', '.gitattributes', 'codeowners'];

export function isGit(segs: readonly string[]): boolean {
  return segs.some((s) => lower(s) === '.git');
}

function listed(segs: readonly string[], pattern: Pattern): boolean {
  const s = segs.map(lower);
  switch (pattern) {
    case '/spec/': return s[0] === 'spec';
    case '/docs/decisions/': return s[0] === 'docs' && s[1] === 'decisions';
    case '*.lock': return s.some((x) => x.endsWith('.lock'));
    case 'secrets.txt': return s.includes('secrets.txt');
    case '*': return s.length > 0;
  }
}

export function maintainersOnly(segs: readonly string[], patterns: readonly Pattern[]): boolean {
  const s = segs.map(lower);
  if (s[0] === '.github') return true;
  if (s.some((x) => AGENT_FILES.includes(x))) return true;
  return patterns.some((p) => listed(segs, p));
}

export function secretName(name: string): boolean {
  const n = lower(name);
  return n === '.env' || n.startsWith('.env.') || n.endsWith('.pem') || n.endsWith('.key');
}

export const plainAscii = (s: string): boolean => [...s].every((c) => c.charCodeAt(0) >= 0x20 && c.charCodeAt(0) <= 0x7e);
