/**
 * Under the pause policy the call is deferred, so the session ends with the question parked and the
 * resume turn re-runs it with a person's answers. Nothing here lets a question through without answers.
 */
import { lstat, readFile } from 'node:fs/promises';
import type { CanUseTool, HookJSONOutput, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import {
  AskedQuestionSchema,
  MAX_QUESTIONS_PER_CALL,
  MAX_SPEC_MARKDOWN_CHARS,
  type TurnAssignment,
} from '@coredoc/core/agent-runner';
import { z } from 'zod';
import type { TurnIO } from '../runner.js';

export const ASK_USER_QUESTION = 'AskUserQuestion';

/** Tools that ask a person; a subagent never reaches one. */
const PERSON_TOOLS: ReadonlySet<string> = new Set([ASK_USER_QUESTION, 'ExitPlanMode']);

export const RETURN_TO_MAIN_SESSION =
  'Subagents do not ask people: return this question to the main session, which asks it through AskUserQuestion.';

const NOT_DELIVERED =
  'This question was not delivered to anyone, so it has no answer. Ask it again through AskUserQuestion from the main session.';

const QUESTION_SHAPE =
  'AskUserQuestion takes one to four questions, each with a question, a short header and two to four options with a label and a description.';

const CallQuestionsSchema = z.array(AskedQuestionSchema).min(1).max(MAX_QUESTIONS_PER_CALL);

export interface QuestionState {
  parkedQuestion: string | null;
}

type Decision = Exclude<HookJSONOutput, { async: true }>;

const decide = (
  permissionDecision: 'allow' | 'deny' | 'defer',
  extra: { reason?: string; updatedInput?: Record<string, unknown> } = {},
): Decision => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision,
    ...(extra.reason ? { permissionDecisionReason: extra.reason } : {}),
    ...(extra.updatedInput ? { updatedInput: extra.updatedInput } : {}),
  },
});

function hasAnswers(input: Record<string, unknown>): boolean {
  const answers = input.answers;
  return typeof answers === 'object' && answers !== null && Object.keys(answers).length > 0;
}

function askedTexts(input: Record<string, unknown>): string[] {
  return Array.isArray(input.questions)
    ? input.questions.map((question) => (question as { question?: unknown }).question).map(String)
    : [];
}

export class QuestionBridge {
  readonly state: QuestionState = { parkedQuestion: null };
  private answerDelivered = false;

  constructor(
    private readonly turn: TurnAssignment,
    private readonly io: Pick<TurnIO, 'reportQuestion'>,
    /** The last phase's document file: what it holds when a question is asked goes with the question. */
    private readonly documentPath?: string,
  ) {}

  /** The pre-tool hook's part: null when the call is not this bridge's to decide. */
  async preToolUse(input: PreToolUseHookInput): Promise<Decision | null> {
    if (input.agent_id && PERSON_TOOLS.has(input.tool_name)) {
      return decide('deny', { reason: RETURN_TO_MAIN_SESSION });
    }
    if (input.tool_name !== ASK_USER_QUESTION) return null;
    const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;

    const answer = this.turn.answer;
    if (answer && !this.answerDelivered && this.isAnsweredCall(input.tool_use_id, toolInput)) {
      this.answerDelivered = true;
      return decide('allow', { updatedInput: { ...toolInput, answers: answer.answers } });
    }

    const questions = CallQuestionsSchema.safeParse(toolInput.questions);
    if (!questions.success) return decide('deny', { reason: QUESTION_SHAPE });
    let reported: Awaited<ReturnType<TurnIO['reportQuestion']>>;
    try {
      const documentMarkdown = this.documentPath ? await documentAt(this.documentPath) : undefined;
      reported = await this.io.reportQuestion({
        toolUseId: input.tool_use_id,
        questions: questions.data,
        ...(documentMarkdown ? { documentMarkdown } : {}),
      });
    } catch {
      return decide('deny', { reason: NOT_DELIVERED });
    }
    switch (reported.state) {
      case 'open':
        this.state.parkedQuestion = reported.requestId;
        return decide('defer');
      case 'auto_answered':
        return decide('allow', { updatedInput: { ...toolInput, answers: reported.answers } });
      case 'refused':
        return decide('deny', { reason: reported.reason });
    }
  }

  /**
   * The SDK offers AskUserQuestion only when this is set, and calls it only when no hook decided (one
   * timed out or failed), so it is refused unless it already carries answers.
   */
  readonly canUseTool: CanUseTool = async (toolName, input, options) => {
    if (options.agentID && PERSON_TOOLS.has(toolName)) return { behavior: 'deny', message: RETURN_TO_MAIN_SESSION };
    if (toolName === ASK_USER_QUESTION && !hasAnswers(input)) return { behavior: 'deny', message: NOT_DELIVERED };
    return { behavior: 'allow', updatedInput: input };
  };

  /** The resumed session re-runs the deferred call; matched by its id, or by the same questions. */
  private isAnsweredCall(toolUseId: string, input: Record<string, unknown>): boolean {
    const answer = this.turn.answer!;
    if (toolUseId === answer.toolUseId) return true;
    const asked = askedTexts(input);
    const answered = Object.keys(answer.answers);
    return asked.length > 0 && asked.length === answered.length && asked.every((text) => answered.includes(text));
  }
}

/** Undefined for anything that cannot go with a question: the question is then asked without a document, never refused. */
export async function documentAt(path: string): Promise<string | undefined> {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > MAX_SPEC_MARKDOWN_CHARS) return undefined;
    const content = await readFile(path, 'utf8');
    // In bytes, as submit_result and the server count it.
    return content.trim() && Buffer.byteLength(content) <= MAX_SPEC_MARKDOWN_CHARS ? content : undefined;
  } catch {
    return undefined;
  }
}
