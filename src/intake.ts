import { checkReply, type BuyWaiter } from './buy.ts';
import type { Config } from './config.ts';
import type { Logger, State, UsageRecord } from './log.ts';
import { say } from './say.ts';
import type { Slack } from './slack.ts';
import type { Progress } from './task.ts';
import type { TaskInfo } from './tools.ts';

type J = any;

export type Runner = (t: TaskInfo, abort: AbortController, p: Progress) => Promise<UsageRecord>;

interface Job { info: TaskInfo; abort: AbortController; progress: Progress }

const automated = (e: J) => Boolean(e.bot_id || e.app_id || e.subtype || e.bot_profile);

export class Intake {
  private readonly seenEvents = new Set<string>();
  private readonly seenMessages = new Set<string>();
  private running: Job | null = null;
  private readonly waiting: Job[] = [];
  private idle: Promise<void> = Promise.resolve();

  private readonly c: Config;
  private readonly slack: Slack;
  private readonly state: State;
  private readonly botUserId: string;
  private readonly run: Runner;
  private readonly waiter: BuyWaiter | null;
  private readonly log: Logger;
  private readonly now: () => number;

  constructor(c: Config, slack: Slack, state: State, botUserId: string, run: Runner, waiter: BuyWaiter | null, log: Logger, now: () => number = Date.now) {
    this.c = c; this.slack = slack; this.state = state; this.botUserId = botUserId; this.run = run; this.waiter = waiter; this.log = log; this.now = now;
  }

  drained(): Promise<void> { return this.idle; }

  async noticeRestart(): Promise<void> {
    for (const t of this.state.openTasks()) await this.slack.post({ channel: t.channel, thread_ts: t.thread, text: say.restarted }).catch(() => {});
    this.state.setOpenTasks([]);
  }

  async onEnvelope(env: J): Promise<void> {
    if (env?.type !== 'events_api') return;
    const e = env.payload?.event;
    if (e?.type !== 'app_mention') return;
    if (env.payload?.team_id !== this.c.teamId) return;
    if (automated(e)) {
      if (!this.waiter?.accept(e)) this.log('intake.bot_dropped', { channel: e.channel });
      return;
    }
    const user = typeof e.user === 'string' ? e.user : '';
    const member = this.c.members.includes(user);
    if (!this.c.opsChannels.includes(e.channel)) {
      if (member && e.channel !== this.c.buy?.channel) await this.private(e, say.wrongChannel);
      return;
    }
    if (!member) { await this.private(e, say.notMember); this.log('intake.not_member', { user }); return; }
    if (e.user_team && e.user_team !== this.c.teamId) return;
    const eventId = String(env.payload.event_id ?? '');
    const msgKey = `${e.channel}:${e.ts}`;
    if ((eventId && this.seenEvents.has(eventId)) || this.seenMessages.has(msgKey) || e.edited) return;
    if (eventId) this.seenEvents.add(eventId);
    this.seenMessages.add(msgKey);
    if (this.seenEvents.size > 5000) this.seenEvents.clear();
    if (this.seenMessages.size > 5000) this.seenMessages.clear();

    const text = String(e.text ?? '').replace(new RegExp(`<@${this.botUserId}(?:\\|[^>]*)?>`, 'g'), '').trim();
    const thread = String(e.thread_ts ?? e.ts);
    const command = /^(status|stop)[.!]?$/i.exec(text)?.[1]?.toLowerCase();
    if (command && e.thread_ts) return this.onCommand(command, e.channel, thread, user);
    const question = e.thread_ts ? this.waiter?.questionIn(e.channel, thread) ?? null : null;
    if (question) return this.onReply(question, e.channel, thread, user, text);
    if (text.length === 0) { await this.reply(e.channel, thread, say.empty); return; }
    if (text.length > this.c.limits.maxTaskChars) { await this.reply(e.channel, thread, say.tooLong(this.c.limits.maxTaskChars)); return; }

    let body = text;
    let repoKey = this.c.defaultRepo;
    let modelAlias = this.c.defaultModel;
    const seen = new Set<string>();
    for (;;) {
      const h = /^(repo|model):[ \t]*([A-Za-z0-9-]{1,40})[ \t]*(?:\n|$)/i.exec(body);
      if (!h) break;
      const key = h[1]!.toLowerCase();
      if (seen.has(key)) { await this.reply(e.channel, thread, say.twoHeaders(key)); return; }
      seen.add(key);
      const value = h[2]!.toLowerCase();
      body = body.slice(h[0].length).trimStart();
      if (key === 'repo') {
        if (!Object.hasOwn(this.c.repos, value)) { await this.reply(e.channel, thread, say.unknownRepo(Object.keys(this.c.repos))); return; }
        repoKey = value;
      } else {
        if (!Object.hasOwn(this.c.models, value)) { await this.reply(e.channel, thread, say.unknownModel(Object.keys(this.c.models))); return; }
        modelAlias = value;
      }
    }
    if (!body) { await this.reply(e.channel, thread, say.empty); return; }
    const model = this.c.models[modelAlias]!;
    if (!this.room(model.maxCostCents)) {
      const left = this.leftTodayCents();
      await this.reply(e.channel, thread, left <= 0 ? say.dailyLimit(this.c.limits.maxCostCentsPerDay) : say.dailyRoom(modelAlias, model.maxCostCents, left));
      return;
    }
    if (this.running && this.waiting.length >= this.c.limits.queue) { await this.reply(e.channel, thread, say.queueFull(this.waiting.length)); return; }

    const repo = this.c.repos[repoKey]!;
    const info: TaskInfo = { id: this.state.nextTaskId(), member: user, text: body, repoKey, repo, channel: e.channel, thread, modelAlias, model };
    const job: Job = { info, abort: new AbortController(), progress: { state: 'waiting', turns: 0, costMicroUsd: 0, since: this.now(), stoppedBy: null, stopAt: null, reason: null, tokens: 0 } };
    this.log('task.received', { task: info.id, member: user, repo: `${repo.owner}/${repo.name}` });
    await this.reply(e.channel, thread, say.received(info.id, `${repo.owner}/${repo.name}`, modelAlias, model.id, this.c.limits.maxTurns, model.maxCostCents, this.c.limits.maxWallSec));
    if (this.running) {
      this.waiting.push(job);
      this.saveOpen();
      await this.reply(e.channel, thread, say.queued(this.waiting.length, this.running.info.id, this.running.progress.since));
      return;
    }
    this.start(job);
  }

  private start(job: Job): void {
    this.running = job;
    job.progress.since = this.now();
    this.saveOpen();
    this.idle = (async () => {
      let next: Job | undefined = job;
      while (next) {
        this.running = next;
        try {
          const record = await this.run(next.info, next.abort, next.progress);
          this.state.addUsage(record);
          this.log('task.end', { task: record.task, outcome: record.outcome, turns: record.turns, costMicroUsd: record.costMicroUsd });
        } catch (e) {
          const t = next.info;
          const at = new Date(this.now()).toISOString();
          this.state.addUsage({ task: t.id, member: t.member, repo: `${t.repo.owner}/${t.repo.name}`, start: at, end: at, outcome: 'crashed', model: t.model.id, alias: t.modelAlias, models: {}, unexpected: [], turns: next.progress.turns, durationMs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costMicroUsd: t.model.maxCostCents * 10_000, pr: null });
          this.log('task.crashed', { task: t.id, why: (e as Error).message });
        }
        next = this.waiting.shift();
        if (next) {
          next.progress.since = this.now();
          while (next && !this.room(next.info.model.maxCostCents)) {
            const left = this.leftTodayCents();
            await this.reply(next.info.channel, next.info.thread, left <= 0 ? say.dailyLimit(this.c.limits.maxCostCentsPerDay) : say.dailyRoom(next.info.modelAlias, next.info.model.maxCostCents, left));
            next = this.waiting.shift();
          }
          if (next) next.progress.since = this.now();
        }
        this.running = next ?? null;
        this.saveOpen();
      }
    })();
  }

  private async onCommand(command: string, channel: string, thread: string, user: string): Promise<void> {
    const inThread = (j: Job | null) => j && j.info.channel === channel && j.info.thread === thread;
    const job = inThread(this.running) ? this.running! : this.waiting.find((w) => inThread(w));
    if (!job) { await this.reply(channel, thread, say.noTask); return; }
    if (command === 'status') {
      const where = job === this.running ? job.progress.state : `waiting as number ${this.waiting.indexOf(job) + 1}`;
      await this.reply(channel, thread, say.status(job.info.id, where, job.progress.turns, job.progress.tokens, job.progress.since));
      return;
    }
    if (job === this.running) {
      job.progress.stoppedBy = user;
      job.progress.stopAt = this.now();
      job.abort.abort();
      this.log('task.stop', { task: job.info.id, by: user });
      return;
    }
    this.waiting.splice(this.waiting.indexOf(job), 1);
    this.saveOpen();
    await this.reply(channel, thread, say.stoppedWaiting(job.info.id));
  }

  private async onReply(q: { postTs: string; member: string; question: string }, channel: string, thread: string, user: string, text: string): Promise<void> {
    const buy = this.c.buy;
    if (!buy || !this.waiter) return;
    if (user !== q.member) { await this.reply(channel, thread, `Only <@${q.member}>, who gave this task, can answer Crow's question. Nothing was passed on.`); return; }
    const refused = checkReply(buy, text);
    if (refused) { await this.reply(channel, thread, `Not passed on to Crow: ${refused}. Reply with "@${this.c.name}" and a short plain answer, such as "@${this.c.name} yes".`); return; }
    if (!this.waiter.relaying(q.postTs)) { await this.reply(channel, thread, 'Crow\'s question has had its replies. Nothing was passed on; give a new task to ask Crow again.'); return; }
    const ts = await this.slack.post({ channel: buy.channel, thread_ts: q.postTs, text: `<@${buy.crowBotUserId}> ${text.trim()}` });
    this.waiter.relayedAs(q.postTs, ts);
    this.log('buy.relayed', { channel, thread, ts });
    const link = await this.slack.permalink(buy.channel, ts).catch(() => null);
    await this.reply(channel, thread, `Passed your reply to Crow, word for word${link ? `: ${link}` : ''}. Crow's answer follows here.`);
  }

  private leftTodayCents(): number {
    return this.c.limits.maxCostCentsPerDay - Math.ceil(this.state.spentTodayMicro() / 10_000);
  }

  private room(cents: number): boolean {
    return this.leftTodayCents() >= cents;
  }

  private saveOpen(): void {
    this.state.setOpenTasks([...(this.running ? [this.running] : []), ...this.waiting].map((j) => ({ id: j.info.id, channel: j.info.channel, thread: j.info.thread })));
  }

  private async reply(channel: string, thread: string, text: string): Promise<void> {
    await this.slack.post({ channel, thread_ts: thread, text }).catch((e) => this.log('slack.post_failed', { why: (e as Error).message }));
  }

  private async private(e: J, text: string): Promise<void> {
    if (typeof e.user !== 'string' || !e.user) return;
    await this.slack.ephemeral({ channel: e.channel, user: e.user, text, thread_ts: e.thread_ts }).catch((x) => this.log('slack.ephemeral_failed', { why: (x as Error).message }));
  }
}
