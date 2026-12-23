import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '../../auth/auth.guard.js';
import { type AuthUser, CurrentUser } from '../../auth/decorators/current-user.decorator.js';
import { WorkspaceRole } from '../../auth/decorators/workspace-role.decorator.js';
import { WorkspaceRoleValue } from '../../auth/decorators/workspace-role-value.decorator.js';
import { PermissionsGuard } from '../../auth/permissions.guard.js';
import { UserSessionGuard } from '../../auth/user-session.guard.js';
import { WorkspaceRoleGuard } from '../../auth/workspace-role.guard.js';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';
import { CloudAgentRunConsultantService } from './cloud-agent-run-consultant.service.js';
import { CloudAgentRunWorkflows } from './cloud-agent-run-workflows.service.js';
import {
  type ConsultantRunsQuery,
  ConsultantRunsQuerySchema,
  type ReturnQuestionInput,
  ReturnQuestionSchema,
  type SaveAnswerInput,
  SaveAnswerSchema,
} from './cloud-agent-runs.contract.js';
import { CONSULTANT_ROLE, type ConsultantViewer } from './run-consultants.js';

/**
 * The consultant's view: runs on no repository and the questions asked in them. A consultant sees
 * only the runs it is assigned to; owners, admins and product members preview every run. A write
 * by one of those is a responder's act, so the workflow's rule on who answers applies to it; a
 * consultant's grant is its assignment alone.
 */
@Controller('workspaces/:workspaceId/consultant-runs')
@UseGuards(AuthGuard, WorkspaceRoleGuard, PermissionsGuard, UserSessionGuard)
export class CloudAgentRunsConsultantController {
  constructor(
    private readonly consultant: CloudAgentRunConsultantService,
    private readonly workflows: CloudAgentRunWorkflows,
  ) {}

  @Get()
  @WorkspaceRole('consultant')
  list(
    @Param('workspaceId') workspaceId: string,
    @Query(new ZodValidationPipe(ConsultantRunsQuerySchema)) query: ConsultantRunsQuery,
    @CurrentUser() user: AuthUser,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    return this.consultant.list(workspaceId, { id: user.id, role }, query.limit, query.offset);
  }

  @Get(':runId/questions')
  @WorkspaceRole('consultant')
  questions(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @CurrentUser() user: AuthUser,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    return this.consultant.questions(workspaceId, { id: user.id, role }, runId);
  }

  @Put(':runId/questions/:requestId/answers/:index')
  @WorkspaceRole('consultant')
  async saveAnswer(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @Param('index', ParseIntPipe) index: number,
    @Body(new ZodValidationPipe(SaveAnswerSchema)) body: SaveAnswerInput,
    @CurrentUser() user: AuthUser,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    await this.assertMayWrite(workspaceId, runId, { id: user.id, role });
    return this.consultant.saveAnswer(workspaceId, runId, requestId, index, { id: user.id, role }, body);
  }

  @Post(':runId/questions/:requestId/return/:index')
  @HttpCode(200)
  @WorkspaceRole('consultant')
  async returnQuestion(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @Param('index', ParseIntPipe) index: number,
    @Body(new ZodValidationPipe(ReturnQuestionSchema)) body: ReturnQuestionInput,
    @CurrentUser() user: AuthUser,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    await this.assertMayWrite(workspaceId, runId, { id: user.id, role });
    return this.consultant.returnQuestion(workspaceId, runId, requestId, index, { id: user.id, role }, body.note);
  }

  private async assertMayWrite(workspaceId: string, runId: string, viewer: ConsultantViewer): Promise<void> {
    if (viewer.role !== CONSULTANT_ROLE) await this.workflows.assertResponder(workspaceId, runId, viewer);
  }
}
