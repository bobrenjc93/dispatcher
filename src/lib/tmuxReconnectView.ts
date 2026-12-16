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
  /** The end of what the last failed attempt printed. */
  output: string | null;
  /** Buttons, the main one first. */
  actions: TmuxReconnectAction[];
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
 * @param input.canAct Whether this window can run commands. A phone showing
 *   the desktop's tabs cannot; the desktop does the reconnecting.
 * @returns What to show, or null when nothing is known about how to reconnect
 *   and the user has to be told to do it by hand.
 */
export function describeTmuxReconnect(input: {
  host: string | null;
  command: string | undefined;
  status: TmuxReconnectStatus | undefined;
  now: number;
  canAct: boolean;
}): TmuxReconnectView | null {
  const { status, canAct } = input;
  const host = (status?.host || input.host) || "the server";
  const command = status?.command ?? input.command ?? null;
  if (!command) {
    return null;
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
    };
  }

  const hasTab = status.terminalId !== null;
  switch (status.phase) {
    case "connecting":
      return {
        title: `Reconnecting to ${host}…`,
        lines: [
          ...(status.attempt > 1 ? [`Attempt ${status.attempt}.`] : []),
          ...(status.slow
            ? ["Still waiting. It may be asking for a password or a second factor: Show connection brings the prompt up."]
            : []),
        ],
        command,
        output: null,
        actions: canAct && hasTab ? ["show"] : [],
      };
    case "waiting": {
      const seconds = status.nextAttemptAt === null
        ? 0
        : Math.max(0, Math.ceil((status.nextAttemptAt - input.now) / 1000));
      return {
        title: status.attempt === 0 ? `Reconnecting to ${host}…` : `Could not reach ${host}`,
        lines: status.attempt === 0
          ? []
          : [seconds > 0 ? `Trying again in ${seconds} s.` : "Trying again."],
        command,
        output: status.lastOutput,
        actions: canAct && status.attempt > 0 ? ["retry"] : [],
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
        actions: canAct ? ["reconnect"] : [],
      };
  }
}
