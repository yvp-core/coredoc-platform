import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import {
  DEFAULT_WORKFLOW_SHAPE,
  RepositoryMode,
  WORKFLOW_ID_PATTERN,
  type WorkflowShape,
  WorkflowShapeSchema,
} from '@coredoc/core/agent-runner';
import { z } from 'zod';
import { CONNECTORS_CONFIG, type ConnectorsConfig, configFromEnv } from '../../config/app-config.js';
import { PrismaService } from '../../database/prisma.service.js';
import { agentGoogleFor } from '../../libs/google/agent-google.js';
import { githubUnavailable, issueUnavailable } from './run-checks.js';
import { cloudAgentRunError, CloudAgentRunErrorCode } from './run-states.js';

const ADMIN_ROLES = new Set(['admin', 'owner']);

/**
 * Who may act on a workflow's runs: a minimum role, exactly the named members, or the product
 * members (admins and the owner too). `workflowAccess` holds who may start, re-run or continue;
 * `workflowResponders` who of the team may answer questions, assign a consultant to a run, hand one
 * question to them, and accept or send back proposals. Handing a run the answers saved so far on a
 * round of questions takes both (`assertMayHandOver`).
 *
 * `workflowResponders` does not reach a consultant: a responder assigns a consultant to one run and
 * hands them one question, and that is the whole of what they may answer.
 */
export const WorkflowAccessSchema = z.record(
  z.string().regex(WORKFLOW_ID_PATTERN),
  z.union([
    z.strictObject({ minRole: z.enum(['member', 'admin']) }),
    z.strictObject({ members: z.array(z.string().min(1).max(256)).min(1).max(200) }),
    // One role today, the one the settings form offers; a list so another can join it.
    z.strictObject({ roles: z.tuple([z.literal('product')]) }),
  ]),
);
export type WorkflowAccess = z.infer<typeof WorkflowAccessSchema>[string];

const ANY_MEMBER: WorkflowAccess = { minRole: 'member' };

export interface WorkflowActor {
  id: string;
  /** Undefined only for callers the role guard does not resolve; they pass no access rule but `member`. */
  role: string | undefined;
}

interface AdvertisedWorkflow {
  shape: WorkflowShape;
  /** Runner tokens last advertised different shapes under this id. */
  conflict: boolean;
}

function accessOf(stored: unknown, workflowId: string): WorkflowAccess {
  const parsed = WorkflowAccessSchema.safeParse(stored);
  return (parsed.success ? parsed.data[workflowId] : undefined) ?? ANY_MEMBER;
}

function allowed(access: WorkflowAccess, actor: WorkflowActor): boolean {
  if ('members' in access) return access.members.includes(actor.id);
  const admin = actor.role !== undefined && ADMIN_ROLES.has(actor.role);
  if ('roles' in access) return admin || access.roles.some((role) => role === actor.role);
  return access.minRole === 'member' || admin;
}

@Injectable()
export class CloudAgentRunWorkflows {
  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    @Inject(CONNECTORS_CONFIG)
    private readonly connectors: ConnectorsConfig = configFromEnv().connectors,
  ) {}

  /**
   * Why the workflow cannot run in this workspace whoever starts it, or null: what this workflow
   * uses beyond what every run needs (`CloudAgentRunAvailability`). Every start, re-run and
   * continuation asks here, so no workflow waits for a connector it does not use.
   */
  private async unavailable(workspaceId: string, shape: WorkflowShape): Promise<string | null> {
    if (shape.tools.google.length > 0 && !agentGoogleFor(this.connectors, workspaceId)) {
      return 'This workflow uses Google tools, and this server has no Google configuration for this workspace.';
    }
    const github =
      shape.repositories === RepositoryMode.None ? null : await githubUnavailable(this.prisma, workspaceId);
    if (github) return `This workflow uses repositories, which need GitHub: ${github.message}`;
    const issue = shape.issue === false ? [] : await issueUnavailable(this.prisma, workspaceId);
    return issue.length
      ? `Runs of this workflow need a Jira issue: ${issue.map((reason) => reason.message).join(' ')}`
      : null;
  }

  /** Refuses a run of the workflow while the workspace lacks something that workflow uses. */
  async assertAvailable(workspaceId: string, shape: WorkflowShape): Promise<void> {
    const unavailable = await this.unavailable(workspaceId, shape);
    if (unavailable) {
      throw cloudAgentRunError(CloudAgentRunErrorCode.AgentRunsUnavailable, unavailable, HttpStatus.BAD_REQUEST);
    }
  }

  /**
   * What the workspace's runner tokens last advertised. Not limited to runners seen recently:
   * a deployment that scales its runners to zero still has its workflows. Until a runner has
   * advertised (a new token, or the first claim after the upgrade that added workflows) the
   * workspace has the default workflow, so a run can queue the turn that starts a runner.
   */
  async advertised(workspaceId: string): Promise<AdvertisedWorkflow[]> {
    const rows = await this.prisma.agentRunnerSeen.findMany({
      where: { workspaceId, refusedReason: null },
      orderBy: { lastSeenAt: 'desc' },
      select: { versions: true },
    });
    const byId = new Map<string, AdvertisedWorkflow>();
    for (const row of rows) {
      const manifest = (row.versions as { manifest?: { workflows?: unknown } } | null)?.manifest;
      for (const raw of Array.isArray(manifest?.workflows) ? manifest.workflows : []) {
        const parsed = WorkflowShapeSchema.safeParse(raw);
        if (!parsed.success) continue;
        const known = byId.get(parsed.data.id);
        if (!known) byId.set(parsed.data.id, { shape: parsed.data, conflict: false });
        else if (JSON.stringify(known.shape) !== JSON.stringify(parsed.data)) known.conflict = true;
      }
    }
    if (byId.size === 0) return [{ shape: DEFAULT_WORKFLOW_SHAPE, conflict: false }];
    return [...byId.values()].sort((a, b) => a.shape.id.localeCompare(b.shape.id));
  }

  async list(workspaceId: string, actor: WorkflowActor) {
    const [advertised, settings] = await Promise.all([
      this.advertised(workspaceId),
      this.prisma.agentRunSettings.findUnique({ where: { workspaceId }, select: { workflowAccess: true } }),
    ]);
    return {
      workflows: await Promise.all(
        advertised.map(async ({ shape, conflict }) => {
          const access = accessOf(settings?.workflowAccess, shape.id);
          const reason = conflict
            ? 'Runners advertise different definitions of this workflow; roll every runner to one image.'
            : !allowed(access, actor)
              ? 'Your workspace access does not allow starting this workflow.'
              : await this.unavailable(workspaceId, shape);
          return { ...shape, access, startable: reason === null, reason };
        }),
      ),
    };
  }

  /** The shape a new run of the workflow starts with; refuses an unknown, conflicting or not-permitted one. */
  async startable(workspaceId: string, workflowId: string, actor: WorkflowActor): Promise<WorkflowShape> {
    const advertised = (await this.advertised(workspaceId)).find(({ shape }) => shape.id === workflowId);
    if (!advertised) {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.UnknownWorkflow,
        `No runner of this workspace advertises a workflow "${workflowId}"`,
        HttpStatus.BAD_REQUEST,
      );
    }
    if (advertised.conflict) {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.UnknownWorkflow,
        `Runners advertise different definitions of workflow "${workflowId}"; roll every runner to one image`,
        HttpStatus.BAD_REQUEST,
      );
    }
    await this.assertAllowed(workspaceId, workflowId, actor);
    await this.assertAvailable(workspaceId, advertised.shape);
    return advertised.shape;
  }

  async assertAllowed(workspaceId: string, workflowId: string, actor: WorkflowActor): Promise<void> {
    const settings = await this.prisma.agentRunSettings.findUnique({
      where: { workspaceId },
      select: { workflowAccess: true },
    });
    if (!allowed(accessOf(settings?.workflowAccess, workflowId), actor)) {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.WorkflowNotAllowed,
        `Your workspace access does not allow starting workflow "${workflowId}"`,
        HttpStatus.FORBIDDEN,
      );
    }
  }

  /** Whether the actor may respond on runs of a workflow, by `assertResponder`'s rule, for many runs at once. */
  async responds(workspaceId: string, actor: WorkflowActor): Promise<(workflowId: string) => boolean> {
    const settings = await this.prisma.agentRunSettings.findUnique({
      where: { workspaceId },
      select: { workflowResponders: true },
    });
    return (workflowId) => allowed(accessOf(settings?.workflowResponders, workflowId), actor);
  }

  /**
   * Handing a run the answers saved so far on a round of questions: it closes the round, which is a
   * responder's act, and sets the run going again, as a continuation does, so both rules must admit
   * the actor. A run that does not exist passes to its 404.
   */
  async assertMayHandOver(workspaceId: string, runId: string, actor: WorkflowActor): Promise<void> {
    const [run, settings] = await Promise.all([
      this.prisma.cloudAgentRun.findFirst({ where: { id: runId, workspaceId }, select: { workflow: true } }),
      this.prisma.agentRunSettings.findUnique({
        where: { workspaceId },
        select: { workflowAccess: true, workflowResponders: true },
      }),
    ]);
    if (!run) return;
    const rules = [settings?.workflowAccess, settings?.workflowResponders];
    if (!rules.every((rule) => allowed(accessOf(rule, run.workflow), actor))) {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.WorkflowNotAllowed,
        `Your workspace access does not allow handing a run of workflow "${run.workflow}" its saved answers: that takes both the access to start the workflow and the access to answer its questions`,
        HttpStatus.FORBIDDEN,
      );
    }
  }

  /** Answering a run's questions and accepting or sending back its proposals; a run that does not exist passes to its 404. */
  async assertResponder(workspaceId: string, runId: string, actor: WorkflowActor): Promise<void> {
    const [run, settings] = await Promise.all([
      this.prisma.cloudAgentRun.findFirst({ where: { id: runId, workspaceId }, select: { workflow: true } }),
      this.prisma.agentRunSettings.findUnique({ where: { workspaceId }, select: { workflowResponders: true } }),
    ]);
    if (run && !allowed(accessOf(settings?.workflowResponders, run.workflow), actor)) {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.WorkflowNotAllowed,
        `Your workspace access does not allow answering or approving runs of workflow "${run.workflow}"`,
        HttpStatus.FORBIDDEN,
      );
    }
  }

  /** For runs no person starts: the advertised shape, or null while it is unknown, conflicting or unavailable here. */
  async shape(workspaceId: string, workflowId: string): Promise<WorkflowShape | null> {
    const advertised = (await this.advertised(workspaceId)).find(({ shape }) => shape.id === workflowId);
    if (!advertised || advertised.conflict || (await this.unavailable(workspaceId, advertised.shape))) return null;
    return advertised.shape;
  }
}
