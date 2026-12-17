/**
 * Bringing tmux connections back without being asked.
 *
 * A tmux tab is two things with very different lifetimes. The program, its
 * screen and its scrollback live in the tmux server on the far machine, and
 * nothing that happens here touches them. The connection -- the `ssh` or `et`
 * carrying `tmux -CC` -- is a process on this machine, and a restart of this
 * machine ends it. The tabs are saved and come back; what they need is a new
 * connection, and until now that meant opening a shell, reaching the machine
 * again and attaching by hand, once per server.
 *
 * So two things happen here. While a connection is up, the command that would
 * make it again is worked out and written onto each of its tabs, where it is
 * saved with them. And when the app starts and finds saved tabs with no
 * connection, it runs that command in a tab of its own, out of sight, and the
 * attach that follows fills the saved tabs back in exactly as a manual one
 * would.
 *
 * It is not always that simple -- the network may not be up yet, the machine
 * may want a password, the session may be gone -- so each attempt is watched,
 * failures are retried for a while, and where things stand is published for
 * the saved tabs to show. The tab the command runs in can be brought into
 * view at any point; once it has been, it is the user's and nothing more is
 * typed into it.
 */

import { create } from "zustand";
import {
  disposeTerminalInstance,
  ensureTerminalOutputChannel,
  focusTerminalInstance,
  readTerminalScrollbackText,
} from "../hooks/useTerminalBridge";
import { useLayoutStore } from "../stores/useLayoutStore";
import { useProjectStore } from "../stores/useProjectStore";
import { useTerminalStore } from "../stores/useTerminalStore";
import type { TerminalSession } from "../types/terminal";
import { isSmuxServer } from "./backgroundColorQuery";
import { debugLog } from "./debugLog";
import { isPrimaryClient } from "./replication";
import {
  closeTerminal,
  describeCommandError,
  getTerminalForegroundArgv,
  writeTerminal,
} from "./tauriCommands";
import { onTerminalExit } from "./terminalEvents";
import {
  buildReconnectShellLine,
  buildTmuxReconnectCommand,
  findCredentialPrompt,
  parseTmuxConnectionKey,
  readReconnectCommandOutput,
  reconnectCommandHasEnded,
  saysSessionIsGone,
  type TmuxMultiplexer,
} from "./tmuxReconnectCommand";
import { findNodeByTerminalId, findProjectIdForTerminal } from "./treeUtils";

/**
 * - "connecting": the command is running.
 * - "waiting": the last attempt failed and another is due.
 * - "stopped": attempts have ended without a connection; nothing more happens
 *   until someone asks.
 * - "gone": the machine was reached and the session these tabs belong to is
 *   not on it.
 */
export type TmuxReconnectPhase = "connecting" | "waiting" | "stopped" | "gone";

export interface TmuxReconnectStatus {
  connectionKey: string;
  /** The server's machine, by the name it gives itself. */
  host: string;
  command: string;
  phase: TmuxReconnectPhase;
  /** How many attempts have been started, this one included. */
  attempt: number;
  /** Connecting for long enough that it is probably waiting on the user. */
  slow: boolean;
  /**
   * The line the command has stopped at to ask for a password, a passcode or
   * a yes, while it is stopped there.
   */
  prompt: string | null;
  /** When the next attempt starts, while one is due. */
  nextAttemptAt: number | null;
  /** The tab the command runs in, while this still has one. */
  terminalId: string | null;
  /** That tab has been put in front of the user. */
  revealed: boolean;
  /** The end of what the last failed attempt printed. */
  lastOutput: string | null;
}

interface TmuxReconnectStore {
  byConnection: Record<string, TmuxReconnectStatus>;
}

/** What is known only while an attempt is under way; never shown. */
interface AttemptRuntime {
  timer: ReturnType<typeof setTimeout> | null;
  /**
   * Changes with every attempt and every cancellation, so that something
   * which was waiting on the backend can tell on its return that it has been
   * overtaken. Never repeated, even across the attempts of different runs.
   */
  generation: number;
  attemptStartedAt: number;
  /** When this run of attempts began; what giving up is measured from. */
  firstAttemptAt: number;
}

interface TmuxReconnectRuntime {
  store: ReturnType<typeof createReconnectStore>;
  attempts: Map<string, AttemptRuntime>;
  /** Reconnect commands worked out since the page loaded, by connection. */
  commandsByConnection: Map<string, string>;
  /**
   * Transports whose command line has been read, and what it was read for:
   * the connection, and which program the server was taken to be.
   */
  recordedTransports: Map<string, string>;
  lastGeneration: number;
  listening: boolean;
  /**
   * Reconnections that cover more than one connection: the connection each
   * is filed under, and all the connections it is for.
   */
  groups: Map<string, string[]>;
  /** The reconnection whose prompt was last brought to the user, if any. */
  promptInFront: string | null;
  /** Tabs brought forward for a prompt, as opposed to ones asked for. */
  forwardedTabs: Set<string>;
  /** The tab the user was on before the first prompt was brought to them. */
  returnToTerminalId: string | null;
  /** The user walked away from a prompt; no more are brought forward. */
  autoForwardPaused: boolean;
}

function createReconnectStore() {
  return create<TmuxReconnectStore>()(() => ({ byConnection: {} }));
}

declare global {
  // eslint-disable-next-line no-var
  var __dispatcherTmuxReconnectRuntime: TmuxReconnectRuntime | undefined;
}

/**
 * Kept on the page rather than in this module, so that a hot swap of the
 * module in development carries on with the attempts and the status the old
 * copy had, instead of starting a second set beside them.
 */
function getRuntime(): TmuxReconnectRuntime {
  if (!globalThis.__dispatcherTmuxReconnectRuntime) {
    globalThis.__dispatcherTmuxReconnectRuntime = {
      store: createReconnectStore(),
      attempts: new Map(),
      commandsByConnection: new Map(),
      recordedTransports: new Map(),
      lastGeneration: 0,
      listening: false,
      groups: new Map(),
      promptInFront: null,
      forwardedTabs: new Set(),
      returnToTerminalId: null,
      autoForwardPaused: false,
    };
  }
  const runtime = globalThis.__dispatcherTmuxReconnectRuntime;
  // State left on the page by an earlier copy of this module, swapped out in
  // development, has only what that copy knew to keep.
  runtime.groups ??= new Map();
  runtime.forwardedTabs ??= new Set();
  runtime.promptInFront ??= null;
  runtime.returnToTerminalId ??= null;
  runtime.autoForwardPaused ??= false;
  return runtime;
}

/**
 * Whether an earlier copy of this module was here first. Asked before the
 * line below, which makes the page's state if nothing had.
 */
const replacesEarlierCopy = Boolean(globalThis.__dispatcherTmuxReconnectRuntime);

/** Where each reconnection stands, by connection. For the saved tabs to show. */
export const useTmuxReconnectStore = getRuntime().store;

/** How often a running attempt is looked at. */
const POLL_MS = 1_000;
/** The same, once it has been running long enough to be waiting on someone. */
const SLOW_POLL_MS = 5_000;
/** How much of the tab's text is read when looking. */
const READ_LINES = 80;
/**
 * How long an attempt runs before it is said to be slow. A connection that is
 * going to work is up within a few seconds; past this it is most often a
 * prompt for a password or a second factor, sitting where nobody can see it.
 */
const SLOW_AFTER_MS = 15_000;
/** Delays before the second attempt, the third, and so on; the last repeats. */
const RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 15_000, 30_000, 60_000];
/**
 * How long failures are retried before stopping. Long enough for a network
 * to come up after a restart; not so long that a machine which is simply
 * unreachable is knocked on all day.
 */
const GIVE_UP_AFTER_MS = 10 * 60_000;
/** Gap between starting one server's reconnection and the next, at launch. */
const LAUNCH_STAGGER_MS = 250;
/** How much of a failed attempt's output is kept to show. */
const SHOWN_OUTPUT_LINES = 6;
/**
 * How long after the user's last keystroke a waiting prompt is brought in
 * front of them. Sooner, and what they were typing lands in the prompt.
 */
const FORWARD_AFTER_IDLE_MS = 3_000;

/**
 * The connections one reconnection is for, the one it is filed under first.
 *
 * Usually just that one. Several when their tabs were saved with the same
 * command: the command reaches one server, so it is run once for all of them
 * and whichever of them it turns out to be is the one that is back.
 */
function membersOf(leaderKey: string): string[] {
  return getRuntime().groups.get(leaderKey) ?? [leaderKey];
}

/** The connection a reconnection covering this one is filed under. */
function leaderOf(connectionKey: string): string {
  for (const [leaderKey, members] of getRuntime().groups) {
    if (members.includes(connectionKey)) {
      return leaderKey;
    }
  }
  return connectionKey;
}

/** One status for each reconnection, however many connections it covers. */
function leaderStatuses(): TmuxReconnectStatus[] {
  const followers = new Set<string>();
  for (const [leaderKey, members] of getRuntime().groups) {
    for (const member of members) {
      if (member !== leaderKey) {
        followers.add(member);
      }
    }
  }
  return Object.values(getRuntime().store.getState().byConnection).filter(
    (status) => !followers.has(status.connectionKey)
  );
}

function getStatus(leaderKey: string): TmuxReconnectStatus | null {
  return getRuntime().store.getState().byConnection[leaderKey] ?? null;
}

/** Change what one connection's tabs are shown. */
function patchStatusOf(connectionKey: string, patch: Partial<TmuxReconnectStatus>) {
  getRuntime().store.setState((state) => {
    const current = state.byConnection[connectionKey];
    if (!current) {
      return state;
    }
    return { byConnection: { ...state.byConnection, [connectionKey]: { ...current, ...patch } } };
  });
}

function removeStatusOf(connectionKey: string) {
  getRuntime().store.setState((state) => {
    if (!state.byConnection[connectionKey]) {
      return state;
    }
    const { [connectionKey]: _dropped, ...rest } = state.byConnection;
    return { byConnection: rest };
  });
}

/** Change a reconnection's status, for every connection it covers. */
function setStatus(leaderKey: string, patch: Partial<TmuxReconnectStatus>) {
  for (const member of membersOf(leaderKey)) {
    patchStatusOf(member, patch);
  }
}

/** Forget a reconnection, for every connection it covered. */
function dropStatus(leaderKey: string) {
  for (const member of membersOf(leaderKey)) {
    removeStatusOf(member);
  }
  getRuntime().groups.delete(leaderKey);
}

/** Stop whatever an attempt has pending, and make its late answers void. */
function cancelPending(attempt: AttemptRuntime) {
  const runtime = getRuntime();
  runtime.lastGeneration += 1;
  attempt.generation = runtime.lastGeneration;
  if (attempt.timer !== null) {
    clearTimeout(attempt.timer);
    attempt.timer = null;
  }
}

function endAttempts(connectionKey: string) {
  const runtime = getRuntime();
  const attempt = runtime.attempts.get(connectionKey);
  if (attempt) {
    cancelPending(attempt);
    runtime.attempts.delete(connectionKey);
  }
}

/** A saved tab of this connection that has nothing behind it at the moment. */
function isDisconnectedTabOf(session: TerminalSession, connectionKey: string): boolean {
  return (
    session.backendKind === "tmux-window"
    && !session.tmuxControlSessionId
    && session.tmuxConnectionKey === connectionKey
  );
}

/**
 * Whether one connection still has something to reconnect: tabs that are
 * disconnected, and none that are connected. The tabs may have been closed,
 * or connected by hand in the meantime.
 */
function connectionNeedsReconnecting(connectionKey: string): boolean {
  let disconnected = false;
  for (const session of Object.values(useTerminalStore.getState().sessions)) {
    if (session.backendKind !== "tmux-window" || session.tmuxConnectionKey !== connectionKey) {
      continue;
    }
    if (session.tmuxControlSessionId) {
      return false;
    }
    disconnected = true;
  }
  return disconnected;
}

/** Whether any connection a reconnection covers still needs it. */
function stillNeedsReconnecting(leaderKey: string): boolean {
  return membersOf(leaderKey).some(connectionNeedsReconnecting);
}

/**
 * Whether this connection's command is, right now, the way to a different
 * session: some other connection's tabs were saved with the same command and
 * are connected.
 *
 * A command reaches one server. When the server it reaches is not the one
 * these tabs were in -- the machine has had its server replaced since -- then
 * running it again cannot bring them back, and would only make a second
 * connection to the session that is already up.
 */
export function reconnectCommandReachesAnotherSession(
  sessions: Record<string, TerminalSession>,
  connectionKey: string | null | undefined
): boolean {
  if (!connectionKey) {
    return false;
  }
  let command: string | undefined;
  for (const session of Object.values(sessions)) {
    if (session.tmuxConnectionKey === connectionKey && session.tmuxReconnectCommand) {
      command = session.tmuxReconnectCommand;
      break;
    }
  }
  if (!command) {
    return false;
  }
  return Object.values(sessions).some(
    (session) =>
      session.backendKind === "tmux-window"
      && Boolean(session.tmuxControlSessionId)
      && session.tmuxConnectionKey !== connectionKey
      && session.tmuxReconnectCommand === command
  );
}

// ---------------------------------------------------------------------------
// Remembering how a connection was made
// ---------------------------------------------------------------------------

/**
 * The command that reconnects this connection's tabs, if one is known.
 *
 * From what has been worked out since the page loaded, or failing that from
 * a tab that was saved with it -- which is all there is after a reload, and
 * all there ever is for a connection that is down.
 */
export function reconnectCommandForConnection(
  connectionKey: string | null | undefined
): string | undefined {
  if (!connectionKey) {
    return undefined;
  }
  const worked = getRuntime().commandsByConnection.get(connectionKey);
  if (worked) {
    return worked;
  }
  for (const session of Object.values(useTerminalStore.getState().sessions)) {
    if (session.tmuxConnectionKey === connectionKey && session.tmuxReconnectCommand) {
      return session.tmuxReconnectCommand;
    }
  }
  return undefined;
}

/** Write the command onto every tab of the connection, so it is saved with them. */
function writeCommandOntoTabs(connectionKey: string, command: string) {
  const { sessions, patchSession } = useTerminalStore.getState();
  for (const [terminalId, session] of Object.entries(sessions)) {
    if (
      session.backendKind === "tmux-window"
      && session.tmuxConnectionKey === connectionKey
      && session.tmuxReconnectCommand !== command
    ) {
      patchSession(terminalId, { tmuxReconnectCommand: command });
    }
  }
}

async function recordHowConnectionWasMade(
  transportTerminalId: string,
  connectionKey: string,
  multiplexer: TmuxMultiplexer,
  options?: { readAgain?: boolean }
) {
  const runtime = getRuntime();
  // Read once for each thing the command depends on. A server first taken
  // for tmux and later found to be smux is attached to differently, so that
  // is a reason to read again.
  const readFor = `${connectionKey}\n${multiplexer}`;
  if (!options?.readAgain && runtime.recordedTransports.get(transportTerminalId) === readFor) {
    // Already read. Tabs opened since still need the command written on them.
    const known = runtime.commandsByConnection.get(connectionKey);
    if (known) {
      writeCommandOntoTabs(connectionKey, known);
    }
    return;
  }
  // Marked before the backend is asked, so a second request arriving in the
  // meantime does not ask again.
  runtime.recordedTransports.set(transportTerminalId, readFor);

  let argv: string[] | null = null;
  try {
    argv = await getTerminalForegroundArgv(transportTerminalId);
  } catch (error) {
    // A backend from before this could be asked. Left unmarked, so a later
    // request asks one that can answer.
    if (runtime.recordedTransports.get(transportTerminalId) === readFor) {
      runtime.recordedTransports.delete(transportTerminalId);
    }
    debugLog("tmux.reconnect", "could not read how the connection was made", {
      transportTerminalId,
      error: describeCommandError(error),
    });
    return;
  }

  const server = parseTmuxConnectionKey(connectionKey);
  const command = argv && server ? buildTmuxReconnectCommand(argv, server, multiplexer) : null;
  debugLog("tmux.reconnect", command ? "recorded how to reconnect" : "no way to reconnect recorded", {
    transportTerminalId,
    host: server?.host ?? null,
    // The program only. Its arguments can be anything the user typed.
    program: argv?.[0] ?? null,
    argumentCount: argv?.length ?? 0,
    multiplexer,
  });
  if (!command) {
    // Whatever an earlier connection recorded stays: it is still the best
    // there is.
    return;
  }
  runtime.commandsByConnection.set(connectionKey, command);
  writeCommandOntoTabs(connectionKey, command);
}

function recordInBackground(
  transportTerminalId: string,
  connectionKey: string,
  multiplexer: TmuxMultiplexer,
  options?: { readAgain?: boolean }
) {
  void recordHowConnectionWasMade(transportTerminalId, connectionKey, multiplexer, options).catch((error) => {
    debugLog("tmux.reconnect", "recording how to reconnect failed", {
      transportTerminalId,
      error: describeCommandError(error),
    });
  });
}

/**
 * Record the way back for every connection that is up.
 *
 * For when the app starts. A connection that outlived the last run of the app
 * is resumed, not attached to, and a resumed connection is not asked for its
 * windows again -- so the listing that normally prompts the recording may not
 * come for hours, if at all. Nothing here needs it: which server a transport
 * is connected to is saved on its tabs, and how it was reached is the command
 * line of a process that is still running.
 *
 * @param liveTerminalIds Terminals the backend says are running.
 */
export function recordReconnectCommandsForLiveConnections(liveTerminalIds: ReadonlySet<string>) {
  if (!isPrimaryClient()) {
    return;
  }
  const asked = new Set<string>();
  for (const session of Object.values(useTerminalStore.getState().sessions)) {
    const transportTerminalId = session.tmuxControlSessionId;
    if (
      session.backendKind !== "tmux-window"
      || !transportTerminalId
      || !session.tmuxConnectionKey
      || !liveTerminalIds.has(transportTerminalId)
      || asked.has(transportTerminalId)
    ) {
      continue;
    }
    asked.add(transportTerminalId);
    // Which program the server is was said in a listing this run has not
    // seen. Its socket says as much for any smux that keeps it in the usual
    // place, and a listing that says otherwise later sets it right.
    const socketPath = parseTmuxConnectionKey(session.tmuxConnectionKey)?.socketPath ?? "";
    recordInBackground(
      transportTerminalId,
      session.tmuxConnectionKey,
      isSmuxServer({ smuxVersion: "", socketPath }) ? "smux" : "tmux",
      // Whatever was read before: the command on the tabs may have been
      // saved by an earlier build that worked it out differently, and this is
      // the one point at which every connection is looked at.
      { readAgain: true }
    );
  }
}

/**
 * A control session has just listed its windows, so it is known which server
 * a transport is connected to.
 *
 * Called on every listing, not only the first: the first is when the command
 * line can be read, and each later one may have added a tab that needs the
 * command written on it.
 */
export function noteTmuxControlSessionHydrated(connection: {
  transportTerminalId: string;
  connectionKey: string | undefined;
  multiplexer: TmuxMultiplexer;
}) {
  if (!isPrimaryClient() || !connection.connectionKey) {
    return;
  }
  settleReconnectionsAfterAttach(connection.transportTerminalId, connection.connectionKey);
  recordInBackground(connection.transportTerminalId, connection.connectionKey, connection.multiplexer);
}

// ---------------------------------------------------------------------------
// The tab a reconnection runs in
// ---------------------------------------------------------------------------

function findTabNode(terminalId: string) {
  return findNodeByTerminalId(useProjectStore.getState().nodes, terminalId);
}

/** Whether the tab is still out of sight, and so still ours to drive. */
function isTabHidden(terminalId: string): boolean {
  return findTabNode(terminalId)?.node.hidden === true;
}

/**
 * Open the tab the command will run in: an ordinary shell, hidden, beside the
 * saved tabs it is for -- which is where the windows of the new connection
 * are put, and it has to be somewhere in the sidebar for a control session to
 * start on it at all.
 */
function openReconnectTab(leaderKey: string): string | null {
  const { nodes } = useProjectStore.getState();
  const { sessions } = useTerminalStore.getState();
  const members = membersOf(leaderKey);
  let parentNodeId: string | null = null;
  for (const [terminalId, session] of Object.entries(sessions)) {
    if (!members.some((member) => isDisconnectedTabOf(session, member))) {
      continue;
    }
    const parentId = findNodeByTerminalId(nodes, terminalId)?.node.parentId;
    if (parentId && nodes[parentId]) {
      parentNodeId = parentId;
      break;
    }
  }
  if (!parentNodeId) {
    return null;
  }

  const terminalId = crypto.randomUUID();
  const nodeId = crypto.randomUUID();
  useProjectStore.getState().addNode({
    id: nodeId,
    type: "terminal",
    // The plain name of a new tab. A control session hands its tab's name to
    // the first window it finds unless the name is this one.
    name: "Shell",
    terminalId,
    parentId: parentNodeId,
    hidden: true,
  });
  useProjectStore.getState().addChildToNode(parentNodeId, nodeId);
  // Not through addSession, which would also bring the tab to the front.
  useTerminalStore.setState((state) => ({
    sessions: {
      ...state.sessions,
      [terminalId]: {
        id: terminalId,
        title: "Shell",
        notes: "",
        cwd: undefined,
        hasDetectedActivity: false,
        lastUserInputAt: 0,
        lastOutputAt: 0,
        isNeedsAttention: false,
        isPossiblyDone: false,
        isLongInactive: false,
        isRecentlyFocused: false,
        isPinnedGreen: false,
        isPinnedGray: false,
        notifyOnInaction: false,
        bounceOnAttention: false,
        backendKind: "local",
        isTmuxReconnectTab: true,
      },
    },
  }));
  useLayoutStore.getState().initLayout(terminalId, terminalId);
  return terminalId;
}

/**
 * Close a reconnect tab and end whatever is running in it.
 *
 * Only ever one that is still a hidden shell. A tab that has become a
 * connection is carrying live tabs, and one the user has been shown is
 * theirs.
 */
function closeReconnectTab(terminalId: string) {
  const session = useTerminalStore.getState().sessions[terminalId];
  if (!session || session.backendKind !== "local" || !session.isTmuxReconnectTab) {
    return;
  }
  const nodeEntry = findTabNode(terminalId);
  if (nodeEntry && nodeEntry.node.hidden !== true) {
    // In view, so someone may be using it. Given up rather than closed, and
    // no longer marked as something to clear away at the next start.
    releaseReconnectTab(terminalId);
    return;
  }

  getRuntime().forwardedTabs.delete(terminalId);
  closeTerminal(terminalId).catch(() => {});
  disposeTerminalInstance(terminalId);
  if (nodeEntry) {
    if (nodeEntry.node.parentId) {
      useProjectStore.getState().removeChildFromNode(nodeEntry.node.parentId, nodeEntry.nodeId);
    }
    useProjectStore.getState().removeNode(nodeEntry.nodeId);
  }
  // Not through removeSession, which picks a new tab to bring to the front
  // when asked to remove the one that is -- and this one never was.
  useTerminalStore.setState((state) => {
    if (!state.sessions[terminalId]) {
      return state;
    }
    const { [terminalId]: _closed, ...rest } = state.sessions;
    return { sessions: rest };
  });
  useLayoutStore.getState().removeLayout(terminalId);
}

/** The tab is no longer this module's: it connected, or the user has it. */
function releaseReconnectTab(terminalId: string) {
  if (useTerminalStore.getState().sessions[terminalId]?.isTmuxReconnectTab) {
    useTerminalStore.getState().patchSession(terminalId, { isTmuxReconnectTab: undefined });
  }
}

/**
 * Whether a transport is a reconnection going on behind the user's back --
 * one they did not start and are not looking at. What they are looking at
 * should not change because it succeeded.
 */
export function isUnattendedTmuxReconnectTransport(transportTerminalId: string): boolean {
  for (const status of Object.values(getRuntime().store.getState().byConnection)) {
    if (status.terminalId === transportTerminalId) {
      return !status.revealed;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Attempts
// ---------------------------------------------------------------------------

function readFailedAttemptOutput(terminalId: string | null): string | null {
  if (!terminalId) {
    return null;
  }
  return readReconnectCommandOutput(
    readTerminalScrollbackText(terminalId, READ_LINES),
    SHOWN_OUTPUT_LINES
  );
}

function retryDelayMs(attemptsSoFar: number): number {
  const index = Math.min(Math.max(attemptsSoFar - 1, 0), RETRY_DELAYS_MS.length - 1);
  return RETRY_DELAYS_MS[index];
}

/**
 * A transport has attached and said which server it reached.
 *
 * That ends a reconnection covering that server, however the attach came
 * about. Of the connections the reconnection covered, the one that was
 * reached is back; for the others the session being looked for is not there
 * any more -- the machine has a different server where theirs was. The same
 * goes for all of them when a reconnection's own tab reached a server that is
 * none of them.
 */
function settleReconnectionsAfterAttach(transportTerminalId: string, connectionKey: string) {
  for (const status of leaderStatuses()) {
    const leaderKey = status.connectionKey;
    const members = membersOf(leaderKey);
    const reachedOne = members.includes(connectionKey);
    const byOurTab = status.terminalId === transportTerminalId;
    if (!reachedOne && !byOurTab) {
      continue;
    }

    endAttempts(leaderKey);
    if (status.terminalId) {
      if (byOurTab) {
        // The tab is the connection now.
        releaseReconnectTab(status.terminalId);
      } else {
        // Connected some other way -- by hand, most likely -- while ours was
        // still trying.
        closeReconnectTab(status.terminalId);
      }
    }
    getRuntime().groups.delete(leaderKey);
    for (const member of members) {
      if (member === connectionKey) {
        removeStatusOf(member);
        continue;
      }
      patchStatusOf(member, {
        phase: "gone",
        slow: false,
        prompt: null,
        nextAttemptAt: null,
        // The tab now carries the other server's tabs.
        terminalId: null,
        revealed: false,
        lastOutput: null,
      });
    }
    debugLog(
      "tmux.reconnect",
      reachedOne ? "reconnected" : "reached the machine but found another session",
      {
        host: status.host,
        attempts: status.attempt,
        byOurTab,
        sessionsNotFound: members.length - (reachedOne ? 1 : 0),
      }
    );
  }
  advancePromptQueue();
}

function attemptFailed(connectionKey: string, generation: number, reason: string) {
  const runtime = getRuntime();
  const attempt = runtime.attempts.get(connectionKey);
  const status = getStatus(connectionKey);
  if (!attempt || !status || attempt.generation !== generation) {
    return;
  }
  cancelPending(attempt);

  const terminalId = status.terminalId;
  const tabExists = terminalId !== null && Boolean(useTerminalStore.getState().sessions[terminalId]);
  const output = (tabExists ? readFailedAttemptOutput(terminalId) : null) ?? status.lastOutput;
  // In view, however it got there, the tab is the user's from now on.
  const revealed = terminalId !== null && tabExists && (status.revealed || !isTabHidden(terminalId));
  const gone = output !== null && saysSessionIsGone(output);
  const outOfTime = Date.now() - attempt.firstAttemptAt >= GIVE_UP_AFTER_MS;

  debugLog("tmux.reconnect", "attempt failed", {
    host: status.host,
    attempt: status.attempt,
    reason,
    gone,
    revealed,
    outOfTime,
  });

  // Each attempt has a tab of its own. Whatever state this one's shell was
  // left in, the next does not start from it.
  if (terminalId !== null) {
    if (revealed) {
      releaseReconnectTab(terminalId);
    } else {
      closeReconnectTab(terminalId);
    }
  }
  const keptTerminalId = revealed ? terminalId : null;

  if (gone || revealed || outOfTime) {
    runtime.attempts.delete(connectionKey);
    setStatus(connectionKey, {
      phase: gone ? "gone" : "stopped",
      slow: false,
      prompt: null,
      nextAttemptAt: null,
      terminalId: keptTerminalId,
      revealed,
      lastOutput: output,
    });
    advancePromptQueue();
    return;
  }

  const delayMs = retryDelayMs(status.attempt);
  setStatus(connectionKey, {
    phase: "waiting",
    slow: false,
    prompt: null,
    nextAttemptAt: Date.now() + delayMs,
    terminalId: null,
    lastOutput: output,
  });
  attempt.timer = setTimeout(() => {
    attempt.timer = null;
    beginAttempt(connectionKey);
  }, delayMs);
  advancePromptQueue();
}

function schedulePoll(connectionKey: string, generation: number, delayMs: number) {
  const attempt = getRuntime().attempts.get(connectionKey);
  if (!attempt || attempt.generation !== generation) {
    return;
  }
  attempt.timer = setTimeout(() => {
    attempt.timer = null;
    pollAttempt(connectionKey, generation);
  }, delayMs);
}

function pollAttempt(connectionKey: string, generation: number) {
  const attempt = getRuntime().attempts.get(connectionKey);
  const status = getStatus(connectionKey);
  if (!attempt || !status || attempt.generation !== generation || !status.terminalId) {
    return;
  }
  const terminalId = status.terminalId;
  const session = useTerminalStore.getState().sessions[terminalId];
  if (!session) {
    attemptFailed(connectionKey, generation, "tab closed");
    return;
  }

  // Once control mode has started on the tab there is nothing to look for:
  // which server it reached is said when its windows are listed, and that is
  // what ends this. Until then, the shell says when the command has returned,
  // and the last line says whether it has stopped to ask for something.
  if (session.backendKind === "local") {
    const text = readTerminalScrollbackText(terminalId, READ_LINES);
    if (reconnectCommandHasEnded(text)) {
      attemptFailed(connectionKey, generation, "command ended without attaching");
      return;
    }
    const prompt = findCredentialPrompt(text);
    if (prompt !== status.prompt) {
      setStatus(connectionKey, { prompt });
      if (prompt !== null) {
        // That it asked, and never what: a prompt can name the user.
        debugLog("tmux.reconnect", "the command is asking for something", { host: status.host });
      }
    }
  } else if (status.prompt !== null) {
    setStatus(connectionKey, { prompt: null });
  }
  advancePromptQueue();

  const elapsedMs = Date.now() - attempt.attemptStartedAt;
  if (elapsedMs >= GIVE_UP_AFTER_MS) {
    // Still going after all this time, so it is waiting for something only
    // the user can give it.
    stopAndReveal(connectionKey);
    return;
  }
  if (elapsedMs >= SLOW_AFTER_MS && !status.slow) {
    setStatus(connectionKey, { slow: true });
  }
  schedulePoll(connectionKey, generation, elapsedMs >= SLOW_AFTER_MS ? SLOW_POLL_MS : POLL_MS);
}

/**
 * Put a reconnection's tab in front of the user.
 *
 * @param byUser Whether they asked for it. A tab brought forward because its
 *   command stopped at a prompt is remembered as such, so that once the
 *   prompt is answered they can be put back where they were.
 */
function bringReconnectTabForward(leaderKey: string, byUser: boolean): boolean {
  const status = getStatus(leaderKey);
  const terminalId = status?.terminalId;
  if (!status || !terminalId || !useTerminalStore.getState().sessions[terminalId]) {
    return false;
  }
  const nodeEntry = findTabNode(terminalId);
  if (!nodeEntry) {
    return false;
  }

  const runtime = getRuntime();
  if (byUser) {
    runtime.forwardedTabs.delete(terminalId);
  } else {
    runtime.forwardedTabs.add(terminalId);
  }
  useProjectStore.getState().patchNode(nodeEntry.nodeId, { hidden: false });
  releaseReconnectTab(terminalId);
  setStatus(leaderKey, { revealed: true });

  const projectState = useProjectStore.getState();
  const projectId = findProjectIdForTerminal(
    projectState.projects,
    projectState.projectOrder,
    projectState.nodes,
    useTerminalStore.getState().sessions,
    terminalId
  );
  if (projectId) {
    projectState.setActiveProject(projectId);
  }
  useTerminalStore.getState().setActiveTerminal(terminalId);
  focusTerminalInstance(terminalId);
  debugLog("tmux.reconnect", byUser ? "showed the reconnect tab" : "brought a waiting prompt forward", {
    host: status.host,
    phase: status.phase,
  });
  return true;
}

/**
 * Bring the next prompt that is waiting for the user in front of them, one
 * at a time.
 *
 * After a restart every server's command can stop at a prompt within the same
 * few seconds -- a passcode for each. Each sits in a tab nobody can see, so
 * the first is brought forward, and the next when that one has been answered,
 * and so on. The user is never taken from something they are typing, and
 * never a second time once they have walked away from a prompt: after that
 * the saved tabs say what is waiting and it is for them to ask.
 */
function advancePromptQueue() {
  if (!isPrimaryClient()) {
    return;
  }
  const runtime = getRuntime();
  const { activeTerminalId, sessions } = useTerminalStore.getState();

  if (runtime.promptInFront !== null) {
    const inFront = getStatus(runtime.promptInFront);
    const stillAsking =
      inFront !== null
      && inFront.phase === "connecting"
      && inFront.prompt !== null
      && inFront.terminalId !== null;
    if (stillAsking && activeTerminalId === inFront.terminalId) {
      // Being answered.
      return;
    }
    if (stillAsking) {
      runtime.autoForwardPaused = true;
      debugLog("tmux.reconnect", "the user left a prompt; no more are brought forward", {
        host: inFront.host,
      });
    }
    runtime.promptInFront = null;
  }

  if (runtime.attempts.size === 0) {
    // Nothing is under way, so there is nowhere left to go back to.
    runtime.returnToTerminalId = null;
    return;
  }
  if (runtime.autoForwardPaused) {
    return;
  }

  const next = leaderStatuses().find(
    (status) =>
      status.phase === "connecting"
      && status.prompt !== null
      && status.terminalId !== null
      && !status.revealed
      && isTabHidden(status.terminalId)
  );
  if (!next) {
    return;
  }
  const lookedAt = activeTerminalId ? sessions[activeTerminalId] : undefined;
  if (lookedAt && Date.now() - lookedAt.lastUserInputAt < FORWARD_AFTER_IDLE_MS) {
    // In the middle of typing something. Asked again at the next look.
    return;
  }

  if (runtime.returnToTerminalId === null) {
    runtime.returnToTerminalId = activeTerminalId;
  }
  if (bringReconnectTabForward(next.connectionKey, false)) {
    runtime.promptInFront = next.connectionKey;
  }
}

/**
 * Where the user should be once a reconnection's tab has attached.
 *
 * - "default": wherever an attach normally leaves them -- on the server's
 *   current window, if they were looking at the tab that attached. For a tab
 *   that is not a reconnection's, or one they asked to be shown.
 * - `stayOn`: this tab, whatever the server's current window is. For a
 *   reconnection they never saw, that is the tab they are on. For one whose
 *   prompt was brought to them, it is the tab they are on now if they have
 *   moved, and otherwise the one they were taken from.
 */
export function reconnectFocusAfterAttach(
  transportTerminalId: string
): "default" | { stayOn: string } {
  const status = Object.values(getRuntime().store.getState().byConnection).find(
    (candidate) => candidate.terminalId === transportTerminalId
  );
  if (!status) {
    return "default";
  }
  const runtime = getRuntime();
  const { activeTerminalId, sessions } = useTerminalStore.getState();
  const elsewhere = activeTerminalId !== null && activeTerminalId !== transportTerminalId;
  if (!status.revealed) {
    return elsewhere ? { stayOn: activeTerminalId } : "default";
  }
  if (!runtime.forwardedTabs.has(transportTerminalId)) {
    return "default";
  }
  if (elsewhere) {
    return { stayOn: activeTerminalId };
  }
  const back = runtime.returnToTerminalId;
  return back !== null && back !== transportTerminalId && sessions[back]
    ? { stayOn: back }
    : "default";
}

/**
 * Give up driving the tab and put it where the user can see it.
 *
 * Ending the command could throw away a prompt half answered, and leaving it
 * hidden leaves a connection nobody knows about.
 */
function stopAndReveal(connectionKey: string) {
  const status = getStatus(connectionKey);
  endAttempts(connectionKey);
  if (!status) {
    return;
  }
  const terminalId = status.terminalId;
  // A tab on which control mode has started is a connection of some kind by
  // now, and is hidden for the same reason every connection's tab is.
  const isStillShell =
    terminalId !== null
    && useTerminalStore.getState().sessions[terminalId]?.backendKind === "local";
  if (terminalId !== null) {
    if (isStillShell) {
      const nodeEntry = findTabNode(terminalId);
      if (nodeEntry) {
        useProjectStore.getState().patchNode(nodeEntry.nodeId, { hidden: false });
      }
    }
    releaseReconnectTab(terminalId);
  }
  setStatus(connectionKey, {
    phase: "stopped",
    slow: false,
    nextAttemptAt: null,
    terminalId: isStillShell ? terminalId : null,
    revealed: isStillShell,
  });
  debugLog("tmux.reconnect", "stopped waiting", { host: status.host, showedTab: isStillShell });
}

function beginAttempt(connectionKey: string) {
  const runtime = getRuntime();
  const attempt = runtime.attempts.get(connectionKey);
  const status = getStatus(connectionKey);
  if (!attempt || !status) {
    endAttempts(connectionKey);
    return;
  }
  cancelPending(attempt);
  const generation = attempt.generation;

  if (!stillNeedsReconnecting(connectionKey)) {
    // The tabs were closed, or are connected already.
    endAttempts(connectionKey);
    if (status.terminalId) {
      closeReconnectTab(status.terminalId);
    }
    dropStatus(connectionKey);
    return;
  }

  if (status.terminalId && !status.revealed) {
    closeReconnectTab(status.terminalId);
  }
  const terminalId = openReconnectTab(connectionKey);
  if (!terminalId) {
    endAttempts(connectionKey);
    setStatus(connectionKey, { phase: "stopped", slow: false, nextAttemptAt: null, terminalId: null });
    debugLog("tmux.reconnect", "nowhere to open a tab for the connection", { host: status.host });
    return;
  }

  attempt.attemptStartedAt = Date.now();
  setStatus(connectionKey, {
    phase: "connecting",
    attempt: status.attempt + 1,
    slow: false,
    prompt: null,
    nextAttemptAt: null,
    terminalId,
  });
  debugLog("tmux.reconnect", "attempt started", {
    host: status.host,
    attempt: status.attempt + 1,
    terminalId,
  });

  // Starts the shell. The tab is never on screen, which is what would
  // otherwise do it.
  ensureTerminalOutputChannel(terminalId);
  // Typed at once: the write waits for the shell to exist, and the shell
  // reads the line when it is ready to, however long its startup takes.
  writeTerminal(terminalId, buildReconnectShellLine(status.command)).then(
    () => schedulePoll(connectionKey, generation, POLL_MS),
    (error) => {
      attemptFailed(connectionKey, generation, `could not type the command: ${describeCommandError(error)}`);
    }
  );
}

/**
 * Start reconnecting, with one command, the connections it was saved for.
 *
 * @param connectionKeys The connections whose tabs carry the command; the
 *   reconnection is filed under the first.
 */
function startReconnection(
  connectionKeys: readonly string[],
  command: string,
  reason: string,
  delayMs = 0
) {
  const runtime = getRuntime();
  const leaderKey = connectionKeys[0];
  // Whatever was under way or left standing for any of them is overtaken.
  // The tab of an attempt may have its command still running: closed if it
  // is still ours, left to whoever has it otherwise.
  for (const connectionKey of connectionKeys) {
    const previousLeader = leaderOf(connectionKey);
    const previous = getStatus(previousLeader);
    endAttempts(previousLeader);
    if (previous?.terminalId && !previous.revealed) {
      closeReconnectTab(previous.terminalId);
    }
    dropStatus(previousLeader);
  }

  const statuses: Record<string, TmuxReconnectStatus> = {};
  for (const connectionKey of connectionKeys) {
    statuses[connectionKey] = {
      connectionKey,
      host: parseTmuxConnectionKey(connectionKey)?.host ?? "",
      command,
      phase: "waiting",
      attempt: 0,
      slow: false,
      prompt: null,
      nextAttemptAt: Date.now() + delayMs,
      terminalId: null,
      revealed: false,
      lastOutput: null,
    };
  }
  runtime.store.setState((state) => ({ byConnection: { ...state.byConnection, ...statuses } }));
  if (connectionKeys.length > 1) {
    runtime.groups.set(leaderKey, [...connectionKeys]);
  }
  // Someone asked, or the app has just started: prompts come forward again.
  runtime.autoForwardPaused = false;
  runtime.lastGeneration += 1;
  const attempt: AttemptRuntime = {
    timer: null,
    generation: runtime.lastGeneration,
    attemptStartedAt: Date.now(),
    firstAttemptAt: Date.now() + delayMs,
  };
  runtime.attempts.set(leaderKey, attempt);
  debugLog("tmux.reconnect", "reconnection started", {
    host: statuses[leaderKey].host || null,
    reason,
    delayMs,
    savedSessions: connectionKeys.length,
  });
  attempt.timer = setTimeout(() => {
    attempt.timer = null;
    beginAttempt(leaderKey);
  }, delayMs);
}

/**
 * The connections whose saved tabs carry this command and have nothing
 * behind them, in the order their tabs are found.
 */
function disconnectedConnectionsWithCommand(command: string): string[] {
  const found: string[] = [];
  for (const session of Object.values(useTerminalStore.getState().sessions)) {
    const connectionKey = session.tmuxConnectionKey;
    if (
      session.backendKind === "tmux-window"
      && connectionKey
      && session.tmuxReconnectCommand === command
      && !found.includes(connectionKey)
      && connectionNeedsReconnecting(connectionKey)
    ) {
      found.push(connectionKey);
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// What the rest of the app asks for
// ---------------------------------------------------------------------------

/**
 * Reconnect one server's saved tabs now, starting over if attempts were
 * already under way or had stopped. What the button on a saved tab does.
 *
 * @returns Whether there was anything to do it with. There is not when the
 *   command is already the way to a different session that is connected:
 *   running it again would reach that one.
 */
export function reconnectTmuxConnection(connectionKey: string, reason = "asked"): boolean {
  if (!isPrimaryClient()) {
    return false;
  }
  const command = reconnectCommandForConnection(connectionKey);
  if (!command || !connectionNeedsReconnecting(connectionKey)) {
    return false;
  }
  if (reconnectCommandReachesAnotherSession(useTerminalStore.getState().sessions, connectionKey)) {
    return false;
  }
  const others = disconnectedConnectionsWithCommand(command).filter((key) => key !== connectionKey);
  startReconnection([connectionKey, ...others], command, reason);
  return true;
}

/**
 * Bring the tab a reconnection is running in to the front, for a prompt that
 * needs answering or an error that needs reading. From here on it is an
 * ordinary tab, and nothing more is typed into it.
 */
export function showTmuxReconnectTab(connectionKey: string): boolean {
  return bringReconnectTabForward(leaderOf(connectionKey), true);
}

/**
 * Close reconnect tabs left behind by an earlier run of the app.
 *
 * One exists in the saved workspace only while an attempt is under way, so
 * any found at startup belongs to attempts that were cut short -- the app was
 * quit, or the page reloaded -- and nothing is watching it any more. Left
 * alone it would come back as a stray shell tab, possibly with a half-made
 * connection in it.
 */
function closeLeftoverReconnectTabs() {
  const ours = new Set(
    Object.values(getRuntime().store.getState().byConnection)
      .map((status) => status.terminalId)
      .filter((terminalId): terminalId is string => terminalId !== null)
  );
  for (const [terminalId, session] of Object.entries(useTerminalStore.getState().sessions)) {
    if (!session.isTmuxReconnectTab || ours.has(terminalId)) {
      continue;
    }
    if (session.backendKind !== "local") {
      // It attached before the app went away; it is a connection now.
      releaseReconnectTab(terminalId);
      continue;
    }
    const nodeEntry = findTabNode(terminalId);
    if (nodeEntry && nodeEntry.node.hidden !== true) {
      // Startup puts hidden tabs back in view before this runs. This one was
      // never meant to be seen.
      useProjectStore.getState().patchNode(nodeEntry.nodeId, { hidden: true });
    }
    closeReconnectTab(terminalId);
    debugLog("tmux.reconnect", "closed a reconnect tab left from an earlier run", { terminalId });
  }
}

/**
 * Reconnect every server that has saved tabs and no connection.
 *
 * For when the app starts: after a restart of the machine every connection
 * is gone and every tab of theirs is waiting. A server whose tabs carry no
 * command -- saved before this existed, or reached in a way that could not be
 * read -- is left for the user, as before.
 *
 * @returns How many reconnections were started.
 */
export function reconnectSavedTmuxConnections(reason: string): number {
  if (!isPrimaryClient()) {
    return 0;
  }
  closeLeftoverReconnectTabs();

  // By command, not by connection: tabs saved under several server
  // identities with one command are all asking for the same connection, and
  // a command that is already connected under some identity has nothing more
  // to give the others.
  const byCommand = new Map<string, string[]>();
  const connected = new Set<string>();
  const connectedCommands = new Set<string>();
  for (const session of Object.values(useTerminalStore.getState().sessions)) {
    if (session.backendKind !== "tmux-window" || !session.tmuxConnectionKey) {
      continue;
    }
    if (session.tmuxControlSessionId) {
      connected.add(session.tmuxConnectionKey);
      if (session.tmuxReconnectCommand) {
        connectedCommands.add(session.tmuxReconnectCommand);
      }
    } else if (session.tmuxReconnectCommand) {
      const keys = byCommand.get(session.tmuxReconnectCommand) ?? [];
      if (!keys.includes(session.tmuxConnectionKey)) {
        keys.push(session.tmuxConnectionKey);
      }
      byCommand.set(session.tmuxReconnectCommand, keys);
    }
  }

  let started = 0;
  let savedSessions = 0;
  for (const [command, keys] of byCommand) {
    const waiting = keys.filter((key) => !connected.has(key));
    savedSessions += waiting.length;
    if (
      waiting.length === 0
      || connectedCommands.has(command)
      || waiting.some((key) => getRuntime().attempts.has(leaderOf(key)))
    ) {
      continue;
    }
    startReconnection(waiting, command, reason, started * LAUNCH_STAGGER_MS);
    started += 1;
  }
  debugLog("tmux.reconnect", "looked for saved tabs to reconnect", {
    reason,
    serversWithSavedTabs: savedSessions,
    started,
  });
  listenForEvents();
  return started;
}

/**
 * Hear about the two things that change what an attempt should do.
 *
 * The network coming back: attempts stop after a while, and a laptop opened
 * with no network will have run out of them long before it has one. Coming
 * online is the moment the reason for stopping went away.
 *
 * And a reconnect tab's shell ending: it can no longer say that the command
 * returned, so without this the attempt would wait on it for good.
 */
function listenForEvents() {
  const runtime = getRuntime();
  if (runtime.listening || typeof window === "undefined") {
    return;
  }
  runtime.listening = true;
  window.addEventListener("online", () => {
    for (const status of leaderStatuses()) {
      // Not one the user has taken over, and not one where the machine was
      // reached and the session was not there.
      if (status.phase === "stopped" && !status.revealed) {
        reconnectTmuxConnection(status.connectionKey, "network came back");
      }
    }
  });
  void onTerminalExit((payload) => {
    for (const status of leaderStatuses()) {
      const attempt = getRuntime().attempts.get(status.connectionKey);
      if (
        attempt
        && status.phase === "connecting"
        && status.terminalId === payload.terminal_id
        && useTerminalStore.getState().sessions[payload.terminal_id]?.backendKind === "local"
      ) {
        attemptFailed(status.connectionKey, attempt.generation, "the tab's shell ended");
      }
    }
  }).catch(() => {});
}

/**
 * Work every live connection's command out again, having been swapped in.
 *
 * In development this module replaces an earlier copy of itself in a running
 * app, and what that copy worked out -- by whatever its rules were -- is still
 * on the page and on the tabs. A change to this module or to the rules it
 * uses is the likeliest reason for the swap, so nothing from before is
 * trusted: each connection's command line is read again and its command
 * rebuilt. Never runs in a released app, where the page that loads this
 * module is always a new one.
 */
export function reworkReconnectCommandsAfterModuleSwap() {
  const runtime = getRuntime();
  runtime.commandsByConnection.clear();
  runtime.recordedTransports.clear();
  recordReconnectCommandsForLiveConnections(
    new Set(
      Object.entries(useTerminalStore.getState().sessions)
        .filter(([, session]) => session.backendKind === "tmux-transport")
        .map(([terminalId]) => terminalId)
    )
  );
}

if (replacesEarlierCopy) {
  // Once the modules this one was swapped in alongside have settled.
  queueMicrotask(() => {
    try {
      reworkReconnectCommandsAfterModuleSwap();
    } catch (error) {
      debugLog("tmux.reconnect", "could not rework commands after a module swap", {
        error: describeCommandError(error),
      });
    }
  });
}

export function resetTmuxReconnectForTests() {
  const runtime = getRuntime();
  for (const connectionKey of [...runtime.attempts.keys()]) {
    endAttempts(connectionKey);
  }
  runtime.commandsByConnection.clear();
  runtime.recordedTransports.clear();
  runtime.groups.clear();
  runtime.forwardedTabs.clear();
  runtime.promptInFront = null;
  runtime.returnToTerminalId = null;
  runtime.autoForwardPaused = false;
  runtime.store.setState({ byConnection: {} });
}
