import type { WorkflowInput } from '@coredoc/core/agent-runner';
import { z } from 'zod';

const MAX_URL_CHARS = 2_048;
const MAX_TEXT_CHARS = 2_000;

// A value is printed on one line of the agent's prompt, so it holds no line break or other control character.
const NO_CONTROL_CHARACTERS = [/^\P{Cc}*$/u, { error: 'must not contain control characters' }] as const;

const FIELD_TYPES = {
  url: z
    .url({ protocol: /^https?$/, error: 'must be an http(s) URL' })
    .regex(...NO_CONTROL_CHARACTERS)
    .max(MAX_URL_CHARS, { error: `must be at most ${MAX_URL_CHARS} characters` }),
  text: z
    .string()
    .regex(...NO_CONTROL_CHARACTERS)
    .max(MAX_TEXT_CHARS, { error: `must be at most ${MAX_TEXT_CHARS} characters` }),
};

const fieldError = (name: string, problem: string) => `input.${name} ${problem}`;

/**
 * The values a run starts with, checked against the fields its workflow declares. Values are
 * trimmed and an empty one counts as left out. Each error names its field as `input.<name>`.
 */
export function parseRunInput(
  input: WorkflowInput,
  raw: Record<string, string>,
): { values: Record<string, string> } | { errors: string[] } {
  const schema = z.strictObject(
    Object.fromEntries(
      input.fields.map(({ name, type, required }) => [
        name,
        required ? FIELD_TYPES[type] : FIELD_TYPES[type].optional(),
      ]),
    ),
  );
  const given = Object.fromEntries(
    Object.entries(raw)
      .map(([name, value]) => [name, value.trim()] as const)
      .filter(([, value]) => value !== ''),
  );
  const parsed = schema.safeParse(given);
  if (parsed.success) return { values: parsed.data as Record<string, string> };
  return {
    errors: parsed.error.issues.flatMap((issue) =>
      issue.code === 'unrecognized_keys'
        ? issue.keys.map((key) => fieldError(key, 'is not a field of this workflow'))
        : [
            fieldError(
              String(issue.path[0]),
              Object.hasOwn(given, String(issue.path[0])) ? issue.message : 'is required',
            ),
          ],
    ),
  };
}
