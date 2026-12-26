/** @jsxImportSource @solidjs/web */
import { createMemo, For, Show } from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { Markdown } from "../../components/host-components.tsx";
import { icons } from "../../components/icons.tsx";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { WorkboardCard } from "../../lib/workboard/types.ts";
import { type CardFileList, createCardFileList, type SettledList } from "./card-node-files.ts";
import {
  draftedSpecCards,
  parseSpecTicket,
  type SpecFile,
  specFiles,
  type SpecTicketFile,
} from "./spec-tickets.ts";
import { CardPullRequest } from "./view-card-content.tsx";
import type { DetailNavigation } from "./view-card-detail-records.tsx";
import { RelativeTime } from "./view-card-time.tsx";
import { formatStatusLabel } from "./view-helpers.tsx";

type MarkdownState =
  | { status: "loading" }
  | { status: "loaded"; markdown: string }
  | { status: "failed"; error: string };

/** A spec card's PRD and ticket files on one Gateway connection, live files included. */
export type CardSpec = Omit<CardFileList, "refresh"> & {
  /** Lists the shown card again and retries failed reads. */
  refresh(): void;
  /** The file's Markdown, read on first use. */
  markdown(cardId: string, file: SpecFile): MarkdownState;
};

/** Created per connection, so a reconnect lists and reads afresh. */
export function createCardSpec(client: GatewayBrowserClient, requestUpdate: () => void): CardSpec {
  const reads = new Map<string, MarkdownState>();
  const files = createCardFileList(client, requestUpdate, {
    method: "workboard.cards.spec.list",
    live: true,
    onForget: () => reads.clear(),
    // A live file rewritten since the last list has a new key; drop the stale reads.
    onListed: (result) => {
      const { prds, tickets } = specFiles(result);
      const current = new Set([...prds, ...tickets].map((file) => file.key));
      for (const key of reads.keys()) {
        if (key.startsWith("live:") && !current.has(key)) {
          reads.delete(key);
        }
      }
    },
  });
  return {
    show: files.show,
    list: files.list,
    dispose: files.dispose,
    refresh() {
      if (!files.refresh()) {
        return;
      }
      for (const [key, read] of reads) {
        if (read.status === "failed") {
          reads.delete(key);
        }
      }
    },
    markdown(cardId, file) {
      const known = reads.get(file.key);
      if (known) {
        return known;
      }
      const pending: MarkdownState = { status: "loading" };
      reads.set(file.key, pending);
      void Promise.resolve()
        .then(() =>
          client.request<{ markdown: string }>("workboard.cards.spec.get", {
            id: cardId,
            path: file.path,
            ...file.source,
          }),
        )
        .then(
          (result): MarkdownState => ({ status: "loaded", markdown: result.markdown }),
          (error: unknown): MarkdownState => ({ status: "failed", error: formatUiError(error) }),
        )
        .then((settled) => {
          if (reads.get(file.key) === pending) {
            reads.set(file.key, settled);
            requestUpdate();
          }
        });
      return pending;
    },
  };
}

/** Whether a spec card's drawer offers the Spec tab: a PRD or ticket file is listed, or listing failed. */
export function hasSpecFiles(state: SettledList): boolean {
  if (state.status === "unavailable" || state.result.committed.state === "unavailable") {
    return true;
  }
  const files = specFiles(state.result);
  return files.prds.length > 0 || files.tickets.length > 0;
}

function SpecTicketRow(props: {
  file: SpecTicketFile;
  read: MarkdownState | undefined;
  drafted: WorkboardCard | undefined;
  navigation: DetailNavigation;
}) {
  const ticket = () =>
    props.read?.status === "loaded" ? parseSpecTicket(props.read.markdown) : undefined;
  const number = () => String(props.file.number).padStart(2, "0");
  const name = () => props.file.path.slice(props.file.path.lastIndexOf("/") + 1);
  return (
    <li class="workboard-spec__ticket" data-spec-ticket={number()}>
      <div class="workboard-spec__ticket-head">
        <span class="workboard-spec__ticket-number">{number()}</span>
        <span class="workboard-spec__ticket-title">{ticket()?.title ?? name()}</span>
        <Show
          when={props.drafted}
          fallback={
            <span class="workboard-spec__ticket-card">{t("workboard.specNotDrafted")}</span>
          }
        >
          {(card) => (
            <span class="workboard-spec__ticket-card">
              <span class="workboard-spec__ticket-status" data-status={card().status}>
                {formatStatusLabel(card().status)}
              </span>
              <button
                type="button"
                class="workboard-detail__card-link"
                onClick={() => props.navigation.openCard(card())}
              >
                {card().title}
              </button>
            </span>
          )}
        </Show>
      </div>
      <Show when={ticket()?.blockedBy}>
        {(blockedBy) => (
          <p class="workboard-spec__ticket-meta">
            {t("workboard.specBlockedBy", { tickets: blockedBy() })}
          </p>
        )}
      </Show>
      <Show when={ticket()?.operatorRun.length ? ticket()?.operatorRun : undefined}>
        {(checks) => (
          <ul class="workboard-spec__operator-run" aria-label={t("workboard.specOperatorRun")}>
            <For each={checks()}>
              {(check) => <li>{t("workboard.specOperatorRunCheck", { check })}</li>}
            </For>
          </ul>
        )}
      </Show>
      <SpecFileBody file={props.file} read={props.read} label={t("workboard.specTicketFile")} />
    </li>
  );
}

/** A collapsible rendered file, or why it is not shown yet. */
function SpecFileBody(props: {
  file: SpecFile;
  read: MarkdownState | undefined;
  label: string;
  open?: boolean;
}) {
  return (
    <details class="workboard-spec__file" open={props.open}>
      <summary title={props.file.path}>
        {props.label} · {props.file.path}
      </summary>
      <Show
        when={props.read?.status === "loaded" ? props.read.markdown : undefined}
        fallback={
          <p class="workboard-grilling__note">
            {props.read?.status === "failed"
              ? t("workboard.specFileFailed", { error: props.read.error })
              : t("workboard.screenshotLoading")}
          </p>
        }
      >
        {(markdown) => (
          <div class="workboard-spec__markdown">
            <Markdown markdown={markdown()} />
          </div>
        )}
      </Show>
    </details>
  );
}

/**
 * The Spec tab of a spec card: the round's summary and draft PR, one row per
 * ticket file with the card drafted from it, and the PRD.
 */
export function SpecPanel(props: {
  spec: CardSpec;
  card: WorkboardCard;
  cards: readonly WorkboardCard[];
  listed: SettledList;
  navigation: DetailNavigation;
  active: boolean;
  revision?: number;
}) {
  const loaded = () => (props.listed.status === "loaded" ? props.listed : undefined);
  const files = createMemo(() => {
    const listed = loaded();
    return listed ? specFiles(listed.result) : { prds: [], tickets: [] };
  });
  const drafted = createMemo(() => draftedSpecCards(props.card, props.cards));
  const read = (file: SpecFile) => {
    void props.revision;
    return props.active ? props.spec.markdown(props.card.id, file) : undefined;
  };
  const unavailable = () => {
    const listed = loaded();
    if (!listed) {
      return props.listed.status === "unavailable" ? props.listed.error : undefined;
    }
    const { committed, live } = listed.result;
    return committed.state === "unavailable"
      ? committed.reason
      : live?.state === "unavailable"
        ? live.reason
        : undefined;
  };
  const summary = () => props.card.metadata?.automation?.summary;
  return (
    <section
      class="workboard-detail__tabpanel workboard-spec"
      id="workboard-detail-panel-spec"
      role="tabpanel"
      aria-labelledby="workboard-detail-tab-spec"
      tabindex="0"
      hidden={!props.active}
    >
      <Show when={summary() || props.card.pullRequestUrl}>
        <section class="workboard-detail__summary" aria-label={t("workboard.detailSummary")}>
          <Show when={summary()}>{(text) => <Markdown markdown={text()} />}</Show>
          <CardPullRequest card={props.card} />
        </section>
      </Show>
      <div class="workboard-prototypes__bar">
        <h3 class="workboard-spec__heading">{t("workboard.specTickets")}</h3>
        <Show when={loaded()}>
          {(listed) => (
            <span class="workboard-screens__listed">
              <RelativeTime timestamp={listed().listedAt} now={Date.now()} format="listed" />
            </span>
          )}
        </Show>
        <button
          type="button"
          class="btn btn--icon btn--ghost workboard-screens__refresh"
          aria-label={t("workboard.screensRefresh")}
          title={t("workboard.screensRefresh")}
          onClick={() => props.spec.refresh()}
        >
          {icons.refresh}
        </button>
      </div>
      <Show when={unavailable()}>
        {(reason) => (
          <p class="workboard-screens__unavailable" role="status">
            {t("workboard.specUnavailable", { error: reason() })}
          </p>
        )}
      </Show>
      <Show when={files().prds.length > 0 && files().tickets.length === 0}>
        <p class="workboard-spec__warning" role="status">
          {icons.alertTriangle}
          <span>{t("workboard.specNoTickets")}</span>
        </p>
      </Show>
      <Show when={files().tickets.length > 0}>
        <ol class="workboard-spec__tickets">
          <For each={files().tickets} keyed={(file) => file.key}>
            {(file) => (
              <SpecTicketRow
                file={file()}
                read={read(file())}
                drafted={drafted().get(file().number)}
                navigation={props.navigation}
              />
            )}
          </For>
        </ol>
      </Show>
      <For each={files().prds} keyed={(file) => file.key}>
        {(file) => (
          <SpecFileBody file={file()} read={read(file())} label={t("workboard.specPrd")} open />
        )}
      </For>
    </section>
  );
}
