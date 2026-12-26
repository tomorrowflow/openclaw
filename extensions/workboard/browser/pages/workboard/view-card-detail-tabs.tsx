/** @jsxImportSource @solidjs/web */
import { For, Show } from "solid-js";
import { t } from "../../i18n/index.ts";
import { createElementRefs } from "../../lib/element-refs.ts";
import { recordWorkboardVisualCheck } from "../../lib/workboard/mutations.ts";
import { getWorkboardState } from "../../lib/workboard/runtime.ts";
import type { WorkboardCard, WorkboardUiState } from "../../lib/workboard/types.ts";
import { ChangesPanel, hasCardChanges } from "./view-card-changes.tsx";
import type { DetailNavigation } from "./view-card-detail-records.tsx";
import { FlowsPanel } from "./view-card-flows.tsx";
import { GrillingPanel } from "./view-card-grilling.tsx";
import { type CardHtmlFiles, hasHtmlFiles, HtmlFilesPanel } from "./view-card-html-files.tsx";
import { PreviewPanel } from "./view-card-preview.tsx";
import { hasCommittedScreenshots, ScreenshotsPanel } from "./view-card-screenshots.tsx";
import { hasSpecFiles, SpecPanel } from "./view-card-spec.tsx";
import { canMutate, type WorkboardProps, workboardMutationContext } from "./view-helpers.tsx";

type DetailTabId = WorkboardUiState["detailTab"];

/** The card drawer's tab strip; arrow keys, Home, and End move between tabs. */
export function DetailTabs(props: {
  tabs: readonly { id: DetailTabId; label: string }[];
  activeTab: DetailTabId;
  onSelect: (tab: DetailTabId, target: EventTarget | null) => void;
}) {
  const tabButtons = createElementRefs<HTMLButtonElement>();
  return (
    <div
      class="workboard-detail__tabs"
      role="tablist"
      aria-label={t("workboard.detailTitle")}
      onKeyDown={(event) => {
        const index = props.tabs.findIndex((tab) => tab.id === props.activeTab);
        let next: number;
        if (event.key === "ArrowRight") {
          next = (index + 1) % props.tabs.length;
        } else if (event.key === "ArrowLeft") {
          next = (index + props.tabs.length - 1) % props.tabs.length;
        } else if (event.key === "Home") {
          next = 0;
        } else if (event.key === "End") {
          next = props.tabs.length - 1;
        } else {
          return;
        }
        const nextTab = props.tabs[next];
        if (!nextTab) {
          return;
        }
        event.preventDefault();
        props.onSelect(nextTab.id, event.currentTarget);
        tabButtons.get(nextTab.id)?.focus();
      }}
    >
      <For each={props.tabs} keyed={(tab) => tab.id}>
        {(tab) => (
          <button
            type="button"
            role="tab"
            ref={tabButtons.ref(() => tab().id)}
            id={`workboard-detail-tab-${tab().id}`}
            aria-controls={`workboard-detail-panel-${tab().id}`}
            aria-selected={props.activeTab === tab().id ? "true" : "false"}
            tabindex={props.activeTab === tab().id ? "0" : "-1"}
            autofocus={props.activeTab === tab().id}
            onClick={(event: MouseEvent) => props.onSelect(tab().id, event.currentTarget)}
          >
            {tab().label}
          </button>
        )}
      </For>
    </div>
  );
}

/** The card's committed screenshots, once listed and only when a round committed some. */
export function detailScreenshots(props: WorkboardProps, card: WorkboardCard) {
  void props.revision;
  const controller = props.detailScreenshots;
  const listed = controller?.list(card.id);
  return controller && listed && hasCommittedScreenshots(listed)
    ? { controller, listed }
    : undefined;
}

function visualCheckControl(props: WorkboardProps, card: WorkboardCard) {
  void props.revision;
  const visual = card.visualCheck;
  return visual
    ? {
        check: visual.check,
        busy: !canMutate(props) || getWorkboardState(props.host).busyCardIds.has(card.id),
        onRecord: (verdict: "looks_right" | "problem", note: string) =>
          void recordWorkboardVisualCheck({
            ...workboardMutationContext(props),
            cardId: card.id,
            verdict,
            note,
          }),
      }
    : undefined;
}

function listedHtmlFiles(controller: CardHtmlFiles | undefined, card: WorkboardCard) {
  const listed = controller?.list(card.id);
  return controller && listed && hasHtmlFiles(controller.kind, listed)
    ? { controller, listed }
    : undefined;
}

/** The card's prototypes, live and committed, once listed and only when there is one. */
export function detailPrototypes(props: WorkboardProps, card: WorkboardCard) {
  void props.revision;
  return listedHtmlFiles(props.detailPrototypes, card);
}

/** The card's flow reports, live and committed, once listed and only when there is one. */
export function detailFlows(props: WorkboardProps, card: WorkboardCard) {
  void props.revision;
  return listedHtmlFiles(props.detailFlows, card);
}

/** A spec card's PRD and ticket files, live and committed, once listed and only when there is one. */
export function detailSpec(props: WorkboardProps, card: WorkboardCard) {
  void props.revision;
  const controller = props.detailSpec;
  const listed = card.kind === "spec" ? controller?.list(card.id) : undefined;
  return controller && listed && hasSpecFiles(listed) ? { controller, listed } : undefined;
}

/** A node ticket's Grilling, Changes, Screenshots, Prototype, Flows, Spec, and Preview tab panels, each only when it has content. */
export function NodeTicketTabPanels(props: {
  workboard: WorkboardProps;
  card: WorkboardCard;
  activeTab: DetailTabId;
  navigation: DetailNavigation;
}) {
  return (
    <>
      <Show
        when={
          props.workboard.detailGrilling && props.card.grill
            ? props.workboard.detailGrilling
            : undefined
        }
      >
        {(grilling) => (
          <GrillingPanel
            workboard={props.workboard}
            grilling={grilling()}
            card={props.card}
            active={props.activeTab === "grilling"}
            revision={props.workboard.revision}
          />
        )}
      </Show>
      <Show
        when={
          props.workboard.detailChanges && hasCardChanges(props.card)
            ? props.workboard.detailChanges
            : undefined
        }
      >
        {(changes) => (
          <ChangesPanel
            changes={changes()}
            card={props.card}
            active={props.activeTab === "changes"}
            revision={props.workboard.revision}
          />
        )}
      </Show>
      <Show when={detailScreenshots(props.workboard, props.card)}>
        {(shown) => (
          <ScreenshotsPanel
            screenshots={shown().controller}
            cardId={props.card.id}
            listed={shown().listed}
            active={props.activeTab === "screenshots"}
            revision={props.workboard.revision}
            visualCheck={visualCheckControl(props.workboard, props.card)}
          />
        )}
      </Show>
      <Show when={detailPrototypes(props.workboard, props.card)}>
        {(shown) => (
          <HtmlFilesPanel
            files={shown().controller}
            cardId={props.card.id}
            listed={shown().listed}
            active={props.activeTab === "prototype"}
            revision={props.workboard.revision}
          />
        )}
      </Show>
      <Show when={detailFlows(props.workboard, props.card)}>
        {(shown) => (
          <FlowsPanel
            files={shown().controller}
            cardId={props.card.id}
            listed={shown().listed}
            active={props.activeTab === "flows"}
            revision={props.workboard.revision}
          />
        )}
      </Show>
      <Show when={detailSpec(props.workboard, props.card)}>
        {(shown) => (
          <SpecPanel
            spec={shown().controller}
            card={props.card}
            cards={getWorkboardState(props.workboard.host).cards}
            listed={shown().listed}
            navigation={props.navigation}
            active={props.activeTab === "spec"}
            revision={props.workboard.revision}
          />
        )}
      </Show>
      <Show when={props.card.preview}>
        {(preview) => (
          <PreviewPanel
            workboard={props.workboard}
            card={props.card}
            preview={preview()}
            active={props.activeTab === "preview"}
          />
        )}
      </Show>
    </>
  );
}
