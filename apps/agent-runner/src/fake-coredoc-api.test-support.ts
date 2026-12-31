import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  type AssignSubscriptionKeyRequest,
  AssignSubscriptionKeyRequestSchema,
  type AssignSubscriptionKeyResponse,
  AttachIssueRequestSchema,
  ClaimRequestSchema,
  type CompleteTurnRequest,
  CompleteTurnRequestSchema,
  EventBatchSchema,
  HeartbeatRequestSchema,
  type ProposeScope,
  ProposeScopeRequestSchema,
  QuestionsPolicy,
  type ReportQuestion,
  resolveManifest,
  ReportQuestionRequestSchema,
  type RequestRepo,
  RequestRepoRequestSchema,
  type RequestRepoResponse,
  ReserveBranchRequestSchema,
  RUNNER_LEASE_HEADER,
  type RunnerEvent,
  type RunnerStartupProblem,
  RunnerStartupProblemSchema,
  ScopeAcceptancePolicy,
  SetRunTitleRequestSchema,
  type SubmitResult,
  SubmitResultRequestSchema,
  type TurnAssignment,
  TurnKind,
  workflowShape,
} from '@coredoc/core/agent-runner';

export const WORKSPACE = '6f1c2b0e-8a4d-4c55-9a39-1f4f0c1d2e3a';
export const TOKEN = 'cdt_runner_test';

export function assignment(overrides: Partial<TurnAssignment> = {}): TurnAssignment {
  return {
    turn: { id: randomUUID(), kind: TurnKind.Scope, ordinal: 1, attempt: 1, inputText: null },
    lease: { token: randomUUID(), expiresAt: new Date(Date.now() + 120_000).toISOString() },
    run: {
      id: randomUUID(),
      issueKey: 'PROJ-1',
      input: null,
      questionsPolicy: QuestionsPolicy.Pause,
      scopeAcceptancePolicy: ScopeAcceptancePolicy.Required,
      model: null,
      notes: null,
      releaseScope: null,
      sessionId: randomUUID(),
      remainingSpendUsd: 25,
      priorSessionSpendUsd: 0,
      maxTurnDurationSeconds: 10_800,
      seeds: [],
      branch: 'coredoc/PROJ-1',
    },
    workflow: workflowShape(resolveManifest(undefined, '/opt/unused').workflows[0]!),
    acceptedSpec: null,
    changeDocuments: null,
    branchScan: null,
    prd: { markdown: '# PROJ-1: Export orders\n\nCustomers need order exports.\n' },
    repositories: [],
    delivery: null,
    mcp: { token: 'cdt_turn_token', path: `/api/v1/workspaces/${WORKSPACE}/mcp` },
    hasStateArchive: false,
    answer: null,
    repositoryDecision: null,
    ...overrides,
  };
}

export class FakeCoredocApi {
  readonly queue: TurnAssignment[] = [];
  readonly events: RunnerEvent[] = [];
  readonly completions: Array<{ turnId: string; body: CompleteTurnRequest }> = [];
  readonly proposals: ProposeScope[] = [];
  readonly results: SubmitResult[] = [];
  /** Branch reservations, as `<turn id>:<repository key>`. */
  readonly reservations: string[] = [];
  /** Runs while a reservation is answered: after the runner checked its commits, before it pushes. */
  onReserve: (() => void) | null = null;
  /** Errors the next submit_result gets back, once. */
  resultErrors: string[] = [];
  archive: Buffer | null = null;
  /** Document images as uploaded, by the hash in the path. */
  readonly images = new Map<string, Buffer>();
  uploads = 0;
  heartbeats = 0;
  claims: unknown[] = [];
  readonly startupProblems: RunnerStartupProblem[] = [];
  /** 200 records the report; another status stands in for an older server without the route. */
  startupCheckAnswer = 200;
  heartbeatAnswer: 'continue' | 'stop' | 'lease_lost' = 'continue';
  readonly questions: ReportQuestion[] = [];
  questionState: 'open' | 'auto_answered' | 'refused' = 'open';
  /** Errors the next proposal gets back, once. */
  proposalErrors: string[] = [];
  /** Issue keys attached, in order. */
  readonly attached: string[] = [];
  /** Errors the next attach_issue gets back, once. */
  attachErrors: string[] = [];
  /** Titles asked for, in order. */
  readonly titles: string[] = [];
  /** The title a person already gave the run, which every set_run_title answers with. */
  keptTitle: string | null = null;
  readonly repoRequests: RequestRepo[] = [];
  repoAnswer: (request: RequestRepo) => Omit<RequestRepoResponse, 'stop'> = () => ({
    state: 'rejected',
    errors: ['No repository answer scripted.'],
  });
  /** Consumed in order by the next matching turn requests; `drop` closes the connection without an answer. */
  readonly faults: Array<{
    action: string;
    status?: number;
    retryAfter?: string;
    code?: string;
    drop?: boolean;
  }> = [];
  readonly turnRequests: string[] = [];
  readonly keyRequests: AssignSubscriptionKeyRequest[] = [];
  /** Null stands for a server from before the route. */
  assignKey: ((request: AssignSubscriptionKeyRequest) => AssignSubscriptionKeyResponse) | null = null;
  private readonly leases = new Map<string, string>();
  private server!: Server;
  baseUrl = '';

  async listen(): Promise<void> {
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const isJson = req.headers['content-type'] === 'application/json';
    const body = isJson && raw.length ? JSON.parse(raw.toString('utf8')) : undefined;
    const reply = (status: number, payload?: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(payload === undefined ? undefined : JSON.stringify(payload));
    };

    if (req.headers.authorization !== `Bearer ${TOKEN}`) return reply(401, { message: 'unauthorized' });
    const prefix = `/api/v1/workspaces/${WORKSPACE}/agent-runner`;
    const path = req.url ?? '';

    if (path === `${prefix}/claim`) {
      this.claims.push(ClaimRequestSchema.parse(body));
      const next = this.queue.shift();
      if (!next) return reply(204);
      this.leases.set(next.turn.id, next.lease.token);
      return reply(200, next);
    }

    if (path === `${prefix}/startup-check`) {
      if (this.startupCheckAnswer !== 200) return reply(this.startupCheckAnswer, { message: 'not found' });
      this.startupProblems.push(RunnerStartupProblemSchema.parse(body));
      return reply(200, { recorded: true });
    }

    const match = path.match(
      new RegExp(
        `^${prefix}/turns/([^/]+)/(heartbeat|subscription-key|events|complete|propose-scope|submit-result|request-repo|attach-issue|title|branches|questions|archive|images)(?:/([0-9a-f]{64}))?$`,
      ),
    );
    if (!match) return reply(404, { message: 'not found' });
    const [, turnId, action, sha256] = match;
    this.turnRequests.push(action!);
    const fault = this.faults.findIndex((candidate) => candidate.action === action);
    if (fault >= 0) {
      const [{ status = 500, retryAfter, code, drop }] = this.faults.splice(fault, 1) as [(typeof this.faults)[number]];
      if (drop) {
        req.socket.destroy();
        return;
      }
      res.writeHead(status, {
        'content-type': 'application/json',
        ...(retryAfter ? { 'retry-after': retryAfter } : {}),
      });
      res.end(JSON.stringify({ code, message: `scripted ${status}` }));
      return;
    }
    if (this.leases.get(turnId!) !== req.headers[RUNNER_LEASE_HEADER]) {
      return reply(409, { code: 'LEASE_LOST', message: 'lease lost' });
    }

    switch (action) {
      case 'heartbeat':
        HeartbeatRequestSchema.parse(body);
        this.heartbeats += 1;
        if (this.heartbeatAnswer === 'lease_lost') return reply(409, { code: 'LEASE_LOST', message: 'lease lost' });
        return reply(200, {
          stop: this.heartbeatAnswer === 'stop',
          leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        });
      case 'subscription-key': {
        const request = AssignSubscriptionKeyRequestSchema.parse(body);
        this.keyRequests.push(request);
        return this.assignKey ? reply(200, this.assignKey(request)) : reply(404, { message: 'not found' });
      }
      case 'events': {
        const batch = EventBatchSchema.parse(body);
        this.events.push(...batch.events);
        return reply(200, {
          seqs: batch.events.map((_, index) => this.events.length - batch.events.length + index + 1),
          stop: false,
        });
      }
      case 'propose-scope': {
        const proposal = ProposeScopeRequestSchema.parse(body);
        if (this.proposalErrors.length) {
          const errors = this.proposalErrors;
          this.proposalErrors = [];
          return reply(200, { accepted: false, errors, stop: false });
        }
        this.proposals.push(proposal);
        return reply(200, { accepted: true, version: this.proposals.length, stop: false });
      }
      case 'submit-result': {
        const result = SubmitResultRequestSchema.parse(body);
        if (this.resultErrors.length) {
          const errors = this.resultErrors;
          this.resultErrors = [];
          return reply(200, { accepted: false, errors, stop: false });
        }
        this.results.push(result);
        return reply(200, { accepted: true, stop: false });
      }
      case 'request-repo': {
        const request = RequestRepoRequestSchema.parse(body);
        this.repoRequests.push(request);
        return reply(200, { ...this.repoAnswer(request), stop: false });
      }
      case 'attach-issue': {
        const { issueKey } = AttachIssueRequestSchema.parse(body);
        if (this.attachErrors.length) {
          const errors = this.attachErrors;
          this.attachErrors = [];
          return reply(200, { accepted: false, errors, stop: false });
        }
        this.attached.push(issueKey);
        return reply(200, { accepted: true, issueKey, stop: false });
      }
      case 'title': {
        const { title } = SetRunTitleRequestSchema.parse(body);
        this.titles.push(title);
        return reply(200, { accepted: true, title: this.keptTitle ?? title, stop: false });
      }
      case 'branches': {
        const { repository } = ReserveBranchRequestSchema.parse(body);
        this.reservations.push(`${turnId}:${repository}`);
        this.onReserve?.();
        return reply(200, { reserved: true, branch: 'coredoc/PROJ-1' });
      }
      case 'questions': {
        const question = ReportQuestionRequestSchema.parse(body);
        if (this.questionState === 'refused') {
          return reply(200, { state: 'refused', reason: 'A question is already open.', stop: false });
        }
        this.questions.push(question);
        const requestId = randomUUID();
        if (this.questionState === 'open') return reply(200, { state: 'open', requestId, stop: false });
        const answers = Object.fromEntries(
          question.questions.map((q) => [
            q.question,
            'No one is available to answer. Choose the option you judge best.',
          ]),
        );
        return reply(200, { state: 'auto_answered', requestId, answers, stop: false });
      }
      case 'archive':
        if (req.method === 'PUT') {
          this.archive = raw;
          this.uploads += 1;
          return reply(200, { stored: true });
        }
        if (!this.archive) return reply(404, { code: 'ARCHIVE_NOT_FOUND', message: 'none' });
        res.writeHead(200, { 'content-type': 'application/gzip' });
        res.end(this.archive);
        return;
      case 'images':
        this.images.set(sha256!, raw);
        return reply(200, { stored: true });
      default:
        // Validated with the server's schema; kept as sent, so tests see what the runner reported.
        CompleteTurnRequestSchema.parse(body);
        this.completions.push({ turnId: turnId!, body: body as CompleteTurnRequest });
        return reply(200, { completed: true });
    }
  }
}
