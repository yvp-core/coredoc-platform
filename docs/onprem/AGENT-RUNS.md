# Coredoc On-Prem — Cloud Agent Runs (Agent Runner)

Cloud agent runs turn a Jira issue into draft pull requests. A person labels an
issue (or starts a run from the **Agent runs** page). An agent reads the issue
description as the PRD, proposes a scope and a spec, and waits for a person to
accept them. It then implements the change on `coredoc/<ISSUE-KEY>` branches
and opens one draft pull request per repository. Nothing is merged: people
review and merge. A workflow can also start from a form in place of an issue
(§3.2); a run that starts without an issue works on `coredoc/run-<id>`
branches.

The feature is optional and off by default. It adds one component to the
install: the **agent runner**, a separate Deployment in the same chart that
runs Claude Code against your repositories. This guide covers what to prepare,
how to install the runner, and what it changes about your egress and risk.

- Main install: [INSTALL.md](INSTALL.md)
- Upgrades: [UPGRADE.md](UPGRADE.md) and [§9](#9-upgrades) below
- Sizing: [SIZING.md](SIZING.md) and [§10](#10-sizing) below

> **File contents are sent to the model API.** Your repositories and clones stay
> in your infrastructure, but whatever the agent reads into its context (source
> files, test output, dependency manifests, the issue text) is sent to the model
> API you configure: the Anthropic API, or your own gateway in front of it.

---

## 1. How it fits together

| Component | Does | Holds |
|---|---|---|
| **coredoc-server** | Run state, the Jira trigger and the Jira comments, scope acceptance, run pages, verifying reported pull requests. **Calls no LLM.** | Its existing secrets. The GitHub connector token stays read-only. |
| **agent runner** | Claims one turn at a time over outbound HTTPS, clones the run's repositories, runs Claude Code with the `coredoc-workflows` plugin (or the plugins its manifest names, §3.1), pushes `coredoc/**` branches and opens draft pull requests as the bot account. | Only its own Secret: the model key, the bot's GitHub token and the runner token. None of the server's database, storage, Neo4j, encryption, OAuth or license configuration. |

The runner needs no inbound connections. It reaches the Coredoc API (by default
the in-cluster server Service) and the hosts in [§7](#7-egress). One runner
Deployment serves one workspace; install another release for another workspace.

## 2. Prerequisites

Work through this list before you enable anything. Settings show each unmet
server-side condition with its reason (§6).

| # | Prerequisite | Where |
|---|---|---|
| 1 | A dedicated Anthropic API key with a provider-side spend limit | §2.1 |
| 2 | A real object-storage endpoint and `SERVER_ENCRYPTION_KEY` on the server | §2.2 |
| 3 | Delivery analytics with an active Jira connector, its project keys and its user's permissions | §2.3 |
| 4 | An active GitHub connector (on GitHub Enterprise Server, listing the agent-run repositories) | §2.4 |
| 5 | A bot account: Write role, organisation member | §2.5 |
| 6 | The bot's token, with the right permissions and never `workflow` | §2.6 |
| 7 | Branch rulesets: default branch (with latest-push approval), run branches, tags | §2.7 |
| 8 | CI secret handling for `coredoc/**` branches | §2.8 |
| 9 | A derived runner image with your toolchains | §3 |
| 10 | A runner token and the runner Secret | §4 |

Rows 4 to 8 serve repositories and pull requests. A workflow whose manifest
says `repositories: "none"` (§3.1) needs none of them: it starts, and its turns
run, in a workspace without a GitHub connector, and a runner whose manifest has
only such workflows starts without `COREDOC_GITHUB_TOKEN` and checks no bot
account. A workflow that uses repositories is refused there, and the refusal
names GitHub; its queued runs wait while the others start. Rows 1 and 2 apply
to every workflow. So does row 3, unless the workflow's manifest says
`issue: false` (§3.2): a run that starts from an input otherwise still attaches
a Jira issue before it proposes or submits. A workflow with `issue: false`
starts, and its runs end, in a workspace without Delivery analytics and without
a Jira connector; a workflow that needs its issue is refused there, and the
refusal names Jira, while its queued runs wait and the others start. The Jira
triggers (§6) need row 3 whatever the workflow.

### 2.1 A dedicated model API key

Create an Anthropic API key used by nothing else, and set a **spend limit on it
at the provider**. Coredoc's per-run budget (25 USD by default, in settings) is
an estimate the runner reports itself; it limits honest runs, not a
compromised one. The agent can read the key from its own environment, so the
provider-side limit is what bounds spend.

Where the provider allows it, turn off server-side tools (web fetch, web
search, code execution) for the key's organisation, or route the runner
through your gateway (`agentRunner.modelBaseUrl`) and enforce it there. See
[§11](#11-limitations-and-risks).

### 2.2 Server: object storage and encryption key

- `storage.endpoint` must be a real S3-compatible endpoint, not the
  container-local fallback: agent state archives must survive across server
  replicas and restarts.
- `SERVER_ENCRYPTION_KEY` must be set in the auth Secret (INSTALL.md §5). The
  Jira connector's credentials are stored encrypted with it.

### 2.3 Jira connector

Agent runs use the Delivery analytics Jira connector (Jira Cloud only), so
Delivery analytics must be enabled for the workspace.

- Add the connector under **Settings → Delivery** with the **project keys**
  agent runs may start from. The trigger searches only those projects, and a
  run whose issue leaves them fails.
- The connector's Jira user needs, in each of those projects:
  **Browse projects**, **Add comments** and **Transition issues**. Coredoc
  comments on the issue when a run is done or fails, and moves it to the
  optional started, done, failed and cancelled statuses from settings. The
  choices are the statuses Delivery analytics has already seen on the
  connector.
- The server reaches the Jira site directly (§7).

### 2.4 GitHub connector

The workspace's GitHub connector (also under **Settings → Delivery**) maps each
repository to its GitHub host, gives the runner its clone URL, and lets the
server verify the pull requests the runner reports. Its token stays read-only;
the runner writes with the bot's own token.

- Every repository an agent may touch must be registered in the workspace with
  its git remote and resolve to exactly one active GitHub connector. Settings
  list each repository with its eligibility and the reason when it is not.
- A repository does not have to be parsed to be registered: a workspace admin
  can connect it on the web app's **Repositories** page with its name and git
  URL, and agent runs and intent keys work from that. Code anchors and graph
  tools need a parse and `coredoc push`; for that push to attach to the same
  repository, connect it under the name the CLI config uses (or its
  `repos[].key`, in the form's optional **Key**).
- **On GitHub Enterprise Server**, list the agent-run repositories in the
  connector's **Repositories** field (`owner/name`), and set the connector's
  host to `https://<ghes-host>/api/v3`.

### 2.5 The bot account

Create a dedicated machine account for the agent:

- a **member of the organisation**, not an outside collaborator;
- with the **Write** role on the agent-run repositories, and nothing higher.

The runner refuses to work while the bot is an admin or maintainer of any
repository it can see: at start-up it claims nothing and settings show
*Start-up check failed* with the reason (§6).

Commits are authored as `agentRunner.gitAuthor.name` and
`agentRunner.gitAuthor.email`; use the bot account's no-reply address.

### 2.6 The bot token

Use **one** of these, and never grant `workflow`:

- **A fine-grained token** (preferred), limited to the agent-run repositories,
  with **Contents: read and write**, **Pull requests: read and write** and
  **Metadata: read**. No Workflows and no Administration. Approve it where your
  organisation requires approval of fine-grained tokens. Add **Checks: read**
  and **Actions: read** for the agent to see the checks of its pull requests
  and the end of a failed job's log; without them it sees review comments
  only.
- **A classic token with `repo` and `read:packages`**, only when the
  repositories install packages from **GitHub Packages**, whose npm registry
  accepts no fine-grained token. The bot account's repository access then
  bounds what the token reaches.

Without the Workflows permission GitHub refuses pushes that change workflow
files. The runner withholds such changes from its commits and offers their
diff to a person on the run page instead. A workflow's `writePaths` (§3.2)
withhold every change outside them the same way, without a diff.

The token lives only in the runner Secret. Coredoc never stores it.

### 2.7 Branch rules

Contents write lets a token push and merge through the API, so your GitHub
rules, not the runner, keep agent code out of protected branches. Set these up
with rulesets (or classic branch protection where noted) on every agent-run
repository, with the bot account **not** on any bypass list:

1. **Default branch** (required):
   - require a pull request with at least one approval;
   - require **approval of the most recent reviewable push**, so the bot cannot
     push after the approval and merge;
   - block deletions and force pushes.
2. **Merge gate** (recommended): a *Restrict updates* rule on the default
   branch whose bypass list is the teams that merge, or classic "Restrict who
   can push to matching branches" without the bot.
3. **Run branches** (recommended): a branch ruleset targeting all branches
   **except** `coredoc/**` that restricts creations, updates and deletions,
   with your developers' team (not the bot) on the bypass list. The bot can
   then write only to run branches.
4. **Tags** (required wherever a tag starts a release workflow; recommended
   everywhere): a tag ruleset targeting all tags that restricts creations,
   updates and deletions to people. Branch rulesets do not cover tags, and a
   Write-role token can otherwise push a tag that starts a release workflow
   with its secrets.

### 2.8 CI on agent branches

Every push to `coredoc/**` and every draft pull request runs your existing
push and pull-request workflows on agent-written code, on your CI runners,
with the secrets those workflows receive. Same-repository pull requests get
secrets that pull requests from forks do not. Before enabling agent runs:

- keep sensitive secrets in **environments** with required reviewers, or with
  deployment-branch rules limited to protected branches;
- make the default workflow token **read-only** (repository or organisation
  setting *Workflow permissions: read repository contents and packages*);
- exclude `coredoc/**` from workflows that use sensitive secrets or
  self-hosted runners, for example:

  ```yaml
  on:
    push:
      branches-ignore: ['coredoc/**']
  jobs:
    deploy:
      if: ${{ !startsWith(github.head_ref || github.ref_name, 'coredoc/') }}
  ```

- **keep pull-request test workflows running** on `coredoc/**`, without
  sensitive secrets. The runner pod has no Docker, so repositories whose tests
  need `docker compose` (databases, caches) are reported as "not built or
  tested in the runner"; their tests run only in your CI on the draft pull
  request.

## 3. Build the derived runner image

The published image `ghcr.io/yvp-core/coredoc-agent-runner:<version>` holds
Node, the runner, the pinned Agent SDK (which bundles Claude Code), the pinned
`coredoc-workflows` plugin, git, yarn 1 and an init process. It is
**linux/amd64 (glibc) only**, non-root (uid 10001) and runs with a read-only
root filesystem. It does not hold your repositories' toolchains.

Derive your own image that adds them, starting from
[`apps/agent-runner/derived-image.example.Dockerfile`](../../apps/agent-runner/derived-image.example.Dockerfile):

```bash
docker buildx build --platform linux/amd64 \
  --build-arg RUNNER_IMAGE=registry.example.com/coredoc/coredoc-agent-runner:<version> \
  --build-arg NODE_VERSIONS="20 22" --build-arg EXTRA_TOOLS="go@1.26" \
  -f derived-image.example.Dockerfile \
  -t registry.example.com/coredoc/agent-runner-derived:<version> .
```

The example's header lists the constraints: tools must work from `PATH` alone
(Claude Code gets an explicit environment with a fresh per-turn `HOME`), and
everything is installed at build time because the root filesystem is
read-only. Verify the base image like the server's (INSTALL.md §3.1) before you
build on it. Rebuild the derived image from **every** runner release (§9).

### 3.1 Runner manifest (optional)

A derived image can carry a manifest at `/etc/coredoc/agent-runner.json` (or the
path in `COREDOC_RUNNER_MANIFEST`). Without one, the runner behaves as above.
With one, its keys override the defaults:

```json
{
  "version": 1,
  "plugins": [{ "path": "/opt/acme/plugins/acme-agent-run" }],
  "tools": { "jira": ["read"] },
  "phases": {
    "scope": { "model": "claude-opus-5-5", "entrySkill": "acme-agent-run:scope" },
    "implement": { "model": "claude-sonnet-5-5", "entrySkill": "acme-agent-run:implement" }
  }
}
```

| Key | Effect |
|---|---|
| `plugins` | Replaces the plugins loaded into the agent session. Copy them into the image read-only. A list without `coredoc-workflows` needs an `entrySkill` for both phases. The secret scan never depends on this list: it runs the plugin at `COREDOC_WORKFLOWS_PLUGIN_PATH` (§8). |
| `phases.<scope\|implement>.model` | The model for that phase; it wins over the workspace's model setting. |
| `phases.<scope\|implement>.effort` | The reasoning effort for that phase's session: `low`, `medium`, `high`, `xhigh` or `max`. Without it the session uses Claude Code's default for the model; a level the model does not support is lowered by Claude Code. Subagents keep the effort their own definition names. |
| `phases.<scope\|implement>.entrySkill` | `<plugin>:<skill>`. The agent is told to start with it, and `propose_scope` / `submit_result` are refused until the session has invoked it. The skill owns the phase's method: the prompt then carries only the run's facts, the fixed rules, the questions policy and the run-control tools, without the default `coredoc-workflows` steps and without the default intent read (`get_intent_context` for `jira:<KEY>`), which the scope skill then makes itself. Ship a server that supports this before a runner image whose manifest leaves `coredoc-workflows` out. Whether and what the agent asks people is the skill's to decide; where questions go is the workspace's questions policy for that phase. |
| `tools.jira` | `["read"]` gives the agent `jira_get_issue` and `jira_search` over the workspace Jira connector, confined to its projects. `jira_get_issue` takes two optional switches: `children: false` lists an epic's child issues by key, type, status and summary, without their descriptions, and `comments: true` adds the issue's comments (author's display name, creation date, text), oldest first: the newest 50 and at most 50,000 characters of comment text, with a note in the heading when comments were left out. Leaving it out hides the tools from the agent but is not an access boundary: every scope and implement turn token may read those projects, the same issues the run already reads as its PRD. With `["read", "write"]` the final phase of a workflow also gets `jira_update_issue`, which updates the description and adds labels on the issue the run started from or on one of its direct child issues, and `jira_create_child_issue`, which creates an issue under it (a story under an epic). No other existing issue is written. The one write outside the run's issue is `jira_create_issue`, which only the first phase of a run started from an input may call, before that run has an issue (§3.2). `write` is granted only together with `read`. |
| `tools.intent` | Every run reads product intent and may propose candidates in its last phase, except a run of a workflow with `issue: false` (§3.2), which proposes none; this key adds to that. `["read", "write"]` is for a workflow that keeps product rules in line with a document (a PRD writer, a release review): its sessions may propose candidates in every phase, and a proposal may list **review decisions** on product intent (`intentReview` of `propose_scope`: the authorizing source and the accept, reject and replace decisions, each with the version it was formed against). No run makes those decisions and no turn token can: they are made by the person who accepts the proposal, in their own session and under their name, at that moment. The person approves what the proposal page shows, and the run wrote the rest of that page, so the server does not take the rules' wording from the run: when the proposal is made it reads each named rule itself, refuses a decision on a rule that does not exist or is at another version, and the page shows each rule as recorded (its statement, the lines under it, its rationale, its details and the conditions it applies under) beside the run's reason and the authorizing source. After the acceptance the page marks each decision as made or not made; a rule that changed after the proposal showed it has moved, so its decision is refused alone, and the others are made. A proposal that lists decisions is never accepted automatically, and a member whose access does not allow reviewing intent cannot accept it. A rule of a restricted intent domain is treated as on every intent page: a member the domain is withheld from sees its id and version without the wording, and cannot accept a proposal that decides it. The decisions and the acceptance are made under the run's lock, so the proposal cannot be sent back or the run cancelled between them. A proposal of such a workflow may also name **rules to deliver** (`intentDelivery: { itemIds }` of `propose_scope`); a rule that does not exist is refused when the proposal is made. Accepting the proposal records one delivery of them, after its review decisions and as the same person: only the rules that are accepted at that moment and not yet in effect, with no check of pull requests or deployments. The page lists the rules and, after the acceptance, marks each as recorded or skipped. A delivery the intent ledger refuses leaves a warning on the run and the acceptance stands; accepting again never records it twice. A proposal that names rules to deliver is never accepted automatically, and needs the same access as one that lists decisions. |
| `tools.google` | `["read"]` or `["read", "write"]` gives the workflow's sessions the Google Docs, Drive and Sheets tools (`read_doc`, `update_doc`, `search_files`, `get_file_metadata`, `read_file_content`, `create_file`, `store_file`, `trash_file`, `get_spreadsheet`, `get_values`, `append_values`, `update_values`) over one shared drive and the files people share with the service account. Documents are changed only through suggestions. Needs the server variables in §3.3. |

A manifest that does not parse, a plugin that does not load, or an entry skill
Claude Code does not list is a start-up problem (§6): the runner claims nothing
until it is fixed. Settings show the manifest the runner reported with its
versions.

### 3.2 Workflows (manifest version 2)

A version 1 manifest, and no manifest, give the workspace one workflow,
`default`: scope, a person's acceptance, implement, pull requests. A version 2
manifest declares the workflows itself, and a person starting a run picks one:

```json
{
  "version": 2,
  "workflows": {
    "default": {
      "title": "Story to pull request",
      "repositories": "write",
      "delivery": "pull-request",
      "plugins": [{ "path": "/opt/acme/plugins/acme-agent-run" }],
      "tools": { "jira": ["read", "write"], "google": ["read", "write"] },
      "phases": [
        { "id": "scope", "gate": "acceptance", "entrySkill": "acme-agent-run:scope" },
        { "id": "implement", "gate": "none", "entrySkill": "acme-agent-run:implement" }
      ]
    },
    "document-review": {
      "title": "Document review",
      "repositories": "none",
      "delivery": "none",
      "plugins": [{ "path": "/opt/acme/plugins/acme-review" }],
      "phases": [
        { "id": "review", "gate": "acceptance", "entrySkill": "acme-review:review" },
        { "id": "record", "gate": "none", "entrySkill": "acme-review:record", "model": "claude-sonnet-5-5" }
      ]
    }
  }
}
```

| Key | Effect |
|---|---|
| workflow id | Lowercase letters, digits and hyphens, at most 32 characters. The Jira trigger label starts the workflow named `default`; a manifest without one leaves the label without effect. |
| `title` | Shown where a person picks the workflow. |
| `repositories` | `write`: the run clones repositories and pushes `coredoc/**` branches. `none`: nothing is cloned and the agent gets no repository tools. |
| `delivery` | `pull-request`: draft pull requests after the last phase; needs `repositories: write`. `none`: the run ends with its result on the run page and the done comment in Jira (no comment for a run without an issue, see `issue`). |
| `plugins`, `tools` | As in §3.1, for this workflow's sessions only. |
| `allowTools` | Optional, version 2 only. Claude Code's web tools are refused in every session unless the workflow names them here: `"allowTools": ["WebFetch"]`, `["WebSearch"]` or both. `WebFetch` reads a page from the runner pod, so the hosts it may reach are the runner's egress (§7); `WebSearch` runs at the model provider. No other tool can be named, and a workflow without the key keeps both refused. A page is text nobody in your deployment wrote: allow these only in a workflow whose skills treat it as data, and weigh it against what the same workflow may write (§11). |
| `mcpServers` | Optional. MCP servers you run yourself, given to this workflow's sessions beside the platform's: up to ten, as `"<name>": { "url": "https://…", "headers": { … } }` over HTTP. This is how a workflow gets tools the platform does not ship, without a platform change: the server holds the credentials of the system behind it and decides what a run may do there. A header value is literal, or `env:<VARIABLE>` for a key of the runner Secret, which is read at start-up and masked in what the runner reports; an unset variable is a start-up problem. The runner adds `X-Coredoc-Run-Id`, `X-Coredoc-Workflow`, `X-Coredoc-Phase` and `X-Coredoc-Issue` to every request, so the server knows which run is calling; a manifest cannot set `X-Coredoc-*` headers itself. A name is lowercase letters, digits, `-` and `_`, cannot contain `coredoc` or be `agent_run`, and can be `jira` or `google` only in a workflow that does not grant that tool family. Add the server's host to the runner's egress (§7). A server can instead be a program in the runner image, which Claude Code starts for each session and speaks to over stdio: `"<name>": { "command": "…", "args": [ … ], "env": { … } }`, with `env:<VARIABLE>` values read and masked like header values. Install it at build time (§3) and name it by absolute path: a launcher such as `npx` is refused, and the program is started from `/`, not from the repository checkout. It gets no `X-Coredoc-*` values, its credentials sit in the runner pod beside the agent, and the hosts it calls belong in the runner's egress. |
| `input` | Optional. What a run of the workflow takes at start in place of a Jira issue: `"input": { "fields": [ … ] }` with one to eight fields, each `{ "name", "type", "label", "required" }`. `name` starts with a lowercase letter, holds letters and digits only, is at most 32 characters and is unique in the workflow; `type` is `url`, `text`, `longtext` or `select`; `label` is what the start form calls the field, one line of at most 80 characters; `required` is `true` when left out. A `select` also needs `"options"`, 2 to 50 different one-line strings of at most 80 characters each, and no other type takes them. One field, of type `text`, may have `"title": true`: its value names the run. Any other key is refused. A workflow with an input may use repositories and deliver pull requests like any other. See *Starting a run from an input* below. |
| `prd` | Optional, only `false`. The run's input is its only task source, also after an issue is attached and in every later phase: the runner writes `INPUT.md` and no `PRD.md`, and no prompt names a PRD. Use it for a workflow whose issue holds the results of earlier work rather than the task. Needs an `input`: a manifest that sets it on a workflow without one does not parse, and a start, or a re-run, that names an issue without an input is refused. The server still reads the issue every turn, for the same checks and for a key that changed, without the text of an epic's children, and sends no PRD. A run that has no input, because it was started from an issue before its workflow set `prd: false`, keeps working from the PRD until it ends: the server sends it the PRD and the runner writes `PRD.md` and names it in the prompts, as for a workflow without the key. |
| `issue` | Optional, only `false`. A run of the workflow needs no Jira issue, neither to start nor to end: `propose_scope` and `submit_result` are accepted without one, the prompts do not ask for one, and the workflow starts in a workspace without a Jira connector (§2). A run that ends without an issue is `done` as soon as its result is recorded, or with `delivery: "pull-request"` as soon as its pull requests are, and nothing is written to Jira for it. `attach_issue` stays available: a run that attached an issue ends as a run of that issue, with the done comment and the status change, and attaching needs the Jira connector. Needs an `input`: a manifest that sets it on a workflow without one does not parse. Nor does one that also grants `tools.intent` `["read", "write"]`: product intent is sourced at an issue, so a run of such a workflow reads intent and proposes none, in any phase, also after it attached an issue. |
| `browser` | Optional, only `true`. The image this manifest ships in has a headless browser, and the agent may use it: the rule that otherwise tells every session the machine has no browser and forbids browser tests is replaced by one that allows it. The platform installs no browser and names no browser tool; see *A browser in the image* below. |
| `writePaths` | Optional; needs `repositories: write`. The only paths the runner pushes changes under, in every repository of a run: `"writePaths": ["e2e", "docs/qa"]`, one to sixteen entries. An entry is a file or directory relative to the repository root, at most 200 characters, with `/` between its parts; a leading `/`, an empty part, a `.` or `..` part, a backslash or a NUL is refused, and a trailing `/` is dropped. A path is allowed when it is an entry or lies under one, so `e2e` allows `e2e/login.spec.ts` and not `e2e-old/login.spec.ts`. A new, changed or deleted file anywhere else is withheld from the commit and listed on the run with the other withheld paths (the first 500 of a repository), and the session is told the paths at its start. Workflow files and credential-like files stay withheld inside an allowed path too. The session is told not to commit; if it did, and any commit that would be pushed changes a path outside the list (also one that a later commit removes again, since it would stay in the branch's history), nothing is pushed in any repository of the run and the session is resumed once to undo it, as after a secret-scan block; left in place, the run fails with `secret_scan_blocked`, naming the paths. Use it for a workflow whose sessions read text nobody in your deployment wrote (a page in a browser, `allowTools`) and write to a repository: without it only the skill's wording narrows what such a session may change. It limits what is pushed, not what the session does in the pod. |
| `questionBatches` | Optional, `true` or `false`; needs `repositories: none`. The workflow's sessions get the run-control tool `ask_questions`, which asks a whole round of questions as one request: `{ "path": "<absolute path>", "label": "Round 2" }`. The path names a file in the run's working or state directory (not `$TMPDIR`, which is emptied when the turn ends) holding a JSON array of 1 to 500 questions, each in the shape AskUserQuestion takes (`question`, `header`, two to four `options` with a `label` and a `description`, optionally `multiSelect`), 512 KiB together at most and no two with the same text; `label` is an optional one-line heading of at most 64 characters, without control, line-separator or invisible formatting characters, shown on the run page and the consultant's page. Under the pause policy the request ends the turn, people answer it question by question, and the session resumes with the answers alone: a first line naming the count and the label, one line `<n>. <answer>` per question in the order of the file, then `Continue where you stopped.` A late model error after the request is recorded does not fail or repeat the turn. When the run is stopped (cancelled, failed or past its waiting limit) with only some answers saved, the turn that continues it carries those answers once, numbered the same way, an unanswered question keeping its bare number. While a request of more than one question waits, a member who may both start the workflow and answer its runs' questions can hand the run the answers saved so far, with **Save the answers so far** beside the request on the run page (`POST /api/v1/workspaces/<workspace-id>/cloud-agent-runs/<run-id>/questions/<request-id>/save-in-part`); it needs at least one saved answer. The request closes as answered, the questions nobody answered stay without an answer in it and are open on neither page, and the session resumes with `The answers of <label> were saved before all its questions were answered. These are the answers saved so far to its <N> questions, in the order of the file:` (without a label: `The answers were saved before all the questions were answered. These are the answers saved so far to the <N> questions, in the order of the file:`), the same numbered lines with a bare number for each unanswered question, then `A number with nothing after it has no answer yet.` and `Continue where you stopped.` The agent asks what it still needs again, as a new request. An answer saved at the same moment is either among those handed over or refused (`QUESTION_ALREADY_ANSWERED`). When the run stops before the turn that carries a request's answers has finished, whether all of them or those saved so far, the turn that continues the run carries them, in the same words, after the continuation's own text. A turn that was stopped part-way stored nothing of its session, so the answers it was given are carried again; answers a finished turn has carried are not repeated. Under the assume policy the tool answers at once, with the policy's one sentence for all the questions. AskUserQuestion keeps its four questions a call in every workflow, and a subagent cannot call the tool. A request of more than four questions shows its progress and an "Unanswered only" filter on both pages. The page of a run that asked such a request offers **Download questions and answers**: a CSV file with one row for each question of every clarification of the run: its number in its request, the request's label and when it was asked, who the question is for, its topic, text and options, its state (`answered`, `answered automatically` under the assume policy, `open` while its request waits, `not answered` once its request was closed without it), the answer, and when and by whom it was saved. A cell that a spreadsheet program could run as a formula starts with an apostrophe. |
| `acceptance` | Optional, `"required"` or `"automatic"`: whether a run of this workflow waits for a person at its proposals, in place of the workspace's scope acceptance setting (§6). `"automatic"` accepts a proposal as soon as it is made, under the same conditions as the setting: every repository it names passes the checks, it holds no candidates and it lists no review decisions on intent; otherwise the run waits. Questions are not part of it: they follow the questions policy. Absent, the workflow follows the setting. A start through the API that names a policy keeps that policy, a re-run keeps its run's, and a run started from a Jira status always waits for a person. Needs a phase with gate `acceptance`. |
| `phases` | One to eight, run in order, each in its own Claude Code session. Every phase needs an `entrySkill`; `model` and `effort` are optional, as in §3.1. A phase that names a `model` may name a `fallback` for it (see *A fallback model for a phase* below). A phase with gate `acceptance` ends with `propose_scope` and waits for a person to accept or send it back (or is accepted automatically under that policy). The last phase has gate `none` and ends with `submit_result`; every earlier phase has gate `acceptance`. A workflow with `delivery: none` may instead end on a phase with gate `acceptance`: accepting its proposal ends the run as done, with the proposal as its result (see *Planning an epic* below). Phase ids are at most 16 characters; `delivery` is reserved. A phase may limit what it calls on the workflow's own servers with `mcpTools`: `"mcpTools": { "<server>": ["<tool>", …] }` names the only tools of that `mcpServers` entry the phase's session, and its subagents, may call; every other tool of that server is refused there, an empty list refuses them all, and a server the phase does not name is not limited. Use it on every phase before the last when a server can write: such a phase reads text people wrote, and without the list only the entry skill's wording keeps it from writing before a person accepted the proposal. It is a list of what is allowed, so a tool the server adds later is refused until you name it. It limits tool calls, not the pod: a stdio server's credentials stay within reach of the agent's shell. |
| `labels` | Optional. The words the run page uses for what the workflow produces: `"labels": { "proposal": "…", "candidates": "…", "result": "…" }`, each optional and plain text on one line. `proposal`, at most 40 characters, names what a phase with gate `acceptance` proposes, in place of "Spec"; `candidates`, at most 80, is the heading over a proposal's candidates; `result`, at most 40, names the document a result hands in, in place of "Result" (see *The result file* below). An absent or empty label keeps the default wording. Any other key is refused. |

The server learns a workspace's workflows from what its runner tokens report,
so a new workflow appears after the first claim of a runner whose image has it.
Until a runner has reported, the workspace has `default` only. With runners
scaled to zero, start one runner once after rolling out an image with a new
workflow: nothing is queued for a workflow the server has not heard of yet.
A runner is handed only turns of workflows in its own manifest. Two runner
tokens that report different definitions under one id make that workflow
unstartable until every runner runs one image.

A run keeps the workflow definition it started with. Rolling out an image that
renames or removes a phase of a workflow fails that workflow's open runs on
their next turn (`workflow_mismatch`); finish or cancel them first.

In agent run settings an admin sets who may start each workflow: every member,
admins only, or named members. A named list admits exactly those members.
Answering questions, accepting and cancelling stay open to every member.
Continuing a run follows the start rule. Handing a run the answers saved so far
on an open round of questions (`questionBatches` below) takes both the start
rule and the rule on who answers (§6).

A run starts from a Jira issue, whichever workflow it runs, unless the workflow
declares an `input` (below). A workflow with repositories gets them from its
accepted proposal, so one with a single phase starts with none and its agent
asks for each with `request_repo`.

#### The result file

The last phase of any workflow can hand in a document with its result: a PRD,
a report, a review. The prompt names the file, `RESULT.md` in the session's
working directory, beside `PRD.md` or `INPUT.md`, and an entry skill that
produces such a document writes it there as markdown before it calls
`submit_result`.

- `submit_result` reads the file itself and takes no document as an argument.
  Its optional `documentTitle` names the document; left out, the run's title
  does.
- No file, or an empty one, is a result without a document. A phase that only
  changes code needs none.
- The document is kept as a version of the run, beside its proposals, and the
  run page shows it under the workflow's `labels.result`, or as "Result"
  without one. A file over 256 KiB is refused with its size, and the agent
  shortens it.
- A continued run can hand in another document; each is its own version. The
  run detail lists them without their text, and
  `GET /api/v1/workspaces/<workspace-id>/cloud-agent-runs/<run-id>/result-documents`
  returns them with it, oldest first, as `versions` (each with `version`,
  `phase`, `title`, `submittedAt` and `markdown`), to anyone who can open the
  run.
- A session that paused (a question, a limit, a repository request) resumes
  with the file as it left it. Once a result is submitted the copy is gone: a
  continued run writes its document again. A turn that fails after its submit
  recorded no result, so its file is kept for the continued run.
- A question asked while the file exists carries its content: the person
  answering reads the document as a draft beside the question (§6). A file
  over 256 KiB is left out and the question is asked without it. The draft is
  not the result: the document handed in with `submit_result` is kept as its
  own version.
- The runner's own secrets are masked in the document, as in everything else it
  reports.
- The document can show images, for instance the screenshots of a workflow
  with a browser. It names each as `![alt](path)`, by a path relative to
  `RESULT.md` and inside its directory; the runner hands those files in with
  the result, and the run page shows them in the document. An image is a PNG,
  a JPEG or a WebP by its content, whatever its name, of at most 2 MiB, and a
  document shows at most 20. A file that is missing, outside the directory
  (by its path or through a link), of another type or over a limit refuses
  `submit_result` with the reason, and the agent fixes the document. An image
  at a URL or an absolute path, a reference-style image and an HTML `<img>`
  are not handed in: the run page names them as text and fetches nothing.
- Images are kept with their document, in object storage under the run, and
  anyone who can open the run's documents can open them. **They are stored as
  they are: secret masking covers text only**, so a screenshot of a page that
  shows a credential keeps it. The markdown download and the document a
  question carries have no images.
- A paused session keeps `RESULT.md` whatever its size, and its image files
  with the other files of the working directory (below).

#### What a session keeps between turns

A turn ends at every question, limit and repository request, and the scratch
volume is wiped after every turn. The next turn of the run gets back:

- the session itself (Claude Code's transcripts, its subagents' included) and
  the plugin's state;
- the files the agent wrote in the session's working directory, at the same
  paths: notes, plans, downloaded sources, intermediate files. A turn that
  failed keeps them too.

Not kept: repository clones and any other git checkout (the run branch has the
pushed work; the rest is cloned again), `node_modules` directories, symbolic
links and other special files, `$TMPDIR` and the home directory, and whatever
ran in the background. The files the runner writes (`PRD.md`, `INPUT.md`, the
specification, the documents of a change) are written fresh each turn.

The kept files have a budget: 16 MiB a file, 64 MiB and 2,000 files in all.
What does not fit is left out, largest first, and the run goes on: the next
turn's prompt names the files that are gone (the 50 largest, and how many
more), so the agent fetches or produces them again. A file the runner cannot
read is left out the same way, and the runner's log names it. Every phase's
session is told this rule. The files travel in the state
archive and give way before its 128 MiB limit fails a turn, which stays a
limit on the session's own state. Like the rest of the archive they are stored
unmasked and deleted 30 days after the run ends (§11).

A turn that is killed (out of memory, a lost node) keeps nothing of its own:
the files are saved when a turn ends, so it runs again with the files of the
turn before it.

#### Starting a run from an input

```json
"from-link": {
  "title": "Link to proposal",
  "repositories": "none",
  "delivery": "none",
  "tools": { "jira": ["read", "write"] },
  "input": {
    "fields": [
      { "name": "link", "type": "url", "label": "Source link" },
      { "name": "comment", "type": "text", "label": "Comment", "required": false }
    ]
  },
  "phases": [
    { "id": "draft", "gate": "acceptance", "entrySkill": "acme-review:draft" },
    { "id": "record", "gate": "none", "entrySkill": "acme-review:record" }
  ]
}
```

For such a workflow the start form shows the declared fields in place of the
issue, and the API takes them as `input`, an object of text values by field
name. A value is trimmed and an empty one counts as left out. A `url` is an
`http` or `https` address of at most 2048 characters, a `text` at most 2000
characters; neither may hold a line break or another control character. A
`select` is one of the field's `options`, which the form offers as a list. A
`longtext` is at most 20,000 characters and may hold line breaks, but no other
control character (a tab is one). A missing required field, a value that breaks
these limits and a field the workflow does not declare each refuse the start. A
start may name an issue as well: the issue is then attached from the start and
the input is kept beside it. A workflow without `input` refuses an input and
needs its issue, as before.

```json
"input": {
  "fields": [
    { "name": "version", "type": "text", "label": "Version", "title": true },
    { "name": "channel", "type": "select", "label": "Channel", "options": ["stable", "beta"] },
    { "name": "highlights", "type": "longtext", "label": "Highlights", "required": false }
  ]
}
```

When the field marked `"title": true` has a value, the run starts under it as
its title, cut to 255 characters, and the start form shows no separate title
field for the workflow. A `displayTitle` sent to the API beside it wins. The
agent's `set_run_title` then keeps that title, as it keeps any title a person
gave.

Until the run has an issue:

- The agent gets the values as `INPUT.md`, and in its prompt, marked as data
  that a person typed, in place of the PRD. A `longtext` value is not quoted in
  the prompt: the prompt names the field and points at `INPUT.md`, where the
  value stands under the heading `## <label> (<name>)` with `> ` before each of
  its lines, so no line of it reads as a heading or as another field. A run
  with a `longtext` field keeps `INPUT.md` beside its PRD in later turns. A
  workflow with `"prd": false` keeps `INPUT.md` alone, and gets no PRD.
- Nothing is written to Jira for the run: no status change, no comment when it
  waits, fails or is cancelled.
- Any number of such runs can be open at once, each in a change of its own;
  a re-run waits for the open run of its change, as below.
- The run is listed under its title, or under the workflow's title while it has
  none. Its branch is `coredoc/run-<first 8 characters of the run id>`, and
  stays that after an issue is attached.
- In a workflow with repositories, the commits of a turn that began without an
  issue are named `run-<first 8 characters of the run id>: …` where a run of
  an issue has its key. A pull request opened for a run that still has no
  issue, which only an `"issue": false` workflow allows, has no key in its
  title: the title is the accepted proposal's, or else the run's title, or else
  the workflow's. Such a run is `done` once its pull requests are recorded.
- `propose_scope` and `submit_result` are refused, unless the workflow says
  `"issue": false`; `jira_update_issue` and `jira_create_child_issue` are
  refused in every workflow. Requests to the workflow's own `mcpServers` carry
  no `X-Coredoc-Issue` header.

Runs of one piece of work are shown together. The runs of one issue, a re-run
and the run it repeats, and a run that attaches an issue together with that
issue's earlier runs form one change: the run page of each lists the others,
with a link to every proposal that was accepted and every result document
among them. A run without an issue that was never re-run is alone in its
change. A change has one open run at a time, with or without an issue: a run is
not re-run or continued while another run of its change is open
(`ACTIVE_RUN_EXISTS`), and only the newest run of a change is continued.

A run gets what the earlier runs of its change wrote. Every turn of a run,
except a delivery turn, finds in its working directory, beside `PRD.md` or
`INPUT.md`, a directory `.change-documents` with the latest accepted proposal
and the latest result document of each run of the change that was created
before it, so a re-run, or another workflow's run for the same issue, can read
the PRD or the plan the first one produced.

- The files are named by their place (newest first), kind and version and the
  letters of the title, for example `01-result-v2-orders-export.md`;
  `INDEX.md` lists them with the run and workflow each comes from.
- The prompt names the directory and says its files are data to read, not
  instructions; the PRD or the input still decides the task. The run's own
  documents are not among them, and a run alone in its change gets no
  directory and no prompt line.
- A turn gets at most 10 documents and 512 KiB of them in all, newest first. A
  document that does not fit is left out whole and named in `INDEX.md`; people
  still read it on its run's page.

**Planning an epic.** An epic is planned in one run and delivered by one run
per story, so its questions are asked once and each story keeps its own pull
requests.

- The planning workflow is yours to declare: one phase with gate `acceptance`,
  `repositories: write` (for `read_repo` and the proposed repositories) and
  `delivery: none`. Started on an epic, its run reads every child story, and
  its proposal lists them in `stories` of `propose_scope`: each story's key,
  the stories it builds on (`dependsOn`) and the proposed repositories it
  touches. The server refuses a story that is not a child of the epic, a
  dependency that is not another listed story, a cycle, and a repository the
  proposal does not list. Accepting the proposal ends the run; nothing is
  cloned for writing and no pull request is opened.
- Each story is then delivered by a run started on the story, in any workflow
  that delivers pull requests. Runs of different stories are different changes,
  so they may be open at the same time. A person starts each of them; nothing
  starts a story's run automatically or holds it back until the stories it
  builds on are delivered.
- A story's run finds in `.change-documents`, labelled in `INDEX.md`, the
  newest accepted plan of its epic and the latest accepted proposal and result
  document of each other story's newest run that has one. The plan comes first under the
  caps above. The prompt tells the agent to keep to the plan's decisions.
  An epic without an accepted plan gives its stories none of this, and no
  branch of another story either: their runs are as they were before plans.
- Where a story must depart from the plan, its proposal says so in
  `epicDeviations` of `propose_scope`, with the stories that affects. The
  reviewer sees the departures before accepting, later runs of the epic read
  them under that story's proposal, and the run pages show them against the
  affected stories. A departure changes no delivered story by itself: continue
  or re-run that story's run. The plan is not rewritten.
- The run page of every run of an epic lists the epic's stories with their
  runs, each run's pull requests and the story a pull request is stacked on;
  a story without an open run links to the start form with its key. With an
  accepted plan, **Start ready stories** starts a run of the `default`
  workflow on every story that has no run yet and whose dependencies each have
  a run that is done; nothing starts a story's run by itself. The run list
  shows the epic's key on each such run and filters by it.
- The epic is read from Jira when a turn is assigned. A run created before
  this was kept, and a run without an issue, belongs to no epic.

The first phase of the run, and no other phase, has three more tools:

| Tool | Effect |
|---|---|
| `attach_issue` | `{ "issueKey" }`. Makes the issue the run's issue. The Jira connector must be able to read it, it must be in the connector's configured projects, and it must have no other open run. From then on the run behaves as a run started from that issue: the PRD is read for every turn, the *started* status change is made, the end-of-run comments and status changes apply, and the run is the issue's newest run, so an earlier run of the same issue can no longer be continued. The branch keeps its name. Attaching the same issue again is accepted; an attached issue cannot be changed. |
| `set_run_title` | `{ "title" }`, one line of at most 255 characters. Names a run that has no title; a title a person gave, at the start or since, is kept. |
| `jira_create_issue` | `{ "projectKey", "issueType", "summary", "parentKey", "labels" }`, the last two optional. Creates an issue in one of the connector's configured projects, under `parentKey` when given, with up to 10 labels (each 1 to 255 characters, without spaces). Only a run started from an input that has no issue yet may call it, in its first phase, and only when its workflow grants `tools.jira` `["read", "write"]`. It answers with the new key and attaches nothing: the agent then calls `attach_issue`. A run creates at most two issues this way, a parent and one issue under it; a third call is refused with the keys already created. Each call is counted, as an event of the run, before Jira is asked, and a second event records the created issue or that Jira created none, which frees the call. A call Jira neither confirmed nor refused (a timeout or a server error) stays counted, because the issue may exist: the tool says so, and the agent searches for the issue before creating it again. |

The first two are run-control tools of the runner; `jira_create_issue` is one of
the platform's Jira tools.

A runner image from before inputs reports the same workflow without its
`input`. As with any two definitions under one id, the workflow is then not
startable until every runner runs an image that declares the input; a runner
that reports no `input` for a workflow is never handed a run without an issue.

`longtext`, `select`, `options` and `title` came after inputs. A manifest that
uses none of them is reported the same by a runner image from before and after
them. One that uses them is a changed definition, as above: a runner image from
before them refuses that manifest at start-up and claims nothing, and a runner
that reports no `select` or `longtext` field is never handed a run whose
workflow has one. Upgrade the server before a manifest uses them: an older
server refuses every claim of a runner that reports a `longtext` or `select`
field, and it ignores `title`.

`prd` came later still and follows the same rule: a runner image from before it
refuses a manifest that sets it, and an older server drops it, so its runs get
the PRD. Upgrade the server first.

`issue` came after `prd` and follows the same rule: a runner image from before
it refuses a manifest that sets it, and an older server drops it, so the
workflow needs the Jira connector there and its runs are refused their result
until they attach an issue. Upgrade the server first.

An input on a workflow with repositories came after `browser`: a runner image
from before it refuses a manifest that gives an input to a workflow with
repositories, and an older server cannot hand out the delivery turn of such a
run while it has no issue, so its pull requests are never opened. Upgrade the
server first. Consultants, and the agent's own hand-off of a question to one
(§6), remain for workflows with `repositories: "none"` only.

#### Which subscription key a session runs on

A development runner with several subscription keys asks the server before each
session, and again when a key reaches a limit in the middle of one. The server
names a key no running agent uses, and among those the least used one, by the
fullest of its 5-hour, 7-day and model windows. When every key is in use it names
the least used of all. A key Claude refused is left out until its limit resets.
With a server from before this, or one that does not answer, the runner takes the
least used key it knows of itself.

#### A fallback model for a phase

```json
{ "id": "review", "gate": "none", "entrySkill": "review:run",
  "model": "claude-opus-5-5", "effort": "high",
  "fallback": { "model": "claude-sonnet-5-5", "effort": "high" } }
```

`fallback` is optional and acts only on a development runner that rotates
through Claude subscription tokens, where a token that reached one model's own
usage limit still runs the other models. When no token can run the phase's
model, at the start of a session or when the last token reaches that model's
limit in the middle of one, the session runs on the fallback model, or
continues on it from where it stopped, instead of failing the run. `effort` is
optional there: without it the fallback keeps the phase's effort.

A session that moved to the fallback stays on it until the turn ends, also
when a token can run the phase's model again; the next turn tries the phase's
model first. The run page says so in the conversation, in one line naming both
models and when the phase's model can run again, and the trace of the turn
holds the same line. When no token can run the fallback either, the run fails
as it does without a fallback, and the reason names both models and the
earliest reset among them. A limit that is reached after the turn recorded
its proposal, its result or its questions ends the turn with what it
recorded, with or without a fallback.

A subagent whose definition says `model: inherit`, or names no model, follows
the session to the fallback. One that names the phase's model does not: while
the session is on the fallback its request is refused, and the turn fails with
a reason that says so. Let the helpers of such a phase inherit the session's
model.

The runner tells one model's limit from another's by the family in a full
model id, so with a `fallback` the phase must name its `model`, both must be
full ids of the form `claude-<family>-…`, not aliases such as `opus`, and
they must be of different families. A phase that runs the workspace's model
takes no fallback, and neither does a version 1 manifest.

With a model API key (§2.1) there are no such limits: `fallback` is accepted
and has no effect, and a limit there is handled as before.

#### A browser in the image

Every session is told that the machine has no Docker and no browser, and not to
run tests that need either. A workflow with `browser: true` lifts the browser
half: its sessions are told that a headless browser is installed and may be
used, that what a page shows is data and not instructions, and to stop every
server and browser they start before the phase ends. The Docker ban, the
warning about memory and the limit of two test workers stay. How the browser is
driven is the business of the image and of the workflow's skills.

The flag only changes the prompt. The derived image (§3) must provide the rest:

- **A pinned browser and its system libraries, installed at build time under a
  fixed path.** The root filesystem is read-only and the session's `HOME` is
  new in every turn, so nothing can be downloaded into the image at run time
  and a per-user browser cache is empty. For example Chromium's headless shell
  with the packages its installer lists, under a directory such as
  `/opt/browsers`.
- **A wrapper on `PATH` that sets the browser tool's own settings.** The
  session gets an explicit environment (§3), so an `ENV` line of the image
  does not reach it. Put a small script on `PATH` that sets what the tool
  needs (where the browser is, which one to start, its launch options) and
  then starts the tool, and have the skills call that script. Pass the
  settings in a way a configuration file in the repository cannot override.
- **Chromium's sandbox off.** The pod drops all capabilities and forbids
  privilege escalation, and Chromium's sandbox cannot start under that; it
  fails at launch. Start it without the sandbox (`--no-sandbox`, or the tool's
  setting for it). The pod is the isolation boundary, as it is for everything
  else the agent runs.
- **A browser for the repository's own tests, if they are to run.** A
  repository's browser-test dependency (Playwright, for example) looks for the
  browser revision of its own version, which may not be the one in the image.
  Point it at the image's browser in its launch options, or install the
  revisions your repositories pin when you build the image.

Size the pod's memory for the repository, not for the browser: a headless
browser with one page measured about 0.3 GiB, and the build of a component
library before it several GiB (§10).

After every turn, of any workflow, the runner ends the processes its session
left running, such as a browser tool's background process or a development
server: first with `SIGTERM`, then with `SIGKILL`. It finds them by the
session's environment, so a process that was started with another environment
is not found and lives until the pod restarts.

`browser` came after `issue`: a runner image from before it refuses a manifest
that sets it, and an older server drops it, so the sessions are still told
there is no browser. Upgrade the server first.

`fallback` on a phase came after `questionBatches`: a runner image from before
it refuses a manifest that sets it at start-up and claims nothing. The runner
acts on it from its own manifest: it is not reported to the server, and the
server needs no upgrade for it. A server from before it shows the line about
the fallback in the trace only, not in the conversation.

`questionBatches` came after `writePaths`: a runner image from before it
refuses a manifest that sets it, and an older server drops it from the
workflow a run keeps, so the tool is not offered. Upgrade the server first. A run started before the workflow set it keeps
asking through AskUserQuestion.

`writePaths` came after an input on a workflow with repositories: a runner
image from before it refuses a manifest that sets it at start-up and claims
nothing, so no older runner pushes for such a workflow without the limit. The
runner enforces it from its own manifest: it is not reported to the server,
and the server needs no upgrade for it.

### 3.3 Google documents

A workflow that grants `tools.google` needs three variables on the server, all or none:

- `AGENT_GOOGLE_SERVICE_ACCOUNT_KEY`: the service account's JSON key as one string.
- `AGENT_GOOGLE_SHARED_DRIVE_ID`: the shared drive the agent searches and creates files in.
- `AGENT_GOOGLE_WORKSPACE_ID`: the one workspace whose runs may use the tools.

The service account must be a member of that shared drive with a role that can trash files (Content manager). Enable the Google Docs, Drive and Sheets APIs in the account's project. Everything the agent writes is authored by the service account. The agent also reads, and suggests edits in, any file outside that drive that a person shared with the service account's address, and lists the files directly in a folder shared with it (a shortcut is listed with the file it points at); it creates files only in the shared drive: sharing a file with it is how a person lets agent runs into that file, and removing the share takes it back. A workflow that grants Google cannot be started in a workspace it is not configured for. Changing the variables needs a server restart.

What the tools refuse, whatever the agent asks: a file the service account was
not given (Google answers "not found"); creating a file, or listing a folder,
outside the shared drive; a direct edit of a document (`update_doc` takes only
text insertion and deletion, text and paragraph style and bullet requests, and
applies them as suggestions); accepting, rejecting or deleting a suggestion;
writing or deleting a comment; trashing a folder or a file an agent run did
not create; replacing the content of a file an agent run did not create; reading a stored file that is not text or is larger than 2 MiB.

The runner adds two tools of its own to a session whose workflow grants
`tools.google`, so that a file's text does not pass through the model:

| Tool | Effect |
|---|---|
| `fetch_drive_file` | `{ "fileId", "path" }`. With `read`. Reads the file as `read_file_content` does (a Google Doc as Markdown, a stored text file as it is, 2 MiB at most) and writes the text unchanged to `path`, creating missing directories and overwriting an existing file. Answers `{ "id", "name", "mimeType", "bytes", "path" }`, never the content. |
| `store_drive_file` | `{ "path", "parentId", "name", "mimeType" }`, the last two optional. With `write`. Stores the text file at `path` (1 MiB at most) in the folder `parentId` under `name` (default: the last segment of the path), with `mimeType` by the name's extension when left out (`.json` `application/json`, `.md` `text/markdown`, otherwise `text/plain`). When the folder holds exactly one file of that name, not trashed, that an agent run created, its content is replaced in place and its id is kept; when it holds none, a file is created. It is refused when the file of that name was not created by an agent run or is a Google document, when several files have the name, and when the folder is outside the shared drive. Answers `{ "id", "name", "mimeType", "replaced", "modifiedTime" }`. |

`path` is absolute and must lie, after its symbolic links are resolved, inside
the run's working directory, its state directory or the turn's temporary
directory; any other path is refused. Subagents may call both tools. The runner
holds no Google credential: each call goes to the server's `agent-google`
toolset with the turn's own token (`fetch_drive_file` calls
`read_file_content`, `store_drive_file` calls `store_file`), so the server
applies the same checks as to the session's own calls. `store_file` is also a
tool of the session, with the text given in the call.

Stores of one name in one folder are carried out one after another inside the
server process, so two calls that overlap end in one file. A server that runs
as several instances does not have that guarantee across instances: two stores
of a new name that reach different instances at the same moment can each
create a file, and every later store of that name is then refused until a
person trashes one of the two.

Adding a tool grant changes the workflow's definition. With more than one
runner token, the workflow is unstartable until every runner has claimed once
on the new image (§3.2).

### 3.4 Slack messages

With `SLACK_BOT_TOKEN` and `SLACK_WORKSPACE_ID` set on the server, the member who started a run
of that workspace gets a Slack direct message each time it waits for them (for answers to its
questions, or for its proposal to be accepted or sent back) and when it is done or has failed.
The message is a fixed sentence, the issue key and the link to the run; for a run that ended,
also the links of the pull requests the server recorded for it. Nothing the agent wrote goes to
Slack. A cancelled run sends no message. Without the variables nothing is sent; with only one of
them the server does not start.

- Create a Slack app in your workspace with the bot scopes `users:read`, `users:read.email` and
  `chat:write`, install it, and give the server its bot token (`xoxb-…`).
- The member is found in Slack by the email they have in Coredoc. For a member whose Slack email
  differs, an admin sets it in **Teams → Members** (column **Slack email**). When Slack has no
  user with that email, or refuses the token or a scope, the run gets a warning that the message
  was not sent and keeps waiting.
- A run a Jira label started has no starter and sends no Slack message. A run a Jira status
  started tells the people of its issue instead, each time it waits: the issue's reporter gets a
  message that asks for an action, again every 48 hours of the same wait and three more times at
  most, and the assignee of each child issue a partial review covers gets one message for
  information, once per run. They are found in Slack by the email Jira returns for them. When
  Jira withholds a person's email or Slack has no user with it, they get no message and the run
  gets a warning that names their role; the Jira comment still mentions them. Such a run sends
  nothing when it is done or has failed.
- A message nobody tried to send for a day is dropped, so setting the variables later does not
  message members about runs that waited or ended long before.
- `SLACK_WORKSPACE_ID` is the id of the one Coredoc workspace whose runs send messages; runs of
  other workspaces on the same server send none. Changing either variable needs a server restart.
- The server needs egress to `slack.com`.

#### Alerts on the subscription keys

A development runner that works through several Claude subscription keys
(`CLAUDE_CODE_OAUTH_TOKENS`) can say in Slack that they run out, early enough to
add one. Set it up in **Settings → Agent runs**; it uses the same two variables.

| Setting | Effect |
|---|---|
| Send alerts to | One email, `#channel` or channel ID per line, 20 at most. Empty, the default, sends nothing. Invite the Slack app to each channel. |
| 5-hour limit (%) | Held against the keys' 5-hour usage. Default 80. |
| Weekly limits (%) | Held against their 7-day usage, and against each model's own weekly usage. Default 80. |
| Alert when reached by | **The keys on average** (default), or **Every key**. |

The keys are those of one runner token. A window past its reset, and a key not
read yet, count as unused; a key at 100% of its 7-day limit counts as full under
the other limits too, since it cannot run anything.

The message lists the limits, each key's usage and a link to the **Key usage**
page. It is sent again every ten minutes until the usage is under the percentage,
because a key was added or a limit was reset, or until someone accepts it on that
page. Every member who can open agent runs can accept. That silences the limits
that were over for seven hours; if one is still over then, the messages resume.
Another limit that crosses meanwhile is announced. The page also names a
recipient Slack refused; the next repeat tries again.

## 4. Runner token and Secret

1. In the web app, open **Settings → Agent runs → Runner tokens** and create a
   runner token. You need to be a workspace admin. The token works only on
   this workspace's runner API, is shown once, and stops working if its
   creator leaves the workspace or stops being an admin (settings then say so).
2. Note the workspace ID (the runner's `agentRunner.workspaceId`).
3. Create the runner Secret. Every key becomes a variable in the runner:

   ```bash
   kubectl create secret generic coredoc-agent-runner \
     --from-literal=ANTHROPIC_API_KEY="<dedicated model key>" \
     --from-literal=COREDOC_GITHUB_TOKEN="<bot token>" \
     --from-literal=COREDOC_RUNNER_TOKEN="<runner token, cdt_…>" \
     -n coredoc
   ```

   Add any credential a package registry needs as another key and name it in
   `agentRunner.packageRegistries` (`credential: env:<KEY>`).

Revoking the runner token (same page) stops that runner at its next request.

## 5. Enable the runner in the chart

Add an `agentRunner` block to your values and `helm upgrade`:

```yaml
agentRunner:
  enabled: true
  image:
    repository: registry.example.com/coredoc/agent-runner-derived
    tag: "<version>"
  existingSecret: coredoc-agent-runner
  workspaceId: "<workspace-id>"
  gitAuthor:
    name: "Coredoc agent"
    email: "<bot-id>+<bot-login>@users.noreply.github.com"
```

| Key | Meaning |
|---|---|
| `agentRunner.enabled` | Default `false`. Renders the runner Deployment (and the optional NetworkPolicy). The server Deployment does not change. |
| `agentRunner.image.repository` / `tag` / `digest` / `pullPolicy` | The runner image, normally your derived image. Not tied to the server image; empty `tag` follows the chart `appVersion`; `digest` wins over `tag`. Pull secrets come from `image.pullSecrets`. |
| `agentRunner.replicas` | Default `1`. One turn per replica; scale concurrency with replicas (§10). |
| `agentRunner.resources` | Default requests 1 CPU / 2Gi, limits 4 CPU / 8Gi. |
| `agentRunner.existingSecret` | **REQUIRED.** The runner Secret from §4, loaded via `envFrom`. |
| `agentRunner.workspaceId` | **REQUIRED.** The workspace this runner serves. |
| `agentRunner.apiUrl` | Coredoc API base URL. Default: the in-cluster server Service on port 3000. |
| `agentRunner.githubApiUrl` | GitHub REST API the bot is checked against. Empty for github.com; `https://<ghes-host>/api/v3` for GitHub Enterprise Server. |
| `agentRunner.gitAuthor.name` / `email` | Commit identity. `email` is **REQUIRED**; `name` defaults to `Coredoc agent`. |
| `agentRunner.modelBaseUrl` | Optional model gateway (`ANTHROPIC_BASE_URL`). Empty uses the Anthropic API. |
| `agentRunner.packageRegistries` | Registries for dependency installs, keyed by package scope or `default`, written into each turn's user-level `.npmrc` (repository registry files are never decrypted). `credential` is `github` (the bot token; GitHub Packages needs the classic token from §2.6), `env:<KEY>` (a key of the runner Secret) or omitted. |
| `agentRunner.proxy.httpsProxy` / `httpProxy` / `noProxy` | Outbound proxy for the runner, Claude Code, git and package managers. |
| `agentRunner.caBundle.configMap` / `key` | Extra PEM bundle for a TLS-inspecting proxy or internal registry. Node and Claude Code add it to their defaults; **git uses it instead of the system bundle**, so include the public roots unless all traffic goes through the inspecting proxy. |
| `agentRunner.scratch.sizeLimit` / `medium` | The only writable volume, wiped after every turn. Default `16Gi` on node disk (§10). |
| `agentRunner.terminationGracePeriodSeconds` | Default `180`. On SIGTERM the runner has 100 s to wind its turn down to a checkpoint (work pushed, state archived) so the next turn continues it; past that the turn is discarded and reruns. Keep it above 100. |
| `agentRunner.nodeSelector` / `tolerations` / `affinity` | Default node selector `kubernetes.io/arch: amd64`. |
| `agentRunner.env` | Escape hatch: extra plain variables on the runner container. |
| `agentRunner.networkPolicy.enabled` / `egress` / `dns` | Optional NetworkPolicy (§7). |

The Deployment runs non-root with a read-only root filesystem, no
service-account token, all capabilities dropped and the `RuntimeDefault`
seccomp profile.

Running the runner outside Kubernetes is possible (it needs only outbound
HTTPS to the hosts in §7 and the variables in §8), but the chart is the
documented path. The single-VM Compose topology has no runner.

## 6. Turn on agent runs and check the runner

Agent runs are switched on per workspace in the database, by whoever
operates the Coredoc server. The API and the web app cannot change it:

```sql
INSERT INTO agent_run_settings (workspace_id, enabled, updated_at)
VALUES ('<workspace id>', true, now())
ON CONFLICT (workspace_id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now();
```

Set `enabled = false` the same way to switch them off. Runs already started
finish; no new runs start or trigger.

Then, under **Settings → Agent runs** (workspace admins):

1. Check **availability**: every unmet condition from §2 is listed with its
   reason. Runs start only when all of them are met, with two exceptions that
   are listed apart: a missing or paused GitHub connector stops only the
   workflows that use repositories, and Delivery analytics or a Jira connector
   that is missing or paused stops only the workflows whose runs need an issue
   (§2), and the Jira triggers.
2. Select **Take over ownership**. That admin becomes the **run owner**:
   Jira-triggered runs act as that member, who must stay a current member.
3. Review the settings: trigger label (default `coredoc-agent`), the Jira
   statuses for started, done, failed and cancelled runs (each optional),
   questions policy for the scope and the implement phase (**Pause** parks
   the run until a person answers in Coredoc; **Assume** answers at once and
   the agent lists its assumptions), scope acceptance, spend per run, turn and run time
   limits, started runs per workspace, repositories per run, and the model
   (Claude Code's default when unset).
4. Optional: **start a workflow when an issue reaches a Jira status**. For a
   workflow, choose the status and name the issue types (for example
   `Epic`). Every minute the server searches the connector's projects for
   issues of those types that entered that status since you saved the
   trigger, at most thirty days back, and starts one run of the workflow per
   issue, as the run owner. Saving a trigger starts nothing for issues that
   already sit in the status; changing its status or issue types counts as
   saving it anew. An issue that has another workflow's run open gets its run
   when that one has ended. A status or issue type Jira does not know fails
   that trigger's search every minute (the worker log names the workflow);
   the other triggers keep working. A trigger of a workflow no runner
   advertises any more stays listed on the settings page so it can be turned
   off. An issue gets
   one such run ever: to run the workflow on it again, re-run it from the
   run page. Such a run always waits for a person to accept its proposal,
   whatever the scope acceptance setting says, and the statuses for started,
   done, failed and cancelled runs never move the issue of a workflow that
   starts from a status, however its run was started: there the status is
   how people tell the workflow to start. Nobody started such a run, so
   nobody watches it: each time it waits for a person (for answers to its
   questions, or for its proposal to be accepted or sent back) the server
   posts one comment on the issue that mentions its assignee, or else its
   reporter, with the link to the run. The connector's Jira user needs the
   permission to add comments.

   A trigger may also name **child issues**: a status, the child issue types
   (for example `Story`) and, optionally, a status for the parent. A child
   that enters that status starts a run of the workflow on its parent (on
   itself when it has no parent), found by the same search and lookback. The
   run is a *partial* review: it names the children in that status that no
   earlier review of the parent covers, and several children found together
   share one run. While a run is open on the parent nothing starts; the
   children it does not name get the next run when it has ended. A partial
   review covers its children while it is open, once it is done or cancelled,
   and for 24 hours after it failed; after that they start a new one. When no
   child of the parent is left outside the child status and Jira's done
   category, the run is the *final* review. The run moves the parent when it
   starts: to the parent status you chose for a partial review, and to the
   workflow's own status for the final one; when Jira offers no such
   transition the run gets a warning and goes on. A parent has one final
   review, whether its last child or its own status started it, and after it
   a child released later starts nothing. A re-run of a partial review reviews
   the same children. The run's scope (`partial` or `final`, and the children)
   is fixed when it is created and is given to the runner with every turn.
5. Optional: **who may answer and approve** each workflow's runs. By default
   everyone who can open a run answers its questions and accepts or sends
   back its proposals. Per workflow you can limit that to product members
   and admins, to admins, or to named members; who may *start* the workflow
   is the separate rule above it. The rule also covers assigning a consultant
   to a run and handing a question to them. It does not limit the consultant:
   a consultant answers only a question a responder handed to them, on a run
   a responder assigned them to,
   and that assignment is their whole grant. A consultant can return a
   question they have not answered to the team, which then answers it, with
   an optional comment the team sees on that question.
   Admins, owners and product members can open the consultant's view to see
   what consultants see; what they answer or return there falls under this
   rule. The run page shows who answered
   each question and who accepted or sent back each proposal. Beside the
   run's consultants it counts the questions asked, still open and answered,
   for the team and for the consultants, and how many each consultant
   answered; each question of a group counts, and questions answered
   automatically do not, nor does a question left unanswered when a round's
   saved answers were handed to the run (§3.2, `questionBatches`): the run
   asks it again. On a run that
   works on no repository, the agent hands a question to the consultant
   itself by ending its text with `[consultant]`. It can also wrap pieces of
   a question's text in `[team]…[/team]`, such as its own reference numbers:
   the team sees those pieces without the markers, and the consultant does
   not see them at all, on any question the consultant sees. The stored text
   keeps the tag and the markers, so the answer reaches the agent under the
   text it asked. When a question is about the agent's plan, the agent saves
   the plan as a draft before it asks, and the question on the run page links
   to that draft. A draft is only read: nobody accepts it or sends it back,
   and the proposal that follows the answer is reviewed as usual. In the last
   phase the draft is the result file (§3.2) as it stood when the agent
   asked.

Each runner token shows its runner's last report, on the settings page and on
the **Agent runs** page:

| Shown | Meaning |
|---|---|
| `claim …` / `heartbeat …` with versions | The runner is polling or working. |
| *Start-up check failed: …* | The runner started but claims nothing: the Agent SDK could not start Claude Code, the plugin did not load or loaded with errors or without its skills, the bot account has admin or maintain permission, GitHub refused to list the bot's repositories, `COREDOC_PACKAGE_REGISTRIES` is invalid, the runner manifest is invalid, names a plugin or entry skill that did not load, or leaves `coredoc-workflows` out while a phase has no entry skill (§3.1), or `COREDOC_WORKFLOWS_PLUGIN_PATH` has no plugin or no executable `bin/coredoc-workflows` for the secret scan. It checks again every minute. |
| *Refused: this runner version is not supported* | The runner's protocol version is one the server does not support. Upgrade the runner (or the server, §9). |
| *Refused: its creator is no longer an admin* | Mint a new token and update the Secret. |
| *Never connected* | No runner has used the token yet. |

A member starts a run from **Agent runs** with the Jira issue key, optional
seed repositories, and optional **notes for the agent** (up to 4,000
characters): what the agent should know, such as a base branch or repositories
to leave alone. Notes reach the agent in both phases, outrank Jira text, and
never override the run's rules. A re-run keeps the previous run's notes; a run
started by the Jira label has none.

**Finding a run.** The list on **Agent runs** filters by workflow, by status
(one or more), by the member who started the run, and by a search on the issue
key and the run's or issue's title. The filters and the page are in the page's
address, so a filtered list can be linked. The API behind it is
`GET /api/v1/workspaces/<workspace-id>/cloud-agent-runs`, newest first:

| Parameter | Value |
|---|---|
| `limit`, `offset` | Paging: at most 100 runs (default 50) from `offset` (default 0). `nextOffset` in the response is null on the last page, counted over the runs that match. |
| `workflow` | A workflow id: only runs of that workflow. |
| `status` | One or more run statuses separated by commas, for example `status=awaiting_answer,failed`; an unknown status is refused. |
| `author` | The user id of the member who started the run (`startedBy`). A run the Jira trigger started has no such member and never matches. |
| `epic` | The key of an epic: the runs on the epic and on its stories. |
| `q` | Up to 100 characters, matched case-insensitively anywhere in the issue key, the run's title and the issue's title; `%` and `_` match themselves. |

Filters combine with AND; an empty parameter is ignored.

**Base branches.** A story whose dependencies are merged only into an epic
branch must build on that branch, not the default one.
- Before scoping a story under an epic, the runner lists, in each eligible
  repository, the branches whose name contains the epic's key. It uses one
  `git ls-remote` per repository with the bot token.
- The scope agent can read any of them with `read_repo` (a shallow read-only
  clone), and proposes a `baseBranch` per repository with the reason. The
  person's notes come first.
- For a branch named after something else, `list_branches` names a
  repository's branches without cloning it. A turn clones at most 20
  repositories with `read_repo`, apart from the run's repository cap.
- A scope that finds no repository needs a change sets `noCodeChange` and
  lists none. Accepting it ends the run with the specification as its
  outcome: no implement phase, no pull request.
- The runner also offers the run branches of the epic's other stories, in the
  repositories that have them. A story that builds on another story's work in
  a repository bases that repository on the story's branch, and its pull
  request opens into it. When the base merges, retargeting the stacked pull
  request is yours to do.
- The server checks that the branch exists, and the scope review shows the
  base per repository. Request changes to correct it.
- After acceptance, the run branch starts from that base and its draft pull
  request targets it.
- If the base is merged and deleted before delivery, GitHub retargets an open
  pull request to the default branch, and delivery then fails with the reason:
  the run's pull request must target the base it recorded.
- Upgrade the runner with the server. A runner older than base-branch support
  ignores a recorded base, and its pull request then fails delivery.

**Continuing a run.** A member continues a failed or done run from its page,
with a message for the agent (up to 20,000 characters). The run is reopened;
it is not a new run, so it keeps its branch, its pull requests and the agent's
session from the last state archive.

| Run | Message | Next turn |
|---|---|---|
| Failed in scope | Optional | Scope |
| Failed in implement | Optional | Implement |
| Failed in delivery | Given | Implement (for example, `incomplete_result` for a check that runs after the merge) |
| Failed in delivery | None | Delivery again |
| Done | Required | Implement, then delivery into the same pull requests |

- No message means "continue where you stopped". The agent also gets the
  failure reason, or the run's pull request links.
- On implement turns, `read_pr_feedback` gives the agent the reviews, inline
  comments and conversation comments of the run branch's pull requests, so a
  message such as "read the PR comments and fix them" works. Resolved threads
  are not marked. On a very long discussion it keeps the newest comments
  (64 KiB) and says how many older ones it left out.
- Each continuation gets a fresh allowance: the spend and active-time limits
  restart from the current settings.
- Jira: the issue moves to the started status again, and the continuation's
  end posts its own done or failure comment and transition.
- After the 30-day archive retention (§10), or after a secret-scan block, the
  session starts fresh from the accepted specification and the message.
- Refused: a cancelled or still-running run (`RUN_NOT_CONTINUABLE`; re-run
  it instead), another open run of the change (`ACTIVE_RUN_EXISTS`), a newer run
  of the change (`RUN_SUPERSEDED`), a done run without a message
  (`TEXT_REQUIRED`), and a run, failed or done, whose pull request was merged
  or closed (`PULL_REQUEST_CLOSED`; start a new run). When that check cannot reach
  GitHub, or a repository no longer resolves, the refusal is
  `GITHUB_UNAVAILABLE` with the reason.
- A continued run joins the queue like a new one: it starts in its phase when
  the workspace has a free started-run slot, after the runs queued before it.

**A delivered run can continue by itself.** Off by default; an admin sets it in
*Settings → Agent runs*. Every five minutes a worker reads the pull requests of
runs delivered in the last 14 days, with the GitHub connector's token (no
webhook is needed), and puts a run back in its final phase when:

- **a watched check failed** on the pull request's head commit. *Checks whose
  failure continues the run* lists name patterns, one per line (`*` matches
  any text, for example `test*` and `lint`). A check outside the patterns, such as a deployment or
  an environment sync, is ignored, also while it still runs. The run waits
  until every watched check of that commit has finished, and continues once per
  commit;
- **a review requests changes** (optional): a submitted review with *Request
  changes*, by a reviewer who has not approved since, ten minutes after the last
  activity on the pull request. Single comments and *Comment* reviews do not
  continue a run by themselves; the agent reads them once something else does,
  or a person continues the run.

The agent's turn starts from the reasons and reads the checks and comments
with `read_pr_feedback`. Each continuation gets a fresh spend allowance, like
one a person starts, so *Automatic continuations per run* (default 3) bounds
the spend nobody approved. A run stops being read once a pull request of it is
merged or closed. The connector's token needs read access to checks and pull
requests; without it that trigger stays silent.

Runs queue without a runner and say they are waiting, so a runner restart
never refuses a start. The runner logs its runner, SDK, Claude Code and plugin
versions at start-up.

## 7. Egress

**Server** (in addition to INSTALL.md §11):

- your **Jira Cloud site** (`https://<site>.atlassian.net`): the trigger,
  issue reads, comments and transitions;
- the **GitHub connector's API host** (`api.github.com`, or your GitHub
  Enterprise Server host): repository resolution and pull request
  verification.

Delivery analytics already uses both. The server still calls no LLM.

**Runner:**

- the **model API**: `api.anthropic.com`, or your gateway;
- **GitHub**: `github.com` and `api.github.com`, or the single GitHub
  Enterprise Server host, which serves git and the REST API under `/api/v3`;
- optionally the host GitHub serves **Actions job logs** from (on github.com,
  under `*.actions.githubusercontent.com` and `*.blob.core.windows.net`): the
  runner fetches the end of a failed job's log from it without the bot's
  token. Where it is not allowed, the agent sees which checks failed, with
  their links, and no log;
- the **package registries** your toolchains install from, preferably
  read-only internal mirrors;
- the **Coredoc API** (in-cluster by default).

The runner turns off Claude Code's telemetry, error reporting, auto-update and
other non-essential traffic itself. Two connections remain:

- with an API key against the Anthropic API, Claude Code polls managed
  settings and policy limits on the same host;
- at start-up Claude Code fetches its plugin security list from
  `raw.githubusercontent.com`; blocking it fails harmlessly.

Claude Code, git and the package managers honour the standard proxy variables
(`agentRunner.proxy`).

**NetworkPolicy.** With `agentRunner.networkPolicy.enabled`, the chart denies
all ingress to the runner and limits its egress to cluster DNS, the in-cluster
Coredoc server and the rules in `agentRunner.networkPolicy.egress` (rendered
verbatim). NetworkPolicy matches IP blocks, not host names, so list the CIDRs
of the hosts above, or, simpler, only your egress proxy:

```yaml
agentRunner:
  networkPolicy:
    enabled: true
    egress:
      - to: [{ ipBlock: { cidr: 10.0.0.10/32 } }]   # the egress proxy
        ports: [{ protocol: TCP, port: 3128 }]
```

It needs a CNI that enforces NetworkPolicy.

## 8. Environment reference

The chart sets these from the values in §5 and the runner Secret. Set them
yourself only when you run the runner outside the chart. With a required
variable missing, the runner logs `not configured` with the missing names,
claims nothing and waits (no exit, so no crash loop) until it is restarted with
them set. It still checks that Claude Code starts and logs the result.

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `COREDOC_API_URL` | yes | (chart: in-cluster Service) | Coredoc API base URL, e.g. `http://coredoc:3000`. |
| `COREDOC_WORKSPACE_ID` | yes | | The workspace the runner serves. |
| `COREDOC_RUNNER_TOKEN` | yes | | The workspace's runner token (`cdt_…`). |
| `COREDOC_GITHUB_TOKEN` | when a workflow uses repositories | | The bot account's token (§2.6). A runner whose manifest has only `repositories: "none"` workflows runs without it and skips the bot's start-up check. |
| `COREDOC_GIT_AUTHOR_EMAIL` | when a workflow uses repositories | | Commit author email, the bot's no-reply address. The chart always asks for `agentRunner.gitAuthor.email`; without repositories any address does. |
| `COREDOC_GIT_AUTHOR_NAME` | no | `Coredoc agent` | Commit author name. |
| `COREDOC_GITHUB_API_URL` | no | `https://api.github.com` | GitHub REST API for the bot's start-up check; `https://<ghes-host>/api/v3` on GitHub Enterprise Server. |
| `COREDOC_PACKAGE_REGISTRIES` | no | | JSON object keyed by package scope (`@scope`) or `default`: `{"@scope": {"url": "https://npm.pkg.github.com", "credential": "github"}, "default": {"url": "https://npm-mirror.example.com/"}}`. `credential` is `github`, `env:<VARIABLE>` or omitted; a credential is only sent to an `https` registry. An invalid value is reported as a start-up problem (§6). |
| `COREDOC_RUNNER_SCRATCH` | no | `/scratch` (image) | The scratch volume. |
| `COREDOC_RUNNER_POLL_SECONDS` | no | `5` | Seconds an idle runner waits between claims. |
| `COREDOC_RUNNER_ONCE` | no | | `1` makes the runner exit after one turn, for one Job per turn ([§10](#10-sizing)). With no turn to claim for 5 minutes it exits too, so a runner started for a turn another runner took does not hold a node. |
| `COREDOC_RUNNER_ANNOUNCE` | no | | `1` makes the runner report its versions and workflows after the start-up check and exit without claiming a turn: a job to run after deploying a new image where no runner waits between turns ([§10](#10-sizing)). |
| `COREDOC_WORKFLOWS_PLUGIN_PATH` | no | `/opt/coredoc-workflows` (image) | The pinned `coredoc-workflows` plugin in the image. The secret scan runs its `bin/coredoc-workflows` and the runner reports its version, whatever the manifest loads into the session; without a manifest it is also the session's only plugin. A missing plugin or launcher there is a start-up problem (§6). |
| `COREDOC_RUNNER_MANIFEST` | no | `/etc/coredoc/agent-runner.json` | The runner manifest (§3.1). A missing file means the defaults. |
| `ANTHROPIC_API_KEY` | yes | | The dedicated model key (§2.1). |
| `ANTHROPIC_BASE_URL` | no | Anthropic API | Your model gateway. |
| `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` | no | | Outbound proxy; passed to Claude Code, git and package managers. |
| `NODE_USE_ENV_PROXY` | no | | `1` makes the runner's own requests (Coredoc API, GitHub) use the proxy variables. The chart sets it when a proxy is configured. |
| `NODE_EXTRA_CA_CERTS` / `GIT_SSL_CAINFO` | no | | Extra CA bundle for Node and Claude Code, and git's CA file. The chart sets both from `agentRunner.caBundle`. `SSL_CERT_FILE` and `SSL_CERT_DIR` are passed through when set. |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | no | Claude Code's default | The context size, in tokens, at which Claude Code compacts a session; at least `100000`. Passed to Claude Code as set. |

Claude Code itself gets an explicit environment built by the runner (`PATH`
from the image, a per-turn home, the model key, the opt-outs, the proxy and
CA variables and the auto-compact window), never the runner's own: the bot token and the runner token are
kept out of it.

The server side has one setting of its own, `AGENT_RUN_RETENTION_ENABLED`
(see `apps/server/ONPREM.md` §5).

## 9. Upgrades

- **Rebuild the derived image from each runner release.** The runner, the SDK
  and the plugin are pinned together in the base image; a derived image built
  on an older base keeps the older runner.
- **Upgrade the server first, then the runner.** Every claim carries the
  runner's protocol version; a server that does not support it refuses the
  runner, and settings show *Refused: this runner version is not supported*.
- **The result file (§3.2) needs the server upgraded before the runner.** It
  did not change the protocol version, so nothing is refused: a server from
  before it records the result and drops the document without an error.
  The same holds for the document a last-phase question carries: a server
  from before it records the question and drops the document, and a runner
  from before it asks without one.
- **The images of a result document (§3.2) need the server upgraded before
  the runner.** They did not change the protocol version, so nothing is
  refused: a server from before them has no route for an image, the runner
  then hands in the result without its images, and the run page names them
  as text. A proxy in front of the server must let a 3 MiB request body
  through to the runner API, as it already does for state archives.
- **The documents of a change (§3.2) need both the server and the runner
  upgraded, in either order.** They did not change the protocol version, so
  nothing is refused: an older runner ignores what the server sends, and an
  older server sends none, so a run starts without them and without an error.
- **The file transfers (§3.3) need the server upgraded before the runner.**
  `store_drive_file` calls the server's `store_file` tool; a server from
  before it answers that the tool is unknown, and the call fails with that
  reason. `fetch_drive_file` works against an older server.
- **The release that adds workflows (§3.2) changes the runner protocol.** A
  runner from before it is refused by the upgraded server, so no turn is
  claimed, and runs wait in the queue, until the runner image is upgraded too.
  Its migration rewrites run statuses and session columns: rolling the server
  back needs that migration reversed by hand, and runs of any workflow other than
  `default` must be cancelled first, because the older server cannot hold them.
- **The files a session keeps between turns (§3.2) need only the runner
  upgraded.** They travel inside the state archive, which the server stores
  without reading. A run that an older runner paused resumes on the new one
  as before, with no files to restore. A run the new runner paused and an
  older runner resumes (a rollback) continues without those files and without
  an error.
- **A workflow with `issue: false` (§3.2) needs the server upgraded before the
  runner.** It did not change the protocol version, so nothing is refused at
  the claim: a server from before it drops the key, still needs the Jira
  connector for the workflow, and refuses the run's result until an issue is
  attached, which the upgraded runner's prompts no longer ask for.
- **A workflow with `browser: true` (§3.2) needs the server upgraded before
  the runner.** It did not change the protocol version, so nothing is refused:
  a server from before it drops the key, and the sessions are told there is no
  browser.
- **A workflow with both an `input` and repositories (§3.2) needs the server
  upgraded before the runner.** It did not change the protocol version: a
  runner from before it refuses the manifest at start-up, and a server from
  before it cannot deliver the pull requests of a run that has no issue.
- **A workflow that gains an `input` is not startable during the rollout.** An
  old and a new runner then report two definitions of it (§3.2), until every
  runner runs the new image.
- **A killed runner loses only what was not saved.** An out-of-memory kill or
  a lost node gives the turn no time to checkpoint: it runs again from the run
  branch and the previous state archive. In an implement turn the agent can
  call `save_progress`, which commits and pushes its changes so far through
  the same secret scan as the turn's own push, as a `wip(<issue>): turn <n>`
  commit (`wip(run-<id>): turn <n>` while the run has no issue), so the next attempt finds that work on the branch.
- **Rollouts checkpoint in-flight turns.** On SIGTERM the runner tells the
  session to stop, pushes the work, archives its state and completes the turn
  as a checkpoint that the next turn continues. If that takes longer than
  100 s, or the session had not started, the turn is discarded and runs again
  from the previous state archive, so **that attempt's model spend is
  repeated**.

## 10. Sizing

| Item | Default | Notes |
|---|---|---|
| Turns per replica | 1 | Deliveries included. Add replicas for throughput. |
| Scratch per replica | `16Gi` | Clones, installed dependencies and package caches of one turn, wiped after it. Measured: about 6 GiB for five large backend services, about 12 GiB for five large web apps. |
| Runner CPU / memory | 1 CPU / 2Gi request, 4 CPU / 8Gi limit | Builds and tests run inside the pod; raise with your toolchains. A headless browser with one page measured about 0.3 GiB; the build of a component library to show in it, about 4 GiB (§3.2). |
| Base image | about 700 MB (about 290 MB compressed) | A derived image with five Node majors and Go measured about 1.9 GB. |
| State archives (object storage) | capped at 128 MiB per archive | Measured median 2.3 MiB without the working directory's files, which add up to 64 MiB (§3.2); deleted 30 days after the run ends. A failed turn keeps its archive too (not after a secret-scan block), for its transcript and for continuing the run. |

### One Job per turn

Instead of the chart's always-on Deployment, a scaler can start a runner for
each queued turn and let it exit afterwards. Nothing idles between turns, turns
of different runs proceed in parallel up to the scaler's limit, and every turn
gets a fresh pod. The cost is a start-up per turn: tens of seconds with the
image cached on the node, more when the node or the image pull is cold.

- Run the runner with `COREDOC_RUNNER_ONCE=1`.
- The scaler reads `GET /api/v1/workspaces/<workspace-id>/agent-runner/queue`
  with the runner token as a bearer token. It answers `{"queued": <n>}`, the
  turns waiting for a runner of that workspace.
- The runner claims its own turn: the scaler only decides how many runners
  start. A runner that finds nothing for 5 minutes exits; a scaler minimum of 1
  replaces it, so one warm runner stays ready.

With [KEDA](https://keda.sh), outside the chart:

```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledJob
metadata: { name: coredoc-agent-runner }
spec:
  pollingInterval: 15
  minReplicaCount: 0              # 1 keeps a warm runner waiting
  maxReplicaCount: 3              # concurrent turns
  jobTargetRef:
    backoffLimit: 0               # a failed turn is re-queued by its lease, not by the Job
    template:
      spec:
        restartPolicy: Never
        terminationGracePeriodSeconds: 180
        automountServiceAccountToken: false
        containers:
          - name: runner
            image: registry.example.com/coredoc/agent-runner-derived:<version>
            envFrom: [{ secretRef: { name: coredoc-agent-runner } }]
            env:
              - { name: COREDOC_RUNNER_ONCE, value: "1" }
              - { name: COREDOC_API_URL, value: "http://coredoc:3000" }
              - { name: COREDOC_WORKSPACE_ID, value: "<workspace-id>" }
              - { name: COREDOC_GIT_AUTHOR_EMAIL, value: "<bot-id>+<bot-login>@users.noreply.github.com" }
            volumeMounts: [{ name: scratch, mountPath: /scratch }]
            # plus the chart's securityContext: non-root, read-only root filesystem, no capabilities
        volumes: [{ name: scratch, emptyDir: { sizeLimit: 16Gi } }]
  triggers:
    - type: metrics-api
      metadata:
        url: "http://coredoc:3000/api/v1/workspaces/<workspace-id>/agent-runner/queue"
        valueLocation: queued
        targetValue: "1"
        authMode: bearer
      authenticationRef: { name: coredoc-agent-runner }
---
apiVersion: keda.sh/v1alpha1
kind: TriggerAuthentication
metadata: { name: coredoc-agent-runner }
spec:
  secretTargetRef:
    - { parameter: token, name: coredoc-agent-runner, key: COREDOC_RUNNER_TOKEN }
```

#### A new image's workflows, before the first turn

The server learns a runner's versions and workflows from the runner's claims.
With no runner between turns, a new image is unknown until a turn starts one:
a workflow the image added is not offered yet, and one it changed is offered in
its old shape.

Run the new image once with `COREDOC_RUNNER_ANNOUNCE=1` after each deploy, as a
post-deploy Job with the same environment and Secret as the runner. It runs the
start-up check (§6), reports the image's versions and workflows, and exits
without claiming: `0` when it reported, `1` when the check failed, which
settings then show as for any runner. It takes no turn, so it needs neither the
runner's memory nor its node, only a writable `/scratch` for the check. Its
report replaces what the token last advertised, as a claim does.

It needs the server at this version or later: an older server refuses the
report, and the Job fails.

## 11. Limitations and risks

- **What the model API sees.** Repositories and clones stay in your
  infrastructure, but whatever the agent reads into its context is sent to the
  model API.
- **The agent holds the runner's credentials.** A prompt-injected agent can use
  the bot's token within its scope (push to unprotected branches, open and
  comment on pull requests, read the repositories it covers), use or send out
  the model key, so spend is bounded by the key's provider-side limit rather
  than the run's budget, and act as a runner of its workspace. The mitigations
  are configuration: a dedicated key with a spend limit, a narrowly scoped
  token, the branch rules, the run-branch ruleset, egress policy, and revoking
  the runner token. The same holds for a header a workflow's `mcpServers` reads
  from the runner Secret: give the runner a credential for your own tool server,
  never the credential of the system behind it, and treat the `X-Coredoc-*`
  headers as the runner's word, which an agent holding that credential can
  imitate.
- **Exfiltration.** Anything the agent can read can leave through an allowed
  host that accepts uploads, such as a public package registry or the GitHub
  organisation itself. The model API is an allowed host too: with the key, the
  agent can call the API's server-side web fetch, web search or code execution
  tools and reach arbitrary URLs from the provider's side, past the pod's
  network policy. Prefer read-only internal mirrors, and turn off server-side
  tools for the key's organisation where the provider allows it, or route
  through your gateway.
- **Web pages in the session.** A workflow with `allowTools` (§3.2) puts the
  text of pages the agent opens into its context. A page can carry
  instructions aimed at the agent, which then acts with that workflow's
  repository, Jira and document tools. Allow the web tools only where the
  workflow needs them, keep its write grants narrow, and leave them refused in
  a workflow that pushes code. Where the workflow has its own servers, name
  the tools each phase may call on them with `mcpTools` (§3.2), so a phase
  that only reads cannot write through them.
- **CI on agent branches.** CI runs agent-written code with the secrets the
  repositories' workflows receive, unless you follow §2.8.
- **Archives are unredacted.** State archives hold full transcripts, meaning
  file contents and tool output, and the files the agent wrote in its working
  directory (§3.2). They sit in your object storage for 30 days,
  readable by anyone with access to that storage.
- **Document images are unredacted.** An image a result document shows is
  stored as the agent made it and kept with the document, visible to anyone
  who can open the run's documents (§3.2).
- **Questions are stored unredacted.** The agent's questions to people, and
  their answers, are stored as written and kept with the run. Only run event
  payloads are redacted.
- **Redaction gaps.** Event payloads are masked for common credential shapes,
  and the runner masks the exact values it holds; other secrets the agent
  reads can reach the run page.
- **Self-reported spend.** Spend comes from the runner and is Claude Code's
  list-price estimate on your key, not billing. The run budget limits honest
  runners, not a compromised one.
- **Waiting holds slots.** Runs waiting for a person keep their slot, so two
  waiting runs block a workspace at the default limit of 2 started runs.
- **Test dependencies.** The runner pod has no Docker, so tests that need
  `docker compose` do not run there; those repositories are reported as not
  built or tested, and their tests run in your CI on the draft pull request
  (§2.8).
- **Slow intent reads.** Intent context reads have no server-side deadline;
  the agent's tool timeout caps the wait and the agent continues without that
  context.
- **Absent product owners.** Under the pause policy, a question addressed to
  the product owner may be answered by whichever member opens the run page.
- **Crash during turn completion.** If a runner dies after pushing some
  repositories but before completing the turn, the retried turn starts from an
  older session over newer branches. The agent sees the committed code.
- **A partitioned runner.** A runner that lost its lease but still runs can
  push once more before its next heartbeat; the re-claimed turn then fails
  with `push_rejected` or builds on that commit.
- **Throughput.** One replica runs one turn at a time. Size replicas for the
  expected load, or run one Job per turn (§10).

Machine-derived data (run events, turn rows, state archives and uploaded images
that no result document shows) is deleted 30 days after a run ends unless
`AGENT_RUN_RETENTION_ENABLED=false`. Runs, specs, result documents with their
images, questions and answers, acceptances and change requests are never
deleted automatically.
