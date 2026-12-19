import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import { workboardReadAccess } from "./api/gateway.ts";
import { WorkboardCatalog } from "./catalog.ts";
import { deleteWorkboardBoard } from "./delete-board.tsx";
import { bindWorkboardHost } from "./host.ts";
import { t } from "./i18n/index.ts";
import { workboardBoardName } from "./lib/workboard/board-presentation.ts";
import { createWorkboardCapability } from "./lib/workboard/capability.ts";
import { WORKBOARD_CHANGED_EVENT, type WorkboardBoardSummary } from "./lib/workboard/types.ts";
import { PROTOTYPE_PAGE_ID, SCREENSHOT_PAGE_ID } from "./pages/node-file/node-file-target.ts";
import { createOfficePage } from "./pages/office/office-page.tsx";
import { createTranscriptsPage } from "./pages/transcripts/transcripts-page.tsx";
import { createLazyWorkboardPage } from "./pages/workboard/lazy-page.ts";
import { workboardPageTarget } from "./pages/workboard/page-target.ts";
import { createWorkboardSessionAccessory } from "./session-accessory.tsx";
import { createViewerPage } from "./viewer-page.ts";
import { createWorkboardWidget } from "./widgets.tsx";
import "./styles/workboard.css";
import "./styles/office.css";
import "./styles/overview.css";
import "./styles/widgets.css";
import "./styles/session-chip.css";
import "./styles/sessions-board.css";

type NavigationBoard = Pick<WorkboardBoardSummary, "id" | "name" | "kind" | "icon" | "color">;

export default defineControlUiPlugin({
  id: "workboard",
  activate(host) {
    const unbind = bindWorkboardHost(host, () => syncBoardNavigation(workboard.state.boards));
    const workboard = createWorkboardCapability();
    let pendingDeletion: Promise<void> | undefined;
    const navigation = new Map<
      string,
      { board: NavigationBoard; order: number; signature: string; dispose: () => void }
    >();
    const syncBoardNavigation = (availableBoards: readonly NavigationBoard[]) => {
      const boards = host.connection.canRead ? availableBoards : [];
      const nameCounts = new Map<string, number>();
      for (const board of boards) {
        const name = workboardBoardName(board);
        nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
      }
      const currentIds = new Set(boards.map((board) => board.id));
      for (const [id, entry] of navigation) {
        if (!currentIds.has(id)) {
          entry.dispose();
          navigation.delete(id);
        }
      }
      for (const [index, board] of boards.entries()) {
        const name = workboardBoardName(board);
        const kind = t(
          board.kind === "sessions" ? "workboard.sessionsBoard.kind" : "workboard.cardsBoard",
        );
        const label = (nameCounts.get(name) ?? 0) > 1 ? `${name} (${kind})` : name;
        const order = 20 + index;
        const signature = JSON.stringify([label, board.icon, board.color, order]);
        const entry = navigation.get(board.id);
        if (entry?.signature === signature) {
          entry.board = board;
          continue;
        }
        entry?.dispose();
        navigation.set(board.id, {
          board,
          order,
          signature,
          dispose: host.ui.registerNavigation({
            id: `board-${board.id}`,
            parent: "workboard",
            label,
            page: workboardPageTarget(board.id),
            icon: board.icon ?? "kanban",
            order,
            defaultVisible: false,
            get actions() {
              const pinned = host.ui.isNavigationPinned(`board-${board.id}`);
              return [
                {
                  id: "pin",
                  label: t(pinned ? "workboard.unpinBoard" : "workboard.pinBoard"),
                  icon: pinned ? "pinOff" : "pin",
                  run: () => {
                    const id = `board-${board.id}`;
                    if (host.ui.isNavigationPinned(id)) {
                      host.ui.unpinNavigation(id);
                    } else {
                      host.ui.pinNavigation(id);
                    }
                  },
                },
                ...(host.connection.canWrite &&
                workboard.state.boards.find((item) => item.id === board.id)?.total === 0
                  ? [
                      {
                        id: "delete",
                        label: t("workboard.deleteBoard"),
                        icon: "trash",
                        destructive: true,
                        run: () =>
                          (pendingDeletion ??= deleteWorkboardBoard(host, board, () => {
                            host.ui.unpinNavigation(`board-${board.id}`);
                            catalog.removeBoard(board.id);
                          }).finally(() => {
                            pendingDeletion = undefined;
                          })),
                      },
                    ]
                  : []),
              ];
            },
          }),
        });
      }
    };
    const catalog = new WorkboardCatalog(syncBoardNavigation, workboard);
    const transcripts = createViewerPage(host, {
      id: "transcripts",
      label: () => t("workboard.transcriptsTitle"),
      icon: "scrollText",
      order: 12,
      method: "workboard.transcriptViewer",
      createPage: createTranscriptsPage,
    });
    const office = createViewerPage(host, {
      id: "office",
      label: () => t("workboard.officeTitle"),
      icon: "monitor",
      order: 13,
      method: "workboard.officeViewer",
      createPage: createOfficePage,
    });
    // No page: the header of each board with a node target opens the viewer for that board.
    const architecture = createViewerPage(host, {
      id: "architecture",
      label: () => t("workboard.architectureTitle"),
      icon: "network",
      order: 14,
      method: "workboard.architectureViewer",
    });
    const viewers = [transcripts, office, architecture];
    let disposeNavigation: (() => void) | undefined;
    const syncCatalog = () => {
      const connection = host.connection;
      const access = workboardReadAccess(connection);
      if (connection.canRead) {
        if (!disposeNavigation) {
          const disposers = [
            host.ui.registerNavigation({
              id: "workboard",
              label: "Workboard",
              page: workboardPageTarget(),
              icon: "workboard",
              order: 10,
            }),
            host.ui.registerNavigation({
              id: "overview",
              parent: "workboard",
              label: t("workboard.overviewNav"),
              page: { id: "overview" },
              icon: "layoutDashboard",
              order: 11,
            }),
          ];
          disposeNavigation = () => {
            for (const dispose of disposers.toReversed()) {
              dispose();
            }
          };
        }
      } else if (connection.connected) {
        disposeNavigation?.();
        disposeNavigation = undefined;
        syncBoardNavigation([]);
      }
      catalog.sync(host, access);
      for (const viewer of viewers) {
        if (connection.canRead) {
          viewer.load();
        }
        viewer.sync();
      }
    };
    const registrations = [
      host.ui.registerPage({
        id: "workboard",
        label: "Workboard",
        mount: createLazyWorkboardPage(async () => {
          const { createWorkboardPage } = await import("./pages/workboard/workboard-page.tsx");
          return createWorkboardPage(
            workboard,
            (board) => {
              const boards = [...navigation.values()]
                .toSorted((left, right) => left.order - right.order)
                .map((entry) => entry.board);
              const index = boards.findIndex((entry) => entry.id === board.id);
              boards[index < 0 ? boards.length : index] = board;
              syncBoardNavigation(boards);
              catalog.refresh();
            },
            transcripts.port,
            architecture.port,
          );
        }),
      }),
      host.ui.registerPage({
        id: "overview",
        label: t("workboard.overviewTitle"),
        mount: createLazyWorkboardPage(async () => {
          const { createOverviewPage } = await import("./pages/overview/overview-page.tsx");
          return createOverviewPage(workboard);
        }),
      }),
      // Opened only from the Prototype tab's link, so it has no navigation item.
      host.ui.registerPage({
        id: PROTOTYPE_PAGE_ID,
        label: t("workboard.detailTabPrototype"),
        mount: createLazyWorkboardPage(async () => {
          const { createPrototypePage } = await import("./pages/node-file/node-file-page.tsx");
          return createPrototypePage();
        }),
      }),
      // Opened only from a screenshot's link in the Screenshots or Flows tab.
      host.ui.registerPage({
        id: SCREENSHOT_PAGE_ID,
        label: t("workboard.screenshotPageLabel"),
        mount: createLazyWorkboardPage(async () => {
          const { createScreenshotPage } = await import("./pages/node-file/node-file-page.tsx");
          return createScreenshotPage();
        }),
      }),
      host.ui.registerPanel({
        id: "screens",
        label: t("workboard.screens"),
        mount: createLazyWorkboardPage(async () => {
          const { createScreensPanel } = await import("./pages/screens/screens-panel.tsx");
          return createScreensPanel(workboard);
        }),
      }),
      host.ui.registerAccessory({
        id: "linked-card",
        placement: "session-header",
        mount: createWorkboardSessionAccessory(workboard),
      }),
      ...(["mini", "card", "board"] as const).map((id) =>
        host.ui.registerWidget({
          id,
          label: t(
            id === "mini"
              ? "workboard.widget.summaryLabel"
              : id === "card"
                ? "workboard.widget.cardLabel"
                : "workboard.widget.boardLabel",
          ),
          mount: createWorkboardWidget(host, id),
        }),
      ),
      workboard.subscribe(host.ui.invalidate),
      host.subscribe(syncCatalog),
      () => {
        for (const viewer of viewers) {
          viewer.dispose();
        }
      },
      host.onEvent(WORKBOARD_CHANGED_EVENT, (payload) =>
        catalog.handleGatewayEvent(WORKBOARD_CHANGED_EVENT, payload),
      ),
    ];
    syncCatalog();
    return () => {
      disposeNavigation?.();
      for (const dispose of registrations.toReversed()) {
        dispose();
      }
      for (const { dispose } of navigation.values()) {
        dispose();
      }
      catalog.dispose();
      workboard.dispose();
      unbind();
    };
  },
});
