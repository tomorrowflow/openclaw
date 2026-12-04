/** @jsxImportSource @solidjs/web */
import { createSignal, For, Show } from "solid-js";
import { Markdown } from "../../components/host-components.tsx";
import { workboardLocale } from "../../host.ts";
import { t } from "../../i18n/index.ts";
import type { WorkboardChangelogPatch } from "../../lib/workboard/changelog.ts";
import type {
  WorkboardChangelogCardFact,
  WorkboardChangelogEntry,
} from "../../lib/workboard/types.ts";

function entryWindow(entry: WorkboardChangelogEntry): string {
  const day = new Intl.DateTimeFormat(workboardLocale(), { month: "short", day: "numeric" });
  return entry.kind === "baseline"
    ? t("workboard.changelogBaseline", { date: day.format(entry.windowEnd) })
    : day.formatRange(entry.windowStart, entry.windowEnd);
}

function factMeta(fact: WorkboardChangelogCardFact): string {
  return [
    fact.changes
      ? t("workboard.changelogDiffstat", {
          files: String(fact.changes.files),
          added: String(fact.changes.added),
          deleted: String(fact.changes.deleted),
        })
      : undefined,
    fact.finalVerdict
      ? t(`workboard.changelogVerdict.${fact.finalVerdict.verdict}`, {
          by: t(`workboard.changelogDecidedBy.${fact.finalVerdict.decidedBy}`),
        })
      : undefined,
    fact.reworkRounds
      ? t("workboard.changelogReworkRounds", { rounds: String(fact.reworkRounds) })
      : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(" · ");
}

/** One changelog entry: its window, narrative, and the card facts the store snapshotted. */
export function ChangelogEntry(props: {
  entry: WorkboardChangelogEntry;
  canWrite: boolean;
  onUpdate: (patch: WorkboardChangelogPatch) => void;
}) {
  const [editing, setEditing] = createSignal(false);
  const [invalid, setInvalid] = createSignal(false);
  let draft: HTMLTextAreaElement | undefined;
  const save = () => {
    const narrative = draft?.value.trim();
    if (!narrative) {
      setInvalid(true);
      return;
    }
    if (narrative !== props.entry.narrative) {
      props.onUpdate({ narrative });
    }
    setInvalid(false);
    setEditing(false);
  };
  const stopEditing = () => {
    setInvalid(false);
    setEditing(false);
  };
  return (
    <article class="workboard-changelog-entry" data-entry-id={props.entry.id}>
      <header class="workboard-changelog-entry__head">
        <span class="workboard-changelog-entry__window">{entryWindow(props.entry)}</span>
        <Show when={props.entry.reviewedAt === undefined}>
          <span class="workboard-changelog-entry__badge">{t("workboard.changelogUnreviewed")}</span>
        </Show>
      </header>
      <Show
        when={editing()}
        fallback={
          <div class="workboard-card__notes">
            <Markdown markdown={props.entry.narrative} />
          </div>
        }
      >
        <textarea
          class="settings-input workboard-changelog-entry__editor"
          aria-label={t("workboard.changelogNarrative")}
          aria-invalid={invalid() ? "true" : undefined}
          rows="6"
          value={props.entry.narrative}
          ref={(element) => {
            draft = element;
          }}
        />
        <Show when={invalid()}>
          <p class="workboard-changelog__note" role="alert">
            {t("workboard.changelogNarrativeRequired")}
          </p>
        </Show>
      </Show>
      <Show when={props.entry.facts.cards.length}>
        <details class="workboard-changelog-entry__facts">
          <summary>
            {t("workboard.changelogCards", { count: String(props.entry.facts.cards.length) })}
          </summary>
          <ul>
            <For each={props.entry.facts.cards} keyed={(fact) => fact.cardId}>
              {(fact) => (
                <li>
                  <Show when={fact().pullRequestUrl} fallback={<span>{fact().title}</span>}>
                    {(url) => (
                      <a href={url()} target="_blank" rel="noopener noreferrer">
                        {fact().title}
                      </a>
                    )}
                  </Show>
                  <span class="workboard-changelog-entry__fact-meta">{factMeta(fact())}</span>
                </li>
              )}
            </For>
          </ul>
        </details>
      </Show>
      <Show when={props.canWrite}>
        <div class="workboard-changelog-entry__actions">
          <Show
            when={editing()}
            fallback={
              <>
                <Show when={props.entry.reviewedAt === undefined}>
                  <button
                    class="btn btn--sm"
                    type="button"
                    onClick={() => props.onUpdate({ reviewed: true })}
                  >
                    {t("workboard.changelogMarkReviewed")}
                  </button>
                </Show>
                <button class="btn btn--sm" type="button" onClick={() => setEditing(true)}>
                  {t("workboard.changelogEdit")}
                </button>
              </>
            }
          >
            <button class="btn btn--sm" type="button" onClick={stopEditing}>
              {t("common.cancel")}
            </button>
            <button class="btn btn--sm primary" type="button" onClick={save}>
              {t("common.save")}
            </button>
          </Show>
        </div>
      </Show>
    </article>
  );
}
