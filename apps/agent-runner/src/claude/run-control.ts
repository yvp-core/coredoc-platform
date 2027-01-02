/** No "coredoc" segment in the server name: the plugin counts calls to any "coredoc" server as Coredoc MCP writes. */
import { lstat, readFile, stat } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import {
  ASK_QUESTIONS_TOOL,
  type AskedQuestion,
  AskedQuestionSchema,
  type AssignedRepository,
  AttachIssueRequestSchema,
  FindPullRequestsRequestSchema,
  MAX_QUESTION_BATCH_BYTES,
  MAX_QUESTIONS_PER_BATCH,
  MAX_SPEC_MARKDOWN_CHARS,
  numberedAnswers,
  PhaseGate,
  ProposeScopeRequestSchema,
  QuestionBatchLabelSchema,
  ListBranchesRequestSchema,
  ReadRepoRequestSchema,
  RequestRepoRequestSchema,
  SetRunTitleRequestSchema,
  SubmitResultRequestSchema,
} from '@coredoc/core/agent-runner';
import type { RepositoryRead } from '../git/read-repo.js';
import type { TurnIO } from '../runner.js';
import { type ReadImage, readDocumentImages } from './document-images.js';
import { confinedPath, type DriveFiles, mimeTypeOf, PathRefused, readForStore, writeFetched } from './drive-files.js';
import { documentAt } from './question-bridge.js';

export const RUN_CONTROL_SERVER = 'agent_run';

/** They move files and neither end nor redirect the turn, so subagents may call them too. */
export const FILE_TRANSFER_TOOLS: readonly string[] = ['fetch_drive_file', 'store_drive_file'];

const DRIVE_ID = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{1,200}$/, 'a Google file id');
const LOCAL_PATH = z.string().min(1).max(4096);

export interface RunControlState {
  proposedVersion: number | null;
  submitted: boolean;
  repositoryRequested?: boolean;
  entrySkillInvoked?: boolean;
  /** The first phase of a run started from an input: it attaches the run's issue and may title the run. */
  startsFromInput?: boolean;
  /** Gated phases: the file the agent writes the specification to; its content is what is proposed. */
  specPath?: string;
  /** The last phase: the file the agent may write a document to; its content is handed in with the result. */
  resultPath?: string;
  /** Gated phases with a branch scan: repositories with an epic branch, each to be included or dropped. */
  candidateKeys?: string[];
  /** Turns with a branch scan; throws with the reason the agent should see. */
  readRepository?: (key: string, branch?: string) => Promise<RepositoryRead>;
  listBranches?: (key: string, contains?: string) => Promise<string>;
  /** Turns with a branch scan of a run that has an issue; throws with the reason the agent should see. */
  findPullRequests?: (branch?: string) => Promise<string>;
  /** The last phase of a workflow with repositories; throws with the reason the agent should see. */
  readPullFeedback?: () => Promise<string>;
  /** The last phase of a workflow with repositories: commits and pushes the work so far; throws with the reason the agent should see. */
  saveProgress?: () => Promise<string>;
  /** The last phase of a workflow with repositories; throws when the repository cannot be used, which fails the turn. */
  cloneRepository?: (repository: AssignedRepository) => Promise<string>;
  /** Workflows with Google read access: files move between the run's directories and Drive by path. */
  driveFiles?: DriveFiles;
  /** Workflows with question batches: the directories a batch's file is read from, and what a parked batch tells the turn. */
  questionBatches?: { roots: string[]; parked: (requestId: string) => void };
  /** A batch is recorded and waits for people: like a proposal or a result, it outlives a late session error. */
  questionsAsked?: boolean;
  /** How often a proposal, a result or a batch was recorded: tells what this invocation recorded from what an earlier one did. */
  closes?: number;
  /** Further tool calls are refused with the reason; a session that does not end itself within `graceMs` is stopped. */
  endTurn?: (reason: string, graceMs?: number) => void;
}

export const TURN_OVER_AFTER_RESULT =
  'Your result is recorded and your turn is over: the runner now commits and pushes your changes. Do not call any more tools; end your turn now.';

const TURN_OVER_WITHOUT_REPOSITORIES =
  'Your result is recorded and your turn is over. Do not call any more tools; end your turn now.';

export const TURN_OVER_AFTER_REQUEST =
  'Your repository request is recorded and a person decides whether to add it; your turn is over. The runner now commits and pushes your changes, and the decision arrives when your session resumes. Do not call any more tools; end your turn now.';

export const TURN_OVER_AFTER_QUESTIONS =
  'Your questions are recorded and people answer them; your turn is over. The answers arrive, numbered in the order of the file, when your session resumes. Do not call any more tools; end your turn now.';

const TURN_OVER_QUESTION_WAITING =
  'A request is already recorded and waits for people’s answers; your turn is over. The answers arrive when your session resumes. Do not call any more tools; end your turn now.';

/** The server's refusal of a second question while one waits, when the report carries no flag for it. */
const ALREADY_WAITING = 'already-waiting';

function rejected(name: string, errors: string[]) {
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: `The call was not recorded. Fix these and call ${name} again:\n- ${errors.join('\n- ')}`,
      },
    ],
  };
}

export function runControlServer(
  io: TurnIO,
  state: RunControlState,
  gate: PhaseGate = PhaseGate.Acceptance,
  entrySkill?: string,
) {
  const skipped = (name: string) =>
    entrySkill && !state.entrySkillInvoked
      ? rejected(name, [`Invoke the skill ${entrySkill} first, and follow it.`])
      : null;
  const proposeScope = tool(
    'propose_scope',
    'Propose the scope of this run: the specification and the repositories it affects, or noCodeChange with no repositories when the finding is that none needs a change. Errors list the rules to fix.',
    ProposeScopeRequestSchema.shape,
    async (args) => {
      const refusal = skipped('propose_scope');
      if (refusal) return refusal;
      const specMarkdown = state.specPath ? await readSpec(state.specPath) : args.specMarkdown;
      if (!specMarkdown) {
        return rejected('propose_scope', [`Write the full specification to ${state.specPath}, then call again.`]);
      }
      const listed = new Set([...args.repositories.map(({ key }) => key), ...args.droppedSeeds.map(({ key }) => key)]);
      const missing = (state.candidateKeys ?? []).filter((key) => !listed.has(key));
      if (missing.length) {
        return rejected(
          'propose_scope',
          missing.map(
            (key) =>
              `Base-branch candidate repository "${key}" must be included or listed in droppedSeeds with a reason.`,
          ),
        );
      }
      const answer = await io.proposeScope({ ...args, specMarkdown });
      if (!answer.accepted) return rejected('propose_scope', answer.errors);
      state.proposedVersion = answer.version;
      state.closes = (state.closes ?? 0) + 1;
      return {
        content: [
          {
            type: 'text',
            text: `Scope version ${answer.version} is recorded${state.specPath ? ` with the content of ${state.specPath} as its specification` : ''} and goes to reviewers when your turn ends. Close the plugin's spec run and end your turn; call propose_scope again only to replace this proposal.`,
          },
        ],
      };
    },
  );
  const submitResult = tool(
    'submit_result',
    'Finish the implementation: a summary, what changed per repository, assumptions, repositories that could not be built or tested here, notes, and whether the result is complete, partial or blocked (with every unmet acceptance criterion). It ends your turn.',
    // The document and its images travel by file only, so a call cannot carry them.
    SubmitResultRequestSchema.omit({ documentMarkdown: true, documentImages: true }).shape,
    async (args) => {
      const refusal = skipped('submit_result');
      if (refusal) return refusal;
      const documentMarkdown = state.resultPath ? await readSpec(state.resultPath) : null;
      // In bytes, as the server counts it: never fewer than the characters the request schema counts.
      const bytes = documentMarkdown ? Buffer.byteLength(documentMarkdown) : 0;
      if (bytes > MAX_SPEC_MARKDOWN_CHARS) {
        return rejected('submit_result', [
          `${state.resultPath} is ${bytes} bytes and a result's document holds at most ${MAX_SPEC_MARKDOWN_CHARS}: shorten it.`,
        ]);
      }
      let images: ReadImage[] = [];
      try {
        if (documentMarkdown) images = await readDocumentImages(documentMarkdown, dirname(state.resultPath!));
      } catch (error) {
        if (!(error instanceof PathRefused)) throw error;
        return rejected('submit_result', [error.message]);
      }
      // A server from before document images keeps none: the result goes without them, and the document names them as text.
      let kept = images.length > 0;
      for (const image of images) kept = kept && (await io.uploadImage(image.sha256, image.content));
      const answer = await io.submitResult({
        ...args,
        ...(documentMarkdown ? { documentMarkdown } : {}),
        ...(kept ? { documentImages: images.map(({ content: _content, ...image }) => image) } : {}),
      });
      if (!answer.accepted) return rejected('submit_result', answer.errors);
      state.submitted = true;
      state.closes = (state.closes ?? 0) + 1;
      const over = state.cloneRepository ? TURN_OVER_AFTER_RESULT : TURN_OVER_WITHOUT_REPOSITORIES;
      state.endTurn?.(over);
      const shown = !images.length
        ? ''
        : kept
          ? ` It shows ${images.length} image${images.length === 1 ? '' : 's'}, kept with it.`
          : ' This server keeps no images, so the document names them as text.';
      const document = documentMarkdown
        ? `The content of ${state.resultPath} is recorded as the result's document.${shown}`
        : 'No document is recorded with it.';
      return { content: [{ type: 'text', text: `${over} ${document}` }] };
    },
  );
  const requestRepo = tool(
    'request_repo',
    'Ask for a repository the accepted scope left out, by its durable repository key, with the reason. It answers with the path of its clone, or says a person decides (which ends your turn), or lists the rules the request broke.',
    RequestRepoRequestSchema.shape,
    async (args) => {
      const answer = await io.requestRepo(args);
      if (answer.state === 'rejected') return rejected('request_repo', answer.errors);
      if (answer.state === 'requested') {
        state.repositoryRequested = true;
        state.endTurn?.(TURN_OVER_AFTER_REQUEST);
        return { content: [{ type: 'text', text: TURN_OVER_AFTER_REQUEST }] };
      }
      let path: string;
      try {
        path = await state.cloneRepository!(answer.repository);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return { isError: true, content: [{ type: 'text', text: `${reason} Your turn is over; end it now.` }] };
      }
      return {
        content: [
          {
            type: 'text',
            text: `Repository ${answer.repository.key} is in this run and cloned at ${path}, on the run branch. Set it up and work in it like the other repositories.`,
          },
        ],
      };
    },
  );
  const readRepo = tool(
    'read_repo',
    'Read a workspace repository at a branch (its default branch when omitted) as a shallow read-only clone in this turn; it answers with the path and how many more repositories this turn may read. Reading a repository again replaces its clone and is not counted. Find branch names with list_branches, not by trying them.',
    ReadRepoRequestSchema.shape,
    async (args) => {
      try {
        const { path, readsLeft } = await state.readRepository!(args.key, args.branch);
        return {
          content: [
            {
              type: 'text' as const,
              text: `Repository ${args.key} (${args.branch ?? 'default branch'}) is cloned at ${path} read-only: nothing in it is pushed. This turn may read ${readsLeft} more ${readsLeft === 1 ? 'repository' : 'repositories'}.`,
            },
          ],
        };
      } catch (error) {
        return { isError: true, content: [{ type: 'text' as const, text: (error as Error).message }] };
      }
    },
  );
  const listBranches = tool(
    'list_branches',
    'List the branches of a workspace repository, with its default branch, without cloning it; contains keeps the names holding that text, such as an issue key.',
    ListBranchesRequestSchema.shape,
    async (args) => {
      try {
        return { content: [{ type: 'text' as const, text: await state.listBranches!(args.key, args.contains) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text' as const, text: (error as Error).message }] };
      }
    },
  );
  const findPullRequests = tool(
    'find_pull_requests',
    "List the pull requests that name this run's issue key in their title, description or branch, in the workspace repositories this run may read: each with its state, base and head branch, head commit and labels. It reads the 100 most recently updated pull requests of each repository. branch also says whether each one's head commit is in that branch of its repository: the branch an environment is deployed from, for example.",
    FindPullRequestsRequestSchema.shape,
    async (args) => {
      try {
        return { content: [{ type: 'text' as const, text: await state.findPullRequests!(args.branch) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text' as const, text: (error as Error).message }] };
      }
    },
  );
  const readPrFeedback = tool(
    'read_pr_feedback',
    "Read the checks (with the end of each failed job's log), reviews, review comments and conversation comments on this run's pull requests, oldest first.",
    {},
    async () => {
      try {
        return { content: [{ type: 'text' as const, text: await state.readPullFeedback!() }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text' as const, text: (error as Error).message }] };
      }
    },
  );
  const saveProgress = tool(
    'save_progress',
    'Commit and push your changes so far to the run branch, without ending your turn. Call it before a long or memory-heavy command: work that is not pushed is lost when the runner is killed.',
    {},
    async () => {
      try {
        return { content: [{ type: 'text' as const, text: await state.saveProgress!() }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text' as const, text: (error as Error).message }] };
      }
    },
  );
  const attachIssue = tool(
    'attach_issue',
    'Attach the Jira issue this run is for, by its key, once you have found or created it. The run is that issue’s run from then on; an attached issue cannot be changed. Errors say why an issue cannot be attached.',
    AttachIssueRequestSchema.shape,
    async (args) => {
      const answer = await io.attachIssue(args);
      if (!answer.accepted) return rejected('attach_issue', answer.errors);
      return {
        content: [
          {
            type: 'text' as const,
            text: `${answer.issueKey} is this run’s issue now. This turn’s files were prepared before it was attached: read the issue yourself if you need it.`,
          },
        ],
      };
    },
  );
  const setRunTitle = tool(
    'set_run_title',
    'Give this run a short title, the name people see it under. A title a person already gave the run is kept.',
    SetRunTitleRequestSchema.shape,
    async (args) => {
      const answer = await io.setRunTitle(args);
      if (!answer.accepted) return rejected('set_run_title', answer.errors);
      const kept = answer.title !== args.title.trim();
      return {
        content: [
          {
            type: 'text' as const,
            text: kept
              ? `The run already has the title “${answer.title}”, which is kept.`
              : `The run’s title is “${answer.title}”.`,
          },
        ],
      };
    },
  );
  const fetchDriveFile = tool(
    'fetch_drive_file',
    'Read a Drive file as text (a Google Doc as Markdown, a stored text file as it is, 2 MiB at most) and write it unchanged to an absolute path inside the run’s directories. A file over 1 MiB can be fetched but not stored back. It answers with the file’s facts, not its content.',
    {
      fileId: DRIVE_ID,
      path: LOCAL_PATH.describe('Absolute; missing directories are created, an existing file is overwritten'),
    },
    async (args) => {
      try {
        const file = await state.driveFiles!.read(args.fileId);
        const path = await writeFetched(args.path, state.driveFiles!.roots, file.content);
        return transferred({
          id: args.fileId,
          name: file.name,
          mimeType: file.mimeType,
          bytes: Buffer.byteLength(file.content),
          path,
        });
      } catch (error) {
        return { isError: true, content: [{ type: 'text' as const, text: (error as Error).message }] };
      }
    },
  );
  const storeDriveFile = tool(
    'store_drive_file',
    'Store the text file at an absolute path inside the run’s directories (1 MiB at most) in a Drive folder under a name. A file of that name an agent run created there is replaced in place and keeps its id; without one a new file is created; any other file of that name is a refusal.',
    {
      path: LOCAL_PATH,
      parentId: DRIVE_ID.describe('The folder to store it in'),
      name: z
        .string()
        .trim()
        .min(1)
        .max(255)
        .regex(/^[^\r\n]+$/, 'one line')
        .optional()
        .describe('Default: the last segment of the path'),
      mimeType: z
        .string()
        .trim()
        .toLowerCase()
        .regex(/^[\w.+-]+\/[\w.+-]+$/, 'a media type such as text/markdown')
        .optional()
        .describe('Default by the name’s extension: .json application/json, .md text/markdown, otherwise text/plain'),
    },
    async (args) => {
      try {
        const content = await readForStore(args.path, state.driveFiles!.roots);
        const name = args.name ?? basename(args.path);
        const stored = await state.driveFiles!.store!({
          parentId: args.parentId,
          name,
          mimeType: args.mimeType ?? mimeTypeOf(name),
          content,
        });
        return transferred({
          id: stored.id,
          name: stored.name,
          mimeType: stored.mimeType,
          replaced: stored.replaced,
          modifiedTime: stored.modifiedTime,
        });
      } catch (error) {
        return { isError: true, content: [{ type: 'text' as const, text: (error as Error).message }] };
      }
    },
  );
  const askQuestions = tool(
    ASK_QUESTIONS_TOOL,
    `Ask people a whole round of questions as one request, read from a JSON file inside the run’s directories: an array of 1 to ${MAX_QUESTIONS_PER_BATCH} questions, each with a question, a short header, 2 to 4 options with a label and a description, and optionally multiSelect. It ends your turn; the answers arrive when your session resumes, one numbered line per question in the order of the file. Errors name the questions to fix.`,
    {
      path: LOCAL_PATH.describe('Absolute; the JSON file holding the questions'),
      label: QuestionBatchLabelSchema.optional().describe('A short heading for the request, such as "Round 2"'),
    },
    async (args) => {
      const refusal = skipped(ASK_QUESTIONS_TOOL);
      if (refusal) return refusal;
      const batch = state.questionBatches!;
      const park = (requestId: string, over: string) => {
        batch.parked(requestId);
        state.questionsAsked = true;
        state.closes = (state.closes ?? 0) + 1;
        state.endTurn?.(over);
        return { content: [{ type: 'text' as const, text: over }] };
      };
      let read: { questions: AskedQuestion[] } | { errors: string[] };
      try {
        read = await readQuestions(args.path, batch.roots);
      } catch (error) {
        if (!(error instanceof PathRefused)) throw error;
        return rejected(ASK_QUESTIONS_TOOL, [error.message]);
      }
      if ('errors' in read) return rejected(ASK_QUESTIONS_TOOL, read.errors);
      const documentMarkdown = state.resultPath ? await documentAt(state.resultPath) : undefined;
      let answer: Awaited<ReturnType<TurnIO['reportQuestion']>>;
      try {
        answer = await io.reportQuestion({
          toolUseId: ASK_QUESTIONS_TOOL,
          questions: read.questions,
          batch: args.label ? { label: args.label } : {},
          ...(documentMarkdown ? { documentMarkdown } : {}),
        });
      } catch {
        return rejected(ASK_QUESTIONS_TOOL, ['The questions were not delivered to anyone. Call again.']);
      }
      if (answer.state === 'refused') {
        if (!answer.waiting) return rejected(ASK_QUESTIONS_TOOL, [answer.reason]);
        // Most likely this very request, recorded by a report whose answer was lost: the turn ends as after it.
        return park(ALREADY_WAITING, TURN_OVER_QUESTION_WAITING);
      }
      if (answer.state === 'auto_answered') {
        const count = `${read.questions.length} question${read.questions.length === 1 ? '' : 's'}`;
        const given = read.questions.map((question) => answer.answers[question.question] ?? '');
        // One sentence for all when every answer is the same, as the assume policy's are.
        const text = given.every((one) => one === given[0])
          ? `No person answers the ${count}. For each of them: ${given[0]}`
          : [`These are the answers to the ${count}, in the order of the file:`, ...numberedAnswers(given)].join('\n');
        return { content: [{ type: 'text' as const, text }] };
      }
      return park(answer.requestId, TURN_OVER_AFTER_QUESTIONS);
    },
  );
  const asking = state.questionBatches ? [askQuestions] : [];
  const transferring = state.driveFiles ? [fetchDriveFile, ...(state.driveFiles.store ? [storeDriveFile] : [])] : [];
  const starting = state.startsFromInput ? [attachIssue, setRunTitle] : [];
  const reading = [
    ...(state.readRepository ? [readRepo] : []),
    ...(state.listBranches ? [listBranches] : []),
    ...(state.findPullRequests ? [findPullRequests] : []),
  ];
  const saving = state.saveProgress ? [saveProgress] : [];
  const feedback = state.readPullFeedback ? [readPrFeedback] : [];
  const requesting = state.cloneRepository ? [requestRepo] : [];
  return createSdkMcpServer({
    name: RUN_CONTROL_SERVER,
    version: '1.0.0',
    alwaysLoad: true,
    tools:
      gate === PhaseGate.None
        ? [...starting, ...reading, ...transferring, ...asking, ...feedback, ...saving, ...requesting, submitResult]
        : [...starting, ...reading, ...transferring, ...asking, proposeScope],
  });
}

function transferred(result: Record<string, unknown>) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
}

/** The questions of a batch's file, or what to fix in it, each problem naming its question from 1. */
async function readQuestions(
  path: string,
  roots: readonly string[],
): Promise<{ questions: AskedQuestion[] } | { errors: string[] }> {
  const target = await confinedPath(path, roots);
  const info = await stat(target).catch(() => null);
  if (!info?.isFile()) throw new PathRefused(`${path} is not a file.`);
  // Twice the limit of the questions themselves, so an indented file is not refused for its spaces.
  if (info.size > 2 * MAX_QUESTION_BATCH_BYTES) {
    throw new PathRefused(
      `${path} is ${info.size} bytes, and a file of questions holds at most ${2 * MAX_QUESTION_BATCH_BYTES}.`,
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(await readFile(target, 'utf8'));
  } catch (error) {
    return { errors: [`${path} is not JSON: ${(error as Error).message}`] };
  }
  if (!Array.isArray(json) || json.length < 1 || json.length > MAX_QUESTIONS_PER_BATCH) {
    return { errors: [`${path} must hold a JSON array of 1 to ${MAX_QUESTIONS_PER_BATCH} questions.`] };
  }
  const errors: string[] = [];
  const questions: AskedQuestion[] = [];
  const firstAt = new Map<string, number>();
  json.forEach((entry, index) => {
    const parsed = AskedQuestionSchema.safeParse(entry);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        errors.push(`Question ${index + 1}${issue.path.length ? ` (${issue.path.join('.')})` : ''}: ${issue.message}`);
      }
      return;
    }
    const first = firstAt.get(parsed.data.question);
    if (first !== undefined) errors.push(`Question ${index + 1} repeats the text of question ${first}.`);
    else firstAt.set(parsed.data.question, index + 1);
    questions.push(parsed.data);
  });
  if (errors.length) return { errors: errors.slice(0, 50) };
  const bytes = Buffer.byteLength(JSON.stringify(questions));
  if (bytes > MAX_QUESTION_BATCH_BYTES) {
    return {
      errors: [
        `The questions are ${bytes} bytes together and a request holds at most ${MAX_QUESTION_BATCH_BYTES}: ask fewer or shorten them.`,
      ],
    };
  }
  return { questions };
}

async function readSpec(path: string): Promise<string | null> {
  try {
    // A link is never followed: it could name any file the runner can read.
    if (!(await lstat(path)).isFile()) return null;
    const content = await readFile(path, 'utf8');
    return content.trim() ? content : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
