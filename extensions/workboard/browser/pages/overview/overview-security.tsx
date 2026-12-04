/** @jsxImportSource @solidjs/web */
import {
  WORKBOARD_SECURITY_SEVERITIES,
  type WorkboardSecurityBoard,
  type WorkboardSecuritySummary,
} from "@openclaw/workboard-contract";
import { For, Show } from "solid-js";
import { t } from "../../i18n/index.ts";
import { securityBoardLabel, securityTone } from "../workboard/view-card-security.tsx";
import { cardRelativeTime } from "../workboard/view-card-time.tsx";

function boardFacts(board: WorkboardSecurityBoard): string[] {
  if (board.state === "not_onboarded") {
    return [t("workboard.securityNotOnboarded")];
  }
  if (board.state === "error") {
    return [t("workboard.securityReadFailed", { error: board.error })];
  }
  const counts = WORKBOARD_SECURITY_SEVERITIES.flatMap((severity) =>
    board.counts[severity]
      ? [
          t("workboard.securityCount", {
            count: String(board.counts[severity]),
            severity: t(`workboard.securitySeverities.${severity}`),
          }),
        ]
      : [],
  );
  return [
    ...(counts.length ? counts : [t("workboard.securityNoActive")]),
    t("workboard.securityBlocking", { count: String(board.blocking) }),
  ];
}

export function SecurityBand(props: {
  summary: WorkboardSecuritySummary | undefined;
  error: string | undefined;
  now: number;
  boardName: (boardId: string) => string;
  boardHref: (boardId: string) => string;
}) {
  const enabled = () => (props.summary?.enabled ? props.summary : undefined);
  return (
    <Show when={enabled() || props.error}>
      <section class="workboard-overview__band" aria-labelledby="workboard-overview-security">
        <h2 id="workboard-overview-security">
          <span>{t("workboard.securityTitle")}</span>
        </h2>
        <Show when={props.error}>
          {(error) => (
            <p class="workboard-overview__empty" role="status">
              {t("workboard.securityUnavailable", { error: error() })}
            </p>
          )}
        </Show>
        <Show when={enabled()}>
          {(summary) => (
            <>
              <p class="workboard-overview__empty">
                <Show when={summary().polledAt} fallback={t("workboard.securityNotPolled")}>
                  {(polledAt) => (
                    <>
                      {t("workboard.securityPolled")} {cardRelativeTime(polledAt(), props.now)}
                    </>
                  )}
                </Show>
              </p>
              <Show when={summary().error}>
                {(error) => (
                  <p class="workboard-overview__empty" role="status">
                    {error()}
                  </p>
                )}
              </Show>
              <ul class="workboard-overview__rows">
                <For each={summary().boards}>
                  {(board) => (
                    <li
                      class={[
                        "workboard-overview__row",
                        `workboard-overview__security--${securityTone(board)}`,
                      ]}
                    >
                      <div class="workboard-overview__row-head">
                        <a class="workboard-overview__title" href={props.boardHref(board.boardId)}>
                          {props.boardName(board.boardId)}
                        </a>
                        <span class="workboard-overview__tag">{securityBoardLabel(board)}</span>
                      </div>
                      <p class="workboard-overview__meta">
                        <For each={boardFacts(board)}>{(fact) => <span>{fact}</span>}</For>
                        <Show when={board.state === "onboarded" ? board.productUrl : undefined}>
                          {(url) => (
                            <span>
                              <a href={url()} target="_blank" rel="noreferrer">
                                {t("workboard.securityProductLink")}
                              </a>
                            </span>
                          )}
                        </Show>
                      </p>
                    </li>
                  )}
                </For>
              </ul>
            </>
          )}
        </Show>
      </section>
    </Show>
  );
}
