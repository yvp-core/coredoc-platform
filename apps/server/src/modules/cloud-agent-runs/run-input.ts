import type { WorkflowInput } from '@coredoc/core/agent-runner';
import { z } from 'zod';

const MAX_URL_CHARS = 2_048;
const MAX_TEXT_CHARS = 2_000;
const MAX_LONGTEXT_CHARS = 20_000;

// A `url` or `text` value is printed on one line of the agent's prompt, so it holds no line break or other control character.
const NO_CONTROL_CHARACTERS = [/^\P{Cc}*$/u, { error: 'must not contain control characters' }] as const;

type Field = WorkflowInput['fields'][number];

const FIELD_TYPES: Record<Field['type'], (field: Field) => z.ZodType<string>> = {
  url: () =>
    z
      .url({ protocol: /^https?$/, error: 'must be an http(s) URL' })
      .regex(...NO_CONTROL_CHARACTERS)
      .max(MAX_URL_CHARS, { error: `must be at most ${MAX_URL_CHARS} characters` }),
  text: () =>
    z
      .string()
      .regex(...NO_CONTROL_CHARACTERS)
      .max(MAX_TEXT_CHARS, { error: `must be at most ${MAX_TEXT_CHARS} characters` }),
  // Written to the agent's INPUT.md under its own heading, not on a prompt line, so it keeps its line breaks.
  longtext: () =>
    z
      .string()
      .transform((value) => value.replace(/\r\n?/g, '\n'))
      .pipe(
        z
          .string()
          .regex(/^[\P{Cc}\n]*$/u, { error: 'must not contain control characters other than line breaks' })
          .max(MAX_LONGTEXT_CHARS, { error: `must be at most ${MAX_LONGTEXT_CHARS} characters` }),
      ),
  select: ({ options = [] }) =>
    z.string().refine((value) => options.includes(value), { error: 'must be one of the field’s options' }),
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
      input.fields.map((field) => {
        const value = FIELD_TYPES[field.type](field);
        return [field.name, field.required ? value : value.optional()];
      }),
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
