import {
  PHASE_ID_PATTERN,
  QuestionsPolicy,
  ScopeAcceptancePolicy,
  WORKFLOW_ID_PATTERN,
} from '@coredoc/core/agent-runner';
import { z } from 'zod';
import { MAX_SPEC_MARKDOWN_BYTES } from './cloud-agent-run-scope.service.js';
import { WorkflowAccessSchema } from './cloud-agent-run-workflows.service.js';
import { QuestionAudience, RunStatus } from './run-states.js';
import { WorkflowTriggersSchema } from './run-workflow.js';
import { KeyAlertMode } from './subscription-key-alerts.js';

/** Upper-cased before matching. */
export const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{0,63}-[1-9][0-9]{0,17}$/;

/** The name a run is shown under instead of its issue's title; empty clears it. */
const DisplayTitleSchema = z
  .string({ error: 'displayTitle must be a string' })
  .trim()
  .max(255, { error: 'displayTitle must be at most 255 characters' })
  .regex(/^\P{Cc}*$/u, { error: 'displayTitle must not contain control characters' })
  .transform((value) => value || null);

export const StartRunSchema = z.object({
  /** One of the workflows the workspace's runners advertise. */
  workflow: z
    .string({ error: 'workflow must name a workflow' })
    .regex(WORKFLOW_ID_PATTERN, { error: 'workflow must name a workflow' }),
  issueKey: z
    .string({ error: 'issueKey must be a string' })
    .trim()
    .transform((value) => value.toUpperCase())
    .pipe(z.string().regex(ISSUE_KEY_RE, { error: 'issueKey must look like PROJ-123' }))
    .optional(),
  /** By field name, for a workflow that declares an input; the workflow's fields decide what is valid. */
  input: z.record(z.string(), z.string(), { error: 'input must be an object of text values' }).optional(),
  /** Overrides both phases' policy. */
  questionsPolicy: z.enum(QuestionsPolicy).optional(),
  scopeAcceptancePolicy: z.enum(ScopeAcceptancePolicy).optional(),
  repositoryKeys: z
    .array(z.string().trim().min(1).max(255), { error: 'repositoryKeys must be an array of repository keys' })
    .max(50)
    .optional(),
  notes: z
    .string({ error: 'notes must be a string' })
    .trim()
    .max(4_000, { error: 'notes must be at most 4000 characters' })
    .optional()
    .transform((value) => value || undefined),
  displayTitle: DisplayTitleSchema.optional(),
});
export type StartRunInput = z.infer<typeof StartRunSchema>;

const intBetween = (field: string, min: number, max: number) =>
  z
    .number({ error: `${field} must be a number` })
    .int({ error: `${field} must be an integer` })
    .min(min, { error: `${field} must be at least ${min}` })
    .max(max, { error: `${field} must be at most ${max}` });

const jiraStatusName = (field: string) =>
  z
    .string({ error: `${field} must be a Jira status name` })
    .trim()
    .min(1, { error: `${field} must be a Jira status name` })
    .max(255, { error: `${field} must be at most 255 characters` })
    .nullable()
    .optional();

/** A Slack channel by name or id. */
const SLACK_CHANNEL_RE = /^(#[^\s#,@<>]{1,80}|[CG][A-Z0-9]{7,20})$/;
const KeyAlertRecipientSchema = z
  .string()
  .trim()
  .max(255)
  .refine((value) => SLACK_CHANNEL_RE.test(value) || z.email().safeParse(value).success, {
    error: 'a recipient is an email, a #channel or a Slack channel id',
  });

export const UpdateSettingsSchema = z
  .object({
    takeOverOwnership: z.literal(true).optional(),
    triggerLabel: z
      .string()
      .regex(/^\S{1,255}$/, { error: 'triggerLabel must be a Jira label: 1 to 255 characters, no spaces' })
      .optional(),
    startedStatus: jiraStatusName('startedStatus'),
    doneStatus: jiraStatusName('doneStatus'),
    failedStatus: jiraStatusName('failedStatus'),
    cancelledStatus: jiraStatusName('cancelledStatus'),
    scopeQuestionsPolicy: z.enum(QuestionsPolicy).optional(),
    implementQuestionsPolicy: z.enum(QuestionsPolicy).optional(),
    scopeAcceptancePolicy: z.enum(ScopeAcceptancePolicy).optional(),
    maxSpendUsd: z
      .number({ error: 'maxSpendUsd must be a number' })
      .positive({ error: 'maxSpendUsd must be positive' })
      .max(10_000, { error: 'maxSpendUsd must be at most 10000' })
      .optional(),
    maxTurnDurationSeconds: intBetween('maxTurnDurationSeconds', 300, 86_400).optional(),
    maxActiveSeconds: intBetween('maxActiveSeconds', 600, 30 * 86_400).optional(),
    waitingLimitSeconds: intBetween('waitingLimitSeconds', 3_600, 90 * 86_400).optional(),
    maxStartedRuns: intBetween('maxStartedRuns', 1, 50).optional(),
    maxRepositories: intBetween('maxRepositories', 1, 20).optional(),
    /** Replaces the whole list; `*` matches any text, and an empty list turns the trigger off. */
    autoContinueChecks: z
      .array(z.string().regex(/^[^\r\n]{1,100}$/, { error: 'a check pattern is 1 to 100 characters on one line' }))
      .max(20, { error: 'autoContinueChecks takes at most 20 patterns' })
      .optional(),
    autoContinueOnReview: z.boolean().optional(),
    maxAutoContinuations: intBetween('maxAutoContinuations', 1, 10).optional(),
    /** Null means Claude Code's default model. */
    model: z
      .string()
      .regex(/^[A-Za-z0-9._:@[\]-]{1,128}$/, { error: 'model must be a model id' })
      .nullable()
      .optional(),
    /** Replaces the whole map; a workflow left out is open to every member. */
    workflowAccess: WorkflowAccessSchema.optional(),
    /** Replaces the whole map; a workflow left out is answered and approved by anyone who can open its runs. */
    workflowResponders: WorkflowAccessSchema.optional(),
    /** Replaces the whole map; a workflow left out is not started by a status. */
    workflowTriggers: WorkflowTriggersSchema.optional(),
    keyAlertMode: z.enum(KeyAlertMode).optional(),
    keyAlertFiveHourPercent: intBetween('keyAlertFiveHourPercent', 1, 100).optional(),
    keyAlertSevenDayPercent: intBetween('keyAlertSevenDayPercent', 1, 100).optional(),
    /** Replaces the whole list; an empty list turns the alerts off. */
    keyAlertRecipients: z
      .array(KeyAlertRecipientSchema)
      .max(20, { error: 'keyAlertRecipients takes at most 20 recipients' })
      .transform((recipients) => [...new Set(recipients)])
      .optional(),
  })
  .strict();
export type UpdateSettingsInput = z.infer<typeof UpdateSettingsSchema>;

const nonNegativeInt = (field: string, fallback: number, max: number) =>
  z.coerce
    .number({ error: `${field} must be a number` })
    .int({ error: `${field} must be an integer` })
    .min(0, { error: `${field} must not be negative` })
    .max(max)
    .default(fallback);

/** An empty query parameter is the same as an absent one. */
const optionalParam = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === '' ? undefined : value), schema.optional());

export const MAX_RUN_SEARCH_LENGTH = 100;

export const ListRunsQuerySchema = z.object({
  limit: nonNegativeInt('limit', 50, 100),
  offset: nonNegativeInt('offset', 0, 1_000_000),
  workflow: optionalParam(
    z
      .string({ error: 'workflow must name a workflow' })
      .regex(WORKFLOW_ID_PATTERN, { error: 'workflow must name a workflow' }),
  ),
  /** One or more run statuses, comma-separated: `status=awaiting_answer,failed`. */
  status: optionalParam(
    z
      .string({ error: 'status must be run statuses separated by commas' })
      .transform((value) => [...new Set(value.split(','))])
      .pipe(z.array(z.enum(RunStatus, { error: `status must be among: ${Object.values(RunStatus).join(', ')}` }))),
  ),
  /** The user id of the member who started the run; a run the Jira trigger started has none and never matches. */
  author: optionalParam(
    z.string({ error: 'author must be a user id' }).max(256, { error: 'author must be at most 256 characters' }),
  ),
  /** The key of an epic: the runs on it and on its stories. */
  epic: optionalParam(
    z.string({ error: 'epic must be an issue key' }).max(64, { error: 'epic must be at most 64 characters' }),
  ),
  /** Matches the issue key, the run's title and the issue's title, case-insensitively, anywhere in the text. */
  q: optionalParam(
    z
      .string({ error: 'q must be a string' })
      .trim()
      .max(MAX_RUN_SEARCH_LENGTH, { error: `q must be at most ${MAX_RUN_SEARCH_LENGTH} characters` })
      .transform((value) => value || undefined),
  ),
});
export type ListRunsQuery = z.output<typeof ListRunsQuerySchema>;

export const ConsultantRunsQuerySchema = z.object({
  limit: nonNegativeInt('limit', 50, 100).pipe(z.number().min(1, { error: 'limit must be at least 1' })),
  offset: nonNegativeInt('offset', 0, 1_000_000),
});
export type ConsultantRunsQuery = z.infer<typeof ConsultantRunsQuerySchema>;

export const RenameRunSchema = z.object({ displayTitle: DisplayTitleSchema.nullable() }).strict();
export type RenameRunInput = z.output<typeof RenameRunSchema>;

export const RequestScopeChangesSchema = z.object({
  text: z
    .string({ error: 'text must be a string' })
    .trim()
    .min(1, { error: 'Describe the changes you want' })
    .max(20_000, { error: 'text must be at most 20000 characters' }),
});
export type RequestScopeChangesInput = z.infer<typeof RequestScopeChangesSchema>;

/** A reviewer's own text for a proposal, under the proposal's size cap. */
export const ReviseScopeSchema = z.object({
  markdown: z
    .string({ error: 'markdown must be a string' })
    .min(1, { error: 'markdown must not be empty' })
    .refine((value) => Buffer.byteLength(value, 'utf8') <= MAX_SPEC_MARKDOWN_BYTES, {
      error: 'The spec markdown is larger than 256 KiB; shorten it.',
    }),
});
export type ReviseScopeInput = z.infer<typeof ReviseScopeSchema>;

export const ContinueRunSchema = z.object({
  text: z
    .string({ error: 'text must be a string' })
    .trim()
    .max(20_000, { error: 'text must be at most 20000 characters' })
    .default(''),
});
export type ContinueRunInput = z.infer<typeof ContinueRunSchema>;

/** The answer to one question: the chosen option labels and any free text. */
export const AnswerSchema = z.object({
  labels: z.array(z.string().max(200), { error: 'labels must be an array of option labels' }).max(4).default([]),
  other: z
    .string({ error: 'other must be a string' })
    .trim()
    .max(4_000, { error: 'other must be at most 4000 characters' })
    .optional()
    .transform((value) => value || undefined),
});
export type QuestionAnswer = z.output<typeof AnswerSchema>;

/** One question's answer, saved alone; `final` says the caller expects it to fill the last empty slot. */
export const SaveAnswerSchema = AnswerSchema.extend({
  final: z.boolean({ error: 'final must be true or false' }),
});
export type SaveAnswerInput = z.output<typeof SaveAnswerSchema>;

/** A consultant's return of a question to the team, with an optional comment for the team. */
export const ReturnQuestionSchema = z
  .object({
    note: z
      .string({ error: 'note must be a string' })
      .trim()
      .max(2_000, { error: 'note must be at most 2000 characters' })
      .optional()
      .transform((value) => value || undefined),
  })
  .strict();
export type ReturnQuestionInput = z.output<typeof ReturnQuestionSchema>;

/** Hands a question to the consultant, or takes it back with null. */
export const SetAudienceSchema = z
  .object({
    audience: z.enum([QuestionAudience.Consultant], { error: "audience must be 'consultant' or null" }).nullable(),
  })
  .strict();
export type SetAudienceInput = z.output<typeof SetAudienceSchema>;

/** One answer per question, in question order. */
export const AnswerQuestionSchema = z.object({
  answers: z.array(AnswerSchema, { error: 'answers must be an array with one answer per question' }).min(1).max(4),
});
export type AnswerQuestionInput = z.output<typeof AnswerQuestionSchema>;

/**
 * A question's stored `answers` hold one slot per question, by position: null until saved. A slot
 * carries who saved it and when; rows answered before slots existed have neither stamp.
 */
export type AnswerSlot = QuestionAnswer & { answeredBy?: string; answeredAt?: string };

export const TranscriptQuerySchema = z.object({
  /** Defaults to the run's latest agent phase. */
  phase: z.string().regex(PHASE_ID_PATTERN, { error: 'phase must be a phase of the run’s workflow' }).optional(),
});
export type TranscriptQuery = z.infer<typeof TranscriptQuerySchema>;

export const EventsQuerySchema = z.object({
  after: nonNegativeInt('after', 0, 2_147_483_647),
  limit: nonNegativeInt('limit', 200, 500),
});
