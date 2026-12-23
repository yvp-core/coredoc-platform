import { describe, expect, it } from 'vitest';
import { ManifestError, resolveManifest, workflowShape } from './manifest.js';

const DEFAULT_PLUGIN = '/opt/coredoc-workflows';

const defaultWorkflow = (overrides: Record<string, unknown> = {}) => ({
  id: 'default',
  title: 'Story to pull request',
  repositories: 'write',
  delivery: 'pull-request',
  plugins: [{ path: '/opt/coredoc-workflows' }],
  tools: { jira: [], google: [], intent: [] },
  allowTools: [],
  mcpServers: {},
  phases: [
    { id: 'scope', gate: 'acceptance' },
    { id: 'implement', gate: 'none' },
  ],
  ...overrides,
});

const review = {
  title: 'Document review',
  repositories: 'none',
  delivery: 'none',
  plugins: [{ path: '/opt/acme/plugins/review' }],
  tools: { google: ['read', 'write'] },
  phases: [
    { id: 'review', gate: 'acceptance', entrySkill: 'review:review' },
    { id: 'record', gate: 'none', entrySkill: 'review:record', model: 'claude-sonnet-5-5', effort: 'low' },
  ],
};

const link = { name: 'link', type: 'url', label: 'Source link' };

const v2 = (workflows: Record<string, unknown>) => JSON.stringify({ version: 2, workflows });

describe('resolveManifest', () => {
  it('without a manifest resolves to the default workflow', () => {
    expect(resolveManifest(undefined, DEFAULT_PLUGIN)).toEqual({ workflows: [defaultWorkflow()] });
  });

  it('resolves a version 1 manifest to the default workflow with its plugins, tools and phases', () => {
    const manifest = JSON.stringify({
      version: 1,
      plugins: [{ path: '/opt/acme/plugins/acme-agent-run' }],
      tools: { jira: ['read'] },
      phases: { scope: { model: 'claude-opus-5-5', effort: 'high', entrySkill: 'acme-agent-run:scope' } },
    });
    expect(resolveManifest(manifest, DEFAULT_PLUGIN)).toEqual({
      workflows: [
        defaultWorkflow({
          plugins: [{ path: '/opt/acme/plugins/acme-agent-run' }],
          tools: { jira: ['read'], google: [], intent: [] },
          phases: [
            {
              id: 'scope',
              gate: 'acceptance',
              model: 'claude-opus-5-5',
              effort: 'high',
              entrySkill: 'acme-agent-run:scope',
            },
            { id: 'implement', gate: 'none' },
          ],
        }),
      ],
    });
  });

  it('resolves each version 2 workflow under its id', () => {
    expect(resolveManifest(v2({ 'doc-review': review }), DEFAULT_PLUGIN)).toEqual({
      workflows: [
        {
          id: 'doc-review',
          ...review,
          tools: { jira: [], google: ['read', 'write'], intent: [] },
          allowTools: [],
          mcpServers: {},
        },
      ],
    });
  });

  it('keeps the web tools a workflow allows, for that workflow only', () => {
    const { workflows } = resolveManifest(
      v2({ law: { ...review, allowTools: ['WebFetch'] }, plain: review }),
      DEFAULT_PLUGIN,
    );
    expect(workflows.map((workflow) => workflow.allowTools)).toEqual([['WebFetch'], []]);
  });

  it('keeps a workflow’s own MCP servers, and lets one take the name of a tool family the workflow does not grant', () => {
    const mcpServers = {
      slack: { url: 'https://tools.acme.example/mcp/slack', headers: { Authorization: 'env:ACME_TOOLS_TOKEN' } },
      google: { url: 'http://tools.acme.svc/mcp/google' },
    };
    const [workflow] = resolveManifest(v2({ x: { ...review, tools: {}, mcpServers } }), DEFAULT_PLUGIN).workflows;
    expect(workflow?.mcpServers).toEqual({
      slack: mcpServers.slack,
      google: { url: 'http://tools.acme.svc/mcp/google', headers: {} },
    });
  });

  it('keeps a workflow’s labels trimmed, drops empty ones, and puts them in the advertised shape', () => {
    const labels = { proposal: '  Review  ', candidates: '', result: ' Report ' };
    const [workflow] = resolveManifest(v2({ x: { ...review, labels } }), DEFAULT_PLUGIN).workflows;
    expect(workflow?.labels).toEqual({ proposal: 'Review', result: 'Report' });
    expect(workflowShape(workflow!).labels).toEqual({ proposal: 'Review', result: 'Report' });
  });

  it('advertises a workflow whose labels are all empty with the same shape as one without labels', () => {
    const plain = resolveManifest(v2({ x: review }), DEFAULT_PLUGIN).workflows[0]!;
    const empty = resolveManifest(v2({ x: { ...review, labels: { proposal: ' ' } } }), DEFAULT_PLUGIN).workflows[0]!;
    expect(JSON.stringify(workflowShape(empty))).toBe(JSON.stringify(workflowShape(plain)));
    expect(workflowShape(plain)).not.toHaveProperty('labels');
  });

  it('keeps a workflow’s input, required unless it says otherwise, and puts it in the advertised shape', () => {
    const input = {
      fields: [
        { name: 'link', type: 'url', label: ' Source link ' },
        { name: 'comment', type: 'text', label: 'Comment', required: false },
      ],
    };
    const [workflow] = resolveManifest(v2({ 'from-link': { ...review, input } }), DEFAULT_PLUGIN).workflows;
    const resolved = {
      fields: [
        { name: 'link', type: 'url', label: 'Source link', required: true },
        { name: 'comment', type: 'text', label: 'Comment', required: false },
      ],
    };
    expect(workflow?.input).toEqual(resolved);
    expect(workflowShape(workflow!).input).toEqual(resolved);
  });

  it('advertises a workflow without an input with the shape it had before inputs', () => {
    const workflow = resolveManifest(v2({ x: review }), DEFAULT_PLUGIN).workflows[0]!;
    expect(JSON.stringify(workflowShape(workflow))).toBe(
      '{"id":"x","title":"Document review","repositories":"none","delivery":"none",' +
        '"tools":{"jira":[],"google":["read","write"],"intent":[]},' +
        '"phases":[{"id":"review","gate":"acceptance"},{"id":"record","gate":"none","model":"claude-sonnet-5-5","effort":"low"}]}',
    );
  });

  it('advertises url and text fields with the JSON they had before options and title, and those keys only where set', () => {
    const comment = { name: 'comment', type: 'text', label: 'Comment', required: false };
    const shapeInput = (fields: unknown[]) =>
      JSON.stringify(
        workflowShape(resolveManifest(v2({ x: { ...review, input: { fields } } }), DEFAULT_PLUGIN).workflows[0]!).input,
      );

    expect(shapeInput([link, comment])).toBe(
      '{"fields":[{"name":"link","type":"url","label":"Source link","required":true},' +
        '{"name":"comment","type":"text","label":"Comment","required":false}]}',
    );
    expect(
      shapeInput([
        { name: 'version', type: 'text', label: 'Version', title: true },
        { name: 'channel', type: 'select', label: 'Channel', options: [' stable ', 'beta'] },
        { name: 'highlights', type: 'longtext', label: 'Highlights', required: false },
      ]),
    ).toBe(
      '{"fields":[{"name":"version","type":"text","label":"Version","required":true,"title":true},' +
        '{"name":"channel","type":"select","label":"Channel","required":true,"options":["stable","beta"]},' +
        '{"name":"highlights","type":"longtext","label":"Highlights","required":false}]}',
    );
  });

  it.each([
    [
      'a select without options',
      [{ name: 'channel', type: 'select', label: 'Channel' }],
      'x: input field channel is a select, so it needs options',
    ],
    [
      'options on a field that is not a select',
      [{ name: 'channel', type: 'text', label: 'Channel', options: ['stable', 'beta'] }],
      'x: input field channel has options, which only a select takes',
    ],
    [
      'the same option twice',
      [{ name: 'channel', type: 'select', label: 'Channel', options: ['stable', 'stable '] }],
      'x: the options of input field channel must be different',
    ],
    [
      'two title fields',
      [
        { name: 'version', type: 'text', label: 'Version', title: true },
        { name: 'codename', type: 'text', label: 'Codename', title: true },
      ],
      'x: at most one input field can be the title',
    ],
    ['a title field of type url', [{ ...link, title: true }], 'x: input field link is the title, so it must be a text'],
  ])('refuses %s', (_case, fields, problem) => {
    expect(() => resolveManifest(v2({ x: { ...review, input: { fields } } }), DEFAULT_PLUGIN)).toThrow(problem);
  });

  it('keeps `prd: false` on a workflow with an input and puts it in the advertised shape', () => {
    const [workflow] = resolveManifest(
      v2({ x: { ...review, input: { fields: [link] }, prd: false } }),
      DEFAULT_PLUGIN,
    ).workflows;
    expect(workflow?.prd).toBe(false);
    expect(workflowShape(workflow!).prd).toBe(false);
  });

  it('refuses `prd: false` on a workflow without an input, and any other value of `prd`', () => {
    expect(() => resolveManifest(v2({ x: { ...review, prd: false } }), DEFAULT_PLUGIN)).toThrow(
      'x: a workflow that takes no PRD must take an input',
    );
    expect(() =>
      resolveManifest(v2({ x: { ...review, input: { fields: [link] }, prd: true } }), DEFAULT_PLUGIN),
    ).toThrow('The runner manifest is invalid');
  });

  it('keeps `issue: false` on a workflow with an input and puts it in the advertised shape', () => {
    const [workflow] = resolveManifest(
      v2({ x: { ...review, input: { fields: [link] }, issue: false } }),
      DEFAULT_PLUGIN,
    ).workflows;
    expect(workflowShape(workflow!).issue).toBe(false);
  });

  it('keeps `questionBatches: true` in the advertised shape, leaves `false` out, and allows it only on no repository', () => {
    const [on] = resolveManifest(v2({ x: { ...review, questionBatches: true } }), DEFAULT_PLUGIN).workflows;
    const [off] = resolveManifest(v2({ x: { ...review, questionBatches: false } }), DEFAULT_PLUGIN).workflows;
    const [absent] = resolveManifest(v2({ x: review }), DEFAULT_PLUGIN).workflows;
    expect(workflowShape(on!).questionBatches).toBe(true);
    expect(workflowShape(off!)).not.toHaveProperty('questionBatches');
    expect(workflowShape(absent!)).toEqual(workflowShape(off!));
    expect(() =>
      resolveManifest(v2({ x: { ...review, repositories: 'write', questionBatches: true } }), DEFAULT_PLUGIN),
    ).toThrow(/x: questionBatches needs repositories "none"/);
    expect(() => resolveManifest(v2({ x: { ...review, questionBatches: 'yes' } }), DEFAULT_PLUGIN)).toThrow(
      ManifestError,
    );
  });

  describe('a phase’s fallback', () => {
    const [gated, record] = review.phases;
    const withFallback = (fallback: unknown, phase: Record<string, unknown> = record!) =>
      v2({ x: { ...review, phases: [gated, { ...phase, fallback }] } });

    it('keeps the fallback model, with or without an effort, for the runner only', () => {
      const [bare] = resolveManifest(withFallback({ model: 'claude-haiku-5-5' }), DEFAULT_PLUGIN).workflows;
      expect(bare!.phases[1]!.fallback).toEqual({ model: 'claude-haiku-5-5' });
      const [full] = resolveManifest(
        withFallback({ model: 'claude-haiku-5-5', effort: 'high' }),
        DEFAULT_PLUGIN,
      ).workflows;
      expect(full!.phases[1]!.fallback).toEqual({ model: 'claude-haiku-5-5', effort: 'high' });

      const [absent] = resolveManifest(v2({ x: review }), DEFAULT_PLUGIN).workflows;
      expect(absent!.phases[1]).not.toHaveProperty('fallback');
      expect(workflowShape(full!)).toEqual(workflowShape(absent!));
    });

    it('refuses a fallback that names the phase’s own model, and one on a phase without a model', () => {
      expect(() => resolveManifest(withFallback({ model: 'claude-sonnet-5-5' }), DEFAULT_PLUGIN)).toThrow(
        "x: the fallback of phase record names the phase's own model",
      );
      const { model: _model, ...modelless } = record!;
      expect(() => resolveManifest(withFallback({ model: 'claude-haiku-5-5' }, modelless), DEFAULT_PLUGIN)).toThrow(
        'x: phase record names a fallback, so it must name its own model',
      );
    });

    it('refuses a fallback of the phase’s own model family, whose usage limit it shares', () => {
      expect(() => resolveManifest(withFallback({ model: 'claude-sonnet-5-6' }), DEFAULT_PLUGIN)).toThrow(
        "x: the fallback of phase record is of the phase's own model family (sonnet), which has one usage limit",
      );
    });

    it.each([
      ['the fallback', { model: 'haiku' }, record!, 'haiku is not'],
      ['the phase’s model', { model: 'claude-haiku-5-5' }, { ...record!, model: 'sonnet' }, 'sonnet is not'],
      ['both', { model: 'haiku' }, { ...record!, model: 'sonnet' }, 'sonnet and haiku are not'],
      ['an id of another form', { model: 'claude-3-5-haiku' }, record!, 'claude-3-5-haiku is not'],
    ])('refuses an alias in place of a full model id: %s', (_case, fallback, phase, named) => {
      expect(() => resolveManifest(withFallback(fallback, phase), DEFAULT_PLUGIN)).toThrow(
        `x: phase record names a fallback, so its model and the fallback's must be full model ids (claude-<family>-…), which ${named}`,
      );
    });

    it.each([
      ['without a model', {}],
      ['with an empty model', { model: ' ' }],
      ['with an unknown effort', { model: 'claude-haiku-5-5', effort: 'extreme' }],
      ['with an unknown key', { model: 'claude-haiku-5-5', gate: 'none' }],
      ['that is a model name alone', 'claude-haiku-5-5'],
    ])('refuses a fallback %s', (_case, fallback) => {
      expect(() => resolveManifest(withFallback(fallback), DEFAULT_PLUGIN)).toThrow('The runner manifest is invalid');
    });

    it('refuses a fallback in a version 1 manifest', () => {
      const manifest =
        '{"version":1,"phases":{"scope":{"model":"claude-opus-5-5","fallback":{"model":"claude-sonnet-5-5"}}}}';
      expect(() => resolveManifest(manifest, DEFAULT_PLUGIN)).toThrow('The runner manifest is invalid');
    });
  });

  it('keeps `browser: true` in the advertised shape, and refuses any other value of `browser`', () => {
    const [workflow] = resolveManifest(v2({ x: { ...review, browser: true } }), DEFAULT_PLUGIN).workflows;
    expect(workflowShape(workflow!).browser).toBe(true);
    expect(() => resolveManifest(v2({ x: { ...review, browser: false } }), DEFAULT_PLUGIN)).toThrow(
      'The runner manifest is invalid',
    );
  });

  it('keeps `acceptance` in the advertised shape, and refuses it on a workflow no phase of which proposes', () => {
    const [workflow] = resolveManifest(v2({ x: { ...review, acceptance: 'automatic' } }), DEFAULT_PLUGIN).workflows;
    expect(workflowShape(workflow!).acceptance).toBe('automatic');
    const [plain] = resolveManifest(v2({ x: review }), DEFAULT_PLUGIN).workflows;
    expect(workflowShape(plain!)).not.toHaveProperty('acceptance');
    const single = { ...review, phases: [review.phases[1]], acceptance: 'automatic' };
    expect(() => resolveManifest(v2({ x: single }), DEFAULT_PLUGIN)).toThrow('no phase that proposes');
  });

  it('keeps `writePaths` without their trailing slash, for the runner only', () => {
    const writing = { ...review, repositories: 'write', writePaths: ['e2e/', 'docs/qa', '.github'] };
    const [workflow] = resolveManifest(v2({ x: writing }), DEFAULT_PLUGIN).workflows;
    expect(workflow!.writePaths).toEqual(['e2e', 'docs/qa', '.github']);
    expect(workflowShape(workflow!)).not.toHaveProperty('writePaths');
  });

  it.each([
    ['absolute', '/e2e'],
    ['leaving the repository', 'e2e/../src'],
    ['the repository itself', '.'],
    ['empty', ''],
    ['only a slash', '/'],
    ['with an empty part', 'e2e//specs'],
    ['with a backslash', 'e2e\\specs'],
    ['with a NUL', 'e2e\0'],
    ['over 200 characters', 'e'.repeat(201)],
  ])('refuses a write path that is %s', (_kind, path) => {
    const writing = { ...review, repositories: 'write', writePaths: ['e2e', path] };
    expect(() => resolveManifest(v2({ x: writing }), DEFAULT_PLUGIN)).toThrow('The runner manifest is invalid');
  });

  it('refuses `writePaths` that are empty, more than 16, or on a workflow without repositories', () => {
    const writing = { ...review, repositories: 'write' };
    const many = Array.from({ length: 17 }, (_, index) => `e2e/${index}`);
    for (const writePaths of [[], many]) {
      expect(() => resolveManifest(v2({ x: { ...writing, writePaths } }), DEFAULT_PLUGIN)).toThrow(
        'The runner manifest is invalid',
      );
    }
    expect(() => resolveManifest(v2({ x: { ...review, writePaths: ['e2e'] } }), DEFAULT_PLUGIN)).toThrow(
      'x: writePaths needs repositories "write"',
    );
  });

  it('refuses `issue: false` without an input, with intent write, and any other value of `issue`', () => {
    expect(() => resolveManifest(v2({ x: { ...review, issue: false } }), DEFAULT_PLUGIN)).toThrow(
      'x: a workflow that needs no issue must take an input',
    );
    const withInput = { ...review, input: { fields: [link] } };
    expect(() =>
      resolveManifest(v2({ x: { ...withInput, issue: false, tools: { intent: ['read', 'write'] } } }), DEFAULT_PLUGIN),
    ).toThrow('x: a workflow that needs no issue cannot grant intent "write"');
    expect(() => resolveManifest(v2({ x: { ...withInput, issue: true } }), DEFAULT_PLUGIN)).toThrow(
      'The runner manifest is invalid',
    );
  });

  it('keeps an input on a workflow that uses repositories and delivers pull requests, with or without an issue', () => {
    const workflow = { ...review, repositories: 'write', delivery: 'pull-request', input: { fields: [link] } };
    const { workflows } = resolveManifest(v2({ x: workflow, y: { ...workflow, issue: false } }), DEFAULT_PLUGIN);
    expect(workflows.map(workflowShape)).toEqual([
      expect.objectContaining({ id: 'x', repositories: 'write', delivery: 'pull-request' }),
      expect.objectContaining({ id: 'y', repositories: 'write', delivery: 'pull-request', issue: false }),
    ]);
    expect(() =>
      resolveManifest(v2({ x: { ...workflow, repositories: 'none', issue: false } }), DEFAULT_PLUGIN),
    ).toThrow('x: delivery "pull-request" needs repositories "write"');
  });

  it('lets a workflow without delivery end on a phase a person accepts', () => {
    const plan = { ...review, repositories: 'write', phases: [review.phases[0]] };
    const [workflow] = resolveManifest(v2({ x: plan }), DEFAULT_PLUGIN).workflows;
    expect(workflowShape(workflow!).phases).toEqual([{ id: 'review', gate: 'acceptance' }]);
  });

  it.each([
    ['not JSON', '{version: 1'],
    ['an unknown key', '{"version":1,"phase":{}}'],
    ['another version', '{"version":3}'],
    ['a relative plugin path', '{"version":1,"plugins":[{"path":"plugins/day"}]}'],
    ['no plugins', '{"version":1,"plugins":[]}'],
    ['an entry skill without its plugin', '{"version":1,"phases":{"scope":{"entrySkill":"scope"}}}'],
    ['an unknown phase', '{"version":1,"phases":{"delivery":{"model":"x"}}}'],
    ['an unsupported Jira access', '{"version":1,"tools":{"jira":["comment"]}}'],
    ['no workflows', v2({})],
    [
      'a gated last phase before pull requests',
      v2({ x: { ...review, repositories: 'write', delivery: 'pull-request', phases: [review.phases[0]] } }),
    ],
    ['an ungated phase before the last', v2({ x: { ...review, phases: [review.phases[1], review.phases[1]] } })],
    ['a repeated phase id', v2({ x: { ...review, phases: [review.phases[0], review.phases[0], review.phases[1]] } })],
    ['a phase named delivery', v2({ x: { ...review, phases: [{ ...review.phases[1], id: 'delivery' }] } })],
    ['a phase without an entry skill', v2({ x: { ...review, phases: [{ id: 'record', gate: 'none' }] } })],
    ['pull requests without repositories', v2({ x: { ...review, delivery: 'pull-request' } })],
    ['a workflow id with capitals', v2({ Review: review })],
    ['a write grant without read', v2({ x: { ...review, tools: { jira: ['write'] } } })],
    ['an unknown tool family', v2({ x: { ...review, tools: { slack: ['read'] } } })],
    ['an allowed tool that is not an opt-in one', v2({ x: { ...review, allowTools: ['RemoteTrigger'] } })],
    ['an allowed tool named twice', v2({ x: { ...review, allowTools: ['WebFetch', 'WebFetch'] } })],
    ['allowed tools in a version 1 manifest', '{"version":1,"allowTools":["WebFetch"]}'],
    [
      'an MCP server named like Coredoc’s',
      v2({ x: { ...review, mcpServers: { 'acme-coredoc': { url: 'https://a.example' } } } }),
    ],
    [
      'an MCP server under a granted tool family’s name',
      v2({ x: { ...review, mcpServers: { google: { url: 'https://a.example' } } } }),
    ],
    ['an MCP server that is not HTTP', v2({ x: { ...review, mcpServers: { slack: { url: 'file:///opt/slack' } } } })],
    [
      'an MCP server header the runner sets',
      v2({
        x: {
          ...review,
          mcpServers: { slack: { url: 'https://a.example', headers: { 'X-Coredoc-Run-Id': 'forged' } } },
        },
      }),
    ],
    [
      'a phase limiting the tools of a server the workflow does not have',
      v2({ x: { ...review, phases: [{ ...review.phases[0], mcpTools: { slack: ['read'] } }, review.phases[1]] } }),
    ],
    ['an unknown effort', v2({ x: { ...review, phases: [{ ...review.phases[1], effort: 'extreme' }] } })],
    ['an unknown label', v2({ x: { ...review, labels: { phase: 'Step' } } })],
    ['a proposal label over 40 characters', v2({ x: { ...review, labels: { proposal: 'x'.repeat(41) } } })],
    ['a candidates label over 80 characters', v2({ x: { ...review, labels: { candidates: 'x'.repeat(81) } } })],
    ['a label on two lines', v2({ x: { ...review, labels: { proposal: 'Review\nrecord' } } })],
    ['a label that is not text', v2({ x: { ...review, labels: { proposal: 1 } } })],
    ['an input without fields', v2({ x: { ...review, input: { fields: [] } } })],
    [
      'an input field named twice',
      v2({ x: { ...review, input: { fields: [link, { ...link, label: 'Other link' }] } } }),
    ],
    ['an input field of an unknown type', v2({ x: { ...review, input: { fields: [{ ...link, type: 'file' }] } } })],
    ['an input field with an unknown key', v2({ x: { ...review, input: { fields: [{ ...link, max: 10 }] } } })],
    ['an input field name with a dash', v2({ x: { ...review, input: { fields: [{ ...link, name: 'the-link' }] } } })],
    [
      'more than 8 input fields',
      v2({ x: { ...review, input: { fields: Array.from({ length: 9 }, (_, i) => ({ ...link, name: `link${i}` })) } } }),
    ],
  ])('rejects %s', (_case, text) => {
    expect(() => resolveManifest(text, DEFAULT_PLUGIN)).toThrow(/manifest/i);
  });
});
