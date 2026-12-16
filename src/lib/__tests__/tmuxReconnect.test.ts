import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  closeTerminalMock,
  ensureTerminalOutputChannelMock,
  exitListeners,
  getTerminalForegroundArgvMock,
  screens,
  writeTerminalMock,
} = vi.hoisted(() => ({
  closeTerminalMock: vi.fn(async (_terminalId: string) => {}),
  ensureTerminalOutputChannelMock: vi.fn(),
  /** Whoever asked to hear about a terminal's shell ending. */
  exitListeners: [] as Array<(payload: { terminal_id: string; exit_code: number | null }) => void>,
  getTerminalForegroundArgvMock: vi.fn(async (_terminalId: string): Promise<string[] | null> => null),
  /** What each terminal has on its screen. */
  screens: new Map<string, string>(),
  writeTerminalMock: vi.fn(async (_terminalId: string, _data: string) => {}),
}));

vi.mock("../tauriCommands", () => ({
  appendDebugLog: vi.fn(async () => {}),
  closeTerminal: closeTerminalMock,
  describeCommandError: (error: unknown) => String(error),
  getTerminalForegroundArgv: getTerminalForegroundArgvMock,
  writeTerminal: writeTerminalMock,
}));

vi.mock("../terminalEvents", () => ({
  onTerminalExit: vi.fn(async (callback: (typeof exitListeners)[number]) => {
    exitListeners.push(callback);
    return () => {};
  }),
}));

vi.mock("../../hooks/useTerminalBridge", () => ({
  disposeTerminalInstance: vi.fn(),
  ensureTerminalOutputChannel: ensureTerminalOutputChannelMock,
  focusTerminalInstance: vi.fn(),
  readTerminalScrollbackText: (terminalId: string) => screens.get(terminalId) ?? "",
}));

import type { TerminalSession } from "../../types/terminal";
import { useLayoutStore } from "../../stores/useLayoutStore";
import { useProjectStore } from "../../stores/useProjectStore";
import { useTerminalStore } from "../../stores/useTerminalStore";
import { createLeaf } from "../layoutUtils";
import {
  buildReconnectShellLine,
  buildTmuxReconnectCommand,
  RECONNECT_ENDED_MARKER,
} from "../tmuxReconnectCommand";
import {
  isUnattendedTmuxReconnectTransport,
  noteTmuxControlSessionHydrated,
  reconnectCommandForConnection,
  reconnectSavedTmuxConnections,
  reconnectTmuxConnection,
  recordReconnectCommandsForLiveConnections,
  reworkReconnectCommandsAfterModuleSwap,
  resetTmuxReconnectForTests,
  showTmuxReconnectTab,
  useTmuxReconnectStore,
} from "../tmuxReconnect";

const DEVBOX = JSON.stringify(["devbox", "/tmp/smux-1081/default", "$0", "1788974979"]);
const OTHER = JSON.stringify(["otherbox", "/tmp/tmux-501/default", "$2", "1786482454"]);
const DEVBOX_COMMAND = "et devbox:8080 -c 'smux -CC a'";

function makeSession(id: string, patch: Partial<TerminalSession> = {}): TerminalSession {
  return {
    id,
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
    backendKind: "local",
    ...patch,
  };
}

/** A saved tab of a server, with nothing behind it. */
function savedTab(id: string, connectionKey: string, command?: string): TerminalSession {
  return makeSession(id, {
    title: id,
    backendKind: "tmux-window",
    tmuxConnectionKey: connectionKey,
    tmuxWindowId: `@${id}`,
    tmuxReconnectCommand: command,
  });
}

function seedWorkspace(sessions: TerminalSession[], activeTerminalId: string | null = null) {
  const tabNodes = Object.fromEntries(
    sessions.map((session) => [
      `node-${session.id}`,
      {
        id: `node-${session.id}`,
        type: "terminal" as const,
        name: session.title,
        terminalId: session.id,
        parentId: "root",
      },
    ])
  );
  useProjectStore.setState({
    projects: {
      project: { id: "project", name: "Project", cwd: "/tmp", rootGroupId: "root", expanded: true },
    },
    projectOrder: ["project"],
    activeProjectId: "project",
    nodes: {
      root: {
        id: "root",
        type: "group",
        name: "Project",
        parentId: null,
        children: Object.keys(tabNodes),
      },
      ...tabNodes,
    },
  });
  useTerminalStore.setState({
    sessions: Object.fromEntries(sessions.map((session) => [session.id, session])),
    activeTerminalId,
  });
  useLayoutStore.setState({
    layouts: Object.fromEntries(
      sessions.map((session) => [session.id, createLeaf(session.id)])
    ),
  });
}

function statusOf(connectionKey: string) {
  return useTmuxReconnectStore.getState().byConnection[connectionKey];
}

/** The tabs Dispatcher opened for itself to run reconnect commands in. */
function reconnectTabIds(): string[] {
  return Object.values(useTerminalStore.getState().sessions)
    .filter((session) => session.isTmuxReconnectTab)
    .map((session) => session.id);
}

function nodeOf(terminalId: string) {
  return Object.values(useProjectStore.getState().nodes).find(
    (node) => node.type === "terminal" && node.terminalId === terminalId
  );
}

/** What was typed into a terminal, in order. */
function typedInto(terminalId: string): string[] {
  return writeTerminalMock.mock.calls
    .filter(([id]) => id === terminalId)
    .map(([, data]) => data);
}

/** Have a typed command stay running: the shell echoes the line and no more. */
function commandsKeepRunning() {
  writeTerminalMock.mockImplementation(async (terminalId: string, line: string) => {
    screens.set(terminalId, `me@mac ~ % ${line}`);
  });
}

/**
 * Have every typed command print something and return, at which the shell
 * runs the rest of the line and prints its closing words.
 */
function commandsFailWith(output: string) {
  writeTerminalMock.mockImplementation(async (terminalId: string, line: string) => {
    screens.set(terminalId, `me@mac ~ % ${line}${output}\n${RECONNECT_ENDED_MARKER}\nme@mac ~ % `);
  });
}

/** The command typed into a tab returns, having printed this. */
function commandReturns(terminalId: string, output: string) {
  screens.set(terminalId, `${screens.get(terminalId) ?? ""}${output}\n${RECONNECT_ENDED_MARKER}\nme@mac ~ % `);
}

/** The connection comes up on a terminal: control mode starts and tabs are listed. */
function attach(transportTerminalId: string, connectionKey: string) {
  useTerminalStore.getState().patchSession(transportTerminalId, {
    backendKind: "tmux-transport",
    tmuxControlSessionId: transportTerminalId,
  });
  for (const [id, session] of Object.entries(useTerminalStore.getState().sessions)) {
    if (session.backendKind === "tmux-window" && session.tmuxConnectionKey === connectionKey) {
      useTerminalStore.getState().patchSession(id, { tmuxControlSessionId: transportTerminalId });
    }
  }
  noteTmuxControlSessionHydrated({ transportTerminalId, connectionKey, multiplexer: "smux" });
}

beforeEach(() => {
  vi.useFakeTimers();
  resetTmuxReconnectForTests();
  screens.clear();
  closeTerminalMock.mockClear();
  ensureTerminalOutputChannelMock.mockClear();
  getTerminalForegroundArgvMock.mockReset();
  getTerminalForegroundArgvMock.mockResolvedValue(null);
  writeTerminalMock.mockReset();
  writeTerminalMock.mockResolvedValue(undefined);
});

afterEach(() => {
  resetTmuxReconnectForTests();
  vi.useRealTimers();
});

describe("remembering how a connection was made", () => {
  it("writes the way back onto every tab of the server once it is connected", async () => {
    seedWorkspace([
      makeSession("transport", { backendKind: "tmux-transport", tmuxControlSessionId: "transport" }),
      { ...savedTab("one", DEVBOX), tmuxControlSessionId: "transport" },
      { ...savedTab("two", DEVBOX), tmuxControlSessionId: "transport" },
      { ...savedTab("elsewhere", OTHER), tmuxControlSessionId: "another-transport" },
    ]);
    getTerminalForegroundArgvMock.mockResolvedValue(["et", "devbox:8080"]);

    noteTmuxControlSessionHydrated({
      transportTerminalId: "transport",
      connectionKey: DEVBOX,
      multiplexer: "smux",
    });
    await vi.advanceTimersByTimeAsync(0);

    const sessions = useTerminalStore.getState().sessions;
    expect(sessions.one.tmuxReconnectCommand).toBe(DEVBOX_COMMAND);
    expect(sessions.two.tmuxReconnectCommand).toBe(DEVBOX_COMMAND);
    expect(sessions.elsewhere.tmuxReconnectCommand).toBeUndefined();
    expect(getTerminalForegroundArgvMock).toHaveBeenCalledWith("transport");
  });

  it("has the way back ready for a tab opened later, without asking again", async () => {
    seedWorkspace([
      makeSession("transport", { backendKind: "tmux-transport", tmuxControlSessionId: "transport" }),
      { ...savedTab("one", DEVBOX), tmuxControlSessionId: "transport" },
    ]);
    getTerminalForegroundArgvMock.mockResolvedValue(["et", "devbox:8080"]);
    noteTmuxControlSessionHydrated({ transportTerminalId: "transport", connectionKey: DEVBOX, multiplexer: "smux" });
    await vi.advanceTimersByTimeAsync(0);

    expect(reconnectCommandForConnection(DEVBOX)).toBe(DEVBOX_COMMAND);

    // A second listing, after a tab was opened that has no command yet.
    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        late: { ...savedTab("late", DEVBOX), tmuxControlSessionId: "transport" },
      },
    }));
    noteTmuxControlSessionHydrated({ transportTerminalId: "transport", connectionKey: DEVBOX, multiplexer: "smux" });
    await vi.advanceTimersByTimeAsync(0);

    expect(useTerminalStore.getState().sessions.late.tmuxReconnectCommand).toBe(DEVBOX_COMMAND);
    expect(getTerminalForegroundArgvMock).toHaveBeenCalledTimes(1);
  });

  it("knows the way back after a reload from the tabs it was saved on", () => {
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND)]);

    expect(reconnectCommandForConnection(DEVBOX)).toBe(DEVBOX_COMMAND);
    expect(reconnectCommandForConnection(OTHER)).toBeUndefined();
  });

  it("keeps what was saved when the command line cannot be read this time", async () => {
    seedWorkspace([
      makeSession("transport", { backendKind: "tmux-transport", tmuxControlSessionId: "transport" }),
      { ...savedTab("one", DEVBOX, DEVBOX_COMMAND), tmuxControlSessionId: "transport" },
    ]);
    // Only the shell is in the foreground: nothing to rebuild a command from.
    getTerminalForegroundArgvMock.mockResolvedValue(["-zsh"]);

    noteTmuxControlSessionHydrated({ transportTerminalId: "transport", connectionKey: DEVBOX, multiplexer: "smux" });
    await vi.advanceTimersByTimeAsync(0);

    expect(useTerminalStore.getState().sessions.one.tmuxReconnectCommand).toBe(DEVBOX_COMMAND);
  });

  it("asks again later when the backend could not be asked", async () => {
    seedWorkspace([
      makeSession("transport", { backendKind: "tmux-transport", tmuxControlSessionId: "transport" }),
      { ...savedTab("one", DEVBOX), tmuxControlSessionId: "transport" },
    ]);
    getTerminalForegroundArgvMock.mockRejectedValueOnce(new Error("command not found"));
    noteTmuxControlSessionHydrated({ transportTerminalId: "transport", connectionKey: DEVBOX, multiplexer: "smux" });
    await vi.advanceTimersByTimeAsync(0);
    expect(useTerminalStore.getState().sessions.one.tmuxReconnectCommand).toBeUndefined();

    getTerminalForegroundArgvMock.mockResolvedValue(["et", "devbox:8080"]);
    noteTmuxControlSessionHydrated({ transportTerminalId: "transport", connectionKey: DEVBOX, multiplexer: "smux" });
    await vi.advanceTimersByTimeAsync(0);
    expect(useTerminalStore.getState().sessions.one.tmuxReconnectCommand).toBe(DEVBOX_COMMAND);
  });
});

describe("recording the way back for connections that are already up", () => {
  const TMUX_SERVER = { host: "tmuxbox", socketPath: "/tmp/tmux-501/default", sessionId: "$3" };
  const TMUX_BOX = JSON.stringify([TMUX_SERVER.host, TMUX_SERVER.socketPath, TMUX_SERVER.sessionId, "1786482454"]);

  function seedResumedConnections() {
    seedWorkspace([
      makeSession("smux-transport", { backendKind: "tmux-transport", tmuxControlSessionId: "smux-transport" }),
      { ...savedTab("one", DEVBOX), tmuxControlSessionId: "smux-transport" },
      { ...savedTab("two", DEVBOX), tmuxControlSessionId: "smux-transport" },
      makeSession("tmux-transport", { backendKind: "tmux-transport", tmuxControlSessionId: "tmux-transport" }),
      { ...savedTab("three", TMUX_BOX), tmuxControlSessionId: "tmux-transport" },
      // A connection that did not survive: its tab has nothing behind it.
      savedTab("lost", OTHER),
      { ...savedTab("dangling", OTHER), tmuxControlSessionId: "dead-transport" },
    ]);
    getTerminalForegroundArgvMock.mockImplementation(async (terminalId: string) =>
      terminalId === "smux-transport" ? ["et", "devbox:8080"] : ["ssh", "tmuxbox"]
    );
  }

  it("reads each live connection's command line at startup, without waiting for a listing", async () => {
    seedResumedConnections();

    recordReconnectCommandsForLiveConnections(new Set(["smux-transport", "tmux-transport", "one", "two"]));
    await vi.advanceTimersByTimeAsync(0);

    const sessions = useTerminalStore.getState().sessions;
    expect(sessions.one.tmuxReconnectCommand).toBe(DEVBOX_COMMAND);
    expect(sessions.two.tmuxReconnectCommand).toBe(DEVBOX_COMMAND);
    // Told apart from smux by where the server keeps its socket.
    expect(sessions.three.tmuxReconnectCommand).toBe(
      buildTmuxReconnectCommand(["ssh", "tmuxbox"], TMUX_SERVER, "tmux")
    );
    expect(sessions.three.tmuxReconnectCommand).toContain("tmux -CC attach -t");
    // Once per connection, however many tabs it has; never for one that is gone.
    expect(getTerminalForegroundArgvMock.mock.calls.map(([id]) => id).sort()).toEqual([
      "smux-transport",
      "tmux-transport",
    ]);
    expect(sessions.lost.tmuxReconnectCommand).toBeUndefined();
    expect(sessions.dangling.tmuxReconnectCommand).toBeUndefined();
  });

  it("reads again when a listing says the server is not the program it was taken for", async () => {
    // An smux that keeps its socket somewhere unusual looks like tmux until
    // it says what it is.
    const elsewhere = JSON.stringify(["devbox", "/home/me/sockets/default", "$0", "1788974979"]);
    seedWorkspace([
      makeSession("transport", { backendKind: "tmux-transport", tmuxControlSessionId: "transport" }),
      { ...savedTab("one", elsewhere), tmuxControlSessionId: "transport" },
    ]);
    getTerminalForegroundArgvMock.mockResolvedValue(["et", "devbox:8080"]);

    recordReconnectCommandsForLiveConnections(new Set(["transport"]));
    await vi.advanceTimersByTimeAsync(0);
    expect(useTerminalStore.getState().sessions.one.tmuxReconnectCommand).toContain("tmux -CC attach -t");

    noteTmuxControlSessionHydrated({ transportTerminalId: "transport", connectionKey: elsewhere, multiplexer: "smux" });
    await vi.advanceTimersByTimeAsync(0);
    expect(useTerminalStore.getState().sessions.one.tmuxReconnectCommand).toBe(DEVBOX_COMMAND);
    expect(getTerminalForegroundArgvMock).toHaveBeenCalledTimes(2);

    // And not a third time for the same answer.
    noteTmuxControlSessionHydrated({ transportTerminalId: "transport", connectionKey: elsewhere, multiplexer: "smux" });
    await vi.advanceTimersByTimeAsync(0);
    expect(getTerminalForegroundArgvMock).toHaveBeenCalledTimes(2);
  });

  it("works commands out again when the module is swapped into a running app", async () => {
    // In development: the copy of the module being replaced had already read
    // this connection, and saved a command made by its own, older rules.
    seedWorkspace([
      makeSession("transport", { backendKind: "tmux-transport", tmuxControlSessionId: "transport" }),
      { ...savedTab("one", DEVBOX), tmuxControlSessionId: "transport" },
    ]);
    getTerminalForegroundArgvMock.mockResolvedValue(["et", "devbox:8080"]);
    noteTmuxControlSessionHydrated({ transportTerminalId: "transport", connectionKey: DEVBOX, multiplexer: "smux" });
    await vi.advanceTimersByTimeAsync(0);
    useTerminalStore.getState().patchSession("one", { tmuxReconnectCommand: "et devbox:8080" });

    reworkReconnectCommandsAfterModuleSwap();
    await vi.advanceTimersByTimeAsync(0);

    expect(useTerminalStore.getState().sessions.one.tmuxReconnectCommand).toBe(DEVBOX_COMMAND);
    expect(getTerminalForegroundArgvMock).toHaveBeenCalledTimes(2);
  });

  it("leaves a saved command alone when the connection has since died in place", async () => {
    // The terminal is still running but only its shell is left in it.
    seedWorkspace([
      makeSession("transport", { backendKind: "tmux-transport", tmuxControlSessionId: "transport" }),
      { ...savedTab("one", DEVBOX, DEVBOX_COMMAND), tmuxControlSessionId: "transport" },
    ]);
    getTerminalForegroundArgvMock.mockResolvedValue(["-zsh"]);

    recordReconnectCommandsForLiveConnections(new Set(["transport"]));
    await vi.advanceTimersByTimeAsync(0);

    expect(useTerminalStore.getState().sessions.one.tmuxReconnectCommand).toBe(DEVBOX_COMMAND);
  });
});

describe("reconnecting saved tabs when the app starts", () => {
  it("runs each server's command in a tab of its own, out of sight", async () => {
    seedWorkspace(
      [
        savedTab("one", DEVBOX, DEVBOX_COMMAND),
        savedTab("two", DEVBOX, DEVBOX_COMMAND),
        savedTab("three", OTHER, "ssh -t otherbox 'tmux -CC attach'"),
      ],
      "two"
    );
    commandsKeepRunning();

    expect(reconnectSavedTmuxConnections("startup")).toBe(2);
    await vi.advanceTimersByTimeAsync(500);

    const tabs = reconnectTabIds();
    expect(tabs).toHaveLength(2);
    expect(tabs.map((id) => typedInto(id)).sort()).toEqual([
      [buildReconnectShellLine(DEVBOX_COMMAND)],
      [buildReconnectShellLine("ssh -t otherbox 'tmux -CC attach'")],
    ]);
    for (const id of tabs) {
      expect(nodeOf(id)).toMatchObject({ hidden: true, parentId: "root", name: "Shell" });
      expect(ensureTerminalOutputChannelMock).toHaveBeenCalledWith(id);
    }
    // The user stays on the tab they were on.
    expect(useTerminalStore.getState().activeTerminalId).toBe("two");
    expect(statusOf(DEVBOX)).toMatchObject({ phase: "connecting", attempt: 1, host: "devbox" });
    expect(statusOf(OTHER)).toMatchObject({ phase: "connecting", attempt: 1, host: "otherbox" });
  });

  it("leaves alone a server that is connected, and one with no command saved", async () => {
    seedWorkspace([
      { ...savedTab("live", DEVBOX, DEVBOX_COMMAND), tmuxControlSessionId: "transport" },
      savedTab("stale-copy", DEVBOX, DEVBOX_COMMAND),
      savedTab("from-before", OTHER),
    ]);

    expect(reconnectSavedTmuxConnections("startup")).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(reconnectTabIds()).toEqual([]);
    expect(writeTerminalMock).not.toHaveBeenCalled();
    expect(useTmuxReconnectStore.getState().byConnection).toEqual({});
  });

  it("is finished when the tab it opened attaches to the server", async () => {
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND)]);
    commandsKeepRunning();
    reconnectSavedTmuxConnections("startup");
    await vi.advanceTimersByTimeAsync(2_500);
    const [tab] = reconnectTabIds();
    expect(isUnattendedTmuxReconnectTransport(tab)).toBe(true);

    attach(tab, DEVBOX);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(statusOf(DEVBOX)).toBeUndefined();
    // The tab is the connection now. It is kept, and is no longer a leftover
    // to be cleared away at the next start.
    const kept = useTerminalStore.getState().sessions[tab];
    expect(kept.backendKind).toBe("tmux-transport");
    expect(kept.isTmuxReconnectTab).toBeUndefined();
    expect(closeTerminalMock).not.toHaveBeenCalled();
    expect(typedInto(tab)).toHaveLength(1);
    expect(isUnattendedTmuxReconnectTransport(tab)).toBe(false);
  });

  it("tries again in a new tab when the command comes back without attaching", async () => {
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND)]);
    commandsFailWith("ssh: Could not resolve hostname devbox: nodename nor servname provided, or not known");
    reconnectSavedTmuxConnections("startup");

    // Long enough for the first attempt to be seen to have ended.
    await vi.advanceTimersByTimeAsync(1_500);
    expect(statusOf(DEVBOX)).toMatchObject({ phase: "waiting", attempt: 1, terminalId: null });
    expect(statusOf(DEVBOX).lastOutput).toContain("Could not resolve hostname devbox");
    expect(statusOf(DEVBOX).nextAttemptAt).toBeGreaterThan(Date.now());
    const [firstTab] = closeTerminalMock.mock.calls.map(([id]) => id);
    expect(firstTab).toBeDefined();
    expect(useTerminalStore.getState().sessions[firstTab]).toBeUndefined();
    expect(nodeOf(firstTab)).toBeUndefined();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(statusOf(DEVBOX)).toMatchObject({ phase: "connecting", attempt: 2 });
    const [secondTab] = reconnectTabIds();
    expect(secondTab).not.toBe(firstTab);
    expect(typedInto(secondTab)).toEqual([buildReconnectShellLine(DEVBOX_COMMAND)]);
  });

  it("connects on a later attempt once the network is there", async () => {
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND)], "one");
    commandsFailWith("Could not reach the ET server: devbox:8080");
    reconnectSavedTmuxConnections("startup");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(statusOf(DEVBOX).phase).toBe("waiting");

    commandsKeepRunning();
    await vi.advanceTimersByTimeAsync(2_000);
    const [tab] = reconnectTabIds();
    attach(tab, DEVBOX);

    expect(statusOf(DEVBOX)).toBeUndefined();
    expect(useTerminalStore.getState().sessions.one.tmuxControlSessionId).toBe(tab);
    expect(useTerminalStore.getState().activeTerminalId).toBe("one");
  });

  it("stops at once when the server says the session is not there", async () => {
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND)]);
    commandsFailWith("no session to attach to; start one with: smux -CC");
    reconnectSavedTmuxConnections("startup");

    await vi.advanceTimersByTimeAsync(1_500);
    expect(statusOf(DEVBOX)).toMatchObject({ phase: "gone", attempt: 1, terminalId: null });
    expect(statusOf(DEVBOX).lastOutput).toContain("no session to attach to");

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(statusOf(DEVBOX)).toMatchObject({ phase: "gone", attempt: 1 });
    expect(reconnectTabIds()).toEqual([]);
  });

  it("gives up after ten minutes of failures and leaves no tab behind", async () => {
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND)]);
    commandsFailWith("ssh: connect to host devbox port 22: Operation timed out");
    reconnectSavedTmuxConnections("startup");

    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(["waiting", "connecting"]).toContain(statusOf(DEVBOX).phase);
    expect(statusOf(DEVBOX).attempt).toBeGreaterThan(5);

    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(statusOf(DEVBOX)).toMatchObject({ phase: "stopped", terminalId: null, revealed: false });
    expect(reconnectTabIds()).toEqual([]);
    const attempts = statusOf(DEVBOX).attempt;

    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(statusOf(DEVBOX).attempt).toBe(attempts);
  });

  it("starts again when the network comes back after it had given up", async () => {
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND)]);
    commandsFailWith("ssh: connect to host devbox port 22: Network is unreachable");
    reconnectSavedTmuxConnections("startup");
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    expect(statusOf(DEVBOX).phase).toBe("stopped");

    commandsKeepRunning();
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(500);

    expect(statusOf(DEVBOX)).toMatchObject({ phase: "connecting", attempt: 1 });
    expect(reconnectTabIds()).toHaveLength(1);
  });

  it("waits out a shell that is slow to start instead of calling it a failure", async () => {
    // Just after a restart a shell can spend many seconds on its startup
    // files before it reads the line. Nothing has failed; nothing is on the
    // screen yet either.
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND)]);
    reconnectSavedTmuxConnections("startup");

    await vi.advanceTimersByTimeAsync(45_000);
    expect(statusOf(DEVBOX)).toMatchObject({ phase: "connecting", attempt: 1 });
    const [tab] = reconnectTabIds();
    expect(typedInto(tab)).toHaveLength(1);
    expect(closeTerminalMock).not.toHaveBeenCalled();

    attach(tab, DEVBOX);
    expect(statusOf(DEVBOX)).toBeUndefined();
  });

  it("shows what the command printed, without the line that was typed", async () => {
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND)]);
    commandsFailWith("ssh: connect to host devbox port 22: Operation timed out");
    reconnectSavedTmuxConnections("startup");
    await vi.advanceTimersByTimeAsync(1_500);

    expect(statusOf(DEVBOX).lastOutput).toBe(
      "ssh: connect to host devbox port 22: Operation timed out\nme@mac ~ %"
    );
  });

  it("counts the attempt as failed when the tab's shell ends under it", async () => {
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND)]);
    commandsKeepRunning();
    reconnectSavedTmuxConnections("startup");
    await vi.advanceTimersByTimeAsync(2_500);
    const [tab] = reconnectTabIds();
    expect(exitListeners.length).toBeGreaterThan(0);

    // Some other terminal's shell ending is nothing to do with it.
    exitListeners.forEach((listener) => listener({ terminal_id: "one", exit_code: 0 }));
    expect(statusOf(DEVBOX)).toMatchObject({ phase: "connecting", attempt: 1 });

    exitListeners.forEach((listener) => listener({ terminal_id: tab, exit_code: 1 }));
    expect(statusOf(DEVBOX)).toMatchObject({ phase: "waiting", attempt: 1, terminalId: null });
    expect(useTerminalStore.getState().sessions[tab]).toBeUndefined();
  });

  it("says so when a command has been running a long time, and keeps waiting", async () => {
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND)]);
    commandsKeepRunning();
    reconnectSavedTmuxConnections("startup");

    await vi.advanceTimersByTimeAsync(10_000);
    expect(statusOf(DEVBOX)).toMatchObject({ phase: "connecting", slow: false });

    await vi.advanceTimersByTimeAsync(10_000);
    expect(statusOf(DEVBOX)).toMatchObject({ phase: "connecting", slow: true, attempt: 1 });
    expect(reconnectTabIds()).toHaveLength(1);
    expect(closeTerminalMock).not.toHaveBeenCalled();
  });

  it("shows the tab instead of ending a command that is still waiting after ten minutes", async () => {
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND)]);
    commandsKeepRunning();
    reconnectSavedTmuxConnections("startup");

    await vi.advanceTimersByTimeAsync(11 * 60_000);

    const tab = statusOf(DEVBOX).terminalId!;
    expect(statusOf(DEVBOX)).toMatchObject({ phase: "stopped", revealed: true });
    expect(nodeOf(tab)?.hidden).toBe(false);
    expect(closeTerminalMock).not.toHaveBeenCalled();
    expect(useTerminalStore.getState().sessions[tab].isTmuxReconnectTab).toBeUndefined();
  });

  it("closes the tab of an attempt that the app quit in the middle of", async () => {
    seedWorkspace([
      savedTab("one", DEVBOX, DEVBOX_COMMAND),
      // Startup has already put it back in view, as it does every hidden tab.
      makeSession("leftover", { isTmuxReconnectTab: true }),
      makeSession("mine"),
    ]);
    commandsKeepRunning();

    reconnectSavedTmuxConnections("startup");
    await vi.advanceTimersByTimeAsync(500);

    expect(closeTerminalMock).toHaveBeenCalledWith("leftover");
    expect(useTerminalStore.getState().sessions.leftover).toBeUndefined();
    expect(nodeOf("leftover")).toBeUndefined();
    expect(useTerminalStore.getState().sessions.mine).toBeDefined();
    expect(closeTerminalMock).not.toHaveBeenCalledWith("mine");
    // And the reconnection it was part of starts over.
    expect(reconnectTabIds()).toHaveLength(1);
  });

  it("stops when the tabs it was for are closed", async () => {
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND)]);
    commandsFailWith("ssh: connect to host devbox port 22: Operation timed out");
    reconnectSavedTmuxConnections("startup");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(statusOf(DEVBOX).phase).toBe("waiting");

    useTerminalStore.setState((state) => {
      const { one: _closed, ...rest } = state.sessions;
      return { sessions: rest };
    });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(statusOf(DEVBOX)).toBeUndefined();
    expect(reconnectTabIds()).toEqual([]);
  });
});

describe("when the connection comes up some other way", () => {
  it("closes its own tab when the user connects by hand first", async () => {
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND), makeSession("by-hand")]);
    commandsKeepRunning();
    reconnectSavedTmuxConnections("startup");
    await vi.advanceTimersByTimeAsync(2_500);
    const [tab] = reconnectTabIds();

    attach("by-hand", DEVBOX);
    await vi.advanceTimersByTimeAsync(0);

    expect(statusOf(DEVBOX)).toBeUndefined();
    expect(closeTerminalMock).toHaveBeenCalledWith(tab);
    expect(useTerminalStore.getState().sessions[tab]).toBeUndefined();
    expect(useTerminalStore.getState().sessions["by-hand"].backendKind).toBe("tmux-transport");
  });

  it("says the session is gone when the machine now has a different server", async () => {
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND)]);
    commandsKeepRunning();
    reconnectSavedTmuxConnections("startup");
    await vi.advanceTimersByTimeAsync(2_500);
    const [tab] = reconnectTabIds();
    const restarted = JSON.stringify(["devbox", "/tmp/smux-1081/default", "$0", "1799999999"]);

    attach(tab, restarted);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(statusOf(DEVBOX)).toMatchObject({ phase: "gone", terminalId: null });
    // The tab carries the new server's tabs; it is not closed.
    expect(closeTerminalMock).not.toHaveBeenCalled();
    expect(useTerminalStore.getState().sessions[tab].backendKind).toBe("tmux-transport");
    expect(useTerminalStore.getState().sessions.one.tmuxControlSessionId).toBeUndefined();
  });
});

describe("when the user steps in", () => {
  it("brings the tab forward and types nothing more into it", async () => {
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND)], "one");
    commandsKeepRunning();
    reconnectSavedTmuxConnections("startup");
    await vi.advanceTimersByTimeAsync(2_500);
    const [tab] = reconnectTabIds();

    expect(showTmuxReconnectTab(DEVBOX)).toBe(true);

    expect(nodeOf(tab)?.hidden).toBe(false);
    expect(useTerminalStore.getState().activeTerminalId).toBe(tab);
    expect(statusOf(DEVBOX)).toMatchObject({ phase: "connecting", revealed: true });
    expect(isUnattendedTmuxReconnectTransport(tab)).toBe(false);

    // Whatever they did in it did not connect, and it is back at the prompt.
    commandReturns(tab, "Permission denied (publickey).");
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(statusOf(DEVBOX)).toMatchObject({ phase: "stopped", revealed: true, terminalId: tab, attempt: 1 });
    expect(typedInto(tab)).toHaveLength(1);
    expect(closeTerminalMock).not.toHaveBeenCalled();
    expect(useTerminalStore.getState().sessions[tab]).toBeDefined();
  });

  it("is finished when the prompt they answered lets the connection through", async () => {
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND)]);
    commandsKeepRunning();
    reconnectSavedTmuxConnections("startup");
    await vi.advanceTimersByTimeAsync(20_000);
    const [tab] = reconnectTabIds();
    showTmuxReconnectTab(DEVBOX);

    attach(tab, DEVBOX);

    expect(statusOf(DEVBOX)).toBeUndefined();
    expect(useTerminalStore.getState().sessions[tab].backendKind).toBe("tmux-transport");
  });

  it("starts over from the first attempt when asked to reconnect", async () => {
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND)]);
    commandsFailWith("no session to attach to; start one with: smux -CC");
    reconnectSavedTmuxConnections("startup");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(statusOf(DEVBOX).phase).toBe("gone");

    commandsKeepRunning();
    expect(reconnectTmuxConnection(DEVBOX)).toBe(true);
    await vi.advanceTimersByTimeAsync(500);

    expect(statusOf(DEVBOX)).toMatchObject({ phase: "connecting", attempt: 1, lastOutput: null });
  });

  it("closes the tab of the attempt it overtakes when asked to try now", async () => {
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND)]);
    commandsKeepRunning();
    reconnectSavedTmuxConnections("startup");
    await vi.advanceTimersByTimeAsync(2_500);
    const [firstTab] = reconnectTabIds();

    reconnectTmuxConnection(DEVBOX);
    await vi.advanceTimersByTimeAsync(500);

    expect(closeTerminalMock).toHaveBeenCalledWith(firstTab);
    const tabs = reconnectTabIds();
    expect(tabs).toHaveLength(1);
    expect(tabs[0]).not.toBe(firstTab);
  });

  it("is not ended by the late failure of an attempt it has overtaken", async () => {
    seedWorkspace([savedTab("one", DEVBOX, DEVBOX_COMMAND)]);
    // The first attempt's line is still on its way to the shell.
    let failFirstWrite: (error: Error) => void = () => {};
    writeTerminalMock.mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => { failFirstWrite = reject; })
    );
    reconnectSavedTmuxConnections("startup");
    await vi.advanceTimersByTimeAsync(100);
    const [firstTab] = reconnectTabIds();

    commandsKeepRunning();
    reconnectTmuxConnection(DEVBOX);
    await vi.advanceTimersByTimeAsync(100);
    const [secondTab] = reconnectTabIds();
    expect(secondTab).not.toBe(firstTab);

    // Its tab was closed under it, and only now does it hear.
    failFirstWrite(new Error("Terminal not found"));
    await vi.advanceTimersByTimeAsync(5_000);

    expect(statusOf(DEVBOX)).toMatchObject({ phase: "connecting", attempt: 1, terminalId: secondTab });
    expect(useTerminalStore.getState().sessions[secondTab]).toBeDefined();
  });

  it("has nothing to do for a server with no command or no disconnected tabs", () => {
    seedWorkspace([
      savedTab("no-command", OTHER),
      { ...savedTab("live", DEVBOX, DEVBOX_COMMAND), tmuxControlSessionId: "transport" },
    ]);

    expect(reconnectTmuxConnection(OTHER)).toBe(false);
    expect(reconnectTmuxConnection(DEVBOX)).toBe(false);
    expect(showTmuxReconnectTab(DEVBOX)).toBe(false);
    expect(useTmuxReconnectStore.getState().byConnection).toEqual({});
  });
});
