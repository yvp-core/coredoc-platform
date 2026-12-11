/**
 * The run list's filters and page as they stand in the page URL, so a filtered view can be linked and
 * survives a reload. `status` keeps the API's wire form: statuses separated by commas.
 */
import { RUN_STATUSES } from './agent-run-presentation.js';
import type { RunStatus } from './types.js';

export interface RunListSearch {
  workflow?: string;
  status?: string;
  author?: string;
  q?: string;
  offset?: number;
}

/** The server refuses a longer search. */
export const MAX_RUN_SEARCH_LENGTH = 100;

const text = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);

/** Drops what the API would refuse, so a hand-edited link shows a list instead of an error. */
export function parseRunListSearch(search: Record<string, unknown>): RunListSearch {
  const statuses = statusList(text(search.status));
  const offset = Number(search.offset);
  return {
    workflow: text(search.workflow),
    status: statuses.length > 0 ? statuses.join(',') : undefined,
    author: text(search.author),
    q: text(search.q)?.slice(0, MAX_RUN_SEARCH_LENGTH),
    offset: Number.isInteger(offset) && offset > 0 ? offset : undefined,
  };
}

export function statusList(value: string | undefined): RunStatus[] {
  const wanted = new Set(value?.split(',') ?? []);
  return RUN_STATUSES.filter((status) => wanted.has(status));
}

export function hasRunFilters(search: RunListSearch): boolean {
  return Boolean(search.workflow || search.status || search.author || search.q);
}

/** A filter change starts again from the newest run: the old page may hold nothing of the new list. */
export function withFilter(search: RunListSearch, change: Omit<RunListSearch, 'offset'>): RunListSearch {
  return { ...search, ...change, offset: undefined };
}

/** The list request's query string, in the API's parameters. */
export function runListQuery(search: RunListSearch, limit: number): string {
  const params = new URLSearchParams({ limit: String(limit) });
  if (search.offset) params.set('offset', String(search.offset));
  for (const key of ['workflow', 'status', 'author', 'q'] as const) {
    const value = search[key];
    if (value) params.set(key, value);
  }
  return params.toString();
}
