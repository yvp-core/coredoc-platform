import { describe, expect, it } from 'vitest';
import { hasRunFilters, parseRunListSearch, runListQuery, statusList, withFilter } from './run-list-filters.js';

describe('run list filters in the URL', () => {
  it('keeps the filters a link carries and drops what the API would refuse', () => {
    expect(
      parseRunListSearch({
        workflow: 'review',
        status: 'failed,paused,awaiting_answer',
        author: 'user-1',
        q: '  PROJ-12 ',
        offset: '50',
      }),
    ).toEqual({ workflow: 'review', status: 'awaiting_answer,failed', author: 'user-1', q: 'PROJ-12', offset: 50 });
    expect(parseRunListSearch({ status: 'paused', q: '   ', offset: -5, workflow: 3 })).toEqual({
      workflow: undefined,
      status: undefined,
      author: undefined,
      q: undefined,
      offset: undefined,
    });
    expect(parseRunListSearch({ q: 'x'.repeat(150) }).q).toHaveLength(100);
    expect(parseRunListSearch({ workflow: 'my flow', author: 'u'.repeat(257), offset: 2_000_000 })).toEqual({
      workflow: undefined,
      status: undefined,
      author: undefined,
      q: undefined,
      offset: undefined,
    });
  });

  it('asks the API with its own parameters, and only for the filters that are set', () => {
    expect(runListQuery({}, 50)).toBe('limit=50');
    expect(runListQuery({ epic: 'PROJ-1', issue: 'PROJ-2' }, 50)).toBe('limit=50&epic=PROJ-1');
    expect(
      runListQuery({ workflow: 'review', status: 'running,failed', author: 'user 1', q: '100% done', offset: 50 }, 50),
    ).toBe('limit=50&offset=50&workflow=review&status=running%2Cfailed&author=user+1&q=100%25+done');
  });

  it('starts from the newest run again when a filter changes', () => {
    expect(withFilter({ status: 'failed', offset: 100 }, { q: 'PROJ' })).toEqual({
      status: 'failed',
      q: 'PROJ',
      offset: undefined,
    });
  });

  it('knows when a filter is set, and orders statuses as a run moves through them', () => {
    expect(hasRunFilters({ offset: 50 })).toBe(false);
    expect(hasRunFilters({ author: 'user-1' })).toBe(true);
    expect(statusList('done,queued,running')).toEqual(['queued', 'running', 'done']);
  });
});
