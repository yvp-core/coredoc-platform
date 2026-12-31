import { UseInterceptors } from '@nestjs/common';
import { IntentAccessInterceptor } from '../intent/intent-access.interceptor.js';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { pipeline } from 'node:stream/promises';
import type { Response } from 'express';
import { AuthGuard } from '../../auth/auth.guard.js';
import { CurrentUser, type AuthUser } from '../../auth/decorators/current-user.decorator.js';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator.js';
import { WorkspaceRole } from '../../auth/decorators/workspace-role.decorator.js';
import { WorkspaceRoleValue } from '../../auth/decorators/workspace-role-value.decorator.js';
import { PermissionsGuard, TokenPermission } from '../../auth/permissions.guard.js';
import { UserSessionGuard } from '../../auth/user-session.guard.js';
import { WorkspaceRoleGuard } from '../../auth/workspace-role.guard.js';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';
import { CloudAgentRunActivityService } from './cloud-agent-run-activity.service.js';
import { CloudAgentRunConsultantService } from './cloud-agent-run-consultant.service.js';
import { CloudAgentRunKeyAlerts } from './cloud-agent-run-key-alerts.service.js';
import { CloudAgentRunSettingsService } from './cloud-agent-run-settings.service.js';
import { CloudAgentRunQuestionService } from './cloud-agent-run-questions.service.js';
import { CloudAgentRunService } from './cloud-agent-run.service.js';
import { CloudAgentRunWorkflows } from './cloud-agent-run-workflows.service.js';
import {
  type AnswerQuestionInput,
  AnswerQuestionSchema,
  type ContinueRunInput,
  ContinueRunSchema,
  EventsQuerySchema,
  type ListRunsQuery,
  ListRunsQuerySchema,
  RequestScopeChangesSchema,
  StartRunSchema,
  type TranscriptQuery,
  TranscriptQuerySchema,
  type RequestScopeChangesInput,
  type RenameRunInput,
  RenameRunSchema,
  type ReviseScopeInput,
  ReviseScopeSchema,
  type SaveAnswerInput,
  SaveAnswerSchema,
  type SetAudienceInput,
  SetAudienceSchema,
  UpdateSettingsSchema,
  type StartRunInput,
  type UpdateSettingsInput,
} from './cloud-agent-runs.contract.js';

/**
 * Human sessions only, reads included: without UserSessionGuard, routes with no
 * permission requirement would admit any member-created service token, a runner
 * token among them. Every handler declares a workspace role, because without
 * one the role guard admits any authenticated session.
 */
@Controller('workspaces/:workspaceId/cloud-agent-runs')
@UseGuards(AuthGuard, WorkspaceRoleGuard, PermissionsGuard, UserSessionGuard)
// A run shows product intent (what it read and proposed, the rules a proposal decides) and its
// acceptance can decide rules: every route carries the reader's withheld intent domains.
@UseInterceptors(IntentAccessInterceptor)
export class CloudAgentRunsController {
  constructor(
    private readonly runs: CloudAgentRunService,
    private readonly settings: CloudAgentRunSettingsService,
    private readonly questions: CloudAgentRunQuestionService,
    private readonly activity: CloudAgentRunActivityService,
    private readonly workflows: CloudAgentRunWorkflows,
    private readonly consultants: CloudAgentRunConsultantService,
    private readonly keyAlerts: CloudAgentRunKeyAlerts,
  ) {}

  // Declared before `/:runId`, so `settings` is never taken for a run id.
  @Get('settings')
  @WorkspaceRole('code')
  getSettings(@Param('workspaceId') workspaceId: string) {
    return this.settings.view(workspaceId);
  }

  @Get('settings/jira-statuses')
  @WorkspaceRole('code')
  getJiraStatuses(@Param('workspaceId') workspaceId: string) {
    return this.settings.jiraStatuses(workspaceId);
  }

  @Put('settings')
  @WorkspaceRole('admin')
  @RequirePermission(TokenPermission.WorkspaceManage)
  updateSettings(
    @Param('workspaceId') workspaceId: string,
    @Body(new ZodValidationPipe(UpdateSettingsSchema)) body: UpdateSettingsInput,
    @CurrentUser() user: AuthUser,
  ) {
    return this.settings.update(workspaceId, user.id, body);
  }

  @Get('key-alerts')
  @WorkspaceRole('code')
  getKeyAlerts(@Param('workspaceId') workspaceId: string) {
    return this.keyAlerts.view(workspaceId);
  }

  /** Not admins only: whoever an alert reaches in Slack can silence it. */
  @Post('key-alerts/:tokenId/accept')
  @HttpCode(200)
  @WorkspaceRole('code')
  acceptKeyAlerts(
    @Param('workspaceId') workspaceId: string,
    @Param('tokenId', ParseUUIDPipe) tokenId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.keyAlerts.accept(workspaceId, tokenId, user.id);
  }

  @Get('workflows')
  @WorkspaceRole('code')
  listWorkflows(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: AuthUser,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    return this.workflows.list(workspaceId, { id: user.id, role });
  }

  @Get()
  @WorkspaceRole('code')
  list(
    @Param('workspaceId') workspaceId: string,
    @Query(new ZodValidationPipe(ListRunsQuerySchema)) query: ListRunsQuery,
  ) {
    return this.runs.list(workspaceId, query);
  }

  @Post()
  @WorkspaceRole('code')
  start(
    @Param('workspaceId') workspaceId: string,
    @Body(new ZodValidationPipe(StartRunSchema)) body: StartRunInput,
    @CurrentUser() user: AuthUser,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    return this.runs.start(workspaceId, { id: user.id, role }, body);
  }

  @Get(':runId')
  @WorkspaceRole('code')
  detail(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    return this.runs.detail(workspaceId, runId, role);
  }

  /** Sets or clears the name the run is shown under; any state. */
  @Put(':runId/title')
  @WorkspaceRole('admin')
  @RequirePermission(TokenPermission.WorkspaceManage)
  rename(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Body(new ZodValidationPipe(RenameRunSchema)) body: RenameRunInput,
  ) {
    return this.runs.rename(workspaceId, runId, body.displayTitle);
  }

  @Get(':runId/consultants')
  @WorkspaceRole('admin')
  listConsultants(@Param('workspaceId') workspaceId: string, @Param('runId', ParseUUIDPipe) runId: string) {
    return this.consultants.consultants(workspaceId, runId);
  }

  /**
   * Only a member whose role is consultant, on a run that works on no repository. Who sees the run
   * is a responder's call, like handing a question over.
   */
  @Put(':runId/consultants/:userId')
  @WorkspaceRole('code')
  async assignConsultant(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('userId') userId: string,
    @CurrentUser() user: AuthUser,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    await this.workflows.assertResponder(workspaceId, runId, { id: user.id, role });
    return this.consultants.assign(workspaceId, runId, userId);
  }

  @Delete(':runId/consultants/:userId')
  @WorkspaceRole('code')
  async unassignConsultant(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('userId') userId: string,
    @CurrentUser() user: AuthUser,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    await this.workflows.assertResponder(workspaceId, runId, { id: user.id, role });
    return this.consultants.unassign(workspaceId, runId, userId);
  }

  @Get(':runId/specs')
  @WorkspaceRole('code')
  specs(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    return this.runs.specs(workspaceId, runId, role);
  }

  /** The documents the run's results handed in, with their text; the run detail lists them without it. */
  @Get(':runId/result-documents')
  @WorkspaceRole('code')
  resultDocuments(@Param('workspaceId') workspaceId: string, @Param('runId', ParseUUIDPipe) runId: string) {
    return this.runs.resultDocuments(workspaceId, runId);
  }

  /** One image of one result document, to whoever can read the document. Only PNG, JPEG and WebP are ever stored. */
  @Get(':runId/result-documents/:version/images/:sha256')
  @WorkspaceRole('code')
  async resultDocumentImage(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('version', ParseIntPipe) version: number,
    @Param('sha256') sha256: string,
    @Res() response: Response,
  ) {
    const image = await this.activity.resultDocumentImage(workspaceId, runId, version, sha256);
    response.set({
      'Content-Type': image.contentType,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      // Opened on its own, the response is an image and nothing that can run.
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    response.send(image.body);
  }

  /** Only the latest proposed version; the web app sends the version it displayed. */
  @Post(':runId/specs/:version/accept')
  @HttpCode(200)
  @WorkspaceRole('code')
  async acceptScope(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('version', ParseIntPipe) version: number,
    @CurrentUser() user: AuthUser,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    await this.workflows.assertResponder(workspaceId, runId, { id: user.id, role });
    return this.runs.acceptScope(workspaceId, runId, version, { id: user.id, role });
  }

  /** The reviewer's own text in place of the proposal's, accepted in the same step. */
  @Post(':runId/specs/:version/revise')
  @HttpCode(200)
  @WorkspaceRole('code')
  async reviseScope(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('version', ParseIntPipe) version: number,
    @Body(new ZodValidationPipe(ReviseScopeSchema)) body: ReviseScopeInput,
    @CurrentUser() user: AuthUser,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    await this.workflows.assertResponder(workspaceId, runId, { id: user.id, role });
    return this.runs.reviseScope(workspaceId, runId, version, { id: user.id, role }, body.markdown);
  }

  @Post(':runId/specs/:version/request-changes')
  @HttpCode(200)
  @WorkspaceRole('code')
  async requestScopeChanges(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('version', ParseIntPipe) version: number,
    @Body(new ZodValidationPipe(RequestScopeChangesSchema)) body: RequestScopeChangesInput,
    @CurrentUser() user: AuthUser,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    await this.workflows.assertResponder(workspaceId, runId, { id: user.id, role });
    return this.runs.requestScopeChanges(workspaceId, runId, version, { id: user.id, role }, body.text);
  }

  @Post(':runId/questions/:requestId/answer')
  @HttpCode(200)
  @WorkspaceRole('code')
  async answerQuestion(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @Body(new ZodValidationPipe(AnswerQuestionSchema)) body: AnswerQuestionInput,
    @CurrentUser() user: AuthUser,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    await this.workflows.assertResponder(workspaceId, runId, { id: user.id, role });
    await this.questions.answer(workspaceId, runId, requestId, user.id, body.answers);
    return this.runs.detail(workspaceId, runId, role);
  }

  /** Saves one question's answer; `final` says the caller expects it to complete the record. */
  @Put(':runId/questions/:requestId/answers/:index')
  @WorkspaceRole('code')
  async saveAnswer(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @Param('index', ParseIntPipe) index: number,
    @Body(new ZodValidationPipe(SaveAnswerSchema)) { final, ...answer }: SaveAnswerInput,
    @CurrentUser() user: AuthUser,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    await this.workflows.assertResponder(workspaceId, runId, { id: user.id, role });
    await this.questions.saveAnswer(workspaceId, runId, requestId, index, user.id, answer, final);
    return this.runs.detail(workspaceId, runId, role);
  }

  /**
   * Hands the answers saved so far on an open round of questions to the run, which resumes with
   * them: for whoever may both answer the run's questions and continue the run.
   */
  @Post(':runId/questions/:requestId/save-in-part')
  @HttpCode(200)
  @WorkspaceRole('code')
  async saveAnswersInPart(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @CurrentUser() user: AuthUser,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    await this.workflows.assertMayHandOver(workspaceId, runId, { id: user.id, role });
    await this.questions.saveInPart(workspaceId, runId, requestId, user.id);
    return this.runs.detail(workspaceId, runId, role);
  }

  @Put(':runId/questions/:requestId/audience/:index')
  @WorkspaceRole('code')
  async setAudience(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @Param('index', ParseIntPipe) index: number,
    @Body(new ZodValidationPipe(SetAudienceSchema)) body: SetAudienceInput,
    @CurrentUser() user: AuthUser,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    // Handing a question to a consultant decides who answers it: a responder's call, like answering.
    await this.workflows.assertResponder(workspaceId, runId, { id: user.id, role });
    await this.questions.setAudience(workspaceId, runId, requestId, index, body.audience);
    return this.runs.detail(workspaceId, runId);
  }

  @Post(':runId/cancel')
  @HttpCode(200)
  @WorkspaceRole('code')
  cancel(@Param('workspaceId') workspaceId: string, @Param('runId', ParseUUIDPipe) runId: string) {
    return this.runs.cancel(workspaceId, runId);
  }

  @Post(':runId/continue')
  @HttpCode(200)
  @WorkspaceRole('code')
  continueRun(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Body(new ZodValidationPipe(ContinueRunSchema)) body: ContinueRunInput,
    @CurrentUser() user: AuthUser,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    return this.runs.continueRun(workspaceId, runId, { id: user.id, role }, body.text);
  }

  @Post(':runId/rerun')
  @WorkspaceRole('code')
  rerun(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @CurrentUser() user: AuthUser,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    return this.runs.rerun(workspaceId, { id: user.id, role }, runId);
  }

  @Get(':runId/activity')
  @WorkspaceRole('code')
  runActivity(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @WorkspaceRoleValue() role: string | undefined,
  ) {
    return this.activity.activity(workspaceId, runId, role);
  }

  @Get(':runId/transcript')
  @WorkspaceRole('code')
  async transcript(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Query(new ZodValidationPipe(TranscriptQuerySchema)) query: TranscriptQuery,
    @Res() response: Response,
  ) {
    const download = await this.activity.transcript(workspaceId, runId, query.phase);
    response.set({
      'Content-Type': 'application/x-ndjson',
      'Content-Disposition': `attachment; filename="${download.filename}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    // A failure after the headers went out can only cut the response short.
    await pipeline(download.stream, response).catch(() => response.destroy());
  }

  @Get(':runId/events')
  @WorkspaceRole('code')
  events(
    @Param('workspaceId') workspaceId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Query(new ZodValidationPipe(EventsQuerySchema)) query: { after: number; limit: number },
  ) {
    return this.runs.events(workspaceId, runId, query.after, query.limit);
  }
}
