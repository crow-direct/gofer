import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export const SECRET_SHAPES: RegExp[] = [
  /xox[abposr]-[A-Za-z0-9-]{8,}/,
  /xapp-[A-Za-z0-9-]{8,}/,
  /\bgh[opsur]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];

export const looksSecret = (t: string): boolean => SECRET_SHAPES.some((r) => r.test(t));

export type Logger = (event: string, fields?: Record<string, unknown>) => void;

export function makeLogger(file: string | null, echo = true): Logger {
  return (event, fields = {}) => {
    let line = JSON.stringify({ at: new Date().toISOString(), event, ...fields });
    if (looksSecret(line)) line = JSON.stringify({ at: new Date().toISOString(), event: 'log.redacted', was: event });
    if (file) appendFileSync(file, `${line}\n`, { mode: 0o600 });
    if (echo) process.stderr.write(`${line}\n`);
  };
}

export interface UsageRecord {
  task: string;
  member: string;
  repo: string;
  start: string;
  end: string;
  outcome: string;
  model: string;
  alias: string;
  models: Record<string, number>;
  unexpected: string[];
  turns: number;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costMicroUsd: number;
  pr: string | null;
}

const today = (now: number) => new Date(now).toISOString().slice(0, 10);

export class State {
  readonly dir: string;
  private readonly now: () => number;
  constructor(dir: string, now: () => number = Date.now) {
    this.dir = dir;
    this.now = now;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  private read<T>(name: string, fallback: T): T {
    try { return JSON.parse(readFileSync(join(this.dir, name), 'utf8')) as T; } catch { return fallback; }
  }

  private write(name: string, value: unknown): void {
    const tmp = join(this.dir, `${name}.tmp`);
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    renameSync(tmp, join(this.dir, name));
  }

  nextTaskId(): string {
    const n = this.read<{ n: number }>('counter.json', { n: 0 }).n + 1;
    this.write('counter.json', { n });
    return `ops-${String(n).padStart(6, '0')}`;
  }

  openTasks(): Array<{ id: string; channel: string; thread: string }> { return this.read('open.json', []); }
  setOpenTasks(t: Array<{ id: string; channel: string; thread: string }>): void { this.write('open.json', t); }

  addUsage(r: UsageRecord): void { appendFileSync(join(this.dir, 'usage.jsonl'), `${JSON.stringify(r)}\n`, { mode: 0o600 }); }

  spentTodayMicro(): number {
    const day = today(this.now());
    let sum = 0;
    let text = '';
    try { text = readFileSync(join(this.dir, 'usage.jsonl'), 'utf8'); } catch { return 0; }
    for (const line of text.split('\n')) {
      if (!line) continue;
      try { const r = JSON.parse(line) as UsageRecord; if (r.end.slice(0, 10) === day) sum += r.costMicroUsd; } catch {  }
    }
    return sum;
  }

  purchases(task: string): { task: number; day: number } {
    const p = this.read<{ day: string; count: number; tasks: Record<string, number> }>('purchases.json', { day: '', count: 0, tasks: {} });
    return { task: p.tasks[task] ?? 0, day: p.day === today(this.now()) ? p.count : 0 };
  }

  countPurchase(task: string): void {
    const d = today(this.now());
    const p = this.read<{ day: string; count: number; tasks: Record<string, number> }>('purchases.json', { day: d, count: 0, tasks: {} });
    if (p.day !== d) { p.day = d; p.count = 0; }
    p.count += 1;
    p.tasks[task] = (p.tasks[task] ?? 0) + 1;
    this.write('purchases.json', p);
  }

  asksToday(): number {
    const v = this.read<{ day: string; count: number }>('asks.json', { day: '', count: 0 });
    return v.day === today(this.now()) ? v.count : 0;
  }

  countAsk(): void {
    this.write('asks.json', { day: today(this.now()), count: this.asksToday() + 1 });
  }
}

export function takeLock(dir: string): () => void {
  const path = join(dir, 'ops-agent.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => { try { if (readFileSync(path, 'utf8') === String(process.pid)) unlinkSync(path); } catch {  } };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const pid = Number(readFileSync(path, 'utf8'));
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) throw new Error(`another agent process (pid ${pid}) holds ${path}; run one instance only`);
      if (existsSync(path)) unlinkSync(path);
    }
  }
  throw new Error(`could not take the lock at ${path}`);
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
