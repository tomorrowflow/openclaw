/** @jsxImportSource @solidjs/web */
import type {
  WorkboardBoardSummary,
  WorkboardSecurityBoard,
  WorkboardSecurityCardRead,
  WorkboardSecuritySummary,
} from "@openclaw/workboard-contract";
import { createMemo, Errored, For, Loading, Show } from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { WorkboardCard } from "../../lib/workboard/types.ts";

export function securityTone(board: WorkboardSecurityBoard): string {
  return board.state === "onboarded" ? board.gate : board.state;
}

export function securityBoardLabel(board: WorkboardSecurityBoard): string {
  if (board.state === "error") {
    return t("workboard.securityBadgeError");
  }
  if (board.state === "not_onboarded") {
    return t("workboard.securityNotOnboardedShort");
  }
  return board.gate === "failed"
    ? t("workboard.securityBadgeFailing", { count: String(board.blocking) })
    : t(`workboard.securityGate.${board.gate}`);
}

function badgeTitle(board: WorkboardSecurityBoard): string {
  if (board.state === "error") {
    return board.error;
  }
  return t(
    board.state === "onboarded"
      ? "workboard.securityProductLink"
      : "workboard.securityNotOnboarded",
  );
}

export function BoardSecurityBadge(props: {
  client: GatewayBrowserClient;
  board: WorkboardBoardSummary;
}) {
  const summary = createMemo(() => {
    void props.board.total;
    void props.board.updatedAt;
    return props.client
      .request<WorkboardSecuritySummary>("workboard.security.summary", {})
      .catch(() => undefined);
  });
  const entry = () => {
    const loaded = summary();
    return loaded?.enabled
      ? loaded.boards.find((board) => board.boardId === props.board.id)
      : undefined;
  };
  return (
    <Loading>
      <Show when={entry()}>
        {(board) => (
          <a
            class={[
              "workboard-board-security",
              `workboard-board-security--${securityTone(board())}`,
            ]}
            href={productUrl(board())}
            target="_blank"
            rel="noreferrer"
            title={badgeTitle(board())}
          >
            {securityBoardLabel(board())}
          </a>
        )}
      </Show>
    </Loading>
  );
}

function productUrl(board: WorkboardSecurityBoard): string | undefined {
  return board.state === "onboarded" ? board.productUrl : undefined;
}

export function SecurityPanel(props: {
  client: GatewayBrowserClient;
  card: WorkboardCard;
  active: boolean;
}) {
  const read = createMemo(() => {
    void props.card.updatedAt;
    return props.client.request<WorkboardSecurityCardRead>("workboard.security.card", {
      id: props.card.id,
    });
  });
  return (
    <section
      class="workboard-detail__tabpanel workboard-security"
      id="workboard-detail-panel-security"
      role="tabpanel"
      aria-labelledby="workboard-detail-tab-security"
      tabindex="0"
      hidden={!props.active}
    >
      <Loading fallback={<p class="workboard-security__note">{t("workboard.securityLoading")}</p>}>
        <Errored
          fallback={(error) => (
            <p class="workboard-security__note">
              {t("workboard.securityUnavailable", { error: formatUiError(error()) })}
            </p>
          )}
        >
          <dl class="workboard-security__finding">
            <dt>{t("workboard.securitySeverity")}</dt>
            <dd>{t(`workboard.securitySeverities.${read().finding.severity}`)}</dd>
            <dt>{t("workboard.securityRule")}</dt>
            <dd>{read().finding.rule}</dd>
            <dt>{t("workboard.securityScanner")}</dt>
            <dd>{read().finding.scanner}</dd>
          </dl>
          <Show
            when={read().observations.length}
            fallback={
              <p class="workboard-security__note">
                {read().finding.resolvedAt === undefined
                  ? t("workboard.securityNoCurrentData")
                  : t("workboard.securityResolved")}
              </p>
            }
          >
            <ul class="workboard-security__observations">
              <For each={read().observations}>
                {(observation) => (
                  <li>
                    <a href={observation.url} target="_blank" rel="noreferrer">
                      <code>{observation.location}</code>
                    </a>
                    <span>
                      {t("workboard.securityObservationMeta", {
                        status: observation.status,
                        firstSeen: new Date(observation.firstSeen).toLocaleString(),
                        lastSeen: new Date(observation.lastSeen).toLocaleString(),
                      })}
                    </span>
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <p>
            <a href={read().productUrl} target="_blank" rel="noreferrer">
              {t("workboard.securityProductLink")}
            </a>
          </p>
        </Errored>
      </Loading>
    </section>
  );
}
