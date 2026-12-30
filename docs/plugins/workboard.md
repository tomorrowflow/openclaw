---
summary: "Optional Workboard boards for agent-owned cards and rule-based session views"
read_when:
  - You want a Kanban-style workboard in the Control UI
  - You are enabling or disabling the bundled Workboard plugin
  - You want to track planned agent work without an external project manager
  - You want sessions grouped by session status, observer health, and pull-request state
title: "Workboard plugin"
doc-schema-version: 1
---

Workboard adds an optional Kanban-style board to the [Control UI](/web/control-ui).
It has two kinds of board:

- **Cards** boards track agent-sized work, with links to each card's task, run, and session.
- **Sessions** boards group existing sessions into columns using rules.

Workboard tracks local work for one OpenClaw Gateway. It does not replace GitHub
Issues, Linear, or Jira.

## Enable it

Workboard is bundled but disabled by default. In the Control UI, open **Plugins**,
select **Workboard**, then **Lifecycle**, and turn it on. Or use the CLI:

```bash
openclaw plugins enable workboard
openclaw dashboard
```

Enablement applies to a running Gateway automatically. The Workboard tab appears in
the navigation after the plugin loads. See
[Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

## Configuration

Enable/disable Workboard with the standard plugin entry. Its plugin-specific
config covers [node tickets](#node-tickets) (how many may run at once, and the
GitHub token map for their draft PRs), optional viewers, and an optional
[SecObserve](#security-findings) instance:

```json5
{
  plugins: {
    entries: {
      workboard: {
        enabled: true,
        config: {
          // Node tickets running at once across all nodes (default 2).
          nodeTickets: { maxConcurrent: 2 },
          // Optional transcript viewer listening on this loopback port of the Gateway host.
          transcriptViewer: { port: 17317 },
          // Optional office viewer (Habblaud) on this loopback port of the Gateway host.
          officeViewer: { port: 17320 },
          // Optional architecture viewer (SeeCode) on this loopback port of the Gateway host.
          architectureViewer: { port: 17318 },
          github: {
            repos: {
              // Keyed by the owner/name of the host clone's origin.
              "acme/app": {
                token: { source: "store", provider: "default", id: "GH_TOKEN_ACME_APP" },
              },
            },
          },
          // Optional: mirror security findings that fail a SecObserve gate as triage cards.
          security: {
            secobserve: {
              apiUrl: "http://127.0.0.1:8000",
              uiUrl: "http://127.0.0.1:5173",
              token: { source: "store", provider: "default", id: "SECOBSERVE_TOKEN" },
              // Optional: board id -> product name, when they differ.
              productOverrides: { factory: "openclaw" },
            },
          },
        },
      },
    },
  },
}
```

Each token is a [SecretRef](/gateway/secrets) to a fine-grained token with
contents and pull request write access to that one repository. Run
`openclaw secrets reload` after changing a referenced value.

`transcriptViewer.port` is the loopback port of a transcript viewer that runs
on the Gateway host. It must be an integer from 1 to 65535. Any other value fails
Workboard's config validation at
`plugins.entries.workboard.config.transcriptViewer.port`, so the Gateway
[refuses to start](/gateway/configuration#strict-validation) and a hot reload
with that value is skipped. When it is set, the Control UI adds a
**Transcripts** page under Workboard. Card details also show an **Open
transcript** button under the Session row of a card with a linked session. Each
click opens an [OpenClaw Portal](/gateway/portals) to the port and shows the
viewer in a new tab: the Transcripts page opens the viewer's `/`, and a card
opens its `/card/<cardId>`. Opening a portal needs the `operator.write` scope, so
operators without it see neither the Transcripts page nor the card button. The portal proxy rewrites
`Host` to `localhost:<port>`, so the viewer must accept that host. Portals close
when the Gateway restarts; the next click opens a new one.

`officeViewer.port` is the loopback port of an office viewer, such as
[Habblaud](https://github.com/tomorrowflow/habblaud), a pixel-art live office of
your agents. It follows the same rules as `transcriptViewer.port`: an integer
from 1 to 65535, validated at
`plugins.entries.workboard.config.officeViewer.port`. When it is set, the
Control UI adds an **Office** page under Workboard that embeds the viewer in a
frame through an [OpenClaw Portal](/gateway/portals), with an **Open in new tab**
button. Opening a portal needs the `operator.write` scope, so operators without
it do not see the page.

To run Habblaud as the office viewer:

1. On the Gateway host, start Habblaud on loopback in read-only portal mode with
   `HABBLAUD_PORTAL=1`, `HABBLAUD_WORKBOARD_URL=ws://127.0.0.1:<gateway port>`,
   and `HABBLAUD_WORKBOARD_TOKEN` set to a Gateway token.
2. Approve its device pairing once with `openclaw devices approve <requestId>`.
3. Set `officeViewer.port` to the port Habblaud listens on.

`architectureViewer.port` is the loopback port of an architecture viewer, such
as the SeeCode viewer (`viewer/` in
[tomorrowflow/SeeCode](https://github.com/tomorrowflow/SeeCode)), which renders
each project's `docs/architecture` maps keyed by board id. It follows the same
rules, validated at `plugins.entries.workboard.config.architectureViewer.port`.
When it is set, the header of each board with a [node target](#node-tickets)
(`orchestration.defaultTarget`) shows an **Architecture** button that opens the
viewer's `/board/<boardId>/` in a new tab through a portal. Boards without a node
target have no repository and show no button, and there is no Workboard page for
this viewer. The button needs `operator.write`, and the viewer must accept
`Host: localhost:<port>`.

To turn it off, run `openclaw plugins disable workboard`.

## Board appearance

- **Create:** choose **New board**, then **Cards** (the default) or **Sessions**. A board's kind is permanent.
- **Pin:** right-click a board in the sidebar, or press **Shift+F10** on its link, to **Pin to sidebar** or **Unpin from sidebar**. Drag pins to reorder them. Boards you create are pinned automatically.
- **Edit:** **Edit board** changes the name, icon, and color. **Reset to default** clears the icon and color when you save.
- **Delete:** the same menu offers **Delete board…** for boards with no active or archived cards.
- **Archive a card:** use **Archive card**. To restore it, turn on **Filters → Show archived**, open the card menu, and choose **Restore from archive**.

With more than one board, use the **Board** filter. Each board has a bookmarkable
page at `/workboard/<boardId>`; `/workboard?board=<boardId>` still redirects there.
Cards without a board id belong to the `default` board.

### Automation link

A board can reference an automation job (`automationJobId`) that categorizes its cards.
Matching session events trigger that job, at most once every 60 seconds per board, in
addition to its own schedule. Disabled automations are not triggered. To remove the link,
open **Edit board** and select **Unlink**, or send `"automationJobId": null` to
`workboard.boards.upsert`. Deleting the board does not delete the automation.

Events during a board's 60-second window run the automation once more when it ends. An operator comment posted through
the Gateway (`workboard.cards.comment`, the card page's comment box) triggers the board's automation the same way, so a
decision written on a card does not wait for the next scheduled run; a comment from an automation run itself triggers
nothing. A comment on a running node ticket, or on one that handed off a round and waits in `todo` or `ready`, runs the
automation only while a node ticket on the board waits on it, like the end of a ticket's turn: the ticket's next round
carries the comment in its brief. A request to the automation written there waits for its next run.

## Sessions board

A Sessions board shows where your conversations stand without creating cards. By default it
includes sessions, including subagents, from all configured agents with activity in the last
72 hours. It excludes archived, automation (cron), system, home, and dock sessions. Draft and
incognito sessions never appear.

- Open a tile to continue its conversation. A tile shows the agent, run state, observer headline, up to four pull requests, and recent activity.
- **Hide from this board** in the tile menu hides a session for everyone on this board. To show it again, ask the Board agent.
- **Load more sessions** appears when more than 100 sessions match.

Under **Edit board**, choose optional session types and edit column labels, colors,
descriptions, order, and the fallback column. These settings apply to everyone. Under
**Advanced**, limit the board to **Only selected sessions**, or filter by sidebar group, linked
project, or title text. Filters apply together.

**People filter:** choose **Everyone** (the default), **Involving me**, or a person. This choice
is yours only and does not change the shared board.

New Sessions boards use these columns, in this order:

| Column      | Rule                                                              |
| ----------- | ----------------------------------------------------------------- |
| Needs input | Observer health is `waiting-on-user`.                             |
| Stuck       | Observer health is `stuck` or `failed`, or run state is `failed`. |
| Working     | Run is active.                                                    |
| In review   | A pull request is open or draft.                                  |
| Merged      | A pull request is merged.                                         |
| Done        | Observer health is `done`. This is also the fallback column.      |

Placement uses an operator pin, then the first matching column, then the fallback column. Drag a
session to another column to pin it there. If a pinned column is removed, the rules apply again.

Health exists only for sessions someone watched in the Control UI. Sessions with no known facts use
the fallback column.

### Board agent

**Board agent** opens a conversation beside the board that can change columns, rules, scope, and pins.
It stays out of session lists and people counts. It uses these tools:

| Tool                              | Arguments and behavior                                                                                                        |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `workboard_sessions_board_read`   | Optional `boardId`; returns board, columns, sessions, and any warning.                                                        |
| `workboard_sessions_board_update` | Optional `boardId`, plus `columns` or `scope`. `columns` replaces the complete ordered list; retain ids when renaming labels. |
| `workboard_sessions_board_move`   | Optional `boardId`, required `sessionKey` and `columnId`; pins that session's placement.                                      |

Every agent has these three tools once the plugin is enabled, with no `tools.allow` entry. They follow the
calling agent's [session-tool visibility](/concepts/session-tool), including `tools.sessions.visibility` and
`tools.agentToAgent`. Omit `boardId` only when exactly one Sessions board exists.

### Columns and scope

A board has 2–12 columns. Each has a unique lowercase slug id (1–48 characters), a label (1–60), a
description (1–400), and an optional color. Exactly one column must have `fallback: true`.

`match` accepts one rule or an any-of array, such as `[{health:["stuck","failed"]},{run:["failed"]}]`. Every field
in a rule must match; values within a field are alternatives.

| Rule field    | Values                                                                    |
| ------------- | ------------------------------------------------------------------------- |
| `health`      | Observer health, such as `waiting-on-user`, `stuck`, `failed`, `done`     |
| `run`         | `active`, `idle`, `failed`                                                |
| `pullRequest` | `none`, `open`, `draft`, `merged`, `closed`. Unknown state is not `none`. |
| `archived`    | Archive state                                                             |

| Scope field                                           | Default | Description                                               |
| ----------------------------------------------------- | ------- | --------------------------------------------------------- |
| `agentIds`                                            | all     | Included agents                                           |
| `includeSessionKeys`                                  | all     | Only these sessions. An empty array selects none.         |
| `hiddenSessionKeys`                                   | none    | Hidden sessions, up to 500                                |
| `group`, `projectId`                                  | unset   | Exact match. An empty `group` matches ungrouped sessions. |
| `titleContains`                                       | unset   | Case-insensitive title text                               |
| `includeSubagents`                                    | `true`  | Include subagent sessions                                 |
| `includeArchived`, `includeAutomation`, `includeHome` | `false` | Include those session types                               |
| `maxAgeHours`                                         | 72      | Activity window                                           |

A scope update replaces the whole scope: read the board first and keep the fields you are not changing.

Sessions boards never hold cards. Deleting one removes its pins but no sessions.

## Card fields

| Field       | Values                                                                                                        |
| ----------- | ------------------------------------------------------------------------------------------------------------- |
| `title`     | required, up to 180 characters                                                                                |
| `notes`     | optional, up to 4000 characters                                                                               |
| `status`    | `triage`, `backlog`, `todo`, `scheduled`, `ready`, `running`, `review`, `blocked`, `done`                     |
| `priority`  | `low`, `normal`, `high`, `urgent`                                                                             |
| `labels`    | free-form strings, up to 40 characters each; only the first 12 distinct labels are kept                       |
| `agentId`   | optional assigned agent                                                                                       |
| linked refs | optional task, run, session, or source URL                                                                    |
| `execution` | optional metadata for a Codex/Claude run started from the card (engine, mode, model, session, run id, status) |
| `parents`   | on create: up to 20 card ids or unique prefixes, up to 120 characters each                                    |
| `skills`    | on create: up to 20 entries, up to 80 characters each                                                         |
| comments    | up to 8000 characters each                                                                                    |

Values over a length limit are rejected, for example `labels must be 40 characters or fewer.` Create and update
RPCs also reject unsupported top-level `metadata` keys.

Card text is Markdown: notes, comments, block reasons, and summaries render as
sanitized Markdown in the Control UI, and the agent tools that write them say
so.

Each card can carry an operator summary in `metadata.automation.summary`: one
to three plain sentences that say what the card is and why. The agent that
drafts a card sets it with `summary` on `workboard_create` (Gateway clients pass
`summary` to `workboard.cards.create` or `workboard.cards.update`).
`workboard_specify`, `workboard_complete`, and `workboard_decompose` replace it
with their own summary, and a node ticket's `done` report replaces it with its
`headline` (see [node tickets](#node-tickets)). The board card shows the
summary under the title, clamped to three lines, in place of the notes preview.

<a id="card-stage" />

Gateway operator reads (`workboard.cards.list`, card results of card methods,
the CLI) add a derived, read-only `stage` beside each card's metadata. It is
never stored. The Control UI shows it as one status line under the summary on
the card and in the card's overview tab, with the time since the card entered
that stage:

| `stage.kind`        | When                                                                                       | Fields                                                       |
| ------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| `queued`            | A [queued start](#queued-starts) waits for its parents, their PRs, or a node slot.         | `since`                                                      |
| `running`           | The card is `running`.                                                                     | `since`, `nodeId`, `reworkRound`, `attempt`                  |
| `questions`         | A node ticket waits with open questions; `escalatedAt` once passed to you.                 | `since`, `escalatedAt`                                       |
| `grilling`          | A node ticket grills you in its grill session; `round` counts handoffs.                    | `since`, `round`                                             |
| `verifying`         | An imported round waits for the board's verifier.                                          | `since`                                                      |
| `reviewing`         | An imported round waits for the board automation's verdict.                                | `since`                                                      |
| `awaiting_review`   | An imported round has both and waits for the operator's decision.                          | `since`                                                      |
| `review_incomplete` | An imported round still lacks either after 30 minutes; you may decide it.                  | `since`, `missing`                                           |
| `published`         | A node ticket's PR is published; `pullRequestState` is its [GitHub state](#pr-state-sync). | `since`, `pullRequestUrl`, `reworkRound`, `pullRequestState` |
| `blocked`           | The card is `blocked`.                                                                     | `since`                                                      |
| `review`            | Any other card in `review`.                                                                | `since`                                                      |
| `done`              | Any other card in `done`.                                                                  | `since`                                                      |

The status line of a published ticket reads **PR open**, **Draft PR**,
**PR merged**, or **PR closed** from `pullRequestState`; an open or draft PR
after a rework round names the round.

Idle statuses (`triage`, `backlog`, `todo`, `scheduled`, `ready`) and archived
cards have no stage. `since` comes from recorded facts: the start request, the
handoff timestamps, the running attempt, or the newest card event that entered
the status. A status entered before the newest 50 events has no `since`. An
imported round's `since` is the import while it verifies, the verification's
end while the verdict is outstanding, and the later of the two once it awaits
your decision, so your wait starts at zero. The stage reads comments only for
when a verdict arrived, never what it says, so an agent's pending verdict stays
hidden.

Operator reads of a node ticket also add a derived `reviewTimes`, oldest round
first: each round's `importedAt`, its verification's `startedAt` and `endedAt`,
and its `verdictAt`. The Control UI lists them in the card's **Activity** tab as
how long the verification took and how long after it the verdict arrived. They
carry times only, so blind review hides nothing they show. A published round's
times are read from its [review decisions](#review-decisions); rounds published
before the times were recorded show no verification time.

Cards also keep attempts, comments, links, proof, artifacts, attachments, worker logs, claims, diagnostics,
notifications, and these recent events:

| Metadata      | Values                                                                                                                                                                                                                                                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| recent events | `created`, `edited`, `moved`, `linked`, `specified`, `decomposed`, `claimed`, `heartbeat`, `execution_updated`, `attempt_started`, `attempt_updated`, `comment_added`, `link_added`, `proof_added`, `artifact_added`, `attachment_added`, `diagnostic`, `notification`, `dispatch`, `orchestration`, `protocol_violation`, `archived`, `unarchived`, `stale` |

The open tab reloads cards when they change; **Refresh** reloads manually. Card search, filters, and counts apply to
loaded cards, so use **Load more cards** until all are loaded before you reorder them.

A card's metadata has a 48 KiB budget. When a write would exceed it, Workboard
shrinks a node ticket's round facts first, then drops the oldest diagnostics,
notifications, proof, artifacts, attachments, worker logs, non-dependency links
and comments, and run attempts last. The proof or notification being written and
the grilling log stay. The trust counts and
the factory digest read the attempts, so a long review thread costs its oldest
comments, not the card's run history.

## Starting work from a card

- **Run Claude** / **Run OpenAI** starts a task-tracked agent run, sends the card prompt, and marks the card `running`. Claude runs use `anthropic/claude-sonnet-4-6`. OpenAI runs use `openai/gpt-6-astra`.
- **Open Claude** / **Open OpenAI** creates a linked session without sending the prompt, for manual work. It clears any schedule and moves a `scheduled` card to `todo`.

**Start**, **Run Claude**, and **Run OpenAI** keep you on the board; only
**Open Claude** and **Open OpenAI** open the new session.
These actions need an unlinked card without an active or unresolved task. If the card does not show the link at once, do not
start another worker.

## Agent tools

Except for the three Sessions board tools, agents need Workboard tools allowed. Add the plugin id to allow all of them,
or list tool names or a pattern such as `workboard_*`:

```json5
{
  agents: {
    entries: {
      main: {
        tools: { alsoAllow: ["workboard"] },
      },
    },
  },
}
```

Workers that Workboard starts from a card do not need this. Each gets `workboard_heartbeat`, `workboard_complete`, and
`workboard_block` for its card.

| Tool                                                                                                                                             | Purpose                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workboard_list`                                                                                                                                 | List compact cards with claim state and diagnostic kind and severity; optional board filter, and `operatorCommentUnanswered: true` for only the cards whose newest comment is the operator's.                                                                                                                                                                                                                     |
| `workboard_read`                                                                                                                                 | Return one card plus bounded worker context from the same card read (notes, attempts, comments, links, proof, artifacts, parent results, recent assignee work, active diagnostics). With `diffPath` (and optional `round`, default the newest round with changes), it returns one changed file's diff in a node ticket round instead, read from the Gateway's clone, so it works before the round reaches GitHub. |
| `workboard_create`                                                                                                                               | Create a card with optional parents, tenant, skills, touches, board, workspace metadata, idempotency key, runtime limit, retry budget, operator summary.                                                                                                                                                                                                                                                          |
| `workboard_link`                                                                                                                                 | Link a parent to a child card. Queued children stay `todo` until every parent is `done`, then move to `ready`; backlog children wait until started.                                                                                                                                                                                                                                                               |
| `workboard_reference`                                                                                                                            | Reference another card with a `relates_to` link (no dependency), so the card's Prototype, Flows, and Screenshots tabs also show its committed files                                                                                                                                                                                                                                                               |
| `workboard_claim`                                                                                                                                | Claim a card for the calling agent; moves `backlog`/`todo`/`ready` into `running`.                                                                                                                                                                                                                                                                                                                                |
| `workboard_heartbeat`                                                                                                                            | Refresh the claim heartbeat during a longer run.                                                                                                                                                                                                                                                                                                                                                                  |
| `workboard_release`                                                                                                                              | Release the claim; omitting `status` preserves the current status, including `running`. Pass `status` to pause or hand off.                                                                                                                                                                                                                                                                                       |
| `workboard_complete` / `workboard_block`                                                                                                         | Structured lifecycle tools for final summaries, proof, artifacts, and created-card manifests (must reference cards linked back to the completed card) or blocker reasons.                                                                                                                                                                                                                                         |
| `workboard_attachment_add` / `workboard_attachment_read` / `workboard_attachment_delete`                                                         | Store small card attachments in plugin SQLite state, index on the card, expose in worker context.                                                                                                                                                                                                                                                                                                                 |
| `workboard_worker_log` / `workboard_protocol_violation`                                                                                          | Record worker log lines and block a card when an automated worker stops without calling `workboard_complete`/`workboard_block`.                                                                                                                                                                                                                                                                                   |
| `workboard_board_create` / `workboard_board_archive` / `workboard_board_delete`                                                                  | Manage persisted board metadata (display name, description, archive state, default workspace).                                                                                                                                                                                                                                                                                                                    |
| `workboard_sessions_board_read` / `workboard_sessions_board_update` / `workboard_sessions_board_move`                                            | Read Sessions board placements, edit columns, rules, or scope, or pin a session in a column.                                                                                                                                                                                                                                                                                                                      |
| `workboard_runs`                                                                                                                                 | Return the persisted run-attempt history for a card.                                                                                                                                                                                                                                                                                                                                                              |
| `workboard_specify`                                                                                                                              | Turn a rough triage/backlog card into a clarified `todo` card; records the spec summary on the card.                                                                                                                                                                                                                                                                                                              |
| `workboard_decompose`                                                                                                                            | Fan a parent orchestration card into linked children, inheriting board/tenant metadata; can complete the parent with a created-card manifest.                                                                                                                                                                                                                                                                     |
| `workboard_notify_subscribe` / `workboard_notify_list` / `workboard_notify_events` / `workboard_notify_advance` / `workboard_notify_unsubscribe` | Manage notification subscriptions. Event reads are replay-safe; `advance` moves the durable cursor so callers resume without losing or double-reading completed/failed/stale card events.                                                                                                                                                                                                                         |
| `workboard_boards` / `workboard_stats`                                                                                                           | Inspect board namespaces and queue stats; `trust` adds the trust KPIs, `overview` the Factory overview, `mergeDigest` (with `since`) the rung c merge digest, `health` the factory health.                                                                                                                                                                                                                        |
| `workboard_changelog`                                                                                                                            | Keep a project board's [changelog](#board-changelog): `prepare` returns the facts since the last entry, `write` stores a narrative and a proposed health with them.                                                                                                                                                                                                                                               |
| `workboard_class_rung`                                                                                                                           | Set one class's rung and keep the others; a rung change stamps `since`, an explicit `since` restamps it.                                                                                                                                                                                                                                                                                                          |
| `workboard_promote` / `workboard_reassign` / `workboard_reclaim`                                                                                 | Recover or hand off stuck work.                                                                                                                                                                                                                                                                                                                                                                                   |
| `workboard_comment` / `workboard_proof`                                                                                                          | Add handoff notes or attach proof/artifact references.                                                                                                                                                                                                                                                                                                                                                            |
| `workboard_verify`                                                                                                                               | Record what a checker checked on a card and what it concluded. Evidence only; see Verification.                                                                                                                                                                                                                                                                                                                   |
| `workboard_escalate`                                                                                                                             | Record that a node ticket's open questions went to the operator (`handoff.escalatedAt`), so automation reviews the round once                                                                                                                                                                                                                                                                                     |
| `workboard_unblock`                                                                                                                              | Move blocked work back to `todo`.                                                                                                                                                                                                                                                                                                                                                                                 |
| `workboard_move`                                                                                                                                 | Move a card to another status, set its `priority`, add or remove labels (`class:` labels stay operator-only, except the operator delegate's swap of `class:docs` for a rung a code class), or any mix; claimed cards require the caller's agent claim scope.                                                                                                                                                      |
| `workboard_reverify`                                                                                                                             | Re-run the verification of a node ticket round waiting in review once, when it ended with `error` or has no full-suite proof; only the board's operator delegate may.                                                                                                                                                                                                                                             |
| `workboard_grill_done`                                                                                                                           | Hand a node ticket grilling's result back from its grill session; only that session may.                                                                                                                                                                                                                                                                                                                          |
| `workboard_dispatch`                                                                                                                             | Nudge dependency promotion or stale-claim cleanup without launching workers; worker launch uses Gateway or slash-command dispatch.                                                                                                                                                                                                                                                                                |
| `workboard_start`                                                                                                                                | Start a node ticket's first round through the start queue, on a board whose `agentStarts` names the agent and within its ceiling.                                                                                                                                                                                                                                                                                 |
| `workboard_stop`                                                                                                                                 | Stop a node ticket's running round, as the Control UI's Stop does; only the feed's agent answering the operator in the card's thread may.                                                                                                                                                                                                                                                                         |

A card tool's `id` (and `workboard_link`'s `parentId` and `childId`) also takes the
card's key from the front of its title, such as `GLB-1.62` or `FAC-35`, in any letter
case. A key that leads more than one card's title is refused with the cards' ids, so
pass the id then. Agents copy a short key more reliably than a 36-character id.

- **Own running cards:** a `running` card already counts toward its assigned agent's [active card limit](#worker-selection), so that agent can claim it with `workboard_claim` without taking another slot if it has no claim. Claiming new work still requires a free slot.
- **Claims:** other agents cannot change a claimed card without the token that `workboard_claim` returns once. Everywhere else the token shows as `[redacted]`.
- **Partial failures:** linking and decomposition save one card at a time and do not roll back. Inspect the board before you retry.
- **Promotion** only moves `todo` to `ready`. Use `workboard_unblock` first for blocked cards. `force` bypasses only dependency or schedule holds.
- **Proof** is worker-reported, not independent verification. `workboard_proof` returns a `proofId`; pass it to `workboard_complete` to resolve that record. Without it, completion appends a new proof.
- **Completion** fails without changing the card if its proof, artifacts, or notification do not validate. Run IDs can have up to 512 characters.

### Verification

`workboard_verify` records `scope` (what was checked), `outcome` (`confirmed`, `disputed`, or `inconclusive`), and
optionally a `proofId`, `artifactId`, or `runId`, a note, and an http(s) URL. Workboard adds `checkerId` and sets
`checkedOwnWork` when the caller is the card's assignee, session, or claim owner. `false` does not establish independence.

Verifications are evidence only. They never block completion, and a `disputed` one leaves a `done` card `done`. A card keeps
its 4 newest within its 48 KiB metadata budget; `workboard_verify` returns an error when a new one cannot fit.

## Dispatch

One dispatch pass:

1. Promotes dependency-ready cards.
2. Blocks timed-out runs. After a claim and its grace period expire, the Gateway moves completed sessions to review and blocks the rest.
3. Marks board-configured triage cards as orchestration candidates.
4. Claims a small batch of ready cards and starts workers for them.

A card marked for planning is not yet specified or decomposed.

### Dependency promotion

With open parents, `backlog` and `triage` children become `todo`. When all parents are `done`, eligible children move to
`ready`. Blocked children are skipped until `workboard_unblock`. A future `scheduledAt` holds the card in `scheduled` until the
next dispatch at or after that time. A `scheduled` card without `scheduledAt` stays scheduled until you open a session from it.

### Workspace access

Workspace paths follow the caller's filesystem authority, at assignment and again at dispatch:

- Gateway clients with `operator.write` can use configured agent workspaces.
- `operator.admin` clients can use other host checkouts.
- Sandboxed agent tools use their sandbox workspace access.
- Unsandboxed workspace-only tools use their configured workspace root.

Re-save the workspace of an older card if an error says its authority is unknown.

Unless the caller has full host access, the repository root must exactly match the target agent's workspace, and a worktree
request becomes a directory workspace. The target worker must use a writable, non-shared Docker sandbox for that workspace, with no
elevated execution, host/node exec overrides, or unclassified plugin and MCP tools.

### Node tickets

A card whose `metadata.automation.target` has `kind: "node-claude"` runs as a
fresh Claude Code session on a paired node instead of a Gateway subagent. The
target names the node (`nodeId`), the node's clone (`repoPath`), where ticket
worktrees go on the node (`worktreesRoot`), the Gateway host's clone
(`hostRepoPath`), and optionally `baseRef`, `model`, and `screenshotDirs`.
Only full-host dispatch starts node tickets, and only operator clients set
targets.

A card's target is copied from its board's route or default target when the
card is created, so a later board change does not move existing cards.
`workboard.cards.setModel {id, model}` (`operator.write`) changes one node
ticket's `model` (`provider/model`), checked against its agent's
`modelPolicy.allow` like a board target. It is refused while the card runs or
is claimed; the worktree, node and repo stay, and the next start passes the
new model to the card's session. The card detail's **Model** control calls it.

`screenshotDirs` lists worktree-relative directories the agent writes
screenshots into (default `["docs/screenshots"]`; at most 8, no `..` or
absolute paths). A node ticket's session header shows a **Screens** button
that opens a session panel with the images under those directories in the
node worktree right now that the running round added or changed (two levels
deep, newest first; files the base branch already had are left out, using
`git diff` and `git ls-files` through `system.run`) and each round's committed
images. The panel lists again every 20 seconds while it is open and
the card is running, skipping a tick while the previous list is still loading;
a node walk that takes over 30 seconds shows as unavailable. The card drawer's
**Screenshots** tab shows only committed rounds and never walks the node. Once
the imported round's verification finished, the tab also carries the
operator's **Looks right** / **Problem** control for the round's
[visual check](#node-tickets) (`workboard.cards.visualCheck`). Live
listing uses File Transfer's `dir.list`, `file.fetch`, and the node's
`system.run`, so it needs the grants in
[Workboard node setup](/plugins/workboard-node-setup#gateway-side); without
them the panel names the denial and still shows the committed rounds.

A node ticket's throwaway prototypes are self-contained HTML files the agent
writes under `docs/prototypes/` (for example `docs/prototypes/<ID>/flow.html`).
The card drawer's **Prototype** tab lists the `.html` and `.htm` files under
that directory in the node worktree that the running round added or changed
(newest first, same walk and grants as live screenshots) and those each round
committed there, and appears once at least one exists. A picker switches between files, and the chosen one
renders through the Control UI's HTML preview, the same one chat uses for HTML
files: the prototype runs on the Gateway's isolated sandbox origin, so its
scripts work but it cannot reach the Control UI, and the operator's
[`gateway.controlUi.embedSandbox`](/web/control-ui/chat#hosted-embeds) setting
applies (`strict` turns scripts off).
**Open in new window** opens the chosen prototype as its own Control UI page,
inside the usual Control UI navigation. The page reads the file again from its
link, so the link also works on another device signed in to the same Control
UI. The tab lists when the drawer opens, when the card imports a round, and on
**List again** or a board refresh; a ticket with no prototype yet shows the tab
once a later list finds one. Files over 2 MiB are refused.

A project's living UX flow reports are self-contained HTML files under
`docs/flows/` (for example `docs/flows/dictation.html`) that link to
screenshots by relative path, such as
`<a href="../screenshots/LIN-2.04/dictation-ipad-B.png">`. The card drawer's
**Flows** tab works like the Prototype tab for the `.html` and `.htm` files a
card's rounds changed there, live and committed, and appears once at least one
exists. Above the report it lists the screenshots the report links to, each
with where the card shows it from, first match wins: the node worktree while a
round runs, the card's own rounds (newest first), the cards it links with
`relates_to`, then the repository's default branch (the target's `baseRef`,
default `origin/HEAD`) as the Gateway's clone at `hostRepoPath` last fetched
it. A screenshot in none of them is marked **missing**. Clicking a screenshot
link inside the report, or its name in the list, opens that screenshot in a
new window; if the browser refuses the window, the tab shows a link to click.
Only relative links that resolve to an image under `docs/screenshots/` open:
any other relative link is named in a note under the list and not followed.
With `gateway.controlUi.embedSandbox: "strict"` the report runs no scripts, so
links inside it are not reported; use the list.

A screenshot opens as its own Control UI page (plugin page `screenshot`, with
the card, the source `live`, `base`, or a round number, and the file path in
its address), at full size. The **Screenshots** tab's images link to the same
page, so a copied screenshot link keeps working, also on another device signed
in to the same Control UI.

An agent's accept is refused for a pull request that adds, changes, or removes
a file under `docs/flows/`, in any of its rounds: flow reports are the
operator's to decide at every rung (see **Agent acceptance at rung b**). The
one exception is an automatic conflict round after the operator's own accept:
flow reports the operator accepted, still byte for byte as accepted, do not
need the operator again.

All three tabs show a card's own files plus those of the cards it links with a
`relates_to` link, each labeled "From <card title>" with its round. Only the
card's own outgoing `relates_to` links count; parent, child, and blocking
links schedule work and pull in no files, and a linked card contributes its
committed rounds only. An agent links a card to the one whose files it should
show with `workboard_reference`; an operator uses the Gateway method:

```bash
openclaw gateway call workboard.cards.link \
  --params '{"id":"<card>","targetCardId":"<other card>"}'
```

`type` defaults to `relates_to`. A link to a card that was deleted, or that has
no files of that kind, shows nothing.

A project board can carry the target once as
`orchestration.defaultTarget` through `workboard.boards.upsert`. New cards on
that board copy it, including cards an agent creates with `workboard_create`
or `workboard_decompose`; agent board tools cannot set or change it. A card
keeps its own target, opts out with `target: null`, and never inherits when it
has a non-scratch workspace or a linked session. Because only operators set
targets, a sandboxed agent's cards on that board still start: node dispatch
checks the dispatcher's access, not the access of the card's creator. Set
`orchestration.defaultAssignee` too, so those cards run under the project's
agent instead of the default agent.

To send some kinds of work to a different node, add label routes as
`orchestration.targetRoutes`, also set only through `workboard.boards.upsert`.
This board runs server work on a Linux node and everything else on a Mac:

```json5
{
  id: "voice-diary",
  orchestration: {
    defaultAssignee: "dev",
    defaultTarget: {
      kind: "node-claude",
      nodeId: "mac-node",
      repoPath: "/Users/factory/repos/voice-diary",
      worktreesRoot: "/Users/factory/worktrees",
      hostRepoPath: "/home/openclaw/repos/voice-diary",
    },
    targetRoutes: [
      {
        labels: ["class:server-fix", "class:feature", "class:refactor"],
        target: {
          kind: "node-claude",
          nodeId: "linux-node",
          repoPath: "/home/factory/repos/voice-diary",
          worktreesRoot: "/home/factory/worktrees",
          hostRepoPath: "/home/openclaw/repos/voice-diary",
        },
        // Optional: at most one server ticket runs at a time.
        maxConcurrent: 1,
      },
    ],
  },
}
```

A new card takes the target of the first route that shares any of its labels;
labels match exactly. A card with no routed label gets `defaultTarget`. Routes
follow the same rules as `defaultTarget`: a card's own target, `target: null`,
a non-scratch workspace, or a linked session skips them. Saving refuses a route
with no labels and a label that appears in more than one route. Pass
`targetRoutes: null` or `[]` to remove the routes. Routing happens only when a
card is created: changing a card's labels later, or the board's routes, does
not move existing cards to another node. The one exception is a route's node
pool, below.

A route's optional `maxConcurrent` (1 to 16) caps how many of its tickets run at
once on each of its nodes, inside the plugin-wide pool. Use it when a node can
run only one ticket at a time, such as a Mac with one simulator. A ticket counts
toward the route while it is `running` on one of the route's nodes and the
route is the first one that shares its labels. The cap and the labels are read
when a ticket starts, so it also holds cards created before you set it, and
relabeling a running ticket moves it in or out of the count. A scheduled pass
skips a ticket beyond it, and an operator's **Start** or a reopened ticket
[queues](#queued-starts) until one frees.

To spread a route's work over several nodes, list the others in order as
`alternateTargets`; the route then needs `maxConcurrent`, and each node may
appear only once. A new card still copies `target`, but when it first starts,
its claim moves it to the first of `target` and `alternateTargets` whose
`maxConcurrent` slots are not all in use, in the same transaction that counts
them, so two starts never take one node's last slot. Once the ticket has a
worktree on a node it stays there through questions, review, rework, retries,
and a restart after a stop. A card on a node outside the route is not moved,
and a card moved to another node takes that node's entry as its whole target.
The choice does not check whether a node is connected (claims run in the store,
which has no Gateway access): a start on an offline node fails and blocks the
card as with a single target, and its next start may pick the same node again.
A start that fails after creating the worktree but before recording it can
leave that worktree behind when the next start picks another node.

```json5
{
  labels: ["class:server-fix", "class:server-feature", "class:server-refactor"],
  target: { kind: "node-claude", nodeId: "linux-big" /* paths as above */ },
  alternateTargets: [{ kind: "node-claude", nodeId: "linux-small" /* paths as above */ }],
  // One server ticket per node: two run at once, the big node first.
  maxConcurrent: 1,
}
```

Saving a board that sets the target, the routes, or the assignee checks each
target `model` against that agent's `modelPolicy.allow` (the default agent when
no assignee is set) and refuses a model the agent may not run, naming both. Other board edits
skip the check, so a board whose agent policy narrowed later still saves; its
cards then block at start with the core `model not allowed` reason.

A board's `orchestration.classRungs`, also set only through
`workboard.boards.upsert`, sets the trust-ladder rung of each task class (a
card's first `class:<name>` label, keyed without the `class:` prefix). A class
not listed is at rung a. Rung c is for classes trusted to merge their own
PRs: it runs every round the way rung b does (standards review, agent
decision, sampling), plus the board's cross-verifier (see below), and
Workboard merges a PR an agent accepted at c itself (see
[Auto-merge at rung c](#auto-merge-at-rung-c)):

```json5
{
  id: "voice-diary",
  orchestration: {
    classRungs: {
      docs: { rung: "b" },
      // Every PR of a rung b security class is read by a person.
      security: { rung: "b", sampleEvery: 1 },
    },
  },
}
```

`sampleEvery` (1 to 100, default 3) sizes the human review sample of PRs an
agent accepts at rung b (see **Accept** below). Saving replaces the whole map; `classRungs: null` or `{}` removes it. Saving
refuses more than 50 classes, a name with the `class:` prefix or longer than 34
characters, a rung other than `a`, `b`, or `c`, and a `sampleEvery` that is not an
integer from 1 to 100.

Each entry also carries `since`, the epoch ms when the class last changed rung.
The store stamps it when a save moves the class to another rung (an unlisted
class counts as rung a, so listing it at `a` is no change) and carries the
stored value on every other save, including one that omits it. An explicit
`since` overrides both, to backfill a change made before stamping; saving
refuses one that is not an integer from 0 to now. Each start, rework, answer, or retry reads the rung from
the board and records a rung b or c round as `rung: "b"` or `rung: "c"` on
the node worktree, so promoting or demoting a class applies from the next
round on, never to one already running. An agent decides a round that ran at
b or c while its class is at b or c. A rung b or c round's brief asks the session to run a reviewer
subagent against the repository's `CODING_STANDARDS.md` before its `done`
report, address the findings, and report them (see **Report** below).

A board's `orchestration.operatorDelegate`, operator-set the same way, names
the agent that decides rounds for you on this board:

```json5
{
  id: "lindra",
  orchestration: {
    operatorDelegate: { agentId: "chef", automationJobId: "<chef job id>" },
  },
}
```

The delegate decides only the rounds you decide: a round whose class is at
rung a, or one that ran before its class reached b. Its move of such a round
counts as yours. It waits for the same verification and verdict you wait for,
records no `sampled`, and opens the draft PR the way your accept does. Its own
`Verdict:` comment does not end that wait, so if you make the board's reviewer
agent the delegate, its rounds become decidable only at the readiness
deadline. Like any agent, it cannot accept a pull request that changes a flow
report; you decide those. It can
also move the round to `todo` from review to rework it, after a comment that
says what should change (a comment that starts with `Verdict:` is not
feedback). Each decision adds a Workboard comment such as "Accepted by chef
for the operator (board delegation).", which the [board feed](#board-feed)
posts too. At rung b or c the delegate is one more agent under the agent
rules, and any other agent is still refused at rung a. The delegate reads the
verdict and verification before it decides, so its rounds leave the blind
agreement counts (see [Trust KPIs](#trust-kpis)). With `automationJobId` set,
a `Verdict:` comment from another agent that makes such a round ready to
decide runs that job right away, once per verdict. A verdict posted before
its round's verification ended runs nothing, and the job's own schedule picks
the round up. A node ticket PR that Workboard records as merged, whether
merged on GitHub and seen by the PR state sync or merged by Workboard itself,
also runs that job once, so a merge that unblocks the board's next work does
not wait for its schedule. Saving refuses an `agentId` that is not a canonical agent id:
up to 64 lower-case letters, digits, `_`, or `-`, starting with a letter or
digit. `operatorDelegate: null` takes the delegation back,
from the next move on.

The delegate can also fix two things that otherwise wait on you:

- **A docs card with a code change.** With `workboard_move`, the delegate may
  swap `class:docs` for one class the board holds at rung a in `classRungs`,
  other than `security`, `web-security`, and `evaluation`. It may not add a
  class to an unclassified card, swap one code class for another, or go back
  to `class:docs`. Rung a is the strictest gate, so the round waiting in
  review still waits for your decision, made by you or the delegate. The swap
  adds a Workboard comment such as "Relabeled class:docs to class:logic by
  chef for the operator (board delegation).". The dispatcher routes the
  card's next round on the new class.
- **A verification that gave no answer.** `workboard_reverify` re-runs the
  verification of a round waiting in review, as `workboard.cards.verify`
  does, when the verification ended with `error` or its summary starts with
  `No full-suite proof:`. The delegate may do this once per round. The round
  records it as `reverifiedBy`, and a second request is refused, so the
  round comes back to you.

Both are refused for every other agent. `workboard_reverify` is optional, so
add it to the delegate's `tools.allow`.

A board's `orchestration.agentStarts`, operator-set the same way, lets one
agent start the board's node tickets with `workboard_start`:

```json5
{
  id: "lindra",
  orchestration: {
    agentStarts: { agentId: "chef", perDay: 2, rungs: ["b", "c"] },
  },
}
```

The agent starts only a node ticket's first round, or restarts a first round
whose session settled without any report (such as one a Gateway restart
cancelled) in the worktree it left, only of a class at one of
`rungs` (a class without a rung is at a), and at most `perDay` (1 to 50)
times in any 24 hours on the board. Its start joins the
[start queue](#queued-starts) the way your **Start** does: the card waits for
its parents' PRs and a free slot, and starts oldest request first. The start
adds a Workboard comment such as "Started by chef (agent start 1 of 2 in 24
hours)", and the card keeps `agentStart` (the agent and when it asked), which
a raw metadata patch cannot set. A refusal names the limit: another agent, a
class at another rung, a ticket whose round reported (you or its review decide
the next round), a round that did not end in a session that settled without a
report, such as one that ended with a run error, reported after the idle sweep
blocked it, or that you stopped (only you restart it), or the ceiling, with the
time the next start is possible. A restart counts toward the ceiling like a start, and so does a
start request that was cancelled, for example by moving the card to backlog. A
start whose node went away before the round reported is
[queued again once](#queued-starts) by the board, and the retry takes no slot
of its own. Saving refuses an `agentId`
that is not a canonical agent id. `agentStarts: null` takes the grant back.
`rungs` reads the board's class rungs and the card's `class:` label, so it
binds only an agent that cannot change them: leave `workboard_class_rung` out
of that agent's tool policy, since it can set any class to any rung.
The [trust KPIs](#trust-kpis) count agent-started tickets apart in
`agentStarted`.

A board's `orchestration.verifier`, operator-set the same way, runs an
independent verification of every imported round (see **Verification**
below): `{ agentId: "verifier", model: "openai/gpt-6-sol" }` names the agent
whose session verifies and the `provider/model` it runs on, which should
differ from the ticket model so the proof is re-executed by another model.
Its optional `fallbacks` (up to 5 `provider/model` entries, each different
from `model` and from the others) start the session, in order, when the
Gateway refuses `model`, for example while its account is in a rate-limit
cooldown: `{ agentId: "verifier", model: "openai/gpt-6-sol", fallbacks:
["ollama/kimi-k3:cloud"] }`. A model whose session starts but whose run
fails before doing any work (a provider error such as a 429 usage limit,
with no tool result) also moves on: the verification starts a fresh session
on the next model. The verification records and its comment names the model
that ran; when every model is refused or fails that way, the verification
did not run (see **Verification** below). Saving refuses an empty `agentId` or a model that is not
`provider/model`; `verifier: null` removes it. Without it no round is verified.

A board's `orchestration.crossVerifier`, the same shape, adds a second,
independent verification for rounds that ran at rung c (never a probe). It
runs only after the round's verification passed, one after the other so the
two never share the node's build caches, and an agent's accept at c needs
both to pass where the round was cross-verified (see **Accept** below).
Rounds at a or b never run it, so it
costs nothing below c. Pick an agent or model other than the verifier's, such
as `{ agentId: "verifier-claude", model: "anthropic/claude-opus-5-5" }`
beside a Codex verifier. Its optional `sampleEvery` (an integer from 1 to 100) cross-verifies every reworked rung c round and 1 in `sampleEvery` of
the others, chosen by the card id with its own salt, so the cross-verified
cards are not the ones the review sample picks; without it every
rung c round is cross-verified. The pick is made at the round's import and
stamped as `crossVerify` on the handoff, so a `sampleEvery` change applies
to rounds imported after it. Saving refuses a `crossVerifier` without a
`verifier` and a `sampleEvery` on the `verifier`; `crossVerifier: null`
removes it.

A board's `orchestration.preview`, operator-set the same way, runs each
imported round on its node while the card waits in review and serves it on
the tailnet, so you can try the change from any device before deciding (see
[Review previews](#review-previews)): `up` and `down` are argv arrays run
without a shell, and `ports` is the range previews take ports from.
`{port}` and `{card}` (the card id's first 8 characters) are substituted in
every element. The optional `env` maps environment variable names to
`store` SecretRefs that only `up` receives (see
[Preview credentials](#preview-credentials)). Saving refuses an empty argv,
ports outside 1024 to 65535 or with `from` above `to`, an `env` name that is
not upper-case letters, digits, and underscores, an `env` value that is not a
`store` SecretRef, and more than 32 `env` entries; `preview: null` removes it.
Changing `env`, or changing `up` or the board's `orchestration.env` while the
board has `env`, needs `operator.admin`; `operator.write` callers can edit
everything else.

A board's `orchestration.env`, operator-set the same way, holds the project's
non-secret variables, such as a self-hosted inference server's URL or a model
name. Before each round Workboard writes them as `export` lines to the
worktree's `.claude/workboard.env`, kept out of `git status` by the clone's
`info/exclude`, and a board without `env` removes the file. The node profile's
Claude Code SessionStart hook appends that file to `$CLAUDE_ENV_FILE`, so
every command the session runs has them without a variable prefix, which the
node's Bash allow rules would not match. The worktree's own Claude settings
can't carry them: OpenClaw runs Claude Code with user setting sources only. The ticket brief and every
verification brief list them under **Project environment**; the verifier sets
them for the commands that need them. The review
preview's `up` gets them as environment, beneath `preview.env`, which wins on
a shared name. Board reads carry the values, so a credential belongs in
`preview.env` instead. Saving refuses a name that is not upper-case letters,
digits, and underscores, a value that is not one line of at most 1000
characters, and more than 32 entries; `env: null` removes it. A save
replaces the whole map, so send every variable the board keeps. Agent board
tools cannot set it. On a board with `preview.env`, changing `env` needs
`operator.admin`, since `up` runs with the secrets and a changed address
could send them elsewhere. The node's environment policy for `up` (see
[Preview credentials](#preview-credentials)) applies to these names too, so a
refused name such as `HTTP_PROXY` or `HOME` fails every preview start.

```bash
openclaw gateway call workboard.boards.upsert --params \
  '{"id":"lindra","orchestration":{"env":{"LINDRA_TEXT_URL":"http://192.0.2.17:11434"}}}'
```

A board's `orchestration.links` and `orchestration.secrets`, operator-set the
same way, fill the board header's project-info popover in the Control UI. The
popover opens from the button beside the Architecture button and shows, for
that board only, its `links`, its plain `env` (read-only), the names of its
`preview.env` secrets, and its revealable `secrets`. It appears when the board
has any of them. Both lists are navigation for the operator: they never reach a
ticket brief or a verification brief, and agent board tools cannot set them.

- `links` is a list of up to 20 `{ label, url, group? }` entries. `label` is 1
  to 60 characters, `group` 1 to 40, and `url` an `http` or `https` URL of at
  most 2000 characters; `javascript:` and other schemes are refused. Changing
  `links` needs `operator.write`.
- `secrets` is a list of up to 20 `{ label, name, group? }` entries, with the
  same `label` and `group` limits and no repeated `name`. `name` is a
  secrets-store entry name, the same rule as a store SecretRef `id`; the board
  holds only the name. Each `name` starts with the board's `key` and an
  underscore (`LIN_TEST_TOKEN` on a `LIN` board), so a board without a key
  lists none, and account-wide entries such as `GH_TOKEN` or `BRAVE_API_KEY`
  can never be listed or revealed. A `key` change that would leave a listed
  name unprefixed is refused. Changing the list needs `operator.admin`, like
  `preview.env`.

Entries of `links` and `secrets` that share a `group` render under one heading
in the order listed, and entries without one under **General**. `links: null`
or `secrets: null` (or an empty list) removes them.

```bash
openclaw gateway call workboard.boards.upsert --params \
  '{"id":"lindra","orchestration":{"links":[{"label":"Test","url":"https://test.example.ts.net:8780","group":"Test"}],"secrets":[{"label":"Test token","name":"LIN_TEST_TOKEN","group":"Test"}]}}'
```

A listed secret shows masked. A client with `operator.admin` sees a **Reveal**
button that calls `workboard.boards.revealSecret` with `{ boardId, name }` and
gets `{ value }`. The method needs `operator.admin`, refuses a `name` the board
does not list, resolves the value from the secrets store with the Gateway's own
providers (the default `store` alias), refuses when the connection closed during
the lookup, and logs the board, the secret name, and the connection (never the
value). The Control UI hides the value again after 30 seconds or when the
popover closes. A secret missing from the store fails with the fix: store it
with `openclaw secrets store set <NAME>`. These board-named entries are the
only store secrets any method returns; every other `secret` entry stays
write-only.

The plugin passes the session no tool restriction: the agent's own tools are
the boundary. `agentId` must name a dedicated agent that has only `exec` and
`process`, runs its commands on the node, and never falls back to another
model on its own, so a verdict always comes from a model the board names
(`model` or one of its `fallbacks`):

```json5
// openclaw.json
{
  agents: {
    entries: {
      verifier: {
        model: { primary: "openai/gpt-6-sol", fallbacks: [] },
        tools: { allow: ["exec", "process"], exec: { host: "node" } },
      },
    },
  },
}
```

1. **Start:** the dispatcher fetches `origin` in the node clone, creates branch
   `factory/<cardId>` at `baseRef` (default `origin/HEAD`) in
   `<worktreesRoot>/wb-<cardId>`, and starts the session there. A retried
   start (after a failed, stopped, or usage-limited run) continues in the
   worktree the earlier launch left, from the original base. It records what it
   found as `reusedFrom` on the worktree (HEAD, commits since the base, up to 50
   uncommitted paths), and the brief's **Previous attempt** section names how
   the last run ended, with its error cut to 300 characters, and tells the
   session to inspect that work and continue instead of starting over. The
   first round's brief lists the last five comments an operator or agent wrote
   before it started in full under **Comments on this ticket**; the recent
   comments list shortens each comment to 400 characters.
2. **Report:** the session ends with a `workboard-report` block whose text
   fields are Markdown. A retry turn the Gateway runs in the same session
   after a stuck-session abort reports for the same round. A `done` report
   with passing proof starts the import. Its optional `headline`, one to
   three plain sentences for the operator (capped at 400 characters),
   replaces the card's [summary](#card-fields) in the same write; the longer
   `summary` is posted as a comment. A report without a headline leaves the
   summary unchanged. A `needs_input` report waits for an answer (see
   **Questions**), and a `grill` report hands a grilling off to its own
   session (see **Grilling**).
   Anything else blocks the card,
   including a `done` report with any `failed` proof entry. The brief tells the
   session to record red-first evidence (a test that failed before the fix) in
   the note of its passing entry. A rung b round's report also carries
   `"review": {"items": [{"path": "…", "line": 1, "rule": "…", "body": "…", "fixed": true}], "note": "…"}`,
   one item per reviewer finding: a repo-relative `path`, a 1-based `line`
   (for an open finding, its line number in the file at the round's final
   commit), the `CODING_STANDARDS.md` rule, and a one-line `body`. A review
   with no findings sends `"items": []`. The counts derive from the items.
   An item is dropped when it has no `path`, a `path` over 160 characters,
   or a `path` that is not repo-relative (absolute, with a `..` segment, or
   with a control character), or when it has no positive integer `line` or
   no `body`. A leading `./` is removed from the path. When items are
   dropped, the review note ends with `(N malformed findings dropped)`, so
   a review whose items were all malformed does not read as clean. A
   session resumed under an older brief may send
   `{"findings": n, "fixed": n, "note": "…"}` instead, which is still accepted.
   The review is recorded as a passed `standards review` proof entry whose
   note gives the counts, and on the round as `review` (see `rounds` in
   `workboard show --json`), keeping at most 12 items, open findings first,
   with cells cut to a short length. A `done` report without it blocks the
   card. Fewer fixed than found is recorded, not blocked.
   **Decision trail:** any report may carry an optional `decisions` array,
   one row per decision point or checkpoint of the turn (a fork chosen, a
   unit verified, a pivot or revert, a blocker):
   `{"ts": "…", "phase": "…", "decision": "…", "why": "…", "evidence": "…", "result": "…"}`.
   `phase` and `decision` are required; `evidence` is a pointer such as a
   commit SHA, `file:line`, or a command. Each cell is cut to one line and a
   short length, rows without a phase or a decision are dropped, and a round
   keeps its newest 30 rows within about 3,000 characters. Rows append to the
   round's trail across its reports (questions, answers, re-runs), so a
   blocked report's trail is kept too.
   **Questions:** a `needs_input` report posts its questions as a card
   comment and moves the card to `review`, keeping the node worktree. To
   answer, add a comment and move the card to `todo`. The same session resumes
   in the same worktree, and its brief carries the answer in full. When that
   start fails and the card is started again, the retry's brief still carries
   the answers; a rework round's retry keeps its review feedback the same way. A move to
   `todo` without a newer comment, or a move to `done`, sends the card back to
   `review` with a comment naming the next step. When the board has an
   automation job, the end of the ticket's turn nudges it, so the assignee
   agent can answer. An agent that passes the questions to the operator
   instead calls `workboard_escalate`, which records `escalatedAt` on the round
   (no comment, no move), so later automation runs can skip it; the next
   questions round starts without it. The trust KPIs count answered question rounds. A round an
   operator answered (a comment from the Control UI or the Gateway) is a human
   touch; a round an agent answered with `workboard_comment` is not.
   **Grilling:** when a ticket needs a back-and-forth with you to align on
   what to build (specification, scope, domain terms), the session does not
   grill you itself. It ends a turn with
   `{"outcome": "grill", "summary": "<handoff>"}`, where the handoff is
   readable Markdown: what it researched (facts, files, decisions already
   fixed), what is settled, the open frontier, and the first question with
   its recommended answer. The session decides when to grill; no card
   setting turns it on. The handoff is appended to the card's `grilling.md`
   attachment as `## Handoff N` (one log per card, rewritten in place and
   capped at 256 KiB: an entry that would pass the cap is cut with a note),
   and the card moves to `review` with stage `grilling`. The board's
   automation job is not woken for a grilling, and comments are not answers.
   The node handoff pass then creates the grill session: a normal session of
   the card's agent on the Gateway (not on the node, no worktree), with that
   agent's own model, under the key `agent:<agentId>:grill-<cardId8>-<N>` and
   the name `Grill <card title>`, in the session group **Grilling** (created on first use). Its first message carries the card title,
   the handoff, and the rules: interview you with the `grilling` skill
   (rounds of numbered questions, each with a recommended answer; install it
   in the agent's skills, it is not bundled), look facts up itself, build nothing, and when you
   confirm a shared understanding, write the result handoff (settled
   decisions, agreed terms, open risks, what the ticket session should do
   next) and call `workboard_grill_done` with it. Workboard records the key
   on the card's grill (`grill.sessionKey`) and posts a comment naming the
   session. When the full log cut the handoff, the first message says so and
   points the session at the card (`workboard_read`) and the log instead. A
   pass that finds the round's session already ran a turn records it without
   sending the handoff again. If the session cannot start, the card is
   blocked with the reason; a move to `todo` brings it back to `review` and
   the next pass tries again.
   You grill in that session like in any other chat. The card's **Grilling**
   tab shows the log, **Open grill session**, and **End grilling**, and a
   grilling card opens on that tab. On the card's own session the session
   chip reads "Grilling — in Grill <card title>" and opens the grill session;
   that session stays read-only, and a turn that runs there while the card
   grills reports nothing.
   `workboard_grill_done {handoff, cardId?}` ends the grilling. Only the grill
   session recorded for the card's live grilling may call it; any other
   session is refused. It logs a `## Result` entry
   `**settled in the grill session** (<time>)` with the handoff, closes the
   grill, and moves the card to `todo`, so the ticket session resumes in the
   same worktree under `## Grilling ended` with the result, to carry out the
   ticket and end with `done`, `blocked`, or `needs_input` rather than grill
   again. End grilling calls `workboard.cards.grill.end {id}`: it reads the
   grill session's last assistant reply with `chat.history` and ends the
   grilling the same way with that reply as the result
   (`**ended by the operator**`, or "No result was handed back." when the
   session has not replied); the resumed brief says that result is the grill
   session's last reply and may be an open question rather than a decision.
   The Gateway refuses it while the grill session
   runs a turn ("The agent is still replying in the grill session; end the
   grilling when it has answered."), and unless the card is grilling. A move
   to `done` while the card is grilling does the same as End grilling, since
   there is nothing to publish yet, once the grill session is not replying:
   until then the card waits in `done` with the grilling live, and a later
   handoff pass or the sweep ends it. An ended grilling moved to `done` before
   it resumed goes back to `todo` the same way. A run that started before a
   round's claim never reports for that round. A move to `todo` while
   grilling goes back to `review` with a comment naming the grill session and
   End grilling. A `done`, `blocked`, or `needs_input` report of a claimed
   round closes an open grill with an `## Outcome` entry naming what the card
   got, so a `done` report the import refuses for its proof closes it
   `blocked`; after the grilling ended it only clears what is pending. The
   log stays on the card: the metadata budget and the 20-attachment cap drop
   other attachments first, and deleting `grilling.md` is refused.
   A card waiting on a `needs_input` round shows **Grill this** beside its
   stage. It calls `workboard.cards.grill.questions {id}`, which hands the
   round to a grill session as a `grill` report would: the handoff is the
   last `**Needs input:**` comment and every comment after it, and the card
   continues exactly like a grilling the session started. The Gateway refuses
   it unless the card waits in `review` on a questions round.
3. **Import:** the node bundles the branch to `<worktreesRoot>/wb-<cardId>.bundle`
   and the Gateway fetches it with File Transfer, so the node's
   `allowReadPaths` must cover `<worktreesRoot>/*.bundle`. The host clone
   fetches `origin` when it lacks the base commit and runs `git diff --check`
   over the ticket's commits (a rework round: only the round's own commits,
   not what a reviewer pushed). A failure adds a failed `import check` proof
   entry and blocks the card with the command first and the output in a fenced
   code block, which counts as a block in the trust KPIs; a re-run fixes it with a new commit in the same node worktree
   and imports again. Otherwise it creates `factory/<cardId>` (never moving an
   existing branch), the node worktree is removed, and the
   card moves to `review` with its claim released. The import records the
   round's changed files from `git diff --numstat -M` over the same range
   as the check: the files with the most changed lines, up to 30 and about
   1,500 characters of paths, each with its added and deleted lines (or
   `binary`) and a rename's old path, plus totals over every file. A round
   that merged its base branch is diffed from git's automatic merge of its
   start with what it merged in, so the list holds the round's own commits
   and conflict resolutions, not the base branch's changes. The record keeps
   the round's start commit; each clone that diffs the round, the host clone
   for the Changes view and the node clone for the verifier, rebuilds that
   merge itself. When that
   diff fails, the import still completes and the Gateway logs a warning. A
   card keeps the facts of its last five rounds; when the card's metadata
   outgrows its 48 KiB budget, round facts are dropped first, oldest round
   first, before comments or proof. The oldest round loses its decision
   trail, then its review items, and goes only after that, so its review
   findings outlast its decision trail. When the board has an
   automation job, reaching `review` nudges it, so the assignee agent can
   give a shadow verdict (see [Trust KPIs](#trust-kpis)). A first round that
   reports done without committing anything (a report-only round, such as
   "could not reproduce") has nothing to bundle: the import adds a skipped
   `bundle import` proof entry, clears the handoff, removes the node worktree
   and branch, and moves the card to `review` with its report. Moving it to
   `done` closes it without a PR, and the trust KPIs count it neither
   imported nor accepted. No verification runs for it.
   **Verification:** on a board with an `orchestration.verifier`, the import
   does not nudge the automation yet. The handoff pass first creates a
   detached worktree of the imported head in the node clone,
   `<worktreesRoot>/verify-<card8>-r<round>`, and a session of the verifier
   agent on the verifier model (key `agent:<agentId>:verify-<card8>-r<round>-v<n>`,
   where `n` counts the round's earlier runs, so each run is a fresh session;
   session group **Verification**) with the node as exec host and that
   worktree as working directory, so its commands run on the node. The
   session's brief is blind to the author: the ticket title, the card notes
   (the spec and its Proof section), the round's range as the node clone
   resolves it (for a round that merged its base branch, its first-parent
   commits and a diff from the rebuilt merge; when git on the node cannot
   rebuild it, or the recorded start is not in the node clone, the brief says
   which fallback range it gives instead), node, and working
   directory, and never the ticket session's summary, proof, decisions,
   review, or verdict. It tells the verifier to re-run the proof the notes
   name (each command as one exec call whose result it waits for, never a
   background script of its own polled with sleeps, never a step re-run once
   its result is known; where the proof runs a suite on the base commit only
   to show it was green before, the head first and the base only when the
   head fails), then try to break the change (acceptance criteria with a `file:line`
   or a command, sibling entry points, async/cancel/restart state, interface
   boundaries, drift against docs or ADRs), that throwaway probes in the
   worktree are fine but committing, pushing, or touching other worktrees is
   not, that a build cache outside the worktree a proof names (such as an
   `xcodebuild -derivedDataPath <dir>`) becomes `<dir>-verify`, so it neither
   waits on ticket sessions' builds nor starts cold each time, that a proof
   run on a named simulator runs instead on a simulator the verifier creates
   (`verify-<card8>-r<round>`) and deletes before its reply, so it never
   shares one with a ticket session's test run, that `Operator-run` proof and style preferences are not failures,
   that a failure beyond the failure scope (the notes' `Failure scope:` line,
   else one fault at a time, a client cancellation, or a restart; two
   simultaneous faults or a destructive admin operation racing the change are
   beyond it) goes in the summary under `Beyond scope:` with a proposed
   follow-up card instead of a finding, and to end with exactly one
   `workboard-verification` block:
   `{"verdict": "pass|fail|error", "summary": "…", "findings": [{"path": "…", "line": 1, "body": "…"}], "visual": {"verdict": "looks_right|problem|not_checked", "screenshots": [{"path": "…", "shows": "…", "verdict": "looks_right|problem"}]}}`.
   When the proof captures screenshots, the brief tells the verifier to look
   at each one: in one Code Mode `exec` script it downscales each PNG to a
   JPEG no wider than 800 px on the node
   (`sips -Z 800 -s format jpeg -s formatOptions 65 in.png --out out.jpg`),
   base64-encodes it, and passes the `data:image/jpeg;base64,…` URL to Code
   Mode's `image()` helper, so the images come back to the model as image
   blocks without a new tool. `sips` and `base64 -i` are macOS commands; on
   a Linux node the verifier records `not_checked` unless it finds an
   equivalent. The brief also keeps what the verifier saw on screenshots out
   of `summary` and `findings`, except a defect the proof shows by other
   means (a crash, a wrong accessibility tree, a failing test). The `visual` part records, per screenshot, its
   path, what it shows (the selected tab, the text, the filled button, an
   alert, the dark-mode colors), and `looks_right` or `problem`, plus an
   overall visual verdict (at most 12 screenshots). The visual check is
   operator-run: the visual part never changes `verdict`, and a round with no
   screenshots, or a session that cannot show itself an image, records
   `not_checked`. A missing or malformed `visual` part is `not_checked`.
   The verifier reports `error` when it could not finish the proof (its node
   went away, a tool or simulator kept failing) without finding a defect; the
   result keeps its summary, drops any findings, and the operator re-runs it.
   The card holds its node-ticket slot while the verification runs (one build
   at a time on the node). Once the session has no active run, the pass reads
   the block from its last reply; a missing, doubled, or invalid block starts
   one retry (see **Report retry**) and, if the retry fails the same way, is
   the verdict `error`. It records the result on the node worktree as
   `verification` (`phase: "done"`, the verdict, summary, up to 12 findings,
   the visual read, the model), removes the verify worktree (a failure only
   warns), posts one card comment from `agent:<agentId>` whose first line is
   `**Verification:** pass|fail|error (<model>)` followed by the summary and
   findings, and only then nudges the automation. A session that cannot be
   created records `error` right away, so the card is never held by a
   verifier that cannot run.
   **Model fallthrough:** a session whose run ended on a model or provider
   error before doing any work (its history has no tool result, and its last
   reply is the run's failure notice or an assistant message that stopped on
   `error`) does not settle while the round still waits in review: the pass
   starts a fresh session on the verifier's next configured model, with the
   same brief and verify worktree and the key suffix `-f<n>` (`n` counts the
   models that failed). The running record lists the models tried before it
   as `failedModels` (`{model, error}`, refusals included).
   **Report retry:** a reply without exactly one valid block does not settle
   while the round still waits in review: the pass starts one fresh session on
   the same model, with the same brief and verify worktree and the key suffix
   `-p1`; the running record carries `reportRetry: true`. When the retry also
   yields no valid block, the record is an `error` with `reportMissing: true`
   and a summary that starts `Verifier proof is missing: no valid report after
   one retry.` The comment says so, the round proceeds to the operator's own
   review, and an agent's accept is refused as for any `error`. The trust KPIs
   count the round as neither verified nor scored. When the round was already
   decided, archived, or reworked, or the verifier was removed, no retry
   starts: the record has `reportMissing` and the summary omits "after one
   retry". The retry verifies the round head again: the pass resets the
   verify worktree and removes untracked files before it starts. Unlike `notRun`, the operator may decide it without
   a re-run.
   **Did not run:** when no model is left, the record is an `error` with
   `notRun: true` and a summary that starts `Verification did not run:` and
   names each model with its error. Unlike an `error` from a verifier that ran
   but could not finish the proof, a not-run round cannot be accepted until
   `workboard.cards.verify` re-runs it: the operator's move to `done` is
   refused ("This round's verification did not run: no verifier model could
   do its work. Re-run it with workboard.cards.verify once a verifier model is
   available, then decide."), also past the 30-minute readiness deadline. A
   move to `todo` or `ready` to rework it is not gated. A record whose head or round is not the imported
   round's is stale: it gates nothing and the next import replaces it.
   **Cross-verification:** on a board with an `orchestration.crossVerifier`,
   the import of a rung c round in its sample (see the setting above) also
   records `crossVerify: true`, and once its
   verification passed the same pass starts the cross-verifier the same way
   (same brief and verify worktree path, key
   `agent:<agentId>:verify-<card8>-r<round>-x<n>`), writing its record to
   `crossVerification` and its comment from its own agent. The automation is
   nudged only after it settles; a verification that did not pass nudges it
   at once, with no cross-verification. Its finish is recorded as the round's
   `cross_verification` [review decision](#review-decisions). It has
   no visual read and no trust KPI yet.
   `workboard.cards.verify {id}` (`operator.write`) drops a finished
   verification of a card in review on an imported round, and its
   cross-verification, and the next pass verifies it again in a fresh
   session: the way back from `error`. A
   verification still running when the round is decided, the card archived,
   or a rework round launched settles the same way once its session ends,
   and holds the card's node-ticket slot until then; a round published before
   its verification finished carries none. At rung a the verification is
   blind like the shadow verdict (see [Trust KPIs](#trust-kpis)): operator
   reads replace every verification comment since the import with a notice
   and leave the finished record out until the round is decided; a running
   record stays visible, and agents read the card whole. A record that did not
   run carries no result, so operator reads show it and its comment at every
   rung. The verifier session
   itself is listed in the Gateway's sessions under the **Verification**
   group and is readable there, so an operator who wants a blind decision at
   rung a does not open it before deciding.
   **Visual check:** the verifier's visual read is blind at every rung until
   the operator records their own look at the screenshots: every agent tool
   and operator card read leaves `visual` out of the record, and the
   `**Verification:**` comment never carries it. Operator reads carry
   `visualCheck: {round, check?}` once the imported round's verification
   finished, even at rung a while the record itself is hidden.
   `workboard.cards.visualCheck {id, verdict: "looks_right"|"problem", note?}`
   (`operator.write`) records the check on that verification, once per
   record: a second check is refused until `workboard.cards.verify` re-runs
   the verification, whose new record takes a fresh one. It is also refused
   while the verification runs, for a stale or missing record, and on an
   archived card. Recording it reveals the read on card reads, and posts one
   operator comment: `**Visual check:** operator <verdict>`, the note, then
   `**Verifier:** <verdict>` (`no visual read recorded` for a record finished
   before the verifier wrote one) and the verifier's line per screenshot. The
   Screenshots tab then shows the recorded check read-only. At rung a, until
   the operator decides the round, operator reads show that comment with only
   the operator's verdict and note, and the verifier part reads
   `revealed when you decide this round`; once decided, the whole comment
   shows. At rung b it always shows whole. `dev` reads the comment whole, so
   at rung a it sees the operator's check before its shadow verdict; this is
   accepted, as a free-form operator comment has the same effect. Recording the
   check writes `visual: {verifier, operator}` on the round's `verification`
   [review decision](#review-decisions); a round decided without a check carries
   no visual, the next import replaces the record, and the verifier's read is
   never revealed.
4. **Accept:** moving the card from `review` to `done` pushes the imported
   commit from the host clone to its GitHub origin and opens a draft PR, or
   reuses an open one for the branch. When the branch has no open PR but a
   merged one whose head is the accepted commit, as after a rework round that
   made no commits, nothing is pushed and no PR is opened: the card records the merged PR and gets
   a comment saying so. A rework round whose own commits are only merges,
   such as a conflict round that merged the base branch, finishes the same
   way on its own PR once that PR is merged at any head, for example after
   someone resolved the conflict by hand while the round waited in review.
   A round with a commit of its own still pushes, and is blocked when the
   push is refused. The PR
   URL is recorded as proof. When
   the card's `sourceUrl` is a GitHub issue URL, the PR body says
   `Closes <owner>/<repo>#<n>`, so merging the PR closes the issue. A
   failure, such as a missing [token](#configuration), blocks the card with
   the reason, including GitHub's validation errors; move it to `done` again
   to retry, or to `todo` to rework the round instead. Archive a card instead of
   moving it to `done` to close it without a PR.
   **Agent acceptance at rung b:** an agent moves an imported ticket to `done`
   with `workboard_move`; an accept through `workboard_release` with a status
   or `workboard_complete` is refused, because only `workboard_move` runs the
   base branch check first. The move succeeds only when the
   card's class is at rung b on the board at that moment, the round itself
   ran at rung b, and an agent posted `Verdict: accept` or
   `Verdict: rework: <finding>` since the import. On a board with a
   `verifier`, an accept also needs the round's verification to have passed:
   the move is refused while it runs ("The verification is still running; wait
   for its comment."), after a `fail` ("The verification failed: <summary>.
   Post `Verdict: rework: …` and rework it."), after an `error` ("The
   verification could not finish (<summary>). Leave the card in review; the
   operator decides or re-runs it."), and after a verification that did not
   run ("The verification did not run (<summary>). Leave the card in review;
   the operator re-runs it."). A round whose import stamped
   `crossVerify`, while the board still has a `crossVerifier`, also needs its
   cross-verification to have passed, with the same refusals naming the
   cross-verification. An accept of a pull request that adds, changes, or
   removes a file under `docs/flows/` is refused whatever the rung, naming the
   files ("This pull request changes a flow report
   (docs/flows/dictation.html), so the operator decides it. Leave the card in
   review."). The check covers everything on the ticket's branch since it left
   the default branch, read against the base branch the accept's merge check
   fetched, so a flow report from an earlier round still counts after a rework
   round that left it alone; a pull request that cannot be checked is refused
   the same way. The carry applies only to automatic conflict rounds after the
   operator's own accept: when the operator's own newest decision (a
   delegate's decisions do not count) accepted an earlier round, and the PR
   state sync opened every round since for a base conflict
   (`rework.conflictRounds`), a report that the pull request also changed at
   the accepted round, whose bytes at the new head match that round's imported
   head, and that the base branch left alone in between, counts as accepted.
   An operator's reopen of the published card, or any rework an agent or the
   delegate sent back, ends the carry. When the base fetch failed or the merge
   check could not run, the carry applies only if no commit since the
   accepted head touches `docs/flows/`. Any other added, changed, removed, or
   renamed report still needs the operator, including a flow report a merge
   kept at its old bytes over a base-branch change. The
   accept's comment (or the delegate's notice) names the carried reports and
   the round and head they were accepted at ("The flow reports (…) are
   unchanged since the operator accepted round 1 at ab8f3c94c2dc."). An accept
   of a rework round that added no commit to a PR head that conflicted with
   its base when the round started (`rework.baseConflict`) is refused too
   ("This round added no commit to its PR head, which conflicts with its base
   branch. …"); its import already left a comment saying so for the operator.
   Any other accept checks the head against its base branch's current tip,
   on the Gateway host at the accept: it fetches the base branch into the
   private ref
   `refs/workboard/base/<branch>` (no `FETCH_HEAD`, no remote-tracking update,
   so it cannot collide with the bundle import's `git fetch origin`) and runs
   `git merge-tree --write-tree` (git 2.38 or newer). The check runs before
   the move's write joins the store's write queue, so a slow fetch holds up
   only the agent that moves, not other cards' writes. A conflict refuses the
   accept and names up to 10 files ("This round's head conflicts with
   origin/main in parser.py. …"). Each git call of the check is bounded to
   30 seconds. When the fetch fails, the check runs against the last fetched
   `origin/<branch>` and says so, in the refusal or in a card comment on the
   accept. A base ref that names no `origin/` branch, such as a pinned commit
   or a local branch, is used as is, unfetched. When merge-tree cannot run,
   the accept goes through with a card comment saying it was not checked.
   The accept's decision names that comment, so a later reopen does not take
   it for review feedback. A delegate's accept adds the sentence to its
   notice instead. A
   base that moves after the accept is not seen before the publish: the
   [PR state sync](#pr-state-sync) reopens it. A rework verdict and
   an operator's move are never gated by these checks; the operator's move waits for the
   cross-verification as it waits for the verification. Otherwise the move fails and
   names the next step: at rung a, post the verdict and let the operator
   decide. The move records `decidedBy` on the imported handoff; any later
   move to done by the operator, such as a retry after a failed publish,
   clears it. An agent's accept verdict also picks the review sample: every
   ticket that went through a rework round, and 1 in `sampleEvery` of the
   others, chosen from the card id, so the same card always gets the same
   answer. Its PR opens ready for review instead of as a draft, and the body
   says `Sampled for human review` or `Not sampled for human review`. The PR
   body and a rework round's PR comment also carry the round's
   `Standards review: <counts>` line. An agent move with a rework verdict
   publishes a draft, the step before reopening the ticket for rework. A
   reused PR is not marked ready; its rework comment carries the sample line.
5. **Rework:** to address review feedback, add a comment with the feedback,
   then move the published card back to `todo`. The move starts the rework
   round on its own; `workboard.cards.start` is not needed. Add the comment
   first: a published card moved to `todo` with no comment after its round's
   last verdict or verification comment goes back to `backlog` with a comment
   naming the next step, and Workboard's own comments never count as review
   feedback. A PR that GitHub reports conflicting with its base is the
   exception: the move starts the round with the
   [conflict comment](#pr-state-sync) as its feedback. Comments written between the verdict and an accept count too, so
   decisions posted before the move to `done` reach the rework session in full.
   An operator's comment written while the round ran, from its launch to its
   import or its questions, never reached that session; the next round's
   brief lists it in full under its own heading. It is not review feedback or
   an answer, so it does not start a round by itself. When every
   [node ticket slot](#configuration) is busy, the card joins the
   [start queue](#queued-starts) in `todo` with one comment saying it waits.
   If the start is refused for another reason, the card is blocked with that
   reason; fix it and move the card to `todo` again. The node worktree
   restarts at the PR branch tip on `origin`, so commits a reviewer pushed are
   kept. When the card's title leads with a ticket ID (`[GLB-1.32] …`) and
   no commit from the base to the accepted head names it, a comment asks the
   round for a new commit that does; published commits are never rewritten.
   Every brief asks the session to name that ID in its commit messages.
   The session gets the same session key, a "Review rework, round N"
   brief with the full text of the review comments (the last five), and the
   recent comments. The import moves the host branch forward
   only from the commit it published. Accepting again pushes to the same draft
   PR, whose body stays as first written, and posts a PR comment for the round:
   the new head, commits others pushed, and the card comments since the
   previous publish (the review feedback and the session's summary). If the
   comment fails, the push still counts and the card gets a comment saying so.
   The card records `rework.round`, `rework.outsideCommits`, and the first
   acceptance (`rework.acceptedAt`) on its node worktree. A card in `review`
   whose round is imported but not yet published goes straight to rework the
   same way: the operator's move to `todo` or `ready` waits for the round's
   verification and verdict like a move to `done`, then the handoff pushes the
   round to the draft PR and starts the rework round by itself; **Start** on
   the card meanwhile is refused and leaves it in `todo`. Comments after the
   round's last verdict or verification comment count as its review feedback,
   so a comment written before the move is enough; block reasons never count,
   and a move with none goes back to `backlog` as above. A failed publish
   blocks the card; fix the cause and move it to `todo` again. A card blocked
   after a failed accept keeps that decision: moving it to `todo` (or
   Unblock) is refused until a move to `done` publishes it. An agent's move
   to `todo` or `ready` is still refused: an agent posts
   `Verdict: rework: <finding>` and moves the card to `done`. A branch that is gone from `origin` (merged or closed PR) needs a new
   card.
6. **Stop and restart:** **Stop** on a running node ticket calls
   `workboard.cards.stop {id, expectedUpdatedAt}`, which records the stop on
   the node worktree before it aborts the session. The card goes back to
   `todo` with a comment, its claim released, and its session link and node
   worktree kept. The attempt closes as `stopped`: no failure is counted, the
   card is never `blocked`, and the trust KPIs count no block. If the session
   had no active run, the call fails and the card is unchanged; a second stop
   while one is in flight returns the card as is. **Restart** on a node ticket
   in `todo` or `ready` that keeps its session link starts it again in the
   same worktree, keeping uncommitted edits. Move a `blocked` node ticket to
   `todo` first; a published or questions card then resumes on its own. A node
   ticket moved out of `running` mid-run, such as by an agent moving it to
   `review`, keeps its claim until that run ends, so a restart is refused
   while the old session still runs; the run's end then releases the claim.

Nodes and ticket sessions never hold the GitHub token; only the Gateway's
publish step and the PR state sync read it.

<a id="pr-state-sync" />

**PR state:** the published handoff records its PR's GitHub state as
`pullRequest: {state, checkedAt}`, where `state` is `open`, `draft`, `merged`,
or `closed`. The publish sets it (`merged` when it found the merged PR that
holds the commit). Every 10 minutes the handoff pass then reads each
repository's PRs with one GraphQL query that asks only for each PR's number,
state, draft flag, and mergeability, paging back by update time until it has found every
published PR not yet seen merged or closed (at most 10 pages of 100). The REST
list is not used: its pages carry every PR body and outgrow the 1 MiB response
cap. It records only a changed state, so `checkedAt` is the read that saw the
current state, and a PR seen merged or closed is never read again. The first
handoff pass after the Gateway starts reads at once, so a merge made across a
restart is not held back another 10 minutes. The repository and token come
from the host clone's origin, as for the publish. A missing token, a GitHub
error such as a rate limit, or a network failure keeps the last known state and
logs a warning; the next read catches up. A merge is a GitHub fact, not the
card's verdict: the round's review decisions are unchanged. Archived cards and
rework rounds in progress are not read; the next publish records the state
again. A merge read this way also records `mergedAt` and `mergeCommit`, the
commit GitHub put on the base branch.

**Regression watch (D37):** after each state read, the same pass watches every
merge with `mergeCommit` for 7 days after `mergedAt`: one paged GraphQL read
of each repository's default branch since its oldest watched merge (at most 5
pages of 100 commits). A merge regressed when a later commit reverts it (git's
`This reverts commit <mergeCommit>` line, or a title starting
`Revert "… (#<number>)"` as GitHub's revert button writes for a squash merge),
or when the merge commit's own combined checks ended `FAILURE` or `ERROR`
while its parent's ended `SUCCESS`. Pending checks or a red parent are no
regression of the merge, and neither is a combined state that is red only
because a job was cancelled: at least one check must have failed. Nor is a
red merge commit whose failed checks GitHub all refused to start for billing
(see [checks GitHub refused for billing](#billing-refused-checks)); a check
run the token may not read cannot tell, so that red still counts. The history
read lists each check's conclusion only; a watched merge commit that reads red
is read once more on its own, with each check's steps and annotation, to tell
refused jobs from real failures. The watch
records `pullRequest.regression`
(`{kind: "revert" | "red_main", at, commit}`) with a notice comment, once: a
recorded regression is never read again. When an agent accepted the merged
round at rung c and its class is still at c, the watch first moves the class
to rung b on the board (D37), which stamps its `since`, and records
`demoted: true`. The operator promotes it again with `workboard.boards.upsert`.
Any other merge Workboard made itself (`autoMerged`) came from the board's
[merge step](#merge-accepted-rounds): its regression first turns the board's
`mergeAccepted` off, which clears `mergeAcceptedSince`, and the notice says so.
The operator turns it on again with `workboard.boards.upsert`.
At rung b a batch merged by hand can turn red mid-batch and green at its last
commit; that counts too. `workboard.cards.dismissRegression {id}`
(`operator.write`) marks a false one `dismissedAt`: the trust KPIs then leave
it out, and a demotion it caused stays. Merges recorded before the merge facts
existed are not watched.

<a id="auto-merge-at-rung-c" />

**Auto-merge at rung c:** in the same pass, between the state read and the
regression watch, Workboard merges the PRs of done tickets whose last round an
agent accepted at rung c (its last published round has `decidedBy: "agent"`,
`verdict: "accept"`, `rung: "c"`) and whose PR is open. The accept gate already
required the verdict and the passed verifications. Per repository it reads,
in one GraphQL query, the default branch head's combined checks and the oldest
10 candidates by publish time: state, mergeability, head commit, and the
head's combined checks. Then:

- The base branch head red (`FAILURE` or `ERROR`) halts the queue; the oldest
  candidate gets one notice, and the queue resumes on its own once the base
  branch is green. Anything other than `SUCCESS` holds it silently, including
  the pending checks of the merge commit the previous pass made, so PRs merge
  one at a time, each after the previous one's merge commit went green.
- A candidate whose head is no longer the commit the agent accepted
  (`head_moved`), whose checks failed (`checks_failed`), or whose head has no
  checks (`checks_missing`) is passed over with one notice per reason and
  stays open for the operator; the PRs behind it go on.
- Pending checks or a mergeability GitHub has not computed yet hold the
  queue; a conflict is the conflict rework's (above). The first pass that sees
  the accepted head's checks unfinished records `autoMergeWait: {reason:
  "checks_pending", headCommit}` without a notice. When they are still
  unfinished 6 hours later, the card gets one notice per head
  (`checks_stuck`) saying the merge waits for them. GitHub cancels an Actions
  job after 6 hours by default, so checks still pending then are queued,
  waiting for an approval, or paused (for example Actions paused on a fork),
  and do not finish on their own.
- The first candidate that is open, mergeable, and green merges with
  `PUT /repos/{repo}/pulls/{number}/merge` (`merge_method: "merge"`, `sha` set
  to the accepted commit, so a push that lands meanwhile makes GitHub refuse
  it). At most one PR merges per repository per pass. The merge records
  `state: "merged"`, `mergedAt`, `mergeCommit`, and `autoMerged: true` with a
  notice, and the regression watch follows it from then on.

**Held paths (FAC-09):** a board's `orchestration.heldPaths`, set only through
`workboard.boards.upsert`, names the one-way-door paths of its repository: a
PR whose diff touches one is never auto-merged, whatever its class, and waits
for you to merge it on GitHub or approve it from the [board feed](#board-feed).
Before merging a candidate on such a board,
Workboard reads the PR's changed files (`GET /repos/{repo}/pulls/{number}/files`,
paged; both sides of a rename and a deleted file count) and compares them
with the list. Entries are repo-relative files or directories, stored with
`./` and doubled slashes folded: `server/webapp/` holds everything under that
directory, `infra/deploy.yml` holds that file (and a directory of that name),
and `migrations` holds the file or directory of that name, never
`migrations2/`. Saving refuses an empty entry, an absolute path, a `..`
segment, more than 100 entries, or one over 200 characters; `heldPaths: null`
clears the list. A match passes the PR over with one notice naming the files,
records `autoMergeWait: {reason: "held_path", headCommit, paths}`, and lists
the card under **Needs you** on the Overview; the PRs behind it merge
meanwhile. A file list GitHub did not give whole (a failed read, more than
3000 files, or fewer files than the PR reports) holds the PR with a warning,
and the next pass reads it again. A verifier pass, green checks, or a label
change never clears a hold; only your own merge does, once the PR state sync
sees the PR merged, and a rework round's new accepted head is read again.

On a board with a Discord feed, the hold's post in the card's thread carries
two buttons that only the feed's `operatorId` may press; anyone else gets a
reply only they see, and nothing is recorded. **Approve merge** has Workboard
merge the PR the way the auto-merge does, with `sha` set to the held
`headCommit`. Right before merging it reads the card again: the PR must still
be open and held at the head the button names. The merge records `state:
"merged"`, `mergedAt`, and `mergeCommit` with a notice, without `autoMerged`:
it is your merge, like one on GitHub, so the merge digest lists it as merged
by hand and the regression watch follows it. **Keep holding** merges nothing.
Either press records an operator comment on the card and replies in the
thread with the outcome. A refused merge (the head moved, the PR is no longer
open or held, or GitHub refused it) replies with the reason and leaves the
hold in place; merge it on GitHub instead, or press again once the cause is
fixed.

```json5
{
  id: "voice-diary",
  orchestration: {
    heldPaths: ["server/webapp/", "infra/deploy.yml", "migrations"],
  },
}
```

<a id="billing-refused-checks" />

**Checks GitHub refused for billing:** when the account's GitHub Actions budget
is spent (for example the included minutes of a private repository with a $0
spending limit), GitHub does not start the jobs. Each check run fails with no
steps and one annotation: "The job was not started because recent account
payments have failed or your spending limit needs to be increased". That red
says nothing about the code, so Workboard does not treat it as a failure, and
it does not merge silently either. Workboard judges a red head from each
check in its combined status rollup, in the same GraphQL read as the queue: a
check run counts as refused only when GitHub Actions ran it, it finished
without success, ran no step, and carries that annotation. Check runs of other
apps list no steps, so they are never refused. Any failed commit status, any other
unsuccessful check run (`action_required` included), a check run hidden from
the token, or a rollup of more than 100 checks is a real red. A check still
running beside refused jobs keeps the head pending.

- A base branch head red only from refused jobs does not halt the queue, but
  while it is, the oldest candidate that is otherwise ready waits for your
  approval, green checks or not, and the PRs behind it wait until you answered.
- A PR whose failed checks are all refused jobs waits for your approval. Any
  real failure beside them keeps the failed-checks handling above.
- The wait is `autoMergeWait: {reason: "checks_billing", headCommit, answer?}`
  with one notice. The card is listed under **Needs you**, and the board
  feed posts the hold with Approve merge and Keep holding buttons. Workboard
  asks you through a Gateway plugin approval (`plugin.approval.request`, allow
  once or deny, 10 minutes). It reaches the connected approval clients (the
  OpenClaw apps and the Control UI) and the chat channels that
  [`approvals.plugin`](/tools/exec-approvals-advanced#plugin-approval-forwarding)
  forwards plugin approvals to. The request names no session, so `mode:
  "session"` forwards it nowhere; for Signal, add a Signal target with `mode:
  "targets"` or `"both"`. A question lost before an answer, for example to a
  Gateway restart, is asked again on a later pass.
- Approved, Workboard merges the PR the way the held-path approval does:
  `sha` set to the held head, after reading the card again and both the PR's
  and the base branch's checks the way the queue reads them. Either must have
  passed or be red only from refused jobs, with nothing running. The merge is
  yours, like one on GitHub, without `autoMerged`. A refused merge leaves a
  comment, and Workboard asks again later.
- Denied or unanswered, the answer is recorded as `answer: "denied"` or
  `"expired"`, the PR stays open with a notice, and Workboard does not ask
  again for that head. Merge it on GitHub or with the feed button. A PR held
  for its own refused checks merges as usual once a re-run passes. A PR held
  for the base branch's refused checks waits until the base branch's checks
  run again; re-running the PR's checks does not release it.

`autoMergeWait: {reason, since}` on `pullRequest` records the reason a PR is
passed over or the queue halts, so each notice is posted once; a `held_path`
wait also carries the matched `paths` and the `headCommit` they were read at.
A failure warns, and the next pass retries. An operator's decision at c, a
rework verdict, and rounds at a or b never merge here, unless the board sets
`mergeAccepted` and you or its `operatorDelegate` accepted the round.

<a id="merge-accepted-rounds" />

**Merge accepted rounds (FAC-79):** a board's `orchestration.mergeAccepted`,
set only through `workboard.boards.upsert` by a client with `operator.admin`
(Workboard refuses any other caller that turns it on or off), has the same queue merge the
rounds you or the board's `operatorDelegate` accepted. An agent's own accept
does not merge through it: at rung a or b its PR stays open for you as on any
board, with no notice, and at rung c the queue merges it as above. It is off
by default; `mergeAccepted: false` or
`null` turns it off again. Turning it on stamps `mergeAcceptedSince` (epoch
ms, set by Workboard; a value you send is ignored, and later board edits keep
it): only accepts decided at or after it merge, so PRs accepted and parked
before you turned it on stay yours to merge. Turning it off clears it, and
turning it on again stamps a new one.

```json5
{
  id: "glovebox",
  orchestration: { mergeAccepted: true },
}
```

A candidate is a done ticket whose last decision was your published accept, or
the `operatorDelegate`'s, made since `mergeAcceptedSince`, with its PR open or
still a draft. A delegate's accept counts only while the board still names that
agent as its `operatorDelegate`. Your own accept merges as is. The delegate's
accept merges only when the round earned it the way an agent's rung b or c
accept must: the board automation's `Verdict: accept` on the round, posted by
someone other than the delegate, a verification with verdict
`pass` when the round recorded one or the board has a `verifier`, and a pass
on any cross-verification the round recorded. A verification that failed,
errored, did not run, or recorded no report does not pass. Otherwise the PR
is passed over with one notice (`autoMergeWait: {reason: "operator_merge"}`)
naming why, and stays open for you to merge on GitHub. The base-branch halt, the one merge per
repository per pass, the moved-head check, and `heldPaths` apply as above.
"Checks" are the head's combined checks, as for rung c: Workboard does not
read branch protection, so a repository without required checks still waits
for every check on the PR, and a PR whose head has no checks at all is passed
over for you (`checks_missing`). On such a board:

- A draft PR is marked ready for review, and the queue waits for the next pass,
  since that can start more checks.
- Failed checks get one re-run per head. Workboard waits until every GitHub
  Actions workflow run at the accepted head completed (GitHub refuses to
  re-run a run that is still in progress), then re-runs each failed run's
  failed jobs (`POST /repos/{repo}/actions/runs/{run_id}/rerun-failed-jobs`,
  which needs the token's Actions write permission). It records the head as
  `pullRequest.checksRerunHead`, apart from the wait, so a later wait such as
  a red base branch does not lead to a second re-run, and posts
  `autoMergeWait: {reason: "checks_rerun", headCommit}` with a notice naming
  the failed checks. If they fail again, or no workflow run failed, or GitHub
  refuses the re-run, the PR is passed over as `checks_failed` with a notice
  naming the failed checks and their links. A workflow run still unfinished
  at the head counts as pending checks above: after 6 hours the card gets the
  `checks_stuck` notice.
- A PR that conflicts with its base is passed over instead of holding the
  queue. The PR state sync's [conflict rework](#pr-state-sync) reopens it for
  a rework round that merges the base, once per publish; that round's accept
  is merged like any other. When that round was already spent, for example
  because you sent the reopened card back to done, the PR is passed over with
  one notice (`autoMergeWait: {reason: "conflict"}`): move the card to todo to
  run another merge round.

An `operator_merge` or `conflict` wait also lists the card under **Needs you**
on the Overview, with its PR, until the PR state sync sees the PR merged or
closed. A regression of a merge the merge step made turns `mergeAccepted` off
(see the regression watch above).

On every board, the conflict rework's comment names the conflicting files
(`Conflicting files: ...`, at most 20): the sync fetches the PR's base branch
into the host clone with the repository's token and runs
`git merge-tree --write-tree --name-only` against the published head, only for
a done ticket it is about to reopen. When git cannot tell, the comment names
none.

**Merge digest:** `workboard.cards.mergeDigest {boardId, since}` lists every PR
merged at or after `since` (epoch ms; default the last 24 hours) whose last
round an agent accepted at rung c, or that the queue merged on a
`mergeAccepted` board, per task class and oldest merge first. Each
entry carries the PR link and repository, `mergedAt`, `mergeCommit`,
`autoMerged` (false when someone merged it by hand), the sample flags
`sampled` and `readAt`, any recorded `regression`, and `revertCommand`
(`git revert -m 1 <mergeCommit>`, run in a checkout of the repository on its
base branch; a squash merged by hand reverts without `-m 1`). `text` is the
same digest as Markdown for a daily packet to post as is. A ticket counts by
the rung of its merged round, wherever its class stands now.

**Conflicts:** when the read finds a done ticket's open PR `CONFLICTING` with
its base, Workboard reopens the ticket for a rework round in the same write:
it adds a comment asking to merge the base branch into the PR branch as a new
merge commit, resolve the conflicts, and re-run the proof, moves the card to
`todo`, and sets the handoff's `conflictReworkAt`. That comment is the round's
review feedback. It happens once per publish: a card an operator already
moved, or one sent back to done with the conflict unresolved, is left to the
operator. GitHub computes mergeability lazily, so an `UNKNOWN` PR waits for a
later read. A card an operator moves to `todo` without a review comment while
its PR conflicts gets the same comment and round when the move is handled,
without waiting for the sync. Before such a round starts, including one that
waited in the [start queue](#queued-starts), Workboard reads the PR again. If
it no longer conflicts, its head is still the published commit, and no
operator or agent commented since the conflict comment, no round runs: a card
reopened from `done` goes back to `done` with a comment, and its PR loses the
not-accepted marker; a card reopened from `backlog` or `review`, whose round
was never accepted, goes to `backlog` with the no-comment notice. Either way
the next conflict reopens it again. Every comment through the Gateway,
including a reassign or reclaim reason, is the operator's, and one through an
agent tool is that agent's (`agent:unknown` without an agent id); only
Workboard's own notices have no author. If someone pushed a new head that
merges cleanly, a comment, posted once, tells the round not to merge and to
re-run the proof on that head. That round does not count as a rework round in the
[Trust KPIs](#trust-kpis), even when re-running the proof commits new
evidence: its start records it in `rework.unchangedRounds`, and in
`rework.conflictRounds`, which keeps the operator's accept of the flow reports.

#### Review previews

On a board with `orchestration.preview`, a node ticket waiting in `review` on
an imported round gets a live preview of that round, built on the node that
built the round:

```json validate=false
{
  "preview": {
    "up": ["python3", "scripts/env.py", "up", "--project", "lindra-pv-{card}", "--port", "{port}"],
    "down": ["python3", "scripts/env.py", "down", "--project", "lindra-pv-{card}"],
    "ports": { "from": 48600, "to": 48619 }
  }
}
```

1. **Start:** the preview pass takes the lowest port in `ports` that no other
   card's preview holds on the same node (across boards), checks the imported
   head out as a detached worktree at `<worktreesRoot>/wb-<cardId>-preview`,
   and runs `up` there (15 minute limit), which must serve the stack on
   `127.0.0.1:{port}`. It then runs
   `tailscale serve --bg --https={port} http://127.0.0.1:{port}` on the node,
   so the preview gets the node's own tailnet HTTPS certificate (browsers
   grant the microphone and camera only to HTTPS pages), and reads the node's
   MagicDNS name from `tailscale status --self --json`. The card records
   `preview: {state: "up", url: "https://<node>.<tailnet>.ts.net:{port}", port,
   headCommit, nodeId}` on its node worktree, and operator reads carry it as
   `preview`; the card drawer's **Preview** tab links it. Node setup:
   [Review previews](/plugins/workboard-node-setup#review-previews).
2. **Teardown:** when the card leaves review (done, todo, a rework round,
   archived) or its imported head changes, the pass runs
   `tailscale serve --https={port} off`, `down` in the preview worktree, and
   removes the worktree, then clears the record; a new head then starts
   afresh. `down` is the one the board had when the preview started, so a
   board edit cannot strand a running stack. A failed `down` or worktree
   removal keeps the record and logs a warning; the next pass, on the next
   card change or the minute sweep, retries. A failed unserve only logs a
   warning: the route is replaced when the port is served again.
3. **Failure:** a failed checkout, `up`, serve, or name read records
   `state: "failed"` with an error naming the step and the next action; with
   every port taken the error reads `No preview port free on <node>: N previews running`.
   A failed preview is not retried on its own.
   `workboard.cards.preview.retry {id}` (`operator.write`, the tab's
   **Retry**) tears down what it left running and starts it again.

Each card's preview runs on its own, so a long `up` holds back neither other
cards' previews nor the node-ticket handoffs. The pass runs outside the
store's operations: a Gateway stopping mid-`up` leaves the record `starting`,
and the next Gateway start tears that preview down and starts it again.
Accepted edges: deleting a card, or replacing its target, while it has a
preview leaves the stack running on the node, and its port counts as free, so
the next preview may be given it; stop the stack by hand with the board's
`down` first.

##### Preview credentials

A stack that needs a credential (an API token, a registry login) takes it from
the board's `preview.env`, never from the node. Store the value once on the
Gateway host and reference it by name:

```bash
openclaw secrets store set LINDRA_PREVIEW_TOKEN
```

```json validate=false
{
  "preview": {
    "up": ["python3", "scripts/env.py", "up", "--project", "lindra-pv-{card}", "--port", "{port}"],
    "down": ["python3", "scripts/env.py", "down", "--project", "lindra-pv-{card}"],
    "ports": { "from": 48600, "to": 48619 },
    "env": {
      "LINDRA_PREVIEW_TOKEN": {
        "source": "store",
        "provider": "default",
        "id": "LINDRA_PREVIEW_TOKEN"
      }
    }
  }
}
```

Only `store` refs are accepted, so a preview can never read the Gateway's own
environment, files, or exec providers. Because the Gateway resolves them with
its own authority, setting or changing `env`, or changing `up` while the board
has `env` (a new `up` could send the values anywhere), needs `operator.admin`;
an `operator.write` caller that tries gets an error naming that scope, and the
board stays unchanged.

Each start resolves every entry from the Gateway's secret store right before
`up`, so a rotated secret reaches the next preview, and passes the values as
`up`'s environment on top of the node's own; `down` gets none. Board reads
carry the refs, and card records, warnings, and the **Preview** tab carry no
values. Verbatim occurrences of a resolved value in `up`'s error output are
replaced with `[redacted]` before the failure is recorded; transformed echoes
(base64, URL-encoded) are not, so `up` must not print credentials. An entry
that does not resolve fails the start before `up` runs, with an error that
names the variable, the reason, and the next action: run
`openclaw secrets store set <id>`, then **Retry**.

The node applies its own environment policy to these values. It refuses
variables that change how programs load or run (for example `NODE_OPTIONS`,
`LD_*`, `GIT_CONFIG_*`) and conventional credential and tool names such as
`GITHUB_TOKEN`, `GH_TOKEN`, `NPM_TOKEN`, `AWS_SECRET_ACCESS_KEY`,
`DOCKER_HOST`, and `HOME`, which fails the start at `up` with the refused
names. Use a project-specific name such as `<PROJECT>_PREVIEW_TOKEN` and have
the stack read that. The node also passes a shell wrapper (`sh -c`,
`bash -lc`) only locale variables, so run `up` as a plain argv when it needs
`env`.

#### Trust KPIs

`workboard.cards.trust {boardId}` (and `workboard_stats {trust: true}` for
agents, which also takes `overview: true`, `mergeDigest: true`, and
`health: true`) projects
node ticket facts on read. Per task
class (a `class:<name>` label, else `unclassified`) it counts tickets,
accepted (published), clean accepts (no rework round or outside commit),
first-pass imports (never blocked), blocks, rework rounds, outside commits,
and attempts. A weekly series for the last 8 UTC weeks gives the accepted
count, the **autonomous** count (accepted with no rework, outside commit, or
block), the median lead time from create to accept, and the median review
wait (`medianReviewWaitMs`): import to publish for the review rounds published
that week, the part of the lead time spent waiting for the operator (API
only; the Control UI tables do not show it yet). Rounds published before this
was recorded have no review wait. On a board with an
`orchestration.defaultTarget`, the Control UI shows "N of M autonomous this
week" under the board title; select it for the weekly and per-class tables.
Blocks come from card events, which keep the newest 50 per card. An archived
ticket counts only when its PR merged before the archive: archiving one that
never published (a probe, a duplicate, a dropped ticket) or whose PR never
merged (accepted, then dropped) removes it from every count. The
[PR state sync](#pr-state-sync) stops at the archive, so a merge it had not
recorded by then leaves the ticket out as well.
Tickets an agent started with `workboard_start` (see `agentStarts` above) are
also counted alone, as `agentStarted` on the totals and on each class that has
one (API only); the operator's share is the rest. The split shows whether
agent-started work holds the accept and clean rates before agents start more.
A rework round whose import adds no commit of its own besides merges (only a
merge of the base branch to clear a PR conflict, or nothing), or that the PR
state sync opened for a conflict (see **Conflicts** above), is recorded in
`rework.unchangedRounds` and is not rework: it leaves rework rounds, clean
accepts, and verdict agreement as they were. Rounds recorded before either
rule still count.

**Smart zone:** when a run ends, Workboard records its context use at turn end
on the attempt (`contextTokens`): the prompt tokens of the run's last model
call, from the usage on its last assistant message. Earlier runs in the same
session don't count, and a run that never replied stays unmeasured. A Claude
Code run that compacted mid-run reports its context after the compaction. The
counts report `contextMeasured` and `smartZoneBreaches` (runs whose context
passed `smartZoneTokens`, 150,000), and each week reports `medianContextTokens`
for the runs that ended in it. A class whose runs breach the zone needs
smaller tickets.

**Shadow verdicts:** an agent reviewing a ticket in `review` can leave a
comment starting with `Verdict: accept` or `Verdict: rework: <finding>`
before the operator acts. Markdown emphasis on the label counts too, as in
`**Verdict:** accept` or `**Verdict: rework**: <finding>`. Authority does not
change; the verdict is advisory.
The verdict is blind: Gateway and CLI card reads hide it until the operator
moves the card to `done`, so it cannot prime that decision. Agent tools still
see it.
Each published round carries the newest agent verdict since the import and up
to the move that decided it, or `missed` when none came first. The rounds are
read from the card's [review decisions](#review-decisions). A round agrees when the verdict was
`accept` and the round right after it was not a counted rework round, or
`rework` and it was. A later counted round reworks the round before it only:
an accept that held through a merge-only conflict round stays agreed when a
later round reworks what the conflict round added. The counts report `verdictRounds` and
`verdictAgreedRounds` per round, `verdictCards` and `verdictAgreedCards` for
tickets whose every round had a verdict and every verdict agreed, and
`verdictMissed` rounds, which count in neither rate, with `verdictMissedRecent`
for those among the newest 10 rounds by publish time. A round accepted and then
reopened later counts as reworked once its rework round starts. These counts
cover only rounds the operator decided, and leave out rounds the board's
operator delegate decided for them: it reads the verdict before it decides. A board automation job can fall back to
other models, so its verdicts are not one reviewer's: `verdictModels` splits
the board's `verdictRounds` and `verdictAgreedRounds` by the `provider/model`
that ran each round's newest verdict, which the verdict's review decision
records when the posting session's turn ends. A verdict whose turn end the
Gateway did not see, such as one cut off by a restart, or one recorded before
the model was, has no `model` and counts under an entry without one.

**Agent acceptance:** rounds an agent accepted at rung b read
`decidedBy: "agent"` and `sampled`. The counts report
`agentAccepts`, `reworkedAccepts` (accepted, then the next round was a
counted rework round: a person disagreed), `sampledRounds`, and `sampledAgreed` (sampled and never
reworked). Whether a person merged an unsampled PR without reading it needs
GitHub state that the projection does not have. On a one-board projection
(`boardId` set), each class row carries the board's `rung` for that class.

**Verification:** a published round carries its finished verification as
`verification: {verdict, model}`, and its rung as
`rung: "b"` or `rung: "c"` when it ran there. The counts report `verifiedRounds` and
`verifierFailed` (verdict `fail`), then score the verifier against the person
who decided without seeing it: `verifierScoredRounds` are verified rounds an
operator decided at rung a, other than the operator delegate's (a rung b round shows the operator its
verification, so their decision is not independent of it) plus sampled agent
accepts (an agent's rework after a `fail` agrees with itself and is not
scored), `verifierAgreedRounds` those where `pass` met no rework or a
non-pass (`fail` or `error`) met one (the round right after, as for
verdicts), `verifierEscapes` the `pass` verdicts a
person then reworked, and `verifierCatches` the non-pass verdicts a person
then reworked. A round whose verifier could not run the proof (`notRun`) or
left no valid report even after the retry (`reportMissing`) is left out of
`verifiedRounds` and of verifier scoring, so an operator accept of such a
round is not verifier disagreement. These flow through `blind` and `sinceRung` like every other
count, so a class's verifier agreement at its current rung is read from
`sinceRung`.

**Visual agreement:** `visualRounds` counts published rounds whose
verification carries a visual check with a verifier read other than `not_checked`,
and `visualAgreedRounds` those where the verifier's visual verdict matched
the operator's. Rounds decided without a visual check count in neither.

**Regressions:** `regressions` counts merged tickets with a recorded,
undismissed regression (see the regression watch above). It belongs to the
ticket's last published round, the one its PR merged with, so `blind` and
`sinceRung` count it only where that round counts. The rung c entry bar reads
it from `sinceRung` (zero since the promotion).

**Blind counts:** each class row also carries `blind`, the same counts over
rounds published since the blind verdict went live (2026-10-11 13:01 CEST),
split by the rung that decided each round: `blind.b` and `blind.c` for rounds
an agent decided at that rung (an agent's round recorded before rung c counts
at b), `blind.a` for the rest. A rung leaves its key out when the class had
no blind round there. A ticket counts as accepted in a rung when its first
publish was decided there, so a class demoted from b to a keeps its rung b
acceptances apart from the rung a ones. Rework, blocks, and attempts stay
ticket-wide.

**Since the rung changed:** on a one-board projection, a class whose rung
entry has `since` also carries `rungSince` (that value) and `sinceRung`, the
same counts over rounds published at or after it, scoped like `blind`. A
class without `since` has neither. Checks that judge a class at its current
rung read `sinceRung`: the demote check (`reworkedAccepts` of a rung b
class) and the re-entry count after a demotion. A class promoted back to rung
b then starts from zero instead of its old reworked accepts.

Node tickets share one pool instead of their owner's single slot: up to
`nodeTickets.maxConcurrent` (default 2) run at once across all nodes, even for
the same agent. A ticket holds its pool slot only while it is `running`
(including the import). In `review` it waits for a person, so an un-accepted
draft PR never holds back the next ticket. A scheduled pass skips a ticket
beyond the pool until a slot frees. A route can set its own lower cap; see
`maxConcurrent` under the label routes above.

<a id="queued-starts" />

#### Queued starts

When the operator starts a node ticket (**Start** in the Control UI, or
`workboard.cards.start`) while its parents are not done, or while the pool or
the ticket's route is full, the card is queued instead of refused. It waits in
`todo` (or `ready`); a card started from `backlog` moves to `todo` as it
queues. One comment names the unfinished parents, or the route or node, it
waits for, the card shows a **Queued** chip, its start controls are disabled,
and `workboard.cards.start` returns `{ queued: true, card }`. A reviewed
rework or answer reopen that finds no free slot joins the same queue. A
published or questions ticket without a review comment or answer is not
queued; it goes back with the next step as described in the rework step above.
A queued reopen runs those checks again once nothing holds its start, before it
starts, including the [PR read](#pr-state-sync) of a rework round: a round
whose conflict cleared while it waited does not run. It reads GitHub once per
start, not on each pass while a full slot, a usage limit on its node, or
another wait holds it. A failure to mark the PR as not accepted is posted once
per round.
A first round also waits until each `done` node-ticket parent's PR is merged.
Its worktree starts from the default branch, so a ticket started before that
merge builds without its parent's work and duplicates or conflicts with it. A
parent PR closed without merging releases the wait, and a rework round, which
continues its own branch, never waits for one. A scheduled pass that finds a
`ready` ticket in this state queues it the same way, and its comment names the
PRs. The [PR state sync](#pr-state-sync) reads GitHub every 10 minutes, so
the ticket starts up to 10 minutes after the merge.
A first round with `touches` (repo-relative files or directories the ticket
will change, set on create, specify, decompose, or `workboard.cards.update`)
also waits while another open node ticket touches an overlapping path: a
directory covers everything under it. Open means picked in the same pass, or
started (it has a worktree) with a PR that is not merged or closed. Siblings
that change one file then land one by one instead of conflicting on each
merge. The comment names each ticket and the shared path. Archiving the other
ticket releases the wait, and a rework round never waits.
Only unfinished parents, unmerged parent PRs, open tickets on the same paths,
an agent whose Claude accounts are not free for the ticket's model, a deploy's
start hold, and a full slot queue a start: a
blocked card, one
scheduled for later, or one out of retries is refused with that reason and not
queued. Queued is not the `scheduled` status, which holds a card until its
scheduled time.

Whenever a card changes, such as a running ticket reaching `review`, Workboard
starts queued tickets oldest request first. A ticket whose parents are not all
`done` and merged, or whose own route is still full, keeps its place without holding back
a later ticket on a route with a free slot, so a full Mac route never blocks
the Linux pool. A slot that frees while a pass walks the queue stays for the
oldest request waiting on it: the pass skips later requests on a slot an older
one found full, and the change that freed it starts the next pass. A card
edited while its queued start reads it stays queued and is tried again on the
next change. A queued start refused for another reason
blocks the card with that reason.

While a deploy holds starts, no node ticket starts at all, and no new
verification starts either: a card that reaches `review` waits for its
verifier until the hold ends, while a verification already running keeps
running and settles as usual. A round whose verifier the hold defers stays
`verifying` instead of turning `review_incomplete`, so it does not reach
**Needs you** or wake the board automation or the operator delegate. Its
accept, by the operator or the delegate, is refused with `This round's
verifier waits for the deploy's start hold to end; decide once its comment
arrives.` The operator's rework (a move to `todo` or `ready`) needs no
verification and goes through; the operator delegate's rework is refused the
same way as its accept. The readiness deadline runs from the import or, when
later, from the start of the round's first verification. The handoff pass
records that start (a `running` record) before it checks the round out on the
node, so a round held past 30 minutes gets the full deadline from the moment
its verifier starts, and so does a round whose verification
`workboard.cards.verify` re-runs. A rung c round's cross-verification does not
move the deadline.
`workboard.starts.hold {until}` (`operator.admin`, `until` in ms, at most 4
hours ahead) sets the hold and `workboard.starts.release` (`operator.admin`)
ends it; it also ends by itself at `until`, so a deploy that dies cannot keep
the board from starting. Every start path but the operator's own queues
instead of starting: an agent's `workboard_start` queues the card with the
result `Starts are on hold while OpenClaw deploys (until HH:MM UTC). The card
stays queued and starts when the deploy finishes.`, a reworked or answered
reopen queues the same way with that comment, a retry and every other queued
card stay queued, and a scheduled pass leaves `ready` tickets in `ready`. The
operator's **Start** runs through the hold, and so does a probe created with
`workboard.cards.probes.create` and `start: true`. A Start the operator queued
for another wait starts when that wait ends, hold or not. A Start pressed on a
card an agent or a merge wait already queued takes over its request: the card
keeps its place in line and then runs through the hold too. The Overview page
names the hold and its end, and updates as soon as the hold is set or
released. The hold lives in Workboard's plugin state, not in
memory, so it outlasts a Gateway restart. A release wakes the node handoff
owner at once, which starts the waiting verifications; the queued starts
follow on the same pass. After an expiry the lifecycle sweep does both within
a minute.
`scripts/sync-and-deploy.sh` holds starts for two hours before its running node
ticket check and releases them once the restarted Gateway is up and the
satellites' source builds have ended, so no Mac ticket starts into its node's
build. It tries the release three times, 10 seconds apart, and again on exit
when those fail.

A node ticket whose run fails because the node's model login hit its
provider's usage or rate limit (for example `You've hit your session limit ·
resets 11:10pm (Europe/Berlin)`) is not blocked. It goes back to `todo`,
queued, with one comment quoting the error and naming the reset; the next run
reuses its worktree. The reset is the time the error names, read in its time
zone as the next such time (five minutes from now when that time passed in the
last 15 minutes), or 30 minutes later when the error names none.
Until the reset, no node ticket of that agent on that model starts, on any
node: the queue skips them, a scheduled pass queues a `ready` one with one
comment naming the reset, and the operator's **Start** queues with that
comment. Tickets of other agents, and of the same agent on another model, keep
starting, on that node too. The lifecycle sweep runs every minute, so the queue
starts again within a minute after the reset.
The hold follows the agent's Claude accounts in the Gateway. A usage limit
cools the account that hit it down until the reset the error names, and the
dispatcher reads that cooldown before it picks the next ticket, so a ticket of
the same agent waits even before the failed run's card is requeued. When the
agent's account order (`openclaw models auth order set --agent <id>
--provider anthropic ...`) lists another account outside cooldown, the queued
ticket starts on the next pass and the Gateway runs it on that account. With
two subscriptions in the order, the agent waits only once both are limited.
A usage limit the Gateway records for one model (a weekly Fable limit, say)
holds only tickets whose `model` is that one; a ticket without a `model` waits
for any cooldown. The match ignores the provider, a `@profile` pin, and a
`[1m]` context suffix, so `anthropic/claude-fable-5-2[1m]` waits for a limit
recorded on `claude-fable-5-2`. Any other cooldown of all the agent's accounts (overloaded,
auth, billing) holds its tickets the same way, and the comment names the
reason and when the accounts are available again instead of a usage limit.
The hold is per agent, not per account: a ticket whose `model` pins a profile
(`model@profile`) still starts while another of the agent's accounts is free,
and waits once its retry hits the limit again.
When reading the accounts takes longer than 5 seconds, the pass logs a warning
and holds tickets only until the resets of queued tickets, so a stuck read
does not stall the board.
A node ticket whose node went away before its round reported is queued again
once, with the source `node_gone_retry` and a comment quoting the error. That
is a run that failed with `node disconnected` or `node not connected`, or a
launch the dispatcher could not start because the node was not connected (a
deploy restarting the node, for example). The retry runs the same round in
the worktree it left: a rework or answer round stays that round. The queue
holds it until the node is connected again, with no time limit, so it does not
fail on the same restart; moving the card to backlog cancels the wait. Only the first failure since the card's last run that ended well
retries. A round that loses its node again, or a node drop after another
failure, blocks the card with the error.
Any other failed run blocks its card with the run's error as the comment.

The request is a row in the Workboard database's `workboard_start_requests`
table, and a card has at most one open row. Card reads return the open row as
the card's `startRequest`, with its `requestedAt` and its `source`: `operator`,
`agent`, `reopen`, `merge_wait`, `usage_limit_retry`, or `node_gone_retry`.
Only the operator's start, an agent's start, a reviewed reopen, a scheduled
pass waiting on parent PRs, overlapping tickets, or the agent's Claude
accounts, a run that hit a usage limit (which adds `usageLimitResetsAt`), and
a round whose node went away set it;
card updates, agent tools, and creates cannot. To cancel a queued start, move the card to `backlog`. Moving it
away from `todo` or `ready`, archiving it, or a claim closes the request, and
moving the card back does not restore it; start it again to requeue. A closed
row stays as `claimed` or `cancelled`; the table keeps the last 20 closed rows
of each card.

The table arrived with Workboard schema 5. The first open of an earlier
database moves each request stored in the `metadata.automation.startRequest`
field to an open row and removes the field. A moved request has the source
`migrated`, or `usage_limit_retry` when it named a reset. See
[Storage](#storage) for what a rollback does to queued starts.

#### Review decisions

Each decision on a node ticket's review round is a row in the Workboard
database's `workboard_review_decisions` table. Card reads return the rows,
oldest first, as the card's `reviewDecisions`. A row is written when the
decision is made:

| `kind`               | Written when                                            | `outcome`               | `actor`                             |
| -------------------- | ------------------------------------------------------- | ----------------------- | ----------------------------------- |
| `verification`       | the board's verifier finishes                           | `pass`, `fail`, `error` | `agent:<verifier id>`               |
| `cross_verification` | the board's cross-verifier finishes                     | `pass`, `fail`, `error` | `agent:<verifier id>`               |
| `verdict`            | an agent posts `Verdict: accept\|rework` on the round   | `accept`, `rework`      | `agent:<id>`                        |
| `operator_decision`  | a move decides the imported round (done, or todo/ready) | `accept`, `rework`      | `operator`, or `agent:<id>` at b, c |

Every row has the `round`, `decidedAt`, and where recorded the actor's
`sessionKey` and the `commentId` of the comment that carries the decision. A
verification row adds `model`, `startedAt` and, once the operator recorded a
visual check, `visual`. A decision row adds `importedAt`, `rung`, `sampled`
for an agent's accept, and `readAt`. A decision the board's
[operator delegate](#node-tickets) made keeps `actor: "operator"` and adds
`delegate: "agent:<id>"`, with the `commentId` of the notice that names it; a
published round then reads `delegated: true`. Its `published` turns true with
`publishedAt` when the round's draft PR is pushed. A decision whose publish failed stays unpublished, and a retry with the same outcome replaces it. A re-run (`workboard.cards.verify`) removes the round's verification rows. Only Workboard writes these rows; card updates, agent tools, and creates
cannot. Operator reads leave out the verdict and verification rows of a round
that waits for the operator's decision, as they hide its verdict comment. A
card keeps its newest 200 rows.

A published round, as the trust KPIs, the overview, the merge digest, the
auto-merge and the regression watch read it, is a published decision with the
newest verdict and verification recorded for its round before it. A verdict or
a verification that arrives after the decision is not part of the round.

The table arrived with Workboard schema 6. The first open of an earlier
database moves each round stored in the node worktree's `reviews` field to its
rows and removes the field. That field named no agent: a moved verdict's actor
is read from its recorded session (`agent:unknown` without one), a moved agent
decision is `agent:unknown`, and a moved operator decision reads `rework` when
the ticket later reached the next rework round. A round that waits in review
at that time gets rows for its finished verifications and posted verdicts. See
[Storage](#storage) for what a rollback does.

#### Probes

A probe re-runs a past node ticket under a named harness arm, so a harness
change (a brief line, a model, a skill) is judged on the same task instead of
on different cards before and after the change. Create one with
`workboard.cards.probe {id, arm, model?, note?, start?}` (`operator.admin`),
where `id` is a node ticket that ran (it records a base commit) and `arm`
matches `^[a-z0-9][a-z0-9-]{0,31}$`. The probe card is a new `todo` card on
the same board with the same assignee, titled `[PROBE:<arm>] <source title>`.
Its notes are the source's notes, with `note` as a last paragraph when given,
so a trial's `**Mode:** …` line reaches one arm only. Its labels are the
source's minus any `trial:*` label, plus `probe` and `probe:<arm>`. Its
target is the source's node target with `baseRef` set to the source's base
commit and `model` set when given; the dispatcher fetches that commit from
origin when the node clone lacks it, as after a force-push. A probe stays on
its source's node even on a pooled route. One unarchived probe exists per
source and arm: a repeat returns it (`created: false`), and with `start: true`
starts it while it is still in `todo`, queued like any start when the slots
are full. The probe is recorded as `metadata.automation.probe`
(`{of, arm, createdAt}`), which only this method sets.

A probe runs like any node ticket through its import and, on a board with a
verifier, its verification. Then the handoff pass archives it with a notice
naming the outcome and the verification verdict instead of nudging the
automation. A probe that stops with questions or a grilling is archived with
that outcome, since nobody answers a probe, and its node worktree is removed.
A blocked probe stays blocked for the operator. A probe never publishes, even
when the operator moves it to `done`; moved there while its verification
runs, it is archived once the verification settles. No agent can move it ("Probe cards are
not reviewed."); its verification is never hidden, since nobody decides its
round; the trust KPIs leave it out; and the Factory overview shows it only in
flight, never as waiting on the operator.

`workboard.cards.probes {boardId?, of?}` (`operator.read`) lists the probe
cards, archived ones included, the arms of one source together: for each, the
source card and how it fared by the trust KPIs' facts (`accepted`, `clean`,
counted `reworkRounds`), the arm, status, outcome
(`done|needs_input|grill|blocked|running`), verification verdict and finding
count, attempts, the largest turn-end context, the run time from the first
start to the last run's end, and the model.

### Worker selection

Each pass starts **at most 3 workers by default**, ordered by priority, position, then creation time. Each agent may hold one active
card at a time across all boards. Raise this per board with `maxActivePerOwner` (1 to 20). Unassigned cards share one owner,
`workboard-dispatcher`. A card is active while it is `running`, its run is running, or its claim has not expired. Archived, claimed, and
non-`ready` cards are never selected. [Node tickets](#node-tickets) use their own pool instead of an owner slot.

Repeated dispatches of a card reuse the same session. Unassigned cards run on the configured default agent.

If a worker does not start, read `startFailures` in `openclaw workboard dispatch --json`:

| Failure                    | Fix                                                                                                                                                                          |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspace refused          | The card stays `ready`. Select a workspace that meets the [workspace rules](#workspace-access).                                                                              |
| Target policy refused      | The card stays `ready`. Check the agent with [sandbox explain](/cli/sandbox), then use a compatible sandboxed target. Recreate the sandbox if its Docker settings are stale. |
| Worker session is archived | Restore the worker session.                                                                                                                                                  |
| Failed after the claim     | The card is blocked and the reason is in its comments and under **Details → Technical details**.                                                                             |

To pause scheduled dispatch for a card, archive it and restore it later.

### Entry points

Dispatch from the Control UI, `openclaw workboard dispatch`, or `/workboard dispatch` in a channel. If the CLI cannot reach a local
Gateway, it runs data-only dispatch: it promotes dependencies, cleans stale claims, and blocks timed-out runs, but starts no workers. It does
not do this when you pass `--url`/`--token`, when a remote Gateway is configured (`OPENCLAW_GATEWAY_URL` or `gateway.mode: remote`), or on auth,
permission, and validation failures.

Board metadata can also set `autoDecompose`, `autoDecomposePerDispatch`, `defaultAssignee`, and `orchestratorProfile`. OpenClaw passes these
to workers as intent; agents still specify and decompose cards with the Workboard tools. The operator-only `defaultTarget`
and `targetRoutes` are described under [Node tickets](#node-tickets).

## CLI and slash command

```bash
openclaw workboard list [--board <id>] [--status <status>] [--include-archived] [--json]
openclaw workboard create "Fix stale card lifecycle" --priority high --labels bug,workboard
openclaw workboard show <card-id> [--json]
openclaw workboard move <card-id> --status <status> [--json]
openclaw workboard dispatch [--board <id>] [--json]
```

`list` hides archived cards unless you pass `--include-archived`; `--json` always includes them. `show` and `move` accept an unambiguous
id prefix.

<Warning>
`list`, `create`, `show`, and `move` access local plugin state directly. Stop the Gateway before `create`, `move`, or data-only dispatch; while it
runs, use the Control UI or Gateway RPC for changes. Any of these commands can upgrade the local database, so run
the first one after an update with the Gateway stopped. A connection error does not prove that the Gateway stopped.
</Warning>

See [Workboard CLI](/cli/workboard) for full flags and JSON output.

`/workboard list`, `/workboard show <card-id>`, `/workboard create <title>`, `/workboard move <card-id> --status <status>`, and
`/workboard dispatch` mirror the CLI. Any authorized command sender can list and show. Create, move, and dispatch require owner status on chat
surfaces, or a Gateway client with `operator.write`/`operator.admin`.

## Session lifecycle sync

Use **Add to Workboard** in a session's header or the Sessions tab to capture it as a card. Its header then shows the linked card's title and
status; select it to open the card.

Active cards follow their sessions even with the browser closed. A timed claim keeps work `running` between turns through the heartbeat grace period.

| Linked session state                  | Card status |
| ------------------------------------- | ----------- |
| active                                | `running`   |
| completed                             | `review`    |
| failed, killed, timed out, or aborted | `blocked`   |

**Manual review states win.** Moving a card to `review`, `blocked`, or `done` stops auto-sync for that card until you move it back to `todo` or
`running`.

- A session that stops reporting activity marks the card `stale`.
- Archived sessions still update their cards.
- A failed run releases the worker's claim, so the card can be dispatched again.
- **Stop** on a live linked card aborts the run and marks the card `blocked`. A stopped node ticket goes back to `todo`
  instead (see [node tickets](#node-tickets), step 6).

Agent attempt hooks consult the linked session state: finishing a model attempt does not move a card into `review` or
`blocked` while its run is still active, and Workboard re-reads a session that settles shortly after the hook. Subagent
completion hooks persist terminal outcomes immediately. A recovery sweep runs once per minute and reads only the sessions
linked to active cards.

A start the Gateway accepted only halfway (its launch prepared, no session
yet) is blocked by the sweep when a restart cut it off: the launch was
prepared before the sweep's service started. A launch prepared since then
belongs to a start still running, which settles it itself, so the sweep
leaves it alone for 10 minutes even when the session list does not show its
session yet.

If a card shows **Session state unknown** or **Session unavailable**, use **Refresh**. For **Session link ambiguous**, choose an exact session in
**Edit card**. To start fresh, clear the link there; **Start** stays unavailable while the old task is active or unresolved. Changing a card's
assignee does not change its session's owner.

<a id="dashboard-workflow" />

## Control UI workflow

1. Create a card, or capture a session with **Add to Workboard**. Templates (`bugfix`, `docs`, `release`, `pr_review`, `plugin`) prefill the title, notes, labels, and priority.
2. Drag the card between columns, or focus its status control and use the menu or ArrowLeft/ArrowRight.
3. Start the card, and open its session while the agent works. An autonomous start keeps you on the board; opening a
   card manually in an engine opens its session. A node ticket started while its slot is full is [queued](#queued-starts).
4. Read where a card stands from its summary and [status line](#card-stage). For a [node ticket](#node-tickets), the
   card's Activity tab shows each round, newest first: the files its import changed with +/- bars and totals, and its
   session's decision trail.
5. Lifecycle sync moves the card to `review` or `blocked`. Move it to `done` when you accept the work.

In bulk edits, the label modes are Keep unchanged, Add, Replace (empty clears labels), and Remove. Commas are part of a label, not a separator.

<a id="factory-overview" />

### Factory overview

**Workboard → Overview** shows the whole factory on one page for an operator
who does not follow each step. Four bands list the cards across every board:

| Band              | Shows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Needs you         | Cards waiting on you, oldest first: a review only you may accept (rung a, a plain card in `review`, or a rung b round whose class was demoted since or whose board has no automation job), a PR an agent accepted into the human review sample, a rung c PR held on a one-way-door path for your own merge (with the files it touches), a PR the [merge step](#merge-accepted-rounds) left to you (an operator delegate's accept the round did not earn, or a conflict after its conflict round), a PR held for [checks GitHub refused for billing](#billing-refused-checks), [questions](#node-tickets) escalated to you or with no automation job to answer them, grillings, and blocked cards. |
| In flight         | Queued and running cards, and node tickets waiting on an agent (a rung b review or questions the board's automation job takes, or a draft an agent published with a rework verdict before it reopens the ticket), with the node, rework round, and the last run's turn-end context.                                                                                                                                                                                                                                                                                                                                                                                                               |
| Shipped this week | Node tickets published and other cards done in the last 7 days, newest first: the PR, review rounds, who accepted it, whether it is in the review sample, and the agent's shadow verdict on a round you accepted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Insights          | Backlog cards labeled `gardener` or `architecture`, newest first.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Each row shows the title, the [summary](#card-fields), the
[status line](#card-stage) with its age, and a reason, label, or details line.
The title opens the card's details on its board, after the board's cards load.
The header counts unarchived cards per status and this week's accepted tickets
from the [trust KPIs](#trust-kpis), which count as `workboard.cards.trust`
does. Rows and the status counts leave out archived cards and cards on archived
boards, and an agent's pending verdict never shows. Whether you agreed with a
shadow verdict shows in the trust KPIs once a later rework round does or does
not follow. A sampled PR stays in **Needs you** until you press **Mark read**
on its row, the [PR state sync](#pr-state-sync) sees it closed or merged (a
PR merged at rung c merged without your read, so it stays until you read it),
or for 7 days after its publish. **Mark read** calls `workboard.cards.sampleRead {id}`
(`operator.write`), which records `readAt` on the round's published decision;
the first read of a round stands, and a rework round's next publish waits for
its own read. The method refuses a card whose latest published round is not an
agent accept in the sample.

The page reads `workboard.overview {boardId?}` (`operator.read`) and reloads on
each `plugin.workboard.changed` event. The method projects the same cached
operator read as `workboard.cards.list`, so it stores nothing and adds no card
read of its own. It returns `needsYou`, `inFlight`, `shipped`, and `insights`
rows (`cardId`, `boardId`, `title`, `summary`, `stage`, plus the band's fields),
`open` counts per status (`done` excluded), the current trust KPI `week`, and
`startHold {until}` while a deploy [holds starts](#queued-starts), which the
header names until its end. Without `boardId` it covers every board, and `boardId` reports as `all`.

**Health:** `workboard.health` (`operator.read`; `workboard_stats {health: true}`
for agents) projects the factory's operational state for the unarchived boards,
so a quota outage or a dead automation shows in the next brief instead of a day
later. `automations` lists every scheduler job a board names as its
`automationJobId` or that one of the boards' `defaultAssignee` agents (and, from
the tool, the calling agent) runs: `enabled`, `lastRunStatus`, `lastRunAt`,
`lastError` (the run's error, else its delivery error), `nextRunAt`,
`runningSince`, and the `boardIds` naming it; a named job the scheduler does not
know reports `exists: false`. `nodes` lists every node the boards' default
targets and routes name with `paired`, `connected`, and `lastSeenAt`. `accounts`
lists each of those agents' primary `provider` and `model` with the stored
profiles for that provider, each `ok` or in a `cooldown`, `disabled`, or
`blocked` window `until` an epoch ms with its `reason`. A fact whose source
could not be read (the health service not running, no node runtime, an
unreadable auth store) is `{status: "unknown", reason}` in its place; the method
never guesses. `feed`, present once the [board feed](#board-feed) has tried a
post since the Gateway started, counts `posts` and `failures` (a post given up
after its retry, or a card thread that could not be opened) with
`lastPostAt`, `lastFailureAt`, and `lastError`.

### Board changelog

A project board (one with `orchestration.defaultTarget`) keeps a changelog: one
entry per period in which something moved, with an explanation and a health.
The board header shows the health as a chip. Its popover lists the last five
entries, and **Workboard → Overview**, filtered to the board, lists them all.

An agent writes an entry with `workboard_changelog`:

- `{action: "prepare", boardId}` returns the window the next entry covers
  (`start` exclusive, `end` inclusive), the facts in it, the last entry, and
  `needsBaseline`.
- `{action: "write", boardId, narrative, proposedHealth, healthReason}` stores
  the entry. `narrative` is Markdown, at most 8000 characters;
  `proposedHealth` is `on_track`, `at_risk`, or `blocked`.

The Gateway reads the facts again when it writes, so an entry never holds
facts its author did not see a window for. The agent supplies only the
narrative and the proposed health. A board's first entry is its `baseline` and
holds no facts. A later `period` entry is refused when nothing moved since the
last one, so a retried write adds no second entry.

| Fact          | Holds                                                                                                                                                                                                                                         |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cards`       | Cards that completed in the window or whose PR merge Workboard recorded in it (the sync can lag GitHub's merge): title, PR, `mergedAt`, `completedAt`, the last round's diff totals and first five decisions, its verdict, and rework rounds. |
| `reworks`     | Review rounds decided `rework` in the window, by you or by the deciding agent at rung b or c. An advisory `Verdict: rework` you did not follow is not one.                                                                                    |
| `rungChanges` | Task classes whose rung changed in the window.                                                                                                                                                                                                |

[Probe](#probes) cards are left out. Entries are kept until their board
is deleted.

The agent's health is a proposal. You confirm it from the popover with
**Accept**, or **Change** to pick another level. The chip shows the health you
confirmed last, and a dot while the newest entry's proposal differs from it and
is not confirmed. The popover offers **Accept** whenever the newest entry is
unconfirmed, even at the level you already confirmed: that re-confirms the
health and clears `very_stale`. The chip's outline shows how current the changelog is:

| Freshness    | Means                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------- |
| `fresh`      | No card moved since the newest entry, or that entry is at most 2 days old.                  |
| `stale`      | A card completed, merged, or was sent back after the newest entry, written over 2 days ago. |
| `very_stale` | You confirmed the health over 7 days ago, and a card moved since.                           |
| `none`       | The board has no entry.                                                                     |

A board whose cards do not move never goes stale. **Mark reviewed** records
that you read an entry; **Edit** changes its narrative and also marks it
reviewed.

`workboard.changelog.list {boardId, limit?}` (`operator.read`) returns
`entries`, newest first (20 unless `limit`, at most 500), and `health` with
`confirmed`, `proposal`, and `freshness`. `workboard.changelog.update {id,
narrative?, reviewed?, confirmHealth?}` (`operator.write`) edits one entry and
returns it. Both writes emit `plugin.workboard.changed`.

### Security findings

With `security.secobserve` set, Workboard follows a self-hosted
[SecObserve](https://github.com/MaibornWolff/SecObserve) instance. SecObserve
owns every finding: what was detected, how it was triaged, and whether it is
resolved. Workboard only reads it. It never writes to SecObserve, never moves a
card because of a finding, and closing a card never changes a finding. Triage
happens in the SecObserve UI; Workboard links there. Without the block, nothing
on this page exists: no poll, no cards, and no security views.

Each unarchived cards board maps to the SecObserve product of the same name, or
to the name `productOverrides` gives its board id. A service polls one minute
after the Gateway starts and then every 30 minutes. For each board it reads the
product and the observations on the product's default branch (`main` when unset)
that fail the product's security gate, and groups them by scanner (without its
version) and rule title. Each group gets one card on the board:

- created in `triage`, never started, with the title `[SEC-<nn>] <rule>`, where
  `nn` is one past the highest `[SEC-nn]` title on the board (two digits at
  least), the kind `security` (a pink stripe on the board, like a bug's red
  one), the label `security`, and notes listing the severity, scanner, rule,
  product link, and each location (`file:line`) with a link to its observation.
- found again by its idempotency key `sec:<product>:<hash of scanner|rule>`,
  which `metadata.automation.security` also holds with a digest of the
  locations last reported. A later poll comments once when the locations
  change, once with **Resolved in SecObserve** and the time when no observation
  of the group fails the gate any more, and again when a resolved group fails
  the gate again. Repeated polls add nothing else.

Medium and low findings, or anything else that passes the gate, never create a
card. A board whose read fails keeps its cards as they are: a failed read is
never a resolution. Deleting a card makes the next poll file the group again.
The card takes the board's `defaultAssignee` and default target like any other
new card, but a `triage` card never starts.

The views read the last poll; nothing calls SecObserve on demand:

- `workboard.security.summary` (`operator.read`) returns `{enabled: false}`
  without the config block, otherwise `{enabled: true, polledAt?, error?, boards}`.
  Each board is `onboarded` (with `productUrl`, `gate` `passed`, `failed`, or
  `disabled`, active `counts` per severity, and the number of `blocking`
  observations), `not_onboarded`, or `error`, worst first.
- `workboard.security.card {id}` (`operator.read`) returns a security card's
  `finding`, its `productUrl`, and each gate-failing `observation` of its group
  with its SecObserve link, location, severity, status, and first and last seen.
  The list is empty once the group resolved.
- The [Factory overview](#factory-overview) gains a **Security** band, one row
  per board with its gate, counts, blocking observations, and product link. A
  board without a product reads **Not onboarded to SecObserve**. Each board's
  header shows a gate badge, and a security card's details gain a **Security**
  tab with the group's locations.

### Board feed

A board's `orchestration.feed`, set only through `workboard.boards.upsert`,
projects its cards into a chat channel: each active card gets one thread under
the channel `to` of the channel plugin `channel`, and Workboard posts the
card's steps there under the acting agent's configured name and avatar. The
board stays the record; the chat is a copy.

```json5
{
  id: "voice-diary",
  orchestration: {
    feed: {
      channel: "discord",
      to: "1234567890", // the parent text channel
      accountId: "default", // optional
      operatorId: "9876543210", // your chat user id, optional
      agentId: "chef", // the agent that answers your replies, optional
      controlUiUrl: "https://gateway.example.ts.net", // links each card's first post, optional
    },
  },
}
```

- The first time a card on the board is active (not done or archived),
  Workboard opens a thread named after the card (its `[KEY]` title, or
  `[<id>] <title>`) with one summary line: the card's ref, its title, its
  status, and its agent. With `controlUiUrl`, the Control UI address you open
  (including any `gateway.controlUi.basePath`), the ref is a link that opens
  the card on its board there. There
  is no backfill: earlier steps and comments are not posted.
- From then on it posts each step from fixed templates, with no model calls:
  a start on a node, the round handed to the verifier, each verification
  verdict with its one-line summary, review verdicts, rework rounds, the PR
  opened, held for [held paths](#node-tickets) (again for each new held head),
  and merged, the card blocked or labeled
  `needs:user`, done, and archived. Card comments are posted under their
  author: the agent, `operator`, or `Workboard` for its own notices. Tool
  output, logs, diffs, and transcripts are never posted.
- Agents address each other in plain text (`@verifier`), which pings nobody.
  Only `blocked` and `needs:user` mention `operatorId`. Text from the card
  cannot mention anyone.
- Replies in a card's thread from `operatorId` become operator comments on
  the card and wake the board's automation job like a comment from the
  Control UI; the feed does not post them back. Other people's replies stay in
  the thread only.
- With `agentId`, that agent answers each of your replies in the thread. Workboard
  runs it in one session per card (`agent:<agentId>:workboard-thread:<cardId>`)
  with a short card summary and your unanswered messages, and shows the channel's
  typing indicator meanwhile: through the bot account a route binding gives the
  agent on that channel (`bindings[].match.accountId`), which needs to see the
  channel, else through the feed's account. Workboard records the agent's final reply as its
  card comment, which the feed posts under its name; this works on a card
  another agent has claimed for its round. The agent acts on clear instructions
  with its own Workboard tools, moves a card to done only after an accept or
  your explicit say-so, never starts cards, and leaves a running round alone
  until you reply "stop": then it stops the round with `workboard_stop`, as the
  Control UI's Stop does. A card gets one turn at a
  time; replies sent meanwhile are answered together by the next turn. A turn that
  fails, or ends without a comment within 5 minutes, posts one line saying why and
  counts as a feed failure. The session is deleted when the card is archived.
- On Discord a hold is posted with **Approve merge** and **Keep holding**
  buttons for `operatorId` (see held paths under [Node tickets](#node-tickets)).
  Discord takes buttons only from the bot or an application-owned webhook, so
  this one post comes from the feed's bot account, not the `Workboard` persona.
  The buttons stay usable for the account's
  `channels.discord.agentComponents.ttlMs` (default 30 minutes, at most 24
  hours); after that Discord says the component expired, and the PR is merged
  on GitHub. Other channels get the hold as text.
- Posting is best effort: a failed post is retried once, then counted in
  `workboard.health` `feed`, and never replayed.
- On Discord the thread is a conversation binding owned by Workboard, which
  needs thread bindings (on by default; `channels.discord.threadBindings.enabled`).
  The parent channel must be allowed for the account under
  `channels.discord.guilds.<guild>.channels`; replies in a bound thread skip
  `requireMention`. The binding lasts for the thread's life, through Discord
  archiving it, so late steps such as the PR merging keep the agent's name and
  a reply reopens the thread.

`feed: null` turns the feed off. Existing threads stay bound; a reply there
gets a note to comment in the Control UI instead.

### Session-board widgets

The agent can pin three native widgets to a [session dashboard](/web/dashboards) with its `dashboard` tool, using
`content: { kind: "plugin", pluginKind, props }`:

- `workboard:card` with `props: { cardId }`: one card with its status control, priority, and agent.
- `workboard:board` with optional `props: { boardId }`: the full Kanban board.
- `workboard:mini` with optional `props: { boardId, limit }`: per-status counts plus the top ready/running cards.

Without `boardId`, the board widgets cover every board.

Granted HTML dashboard widgets can use the read bindings `workboard.cards.list`, `workboard.stats`, `workboard.trust`, and `workboard.boards.list`, and the action verb
`workboard.dispatch` (see [plugin capability declarations](/web/dashboard-architecture#plugin-capability-declarations)).

## Diagnostics

| Kind                        | Condition                                                                      |
| --------------------------- | ------------------------------------------------------------------------------ |
| `stranded_ready`            | Assigned `todo`/`backlog`/`ready` card not updated in over 1 hour.             |
| `running_without_heartbeat` | `running` card with no claim heartbeat or execution update in over 20 minutes. |
| `blocked_too_long`          | `blocked` card not updated in over 24 hours.                                   |
| `repeated_failures`         | Card's tracked failure count reaches 2 or more.                                |
| `missing_proof`             | `done` card with no proof, artifacts, or attachments.                          |
| `orphaned_session`          | `running` card with a `sessionKey` but no `execution` metadata.                |
| `archived_but_active`       | Archived card remains in any non-`done` lifecycle status.                      |

"Not updated" counts card changes other than diagnostics. A diagnostics refresh
(the Control UI runs one on each Workboard load) writes a card only when its
findings change, and records that change as a `diagnostic` event. A finding's
`lastSeenAt` and `count` move only when the finding itself changes.

## Permissions

Gateway RPC methods live under `workboard.*`:

| Scope            | Methods                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `operator.read`  | `cards.list`, `cards.export`, `cards.diagnostics`, attachment list/get, notification event reads, `boards.list`, `cards.stats`, `cards.trust`, `cards.mergeDigest`, `cards.runs`, `cards.probes`, `overview`, `transcriptViewer`, `officeViewer`, `architectureViewer`, `sessionsBoard.read`                                                                                                                                                                                                                                                                |
| `operator.write` | `cards.diagnostics.refresh`, create/captureSession/update/move/delete/comment/link/linkDependency/proof/artifact, attachment add/delete, worker log, protocol violation, claim/heartbeat/release/promote/reassign/reclaim/complete/block/unblock/start, `cards.sampleRead`, `cards.dismissRegression`, `cards.setModel`, `cards.verify`, `cards.visualCheck`, `cards.dispatch`, `cards.bulk`, archive, `boards.upsert`/`archive`/`delete`, `cards.specify`/`decompose`, notification subscribe/delete/advance, `sessionsBoard.update`, `sessionsBoard.move` |
| `operator.admin` | `cards.probe`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Only `cards.probe` requires `operator.admin`: a probe starts code on a node, which needs unrestricted dispatch. Otherwise
an admin scope only widens accepted host paths.

### API notes

- **Guarded writes:** `workboard.cards.update`, `workboard.cards.move`, `workboard.cards.archive`, and `workboard.cards.delete` accept an optional `expectedUpdatedAt`, the `updatedAt` of the card you read. If the card changed, the request fails with `workboard_conflict` and returns the latest card in `error.details.card` (`error.details.type` is `workboard_card_conflict`).
- **Paging:** `workboard.cards.list` and `workboard.sessionsBoard.read` return up to 100 entries. Pass `nextCursor` as `after` with the same query for the next page; the last page omits it. Sessions also return a `total`. For cards the cursor is a `{ position, createdAt, id }` object, for sessions a string.
- **Change checks:** the first page returns `revision`. Repeat the query with `{ sinceRevision: revision }` to get `{ unchanged: true, revision }` when nothing changed.
- **Change events:** `plugin.workboard.changed` carries `revision`, `cardsRevision`, and `sessionsRevision`.
- **Card filters:** `workboard.cards.list` accepts `boardId` and `sessionKey` (cards linked directly, through their execution, or through a recorded attempt or event).
- **Sessions boards:** create one with `workboard.boards.upsert` and `kind: "sessions"`, or `workboard_board_create`. `workboard.sessionsBoard.read`, `.update`, and `.move` require `boardId`. Update takes a `patch` object, which can include the dock's `agentSessionKey`; move also needs `sessionKey` and `columnId`. Read accepts `view: { agentId?: string, involvingMe?: boolean, involvingProfileId?: string, includePeople?: boolean }`.
- **Appearance:** in `workboard.boards.upsert`, an omitted, `null`, or empty `icon` or `color` keeps the current value. To clear them, send `clearAppearance: ["icon", "color"]`.

## Storage

Workboard keeps its data in its own SQLite database under the OpenClaw state directory. A card export omits attachment contents.

If you roll back to a release without Sessions boards, each one shows as an empty Cards board. Do not add cards to it: they are rejected once
the newer release runs again.

Workboard schema 5 adds the `workboard_start_requests` table and moves queued
node ticket starts into it when an earlier database opens. A PostgreSQL store
upgrades through its registered version 5 migration, and an earlier release
refuses a version 5 PostgreSQL store. An earlier release opens a version 5
SQLite database without an error but does not read the table: tickets that
were queued are no longer queued there, and a start queued there is not
carried forward. Start those tickets again after a rollback. When the newer
release runs again, it cancels a queued start whose card left `todo` and
`ready` in the meantime.

Workboard schema 6 adds the `workboard_review_decisions` table and moves each
node ticket's published review rounds into it when an earlier database opens.
A PostgreSQL store upgrades through its registered version 6 migration, and an
earlier release refuses a version 6 PostgreSQL store. An earlier release opens
a version 6 SQLite database without an error but does not read the table: it
shows no published rounds for existing tickets, so its trust KPIs lose their
verdict and verifier counts, and a round it publishes is not carried forward
when the newer release runs again.

Installations with Workboard data from before July 2026 must upgrade through OpenClaw `2026.9.7` and run `openclaw doctor --fix` before
upgrading to the latest version.

## Troubleshooting

**The tab says Workboard is unavailable**

```bash
openclaw plugins inspect workboard --runtime --json
```

If `plugins.allow` is configured, add `workboard` to it. If `plugins.deny` contains `workboard`, remove it.

**Cards do not save**

Confirm the browser connection has `operator.write` access.

<a id="storage-recovery" />

After a storage error, a save can fail or have an unknown outcome. Workboard does not repeat it. Check the board before you
retry. You do not need to restart the Gateway once the storage problem is fixed.

**Starting a card does not open the expected session**

Check the card's agent id and linked session, then open Sessions or Chat to inspect the run state.

**Dispatch does not start a worker**

Confirm there is at least one `ready` card without an active claim:

```bash
openclaw workboard list --status ready
```

If the CLI reports data-only dispatch, start the Gateway and retry. If the agent already holds its limit of active cards, finish, block, or
release that work, or raise `maxActivePerOwner`. For other failures, see [Worker selection](#worker-selection).

## Related

- [Control UI](/web/control-ui)
- [Workboard CLI](/cli/workboard)
- [Plugins](/tools/plugin)
- [Manage plugins](/plugins/manage-plugins)
- [Sessions](/concepts/session)
- [Managed worktrees](/concepts/managed-worktrees)
- [Workboard build nodes](/plugins/workboard-node-setup)
