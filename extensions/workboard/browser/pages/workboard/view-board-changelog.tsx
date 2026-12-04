/** @jsxImportSource @solidjs/web */
import { createSignal, For, onSettled, Show } from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { workboardHost } from "../../host.ts";
import { t } from "../../i18n/index.ts";
import { createBoardChangelog } from "../../lib/workboard/changelog.ts";
import { WORKBOARD_CHANGED_EVENT, WORKBOARD_HEALTH_LEVELS } from "../../lib/workboard/types.ts";
import { cardRelativeTime } from "./view-card-time.tsx";
import { ChangelogEntry } from "./view-changelog-entry.tsx";
import { workboardPopoverRef } from "./view-popover.ts";

const POPOVER_ID = "workboard-board-changelog";
const POPOVER_ENTRIES = 5;

/**
 * The board header's health chip and its changelog popover. The chip shows the
 * confirmed health, a dot while a proposal waits, and how current the
 * changelog is. Mount it keyed by board id: it reads one board for its lifetime.
 */
export function BoardChangelog(props: {
  boardId: string;
  client: GatewayBrowserClient | null | undefined;
  canWrite: boolean;
  onOpenHistory: () => void;
}) {
  const [open, setOpen] = createSignal(false);
  const [choosing, setChoosing] = createSignal(false);
  // The controller owns the read; this revision tells the rendering to reread it.
  const [revision, setRevision] = createSignal(0);
  const changelog = createBoardChangelog({
    boardId: () => props.boardId,
    limit: POPOVER_ENTRIES,
    client: () => props.client,
    onChange: () => setRevision((value) => value + 1),
  });
  onSettled(() => {
    changelog.refresh();
    const stop = workboardHost().onEvent(WORKBOARD_CHANGED_EVENT, changelog.onChange);
    return () => {
      stop();
      changelog.dispose();
    };
  });
  const read = <T,>(value: () => T) => {
    void revision();
    return value();
  };
  const health = () => read(() => changelog.view?.health);
  const staleNote = () => {
    const freshness = health()?.freshness;
    return freshness === "stale" || freshness === "very_stale"
      ? t(`workboard.changelogFreshness.${freshness}`)
      : undefined;
  };
  const confirm = (entryId: string, level: (typeof WORKBOARD_HEALTH_LEVELS)[number]) => {
    const proposal = health()?.proposal;
    setChoosing(false);
    void changelog.update(entryId, {
      confirmHealth: {
        level,
        // The proposal's reason explains its own level only.
        ...(proposal?.level === level ? { reason: proposal.reason } : {}),
      },
    });
  };
  return (
    <>
      <button
        class="btn workboard-changelog-button"
        type="button"
        popovertarget={POPOVER_ID}
        aria-haspopup="dialog"
        aria-expanded={open() ? "true" : "false"}
        title={t("workboard.changelogOpen")}
        data-health={health()?.confirmed?.level ?? "none"}
        data-freshness={health()?.freshness ?? "none"}
        aria-label={t("workboard.changelogChipLabel", {
          health: t(`workboard.changelogHealth.${health()?.confirmed?.level ?? "none"}`),
          note: staleNote() ?? "",
        })}
      >
        <span class="workboard-changelog-button__dot" aria-hidden="true" />
        <span>{t(`workboard.changelogHealth.${health()?.confirmed?.level ?? "none"}`)}</span>
        <Show when={health()?.proposal?.differs}>
          <span
            class="workboard-changelog-button__pending"
            role="img"
            aria-label={t("workboard.changelogProposalPending")}
          />
        </Show>
      </button>
      <div
        class="workboard-board-info workboard-changelog"
        id={POPOVER_ID}
        popover="auto"
        role="dialog"
        aria-label={t("workboard.changelogOpen")}
        ref={workboardPopoverRef("start")}
        onToggle={(event) => setOpen(event.newState === "open")}
      >
        <Show when={open()}>
          <Show when={read(() => changelog.error)}>
            {(message) => (
              <p class="workboard-changelog__note" role="status">
                {t("workboard.changelogUnavailable", { error: message() })}
              </p>
            )}
          </Show>
          <section class="workboard-board-info__section">
            <Show
              when={health()?.confirmed}
              fallback={
                <p class="workboard-changelog__note">{t("workboard.changelogHealth.none")}</p>
              }
            >
              {(confirmed) => (
                <p class="workboard-changelog__health">
                  <strong>{t(`workboard.changelogHealth.${confirmed().level}`)}</strong>
                  <Show when={confirmed().reason}>
                    <span>{confirmed().reason}</span>
                  </Show>
                  <span class="workboard-changelog__note">
                    {t("workboard.changelogConfirmed")}{" "}
                    {cardRelativeTime(confirmed().confirmedAt, Date.now())}
                  </span>
                </p>
              )}
            </Show>
            <Show when={staleNote()}>
              {(note) => <p class="workboard-changelog__note">{note()}</p>}
            </Show>
            <Show when={health()?.proposal}>
              {(proposal) => (
                <div class="workboard-changelog__proposal">
                  <p class="workboard-changelog__health">
                    <span class="workboard-changelog__note">
                      {t("workboard.changelogProposed")}
                    </span>
                    <strong>{t(`workboard.changelogHealth.${proposal().level}`)}</strong>
                    <span>{proposal().reason}</span>
                  </p>
                  <Show when={props.canWrite}>
                    <div class="workboard-changelog-entry__actions">
                      <Show
                        when={choosing()}
                        fallback={
                          <>
                            <button
                              class="btn btn--sm primary"
                              type="button"
                              onClick={() => confirm(proposal().entryId, proposal().level)}
                            >
                              {t("workboard.changelogAccept")}
                            </button>
                            <button
                              class="btn btn--sm"
                              type="button"
                              onClick={() => setChoosing(true)}
                            >
                              {t("workboard.changelogChange")}
                            </button>
                          </>
                        }
                      >
                        <For each={WORKBOARD_HEALTH_LEVELS}>
                          {(level) => (
                            <button
                              class="btn btn--sm"
                              type="button"
                              data-health-choice={level}
                              onClick={() => confirm(proposal().entryId, level)}
                            >
                              {t(`workboard.changelogHealth.${level}`)}
                            </button>
                          )}
                        </For>
                      </Show>
                    </div>
                  </Show>
                </div>
              )}
            </Show>
          </section>
          <For
            each={read(() => changelog.view?.entries ?? [])}
            keyed={(entry) => entry.id}
            fallback={<p class="workboard-changelog__note">{t("workboard.changelogEmpty")}</p>}
          >
            {(entry) => (
              <ChangelogEntry
                entry={entry()}
                canWrite={props.canWrite}
                onUpdate={(patch) => void changelog.update(entry().id, patch)}
              />
            )}
          </For>
          <button class="btn btn--sm" type="button" onClick={() => props.onOpenHistory()}>
            {t("workboard.changelogHistory")}
          </button>
        </Show>
      </div>
    </>
  );
}
