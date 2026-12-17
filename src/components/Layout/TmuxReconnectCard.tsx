import { useEffect, useState } from "react";
import { useTerminalStore } from "../../stores/useTerminalStore";
import { isPrimaryClient } from "../../lib/replication";
import {
  reconnectCommandReachesAnotherSession,
  reconnectTmuxConnection,
  showTmuxReconnectTab,
  useTmuxReconnectStore,
} from "../../lib/tmuxReconnect";
import { parseTmuxConnectionKey } from "../../lib/tmuxReconnectCommand";
import {
  describeTmuxReconnect,
  TMUX_RECONNECT_ACTION_LABELS,
  type TmuxReconnectAction,
} from "../../lib/tmuxReconnectView";

/** The time, kept current to the second while something is counting down. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) {
      return;
    }
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [ticking]);
  return now;
}

/**
 * What a saved tmux tab shows in place of a terminal while it has no
 * connection: how the reconnection is going, or how to start one.
 */
export function TmuxReconnectCard({ terminalId }: { terminalId: string }) {
  const connectionKey = useTerminalStore((s) => s.sessions[terminalId]?.tmuxConnectionKey);
  const savedCommand = useTerminalStore((s) => s.sessions[terminalId]?.tmuxReconnectCommand);
  const status = useTmuxReconnectStore((s) =>
    connectionKey ? s.byConnection[connectionKey] : undefined
  );
  const reachesAnotherSession = useTerminalStore((s) =>
    reconnectCommandReachesAnotherSession(s.sessions, connectionKey)
  );
  const now = useNow(status?.phase === "waiting");

  const view = describeTmuxReconnect({
    host: parseTmuxConnectionKey(connectionKey)?.host ?? null,
    command: savedCommand,
    status,
    reachesAnotherSession,
    now,
    canAct: isPrimaryClient(),
  });

  if (!view || !connectionKey) {
    // Nothing is known about how this tab was reached, so it is for the user
    // to reach it again.
    return (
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
    );
  }

  const run = (action: TmuxReconnectAction) => {
    if (action === "show") {
      showTmuxReconnectTab(connectionKey);
    } else {
      reconnectTmuxConnection(connectionKey, action === "retry" ? "asked to try now" : "asked");
    }
  };

  return (
    <div className="tmux-placeholder-view">
      <div className="tmux-placeholder-card">
        <div className="tmux-placeholder-label">tmux -CC</div>
        <h2 className="tmux-placeholder-title" role="status">{view.title}</h2>
        {view.lines.map((line) => (
          <p className="tmux-placeholder-copy" key={line}>{line}</p>
        ))}
        {view.command && (
          <code className="tmux-placeholder-command tmux-placeholder-command-wrap">{view.command}</code>
        )}
        {view.output && <pre className="tmux-placeholder-output">{view.output}</pre>}
        {view.actions.length > 0 && (
          <div className="tmux-placeholder-actions">
            {view.actions.map((action) => (
              <button
                key={action}
                type="button"
                className={`dialog-btn ${action === view.mainAction ? "dialog-btn-confirm" : "dialog-btn-cancel"}`}
                onClick={() => run(action)}
              >
                {TMUX_RECONNECT_ACTION_LABELS[action]}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
