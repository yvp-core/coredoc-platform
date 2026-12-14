# Coredoc Architecture

Last checked against source: 2026-12-08

Coredoc runs software work as **agent runs** and keeps the product knowledge those
runs read. A run takes a Jira issue or a declared input, works through the phases
of a workflow in a runner that holds only the customer's credentials, and stops at
each gate for a person in the web app. Two stores back it: **product intent**
(reviewed product decisions) and the **code graph** extracted from repositories.
The first half of this document covers runs, intent and the cloud MCP; the second
half covers the graph pipeline (CLI, parser, storage, local MCP, desktop).
Customer on-prem deployments use Neo4j as their primary graph database.

## Agent runs

```mermaid
flowchart LR
    Person[Person · web app] -->|start, answer, accept, send back| Server[Server · run state]
    Jira[Jira label or status] --> Server
    Runner[Agent runner · Claude Code] -->|claim, heartbeat, events, propose, ask, submit, complete| Server
    Runner -->|per-turn token| CloudMCP[Cloud MCP]
    Runner -->|coredoc/** branches, draft PRs| GitHub
```

The server owns run state and calls no model. The runner makes only outbound
requests: it claims one turn at a time, runs Claude Code through the Agent SDK,
and reports back. The contract is
[`packages/core/src/agent-runner/protocol.ts`](packages/core/src/agent-runner/protocol.ts);
every claim carries `RUNNER_PROTOCOL_VERSION`, and every request about a turn
carries the claim's lease token. Operator-facing behavior, limits and risks are in
[docs/onprem/AGENT-RUNS.md](docs/onprem/AGENT-RUNS.md). Agent runs are switched on
per workspace and are off by default.

**Workflows, phases and gates.** A workflow is an ordered list of phases, each run
in its own Claude Code session. A phase with gate `acceptance` ends with a proposal
that a person accepts or sends back; the last phase has gate `none` and ends with a
result. With `delivery: pull-request` a final `delivery` turn, without an agent,
opens draft pull requests from the run's `coredoc/**` branches. Nothing is merged.
The built-in `default` workflow is scope → acceptance → implement → pull requests,
with the Jira issue description as the PRD. A runner image may carry a manifest
([`manifest.ts`](packages/core/src/agent-runner/manifest.ts)) that declares its own
workflows, plugins, entry skills, tool grants, MCP servers and start inputs. The
runner advertises workflow shapes with each claim, and a run keeps the shape it
started with.

**Runs and turns.** A run starts from the web app, a Jira label, or a Jira status
trigger. Its statuses are in
[`run-states.ts`](apps/server/src/modules/cloud-agent-runs/run-states.ts): queued,
running, awaiting answer, awaiting scope acceptance, delivering, done, failed,
cancelled. Each claimed turn has a lease kept alive by heartbeats. The session's
state is archived to object storage between turns so the next turn resumes it. A
failed or done run can be continued; a run can be re-run.

**Questions.** The agent asks through `AskUserQuestion`; the runner reports the
question and, under the pause policy, parks the session until a person answers.
Under the assume policy the question is answered at once and the agent lists its
assumptions. A question may be handed to a consultant, who sees only the questions
handed to them on runs they are assigned to.

**Proposals and result documents.** `propose_scope` stores a spec version
(`draft`, `proposed`, `accepted`, `changes_requested`, `superseded`). A person
accepts a version or requests changes with a message. A proposal can list review
decisions on product intent; they are made by the person who accepts it, in that
person's session, never by a turn token. `submit_result` ends the last phase and
may hand in a markdown document, kept as a `result` version beside the proposals.

**Credentials.** The runner's environment holds the model key, the bot's GitHub
token and the runner token, and none of the server's secrets. For each agent turn
the server mints a short-lived token for the cloud MCP whose permissions follow the
workflow's tool grants and the phase.

| Concern | Where |
| --- | --- |
| Runner API (claim, heartbeat, events, propose, questions, result, archive, complete) | `apps/server/src/modules/cloud-agent-runs/cloud-agent-runner.controller.ts`, `cloud-agent-turn.service.ts`, `turn-lease.ts` |
| Member API (start, read, accept, request changes, answer, cancel, continue, re-run, settings) | `cloud-agent-runs.controller.ts`, `cloud-agent-run.service.ts` |
| Statuses, transitions, workflow of a run | `run-states.ts`, `run-transitions.ts`, `run-workflow.ts` |
| Proposals, questions, delivery, triggers, sweeps | `cloud-agent-run-scope.service.ts`, `cloud-agent-run-questions.service.ts`, `cloud-agent-run-delivery.service.ts`, `cloud-agent-run-trigger.service.ts`, `cloud-agent-run-sweep.service.ts` |
| Consultant API | `cloud-agent-runs-consultant.controller.ts` |
| Tables | `CloudAgentRun*`, `AgentRunSettings`, `AgentRunnerSeen` in `apps/server/prisma/schema.prisma` |
| Runner loop and API client | `apps/agent-runner/src/main.ts`, `runner.ts`, `runner-api.ts` |
| Session: prompts, run-control tools, questions, tool policy, state archive | `apps/agent-runner/src/claude/` (`claude-executor.ts`, `prompts.ts`, `run-control.ts`, `question-bridge.ts`, `tool-policy.ts`, `state-archive.ts`) |
| Clones, branches, secret scan, pull requests | `apps/agent-runner/src/git/`, `src/github/`, `src/delivery/deliver.ts` |
| Runner image and chart | `apps/agent-runner/Dockerfile`, `charts/coredoc/templates/agent-runner-deployment.yaml` |

`apps/server/src/modules/agent-runs` is a different thing: it records usage of
agent runs made in the desktop app (`DesktopAgentRun`). Cloud agent runs live in
`cloud-agent-runs`.

### Web app

`apps/web` is a React SPA built separately and served by `apps/server` on the same
origin. Its workspace sections are Overview, Repositories, Teams, Analytics,
Intent, Agent runs and Settings; Intent and Agent runs appear only where the
workspace has them enabled.

- `src/routes/agent-runs.tsx` lists runs and holds the start form: a workflow, then
  a Jira issue key or the workflow's declared input fields.
- `src/routes/agent-run.tsx` is the run page: stages, the conversation of questions
  and events, the latest proposal with its versions, the result document, the
  activity trace, and cancel, continue and re-run. Components are in
  `src/features/agent-runs/` (`QuestionCard.tsx`, `ScopeReview.tsx`,
  `RunArtifactDrawers.tsx`, `RunConversation.tsx`).
- `src/routes/consultant.tsx` is the consultant's page.
- `src/features/settings/AgentRunsPanel.tsx` holds agent run settings.
- `src/routes/intent.tsx` and `src/features/intent/` browse, review and release intent.

## Product intent

Product intent is the workspace's record of product decisions: domains, features
and items, each item a `candidate` until a person accepts, rejects or supersedes
it. It exists only in a cloud workspace (PostgreSQL); the local MCP has no intent
tools. Agents read it and propose candidates; a review decision needs a person's
session. Anchors tie an item to code graph nodes. They locate implementation
touchpoints; they do not prove runtime conformance.

Server code is in `apps/server/src/modules/intent/` (routes are split by gate
across several controllers, see the header of `intent.module.ts`); shared contracts
are in `packages/core/src/intent/`. Every agent turn may read intent; a run may
propose candidates in its last phase, or in every phase when the workflow grants
`tools.intent` write.

## Cloud MCP

`apps/server/src/mcp/` serves MCP per workspace at
`/api/v1/workspaces/:id/mcp` and at the root `/mcp`. Tools are in `src/mcp/tools/`:

- graph tools (discovery, explanation, impact, cross-repo), with workspace authority;
- intent tools (`get_intent_context`, `intent_read`, `intent_propose`,
  `intent_review`, `intent_tree`, `intent_anchor`, `intent_handoff`,
  `intent_release`, `intent_source_update`);
- Jira and Google tools for agent runs, served only on a connection that selects
  `?toolset=agent-jira` or `?toolset=agent-google` (`mcp-toolset.ts`);
- agent run tools (`agent_run_*`) for a person's own agent to read runs and steer
  them at their gates, served only with `?toolset=agent-runs` and a user session.

`?toolset=intent` limits a connection to the intent tools. The runner connects each
session to this MCP with the turn's token.

## Code graph

The graph is the code-side knowledge behind the MCP graph tools and intent
anchors. The rest of this document describes how it is produced and stored. The
diagram covers local and hosted-cloud flows.

```mermaid
flowchart LR
    Desktop[Desktop · Electron + React] --> SDK[CLI / SDK]
    CLI[CLI / CI] --> SDK
    SDK --> Parser[profile-parser]
    Profile[Extraction profile] --> Parser
    Parser --> Output[ParsedRepo JSON]
    Output --> Local[Local graph · db]
    Local --> MCP[Local MCP]
    Output --> Upload[Source-stripped artifacts · R2]
    Upload --> Server[Server · durable job]
    Server --> Snapshot[Immutable Ladybug snapshot · R2]
    Snapshot --> CloudMCP[Cloud MCP]
```

## Package ownership

| Area | Owns | Starting points |
| --- | --- | --- |
| `apps/server` | NestJS API, WorkOS auth, workspace control plane, agent runs, product intent, cloud MCP, publication jobs | `src/modules/`, `src/mcp/`, `src/auth/`, `prisma/` |
| `apps/web` | Cloud web UI: React SPA built separately and served by `apps/server` | `src/routes/`, `src/features/` |
| `apps/agent-runner` | Customer-run runner for cloud agent runs: claims turns over the runner API and runs Claude Code with the pinned plugin; holds the model key and bot token, nothing of the server's | `src/runner.ts`, `src/claude/`, `Dockerfile`; contract in `packages/core/src/agent-runner/` |
| `packages/core` | Shared output/config/intent contracts, the server-runner protocol, IDs, cross-repo linking, utilities | `src/types/output.ts`, `src/agent-runner/`, `src/intent/`, `src/id-generator.ts`, `src/cross-repo/` |
| `packages/profile-parser` | Language providers, syntax/semantic facts, shared profile engine, scoring, parser runtime | `src/providers/index.ts`, `src/substrate/engine.ts`, `src/types/profile.ts` |
| `packages/cli` | Commands and workflow orchestration used by local, desktop, and CI callers | `src/index.ts`, `src/sdk/`, `src/ci/`, `src/parser-loader.ts` |
| `packages/db` | Backend selection, graph repository contract, file snapshots, source stripping | `src/backend-factory.ts`, `src/types.ts`, `src/strip-source.ts` |
| `packages/mcp` | Local MCP server and shared graph tools | `src/server.ts`, `src/tools/` |
| `apps/desktop` | Electron app for local use: parse repositories, explore the graph, manage MCP connections, open a cloud workspace | `src/main/`, `src/preload/`, `src/renderer/` |

Cross-package imports use established `@coredoc/<package>` exports. Follow the
nearest implementation before adding a new layer. Tree-sitter/SCIP runtime belongs
to `profile-parser`, not the shared `core` package. Database-specific graph access
belongs behind `@coredoc/db`; cloud lifecycle orchestration belongs in the server.

## Extraction: profile, engine, substrate

A declarative `profile.ts` describes framework/repository conventions. It is authored
with the `author-profile` skill, reviewed/scored, then loaded by the CLI or SDK.
There is no `coredoc generate` command.

- **Profiles** describe route/decorator/ORM/DI/external-client conventions as data.
- **The shared engine** interprets those rules over substrate facts and emits
  `ParsedRepo`. It should not gain a parallel pipeline for each language.
- **Language providers and substrates** own language syntax, toolchain integration,
  and semantic indexing. Tree-sitter supplies syntax; SCIP adds semantic information
  where supported and available. Language-specific code belongs here, not in a
  declarative framework profile or generic database schema.

Registered providers are wired in
[`providers/index.ts`](packages/profile-parser/src/providers/index.ts): TS/JS,
Ruby, Swift, Python, Rust, Go, Zig, Kotlin, and C#. That registry is authoritative;
registration does not imply identical extraction coverage across languages.
Start language work from an existing provider and
[ADDING-A-LANGUAGE.md](docs/ADDING-A-LANGUAGE.md); new framework rules use
[ADDING-A-FRAMEWORK.md](docs/ADDING-A-FRAMEWORK.md).

`MultiTargetProfile` composes language scopes into one repository result. Its targets
are resolved through the provider registry, parsed, and merged into one `ParsedRepo`.
Keep same-language workspace packages together so semantic resolution can see their
shared index. See `src/types/multi-profile.ts`, `src/providers/resolve.ts`, and
`src/multi/` in `profile-parser` for validation, ownership, merging, and scoring.

Parsing runs on trusted repositories. Enhanced analysis may execute build code and
use network access; it is not an untrusted-code execution service. Tool prerequisites,
basic/enhanced behavior, and explicit fallback policy are documented in the
[parser README](packages/profile-parser/README.md). Follow existing provider patterns
instead of independently inventing tool installation, isolation, or caching layers.

## Data flow

1. Desktop or CLI loads project/repository configuration and the extraction profile.
2. The language provider supplies facts; the profile engine emits parsed JSON under
   the configured output directory (normally `coredoc-output/`).
3. Optional summarization and embeddings enrich the output. These may call external
   providers; local graph storage does not mean every authoring/enrichment step is offline.
4. Local push transforms available parsed artifacts into a Ladybug project snapshot;
   unparsed repositories are omitted. Cross-repo linking runs through the shared linker.
5. Cloud publication strips source, uploads versioned artifacts, and requests a
   durable server job. The worker builds/publishes a workspace graph snapshot for
   cloud readers.

`coredoc parse -r <repo> --project <id>` is the parse entry point. The CLI currently
has no `--incremental` parse flag; do not confuse index reuse, graph publication,
and parser execution as one incremental mode.

## Storage and cloud publication

| Surface | Current backend |
| --- | --- |
| Local graph | Ladybug project snapshots; desktop selects it at startup |
| Local operations/metrics | SQLite; separate from the graph |
| Customer on-prem graph | Neo4j is the primary graph database |
| Cloud control plane | Prisma/PostgreSQL: workspaces, members, jobs, artifact/snapshot metadata, intent |
| Cloud graph data plane | Immutable Ladybug snapshot files on R2 (`graphBackend=file_snapshot`) |

The Turso service is decommissioned. New workspace rows and missing-value runtime
fallbacks default to `file_snapshot`. The default migration did not rewrite existing
rows, and server routing still recognizes the historical `turso` value. That mutable
path also serves on-prem Neo4j through `WorkspaceDbPoolService` when
`COREDOC_DB_BACKEND=neo4j`; do not remove it based on the old label alone.

`packages/db/src/backend-factory.ts` owns local backend selection and project file
binding. Some standalone CLI/factory defaults still say `sqlite`; this is legacy
implementation drift, not the current graph architecture. Select
`COREDOC_DB_BACKEND=ladybug` explicitly in standalone development commands.
Project isolation matters: repository keys are unique within a graph, not
across every project. Do not merge unrelated project graphs by dropping that boundary.

For a cloud push, [`PushController`](apps/server/src/modules/push/push.controller.ts)
accepts artifact versions and normally returns a queued job. `?sync=true` waits for
the durable job on `file_snapshot`; it does not bypass the worker. The
[`JobProcessor`](apps/server/src/modules/jobs/job-processor.service.ts) dispatches
current snapshot work to
[`GraphSnapshotExecutionService`](apps/server/src/modules/graph-snapshot/graph-snapshot-execution.service.ts).
It assembles the repository manifest, materializes the immutable graph, and publishes
its control-plane reference. This describes the hosted-cloud snapshot path;
customer on-prem graph storage uses Neo4j.

## Shared output and identity

[`ParsedRepo` / `OutputFormat`](packages/core/src/types/output.ts) is the contract
between extraction, summarization, graph storage, and consumers. Keep the complete
schema there rather than maintaining partial copies in root docs. It includes code
nodes, entrypoints, entities, calls/imports/DB operations/external calls, and optional
frontend/SDK information. Functions and methods share `functions[]`; class method
references use their IDs.

[`StableIdGenerator`](packages/core/src/id-generator.ts) is the single ID authority:

- Stable node IDs follow `{repoHash}:{type}:{path}:{name}`, with kind-specific forms
  for files, entrypoints, and edges.
- Versioned IDs add the content checksum: `{stableId}@{checksum}`.
- `repoHash` derives from the canonical repository key; callers must not substitute
  a machine-specific path. Formula/input changes require a migration or approved cutover.

The workspace linker in `packages/core/src/cross-repo/` resolves external calls to
entrypoints and SDK symbols. An optional project `mapper.json` supplies overrides
within that same pass. See [the mapper guide](README.md#cross-service-mapper);
do not add a second resolution engine alongside it.

## Graph tools

Graph tools expose discovery, explanation, impact, and cross-repo navigation. Exact
names and schemas live in `packages/mcp/src/server.ts` and the shared tool definitions;
the [cloud MCP](#cloud-mcp) adds workspace authority. `run_cypher_query` is backend-gated,
`semantic_search` is optional/local, and tool sets depend on the connected surface.

## Distribution and CI

The agent runner is its own image, deployed by the same chart as the server
(`charts/coredoc`). `action.yml` runs the CLI headlessly: the
default channel downloads a CLI bundle and runtime sidecar; an explicit `image`
input selects Docker. CI can use a checked-in profile or fetch the workspace profile,
parse, optionally summarize, and publish. The caller chooses the branch/trigger;
there is no universal “merge to master” requirement. See [CI setup](ci/README.md).

The `coredoc-workflows` plugin is external OSS. This repo owns `plugins/coredoc`
and only the pinned capture-contract subset in `vendor/coredoc-workflows-runtime/`.
