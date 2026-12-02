import { describe, expect, it } from 'vitest';
import { deniedTools, evaluateToolUse } from './tool-policy.js';

const DEFAULT_DENIED = deniedTools([]);

describe('runner tool policy', () => {
  it.each([
    ['WebSearch', { query: 'x' }],
    ['WebFetch', { url: 'https://example.com' }],
    ['EnterWorktree', {}],
    ['CronCreate', { schedule: '* * * * *' }],
    ['ScheduleWakeup', {}],
  ])('denies %s', (tool, input) => {
    expect(evaluateToolUse(tool, input, DEFAULT_DENIED)).toMatchObject({ decision: 'deny' });
  });

  it('a workflow that allows WebFetch gets it and nothing else', () => {
    const denied = deniedTools(['WebFetch']);
    expect(evaluateToolUse('WebFetch', { url: 'https://example.com' }, denied)).toEqual({ decision: 'allow' });
    expect(evaluateToolUse('WebSearch', { query: 'x' }, denied)).toMatchObject({ decision: 'deny' });
    expect(evaluateToolUse('RemoteTrigger', {}, denied)).toMatchObject({ decision: 'deny' });
  });

  it('a name outside the opt-in tools lifts nothing', () => {
    expect(deniedTools(['RemoteTrigger', 'CronCreate'])).toEqual(DEFAULT_DENIED);
  });

  it.each([
    'git commit -m "wip"',
    'git push origin HEAD',
    'cd repo && git checkout -b feature',
    'git fetch origin',
    'gh pr create --draft',
  ])('denies the git write or pull request command `%s`: the runner commits, pushes and opens pull requests', (command) => {
    const verdict = evaluateToolUse('Bash', { command }, DEFAULT_DENIED);
    expect(verdict).toMatchObject({ decision: 'deny' });
    expect(verdict.decision === 'deny' && verdict.reason).toMatch(/runner/i);
  });

  it.each([
    ['Bash', { command: 'git status && git diff --stat' }],
    ['Bash', { command: 'git log --oneline -5' }],
    ['Read', { file_path: '/scratch/work/PRD.md' }],
    ['Skill', { skill: 'coredoc-workflows:spec' }],
    ['mcp__coredoc__search_symbols', { query: 'Order' }],
    ['mcp__agent_run__propose_scope', { title: 'x' }],
  ])('allows %s, leaving its input unchanged', (tool, input) => {
    expect(evaluateToolUse(tool, input, DEFAULT_DENIED)).toEqual({ decision: 'allow' });
  });

  describe('a phase that limits a workflow server’s tools', () => {
    const limits = { atlassian: ['getJiraIssue'], wiki: [] };

    it.each([
      ['a tool the phase does not name', 'mcp__atlassian__editJiraIssue'],
      ['any tool of a server limited to nothing', 'mcp__wiki__read_page'],
      // `atlassian__admin` could be another server's name: its tools are not on `atlassian`'s list either.
      ['a tool behind a longer server name with the same start', 'mcp__atlassian__admin__getJiraIssue'],
    ])('refuses %s', (_case, tool) => {
      expect(evaluateToolUse(tool, {}, DEFAULT_DENIED, limits)).toMatchObject({ decision: 'deny' });
    });

    it.each([
      ['a tool the phase names', 'mcp__atlassian__getJiraIssue'],
      ['a tool of a server the phase does not limit', 'mcp__coredoc__search_symbols'],
      ['a tool that is not a server’s', 'Read'],
    ])('allows %s', (_case, tool) => {
      expect(evaluateToolUse(tool, {}, DEFAULT_DENIED, limits)).toEqual({ decision: 'allow' });
    });
  });
});
