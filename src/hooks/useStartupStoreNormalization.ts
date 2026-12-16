import { useEffect } from "react";
import { debugLog } from "../lib/debugLog";
import { isPrimaryClient } from "../lib/replication";
import { normalizeRestoredTmuxState } from "../lib/restoredTmuxState";
import { listLiveTerminals } from "../lib/tauriCommands";
import { resumeLiveControlSessions } from "../lib/tmuxControl";
import {
  reconnectSavedTmuxConnections,
  recordReconnectCommandsForLiveConnections,
} from "../lib/tmuxReconnect";
import { useLayoutStore } from "../stores/useLayoutStore";
import { useProjectStore } from "../stores/useProjectStore";
import { useTerminalStore } from "../stores/useTerminalStore";

/**
 * @param appStateReady Whether the stores hold the workspace yet. Usually they
 *   do from the first render, hydrated from localStorage. When localStorage
 *   comes up empty they are filled from the backend's backup instead, which is
 *   asynchronous -- and a scan run before that sees no transports at all, so
 *   every tmux connection stays dark until its tab happens to be clicked.
 */
export function useStartupStoreNormalization(appStateReady: boolean) {
  useEffect(() => {
    // Downgrading tmux tabs to placeholders after a restart is the desktop
    // window's call. A replica doing it would rewrite the shared workspace and
    // tear down tmux tabs that are perfectly alive on the desktop.
    if (!appStateReady || !isPrimaryClient()) {
      return;
    }

    let disposed = false;

    void (async () => {
      // PTYs outlive the UI. Anything still running can be reattached rather
      // than rebuilt, which for an ssh + tmux tab saves re-authenticating and
      // re-attaching by hand — the whole point of keeping them separate.
      // Left undefined when the backend cannot be asked. Normalization treats
      // that as "unknown" and keeps the tmux tabs, rather than concluding
      // nothing is alive and deleting transports that are running perfectly
      // well — which cannot be undone and costs the user an ssh and a
      // `tmux -CC a` per tab.
      let liveTerminalIds: Set<string> | undefined;
      try {
        liveTerminalIds = new Set(await listLiveTerminals());
      } catch (error) {
        debugLog("startup.normalize", "could not list live terminals, keeping tmux tabs", {
          error: error instanceof Error ? error.message : String(error),
        });
      }

      if (disposed) {
        return;
      }

      const normalized = normalizeRestoredTmuxState({
        liveTerminalIds,
        sessions: useTerminalStore.getState().sessions,
        activeTerminalId: useTerminalStore.getState().activeTerminalId,
        projects: useProjectStore.getState().projects,
        nodes: useProjectStore.getState().nodes,
        activeProjectId: useProjectStore.getState().activeProjectId,
        projectOrder: useProjectStore.getState().projectOrder,
        layouts: useLayoutStore.getState().layouts,
      });

      if (normalized.changed) {
        useProjectStore.setState({
          projects: normalized.projects,
          nodes: normalized.nodes,
          activeProjectId: normalized.activeProjectId,
          projectOrder: normalized.projectOrder,
        });
        useLayoutStore.setState({
          layouts: normalized.layouts,
        });
        useTerminalStore.setState({
          sessions: normalized.sessions,
          activeTerminalId: normalized.activeTerminalId,
        });

        debugLog("startup.normalize", "restored tmux state normalized", {
          projects: Object.keys(normalized.projects).length,
          nodes: Object.keys(normalized.nodes).length,
          layouts: Object.keys(normalized.layouts).length,
          sessions: Object.keys(normalized.sessions).length,
          activeProjectId: normalized.activeProjectId,
          activeTerminalId: normalized.activeTerminalId,
        });
      }

      resumeLiveControlSessions(liveTerminalIds ?? new Set());

      // Whatever did not survive is reconnected. After a restart of the
      // machine that is every tmux tab there is: the tabs were saved, the
      // connections were processes and are gone. Only when the backend said
      // what is alive -- a tab that merely could not be asked about still has
      // its connection, and making a second one would push the first out.
      if (liveTerminalIds !== undefined) {
        reconnectSavedTmuxConnections("startup");
        // And what did survive has the way back to it recorded now, while
        // the process that made the connection is there to be read.
        recordReconnectCommandsForLiveConnections(liveTerminalIds);
      }
    })();

    return () => {
      disposed = true;
    };
  }, [appStateReady]);
}
