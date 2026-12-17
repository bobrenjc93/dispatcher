/**
 * What a saved tmux tab says while it has no connection.
 *
 * Kept apart from the component that draws it so that the words -- which are
 * the whole of what the user learns about a reconnection they did not start
 * and cannot see -- can be checked for every state it passes through.
 */

import type { TmuxReconnectStatus } from "./tmuxReconnect";

export type TmuxReconnectAction = "reconnect" | "retry" | "show";

export interface TmuxReconnectView {
  title: string;
  /** Paragraphs under the title. */
  lines: string[];
  /** The command that is, was or would be run. */
  command: string | null;
  /**
   * The end of what the last failed attempt printed, or the prompt the
   * command is stopped at.
   */
  output: string | null;
  /** Buttons. */
  actions: TmuxReconnectAction[];
  /**
   * The button that is the thing to do next, drawn to stand out. None when
   * nothing on offer is likely to help.
   */
  mainAction: TmuxReconnectAction | null;
}

export const TMUX_RECONNECT_ACTION_LABELS: Record<TmuxReconnectAction, string> = {
  reconnect: "Reconnect",
  retry: "Try now",
  show: "Show connection",
};

/**
 * @param input.command The reconnect command saved on the tab, if any.
 * @param input.status Where a reconnection for the tab's server stands, when
 *   one has been started since the app did.
 * @param input.reachesAnotherSession Whether the command is connected right
 *   now to a different session from the one this tab was in, so that running
 *   it again cannot bring this tab back.
 * @param input.canAct Whether this window can run commands. A phone showing
 *   the desktop's tabs cannot; the desktop does the reconnecting.
 * @returns What to show, or null when nothing is known about how to reconnect
 *   and the user has to be told to do it by hand.
 */
export function describeTmuxReconnect(input: {
  host: string | null;
  command: string | undefined;
  status: TmuxReconnectStatus | undefined;
  reachesAnotherSession: boolean;
  now: number;
  canAct: boolean;
}): TmuxReconnectView | null {
  const { status, canAct } = input;
  const host = (status?.host || input.host) || "the server";
  const command = status?.command ?? input.command ?? null;
  if (!command) {
    return null;
  }

  const underWay = status?.phase === "connecting" || status?.phase === "waiting";
  if (input.reachesAnotherSession && !underWay) {
    // Nothing to press: the one thing there is to run is running, for
    // another session.
    return {
      title: "This tab's session is gone",
      lines: [
        `The connection to ${host} now reaches a different session from the one this tab was in, `
          + "so the tab cannot be brought back. What was running in it has most likely ended, "
          + "and the tab can be closed.",
      ],
      command: null,
      output: null,
      actions: [],
      mainAction: null,
    };
  }

  if (!status) {
    return {
      title: "Not connected",
      lines: [
        canAct
          ? `The connection to ${host} has ended. Dispatcher can make it again with:`
          : `The connection to ${host} has ended. The desktop app can make it again with:`,
      ],
      command,
      output: null,
      actions: canAct ? ["reconnect"] : [],
      mainAction: canAct ? "reconnect" : null,
    };
  }

  const hasTab = status.terminalId !== null;
  switch (status.phase) {
    case "connecting": {
      const canShow = canAct && hasTab;
      if (status.prompt !== null) {
        return {
          title: `${host} is waiting for you`,
          lines: [
            status.revealed
              ? "It is asking for a password or passcode in the connection's tab."
              : "It is asking for a password or passcode. Show connection brings the prompt up.",
          ],
          command,
          output: status.prompt,
          actions: canShow ? ["show"] : [],
          mainAction: canShow ? "show" : null,
        };
      }
      return {
        title: `Reconnecting to ${host}…`,
        lines: [
          ...(status.attempt > 1 ? [`Attempt ${status.attempt}.`] : []),
          ...(status.slow
            ? ["Still waiting. Show connection brings up the tab it is running in."]
            : []),
        ],
        command,
        output: null,
        actions: canShow ? ["show"] : [],
        // Not something to press while it is simply connecting.
        mainAction: canShow && status.slow ? "show" : null,
      };
    }
    case "waiting": {
      const seconds = status.nextAttemptAt === null
        ? 0
        : Math.max(0, Math.ceil((status.nextAttemptAt - input.now) / 1000));
      const canRetry = canAct && status.attempt > 0;
      return {
        title: status.attempt === 0 ? `Reconnecting to ${host}…` : `Could not reach ${host}`,
        lines: status.attempt === 0
          ? []
          : [seconds > 0 ? `Trying again in ${seconds} s.` : "Trying again."],
        command,
        output: status.lastOutput,
        actions: canRetry ? ["retry"] : [],
        mainAction: canRetry ? "retry" : null,
      };
    }
    case "stopped":
      return {
        title: `Could not reconnect to ${host}`,
        lines: [
          status.revealed
            ? "The connection's tab is open. Finish connecting there, or try again from here."
            : "Dispatcher has stopped trying. It starts again when the network comes back, or when you ask.",
        ],
        command,
        output: status.lastOutput,
        actions: canAct ? ["reconnect", ...(status.revealed && hasTab ? ["show" as const] : [])] : [],
        mainAction: canAct ? "reconnect" : null,
      };
    case "gone":
      return {
        title: "This tab's session is gone",
        lines: [
          `${host} was reached, but the session this tab was in is not on it any more. `
            + "What was running there has most likely ended, and the tab can be closed.",
        ],
        command,
        output: status.lastOutput,
        // On offer, for a session that was only briefly away, but not the
        // thing to do: it has just been tried.
        actions: canAct ? ["reconnect"] : [],
        mainAction: null,
      };
  }
}
