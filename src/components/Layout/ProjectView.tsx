import { useEffect, useState, useCallback } from "react";
import { useLayoutStore } from "../../stores/useLayoutStore";
import { useTerminalStore } from "../../stores/useTerminalStore";
import { useUiStore } from "../../stores/useUiStore";
import { DetailPanel } from "../Terminal/DetailPanel";
import { SplitContainer } from "./SplitContainer";
import { useResizeObserver } from "../../hooks/useResizeObserver";
import {
  beginTmuxPaneResizeByTerminal,
  isDisconnectedTmuxPlaceholderTerminal,
  isTmuxWindowTerminal,
  resizeTmuxPaneByTerminal,
  syncTmuxWindowSize,
} from "../../lib/tmuxControl";
import { getTerminalCellSize, getTerminalMountInsets } from "../../hooks/useTerminalBridge";
import { getScopedStorageKey } from "../../lib/storageNamespace";
import { countPanesAlong, findTerminalIds } from "../../lib/layoutUtils";
import type { LayoutNode } from "../../types/layout";
import { isReplicaClient, showMirroredTerminals } from "../../lib/replication";
import { useMirrorHydrationStore } from "../../stores/useMirrorHydrationStore";

const DETAIL_PANEL_WIDTH_KEY = getScopedStorageKey("dispatcher.detailPanelWidth");
const DEFAULT_DETAIL_PANEL_WIDTH = 260;
const MIN_DETAIL_PANEL_WIDTH = 180;
const MAX_DETAIL_PANEL_WIDTH = 480;

function clampDetailPanelWidth(width: number): number {
  return Math.max(MIN_DETAIL_PANEL_WIDTH, Math.min(MAX_DETAIL_PANEL_WIDTH, width));
}

function getInitialDetailPanelWidth(): number {
  if (typeof window === "undefined") return DEFAULT_DETAIL_PANEL_WIDTH;
  const stored = Number(window.localStorage.getItem(DETAIL_PANEL_WIDTH_KEY));
  return Number.isFinite(stored)
    ? clampDetailPanelWidth(stored)
    : DEFAULT_DETAIL_PANEL_WIDTH;
}

/**
 * The part of the canvas the panes' grids can use.
 *
 * tmux is told the window's size in cells, and that many cells have to fit
 * inside the panes -- each of which keeps a margin round its text and a strip
 * for the scrollbar. Sized from the bare canvas, the window came out a column
 * or two wider than its pane and the text ran off the edge.
 */
function measureTerminalGridArea(
  canvas: Element,
  layout: LayoutNode | undefined,
  width: number,
  height: number
): { width: number; height: number } {
  const mount = canvas.querySelector<HTMLElement>(".terminal-container");
  if (!mount) {
    return { width, height };
  }

  const insets = getTerminalMountInsets(mount);
  const across = layout ? countPanesAlong(layout, "horizontal") : 1;
  const down = layout ? countPanesAlong(layout, "vertical") : 1;
  return {
    width: Math.max(0, width - insets.x * across),
    height: Math.max(0, height - insets.y * down),
  };
}

interface ProjectViewProps {
  layoutId: string;
  onSplitPane: (targetTerminalId: string, direction: "horizontal" | "vertical") => void;
  onClosePane: (terminalId: string) => void;
}

export function ProjectView({ layoutId, onSplitPane, onClosePane }: ProjectViewProps) {
  const layout = useLayoutStore((s) => s.layouts[layoutId]);
  const activeTerminalId = useTerminalStore((s) => s.activeTerminalId);
  const [detailWidth, setDetailWidth] = useState(getInitialDetailPanelWidth);
  const detailCollapsed = useUiStore((s) => s.isDetailPanelCollapsed);
  const setDetailPanelCollapsed = useUiStore((s) => s.setDetailPanelCollapsed);
  const terminalCanvasRef = useResizeObserver((entry) => {
    const area = measureTerminalGridArea(
      entry.target,
      layout,
      entry.contentRect.width,
      entry.contentRect.height
    );
    syncTmuxWindowSize(layoutId, area.width, area.height);
  });

  const handleDividerMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = detailWidth;

    const onMouseMove = (e: MouseEvent) => {
      const newWidth = clampDetailPanelWidth(startWidth + (e.clientX - startX));
      setDetailWidth(newWidth);
      window.localStorage.setItem(DETAIL_PANEL_WIDTH_KEY, String(newWidth));
    };

    const onMouseUp = () => {
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };

    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, [detailWidth]);

  // Ask the desktop for this tab's history as soon as the tab is on screen.
  //
  // Deliberately here rather than in the panes: while a replica is waiting it
  // renders a spinner *instead of* them, so a pane that has not mounted cannot
  // be what asks for the content that would let it mount. Tabs still producing
  // output escaped that loop, because live output marks them hydrated on its
  // own — a finished, quiet tab sat on the spinner forever.
  const snapshotRequestKey = layout ? findTerminalIds(layout).join(",") : "";
  useEffect(() => {
    if (!isReplicaClient() || !snapshotRequestKey) {
      return;
    }
    showMirroredTerminals(snapshotRequestKey.split(","));
    return () => showMirroredTerminals([]);
  }, [snapshotRequestKey]);

  if (!layout) {
    return (
      <div className="empty-view">
        <p>No terminals open</p>
      </div>
    );
  }

  // The detail panel always shows the tab root terminal's title/notes —
  // split panes are purely a layout concern and don't have their own metadata.
  // Split actions still target whichever pane is currently focused.
  const splitTarget = activeTerminalId ?? layoutId;
  const isDisconnectedTmuxPlaceholder = isDisconnectedTmuxPlaceholderTerminal(layoutId);
  // A replica renders nothing until the desktop sends it this terminal's
  // content, which over a phone connection is long enough that an empty pane
  // reads as a broken tab. Say it is still coming instead.
  const hydratedTerminalIds = useMirrorHydrationStore((s) => s.hydratedTerminalIds);
  const isAwaitingMirror =
    isReplicaClient()
    && !isDisconnectedTmuxPlaceholder
    && !findTerminalIds(layout).some((id) => hydratedTerminalIds.has(id));
  const isTmuxLayout = isTmuxWindowTerminal(layoutId);

  const handleTmuxPaneDragEnd = useCallback(
    (
      terminalId: string,
      direction: "horizontal" | "vertical",
      ratio: number,
      oldRatio: number,
      containerPx: number
    ) => {
      const cellSize = getTerminalCellSize(terminalId);
      if (!cellSize) {
        resizeTmuxPaneByTerminal(terminalId, direction, 0);
        return;
      }

      const cellPx = direction === "horizontal" ? cellSize.width : cellSize.height;
      const deltaCells = Math.round(((ratio - oldRatio) * containerPx) / cellPx);
      resizeTmuxPaneByTerminal(terminalId, direction, deltaCells);
    },
    []
  );

  useEffect(() => {
    const element = terminalCanvasRef.current;
    if (!element) {
      return;
    }

    const frameId = requestAnimationFrame(() => {
      const area = measureTerminalGridArea(
        element,
        useLayoutStore.getState().layouts[layoutId],
        element.clientWidth,
        element.clientHeight
      );
      syncTmuxWindowSize(layoutId, area.width, area.height);
    });

    return () => cancelAnimationFrame(frameId);
  }, [layoutId, detailWidth, detailCollapsed, terminalCanvasRef]);

  return (
    <div className="project-view">
      {!detailCollapsed && (
        <>
          <DetailPanel
            terminalId={layoutId}
            onSplitHorizontal={() => onSplitPane(splitTarget, "horizontal")}
            onSplitVertical={() => onSplitPane(splitTarget, "vertical")}
            onCollapse={() => setDetailPanelCollapsed(true)}
            style={{ width: detailWidth, minWidth: detailWidth }}
          />
          <div
            className="detail-divider"
            onMouseDown={handleDividerMouseDown}
          />
        </>
      )}
      <div className="terminal-canvas" ref={terminalCanvasRef}>
        {isAwaitingMirror ? (
          <div className="terminal-loading-view">
            <div className="terminal-loading-spinner" aria-hidden="true" />
            <p className="terminal-loading-copy" role="status">Loading terminal…</p>
          </div>
        ) : isDisconnectedTmuxPlaceholder ? (
          <div className="tmux-placeholder-view">
            <div className="tmux-placeholder-card">
              <div className="tmux-placeholder-label">tmux -CC</div>
              <h2 className="tmux-placeholder-title">Reconnect to hydrate this tab</h2>
              <p className="tmux-placeholder-copy">
                Press <kbd>Cmd</kbd>+<kbd>T</kbd> to open a normal terminal, re-ssh if needed, then run
                <span className="tmux-placeholder-inline-command">tmux -CC a</span>.
                Dispatcher will reconnect and hydrate this saved tmux tab.
              </p>
              <code className="tmux-placeholder-command">tmux -CC a</code>
            </div>
          </div>
        ) : (
          <SplitContainer
            node={layout}
            layoutId={layoutId}
            onSplit={onSplitPane}
            onClose={onClosePane}
            onTmuxPaneDragStart={isTmuxLayout ? beginTmuxPaneResizeByTerminal : undefined}
            onTmuxPaneDragEnd={isTmuxLayout ? handleTmuxPaneDragEnd : undefined}
          />
        )}
      </div>
    </div>
  );
}
