import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { RUNNER_PROTOCOL_VERSION, type WorkflowShape } from '@coredoc/core/agent-runner';
import type { JiraClient, JiraComment, JiraTransition } from '../delivery/jira-client.js';
import { JiraAuthError, JiraNotFoundError, JiraRateLimitError } from '../delivery/jira-client.js';
import { GithubApiError, type GithubClient } from '../../libs/github/github-client.js';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { CloudAgentRunArchiveStore } from './cloud-agent-run-archive.store.js';

export interface FakeJiraIssue {
  id: string;
  key: string;
  summary: string;
  project: string;
  issueType?: string;
  parent?: string;
  labels?: string[];
  description?: unknown;
  statusId?: string;
  assignee?: { accountId: string; displayName: string };
}

/** The statuses the fake's workflow knows; a new issue is in To Do. */
export const STATUSES = {
  toDo: { id: '10000', name: 'To Do' },
  inProgress: { id: '10001', name: 'In Progress' },
  done: { id: '10002', name: 'Done' },
  blocked: { id: '10003', name: 'Blocked' },
  wontDo: { id: '10004', name: 'Won’t Do' },
};
export const DONE_STATUS = STATUSES.done;

export const paragraphDoc = (text: string) => ({
  type: 'doc',
  version: 1,
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

export class FakeJira {
  readonly issues = new Map<string, FakeJiraIssue>();
  /** The next N reads fail with a rate limit, to exercise in-process retries. */
  rateLimitedReads = 0;
  /** Issue keys the connector's account may not see: Jira answers 403. */
  readonly forbidden = new Set<string>();
  reads = 0;
  readonly comments = new Map<string, JiraComment[]>();
  transitions: JiraTransition[] = [
    { id: '21', name: 'Done (with screen)', hasScreen: true, to: DONE_STATUS },
    { id: '31', name: 'Done', hasScreen: false, to: DONE_STATUS },
    { id: '41', name: 'Start work', hasScreen: false, to: STATUSES.inProgress },
    { id: '51', name: 'Block (with screen)', hasScreen: true, to: STATUSES.blocked },
    { id: '52', name: 'Block', hasScreen: false, to: STATUSES.blocked },
    { id: '61', name: 'Close', hasScreen: false, to: STATUSES.wontDo },
  ];
  /** Transitions applied, as `<issue id>:<transition id>`. */
  readonly applied: string[] = [];
  /** Every call that names an issue, as `<method>:<issue id>`. */
  readonly calls: string[] = [];
  /** The next transition fails with this, once. */
  transitionError: Error | null = null;
  /** The next transition is applied, then the call throws: Jira moved the issue and the caller crashed. */
  crashAfterNextTransition = false;
  /** Every comment fails with this, without being stored, until it is cleared. */
  commentError: Error | null = null;
  /** How many comments a listing reaches before its page cap; null lists them all. */
  listedComments: number | null = null;
  /** The next comment is stored, then the call throws: Jira accepted it and the caller crashed. */
  crashAfterNextComment = false;
  /** Runs once while the next comment call is in flight, before Jira answers. */
  duringNextComment: (() => Promise<void>) | null = null;
  private commentSeq = 0;

  commentsOn(issueKey: string): JiraComment[] {
    return this.comments.get(this.issues.get(issueKey)!.id) ?? [];
  }

  callsOn(issueKey: string): string[] {
    const id = this.issues.get(issueKey)!.id;
    return this.calls.filter((call) => call.endsWith(`:${id}`));
  }

  appliedOn(issueKey: string): string[] {
    const id = this.issues.get(issueKey)!.id;
    return this.applied.filter((entry) => entry.startsWith(`${id}:`)).map((entry) => entry.slice(id.length + 1));
  }

  add(issue: Omit<FakeJiraIssue, 'id'> & { id?: string }): FakeJiraIssue {
    const stored = { id: issue.id ?? String(10_000 + this.issues.size + 1), ...issue };
    this.issues.set(stored.key, stored);
    return stored;
  }

  private find(idOrKey: string): FakeJiraIssue | undefined {
    return this.issues.get(idOrKey) ?? [...this.issues.values()].find((issue) => issue.id === idOrKey);
  }

  private record(method: string, idOrKey: string): void {
    const issue = this.find(idOrKey);
    if (issue) this.calls.push(`${method}:${issue.id}`);
  }

  private wire(issue: FakeJiraIssue) {
    const parent = issue.parent ? this.issues.get(issue.parent) : undefined;
    return {
      id: issue.id,
      key: issue.key,
      fields: {
        summary: issue.summary,
        description: issue.description ?? null,
        labels: issue.labels ?? [],
        status: { ...(Object.values(STATUSES).find((status) => status.id === issue.statusId) ?? STATUSES.toDo) },
        issuetype: { name: issue.issueType ?? 'Story', hierarchyLevel: issue.issueType === 'Epic' ? 1 : 0 },
        project: { key: issue.project },
        assignee: issue.assignee ?? null,
        parent: parent
          ? {
              id: parent.id,
              key: parent.key,
              fields: {
                issuetype: { name: parent.issueType ?? 'Story', hierarchyLevel: parent.issueType === 'Epic' ? 1 : 0 },
              },
            }
          : undefined,
      },
    };
  }

  client(): JiraClient {
    const fake = {
      getIssue: async (idOrKey: string) => {
        this.reads += 1;
        this.record('getIssue', idOrKey);
        if (this.rateLimitedReads > 0) {
          this.rateLimitedReads -= 1;
          throw new JiraRateLimitError('Jira rate limit (429)', 0);
        }
        const issue = this.find(idOrKey);
        if (!issue) throw new JiraNotFoundError(`Jira API 404 for /issue/${idOrKey}`);
        if (this.forbidden.has(issue.key)) throw new JiraAuthError(`Jira auth/permission failure (403)`);
        return this.wire(issue);
      },
      searchIssues: async (jql: string) => {
        const parentKey = /^parent = ([A-Z][A-Z0-9_]*-\d+)/.exec(jql)?.[1];
        const items = [...this.issues.values()].filter((issue) => issue.parent === parentKey).map((i) => this.wire(i));
        return { items, nextPageToken: null };
      },
      updateIssue: async (idOrKey: string, change: { description?: unknown; addLabels?: string[] }) => {
        this.record('updateIssue', idOrKey);
        const issue = this.find(idOrKey);
        if (!issue) throw new JiraNotFoundError(`Jira API 404 for /issue/${idOrKey}`);
        if (change.description !== undefined) issue.description = structuredClone(change.description);
        issue.labels = [...new Set([...(issue.labels ?? []), ...(change.addLabels ?? [])])];
      },
      createChildIssue: async (
        parentId: string,
        projectKey: string,
        issue: { summary: string; issueType: string; description?: unknown; labels?: string[] },
      ) => {
        this.record('createChildIssue', parentId);
        const parent = this.find(parentId);
        if (!parent) throw new JiraNotFoundError('Jira API 400 for /rest/api/3/issue');
        const { id, key } = this.add({
          key: `${projectKey}-${90_000 + this.issues.size}`,
          project: projectKey,
          parent: parent.key,
          summary: issue.summary,
          issueType: issue.issueType,
          description: issue.description,
          labels: issue.labels,
        });
        return { id, key };
      },
      createIssue: async (projectKey: string, issue: { summary: string; issueType: string }, parentId?: string) => {
        this.record('createIssue', projectKey);
        const parent = parentId ? this.find(parentId) : undefined;
        if (parentId && !parent) throw new JiraNotFoundError('Jira API 400 for /rest/api/3/issue');
        const { id, key } = this.add({
          key: `${projectKey}-${90_000 + this.issues.size}`,
          project: projectKey,
          parent: parent?.key,
          summary: issue.summary,
          issueType: issue.issueType,
        });
        return { id, key };
      },
      addComment: async (idOrKey: string, body: unknown) => {
        this.record('addComment', idOrKey);
        const issue = this.find(idOrKey);
        if (!issue) throw new JiraNotFoundError(`Jira API 404 for /issue/${idOrKey}/comment`);
        if (this.commentError) throw this.commentError;
        const during = this.duringNextComment;
        this.duringNextComment = null;
        await during?.();
        this.commentSeq += 1;
        const comment = { id: String(20_000 + this.commentSeq), body: structuredClone(body) };
        this.comments.set(issue.id, [...(this.comments.get(issue.id) ?? []), comment]);
        if (this.crashAfterNextComment) {
          this.crashAfterNextComment = false;
          throw new Error('the process died after Jira accepted the comment');
        }
        return { id: comment.id };
      },
      listComments: async (idOrKey: string) => {
        this.record('listComments', idOrKey);
        const issue = this.find(idOrKey);
        if (!issue) throw new JiraNotFoundError(`Jira API 404 for /issue/${idOrKey}/comment`);
        const all = this.comments.get(issue.id) ?? [];
        const cap = this.listedComments ?? all.length;
        return { comments: all.slice(0, cap), complete: all.length <= cap };
      },
      listTransitions: async (idOrKey: string) => {
        this.record('listTransitions', idOrKey);
        return [...this.transitions];
      },
      transitionIssue: async (idOrKey: string, transitionId: string) => {
        this.record('transitionIssue', idOrKey);
        const issue = this.find(idOrKey);
        if (!issue) throw new JiraNotFoundError(`Jira API 404 for /issue/${idOrKey}/transitions`);
        if (this.transitionError) {
          const error = this.transitionError;
          this.transitionError = null;
          throw error;
        }
        const transition = this.transitions.find((candidate) => candidate.id === transitionId);
        if (!transition) throw new JiraNotFoundError(`Jira API 400 for /issue/${idOrKey}/transitions`);
        this.applied.push(`${issue.id}:${transitionId}`);
        issue.statusId = transition.to?.id;
        if (this.crashAfterNextTransition) {
          this.crashAfterNextTransition = false;
          throw new Error('the process died after Jira moved the issue');
        }
      },
    };
    return fake as unknown as JiraClient;
  }
}

export interface FakePull {
  number: number;
  state?: 'open' | 'closed';
  merged?: boolean;
  draft?: boolean;
  /** The head's repository, `owner/name`; a fork names another owner, a deleted fork is null. */
  headRepo: string | null;
  headRef: string;
  /** The branch it targets; the default branch unless set. */
  baseRef?: string;
}

export class FakeGithubPulls {
  readonly pulls = new Map<string, FakePull>();
  /** How a run branch compares with the default branch, by `owner/name`; `ahead` unless set. */
  readonly compare = new Map<string, string>();
  /** Branches besides `main`, as `owner/name:branch`. */
  readonly branches = new Set<string>();
  /** Repositories, as `owner/name`, whose pull request still shows a commit older than the pushed one. */
  readonly staleHeads = new Set<string>();
  /** Every compare's base, as `owner/name:base`. */
  readonly compared: string[] = [];
  /** Reviews by `owner/name#number` and check runs by `owner/name` (of the head commit), in GitHub's wire shape. */
  readonly reviews = new Map<string, unknown[]>();
  readonly checks = new Map<string, unknown[]>();
  /** `updated_at` of every pull request. */
  updatedAt = '2020-01-01T00:00:00Z';
  /** The next N reads answer 502. */
  transientFailures = 0;
  reads = 0;

  add(fullName: string, pull: FakePull): void {
    this.pulls.set(`${fullName}#${pull.number}`, pull);
  }

  client(): GithubClient {
    const fake = {
      getRepositoryMetadata: async (owner: string, name: string) => ({
        full_name: `${owner}/${name}`,
        default_branch: 'main',
      }),
      getBranch: async (owner: string, name: string, branch: string) => {
        if (branch !== 'main' && !this.branches.has(`${owner}/${name}:${branch}`)) {
          throw new GithubApiError(404, `/repos/${owner}/${name}/branches/${branch}`);
        }
        return { name: branch };
      },
      compareCommits: async (owner: string, name: string, base: string) => {
        // A commit as the base: the pull request's head compared with the pushed one.
        if (/^[0-9a-f]{40}$/.test(base)) {
          return { status: this.staleHeads.has(`${owner}/${name}`) ? 'ahead' : 'behind' };
        }
        this.compared.push(`${owner}/${name}:${base}`);
        if (base !== 'main' && !this.branches.has(`${owner}/${name}:${base}`)) {
          throw new GithubApiError(404, `/repos/${owner}/${name}/compare`);
        }
        return { status: this.compare.get(`${owner}/${name}`) ?? 'ahead' };
      },
      getPullMetadata: async (owner: string, name: string, number: number) => {
        this.reads += 1;
        const path = `/repos/${owner}/${name}/pulls/${number}`;
        if (this.transientFailures > 0) {
          this.transientFailures -= 1;
          throw new GithubApiError(502, path);
        }
        const fullName = `${owner}/${name}`;
        const pull = this.pulls.get(`${fullName}#${number}`);
        if (!pull) throw new GithubApiError(404, path);
        return {
          number: pull.number,
          state: pull.state ?? 'open',
          merged: pull.merged ?? false,
          draft: pull.draft ?? true,
          head: {
            sha: 'c'.repeat(40),
            ref: pull.headRef,
            repo: pull.headRepo === null ? null : { full_name: pull.headRepo },
          },
          base: { ref: pull.baseRef ?? 'main', repo: { full_name: fullName, default_branch: 'main' } },
          merge_commit_sha: null,
          merged_at: null,
          updated_at: this.updatedAt,
        };
      },
      listReviews: async (owner: string, name: string, number: number) =>
        this.reviews.get(`${owner}/${name}#${number}`) ?? [],
      listCheckRuns: async (owner: string, name: string) => this.checks.get(`${owner}/${name}`) ?? [],
    };
    return fake as unknown as GithubClient;
  }
}

export class InMemoryArchiveStore implements CloudAgentRunArchiveStore {
  readonly objects = new Map<string, Buffer>();

  async put(key: string, body: Buffer): Promise<void> {
    if (this.objects.has(key)) throw new Error(`archive ${key} already exists`);
    this.objects.set(key, Buffer.from(body));
  }

  async get(key: string): Promise<Buffer | null> {
    return this.objects.get(key) ?? null;
  }

  async getStream(key: string): Promise<AsyncIterable<Uint8Array> | null> {
    const object = this.objects.get(key);
    return object ? Readable.from([object]) : null;
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async putImage(key: string, body: Buffer): Promise<void> {
    if (!this.objects.has(key)) this.objects.set(key, Buffer.from(body));
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix));
  }
}

/** The API cannot switch agent runs on or off; an operator sets the flag in the database. */
export async function setAgentRunsEnabled(prisma: PrismaClient, workspaceId: string, enabled = true): Promise<void> {
  await prisma.agentRunSettings.upsert({
    where: { workspaceId },
    create: { workspaceId, enabled },
    update: { enabled },
  });
}

/** The workflow a runner without a version 2 manifest advertises. */
export const DEFAULT_WORKFLOW = {
  id: 'default',
  title: 'Default',
  repositories: 'write',
  delivery: 'pull-request',
  tools: { jira: [], google: [], intent: [] },
  phases: [
    { id: 'scope', gate: 'acceptance' },
    { id: 'implement', gate: 'none' },
  ],
} as WorkflowShape;

/** A runner's reported versions with the workflows its manifest holds. */
export function advertising<T extends object>(versions: T, workflows: WorkflowShape[] = [DEFAULT_WORKFLOW]) {
  return { ...versions, manifest: { plugins: [], workflows } };
}

/**
 * A run starts only in a workflow some runner token advertised. This stands in for a runner that
 * claimed once, under a token of its own that settings do not list.
 */
export async function advertiseWorkflows(
  prisma: PrismaClient,
  workspaceId: string,
  workflows: WorkflowShape[] = [DEFAULT_WORKFLOW],
): Promise<void> {
  const name = 'advertising-runner';
  const token = await prisma.serviceToken.upsert({
    where: { workspaceId_name: { workspaceId, name } },
    create: { workspaceId, name, tokenHash: randomBytes(32).toString('hex'), permissions: [], createdBy: name },
    update: {},
  });
  const seen = {
    lastSeenAt: new Date(),
    lastAction: 'claim',
    protocolVersion: RUNNER_PROTOCOL_VERSION,
    versions: advertising({ runner: '0.0.1-test', sdk: '0.3.285' }, workflows),
  };
  await prisma.agentRunnerSeen.upsert({
    where: { serviceTokenId: token.id },
    create: { serviceTokenId: token.id, workspaceId, ...seen },
    update: seen,
  });
}
