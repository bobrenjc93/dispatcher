import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getProgramStatus, resetProgramStatusForTests } from "../programStatus";

const {
  focusTerminalInstanceMock,
  getTerminalCellSizeMock,
  getTerminalForegroundArgvMock,
  getTerminalViewportSizeMock,
  ensureTerminalOutputChannelMock,
  queueTerminalOutputMock,
  readTerminalScrollbackTextMock,
  syncTerminalFrontendSizeMock,
  writeTerminalMock,
} = vi.hoisted(() => ({
  readTerminalScrollbackTextMock: vi.fn((_terminalId: string) => ""),
  ensureTerminalOutputChannelMock: vi.fn(),
  focusTerminalInstanceMock: vi.fn(),
  getTerminalForegroundArgvMock: vi.fn(async (_terminalId: string): Promise<string[] | null> => null),
  getTerminalCellSizeMock: vi.fn(() => ({ width: 8, height: 16 })),
  getTerminalViewportSizeMock: vi.fn(() => ({ width: 640, height: 384 })),
  queueTerminalOutputMock: vi.fn(),
  syncTerminalFrontendSizeMock: vi.fn(),
  writeTerminalMock: vi.fn(async () => {}),
}));

vi.mock("../tauriCommands", () => ({
  appendDebugLog: vi.fn(async () => {}),
  closeTerminal: vi.fn(async () => {}),
  describeCommandError: (error: unknown) => String(error),
  getTerminalForegroundArgv: getTerminalForegroundArgvMock,
  writeTerminal: writeTerminalMock,
}));

vi.mock("../../hooks/useTerminalBridge", () => ({
  disposeTerminalInstance: vi.fn(),
  ensureTerminalFrontend: vi.fn(),
  ensureTerminalOutputChannel: ensureTerminalOutputChannelMock,
  focusTerminalInstance: focusTerminalInstanceMock,
  getTerminalCellSize: getTerminalCellSizeMock,
  getTerminalViewportSize: getTerminalViewportSizeMock,
  queueTerminalOutput: queueTerminalOutputMock,
  readTerminalScrollbackText: readTerminalScrollbackTextMock,
  syncTerminalFrontendSize: syncTerminalFrontendSizeMock,
}));

import type { TerminalSession } from "../../types/terminal";
import { useLayoutStore } from "../../stores/useLayoutStore";
import { useProjectStore } from "../../stores/useProjectStore";
import { useTerminalStore } from "../../stores/useTerminalStore";
import { createLeaf, findTerminalIds } from "../layoutUtils";
import { getActivityHistory } from "../activityHistory";
import { CLOSED_TAB_TTL_MS, closedTabId, listClosedTabs } from "../closedTabs";
import { TMUX_CONTROL_STALL_MS, TMUX_OWED_REPLY_WINDOW_MS } from "../tmuxControlStall";
import { TMUX_CONTROL_END, TMUX_CONTROL_START } from "../tmuxControlProtocol";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  invalidateMirroredTerminal,
  mirrorTerminalOutput,
  setReplicaCount,
  startActionListener,
} from "../replication";
import {
  clearStatusResizeSuppressionsForTests,
  getActiveStatusResizeSuppression,
} from "../statusResizeSuppression";
import {
  reconnectSavedTmuxConnections,
  resetTmuxReconnectForTests,
  useTmuxReconnectStore,
} from "../tmuxReconnect";
import { buildReconnectShellLine } from "../tmuxReconnectCommand";
import {
  beginTmuxPaneResizeByTerminal,
  clearTmuxTerminal,
  closeTmuxTerminal,
  reapExpiredClosedTmuxTabs,
  reopenLastClosedTmuxTab,
  createTmuxWindowForTerminal,
  getActivePaneTerminalIdForWindowTerminal,
  resolveBackgroundRefreshDelayMs,
  shouldPaintRacedVisibleRedraw,
  handleTmuxTerminalFocus,
  resizeTmuxPaneByTerminal,
  resumeLiveControlSessions,
  routeTmuxTransportOutput,
  sendInputToTmuxTerminal,
  renameTmuxTerminal,
  sendPasteToTmuxTerminal,
  TmuxPasteCancelledError,
  syncTmuxWindowSize,
  syncTmuxWindowSizeFromPaneTerminal,
} from "../tmuxControl";

function makeTerminalSession(
  id: string,
  patch: Partial<TerminalSession> = {}
): TerminalSession {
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

function resetTmuxRuntime() {
  const runtime = globalThis.__dispatcherTmuxRuntimeState;
  runtime?.controlSessions.clear();
  runtime?.paneTerminalToSessionId.clear();
  runtime?.windowTerminalToSessionId.clear();
  runtime?.transportTerminalToSessionId.clear();
  runtime?.transportRawCarry.clear();
}

function seedTransportTerminal(transportTerminalId: string) {
  useProjectStore.setState({
    projects: {
      project: {
        id: "project",
        name: "Project",
        cwd: "/tmp",
        rootGroupId: "root",
        expanded: true,
      },
    },
    projectOrder: ["project"],
    activeProjectId: "project",
    nodes: {
      root: {
        id: "root",
        type: "group",
        name: "Project",
        parentId: null,
        children: ["transport-node"],
      },
      "transport-node": {
        id: "transport-node",
        type: "terminal",
        name: "Shell",
        terminalId: transportTerminalId,
        parentId: "root",
      },
    },
  });
  useTerminalStore.setState({
    sessions: {
      [transportTerminalId]: makeTerminalSession(transportTerminalId),
    },
    activeTerminalId: transportTerminalId,
  });
  useLayoutStore.setState({
    layouts: {
      [transportTerminalId]: {
        type: "terminal",
        id: "layout-transport",
        terminalId: transportTerminalId,
      },
    },
  });
}

async function hydrateSingleWindow(
  transportTerminalId: string,
  options?: {
    captureInitialContent?: boolean;
  }
) {
  routeTmuxTransportOutput(transportTerminalId, TMUX_CONTROL_START);
  await vi.runOnlyPendingTimersAsync();
  await vi.runOnlyPendingTimersAsync();

  routeTmuxTransportOutput(
    transportTerminalId,
    [
      "%begin 1 0",
      "@1\thappy\t1\t*",
      "%end 1 0",
      "%begin 2 0",
      "@1\t%1\t0\t0\t80\t24\t1\t/Users/bobren\t4\t7\t0",
      "%end 2 0",
      "",
    ].join("\n")
  );
  await Promise.resolve();
  await Promise.resolve();
  if (options?.captureInitialContent !== false) {
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 3 0",
        "initial screen",
        "%end 3 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
  }
}

async function hydrateTwoWindows(transportTerminalId: string) {
  routeTmuxTransportOutput(transportTerminalId, TMUX_CONTROL_START);
  await vi.runOnlyPendingTimersAsync();
  await vi.runOnlyPendingTimersAsync();

  routeTmuxTransportOutput(
    transportTerminalId,
    [
      "%begin 1 0",
      "@1\tone\t1\t*",
      "@2\ttwo\t0\t-",
      "%end 1 0",
      "%begin 2 0",
      "@1\t%1\t0\t0\t80\t24\t1\t/Users/bobren/one\t4\t7\t0",
      "@2\t%2\t0\t0\t80\t24\t1\t/Users/bobren/two\t1\t2\t0",
      "%end 2 0",
      "",
    ].join("\n")
  );
  await Promise.resolve();
  await Promise.resolve();
  await vi.runOnlyPendingTimersAsync();
  routeTmuxTransportOutput(
    transportTerminalId,
    [
      "%begin 3 0",
      "",
      "%end 3 0",
      "",
    ].join("\n")
  );
  await Promise.resolve();
  await Promise.resolve();
  await vi.runOnlyPendingTimersAsync();
  routeTmuxTransportOutput(
    transportTerminalId,
    [
      "%begin 4 0",
      "",
      "%end 4 0",
      "",
    ].join("\n")
  );
  await Promise.resolve();
  await Promise.resolve();
}

async function hydrateSplitWindow(transportTerminalId: string) {
  routeTmuxTransportOutput(transportTerminalId, TMUX_CONTROL_START);
  await vi.runOnlyPendingTimersAsync();
  await vi.runOnlyPendingTimersAsync();

  routeTmuxTransportOutput(
    transportTerminalId,
    [
      "%begin 1 0",
      "@1\thappy\t1\t*",
      "%end 1 0",
      "%begin 2 0",
      "@1\t%1\t0\t0\t40\t24\t1\t/Users/bobren/left\t4\t7\t0\t0",
      "@1\t%2\t40\t0\t40\t24\t0\t/Users/bobren/right\t1\t2\t0\t0",
      "%end 2 0",
      "",
    ].join("\n")
  );
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await vi.runOnlyPendingTimersAsync();
  routeTmuxTransportOutput(
    transportTerminalId,
    [
      "%begin 3 0",
      "left screen",
      "%end 3 0",
      "",
    ].join("\n")
  );
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await vi.runOnlyPendingTimersAsync();
  routeTmuxTransportOutput(
    transportTerminalId,
    [
      "%begin 4 0",
      "right screen",
      "%end 4 0",
      "",
    ].join("\n")
  );
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function hydrateThreeWindows(transportTerminalId: string) {
  routeTmuxTransportOutput(transportTerminalId, TMUX_CONTROL_START);
  await vi.runOnlyPendingTimersAsync();
  await vi.runOnlyPendingTimersAsync();

  routeTmuxTransportOutput(
    transportTerminalId,
    [
      "%begin 1 0",
      "@1\tone\t1\t*",
      "@2\ttwo\t0\t-",
      "@3\tthree\t0\t-",
      "%end 1 0",
      "%begin 2 0",
      "@1\t%1\t0\t0\t80\t24\t1\t/Users/bobren/one\t4\t7\t0",
      "@2\t%2\t0\t0\t80\t24\t1\t/Users/bobren/two\t1\t2\t0",
      "@3\t%3\t0\t0\t80\t24\t1\t/Users/bobren/three\t0\t0\t0",
      "%end 2 0",
      "",
    ].join("\n")
  );
  await Promise.resolve();
  await Promise.resolve();

  for (const commandId of [3, 4, 5]) {
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        `%begin ${commandId} 0`,
        "",
        `%end ${commandId} 0`,
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
  }
}

/**
 * Two windows on a server that reports a durable identity, which is what a
 * real `list-windows` does. Tombstones are keyed on that identity, so a
 * fixture without one cannot exercise them.
 */
async function hydrateTwoIdentifiedWindows(transportTerminalId: string) {
  const identity = "host\t/tmp/tmux-501/default\t$0\t1786482454";
  routeTmuxTransportOutput(transportTerminalId, TMUX_CONTROL_START);
  await vi.runOnlyPendingTimersAsync();
  await vi.runOnlyPendingTimersAsync();

  routeTmuxTransportOutput(
    transportTerminalId,
    [
      "%begin 1 0",
      `@1\tone\t1\t*\t${identity}`,
      `@2\ttwo\t0\t-\t${identity}`,
      "%end 1 0",
      "%begin 2 0",
      "@1\t%1\t0\t0\t80\t24\t1\t/Users/bobren/one\t4\t7\t0",
      "@2\t%2\t0\t0\t80\t24\t1\t/Users/bobren/two\t1\t2\t0",
      "%end 2 0",
      "",
    ].join("\n")
  );
  await Promise.resolve();
  await Promise.resolve();

  // Answer the initial pane captures, so no command is left pending to
  // swallow a later refresh's reply.
  for (const commandId of [3, 4, 5]) {
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        `%begin ${commandId} 0`,
        "",
        `%end ${commandId} 0`,
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
  }
}

/**
 * Answer the commands a refresh leaves pending, such as the pane captures it
 * schedules. Without this the refresh never finishes, and a later reply is
 * matched to the wrong command.
 */
async function answerPendingTmuxCommands(
  transportTerminalId: string,
  commandIds: readonly number[]
) {
  for (const commandId of commandIds) {
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        `%begin ${commandId} 0`,
        "",
        `%end ${commandId} 0`,
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
  }
}

/** Terminal ids the sidebar would actually render, in order. */
function getSidebarTerminalIds(): string[] {
  const { projects, projectOrder, nodes } = useProjectStore.getState();
  const ids: string[] = [];
  for (const projectId of projectOrder.length > 0 ? projectOrder : Object.keys(projects)) {
    const root = nodes[projects[projectId]?.rootGroupId ?? ""];
    for (const childId of root?.children ?? []) {
      const child = nodes[childId];
      if (child?.type === "terminal" && child.terminalId && !child.hidden) {
        ids.push(child.terminalId);
      }
    }
  }
  return ids;
}

function getProjectedWindowIds(): string[] {
  return Object.values(useTerminalStore.getState().sessions)
    .filter((session) => session.backendKind === "tmux-window")
    .map((session) => session.tmuxWindowId ?? "")
    .sort();
}

function getHydratedTmuxIds() {
  const sessions = useTerminalStore.getState().sessions;
  const windowEntry = Object.entries(sessions).find(([, session]) => session.backendKind === "tmux-window");
  const paneEntry = Object.entries(sessions).find(([, session]) => session.backendKind === "tmux-pane");
  expect(windowEntry).toBeDefined();
  expect(paneEntry).toBeDefined();
  return {
    windowTerminalId: windowEntry![0],
    paneTerminalId: paneEntry![0],
  };
}

function getWindowTerminalIdByWindowId(windowId: string): string {
  const entry = Object.entries(useTerminalStore.getState().sessions).find(
    ([, session]) => session.backendKind === "tmux-window" && session.tmuxWindowId === windowId
  );
  expect(entry).toBeDefined();
  return entry![0];
}

function getPaneTerminalIdByPaneId(paneId: string): string {
  const entry = Object.entries(useTerminalStore.getState().sessions).find(
    ([, session]) => session.backendKind === "tmux-pane" && session.tmuxPaneId === paneId
  );
  expect(entry).toBeDefined();
  return entry![0];
}

function getNodeIdForTerminalId(terminalId: string): string {
  const entry = Object.entries(useProjectStore.getState().nodes).find(
    ([, node]) => node.type === "terminal" && node.terminalId === terminalId
  );
  expect(entry).toBeDefined();
  return entry![0];
}

function completeTmuxCommand(transportTerminalId: string, commandId: number) {
  routeTmuxTransportOutput(
    transportTerminalId,
    [
      `%begin ${commandId} 0`,
      `%end ${commandId} 0`,
      "",
    ].join("\n")
  );
}

function completeTmuxCommandWithLines(
  transportTerminalId: string,
  commandId: number,
  lines: readonly string[]
) {
  routeTmuxTransportOutput(
    transportTerminalId,
    [
      `%begin ${commandId} 0`,
      ...lines,
      `%end ${commandId} 0`,
      "",
    ].join("\n")
  );
}

/**
 * Answer a pipelined cursor+capture pair. Both are queued in the same tmux
 * command drain — the cursor first — so their replies come back in that order.
 */
/** Let a capture's continuation chain run to completion. */
async function flushMicrotasks(times = 12) {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
  }
}

function completeTmuxCaptureWithCursor(
  transportTerminalId: string,
  cursorCommandId: number,
  captureLines: readonly string[],
  cursor = "4\t7"
) {
  completeTmuxCommandWithLines(transportTerminalId, cursorCommandId, [cursor]);
  completeTmuxCommandWithLines(transportTerminalId, cursorCommandId + 1, captureLines);
}

/**
 * Complete a command and have pane output land immediately after its %end, in
 * the same transport chunk. tmux control mode is one ordered stream, so this
 * is what a genuine race looks like: the output is applied before the awaiting
 * capture continuation resumes, and the capture cannot contain it. Output
 * delivered *before* the %end is by definition already inside the capture.
 */
function completeTmuxCommandWithRacedOutput(
  transportTerminalId: string,
  commandId: number,
  lines: readonly string[],
  racedOutput: string
) {
  routeTmuxTransportOutput(
    transportTerminalId,
    [
      `%begin ${commandId} 0`,
      ...lines,
      `%end ${commandId} 0`,
      racedOutput,
      "",
    ].join("\n")
  );
}

function getWrittenTmuxCommands(): string[] {
  return (writeTerminalMock.mock.calls as unknown as [string, string][]).map(
    ([, command]) => command
  );
}

function getWrittenTmuxCommand(index: number): string {
  const call = writeTerminalMock.mock.calls[index] as unknown as [string, string] | undefined;
  expect(call).toBeDefined();
  return call![1];
}

async function settleFrontendLayoutTimers() {
  await Promise.resolve();
  await Promise.resolve();
  await vi.runOnlyPendingTimersAsync();
  await vi.runOnlyPendingTimersAsync();
  await Promise.resolve();
  await Promise.resolve();
}

describe("tmuxControl", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    writeTerminalMock.mockClear();
    focusTerminalInstanceMock.mockClear();
    getTerminalCellSizeMock.mockReset();
    getTerminalCellSizeMock.mockReturnValue({ width: 8, height: 16 });
    getTerminalViewportSizeMock.mockReset();
    getTerminalViewportSizeMock.mockReturnValue({ width: 640, height: 384 });
    queueTerminalOutputMock.mockReset();
    queueTerminalOutputMock.mockReturnValue(true);
    syncTerminalFrontendSizeMock.mockReset();
    ensureTerminalOutputChannelMock.mockReset();
    getTerminalForegroundArgvMock.mockReset();
    getTerminalForegroundArgvMock.mockResolvedValue(null);
    readTerminalScrollbackTextMock.mockReset();
    readTerminalScrollbackTextMock.mockReturnValue("");
    clearStatusResizeSuppressionsForTests();
    resetTmuxRuntime();
    resetTmuxReconnectForTests();
    // Closed tabs are remembered in localStorage, so they outlive a test.
    window.localStorage.clear();
  });

  afterEach(() => {
    resetTmuxReconnectForTests();
    vi.useRealTimers();
    clearStatusResizeSuppressionsForTests();
    resetTmuxRuntime();
  });

  it("re-attaches the transport output channel after a reload, session or not", async () => {
    const transportTerminalId = "transport-resume";
    seedTransportTerminal(transportTerminalId);
    useTerminalStore.setState({
      sessions: {
        [transportTerminalId]: makeTerminalSession(transportTerminalId, {
          backendKind: "tmux-transport",
        }),
      },
      activeTerminalId: transportTerminalId,
    });

    // Nothing known yet: attach the channel and nudge tmux into answering.
    resumeLiveControlSessions(new Set([transportTerminalId]));
    expect(ensureTerminalOutputChannelMock).toHaveBeenCalledWith(transportTerminalId);
    expect(getWrittenTmuxCommand(0)).toContain("list-sessions");

    await hydrateSingleWindow(transportTerminalId, { captureInitialContent: false });
    ensureTerminalOutputChannelMock.mockReset();
    writeTerminalMock.mockClear();

    // A session recovered from the store still has no output channel: the
    // transport tab is never mounted once tmux windows own the tabs. Skipping
    // the attach here left the pane blank with input that appeared to work.
    resumeLiveControlSessions(new Set([transportTerminalId]));
    expect(ensureTerminalOutputChannelMock).toHaveBeenCalledWith(transportTerminalId);
    // The session is already latched, so it must not be nudged a second time.
    expect(writeTerminalMock).not.toHaveBeenCalled();
  });

  it("pastes tmux pane input through a bracket-aware tmux paste buffer", async () => {
    const transportTerminalId = "transport-paste";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId, { captureInitialContent: false });
    const { paneTerminalId } = getHydratedTmuxIds();
    writeTerminalMock.mockClear();

    const pastePromise = sendPasteToTmuxTerminal(paneTerminalId, "one\r\ntwo");
    await Promise.resolve();

    expect(writeTerminalMock).toHaveBeenCalledTimes(1);
    const setBufferCommand = getWrittenTmuxCommand(0);
    const bufferName = /set-buffer -b (\S+) /.exec(setBufferCommand)?.[1];
    expect(bufferName).toMatch(/^dispatcher-paste-/);
    expect(setBufferCommand).toContain('"one\\ntwo"');

    completeTmuxCommand(transportTerminalId, 10);
    await Promise.resolve();
    await Promise.resolve();

    expect(writeTerminalMock).toHaveBeenCalledTimes(2);
    expect(getWrittenTmuxCommand(1)).toBe(
      `paste-buffer -p -d -b ${bufferName} -t %1\n`
    );

    completeTmuxCommand(transportTerminalId, 11);
    await expect(pastePromise).resolves.toBe(true);
  });

  it("gives up on a paste tmux never answers, with nothing else queued behind it", async () => {
    // The stall check used to run only when a new command was queued. A paste
    // holds its pane's typing until its own reply comes back, so nothing new
    // was queued: one sat on "Preparing paste" for a minute and a half.
    const transportTerminalId = "transport-paste-stall";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId, { captureInitialContent: false });
    const { paneTerminalId } = getHydratedTmuxIds();
    writeTerminalMock.mockClear();

    const pastePromise = sendPasteToTmuxTerminal(paneTerminalId, "one\r\ntwo");
    const settled = vi.fn();
    pastePromise.catch(() => {}).finally(settled);

    await vi.advanceTimersByTimeAsync(TMUX_CONTROL_STALL_MS - 1_000);
    expect(settled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pastePromise).rejects.toThrow();
    expect(getWrittenTmuxCommands().some((command) => command.startsWith("paste-buffer"))).toBe(false);
  });

  it("lets typing through once a waiting paste is cancelled", async () => {
    const transportTerminalId = "transport-paste-cancel";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId, { captureInitialContent: false });
    const { paneTerminalId } = getHydratedTmuxIds();
    writeTerminalMock.mockClear();

    const canceller = new AbortController();
    const pastePromise = sendPasteToTmuxTerminal(paneTerminalId, "one\r\ntwo", {
      signal: canceller.signal,
    });
    await Promise.resolve();
    expect(getWrittenTmuxCommand(0)).toMatch(/^set-buffer /);

    // Typed while the paste waits: held behind it.
    const inputPromise = sendInputToTmuxTerminal(paneTerminalId, "x");
    await vi.advanceTimersByTimeAsync(0);
    expect(getWrittenTmuxCommands()).toHaveLength(1);

    canceller.abort();
    await expect(pastePromise).rejects.toBeInstanceOf(TmuxPasteCancelledError);
    await vi.advanceTimersByTimeAsync(0);

    const commands = getWrittenTmuxCommands();
    expect(commands).toHaveLength(2);
    expect(commands[1]).toBe("send-keys -t %1 -H 78\n");

    // The set-buffer's late reply is still its own, not the keystroke's.
    const inputSettled = vi.fn();
    void inputPromise.finally(inputSettled);
    completeTmuxCommand(transportTerminalId, 10);
    await flushMicrotasks();
    expect(inputSettled).not.toHaveBeenCalled();

    completeTmuxCommand(transportTerminalId, 11);
    await flushMicrotasks();
    expect(inputSettled).toHaveBeenCalled();
    expect(getWrittenTmuxCommands().some((command) => command.startsWith("paste-buffer"))).toBe(false);
  });

  it("keeps one input's chunks together when another follows immediately", async () => {
    // A composed message and the Enter that submits it arrive as two separate
    // inputs. send-keys is chunked, and the old code awaited each chunk's
    // reply, so the Enter was written between two chunks: the phone's compose
    // sheet submitted the first 64 bytes and left the rest in the prompt.
    const transportTerminalId = "transport-input-ordering";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId, { captureInitialContent: false });
    const { paneTerminalId } = getHydratedTmuxIds();
    writeTerminalMock.mockClear();

    void sendInputToTmuxTerminal(paneTerminalId, "x".repeat(200));
    void sendInputToTmuxTerminal(paneTerminalId, "\r");
    await Promise.resolve();

    const commands = getWrittenTmuxCommands();
    expect(commands).toHaveLength(5);
    expect(commands.slice(0, 4).every((command) => command.includes("78 78"))).toBe(true);
    expect(commands[4]).toBe("send-keys -t %1 -H 0d\n");
  });

  it("holds an input back while a very long one is still going out", async () => {
    // Past a kilobyte the chunks cannot all go in one burst, so the write has
    // to pause for replies — and those pauses are exactly the gaps an Enter
    // used to be written into.
    const transportTerminalId = "transport-long-input-ordering";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId, { captureInitialContent: false });
    const { paneTerminalId } = getHydratedTmuxIds();
    writeTerminalMock.mockClear();

    void sendInputToTmuxTerminal(paneTerminalId, "x".repeat(2_000));
    void sendInputToTmuxTerminal(paneTerminalId, "\r");
    await vi.advanceTimersByTimeAsync(0);

    // The first burst only: 16 chunks, and no Enter behind them.
    expect(getWrittenTmuxCommands()).toHaveLength(16);

    // Answer the first burst; the second is written, and still nothing else.
    for (let commandId = 10; commandId < 26; commandId += 1) {
      completeTmuxCommand(transportTerminalId, commandId);
    }
    await vi.advanceTimersByTimeAsync(0);
    // ceil(2000 / 64) = 32 chunks.
    expect(getWrittenTmuxCommands()).toHaveLength(32);

    for (let commandId = 26; commandId < 42; commandId += 1) {
      completeTmuxCommand(transportTerminalId, commandId);
    }
    await vi.advanceTimersByTimeAsync(0);

    const commands = getWrittenTmuxCommands();
    expect(commands).toHaveLength(33);
    expect(commands[32]).toBe("send-keys -t %1 -H 0d\n");
  });

  it("holds an input back until a paste in flight has finished", async () => {
    // Same failure through the other route: a bracketed paste is a run of
    // set-buffer commands and then paste-buffer, and an Enter written in the
    // middle submits an empty prompt before the text arrives.
    const transportTerminalId = "transport-paste-ordering";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId, { captureInitialContent: false });
    const { paneTerminalId } = getHydratedTmuxIds();
    writeTerminalMock.mockClear();

    const pastePromise = sendPasteToTmuxTerminal(
      paneTerminalId,
      `${"a".repeat(8_000)}${"b".repeat(8_000)}`
    );
    await vi.advanceTimersByTimeAsync(0);
    void sendInputToTmuxTerminal(paneTerminalId, "\r");
    await vi.advanceTimersByTimeAsync(0);

    // Only the paste's first buffer so far. The Enter is waiting.
    expect(getWrittenTmuxCommands()).toHaveLength(1);

    completeTmuxCommand(transportTerminalId, 10);
    await vi.advanceTimersByTimeAsync(0);
    completeTmuxCommand(transportTerminalId, 11);
    await vi.advanceTimersByTimeAsync(0);
    expect(getWrittenTmuxCommands()[2]).toContain("paste-buffer");
    expect(getWrittenTmuxCommands()).toHaveLength(3);

    completeTmuxCommand(transportTerminalId, 12);
    await expect(pastePromise).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(getWrittenTmuxCommands()[3]).toBe("send-keys -t %1 -H 0d\n");
  });

  it("reports progress while loading tmux paste buffers", async () => {
    const transportTerminalId = "transport-paste-progress";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId, { captureInitialContent: false });
    const { paneTerminalId } = getHydratedTmuxIds();
    writeTerminalMock.mockClear();

    const onProgress = vi.fn();
    const pastePromise = sendPasteToTmuxTerminal(
      paneTerminalId,
      `${"a".repeat(8_000)}${"b".repeat(8_000)}`,
      { onProgress }
    );
    await Promise.resolve();

    expect(onProgress).toHaveBeenLastCalledWith({
      phase: "preparing",
      completedChunks: 0,
      totalChunks: 2,
      totalBytes: 16_000,
    });
    expect(writeTerminalMock).toHaveBeenCalledTimes(1);

    completeTmuxCommand(transportTerminalId, 10);
    await Promise.resolve();
    await Promise.resolve();
    expect(onProgress).toHaveBeenLastCalledWith({
      phase: "buffering",
      completedChunks: 1,
      totalChunks: 2,
      totalBytes: 16_000,
    });
    expect(writeTerminalMock).toHaveBeenCalledTimes(2);

    completeTmuxCommand(transportTerminalId, 11);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(onProgress).toHaveBeenLastCalledWith({
      phase: "pasting",
      completedChunks: 2,
      totalChunks: 2,
      totalBytes: 16_000,
    });
    expect(writeTerminalMock).toHaveBeenCalledTimes(3);

    completeTmuxCommand(transportTerminalId, 12);
    await expect(pastePromise).resolves.toBe(true);
  });

  it("terminates tmux set-buffer options before paste text chunks", async () => {
    const transportTerminalId = "transport-paste-leading-dash-chunk";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId, { captureInitialContent: false });
    const { paneTerminalId } = getHydratedTmuxIds();
    writeTerminalMock.mockClear();

    const pastePromise = sendPasteToTmuxTerminal(
      paneTerminalId,
      `${"a".repeat(8_000)}-05-17T16:07:16.033-07:00`
    );
    await Promise.resolve();

    const firstSetBufferCommand = getWrittenTmuxCommand(0);
    const bufferName = /set-buffer -b (\S+) -- /.exec(firstSetBufferCommand)?.[1];
    expect(bufferName).toMatch(/^dispatcher-paste-/);
    expect(firstSetBufferCommand).toContain(`set-buffer -b ${bufferName} -- "`);

    completeTmuxCommand(transportTerminalId, 10);
    await Promise.resolve();
    await Promise.resolve();

    expect(getWrittenTmuxCommand(1)).toContain(
      `set-buffer -a -b ${bufferName} -- "-05-17T16:07:16.033-07:00"`
    );

    completeTmuxCommand(transportTerminalId, 11);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(getWrittenTmuxCommand(2)).toBe(
      `paste-buffer -p -d -b ${bufferName} -t %1\n`
    );

    completeTmuxCommand(transportTerminalId, 12);
    await expect(pastePromise).resolves.toBe(true);
  });

  it("routes complete bracketed paste input through the tmux paste path", async () => {
    const transportTerminalId = "transport-bracketed-paste";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId, { captureInitialContent: false });
    const { paneTerminalId } = getHydratedTmuxIds();
    writeTerminalMock.mockClear();

    const pastePromise = sendInputToTmuxTerminal(
      paneTerminalId,
      "\u001b[200~alpha\rbravo\u001b[201~"
    );
    await Promise.resolve();

    expect(writeTerminalMock).toHaveBeenCalledTimes(1);
    expect(getWrittenTmuxCommand(0)).toContain("set-buffer -b dispatcher-paste-");
    expect(getWrittenTmuxCommand(0)).toContain('"alpha\\nbravo"');
    expect(getWrittenTmuxCommand(0)).not.toContain("send-keys");

    completeTmuxCommand(transportTerminalId, 20);
    await Promise.resolve();
    await Promise.resolve();
    completeTmuxCommand(transportTerminalId, 21);

    await expect(pastePromise).resolves.toBe(true);
  });

  it("clears tmux pane history for Cmd+K", async () => {
    const transportTerminalId = "transport-clear-history";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();
    writeTerminalMock.mockClear();

    const clearPromise = clearTmuxTerminal(paneTerminalId);
    await Promise.resolve();
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "clear-history -t %1\n"
    );

    completeTmuxCommand(transportTerminalId, 30);
    await Promise.resolve();
    await Promise.resolve();
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "send-keys -t %1 C-l\n"
    );

    completeTmuxCommand(transportTerminalId, 31);
    await expect(clearPromise).resolves.toBe(true);
    await expect(clearTmuxTerminal("not-tmux")).resolves.toBe(false);
  });

  it("does not let an in-flight tmux history capture repaint Cmd+K-cleared scrollback", async () => {
    const transportTerminalId = "transport-clear-skips-stale-capture";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();

    routeTmuxTransportOutput(transportTerminalId, "%layout-change @1\n");
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 4 0",
        "@1\thappy\t1\t*",
        "%end 4 0",
        "%begin 5 0",
        "@1\t%1\t0\t0\t80\t24\t1\t/Users/bobren\t4\t7\t0\t88",
        "%end 5 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();
    handleTmuxTerminalFocus(paneTerminalId);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 6 0",
        "%end 6 0",
        "%begin 7 0",
        "current viewport",
        "%end 7 0",
        "%begin 8 0",
        "%end 8 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(300);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -S -88 -t %1\n"
    );

    const clearPromise = clearTmuxTerminal(paneTerminalId);
    await Promise.resolve();

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 6 0",
        "%end 6 0",
        "%begin 7 0",
        "old history that should stay cleared",
        "old current row",
        "%end 7 0",
        "%begin 8 0",
        "%end 8 0",
        "%begin 9 0",
        "%end 9 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(queueTerminalOutputMock).not.toHaveBeenCalledWith(
      paneTerminalId,
      expect.stringContaining("old history that should stay cleared"),
      expect.anything()
    );

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 10 0",
        "%end 10 0",
        "",
      ].join("\n")
    );
    await expect(clearPromise).resolves.toBe(true);
  });

  it("keeps hydrated tmux windows as disconnected placeholders when control mode exits", async () => {
    const transportTerminalId = "transport-detach";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { windowTerminalId, paneTerminalId } = getHydratedTmuxIds();
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);

    routeTmuxTransportOutput(transportTerminalId, "%exit\n");

    const terminalState = useTerminalStore.getState();
    const projectState = useProjectStore.getState();
    expect(terminalState.sessions[windowTerminalId]).toMatchObject({
      backendKind: "tmux-window",
      tmuxControlSessionId: undefined,
      tmuxWindowId: "@1",
      tmuxPaneId: undefined,
      title: "happy",
    });
    expect(terminalState.sessions[paneTerminalId]).toMatchObject({
      backendKind: "tmux-pane",
      tmuxControlSessionId: undefined,
      tmuxWindowId: "@1",
      tmuxPaneId: "%1",
      cwd: "/Users/bobren",
    });
    expect(useLayoutStore.getState().layouts[windowTerminalId]).toBeDefined();
    expect(Object.values(projectState.nodes).some((node) => node.terminalId === windowTerminalId)).toBe(true);
    expect(projectState.nodes["transport-node"].hidden).toBe(false);
    expect(terminalState.sessions[transportTerminalId]).toMatchObject({
      backendKind: "local",
      tmuxControlSessionId: undefined,
    });
    expect(terminalState.activeTerminalId).toBe(transportTerminalId);
  });

  it("routes ordinary tmux pane output as activity", async () => {
    const transportTerminalId = "transport-pane-output";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 real output\n");

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      "real output"
    );
  });

  it("routes tmux extended-output notifications as pane output", async () => {
    const transportTerminalId = "transport-extended-pane-output";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%extended-output %1 42 future : extended output\n");

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      "extended output"
    );
  });

  it("hears what a pane's program says it is doing", async () => {
    const transportTerminalId = "transport-program-status";
    seedTransportTerminal(transportTerminalId);
    resetProgramStatusForTests();

    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();
    queueTerminalOutputMock.mockClear();
    expect(getProgramStatus(paneTerminalId)).toBeNull();

    // Claude Code, as tmux escapes it onto the control stream.
    routeTmuxTransportOutput(
      transportTerminalId,
      "%output %1 \\033]7501;state=working:app=claude-code\\007thinking\n"
    );
    expect(getProgramStatus(paneTerminalId)).toMatchObject({
      state: "working",
      app: "claude-code",
    });
    // The pane's terminal still gets every byte; an unknown OSC draws nothing.
    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      "\u001b]7501;state=working:app=claude-code\u0007thinking"
    );

    routeTmuxTransportOutput(
      transportTerminalId,
      "%output %1 \\033]7501;state=done:app=claude-code\\007\n"
    );
    expect(getProgramStatus(paneTerminalId)).toMatchObject({ state: "done" });

    routeTmuxTransportOutput(transportTerminalId, "%output %1 \\033]7501;state=clear\\007\n");
    expect(getProgramStatus(paneTerminalId)).toBeNull();
  });

  it("leaves the question a pane's program asks first to the server", async () => {
    const transportTerminalId = "transport-program-status-probe";
    seedTransportTerminal(transportTerminalId);
    resetProgramStatusForTests();

    await hydrateSingleWindow(transportTerminalId);
    writeTerminalMock.mockClear();

    // "Do you speak this?", then device attributes. The server has already
    // answered the second, so an answer to the first from here would arrive
    // after the program stopped listening, as typing.
    routeTmuxTransportOutput(
      transportTerminalId,
      "%output %1 \\033]7501;?\\007\\033[c\n"
    );
    await Promise.resolve();

    expect(getWrittenTmuxCommands().filter((command) => command.includes("7501"))).toEqual([]);
  });

  it("takes what the server remembers of a pane's program on attach", async () => {
    const transportTerminalId = "transport-program-status-snapshot";
    seedTransportTerminal(transportTerminalId);
    resetProgramStatusForTests();

    routeTmuxTransportOutput(transportTerminalId, TMUX_CONTROL_START);
    await vi.runOnlyPendingTimersAsync();
    await vi.runOnlyPendingTimersAsync();
    // The agent finished before anyone attached: its reports went past
    // unheard, and smux kept the last of them.
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 1 0",
        "@1\thappy\t1\t*",
        "%end 1 0",
        "%begin 2 0",
        "@1\t%1\t0\t0\t80\t24\t1\t/Users/bobren\t4\t7\t0\t0\tstate=done:app=codex",
        "%end 2 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      ["%begin 3 0", "initial screen", "%end 3 0", ""].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();

    const { paneTerminalId } = getHydratedTmuxIds();
    expect(getProgramStatus(paneTerminalId)).toMatchObject({
      state: "done",
      app: "codex",
      // Already like that when the app arrived: its state, not news.
      newsAt: 0,
    });
  });

  it("syncs alternate screen mode before replaying hidden TUI pane content", async () => {
    const transportTerminalId = "transport-hidden-alternate-screen";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        other: makeTerminalSession("other"),
      },
      activeTerminalId: "other",
    }));
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 \\033[?1049h\\033[HClaude\n");
    queueTerminalOutputMock.mockClear();
    handleTmuxTerminalFocus(paneTerminalId);

    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 4 0",
        "%end 4 0",
        "%begin 5 0",
        "4\t7",
        "%end 5 0",
        "%begin 6 0",
        "Claude screen",
        "%end 6 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      'display-message -p -t %1 "#{cursor_x}\\t#{cursor_y}\\t#{history_size}\\t#{pane_height}"\n'
    );

    completeTmuxCommand(transportTerminalId, 7);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      "\u001b[?1049h\u001b[0m\u001b[?7l\u001b[H\u001b[2JClaude screen\u001b[?7h\u001b[0m\u001b[8;5H",
      { recordActivity: false, replaceBufferedOutput: true }
    );
  });

  it("does not record tmux focus sync output as pane activity", async () => {
    const transportTerminalId = "transport-focus-output";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();
    queueTerminalOutputMock.mockClear();

    handleTmuxTerminalFocus(paneTerminalId);
    routeTmuxTransportOutput(transportTerminalId, "%output %1 focus redraw\n");

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      "focus redraw",
      { recordActivity: false }
    );
  });

  it("does not apply a visible redraw capture after newer pane output arrives", async () => {
    const transportTerminalId = "transport-raced-visible-redraw";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    handleTmuxTerminalFocus(paneTerminalId);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 4 0",
        "%end 4 0",
        "%begin 5 0",
        "stale captured screen",
        "%end 5 0",
        // After the capture's %end, so the capture cannot contain it.
        "%output %1 live update",
        "%begin 6 0",
        "%end 6 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    // Answer the cursor query the replay would need, so that the raced-output
    // check is the only thing standing between the capture and the screen.
    completeTmuxCommandWithLines(transportTerminalId, 7, ["4\t7"]);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      "live update",
      { recordActivity: false }
    );
    expect(queueTerminalOutputMock).not.toHaveBeenCalledWith(
      paneTerminalId,
      expect.stringContaining("stale captured screen"),
      expect.anything()
    );

    // The repair is still owed. A focus-viewport redraw used to drop its retry
    // on a race, stranding the pane on whatever partial frame it had; the pane
    // keeps emitting, so the quiet-output wait must not defer it forever
    // either.
    writeTerminalMock.mockClear();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );
  });

  it("applies a visible redraw capture holding output that arrived before its reply", async () => {
    const transportTerminalId = "transport-fresh-visible-redraw";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 \\033[31;2H\\033[Kfirst tui frame\n");
    await vi.advanceTimersByTimeAsync(1_200);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );

    // The %output lands before the capture's %end, so tmux had already applied
    // it to the pane grid when capture-pane ran and the capture contains it.
    // Treating that as a race is what used to strand busy panes: a TUI with a
    // spinner emits on every capture round trip, so the repair never landed.
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%output %1 \\033[31;2H\\033[Kconcurrent tui frame",
        "%begin 4 0",
        "4\t7",
        "%end 4 0",
        "%begin 5 0",
        "authoritative frame",
        "%end 5 0",
        "",
      ].join("\n")
    );
    await flushMicrotasks();

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      expect.stringContaining("authoritative frame"),
      expect.anything()
    );
  });

  it("repairs a pane that never goes quiet instead of waiting for silence forever", async () => {
    const transportTerminalId = "transport-never-quiet-redraw";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 \\033[31;2H\\033[Kfirst tui frame\n");
    await vi.advanceTimersByTimeAsync(1_200);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );

    completeTmuxCommandWithRacedOutput(
      transportTerminalId,
      4,
      ["stale authoritative frame"],
      "%output %1 \\033[31;2H\\033[Kraced tui frame"
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // A spinner keeps the pane emitting faster than the quiet window, so the
    // retry must stop holding out for silence and repair anyway.
    writeTerminalMock.mockClear();
    for (let frame = 0; frame < 12; frame += 1) {
      await vi.advanceTimersByTimeAsync(500);
      routeTmuxTransportOutput(
        transportTerminalId,
        `%output %1 \\033[31;2H\\033[Kspinner frame ${frame}\n`
      );
    }

    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );
  });

  it("puts the cursor query in flight with the capture, not after it", async () => {
    // Both have to be queued before either reply is read. Asking for the
    // cursor only once the capture has come back leaves a whole round trip in
    // between, and output landing in it makes the capture stale — which on a
    // pane that never stops emitting is every attempt, so the repair can never
    // complete. tmux runs queued commands back to back without flushing pane
    // output between them, so pipelining them keeps both replies consistent.
    const transportTerminalId = "transport-pipelined-cursor-capture";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 \\033[31;2H\\033[Klive tui frame\n");
    await vi.advanceTimersByTimeAsync(1_200);

    // Nothing has been answered yet, so anything written by now was queued
    // without waiting on a reply.
    const inFlight = (writeTerminalMock.mock.calls as unknown as Array<[string, string]>)
      .filter(([id]) => id === transportTerminalId)
      .map(([, data]) => data);
    expect(inFlight).toContain('display-message -p -t %1 "#{cursor_x}\\t#{cursor_y}\\t#{history_size}\\t#{pane_height}"\n');
    expect(inFlight).toContain("capture-pane -p -e -C -t %1\n");
  });

  it("repairs cursor-addressed visible tmux output after it settles", async () => {
    const transportTerminalId = "transport-visible-redraw-repair";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 \\033[31;2H\\033[Klive tui frame\n");

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      "\u001b[31;2H\u001b[Klive tui frame"
    );
    expect(writeTerminalMock).not.toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );

    await vi.advanceTimersByTimeAsync(1_200);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );

    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      'display-message -p -t %1 "#{cursor_x}\\t#{cursor_y}\\t#{history_size}\\t#{pane_height}"\n'
    );
    completeTmuxCaptureWithCursor(transportTerminalId, 4, ["authoritative frame"]);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      "\u001b[0m\u001b[?7l\u001b[H\u001b[2Jauthoritative frame\u001b[?7h\u001b[0m\u001b[8;5H",
      { recordActivity: false, replaceBufferedOutput: true }
    );
  });

  it("does not schedule authoritative redraws for plain tmux output", async () => {
    const transportTerminalId = "transport-visible-redraw-plain-output";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    writeTerminalMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 plain output\n");
    await vi.advanceTimersByTimeAsync(500);

    expect(writeTerminalMock).not.toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );
  });

  it("retries settled visible redraws when pane output races the capture", async () => {
    const transportTerminalId = "transport-visible-redraw-retry";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 \\033[31;2H\\033[Kfirst tui frame\n");
    await vi.advanceTimersByTimeAsync(1_200);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );

    completeTmuxCommandWithRacedOutput(
      transportTerminalId,
      4,
      ["stale authoritative frame"],
      "%output %1 \\033[31;2H\\033[Knewer tui frame"
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(queueTerminalOutputMock).not.toHaveBeenCalledWith(
      paneTerminalId,
      expect.stringContaining("stale authoritative frame"),
      expect.anything()
    );

    writeTerminalMock.mockClear();
    await vi.advanceTimersByTimeAsync(1_200);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );
  });

  it("keeps retrying visible redraws instead of forcing a stale capture after repeated races", async () => {
    const transportTerminalId = "transport-visible-redraw-no-force-after-races";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 \\033[31;2H\\033[Kfirst tui frame\n");
    await vi.advanceTimersByTimeAsync(1_200);
    completeTmuxCommandWithRacedOutput(
      transportTerminalId,
      4,
      ["stale authoritative frame 1"],
      "%output %1 \\033[31;2H\\033[Ksecond tui frame"
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(queueTerminalOutputMock).not.toHaveBeenCalledWith(
      paneTerminalId,
      expect.stringContaining("stale authoritative frame 1"),
      expect.anything()
    );

    await vi.advanceTimersByTimeAsync(300);
    completeTmuxCommandWithRacedOutput(
      transportTerminalId,
      5,
      ["stale authoritative frame 2"],
      "%output %1 \\033[31;2H\\033[Kthird tui frame"
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(queueTerminalOutputMock).not.toHaveBeenCalledWith(
      paneTerminalId,
      expect.stringContaining("stale authoritative frame 2"),
      expect.anything()
    );

    await vi.advanceTimersByTimeAsync(300);
    completeTmuxCommandWithRacedOutput(
      transportTerminalId,
      6,
      ["still stale authoritative frame"],
      "%output %1 \\033[31;2H\\033[Kfourth tui frame"
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(queueTerminalOutputMock).not.toHaveBeenCalledWith(
      paneTerminalId,
      expect.stringContaining("still stale authoritative frame"),
      expect.anything()
    );
  });

  it("keeps retrying visible redraws instead of forcing a stale cursor-raced capture", async () => {
    const transportTerminalId = "transport-visible-redraw-no-force-after-cursor-races";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 \\033[31;2H\\033[Kfirst tui frame\n");
    await vi.advanceTimersByTimeAsync(1_200);
    completeTmuxCommandWithLines(transportTerminalId, 4, ["cursor-raced frame 1"]);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    routeTmuxTransportOutput(transportTerminalId, "%output %1 \\033[31;2H\\033[Ksecond tui frame\n");
    completeTmuxCommandWithLines(transportTerminalId, 5, ["4\t7"]);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(queueTerminalOutputMock).not.toHaveBeenCalledWith(
      paneTerminalId,
      expect.stringContaining("cursor-raced frame 1"),
      expect.anything()
    );

    await vi.advanceTimersByTimeAsync(300);
    completeTmuxCommandWithLines(transportTerminalId, 6, ["cursor-raced frame 2"]);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    routeTmuxTransportOutput(transportTerminalId, "%output %1 \\033[31;2H\\033[Kthird tui frame\n");
    completeTmuxCommandWithLines(transportTerminalId, 7, ["4\t7"]);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(queueTerminalOutputMock).not.toHaveBeenCalledWith(
      paneTerminalId,
      expect.stringContaining("cursor-raced frame 2"),
      expect.anything()
    );

    await vi.advanceTimersByTimeAsync(300);
    completeTmuxCommandWithLines(transportTerminalId, 8, ["still stale cursor-raced frame"]);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    routeTmuxTransportOutput(transportTerminalId, "%output %1 \\033[31;2H\\033[Kfourth tui frame\n");
    completeTmuxCommandWithLines(transportTerminalId, 9, ["4\t7"]);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(queueTerminalOutputMock).not.toHaveBeenCalledWith(
      paneTerminalId,
      expect.stringContaining("still stale cursor-raced frame"),
      expect.anything()
    );
  });

  it("does not replay a visible redraw captured before user input", async () => {
    const transportTerminalId = "transport-visible-redraw-user-input";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 \\033[31;2H\\033[Klive tui frame\n");
    await vi.advanceTimersByTimeAsync(1_200);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );

    const inputPromise = sendInputToTmuxTerminal(paneTerminalId, "vim ~/.bash_profile\r");
    completeTmuxCaptureWithCursor(transportTerminalId, 4, ["shell frame before vim"]);
    await flushMicrotasks();

    expect(queueTerminalOutputMock).not.toHaveBeenCalledWith(
      paneTerminalId,
      expect.stringContaining("shell frame before vim"),
      expect.anything()
    );
    completeTmuxCommandWithLines(transportTerminalId, 6, []);
    await expect(inputPromise).resolves.toBe(true);
  });

  /**
   * A tab that is not showing, running a full-screen program: its output is
   * thrown away while it is hidden, so what it shows when it is switched to is
   * whatever the capture taken at that moment brings back.
   */
  async function hydrateHiddenFullScreenPane(transportTerminalId: string) {
    seedTransportTerminal(transportTerminalId);
    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        other: makeTerminalSession("other"),
      },
      activeTerminalId: "other",
    }));
    // Alternate screen, and asking to be told about focus -- as Codex does.
    routeTmuxTransportOutput(
      transportTerminalId,
      "%output %1 \\033[?1049h\\033[?1004h\\033[Hworking 21s\n"
    );
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();
    answeredCommands = 0;
    return paneTerminalId;
  }

  let answeredCommands = 0;

  /**
   * Reply, in the order they were written, to every command sent since the
   * last call: a capture with `screen`, the cursor question with a position,
   * anything else with an empty success.
   */
  async function answerWrittenCommands(transportTerminalId: string, screen: string) {
    const commands = getWrittenTmuxCommands();
    while (answeredCommands < commands.length) {
      const command = commands[answeredCommands];
      answeredCommands += 1;
      const lines = command.startsWith("capture-pane ")
        ? [screen]
        : command.startsWith("display-message ")
          ? ["4\t7\t0\t24"]
          : [];
      completeTmuxCommandWithLines(transportTerminalId, 100 + answeredCommands, lines);
    }
    await flushMicrotasks();
  }

  function countCaptures(): number {
    return getWrittenTmuxCommands().filter(
      (command) => command === "capture-pane -p -e -C -t %1\n"
    ).length;
  }

  function paintedFrames(paneTerminalId: string): string[] {
    return (queueTerminalOutputMock.mock.calls as unknown as [string, string][])
      .filter(([terminalId, output]) => terminalId === paneTerminalId && output.includes("\u001b[2J"))
      .map(([, output]) => output);
  }

  it("shows a full-screen tab's current screen when the terminal reports focus on the way in", async () => {
    const transportTerminalId = "transport-focus-report-during-focus-capture";
    const paneTerminalId = await hydrateHiddenFullScreenPane(transportTerminalId);

    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    handleTmuxTerminalFocus(paneTerminalId);
    expect(countCaptures()).toBe(1);

    // xterm tells the program it has focus, by itself, before the capture is
    // back. Nobody typed.
    const report = sendInputToTmuxTerminal(paneTerminalId, "\u001b[I");
    await answerWrittenCommands(transportTerminalId, "working 49s");
    await expect(report).resolves.toBe(true);

    expect(paintedFrames(paneTerminalId)).toEqual([
      expect.stringContaining("working 49s"),
    ]);
  });

  it("asks again for a full-screen tab's screen when typing made the first capture stale", async () => {
    const transportTerminalId = "transport-typing-during-focus-capture";
    const paneTerminalId = await hydrateHiddenFullScreenPane(transportTerminalId);

    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    handleTmuxTerminalFocus(paneTerminalId);
    const typed = sendInputToTmuxTerminal(paneTerminalId, "x");
    await answerWrittenCommands(transportTerminalId, "frame from before the keystroke");
    await expect(typed).resolves.toBe(true);

    // That frame predates the keystroke and is not shown...
    expect(paintedFrames(paneTerminalId)).toEqual([]);
    expect(countCaptures()).toBe(1);

    // ...but the tab is still owed its screen. Nothing a full-screen program
    // writes asks for one, so it has to be asked for again here.
    await vi.advanceTimersByTimeAsync(300);
    expect(countCaptures()).toBe(2);
    await answerWrittenCommands(transportTerminalId, "frame with the keystroke in it");

    expect(paintedFrames(paneTerminalId)).toEqual([
      expect.stringContaining("frame with the keystroke in it"),
    ]);
  });

  it("keeps a full-screen tab's repaint owed for as long as the typing goes on", async () => {
    const transportTerminalId = "transport-typing-keeps-repaint-owed";
    const paneTerminalId = await hydrateHiddenFullScreenPane(transportTerminalId);

    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    handleTmuxTerminalFocus(paneTerminalId);
    void sendInputToTmuxTerminal(paneTerminalId, "a");
    await answerWrittenCommands(transportTerminalId, "stale frame");
    expect(countCaptures()).toBe(1);

    // Each keystroke puts the repaint off again rather than cancelling it.
    await vi.advanceTimersByTimeAsync(200);
    void sendInputToTmuxTerminal(paneTerminalId, "b");
    await answerWrittenCommands(transportTerminalId, "unused");
    await vi.advanceTimersByTimeAsync(200);
    void sendInputToTmuxTerminal(paneTerminalId, "c");
    await answerWrittenCommands(transportTerminalId, "unused");
    await vi.advanceTimersByTimeAsync(200);
    expect(countCaptures()).toBe(1);

    // Once the typing stops, it happens.
    await vi.advanceTimersByTimeAsync(100);
    expect(countCaptures()).toBe(2);
    await answerWrittenCommands(transportTerminalId, "frame after a, b and c");

    expect(paintedFrames(paneTerminalId)).toEqual([
      expect.stringContaining("frame after a, b and c"),
    ]);
  });

  it("does not schedule live visible redraw repairs while an alternate-screen app is active", async () => {
    const transportTerminalId = "transport-visible-redraw-alternate-screen";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 \\033[?1049h\\033[Hvim frame\n");
    await vi.advanceTimersByTimeAsync(500);

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      "\u001b[?1049h\u001b[Hvim frame"
    );
    expect(writeTerminalMock).not.toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );
  });

  it("hydrates tmux control output when the DCS start marker is missing", async () => {
    const transportTerminalId = "transport-bare-control";
    seedTransportTerminal(transportTerminalId);

    const passthrough = routeTmuxTransportOutput(
      transportTerminalId,
      [
        "tmux -CC\r",
        "%begin 9 0",
        "%end 9 0",
        "%window-add @1",
        "%sessions-changed",
        "%session-changed $1 remote",
        "",
      ].join("\n")
    );
    expect(passthrough).toBe("tmux -CC\r\n");

    await vi.runOnlyPendingTimersAsync();
    await vi.runOnlyPendingTimersAsync();
    expect(writeTerminalMock).toHaveBeenCalled();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 10 0",
        "@1\thappy\t1\t*",
        "%end 10 0",
        "%begin 11 0",
        "@1\t%1\t0\t0\t80\t24\t1\t/home/bobren\t2\t3\t0",
        "%end 11 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const { windowTerminalId, paneTerminalId } = getHydratedTmuxIds();
    expect(useTerminalStore.getState().sessions[windowTerminalId]).toMatchObject({
      backendKind: "tmux-window",
      tmuxControlSessionId: transportTerminalId,
      tmuxWindowId: "@1",
      title: "happy",
    });
    expect(useTerminalStore.getState().sessions[paneTerminalId]).toMatchObject({
      backendKind: "tmux-pane",
      tmuxControlSessionId: transportTerminalId,
      tmuxWindowId: "@1",
      tmuxPaneId: "%1",
      cwd: "/home/bobren",
    });
  });

  it("restores tmux history with autowrap disabled without a second screen redraw", async () => {
    const transportTerminalId = "transport-history-redraw";
    seedTransportTerminal(transportTerminalId);

    routeTmuxTransportOutput(transportTerminalId, TMUX_CONTROL_START);
    await vi.runOnlyPendingTimersAsync();
    await vi.runOnlyPendingTimersAsync();

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 1 0",
        "@1\thappy\t1\t*",
        "%end 1 0",
        "%begin 2 0",
        "@1\t%1\t0\t0\t80\t24\t1\t/home/bobren\t2\t3\t0\t1",
        "%end 2 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await vi.runOnlyPendingTimersAsync();
    expect(writeTerminalMock).toHaveBeenLastCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -S -1 -t %1\n"
    );

    // The cursor, a line of history and 24 rows; then the capture.
    completeTmuxCaptureWithCursor(
      transportTerminalId,
      3,
      ["history row", "full screen row"],
      "2\t3\t1\t24"
    );
    await flushMicrotasks();

    const writeCalls = writeTerminalMock.mock.calls as unknown as Array<[string, string]>;
    expect(writeCalls.filter(([, data]) => data.startsWith("capture-pane"))).toEqual([
      [transportTerminalId, "capture-pane -p -e -C -S -1 -t %1\n"],
    ]);

    // The reply is one row of a 24-row screen; the 23 blank ones under it,
    // left off the way smux leaves them, go back on.
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      `\u001b[0m\u001b[?7l\u001b[H\u001b[2J\u001b[3Jhistory row\r\nfull screen row${"\r\n".repeat(23)}\u001b[?7h\u001b[0m\u001b[4;3H`,
      {
        recordActivity: false,
        allowParkedWrite: true,
        replaceBufferedOutput: true,
        clearScrollbackBeforeWrite: true,
        replicaUpdate: "invalidate",
      }
    );
  });

  it.each([
    ["the way smux sends it, without the blank rows at the end", [] as string[]],
    ["the way tmux sends it, blank rows and all", ["", "", "", ""]],
  ])("draws a history capture with its screen where the cursor expects it, %s", async (_how, blankRows) => {
    // A six-row pane with two rows of text, the cursor on the second and four
    // blank rows under it -- what an agent leaves once its prompt box shrinks.
    // Replayed four lines short, the screen sat four rows low with the cursor
    // above its own prompt, and what was drawn next went over the wrong rows.
    const transportTerminalId = `transport-history-blank-rows-${blankRows.length}`;
    seedTransportTerminal(transportTerminalId);

    routeTmuxTransportOutput(transportTerminalId, TMUX_CONTROL_START);
    await vi.runOnlyPendingTimersAsync();
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 1 0",
        "@1\thappy\t1\t*",
        "%end 1 0",
        "%begin 2 0",
        "@1\t%1\t0\t0\t80\t6\t1\t/home/bobren\t2\t1\t0\t2",
        "%end 2 0",
        "",
      ].join("\n")
    );
    await flushMicrotasks();
    await vi.runOnlyPendingTimersAsync();
    expect(writeTerminalMock).toHaveBeenLastCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -S -2 -t %1\n"
    );

    completeTmuxCaptureWithCursor(
      transportTerminalId,
      3,
      ["history one", "history two", "output", "> ", ...blankRows],
      "2\t1\t2\t6"
    );
    await flushMicrotasks();

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      getPaneTerminalIdByPaneId("%1"),
      "\u001b[0m\u001b[?7l\u001b[H\u001b[2J\u001b[3Jhistory one\r\nhistory two\r\noutput\r\n> \r\n\r\n\r\n\r\n\u001b[?7h\u001b[0m\u001b[2;3H",
      expect.anything()
    );
  });

  it("puts back a history capture's blank rows by what tmux says it has, not what was asked for", async () => {
    // The capture asks for more scrollback than there turns out to be -- here
    // 50000 lines of a pane holding 3 -- so only the count that came back with
    // the cursor says where the history ends and the screen begins.
    const transportTerminalId = "transport-history-blank-rows-after-output";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        other: makeTerminalSession("other"),
      },
      activeTerminalId: "other",
    }));
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 hidden output\n");
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    handleTmuxTerminalFocus(paneTerminalId);
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 4 0",
        "%end 4 0",
        "%begin 5 0",
        "2\t1\t3\t24",
        "%end 5 0",
        "%begin 6 0",
        "output",
        "> ",
        "%end 6 0",
        "",
      ].join("\n")
    );
    await flushMicrotasks();
    completeTmuxCommand(transportTerminalId, 7);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(300);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -S -50000 -t %1\n"
    );

    // With the capture: the cursor on the second row, 3 lines of history, 24 rows.
    completeTmuxCaptureWithCursor(
      transportTerminalId,
      8,
      ["one", "two", "three", "output", "> "],
      "2\t1\t3\t24"
    );
    await flushMicrotasks();

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      `\u001b[0m\u001b[?7l\u001b[H\u001b[2J\u001b[3Jone\r\ntwo\r\nthree\r\noutput\r\n> ${"\r\n".repeat(22)}\u001b[?7h\u001b[0m\u001b[2;3H`,
      expect.anything()
    );
  });

  it("recaptures full tmux history on focus after an initially empty pane gains scrollback", async () => {
    const transportTerminalId = "transport-history-refresh-after-empty";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%layout-change @1\n");
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 4 0",
        "@1\thappy\t1\t*",
        "%end 4 0",
        "%begin 5 0",
        "@1\t%1\t0\t0\t80\t24\t1\t/Users/bobren\t4\t7\t0\t88",
        "%end 5 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();
    handleTmuxTerminalFocus(paneTerminalId);

    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );
    expect(writeTerminalMock).not.toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -S -88 -t %1\n"
    );

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 6 0",
        "%end 6 0",
        "%begin 7 0",
        "current viewport",
        "%end 7 0",
        "%begin 8 0",
        "%end 8 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(300);

    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -S -88 -t %1\n"
    );
    const history = Array.from({ length: 88 }, (_, row) => `history row ${row}`);
    // One row of the screen: the 23 blank ones under it are left off.
    completeTmuxCaptureWithCursor(
      transportTerminalId,
      9,
      [...history, "current row"],
      "4\t7\t88\t24"
    );
    await flushMicrotasks();

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      `\u001b[0m\u001b[?7l\u001b[H\u001b[2J\u001b[3J${history.join("\r\n")}\r\ncurrent row${"\r\n".repeat(23)}\u001b[?7h\u001b[0m\u001b[8;5H`,
      {
        recordActivity: false,
        allowParkedWrite: true,
        replaceBufferedOutput: true,
        clearScrollbackBeforeWrite: true,
        replicaUpdate: "skip",
      }
    );
  });

  it("does not apply a deferred history replay after the pane is hidden", async () => {
    const transportTerminalId = "transport-history-refresh-hidden-before-replay";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");

    routeTmuxTransportOutput(transportTerminalId, "%layout-change @1\n");
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 4 0",
        "@1\thappy\t1\t*",
        "%end 4 0",
        "%begin 5 0",
        "@1\t%1\t0\t0\t80\t24\t1\t/Users/bobren\t4\t7\t0\t88",
        "%end 5 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();
    handleTmuxTerminalFocus(paneTerminalId);
    completeTmuxCommandWithLines(transportTerminalId, 6, []);
    completeTmuxCommandWithLines(transportTerminalId, 7, ["current viewport"]);
    completeTmuxCommandWithLines(transportTerminalId, 8, []);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(300);

    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -S -88 -t %1\n"
    );

    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        other: makeTerminalSession("other"),
      },
      activeTerminalId: "other",
    }));
    completeTmuxCaptureWithCursor(transportTerminalId, 9, ["history row", "current row"]);
    await flushMicrotasks();

    expect(queueTerminalOutputMock).not.toHaveBeenCalledWith(
      paneTerminalId,
      expect.stringContaining("history row"),
      expect.anything()
    );
  });

  it("recaptures fallback tmux history on focus after hidden pane output", async () => {
    const transportTerminalId = "transport-hidden-output-history";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        other: makeTerminalSession("other"),
      },
      activeTerminalId: "other",
    }));
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 hidden output\n");
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    handleTmuxTerminalFocus(paneTerminalId);

    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );
    expect(writeTerminalMock).not.toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -S -50000 -t %1\n"
    );

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 4 0",
        "%end 4 0",
        "%begin 5 0",
        "4\t7",
        "%end 5 0",
        "%begin 6 0",
        "current viewport",
        "%end 6 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      'display-message -p -t %1 "#{cursor_x}\\t#{cursor_y}\\t#{history_size}\\t#{pane_height}"\n'
    );
    completeTmuxCommandWithLines(transportTerminalId, 7, ["4\t7"]);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(300);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -S -50000 -t %1\n"
    );
  });

  it("recaptures history on focus even when the pane never stops printing", async () => {
    const transportTerminalId = "transport-hidden-output-history-busy";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        other: makeTerminalSession("other"),
      },
      activeTerminalId: "other",
    }));

    routeTmuxTransportOutput(transportTerminalId, "%output %1 hidden output\n");
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    handleTmuxTerminalFocus(paneTerminalId);
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 4 0",
        "%end 4 0",
        "%begin 5 0",
        "4\t7",
        "%end 5 0",
        "%begin 6 0",
        "current viewport",
        "%end 6 0",
        "",
      ].join("\n")
    );
    await flushMicrotasks();
    completeTmuxCommandWithLines(transportTerminalId, 7, ["4\t7"]);
    await flushMicrotasks();
    writeTerminalMock.mockClear();

    // A spinner: output every 200ms, never a 300ms gap for the retry to land in.
    let sawHistoryCapture = false;
    for (let elapsed = 0; elapsed < 6_000 && !sawHistoryCapture; elapsed += 200) {
      routeTmuxTransportOutput(transportTerminalId, "%output %1 \\033]0;spinner\\007\n");
      await vi.advanceTimersByTimeAsync(200);
      sawHistoryCapture = (writeTerminalMock.mock.calls as unknown[][]).some(
        (call) => call[1] === "capture-pane -p -e -C -S -50000 -t %1\n"
      );
    }
    expect(sawHistoryCapture).toBe(true);
  });

  it("warms a hidden tmux pane viewport in the background after output", async () => {
    const transportTerminalId = "transport-hidden-output-viewport-warm";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        other: makeTerminalSession("other"),
      },
      activeTerminalId: "other",
    }));
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 hidden output\n");
    await vi.advanceTimersByTimeAsync(349);
    expect(writeTerminalMock).not.toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );

    await vi.advanceTimersByTimeAsync(1);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );

    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      'display-message -p -t %1 "#{cursor_x}\\t#{cursor_y}\\t#{history_size}\\t#{pane_height}"\n'
    );
    completeTmuxCaptureWithCursor(transportTerminalId, 4, ["background viewport"]);
    await flushMicrotasks();

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      "\u001b[0m\u001b[?7l\u001b[H\u001b[2Jbackground viewport\u001b[?7h\u001b[0m\u001b[8;5H",
      {
        recordActivity: false,
        allowParkedWrite: true,
        replaceBufferedOutput: true,
        replicaUpdate: "skip",
      }
    );
  });

  it("holds a hidden pane's sample while its connection is being typed into", async () => {
    // Keystrokes and samples share one connection, answered in order. Samples
    // sent while typing put a median of six commands ahead of each keystroke,
    // and typing echoed most of a second late.
    const transportTerminalId = "transport-hidden-output-typing";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        other: makeTerminalSession("other"),
      },
      activeTerminalId: "other",
    }));
    writeTerminalMock.mockClear();

    void sendInputToTmuxTerminal(paneTerminalId, "x");
    await flushMicrotasks();
    routeTmuxTransportOutput(transportTerminalId, "%output %1 hidden output\n");

    await vi.advanceTimersByTimeAsync(1_000);
    expect(writeTerminalMock).not.toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );

    await vi.advanceTimersByTimeAsync(600);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );
  });

  it("puts a tab back when a hidden pane's output changed nothing on screen", async () => {
    // A TUI repainting its frame on an internal timer sends thousands of bytes
    // and leaves the screen exactly as it was. With nothing rendering a hidden
    // pane, that is indistinguishable from the agent going back to work — and
    // it lit tabs up green all afternoon.
    const transportTerminalId = "transport-hidden-noop-repaint";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        other: makeTerminalSession("other"),
      },
      activeTerminalId: "other",
    }));

    // A first hidden burst, to establish what the screen looks like.
    routeTmuxTransportOutput(transportTerminalId, "%output %1 real work\n");
    await vi.advanceTimersByTimeAsync(350);
    completeTmuxCaptureWithCursor(transportTerminalId, 4, ["screen text"]);
    await flushMicrotasks();

    // The bridge is mocked here, so stand in for the activity it records.
    const wentQuietAt = Date.now();
    useTerminalStore.getState().patchSession(paneTerminalId, { lastOutputAt: wentQuietAt });

    vi.setSystemTime(Date.now() + 60_000);
    routeTmuxTransportOutput(transportTerminalId, "%output %1 repaint\n");
    useTerminalStore.getState().patchSession(paneTerminalId, { lastOutputAt: Date.now() });
    expect(useTerminalStore.getState().sessions[paneTerminalId].lastOutputAt)
      .toBeGreaterThan(wentQuietAt);

    await vi.advanceTimersByTimeAsync(350);
    completeTmuxCaptureWithCursor(transportTerminalId, 6, ["screen text"]);
    await flushMicrotasks();

    expect(useTerminalStore.getState().sessions[paneTerminalId].lastOutputAt).toBe(wentQuietAt);
  });

  it("does not let reattaching read as the tabs going back to work", async () => {
    // Reconnecting repaints every pane, and a repaint is bytes arriving,
    // which is how a tab says it is working. Measured: a reload at 15:11:22
    // gave four sessions an output time of 15:11:23, and three claimed
    // attention twenty-five seconds later. One tab took its stamp of 01:08:41
    // from a reload at 01:08:40 and, because attention is held until the tab
    // is focused, was still showing it fourteen hours later.
    const transportTerminalId = "transport-reattach-quiet";
    seedTransportTerminal(transportTerminalId);
    await hydrateSingleWindow(transportTerminalId);
    const { windowTerminalId, paneTerminalId } = getHydratedTmuxIds();
    clearStatusResizeSuppressionsForTests();

    resumeLiveControlSessions(new Set([transportTerminalId]));

    // The pane, the tab it belongs to, and the transport whose control-mode
    // chatter is its own output.
    for (const terminalId of [paneTerminalId, windowTerminalId, transportTerminalId]) {
      expect(getActiveStatusResizeSuppression([terminalId])?.reason)
        .toBe("reattached-after-reload");
    }
  });

  it("does not wake a tab for a screen that went blank", async () => {
    // A pane quiet for five hours took 163 bytes and came back with all
    // sixty-six of its rows empty. Four and a half thousand characters of a
    // conversation replaced by nothing is, by every measure of size, the
    // largest change a screen can undergo -- so it read as real work and woke
    // the tab. But an empty screen is the one change that cannot be news:
    // there is nothing on it to call anybody over to read.
    const transportTerminalId = "transport-hidden-blank";
    seedTransportTerminal(transportTerminalId);
    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();

    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        other: makeTerminalSession("other"),
      },
      activeTerminalId: "other",
    }));

    // A screenful of conversation, to establish what the pane looked like.
    routeTmuxTransportOutput(transportTerminalId, "%output %1 real work\n");
    await vi.advanceTimersByTimeAsync(350);
    completeTmuxCaptureWithCursor(transportTerminalId, 4, [
      "c/pytorch): only #198557 and #198558",
      "the rest of a long conversation",
    ]);
    await flushMicrotasks();

    const wentQuietAt = Date.now();
    useTerminalStore.getState().patchSession(paneTerminalId, { lastOutputAt: wentQuietAt });

    // Five hours later, a short burst clears it.
    vi.setSystemTime(Date.now() + 60_000);
    routeTmuxTransportOutput(transportTerminalId, "%output %1 \u001b[2J\n");
    useTerminalStore.getState().patchSession(paneTerminalId, { lastOutputAt: Date.now() });

    await vi.advanceTimersByTimeAsync(350);
    completeTmuxCaptureWithCursor(transportTerminalId, 6, ["", ""]);
    await flushMicrotasks();

    expect(useTerminalStore.getState().sessions[paneTerminalId].lastOutputAt).toBe(wentQuietAt);
  });

  it("does not wake a tab for a spinner turning beside a long tool call", async () => {
    // Measured from a real one: an idle pr-review tab lit up green every time
    // Claude Code recoloured the bullet next to a `sleep 240` that was still
    // sleeping. Four rows and a couple of glyphs, and nothing to look at.
    const transportTerminalId = "transport-hidden-spinner";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        other: makeTerminalSession("other"),
      },
      activeTerminalId: "other",
    }));

    routeTmuxTransportOutput(transportTerminalId, "%output %1 tool call starts\n");
    await vi.advanceTimersByTimeAsync(350);
    completeTmuxCaptureWithCursor(transportTerminalId, 4, [
      "\u001b[0;38;5;246m \u001b[0mBash(sleep 240)",
      "output so far",
    ]);
    await flushMicrotasks();

    const wentQuietAt = Date.now();
    useTerminalStore.getState().patchSession(paneTerminalId, { lastOutputAt: wentQuietAt });

    vi.setSystemTime(Date.now() + 90_000);
    routeTmuxTransportOutput(transportTerminalId, "%output %1 spinner tick\n");
    useTerminalStore.getState().patchSession(paneTerminalId, { lastOutputAt: Date.now() });

    await vi.advanceTimersByTimeAsync(350);
    completeTmuxCaptureWithCursor(transportTerminalId, 6, [
      "\u001b[0;38;5;114m\u25cf\u001b[0mBash(sleep 240)",
      "output so far",
    ]);
    await flushMicrotasks();

    expect(useTerminalStore.getState().sessions[paneTerminalId].lastOutputAt).toBe(wentQuietAt);
  });

  it("holds a tab to its own change threshold, and writes down what it judged", async () => {
    // "Only inactive when it is below N% for a minute": a change the built-in
    // rule would call work is held back when it is under the tab's own
    // percentage, and the judgment lands in the history the dialog draws.
    const transportTerminalId = "transport-hidden-percent";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    const windowTerminalId = getWindowTerminalIdByWindowId("@1");
    useTerminalStore.getState().patchSession(windowTerminalId, { inactivityChangePercent: 90 });
    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        other: makeTerminalSession("other"),
      },
      activeTerminalId: "other",
    }));

    routeTmuxTransportOutput(transportTerminalId, "%output %1 first\n");
    await vi.advanceTimersByTimeAsync(350);
    completeTmuxCaptureWithCursor(transportTerminalId, 4, ["output so far", ""]);
    await flushMicrotasks();

    const wentQuietAt = Date.now();
    useTerminalStore.getState().patchSession(paneTerminalId, { lastOutputAt: wentQuietAt });

    vi.setSystemTime(Date.now() + 90_000);
    routeTmuxTransportOutput(transportTerminalId, "%output %1 more\n");
    useTerminalStore.getState().patchSession(paneTerminalId, { lastOutputAt: Date.now() });
    await vi.advanceTimersByTimeAsync(350);
    completeTmuxCaptureWithCursor(transportTerminalId, 6, [
      "output so far",
      "a whole new line of real output",
    ]);
    await flushMicrotasks();

    expect(useTerminalStore.getState().sessions[paneTerminalId].lastOutputAt).toBe(wentQuietAt);
    const samples = getActivityHistory(windowTerminalId).samples;
    const last = samples[samples.length - 1];
    expect(last).toMatchObject({ kind: "small", changePercent: 90 });
    // Past the built-in rule's twelve characters, so without the setting it
    // would have woken the tab.
    expect(last.changedTextChars).toBeGreaterThan(12);
    expect(last.percent).toBeGreaterThan(0);
    expect(last.percent).toBeLessThan(90);
  });

  it("wakes a tab once a creeping screen adds up to something", async () => {
    // Each tick is held back against the last screen that had something to
    // say, not against the previous tick, so a screen changing a character at
    // a time cannot stay quiet forever.
    const transportTerminalId = "transport-hidden-creep";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        other: makeTerminalSession("other"),
      },
      activeTerminalId: "other",
    }));

    routeTmuxTransportOutput(transportTerminalId, "%output %1 first\n");
    await vi.advanceTimersByTimeAsync(350);
    completeTmuxCaptureWithCursor(transportTerminalId, 4, ["progress: "]);
    await flushMicrotasks();

    const wentQuietAt = Date.now();
    useTerminalStore.getState().patchSession(paneTerminalId, { lastOutputAt: wentQuietAt });

    const tick = async (commandId: number, screen: string) => {
      vi.setSystemTime(Date.now() + 90_000);
      routeTmuxTransportOutput(transportTerminalId, "%output %1 tick\n");
      const wokeAt = Date.now();
      useTerminalStore.getState().patchSession(paneTerminalId, { lastOutputAt: wokeAt });
      await vi.advanceTimersByTimeAsync(350);
      completeTmuxCaptureWithCursor(transportTerminalId, commandId, [screen]);
      await flushMicrotasks();
      return wokeAt;
    };

    await tick(6, "progress: ##");
    expect(useTerminalStore.getState().sessions[paneTerminalId].lastOutputAt).toBe(wentQuietAt);

    await tick(8, "progress: ######");
    expect(useTerminalStore.getState().sessions[paneTerminalId].lastOutputAt).toBe(wentQuietAt);

    // Fourteen characters on from the screen that last said anything, which is
    // past the point where it is still furniture.
    const wokeAt = await tick(10, "progress: ##############");
    expect(useTerminalStore.getState().sessions[paneTerminalId].lastOutputAt).toBe(wokeAt);
  });

  it("leaves a woken tab awake when the hidden pane's screen really changed", async () => {
    const transportTerminalId = "transport-hidden-real-change";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        other: makeTerminalSession("other"),
      },
      activeTerminalId: "other",
    }));

    routeTmuxTransportOutput(transportTerminalId, "%output %1 real work\n");
    await vi.advanceTimersByTimeAsync(350);
    completeTmuxCaptureWithCursor(transportTerminalId, 4, ["screen text"]);
    await flushMicrotasks();

    const wentQuietAt = Date.now();
    useTerminalStore.getState().patchSession(paneTerminalId, { lastOutputAt: wentQuietAt });

    vi.setSystemTime(Date.now() + 60_000);
    routeTmuxTransportOutput(transportTerminalId, "%output %1 more work\n");
    const wokeAt = Date.now();
    useTerminalStore.getState().patchSession(paneTerminalId, { lastOutputAt: wokeAt });

    await vi.advanceTimersByTimeAsync(350);
    completeTmuxCaptureWithCursor(transportTerminalId, 6, ["screen text", "and a new line"]);
    await flushMicrotasks();

    expect(useTerminalStore.getState().sessions[paneTerminalId].lastOutputAt).toBe(wokeAt);
  });

  it("can judge the first output after a launch", async () => {
    // Every pane starts with no screen to be compared against, and there are
    // twenty-odd of them, so without a baseline from the initial capture each
    // one gets a free spurious wake every time the app starts.
    const transportTerminalId = "transport-hidden-seeded-baseline";
    seedTransportTerminal(transportTerminalId);

    routeTmuxTransportOutput(transportTerminalId, TMUX_CONTROL_START);
    await vi.runOnlyPendingTimersAsync();
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 1 0",
        "@1\thappy\t1\t*",
        "%end 1 0",
        "%begin 2 0",
        // Two lines of scrollback, so the capture below has a history offset.
        "@1\t%1\t0\t0\t80\t24\t1\t/Users/bobren\t4\t7\t0\t2",
        "%end 2 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await vi.runOnlyPendingTimersAsync();
    // History, then the screen: the tail is what a viewport capture returns.
    completeTmuxCaptureWithCursor(
      transportTerminalId,
      3,
      ["scrollback one", "scrollback two", "\u001b[0;38;5;246m \u001b[0mBash(sleep 240)"],
      "4\t7\t2\t24"
    );
    await flushMicrotasks();

    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    useTerminalStore.setState((state) => ({
      sessions: { ...state.sessions, other: makeTerminalSession("other") },
      activeTerminalId: "other",
    }));
    const wentQuietAt = Date.now();
    useTerminalStore.getState().patchSession(paneTerminalId, { lastOutputAt: wentQuietAt });

    // First output since launch, and it is only the spinner turning.
    vi.setSystemTime(Date.now() + 90_000);
    routeTmuxTransportOutput(transportTerminalId, "%output %1 spinner tick\n");
    useTerminalStore.getState().patchSession(paneTerminalId, { lastOutputAt: Date.now() });
    await vi.advanceTimersByTimeAsync(350);
    completeTmuxCaptureWithCursor(transportTerminalId, 5, [
      "\u001b[0;38;5;114m\u25cf\u001b[0mBash(sleep 240)",
    ]);
    await flushMicrotasks();

    expect(useTerminalStore.getState().sessions[paneTerminalId].lastOutputAt).toBe(wentQuietAt);
  });

  it("keeps a tab awake when there is no earlier capture to compare against", async () => {
    // The first hidden burst after an attach has nothing to be compared with:
    // the initial capture includes scrollback, so it is not the same picture.
    // No baseline means no claim either way, and a tab wrongly cleared costs
    // the one you were waiting on.
    const transportTerminalId = "transport-hidden-no-baseline";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        other: makeTerminalSession("other"),
      },
      activeTerminalId: "other",
    }));
    useTerminalStore.getState().patchSession(paneTerminalId, { lastOutputAt: 1_000 });
    writeTerminalMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 first hidden output\n");
    const wokeAt = Date.now();
    useTerminalStore.getState().patchSession(paneTerminalId, { lastOutputAt: wokeAt });

    await vi.advanceTimersByTimeAsync(350);
    // The refresh really ran, so the assertion below is about the verdict
    // rather than about nothing having happened.
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );
    completeTmuxCaptureWithCursor(transportTerminalId, 4, ["screen text"]);
    await flushMicrotasks();

    expect(useTerminalStore.getState().sessions[paneTerminalId].lastOutputAt).toBe(wokeAt);
  });

  it("uses a fresh tmux cursor position when replaying content after pane output", async () => {
    const transportTerminalId = "transport-stale-cursor-replay";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        other: makeTerminalSession("other"),
      },
      activeTerminalId: "other",
    }));
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 hidden output\n");
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    handleTmuxTerminalFocus(paneTerminalId);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 4 0",
        "%end 4 0",
        "%begin 5 0",
        "12\t15",
        "%end 5 0",
        "%begin 6 0",
        "fresh viewport",
        "%end 6 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      'display-message -p -t %1 "#{cursor_x}\\t#{cursor_y}\\t#{history_size}\\t#{pane_height}"\n'
    );

    completeTmuxCommand(transportTerminalId, 7);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(300);

    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -S -50000 -t %1\n"
    );
    completeTmuxCaptureWithCursor(transportTerminalId, 8, ["fresh captured screen"], "12\t15");
    await flushMicrotasks();

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      "\u001b[0m\u001b[?7l\u001b[H\u001b[2J\u001b[3Jfresh captured screen\u001b[?7h\u001b[0m\u001b[16;13H",
      {
        recordActivity: false,
        allowParkedWrite: true,
        replaceBufferedOutput: true,
        clearScrollbackBeforeWrite: true,
        replicaUpdate: "skip",
      }
    );
    expect(queueTerminalOutputMock).not.toHaveBeenCalledWith(
      paneTerminalId,
      expect.stringContaining("\u001b[8;5H"),
      expect.anything()
    );
  });

  it("does not apply a full history capture after newer pane output arrives", async () => {
    const transportTerminalId = "transport-raced-history-capture";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        other: makeTerminalSession("other"),
      },
      activeTerminalId: "other",
    }));
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 hidden output\n");
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    handleTmuxTerminalFocus(paneTerminalId);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 4 0",
        "%end 4 0",
        "%begin 5 0",
        "4\t7",
        "%end 5 0",
        "%begin 6 0",
        "fresh viewport",
        "%end 6 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    completeTmuxCommandWithLines(transportTerminalId, 7, ["4\t7"]);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(300);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -S -50000 -t %1\n"
    );

    completeTmuxCommandWithLines(transportTerminalId, 8, ["4\t7"]);
    completeTmuxCommandWithRacedOutput(
      transportTerminalId,
      9,
      ["stale full history"],
      "%output %1 live after focus"
    );
    await flushMicrotasks();

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      "live after focus",
      { recordActivity: false }
    );
    expect(queueTerminalOutputMock).not.toHaveBeenCalledWith(
      paneTerminalId,
      expect.stringContaining("stale full history"),
      expect.anything()
    );
  });

  it("retries an initial full-history capture after live output races the first replay", async () => {
    const transportTerminalId = "transport-initial-history-race-retry";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId, { captureInitialContent: false });
    const { paneTerminalId } = getHydratedTmuxIds();
    useTerminalStore.setState({ activeTerminalId: paneTerminalId });
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    await vi.runOnlyPendingTimersAsync();
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );

    completeTmuxCommandWithLines(transportTerminalId, 3, ["4\t7"]);
    completeTmuxCommandWithRacedOutput(
      transportTerminalId,
      4,
      ["stale initial history"],
      "%output %1 live after initial replay"
    );
    await flushMicrotasks();

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      "live after initial replay"
    );
    expect(queueTerminalOutputMock).not.toHaveBeenCalledWith(
      paneTerminalId,
      expect.stringContaining("stale initial history"),
      expect.anything()
    );

    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();
    await vi.advanceTimersByTimeAsync(700);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );

    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      'display-message -p -t %1 "#{cursor_x}\\t#{cursor_y}\\t#{history_size}\\t#{pane_height}"\n'
    );
    completeTmuxCaptureWithCursor(transportTerminalId, 5, ["fresh initial history"]);
    await flushMicrotasks();

    completeTmuxCommandWithLines(transportTerminalId, 5, ["4\t7"]);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      "\u001b[0m\u001b[?7l\u001b[H\u001b[2J\u001b[3Jfresh initial history\u001b[?7h\u001b[0m\u001b[8;5H",
      {
        recordActivity: false,
        allowParkedWrite: true,
        replaceBufferedOutput: true,
        clearScrollbackBeforeWrite: true,
        replicaUpdate: "invalidate",
      }
    );
  });

  it("applies a raced initial capture after repeated races instead of leaving the pane blank", async () => {
    const transportTerminalId = "transport-initial-race-livelock";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId, { captureInitialContent: false });
    const { paneTerminalId } = getHydratedTmuxIds();
    useTerminalStore.setState({ activeTerminalId: paneTerminalId });
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    await vi.runOnlyPendingTimersAsync();
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );

    // A busy pane keeps racing every capture attempt with fresh %output.
    let commandId = 3;
    for (let raceRound = 0; raceRound < 3; raceRound += 1) {
      completeTmuxCommandWithLines(transportTerminalId, commandId, ["4\t7"]);
      completeTmuxCommandWithRacedOutput(
        transportTerminalId,
        commandId + 1,
        [`raced frame ${raceRound}`],
        `%output %1 stream ${raceRound}`
      );
      commandId += 2;
      await flushMicrotasks();
      expect(queueTerminalOutputMock).not.toHaveBeenCalledWith(
        paneTerminalId,
        expect.stringContaining(`raced frame ${raceRound}`),
        expect.anything()
      );
      writeTerminalMock.mockClear();
      await vi.advanceTimersByTimeAsync(2_500);
      expect(writeTerminalMock).toHaveBeenCalledWith(
        transportTerminalId,
        "capture-pane -p -e -C -t %1\n"
      );
    }

    // Fourth attempt races too, but the retry budget is exhausted: the
    // capture is applied anyway so the reattached pane shows a full frame.
    completeTmuxCommandWithLines(transportTerminalId, commandId, ["4\t7"]);
    completeTmuxCommandWithRacedOutput(
      transportTerminalId,
      commandId + 1,
      ["accepted frame"],
      "%output %1 stream final"
    );
    commandId += 2;
    await flushMicrotasks();
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      'display-message -p -t %1 "#{cursor_x}\\t#{cursor_y}\\t#{history_size}\\t#{pane_height}"\n'
    );

    completeTmuxCommandWithRacedOutput(
      transportTerminalId,
      commandId,
      ["4\t7"],
      "%output %1 stream during cursor"
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      expect.stringContaining("accepted frame"),
      {
        recordActivity: false,
        allowParkedWrite: true,
        replaceBufferedOutput: true,
        clearScrollbackBeforeWrite: true,
        replicaUpdate: "invalidate",
      }
    );
  });

  it("retries a focused full-history capture after live output races the first replay", async () => {
    const transportTerminalId = "transport-history-race-retry";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    useTerminalStore.setState({ activeTerminalId: paneTerminalId });

    routeTmuxTransportOutput(transportTerminalId, "%layout-change @1\n");
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 4 0",
        "@1\thappy\t1\t*",
        "%end 4 0",
        "%begin 5 0",
        "@1\t%1\t0\t0\t80\t24\t1\t/Users/bobren\t4\t7\t0\t12",
        "%end 5 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1_600);

    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();
    handleTmuxTerminalFocus(paneTerminalId);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 6 0",
        "%end 6 0",
        "%begin 7 0",
        "4\t7",
        "%end 7 0",
        "%begin 8 0",
        "fresh viewport",
        "%end 8 0",
        "%begin 9 0",
        "%end 9 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(300);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -S -12 -t %1\n"
    );

    completeTmuxCommandWithLines(transportTerminalId, 10, ["4\t7"]);
    completeTmuxCommandWithRacedOutput(
      transportTerminalId,
      11,
      ["stale full history"],
      "%output %1 live after focus"
    );
    await flushMicrotasks();

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      "live after focus",
      { recordActivity: false }
    );
    expect(queueTerminalOutputMock).not.toHaveBeenCalledWith(
      paneTerminalId,
      expect.stringContaining("stale full history"),
      expect.anything()
    );

    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();
    await vi.advanceTimersByTimeAsync(700);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -S -12 -t %1\n"
    );

    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      'display-message -p -t %1 "#{cursor_x}\\t#{cursor_y}\\t#{history_size}\\t#{pane_height}"\n'
    );
    completeTmuxCaptureWithCursor(transportTerminalId, 12, ["fresh full history"]);
    await flushMicrotasks();

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      "\u001b[0m\u001b[?7l\u001b[H\u001b[2J\u001b[3Jfresh full history\u001b[?7h\u001b[0m\u001b[8;5H",
      {
        recordActivity: false,
        allowParkedWrite: true,
        replaceBufferedOutput: true,
        clearScrollbackBeforeWrite: true,
        replicaUpdate: "skip",
      }
    );
  });

  it("throttles repeated fallback history refreshes after hidden pane output", async () => {
    const transportTerminalId = "transport-hidden-output-cooldown";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        other: makeTerminalSession("other"),
      },
      activeTerminalId: "other",
    }));
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 hidden output\n");
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    handleTmuxTerminalFocus(paneTerminalId);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 4 0",
        "%end 4 0",
        "%begin 5 0",
        "4\t7",
        "%end 5 0",
        "%begin 6 0",
        "current screen",
        "%end 6 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      'display-message -p -t %1 "#{cursor_x}\\t#{cursor_y}\\t#{history_size}\\t#{pane_height}"\n'
    );
    completeTmuxCommand(transportTerminalId, 7);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(300);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -S -50000 -t %1\n"
    );
    completeTmuxCaptureWithCursor(transportTerminalId, 8, ["current screen"]);
    await flushMicrotasks();

    useTerminalStore.setState({ activeTerminalId: "other" });
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 more hidden output\n");
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    handleTmuxTerminalFocus(paneTerminalId);

    const writes = (writeTerminalMock.mock.calls as unknown as Array<[string, string]>)
      .map(([, data]) => data);
    expect(writes).toContain("capture-pane -p -e -C -t %1\n");
    expect(writes).not.toContain("capture-pane -p -e -C -S -50000 -t %1\n");
  });

  it("uses bounded history refresh after hidden output when history size is known", async () => {
    const transportTerminalId = "transport-hidden-output-known-history";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");

    routeTmuxTransportOutput(transportTerminalId, "%layout-change @1\n");
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 4 0",
        "@1\thappy\t1\t*",
        "%end 4 0",
        "%begin 5 0",
        "@1\t%1\t0\t0\t80\t24\t1\t/Users/bobren\t4\t7\t0\t12",
        "%end 5 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    handleTmuxTerminalFocus(paneTerminalId);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 6 0",
        "%end 6 0",
        "%begin 7 0",
        "current viewport",
        "%end 7 0",
        "%begin 8 0",
        "%end 8 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(300);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -S -12 -t %1\n"
    );
    completeTmuxCaptureWithCursor(transportTerminalId, 9, ["history row", "current row"]);
    await flushMicrotasks();

    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        other: makeTerminalSession("other"),
      },
      activeTerminalId: "other",
    }));
    vi.advanceTimersByTime(30_001);
    writeTerminalMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%output %1 hidden output\n");
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    handleTmuxTerminalFocus(paneTerminalId);

    const writes = (writeTerminalMock.mock.calls as unknown as Array<[string, string]>)
      .map(([, data]) => data);
    expect(writes).toContain("capture-pane -p -e -C -t %1\n");
    expect(writes).not.toContain("capture-pane -p -e -C -S -12 -t %1\n");
    expect(writes).not.toContain("capture-pane -p -e -C -S -50000 -t %1\n");

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 11 0",
        "%end 11 0",
        "%begin 12 0",
        "current viewport",
        "%end 12 0",
        "%begin 13 0",
        "%end 13 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    completeTmuxCommandWithLines(transportTerminalId, 14, ["4\t7"]);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(300);
    const laterWrites = (writeTerminalMock.mock.calls as unknown as Array<[string, string]>)
      .map(([, data]) => data);
    expect(laterWrites).toContain("capture-pane -p -e -C -S -12 -t %1\n");
    expect(laterWrites).not.toContain("capture-pane -p -e -C -S -50000 -t %1\n");
  });

  it("captures the active tmux pane history before lazy background panes", async () => {
    const transportTerminalId = "transport-lazy-history";
    seedTransportTerminal(transportTerminalId);

    routeTmuxTransportOutput(transportTerminalId, TMUX_CONTROL_START);
    await vi.runOnlyPendingTimersAsync();
    await vi.runOnlyPendingTimersAsync();

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 1 0",
        "@1\tone\t0\t-",
        "@2\ttwo\t1\t*",
        "%end 1 0",
        "%begin 2 0",
        "@1\t%1\t0\t0\t80\t24\t1\t/Users/bobren/one\t4\t7\t0",
        "@2\t%2\t0\t0\t80\t24\t1\t/Users/bobren/two\t1\t2\t0",
        "%end 2 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();

    const writeCalls = writeTerminalMock.mock.calls as unknown as Array<[string, string]>;
    expect(writeCalls.some(([, data]) => data.startsWith("capture-pane"))).toBe(false);

    await vi.runOnlyPendingTimersAsync();
    expect(writeTerminalMock).toHaveBeenLastCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %2\n"
    );
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 3 0",
        "active pane",
        "%end 3 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();

    await vi.runOnlyPendingTimersAsync();
    expect(writeTerminalMock).toHaveBeenLastCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 4 0",
        "background pane",
        "%end 4 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
  });

  it("does not demote the active initial capture when a refresh rediscovers it", async () => {
    const transportTerminalId = "transport-active-capture-refresh";
    seedTransportTerminal(transportTerminalId);

    routeTmuxTransportOutput(transportTerminalId, TMUX_CONTROL_START);
    await vi.runOnlyPendingTimersAsync();
    await vi.runOnlyPendingTimersAsync();

    // This notification queues a window refresh before hydration has finished.
    // The resulting upsert rediscovers the active pane as a non-priority pane,
    // which previously moved it behind the background pane in the queue.
    routeTmuxTransportOutput(transportTerminalId, "%layout-change @2\n");
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 1 0",
        "@1\tone\t0\t-",
        "@2\ttwo\t1\t*",
        "%end 1 0",
        "%begin 2 0",
        "@1\t%1\t0\t0\t80\t24\t1\t/tmp/one\t0\t0\t0\t5",
        "@2\t%2\t0\t0\t80\t24\t1\t/tmp/two\t0\t0\t0\t9",
        "%end 2 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await vi.runOnlyPendingTimersAsync();

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 3 0",
        "@2\ttwo\t1\t*",
        "%end 3 0",
        "%begin 4 0",
        "@2\t%2\t0\t0\t80\t24\t1\t/tmp/two\t0\t0\t0\t9",
        "%end 4 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    writeTerminalMock.mockClear();

    await vi.runOnlyPendingTimersAsync();
    expect(writeTerminalMock).toHaveBeenLastCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -S -9 -t %2\n"
    );
  });

  it("syncs tmux window size when a pane viewport resizes", async () => {
    const transportTerminalId = "transport-pane-resize";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    await Promise.resolve();
    await Promise.resolve();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 3 0",
        "initial screen",
        "%end 3 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    expect(syncTmuxWindowSizeFromPaneTerminal(paneTerminalId)).toBe(true);
    expect(writeTerminalMock).toHaveBeenLastCalledWith(
      transportTerminalId,
      "refresh-client -C 80x24\n"
    );
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 4 0",
        "%end 4 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 5 0",
        "@1\thappy\t1\t*",
        "%end 5 0",
        "%begin 6 0",
        "@1\t%1\t0\t0\t80\t24\t1\t/Users/bobren\t4\t7\t0\t0",
        "%end 6 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await settleFrontendLayoutTimers();
    expect(writeTerminalMock).toHaveBeenLastCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 7 0",
        "clean screen",
        "%end 7 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      paneTerminalId,
      "\u001b[0m\u001b[?7l\u001b[H\u001b[2Jclean screen\u001b[?7h\u001b[0m\u001b[8;5H",
      { recordActivity: false, replaceBufferedOutput: true }
    );

    expect(syncTmuxWindowSizeFromPaneTerminal(paneTerminalId)).toBe(false);
  });

  it("resends tmux client size when a single pane snapshot is stale", async () => {
    const transportTerminalId = "transport-stale-pane-grid-resize";
    seedTransportTerminal(transportTerminalId);
    getTerminalViewportSizeMock.mockReturnValue({ width: 640, height: 480 });

    await hydrateSingleWindow(transportTerminalId);
    writeTerminalMock.mockClear();
    syncTerminalFrontendSizeMock.mockClear();

    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    expect(syncTmuxWindowSizeFromPaneTerminal(paneTerminalId)).toBe(true);
    expect(syncTerminalFrontendSizeMock).toHaveBeenCalledWith(
      paneTerminalId,
      80,
      30
    );
    expect(writeTerminalMock).toHaveBeenLastCalledWith(
      transportTerminalId,
      "refresh-client -C 80x30\n"
    );

    writeTerminalMock.mockClear();
    syncTerminalFrontendSizeMock.mockClear();

    // No layout-change has arrived yet, so tmux still says the pane is 80x24.
    // The old code trusted the cached 80x30 client size and stopped here,
    // leaving xterm and tmux free to disagree until another split/layout event.
    expect(syncTmuxWindowSizeFromPaneTerminal(paneTerminalId)).toBe(true);
    expect(syncTerminalFrontendSizeMock).toHaveBeenCalledWith(
      paneTerminalId,
      80,
      30
    );
    expect(writeTerminalMock).toHaveBeenLastCalledWith(
      transportTerminalId,
      "refresh-client -C 80x30\n"
    );
  });

  it("reconciles a single pane frontend even when the tmux client size is unchanged", async () => {
    const transportTerminalId = "transport-stale-frontend-grid-resize";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    expect(syncTmuxWindowSizeFromPaneTerminal(paneTerminalId)).toBe(true);

    writeTerminalMock.mockClear();
    syncTerminalFrontendSizeMock.mockClear();

    // tmux and the viewport agree, but the local xterm can still be stale after
    // a sleep/wake or missed ResizeObserver event. Reassert the pane size even
    // when no refresh-client command is needed.
    expect(syncTmuxWindowSizeFromPaneTerminal(paneTerminalId)).toBe(false);
    expect(syncTerminalFrontendSizeMock).toHaveBeenCalledWith(
      paneTerminalId,
      80,
      24
    );
    expect(writeTerminalMock).not.toHaveBeenCalledWith(
      transportTerminalId,
      "refresh-client -C 80x24\n"
    );
  });

  it("resends the client size when a settled layout no longer fits the pane viewport", async () => {
    const transportTerminalId = "transport-grid-overflow-correction";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    writeTerminalMock.mockClear();

    // The container shrank without a corrective refresh-client being sent
    // (e.g. the resize landed inside the user-pane-resize lock, or another
    // tmux client forced a larger window). The next settled layout still
    // reports 80x24, but only 80x20 fits the mount.
    getTerminalViewportSizeMock.mockReturnValue({ width: 640, height: 320 });

    routeTmuxTransportOutput(transportTerminalId, "%layout-change @1\n");
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 4 0",
        "@1\thappy\t1\t*",
        "%end 4 0",
        "%begin 5 0",
        "@1\t%1\t0\t0\t80\t24\t1\t/Users/bobren\t4\t7\t0",
        "%end 5 0",
        "",
      ].join("\n")
    );
    await vi.runOnlyPendingTimersAsync();
    await vi.runOnlyPendingTimersAsync();

    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "refresh-client -C 80x20\n"
    );
  });

  it("syncs tmux window size from the root canvas instead of stale pane ratios", async () => {
    const transportTerminalId = "transport-root-canvas-resize";
    seedTransportTerminal(transportTerminalId);

    await hydrateSplitWindow(transportTerminalId);
    writeTerminalMock.mockClear();

    const windowTerminalId = getWindowTerminalIdByWindowId("@1");
    expect(syncTmuxWindowSize(windowTerminalId, 640, 320)).toBe(true);
    expect(writeTerminalMock).toHaveBeenLastCalledWith(
      transportTerminalId,
      "refresh-client -C 80x20\n"
    );
  });

  it("does not resend the same tmux client size for sibling windows", async () => {
    const transportTerminalId = "transport-client-size-once";
    seedTransportTerminal(transportTerminalId);

    await hydrateTwoWindows(transportTerminalId);
    writeTerminalMock.mockClear();

    const firstWindowTerminalId = getWindowTerminalIdByWindowId("@1");
    const secondWindowTerminalId = getWindowTerminalIdByWindowId("@2");
    expect(syncTmuxWindowSize(firstWindowTerminalId, 640, 384)).toBe(true);
    expect(syncTmuxWindowSize(secondWindowTerminalId, 640, 384)).toBe(false);

    const writeCalls = writeTerminalMock.mock.calls as unknown as Array<[string, string]>;
    const refreshClientWrites = writeCalls.filter(
      ([, data]) => data === "refresh-client -C 80x24\n"
    );
    expect(refreshClientWrites).toHaveLength(1);
  });

  it("does not refresh every tmux window after a client resize layout burst", async () => {
    const transportTerminalId = "transport-client-resize-layout-burst";
    seedTransportTerminal(transportTerminalId);

    await hydrateTwoWindows(transportTerminalId);
    writeTerminalMock.mockClear();

    const firstWindowTerminalId = getWindowTerminalIdByWindowId("@1");
    expect(syncTmuxWindowSize(firstWindowTerminalId, 640, 384)).toBe(true);
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 30 0",
        "%end 30 0",
        "%layout-change @1 1111,80x24,0,0,1 1111,80x24,0,0,1 *",
        "%layout-change @2 2222,80x24,0,0,2 2222,80x24,0,0,2 -",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await vi.runOnlyPendingTimersAsync();

    const writes = (writeTerminalMock.mock.calls as unknown as Array<[string, string]>)
      .map(([, data]) => data);
    expect(writes.some((data) => data.includes("display-message -p -t @1"))).toBe(true);
    expect(writes.some((data) => data.includes("list-panes -t @1"))).toBe(true);
    expect(writes.some((data) => data.includes("display-message -p -t @2"))).toBe(false);
    expect(writes.some((data) => data.includes("list-panes -t @2"))).toBe(false);
  });

  it("does not treat sibling tmux window output during client resize as activity", async () => {
    const transportTerminalId = "transport-client-resize-output-activity";
    seedTransportTerminal(transportTerminalId);

    await hydrateTwoWindows(transportTerminalId);
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    const firstWindowTerminalId = getWindowTerminalIdByWindowId("@1");
    const secondPaneTerminalId = getPaneTerminalIdByPaneId("%2");
    expect(syncTmuxWindowSize(firstWindowTerminalId, 640, 384)).toBe(true);

    expect(getActiveStatusResizeSuppression([secondPaneTerminalId])).toMatchObject({
      terminalId: secondPaneTerminalId,
      reason: "tmux-client-resize",
    });

    routeTmuxTransportOutput(
      transportTerminalId,
      "%output %2 resize redraw from sibling window\n"
    );

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      secondPaneTerminalId,
      "resize redraw from sibling window",
      { recordActivity: false }
    );
  });

  it("does not let split pane resize observers fight the tmux window size", async () => {
    const transportTerminalId = "transport-split-pane-resize-skip";
    seedTransportTerminal(transportTerminalId);

    await hydrateSplitWindow(transportTerminalId);
    writeTerminalMock.mockClear();

    const leftPaneTerminalId = getPaneTerminalIdByPaneId("%1");
    expect(syncTmuxWindowSizeFromPaneTerminal(leftPaneTerminalId)).toBe(false);
    expect(writeTerminalMock).not.toHaveBeenCalledWith(
      transportTerminalId,
      "refresh-client -C 80x24\n"
    );
  });

  it("redraws tmux panes when a layout refresh changes pane geometry", async () => {
    const transportTerminalId = "transport-layout-redraw";
    seedTransportTerminal(transportTerminalId);

    await hydrateSplitWindow(transportTerminalId);
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    const leftPaneTerminalId = getPaneTerminalIdByPaneId("%1");
    const rightPaneTerminalId = getPaneTerminalIdByPaneId("%2");

    routeTmuxTransportOutput(transportTerminalId, "%layout-change @1\n");
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 5 0",
        "@1\thappy\t1\t*",
        "%end 5 0",
        "%begin 6 0",
        "@1\t%1\t0\t0\t50\t24\t1\t/Users/bobren/left\t4\t7\t0\t0",
        "@1\t%2\t50\t0\t30\t24\t0\t/Users/bobren/right\t1\t2\t0\t0",
        "%end 6 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await settleFrontendLayoutTimers();

    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %2\n"
    );

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 7 0",
        "left clean",
        "%end 7 0",
        "%begin 8 0",
        "right clean",
        "%end 8 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      leftPaneTerminalId,
      "\u001b[0m\u001b[?7l\u001b[H\u001b[2Jleft clean\u001b[?7h\u001b[0m\u001b[8;5H",
      { recordActivity: false, replaceBufferedOutput: true }
    );
    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      rightPaneTerminalId,
      "\u001b[0m\u001b[?7l\u001b[H\u001b[2Jright clean\u001b[?7h\u001b[0m\u001b[3;2H",
      { recordActivity: false, replaceBufferedOutput: true }
    );
  });

  it("fences live pane output while a layout redraw is pending", async () => {
    const transportTerminalId = "transport-layout-redraw-output-barrier";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const paneTerminalId = getPaneTerminalIdByPaneId("%1");
    useTerminalStore.getState().setActiveTerminal(paneTerminalId);
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%layout-change @1\n");
    routeTmuxTransportOutput(
      transportTerminalId,
      "%output %1 \\033[31;2H\\033[Klive during resize\n"
    );
    expect(
      queueTerminalOutputMock.mock.calls.some(
        ([terminalId, data]) =>
          terminalId === paneTerminalId
          && String(data).includes("live during resize")
      )
    ).toBe(false);

    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 4 0",
        "@1\thappy\t1\t*",
        "%end 4 0",
        "%begin 5 0",
        "@1\t%1\t0\t0\t80\t30\t1\t/Users/bobren\t4\t7\t0\t0",
        "%end 5 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await settleFrontendLayoutTimers();

    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      "capture-pane -p -e -C -t %1\n"
    );
  });

  it("settles the React pane layout before resizing and redrawing a collapsed tmux split", async () => {
    const transportTerminalId = "transport-collapse-settles-layout";
    seedTransportTerminal(transportTerminalId);

    await hydrateSplitWindow(transportTerminalId);
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();
    syncTerminalFrontendSizeMock.mockClear();

    const windowTerminalId = getWindowTerminalIdByWindowId("@1");
    const rightPaneTerminalId = getPaneTerminalIdByPaneId("%2");
    let layoutDuringSync = useLayoutStore.getState().layouts[windowTerminalId];
    syncTerminalFrontendSizeMock.mockImplementation(() => {
      layoutDuringSync = useLayoutStore.getState().layouts[windowTerminalId];
    });

    routeTmuxTransportOutput(transportTerminalId, "%layout-change @1\n");
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 5 0",
        "@1\thappy\t1\t*",
        "%end 5 0",
        "%begin 6 0",
        "@1\t%2\t0\t0\t80\t24\t1\t/Users/bobren/right\t1\t2\t0\t0",
        "%end 6 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(useLayoutStore.getState().layouts[windowTerminalId]).toEqual({
      type: "terminal",
      id: expect.any(String),
      terminalId: rightPaneTerminalId,
    });
    expect(syncTerminalFrontendSizeMock).not.toHaveBeenCalled();

    await settleFrontendLayoutTimers();

    expect(layoutDuringSync).toEqual({
      type: "terminal",
      id: expect.any(String),
      terminalId: rightPaneTerminalId,
    });
    expect(syncTerminalFrontendSizeMock).toHaveBeenCalledWith(
      rightPaneTerminalId,
      80,
      24
    );

    const syncOrder = syncTerminalFrontendSizeMock.mock.invocationCallOrder[0];
    const captureCallIndex = (writeTerminalMock.mock.calls as unknown as Array<[string, string]>).findIndex(
      ([, command]) => command === "capture-pane -p -e -C -t %2\n"
    );
    expect(captureCallIndex).toBeGreaterThanOrEqual(0);
    expect(syncOrder).toBeLessThan(
      writeTerminalMock.mock.invocationCallOrder[captureCallIndex]
    );

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 7 0",
        "right full height",
        "%end 7 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(queueTerminalOutputMock).toHaveBeenCalledWith(
      rightPaneTerminalId,
      "\u001b[0m\u001b[?7l\u001b[H\u001b[2Jright full height\u001b[?7h\u001b[0m\u001b[3;2H",
      { recordActivity: false, replaceBufferedOutput: true }
    );
  });

  it("does not repair full pane history during a layout refresh", async () => {
    const transportTerminalId = "transport-layout-redraw-stale-history";
    seedTransportTerminal(transportTerminalId);

    await hydrateSplitWindow(transportTerminalId);
    writeTerminalMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%layout-change @1\n");
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 5 0",
        "@1\thappy\t1\t*",
        "%end 5 0",
        "%begin 6 0",
        "@1\t%1\t0\t0\t50\t24\t1\t/Users/bobren/left\t4\t7\t0\t8",
        "@1\t%2\t50\t0\t30\t24\t0\t/Users/bobren/right\t1\t2\t0\t0",
        "%end 6 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await settleFrontendLayoutTimers();

    const writes = (writeTerminalMock.mock.calls as unknown as Array<[string, string]>)
      .map(([, data]) => data);
    expect(writes).toContain("capture-pane -p -e -C -t %1\n");
    expect(writes).not.toContain("capture-pane -p -e -C -S -8 -t %1\n");
    expect(writes).not.toContain("capture-pane -p -e -C -S -50000 -t %1\n");
  });

  it("keeps user tmux split drag layout until resize-pane settles", async () => {
    const transportTerminalId = "transport-user-resize-lock";
    seedTransportTerminal(transportTerminalId);

    await hydrateSplitWindow(transportTerminalId);
    writeTerminalMock.mockClear();

    const windowTerminalId = getWindowTerminalIdByWindowId("@1");
    const leftPaneTerminalId = getPaneTerminalIdByPaneId("%1");
    const initialLayout = useLayoutStore.getState().layouts[windowTerminalId];
    expect(initialLayout?.type).toBe("split");
    if (!initialLayout || initialLayout.type !== "split") {
      return;
    }

    beginTmuxPaneResizeByTerminal(leftPaneTerminalId);
    useLayoutStore.getState().setRatio(windowTerminalId, initialLayout.id, 0.75);
    expect(syncTmuxWindowSizeFromPaneTerminal(leftPaneTerminalId)).toBe(false);
    expect(writeTerminalMock).not.toHaveBeenCalledWith(
      transportTerminalId,
      "refresh-client -C 80x24\n"
    );

    routeTmuxTransportOutput(transportTerminalId, "%layout-change @1\n");
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 5 0",
        "@1\thappy\t1\t*",
        "%end 5 0",
        "%begin 6 0",
        "@1\t%1\t0\t0\t40\t24\t1\t/Users/bobren/left\t4\t7\t0\t0",
        "@1\t%2\t40\t0\t40\t24\t0\t/Users/bobren/right\t1\t2\t0\t0",
        "%end 6 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();

    const lockedLayout = useLayoutStore.getState().layouts[windowTerminalId];
    expect(lockedLayout?.type === "split" && lockedLayout.ratio).toBe(0.75);

    expect(resizeTmuxPaneByTerminal(leftPaneTerminalId, "horizontal", 10)).toBe(true);
    expect(writeTerminalMock).toHaveBeenLastCalledWith(
      transportTerminalId,
      "resize-pane -t %1 -R 10\n"
    );
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 7 0",
        "%end 7 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 8 0",
        "@1\thappy\t1\t*",
        "%end 8 0",
        "%begin 9 0",
        "@1\t%1\t0\t0\t50\t24\t1\t/Users/bobren/left\t4\t7\t0\t0",
        "@1\t%2\t50\t0\t30\t24\t0\t/Users/bobren/right\t1\t2\t0\t0",
        "%end 9 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const settledLayout = useLayoutStore.getState().layouts[windowTerminalId];
    expect(settledLayout?.type).toBe("split");
    if (!settledLayout || settledLayout.type !== "split") {
      return;
    }
    expect(settledLayout.ratio).toBeCloseTo(0.625);
  });

  it("inserts Cmd+T tmux windows immediately after the focused tmux window", async () => {
    const transportTerminalId = "transport-new-window-order";
    seedTransportTerminal(transportTerminalId);

    await hydrateTwoWindows(transportTerminalId);
    await Promise.resolve();
    await Promise.resolve();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 20 0",
        "%end 20 0",
        "%begin 21 0",
        "%end 21 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    writeTerminalMock.mockClear();

    const firstWindowTerminalId = getWindowTerminalIdByWindowId("@1");
    const secondWindowTerminalId = getWindowTerminalIdByWindowId("@2");
    const firstPaneTerminalId = getPaneTerminalIdByPaneId("%1");
    const firstNodeId = getNodeIdForTerminalId(firstWindowTerminalId);
    const secondNodeId = getNodeIdForTerminalId(secondWindowTerminalId);
    expect(useProjectStore.getState().nodes.root.children).toEqual([
      "transport-node",
      firstNodeId,
      secondNodeId,
    ]);

    useTerminalStore.getState().setActiveTerminal(firstPaneTerminalId);
    const createPromise = createTmuxWindowForTerminal(firstPaneTerminalId);
    await Promise.resolve();
    expect(writeTerminalMock).toHaveBeenLastCalledWith(
      transportTerminalId,
      "new-window -a -t @1\n"
    );

    routeTmuxTransportOutput(transportTerminalId, "%window-add @3\n");
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 3 0",
        "%end 3 0",
        "%begin 4 0",
        "@3\tthree\t1\t*",
        "%end 4 0",
        "%begin 5 0",
        "@3\t%3\t0\t0\t80\t24\t1\t/Users/bobren/three\t0\t0\t0",
        "%end 5 0",
        "",
      ].join("\n")
    );
    await createPromise;
    await Promise.resolve();
    await Promise.resolve();

    const thirdWindowTerminalId = getWindowTerminalIdByWindowId("@3");
    const thirdPaneTerminalId = getPaneTerminalIdByPaneId("%3");
    const thirdNodeId = getNodeIdForTerminalId(thirdWindowTerminalId);
    expect(useProjectStore.getState().nodes.root.children).toEqual([
      "transport-node",
      firstNodeId,
      thirdNodeId,
      secondNodeId,
    ]);
    expect(useTerminalStore.getState().activeTerminalId).toBe(thirdPaneTerminalId);
  });

  it("does not let tmux session focus notifications activate sibling Dispatcher tabs", async () => {
    const transportTerminalId = "transport-focus-boundary";
    seedTransportTerminal(transportTerminalId);

    await hydrateTwoWindows(transportTerminalId);
    await Promise.resolve();
    await Promise.resolve();

    const firstPaneTerminalId = getPaneTerminalIdByPaneId("%1");
    const secondPaneTerminalId = getPaneTerminalIdByPaneId("%2");
    useTerminalStore.getState().setActiveTerminal(firstPaneTerminalId);
    focusTerminalInstanceMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%session-window-changed $0 @2\n");
    routeTmuxTransportOutput(transportTerminalId, "%window-pane-changed @2 %2\n");
    await Promise.resolve();
    await Promise.resolve();

    expect(useTerminalStore.getState().activeTerminalId).toBe(firstPaneTerminalId);
    expect(focusTerminalInstanceMock).not.toHaveBeenCalledWith(secondPaneTerminalId);
  });

  it("keeps control mode alive when captured pane content contains string terminators", async () => {
    const transportTerminalId = "transport-capture-string-terminator";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { windowTerminalId, paneTerminalId } = getHydratedTmuxIds();

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 3 0",
        `before ${TMUX_CONTROL_END} after`,
        "%end 3 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(useTerminalStore.getState().sessions[transportTerminalId]).toMatchObject({
      backendKind: "tmux-transport",
      tmuxControlSessionId: transportTerminalId,
    });
    expect(useTerminalStore.getState().sessions[windowTerminalId]).toMatchObject({
      backendKind: "tmux-window",
      tmuxControlSessionId: transportTerminalId,
      tmuxWindowId: "@1",
    });
    expect(useTerminalStore.getState().sessions[paneTerminalId]).toMatchObject({
      backendKind: "tmux-pane",
      tmuxControlSessionId: transportTerminalId,
      tmuxPaneId: "%1",
    });
  });

  it("does not send bootstrap commands after tmux exits during a failed attach", async () => {
    const transportTerminalId = "transport-failed-attach";
    seedTransportTerminal(transportTerminalId);

    routeTmuxTransportOutput(transportTerminalId, TMUX_CONTROL_START);
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 1 0",
        "no sessions",
        "%error 1 0",
        "%exit",
        TMUX_CONTROL_END,
      ].join("\n")
    );
    await vi.runOnlyPendingTimersAsync();
    await Promise.resolve();

    expect(writeTerminalMock).not.toHaveBeenCalled();
    expect(useTerminalStore.getState().sessions[transportTerminalId]).toMatchObject({
      backendKind: "local",
      tmuxControlSessionId: undefined,
    });
  });

  it("stops writing once a shell starts answering instead of tmux", async () => {
    // ssh dropped, the remote `smux -CC` died with it, and the PTY fell back
    // to a login shell. Dispatcher kept typing control commands into it for
    // thirty-four minutes — thirty-five queued, none answerable — and the tab
    // just looked frozen.
    const transportTerminalId = "transport-control-stream-lost";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(
      transportTerminalId,
      "zsh: command not found: refresh-client\n"
    );
    await flushMicrotasks();

    // The pane is told, on its own screen, why it stopped moving.
    const notices = (queueTerminalOutputMock.mock.calls as unknown as [string, string][])
      .filter(([, data]) => typeof data === "string" && data.includes("control connection is not answering"));
    expect(notices.length).toBeGreaterThan(0);
    expect(notices[0][0]).toBe(paneTerminalId);

    // And nothing further is written to a stream that cannot answer: typing is
    // held, and the pane says so, rather than queued to arrive all at once.
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();
    await expect(sendInputToTmuxTerminal(paneTerminalId, "ls\r")).resolves.toBe(false);
    expect(writeTerminalMock).not.toHaveBeenCalled();
    const heldNotices = (queueTerminalOutputMock.mock.calls as unknown as [string, string][])
      .filter(([, data]) => typeof data === "string" && data.includes("Typing is not being sent"));
    expect(heldNotices.map(([terminalId]) => terminalId)).toEqual([paneTerminalId]);
  });

  it("picks back up when control mode answers again", async () => {
    // The response has to be reversible: two earlier versions of this
    // detector tore down sessions that were alive.
    const transportTerminalId = "transport-control-stream-returns";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();

    routeTmuxTransportOutput(transportTerminalId, "zsh: command not found: capture-pane\n");
    await flushMicrotasks();
    await expect(sendInputToTmuxTerminal(paneTerminalId, "ls\r")).resolves.toBe(false);

    // A single control-mode notification is proof the far end is back.
    routeTmuxTransportOutput(transportTerminalId, "%window-renamed @1 back\n");
    await flushMicrotasks();

    writeTerminalMock.mockClear();
    void sendInputToTmuxTerminal(paneTerminalId, "ls\r");
    await flushMicrotasks();
    expect(writeTerminalMock).toHaveBeenCalled();
  });

  it("holds typing once the connection has gone quiet with a command out", async () => {
    // A link to one host froze for eighty minutes. Keystrokes written into it
    // waited in the pipe and arrived together when it opened: two Ctrl-Cs
    // typed ten seconds apart reached Claude Code back to back, and it exited.
    const transportTerminalId = "transport-quiet-hold";
    seedTransportTerminal(transportTerminalId);
    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();
    writeTerminalMock.mockClear();
    queueTerminalOutputMock.mockClear();

    void sendInputToTmuxTerminal(paneTerminalId, "/");
    await flushMicrotasks();
    expect(writeTerminalMock).toHaveBeenCalledWith(transportTerminalId, "send-keys -t %1 -H 2f\n");

    // Nothing comes back at all.
    vi.setSystemTime(Date.now() + 6_000);
    writeTerminalMock.mockClear();
    await expect(sendInputToTmuxTerminal(paneTerminalId, "\u0003")).resolves.toBe(false);
    await expect(sendInputToTmuxTerminal(paneTerminalId, "\u0003")).resolves.toBe(false);
    expect(writeTerminalMock).not.toHaveBeenCalled();
    const heldNotices = (queueTerminalOutputMock.mock.calls as unknown as [string, string][])
      .filter(([, data]) => typeof data === "string" && data.includes("Typing is not being sent"));
    // Said once, not once per keystroke.
    expect(heldNotices.map(([terminalId]) => terminalId)).toEqual([paneTerminalId]);

    // The connection answers, and typing goes again.
    routeTmuxTransportOutput(transportTerminalId, "%begin 1 0\n%end 1 0\n");
    await flushMicrotasks();
    void sendInputToTmuxTerminal(paneTerminalId, "x");
    await flushMicrotasks();
    expect(writeTerminalMock).toHaveBeenCalledWith(transportTerminalId, "send-keys -t %1 -H 78\n");
  });

  it("asks a silent connection whether it is still there", async () => {
    // Without asking, a frozen connection looks exactly like idle panes until
    // the user types into it.
    const transportTerminalId = "transport-heartbeat";
    seedTransportTerminal(transportTerminalId);
    await hydrateSingleWindow(transportTerminalId);
    routeTmuxTransportOutput(transportTerminalId, "%window-renamed @1 idle\n");
    await flushMicrotasks();
    writeTerminalMock.mockClear();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(writeTerminalMock).not.toHaveBeenCalledWith(
      transportTerminalId,
      'display-message -p "#{session_id}"\n'
    );

    await vi.advanceTimersByTimeAsync(11_000);
    expect(writeTerminalMock).toHaveBeenCalledWith(
      transportTerminalId,
      'display-message -p "#{session_id}"\n'
    );
  });

  it("renames every terminal the tab is made of, not just the window", async () => {
    // A tmux tab is two sessions: the window, which the sidebar and the detail
    // panel read, and the pane, which the mobile top bar reads because that is
    // what is focused. Patching only the window renamed the tab in some places
    // and not others -- the top bar sat on the old name for ten minutes, until
    // something unrelated re-projected the window and the projection set the
    // pane title as a side effect.
    const transportTerminalId = "transport-rename-fanout";
    seedTransportTerminal(transportTerminalId);
    await hydrateSingleWindow(transportTerminalId);
    const { windowTerminalId, paneTerminalId } = getHydratedTmuxIds();

    routeTmuxTransportOutput(transportTerminalId, "%window-renamed @1 [006/d] pr review\n");
    await flushMicrotasks();

    const sessions = useTerminalStore.getState().sessions;
    expect(sessions[windowTerminalId]?.title).toBe("[006/d] pr review");
    expect(sessions[paneTerminalId]?.title).toBe("[006/d] pr review");
  });

  it("names the tab before tmux confirms a rename", async () => {
    // A rename relayed from a phone is published the moment its handler
    // returns. Waiting for %window-renamed meant that snapshot still had the
    // old name, and the phone heard nothing more until the next save.
    const transportTerminalId = "transport-rename-eager";
    seedTransportTerminal(transportTerminalId);
    await hydrateSingleWindow(transportTerminalId);
    const { windowTerminalId, paneTerminalId } = getHydratedTmuxIds();

    void renameTmuxTerminal(windowTerminalId, "eager name").catch(() => {});

    const sessions = useTerminalStore.getState().sessions;
    expect(sessions[windowTerminalId]?.title).toBe("eager name");
    expect(sessions[paneTerminalId]?.title).toBe("eager name");
    const node = Object.values(useProjectStore.getState().nodes)
      .find((candidate) => candidate.terminalId === windowTerminalId);
    expect(node?.name).toBe("eager name");
    expect(getWrittenTmuxCommands().some((command) => command.includes("rename-window"))).toBe(true);
  });

  it("does not hand an abandoned command's reply to the next one in line", async () => {
    // Giving up on a command does not tell tmux to stop working on it. A
    // laptop asleep for three and a half minutes came back to eighty-eight
    // reply blocks in one breath, and the first of them went to commands
    // queued seconds earlier because the queue had been emptied and those
    // were now at its head -- replies stamped 17:52:46 answering commands
    // sent at 17:56:16. Everything after that answers the wrong question.
    const transportTerminalId = "transport-stall-backlog";
    seedTransportTerminal(transportTerminalId);
    await hydrateTwoWindows(transportTerminalId);
    const secondWindowTerminalId = getWindowTerminalIdByWindowId("@2");

    // A refresh of @1 goes out: two commands, neither answered.
    routeTmuxTransportOutput(transportTerminalId, "%layout-change @1\n");
    await vi.advanceTimersByTimeAsync(50);
    expect(
      getWrittenTmuxCommands().some((command) => command.includes("list-panes -t @1"))
    ).toBe(true);

    // The far end stops speaking control mode, so both are abandoned.
    routeTmuxTransportOutput(
      transportTerminalId,
      "zsh: command not found: list-panes\n"
    );
    await flushMicrotasks();

    // A refresh of @2 is queued after that. (The line above is control-mode
    // traffic, so the stream counts as answering again.)
    writeTerminalMock.mockClear();
    routeTmuxTransportOutput(transportTerminalId, "%layout-change @2\n");
    await vi.advanceTimersByTimeAsync(50);
    expect(
      getWrittenTmuxCommands().some((command) => command.includes("list-panes -t @2"))
    ).toBe(true);

    // Now the backlog lands: the two answers to the abandoned @1 refresh.
    // These must be counted off, not given to the @2 refresh waiting in line.
    completeTmuxCommandWithLines(transportTerminalId, 90, ["@1\tstale\t1\t*"]);
    completeTmuxCommandWithLines(transportTerminalId, 91, [
      "@1\t%1\t0\t0\t80\t24\t1\t/Users/bobren/one\t4\t7\t0",
    ]);
    await flushMicrotasks();

    // And then @2's own answers, which are the ones it should read.
    completeTmuxCommandWithLines(transportTerminalId, 92, ["@2\ttwo-renamed\t0\t-"]);
    completeTmuxCommandWithLines(transportTerminalId, 93, [
      "@2\t%2\t0\t0\t80\t24\t1\t/Users/bobren/two\t1\t2\t0",
    ]);
    await flushMicrotasks();

    // Fed the stale pair, the @2 refresh finds no @2 in it and gives up, and
    // the tab keeps the name it had.
    expect(useTerminalStore.getState().sessions[secondWindowTerminalId]?.title)
      .toBe("two-renamed");
  });

  it("writes off answers that never came", async () => {
    // The debt only makes sense while the answers are still on their way. If
    // the far end died instead they never arrive, and a debt left standing
    // would swallow the first good replies after it -- starving a command,
    // which trips the stall detector a minute later, which owes more.
    const transportTerminalId = "transport-stall-writeoff";
    seedTransportTerminal(transportTerminalId);
    await hydrateTwoWindows(transportTerminalId);
    const secondWindowTerminalId = getWindowTerminalIdByWindowId("@2");

    routeTmuxTransportOutput(transportTerminalId, "%layout-change @1\n");
    await vi.advanceTimersByTimeAsync(50);
    routeTmuxTransportOutput(
      transportTerminalId,
      "zsh: command not found: list-panes\n"
    );
    await flushMicrotasks();

    // Nothing answers them, and the window for expecting it runs out.
    await vi.advanceTimersByTimeAsync(TMUX_OWED_REPLY_WINDOW_MS + 1_000);

    routeTmuxTransportOutput(transportTerminalId, "%layout-change @2\n");
    await vi.advanceTimersByTimeAsync(50);
    completeTmuxCommandWithLines(transportTerminalId, 94, ["@2\ttwo-later\t0\t-"]);
    completeTmuxCommandWithLines(transportTerminalId, 95, [
      "@2\t%2\t0\t0\t80\t24\t1\t/Users/bobren/two\t1\t2\t0",
    ]);
    await flushMicrotasks();

    expect(useTerminalStore.getState().sessions[secondWindowTerminalId]?.title)
      .toBe("two-later");
  });

  it("refuses panes that belong to another window", async () => {
    // A stall abandons every queued command while their replies are still on
    // the way, so the next command reads the previous one's answer. Observed
    // on a resume: `list-panes -t @39` was handed the answer to the
    // session-wide `list-panes -s`, and eight panes from eight windows went
    // into one tab's layout -- "refresh window complete @39, panes: 8".
    // Clicking that tab opened a different tab's pane, and its status dot
    // answered to all eight windows at once.
    //
    // The window half of the same reply is already checked; this is the pane
    // half. Every line names its own window, so nothing else is needed.
    const transportTerminalId = "transport-foreign-panes";
    seedTransportTerminal(transportTerminalId);

    await hydrateTwoWindows(transportTerminalId);
    const firstWindowTerminalId = getWindowTerminalIdByWindowId("@1");
    const firstPaneTerminalId = getPaneTerminalIdByPaneId("%1");
    const secondPaneTerminalId = getPaneTerminalIdByPaneId("%2");

    writeTerminalMock.mockClear();
    routeTmuxTransportOutput(transportTerminalId, "%layout-change @1\n");
    await vi.advanceTimersByTimeAsync(50);
    expect(
      getWrittenTmuxCommands().some((command) => command.includes("list-panes -t @1"))
    ).toBe(true);

    // The window reply is for @1, as asked. The pane reply is the whole
    // server's, as the mis-paired one was.
    completeTmuxCommandWithLines(transportTerminalId, 40, ["@1\tone\t1\t*"]);
    completeTmuxCommandWithLines(transportTerminalId, 41, [
      "@1\t%1\t0\t0\t80\t24\t1\t/Users/bobren/one\t4\t7\t0",
      "@2\t%2\t0\t0\t80\t24\t1\t/Users/bobren/two\t1\t2\t0",
    ]);
    await flushMicrotasks();

    const layout = useLayoutStore.getState().layouts[firstWindowTerminalId];
    expect(layout).toBeDefined();
    expect(findTerminalIds(layout!)).toEqual([firstPaneTerminalId]);
    // And the other window's tab still owns its own pane.
    expect(findTerminalIds(layout!)).not.toContain(secondPaneTerminalId);
  });

  it("keeps the tab when a targeted window query answers with nothing", async () => {
    // Seen in the wild: `display-message -p -t @42` returned zero lines while
    // that window's pane was printing three milliseconds later. Reading the
    // silence as "the window is gone" deleted the tab, its node, its layout
    // and its session — none of it undoable — every time the user clicked
    // another tab.
    const transportTerminalId = "transport-empty-window-snapshot";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { windowTerminalId, paneTerminalId } = getHydratedTmuxIds();

    writeTerminalMock.mockClear();
    routeTmuxTransportOutput(transportTerminalId, "%layout-change @1\n");
    await vi.advanceTimersByTimeAsync(50);
    // The refresh really was issued, so the assertions below are about what
    // was made of the reply rather than about nothing having happened.
    expect(getWrittenTmuxCommands().some((command) => command.includes("display-message -p -t @1")))
      .toBe(true);

    // Both halves of it come back empty.
    completeTmuxCommandWithLines(transportTerminalId, 40, []);
    completeTmuxCommandWithLines(transportTerminalId, 41, []);
    await flushMicrotasks();

    expect(useTerminalStore.getState().sessions[windowTerminalId]).toBeDefined();
    expect(useTerminalStore.getState().sessions[paneTerminalId]).toBeDefined();
    expect(getSidebarTerminalIds()).toContain(windowTerminalId);
  });

  it("keeps existing tmux windows when a full refresh response is not a snapshot", async () => {
    const transportTerminalId = "transport-bad-refresh";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { windowTerminalId, paneTerminalId } = getHydratedTmuxIds();

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 3 0",
        "captured pane content",
        "%end 3 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();

    routeTmuxTransportOutput(transportTerminalId, "%sessions-changed\n");
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 4 0",
        "captured text is not a window snapshot",
        "%end 4 0",
        "%begin 5 0",
        "captured text is not a pane snapshot",
        "%end 5 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(useTerminalStore.getState().sessions[windowTerminalId]).toMatchObject({
      backendKind: "tmux-window",
      tmuxControlSessionId: transportTerminalId,
      tmuxWindowId: "@1",
      title: "happy",
    });
    expect(useTerminalStore.getState().sessions[paneTerminalId]).toMatchObject({
      backendKind: "tmux-pane",
      tmuxControlSessionId: transportTerminalId,
      tmuxPaneId: "%1",
    });
    expect(useLayoutStore.getState().layouts[windowTerminalId]).toBeDefined();
  });

  it("appends newly discovered windows on restore without moving existing sidebar tabs", async () => {
    const transportTerminalId = "transport-restore-order";
    seedTransportTerminal(transportTerminalId);

    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        "window-two": makeTerminalSession("window-two", {
          title: "two",
          backendKind: "tmux-window",
          tmuxWindowId: "@2",
        }),
        local: makeTerminalSession("local", { title: "local" }),
      },
    }));
    useProjectStore.setState((state) => ({
      nodes: {
        ...state.nodes,
        root: {
          ...state.nodes.root,
          children: ["transport-node", "window-two-node", "local-node"],
        },
        "window-two-node": {
          id: "window-two-node",
          type: "terminal",
          name: "two",
          terminalId: "window-two",
          parentId: "root",
        },
        "local-node": {
          id: "local-node",
          type: "terminal",
          name: "local",
          terminalId: "local",
          parentId: "root",
        },
      },
    }));
    useLayoutStore.setState((state) => ({
      layouts: {
        ...state.layouts,
        "window-two": {
          type: "terminal",
          id: "layout-window-two",
          terminalId: "window-two",
        },
        local: {
          type: "terminal",
          id: "layout-local",
          terminalId: "local",
        },
      },
    }));

    routeTmuxTransportOutput(transportTerminalId, TMUX_CONTROL_START);
    await vi.runOnlyPendingTimersAsync();
    await vi.runOnlyPendingTimersAsync();

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 1 0",
        "@1\tone\t0\t-",
        "@2\ttwo\t1\t*",
        "%end 1 0",
        "%begin 2 0",
        "@1\t%1\t0\t0\t80\t24\t1\t/Users/bobren/one\t4\t7\t0",
        "@2\t%2\t0\t0\t80\t24\t1\t/Users/bobren/two\t1\t2\t0",
        "%end 2 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const newWindowNodeId = getNodeIdForTerminalId(getWindowTerminalIdByWindowId("@1"));
    expect(useProjectStore.getState().nodes.root.children).toEqual([
      "transport-node",
      "window-two-node",
      "local-node",
      newWindowNodeId,
    ]);
  });

  it("preserves a historical tab when another tmux server recycles its window id", async () => {
    const transportTerminalId = "transport-recycled-window-id";
    seedTransportTerminal(transportTerminalId);

    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        historical: makeTerminalSession("historical", {
          title: "historical task",
          notes: "keep me",
          backendKind: "tmux-window",
          tmuxWindowId: "@0",
        }),
        "historical-pane": makeTerminalSession("historical-pane", {
          title: "historical task",
          backendKind: "tmux-pane",
          tmuxWindowId: "@0",
          tmuxPaneId: "%0",
        }),
      },
    }));
    useProjectStore.setState((state) => ({
      nodes: {
        ...state.nodes,
        root: {
          ...state.nodes.root,
          children: ["transport-node", "historical-node"],
        },
        "historical-node": {
          id: "historical-node",
          type: "terminal",
          name: "historical task",
          terminalId: "historical",
          parentId: "root",
        },
      },
    }));
    useLayoutStore.setState((state) => ({
      layouts: {
        ...state.layouts,
        historical: {
          type: "terminal",
          id: "layout-historical",
          terminalId: "historical-pane",
        },
      },
    }));

    routeTmuxTransportOutput(transportTerminalId, TMUX_CONTROL_START);
    await vi.runOnlyPendingTimersAsync();
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 1 0",
        "@0\tbash\t1\t*\tnew-host\t/tmp/tmux/default\t$0\t1234",
        "%end 1 0",
        "%begin 2 0",
        "@0\t%0\t0\t0\t80\t24\t1\t/tmp/new\t0\t0\t0\t0",
        "%end 2 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const sessions = useTerminalStore.getState().sessions;
    expect(sessions.historical).toMatchObject({
      title: "historical task",
      notes: "keep me",
      backendKind: "tmux-window",
      tmuxWindowId: "@0",
    });
    expect(sessions.historical.tmuxControlSessionId).toBeUndefined();
    expect(useLayoutStore.getState().layouts.historical).toBeDefined();
    expect(useProjectStore.getState().nodes["historical-node"]).toBeDefined();

    const liveWindow = Object.values(sessions).find((session) =>
      session.backendKind === "tmux-window"
      && session.tmuxControlSessionId === transportTerminalId
    );
    expect(liveWindow).toMatchObject({
      title: "bash",
      tmuxWindowId: "@0",
      tmuxConnectionKey: JSON.stringify([
        "new-host",
        "/tmp/tmux/default",
        "$0",
        "1234",
      ]),
    });
  });

  it("closes a tmux window locally without waiting for an unresponsive SSH server", async () => {
    const transportTerminalId = "transport-optimistic-window-close";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { windowTerminalId, paneTerminalId } = getHydratedTmuxIds();
    const windowNodeId = getNodeIdForTerminalId(windowTerminalId);
    writeTerminalMock.mockClear();

    const closePromise = closeTmuxTerminal(windowTerminalId);

    // The tab goes immediately, without waiting on the server.
    expect(useTerminalStore.getState().sessions[windowTerminalId]).toBeUndefined();
    expect(useTerminalStore.getState().sessions[paneTerminalId]).toBeUndefined();
    expect(useLayoutStore.getState().layouts[windowTerminalId]).toBeUndefined();
    expect(useProjectStore.getState().nodes[windowNodeId]).toBeUndefined();
    await expect(closePromise).resolves.toBe(true);

    // But the window itself is left running, because kill-window cannot be
    // undone and reopening has to have something to reopen.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(writeTerminalMock).not.toHaveBeenCalled();
  });

  it("leaves the window running when the last pane is closed", async () => {
    // Cmd+W closes the pane, and a single-pane tab is a whole tab. It has to
    // be as recoverable as closing the tab from the sidebar.
    const transportTerminalId = "transport-last-pane-close";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { windowTerminalId, paneTerminalId } = getHydratedTmuxIds();
    writeTerminalMock.mockClear();

    await expect(closeTmuxTerminal(paneTerminalId)).resolves.toBe(true);
    expect(useTerminalStore.getState().sessions[windowTerminalId]).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(writeTerminalMock).not.toHaveBeenCalled();
  });

  it("adopts the existing tabs when a second client attaches to the same server", async () => {
    // `smux -CC a` from a second terminal, usually because the first one looks
    // wedged. tmux is happy to have both clients; Dispatcher used to answer by
    // showing every window twice, both tabs live and both streaming the same
    // pane, because a tab already bound to a control session was never
    // considered adoptable.
    const first = "transport-attach-first";
    const second = "transport-attach-second";
    const windowLine = "@1\thappy\t1\t*\tgpu-dev\t/tmp/smux-1081/default\t$0\t1788974979";
    const paneLine = "@1\t%1\t0\t0\t80\t24\t1\t/home/dev\t4\t7\t0";

    const attach = async (transportTerminalId: string) => {
      routeTmuxTransportOutput(transportTerminalId, TMUX_CONTROL_START);
      await vi.runOnlyPendingTimersAsync();
      await vi.runOnlyPendingTimersAsync();
      routeTmuxTransportOutput(
        transportTerminalId,
        ["%begin 1 0", windowLine, "%end 1 0", "%begin 2 0", paneLine, "%end 2 0", ""].join("\n")
      );
      await Promise.resolve();
      await Promise.resolve();
      await vi.runOnlyPendingTimersAsync();
    };

    seedTransportTerminal(first);
    useTerminalStore.setState((state) => ({
      sessions: { ...state.sessions, [second]: makeTerminalSession(second) },
    }));
    useProjectStore.setState((state) => ({
      nodes: {
        ...state.nodes,
        root: { ...state.nodes.root, children: ["transport-node", "second-transport-node"] },
        "second-transport-node": {
          id: "second-transport-node",
          type: "terminal",
          name: "Shell",
          terminalId: second,
          parentId: "root",
        },
      },
    }));

    await attach(first);
    const windowTerminalId = getWindowTerminalIdByWindowId("@1");

    await attach(second);

    const windowTabs = Object.entries(useTerminalStore.getState().sessions).filter(
      ([, s]) => s.backendKind === "tmux-window" && s.tmuxWindowId === "@1"
    );
    expect(windowTabs).toHaveLength(1);
    // The same tab, so its notes, position and scrollback survive the reattach.
    expect(windowTabs[0][0]).toBe(windowTerminalId);
    // And it is the new client driving it.
    expect(windowTabs[0][1].tmuxControlSessionId).toBe(second);
  });

  describe("saved tabs with no connection when the app starts", () => {
    const identity = "gpu-dev\t/tmp/smux-1081/default\t$0\t1788974979";
    const connectionKey = JSON.stringify(["gpu-dev", "/tmp/smux-1081/default", "$0", "1788974979"]);
    const command = "et gpu-dev:8080 -c 'smux -CC a'";

    /**
     * The workspace as it is after the machine restarts: two tabs of one
     * server, saved with the way back to it, and nothing behind them. The
     * user was on the second.
     */
    function seedSavedTabs() {
      useProjectStore.setState({
        projects: {
          project: { id: "project", name: "Project", cwd: "/tmp", rootGroupId: "root", expanded: true },
        },
        projectOrder: ["project"],
        activeProjectId: "project",
        nodes: {
          root: { id: "root", type: "group", name: "Project", parentId: null, children: ["node-one", "node-two"] },
          "node-one": { id: "node-one", type: "terminal", name: "one", terminalId: "saved-one", parentId: "root" },
          "node-two": { id: "node-two", type: "terminal", name: "two", terminalId: "saved-two", parentId: "root" },
        },
      });
      useTerminalStore.setState({
        sessions: {
          "saved-one": makeTerminalSession("saved-one", {
            title: "one",
            notes: "what one is for",
            backendKind: "tmux-window",
            tmuxWindowId: "@1",
            tmuxConnectionKey: connectionKey,
            tmuxReconnectCommand: command,
          }),
          "saved-two": makeTerminalSession("saved-two", {
            title: "two",
            backendKind: "tmux-window",
            tmuxWindowId: "@2",
            tmuxConnectionKey: connectionKey,
            tmuxReconnectCommand: command,
          }),
        },
        activeTerminalId: "saved-two",
      });
      useLayoutStore.setState({
        layouts: {
          "saved-one": createLeaf("saved-one"),
          "saved-two": createLeaf("saved-two"),
        },
      });
    }

    function reconnectTabId(): string {
      const tab = Object.values(useTerminalStore.getState().sessions).find(
        (session) => session.isTmuxReconnectTab
      );
      expect(tab).toBeDefined();
      return tab!.id;
    }

    /** The server answers the attach: control mode, then its windows and panes. */
    async function serverAttaches(transportTerminalId: string) {
      routeTmuxTransportOutput(transportTerminalId, TMUX_CONTROL_START);
      await vi.runOnlyPendingTimersAsync();
      await vi.runOnlyPendingTimersAsync();
      routeTmuxTransportOutput(
        transportTerminalId,
        [
          "%begin 1 0",
          // The server's own current window is the first; the user is on the second.
          `@1\tone\t1\t*\t${identity}\t3.2a\t0.3.5`,
          `@2\ttwo\t0\t-\t${identity}\t3.2a\t0.3.5`,
          "%end 1 0",
          "%begin 2 0",
          "@1\t%1\t0\t0\t80\t24\t1\t/home/dev/one\t4\t7\t0",
          "@2\t%2\t0\t0\t80\t24\t1\t/home/dev/two\t1\t2\t0",
          "%end 2 0",
          "",
        ].join("\n")
      );
      await vi.advanceTimersByTimeAsync(0);
    }

    it("reconnects them by itself and leaves the user on the tab they were on", async () => {
      seedSavedTabs();

      expect(reconnectSavedTmuxConnections("startup")).toBe(1);
      await vi.advanceTimersByTimeAsync(100);

      // The command is typed into a shell of its own that is not in the sidebar.
      const transport = reconnectTabId();
      expect(writeTerminalMock).toHaveBeenCalledWith(transport, buildReconnectShellLine(command));
      expect(getSidebarTerminalIds()).toEqual(["saved-one", "saved-two"]);
      expect(useTmuxReconnectStore.getState().byConnection[connectionKey]).toMatchObject({
        phase: "connecting",
        host: "gpu-dev",
      });
      writeTerminalMock.mockClear();

      getTerminalForegroundArgvMock.mockResolvedValue(["et", "gpu-dev:8080", "-c", "smux -CC a"]);
      await serverAttaches(transport);

      // The saved tabs are the tabs again -- the same ones, with what was
      // written on them -- and no second copy of either was made.
      const sessions = useTerminalStore.getState().sessions;
      expect(sessions["saved-one"]).toMatchObject({
        tmuxControlSessionId: transport,
        notes: "what one is for",
        tmuxReconnectCommand: command,
      });
      expect(sessions["saved-two"]).toMatchObject({ tmuxControlSessionId: transport });
      expect(
        Object.values(sessions).filter((session) => session.backendKind === "tmux-window")
      ).toHaveLength(2);
      expect(getSidebarTerminalIds()).toEqual(["saved-one", "saved-two"]);

      // The shell that carried the command is the connection now: kept, out
      // of the sidebar, and no longer something to clear away at next start.
      expect(sessions[transport]).toMatchObject({ backendKind: "tmux-transport" });
      expect(sessions[transport].isTmuxReconnectTab).toBeUndefined();
      expect(useTmuxReconnectStore.getState().byConnection).toEqual({});

      // The user is still on "two", and tmux has been told so, rather than
      // the screen being moved to the window tmux remembered.
      const activeTerminalId = useTerminalStore.getState().activeTerminalId!;
      expect(findTerminalIds(useLayoutStore.getState().layouts["saved-two"])).toContain(activeTerminalId);
      expect(getWrittenTmuxCommands()).toContain("select-window -t @2\n");
    });

    it("brings a waiting prompt to the user, and puts them back once it is answered", async () => {
      seedSavedTabs();
      reconnectSavedTmuxConnections("startup");
      await vi.advanceTimersByTimeAsync(100);
      const transport = reconnectTabId();
      expect(useTerminalStore.getState().activeTerminalId).toBe("saved-two");

      // The command gets as far as a passcode prompt, in a tab nobody can see.
      readTerminalScrollbackTextMock.mockImplementation((terminalId: string) =>
        terminalId === transport ? "(me@gpu-dev) Duo two-factor login for me\nPasscode:" : ""
      );
      await vi.advanceTimersByTimeAsync(1_000);

      expect(useTerminalStore.getState().activeTerminalId).toBe(transport);
      expect(getSidebarTerminalIds()).toEqual(["saved-one", "saved-two", transport]);
      writeTerminalMock.mockClear();

      // It is answered, and the server attaches.
      readTerminalScrollbackTextMock.mockReturnValue("");
      await serverAttaches(transport);

      // Back on the tab they were taken from -- not on the window the server
      // remembered -- and the tab that carried the prompt is out of the way.
      const activeTerminalId = useTerminalStore.getState().activeTerminalId!;
      expect(findTerminalIds(useLayoutStore.getState().layouts["saved-two"])).toContain(activeTerminalId);
      expect(getWrittenTmuxCommands()).toContain("select-window -t @2\n");
      expect(getSidebarTerminalIds()).toEqual(["saved-one", "saved-two"]);
      expect(useTmuxReconnectStore.getState().byConnection).toEqual({});
    });

    it("follows tmux to its current window when the user attached by hand", async () => {
      // The same attach, typed by the user in a tab they are looking at: that
      // tab turns into the connection, so there is nowhere to leave them.
      seedSavedTabs();
      const transport = "typed-by-hand";
      useTerminalStore.setState((state) => ({
        sessions: { ...state.sessions, [transport]: makeTerminalSession(transport) },
        activeTerminalId: transport,
      }));
      useProjectStore.setState((state) => ({
        nodes: {
          ...state.nodes,
          root: { ...state.nodes.root, children: ["node-one", "node-two", "node-hand"] },
          "node-hand": { id: "node-hand", type: "terminal", name: "Shell", terminalId: transport, parentId: "root" },
        },
      }));
      useLayoutStore.setState((state) => ({
        layouts: { ...state.layouts, [transport]: createLeaf(transport) },
      }));

      await serverAttaches(transport);

      const activeTerminalId = useTerminalStore.getState().activeTerminalId!;
      expect(findTerminalIds(useLayoutStore.getState().layouts["saved-one"])).toContain(activeTerminalId);
      expect(getWrittenTmuxCommands()).not.toContain("select-window -t @2\n");
    });

    it("saves the way back on a tab opened after the connection came up", async () => {
      const transportTerminalId = "transport-records-way-back";
      seedTransportTerminal(transportTerminalId);
      getTerminalForegroundArgvMock.mockResolvedValue(["et", "-x", "gpu-dev:8080"]);

      await serverAttaches(transportTerminalId);

      const expected = "et -x gpu-dev:8080 -c 'smux -CC a'";
      expect(getTerminalForegroundArgvMock).toHaveBeenCalledWith(transportTerminalId);
      const windowTabs = () =>
        Object.values(useTerminalStore.getState().sessions).filter(
          (session) => session.backendKind === "tmux-window"
        );
      expect(windowTabs().map((session) => session.tmuxReconnectCommand)).toEqual([expected, expected]);

      // A third window appears on the server.
      routeTmuxTransportOutput(transportTerminalId, "%window-add @3\n");
      await vi.runOnlyPendingTimersAsync();
      const written = getWrittenTmuxCommands();
      const windowQuery = written.findIndex((line) => line.includes("-t @3") && line.includes("#{window_id}"));
      const paneQuery = written.findIndex((line) => line.startsWith("list-panes -t @3"));
      expect(windowQuery).toBeGreaterThanOrEqual(0);
      expect(paneQuery).toBeGreaterThanOrEqual(0);
      // Answered in the order they were asked: tmux numbers its replies from
      // one, and these follow the two the attach asked.
      const replies: Record<number, string[]> = {
        [windowQuery]: [`@3\tthree\t0\t-\t${identity}\t3.2a\t0.3.5`],
        [paneQuery]: ["@3\t%3\t0\t0\t80\t24\t1\t/home/dev/three\t0\t0\t0"],
      };
      for (let index = 2; index < written.length; index += 1) {
        const commandId = index + 1;
        routeTmuxTransportOutput(
          transportTerminalId,
          [`%begin ${commandId} 0`, ...(replies[index] ?? [""]), `%end ${commandId} 0`, ""].join("\n")
        );
        await vi.advanceTimersByTimeAsync(0);
      }

      expect(windowTabs()).toHaveLength(3);
      expect(windowTabs().map((session) => session.tmuxReconnectCommand)).toEqual([
        expected,
        expected,
        expected,
      ]);
    });
  });

  it("clears a duplicate tab left in the store by an earlier run", async () => {
    // The healing half. A session recovered from the store comes back with its
    // windows already in hand, so it never runs create-or-adopt -- and that is
    // precisely the session holding one half of a duplicate that an earlier
    // run saved. Without pruning outside that branch the leftover tab sits in
    // the sidebar forever, pointing at a window another tab already shows.
    const transportTerminalId = "transport-duplicate-cleanup";
    const connectionKey = JSON.stringify([
      "gpu-dev",
      "/tmp/smux-1081/default",
      "$0",
      "1788974979",
    ]);
    const windowLine = "@1\thappy\t1\t*\tgpu-dev\t/tmp/smux-1081/default\t$0\t1788974979";
    const paneLine = "@1\t%1\t0\t0\t80\t24\t1\t/home/dev\t4\t7\t0";

    seedTransportTerminal(transportTerminalId);
    routeTmuxTransportOutput(transportTerminalId, TMUX_CONTROL_START);
    await vi.runOnlyPendingTimersAsync();
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      ["%begin 1 0", windowLine, "%end 1 0", "%begin 2 0", paneLine, "%end 2 0", ""].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await vi.runOnlyPendingTimersAsync();

    const keptTerminalId = getWindowTerminalIdByWindowId("@1");

    // The copy a duplicated run left behind: same server, same window, bound
    // to nothing.
    useTerminalStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        duplicate: makeTerminalSession("duplicate", {
          title: "happy",
          backendKind: "tmux-window",
          tmuxWindowId: "@1",
          tmuxConnectionKey: connectionKey,
        }),
        "duplicate-pane": makeTerminalSession("duplicate-pane", {
          title: "happy",
          backendKind: "tmux-pane",
          tmuxWindowId: "@1",
          tmuxPaneId: "%1",
          tmuxConnectionKey: connectionKey,
        }),
      },
    }));
    useProjectStore.setState((state) => ({
      nodes: {
        ...state.nodes,
        root: {
          ...state.nodes.root,
          children: [...(state.nodes.root.children ?? []), "duplicate-node"],
        },
        "duplicate-node": {
          id: "duplicate-node",
          type: "terminal",
          name: "happy",
          terminalId: "duplicate",
          parentId: "root",
        },
      },
    }));
    useLayoutStore.setState((state) => ({
      layouts: {
        ...state.layouts,
        duplicate: { type: "terminal", id: "layout-duplicate", terminalId: "duplicate-pane" },
      },
    }));

    // Settle the initial pane capture so the refresh replies below line up
    // with the refresh's own two commands.
    routeTmuxTransportOutput(transportTerminalId, ["%begin 3 0", "%end 3 0", ""].join("\n"));
    await Promise.resolve();
    await Promise.resolve();

    routeTmuxTransportOutput(transportTerminalId, "%window-add @1\n");
    await vi.runOnlyPendingTimersAsync();
    routeTmuxTransportOutput(
      transportTerminalId,
      ["%begin 4 0", windowLine, "%end 4 0", "%begin 5 0", paneLine, "%end 5 0", ""].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await vi.runOnlyPendingTimersAsync();

    const sessions = useTerminalStore.getState().sessions;
    expect(Object.keys(sessions)).not.toContain("duplicate");
    expect(Object.keys(sessions)).not.toContain("duplicate-pane");
    expect(useProjectStore.getState().nodes["duplicate-node"]).toBeUndefined();
    expect(useLayoutStore.getState().layouts.duplicate).toBeUndefined();
    // The real tab is untouched.
    expect(sessions[keptTerminalId]).toBeDefined();
  });

  it("points input at a tab's pane rather than at the tab itself", async () => {
    // A phone addresses the tab it is looking at, and a tmux tab's terminal is
    // the window: the sidebar row, which owns the layout and no process. Input
    // sent there reached a terminal with no PTY and was lost to a swallowed
    // write error -- the text button on mobile appearing to do nothing at all.
    const transportTerminalId = "transport-window-input-target";
    seedTransportTerminal(transportTerminalId);
    await hydrateSingleWindow(transportTerminalId);
    const { windowTerminalId, paneTerminalId } = getHydratedTmuxIds();

    expect(getActivePaneTerminalIdForWindowTerminal(windowTerminalId)).toBe(paneTerminalId);
    // A pane is already the right target, and an unknown id is nobody's tab.
    expect(getActivePaneTerminalIdForWindowTerminal(paneTerminalId)).toBeNull();
    expect(getActivePaneTerminalIdForWindowTerminal("not-a-terminal")).toBeNull();
  });

  it("paints a repair that keeps losing the race to live output", () => {
    // A repair is only scheduled once the frame is already wrong, and the
    // diff-rendering TUIs in these panes rewrite only the cells they believe
    // changed -- so no later write fixes it on its own. A pane running a
    // spinner writes faster than the capture round trip, so refusing every
    // raced capture leaves the duplicate line on screen for as long as the
    // pane stays busy. Observed: every attempt raced across two minutes.
    expect(shouldPaintRacedVisibleRedraw(0)).toBe(false);
    expect(shouldPaintRacedVisibleRedraw(3)).toBe(false);
    expect(shouldPaintRacedVisibleRedraw(4)).toBe(true);
    expect(shouldPaintRacedVisibleRedraw(40)).toBe(true);
  });

  it("does not let a recovered control stream read as activity", async () => {
    // A stall lasting a single second turned every tab on one server green at
    // once -- five of them, none of which had produced any output. Coming back
    // repaints every pane from a fresh capture, and the status sampler cannot
    // tell a repaint from news.
    const transportTerminalId = "transport-stall-recovery";
    seedTransportTerminal(transportTerminalId);
    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId, windowTerminalId } = getHydratedTmuxIds();

    // The far end stops speaking control mode: a shell answering one of our
    // own commands is the unambiguous form of that.
    routeTmuxTransportOutput(
      transportTerminalId,
      "zsh: command not found: refresh-client\n"
    );
    await Promise.resolve();
    // The stall is what puts the notice in the pane, so this is also the check
    // that the setup did what it meant to.
    expect(queueTerminalOutputMock).toHaveBeenCalled();
    clearStatusResizeSuppressionsForTests();

    // And then speaks it again.
    routeTmuxTransportOutput(transportTerminalId, "%output %1 back\n");
    await Promise.resolve();

    expect(getActiveStatusResizeSuppression([paneTerminalId])?.reason).toBe(
      "control-stream-recovered"
    );
    expect(getActiveStatusResizeSuppression([windowTerminalId])?.reason).toBe(
      "control-stream-recovered"
    );
  });

  it("does not let its own stall notice read as activity either", async () => {
    // The other end of the same stall. Going away writes a notice into every
    // pane on the server, and that write counted as output: one hiccup marked
    // nine tabs as having just produced something in the same second, and
    // twenty seconds later eight of them claimed attention together. None had
    // run anything -- the only thing that had happened was Dispatcher saying
    // the connection was gone.
    //
    // Worse than the repaint on the way back, which a capture can at least
    // reconsider: a notice is not in any pane's grid, so no comparison ever
    // takes it back.
    const transportTerminalId = "transport-stall-notice";
    seedTransportTerminal(transportTerminalId);
    await hydrateSingleWindow(transportTerminalId);
    queueTerminalOutputMock.mockClear();

    routeTmuxTransportOutput(
      transportTerminalId,
      "zsh: command not found: refresh-client\n"
    );
    await Promise.resolve();

    const noticeCalls = queueTerminalOutputMock.mock.calls.filter(
      (call) =>
        typeof call[1] === "string" && call[1].includes("control connection is not answering")
    );
    // The pane still shows it -- that is the whole point of writing it.
    expect(noticeCalls.length).toBeGreaterThan(0);
    for (const [, , options] of noticeCalls) {
      expect(options?.recordActivity).toBe(false);
    }
  });

  it("stops a talkative pane deferring its own sample forever", () => {
    // The debounce is reset by every chunk. That is right for a pane that
    // pauses and starves the sample completely for one that does not: a pane
    // emitting 28KB every five seconds managed eleven samples in a day. The
    // sample is what decides whether the output meant anything, so until it
    // runs the activity timestamp stands and the tab reads busy for as long as
    // it keeps talking.
    const requestedDelayMs = 350;

    // Fresh request: the full debounce, as before.
    expect(resolveBackgroundRefreshDelayMs({ requestedDelayMs, waitedMs: 0 })).toBe(350);
    // Still inside the ceiling: still the full debounce.
    expect(resolveBackgroundRefreshDelayMs({ requestedDelayMs, waitedMs: 3_000 })).toBe(350);
    // Near it: only the remainder, so the ceiling is not overshot.
    expect(resolveBackgroundRefreshDelayMs({ requestedDelayMs, waitedMs: 4_800 })).toBe(200);
    // Past it: now, whatever else arrives.
    expect(resolveBackgroundRefreshDelayMs({ requestedDelayMs, waitedMs: 5_000 })).toBe(0);
    expect(resolveBackgroundRefreshDelayMs({ requestedDelayMs, waitedMs: 60_000 })).toBe(0);
  });

  it("refuses a window size taken from a pane mid-layout", async () => {
    // A ResizeObserver measured a pane at 42 pixels while the layout settled,
    // which is five columns. Two of the three paths into the resize did not
    // check, so that went to tmux as a real size: it reflowed the pane to five
    // columns and back forty times, and the tab's spinner sat frozen while it
    // churned. The check belongs where it cannot be skipped.
    const transportTerminalId = "transport-unusable-resize";
    seedTransportTerminal(transportTerminalId);
    await hydrateSingleWindow(transportTerminalId);
    const { paneTerminalId } = getHydratedTmuxIds();
    writeTerminalMock.mockClear();

    // 42px across a 7.8px cell: what the observer actually reported.
    getTerminalViewportSizeMock.mockReturnValue({ width: 42.5625, height: 1018 });
    syncTmuxWindowSizeFromPaneTerminal(paneTerminalId);
    await vi.advanceTimersByTimeAsync(50);

    expect(getWrittenTmuxCommands().some((command) => command.includes("refresh-client"))).toBe(
      false
    );
  });

  it("kills a closed window once its grace period runs out", async () => {
    const transportTerminalId = "transport-closed-tab-reap";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { windowTerminalId } = getHydratedTmuxIds();
    await closeTmuxTerminal(windowTerminalId);
    writeTerminalMock.mockClear();

    // Nothing yet: the deadline is a day away.
    reapExpiredClosedTmuxTabs();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(writeTerminalMock).not.toHaveBeenCalled();

    vi.setSystemTime(Date.now() + CLOSED_TAB_TTL_MS + 1);
    reapExpiredClosedTmuxTabs();
    await vi.advanceTimersByTimeAsync(0);
    expect(getWrittenTmuxCommand(0)).toBe("kill-window -t @1\n");
  });

  it("keeps an expired closed tab remembered until the kill is confirmed", async () => {
    // The kill is optimistic and everything tracking it — the retry timers,
    // the projection tombstone — lives in memory. Forgetting the stored entry
    // before the server has answered means a kill that never lands leaves the
    // window alive with nothing left to suppress it, and the tab the user
    // closed yesterday walks back in on the next attach.
    const transportTerminalId = "transport-closed-tab-reap-unconfirmed";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { windowTerminalId } = getHydratedTmuxIds();
    await closeTmuxTerminal(windowTerminalId);
    writeTerminalMock.mockClear();

    vi.setSystemTime(Date.now() + CLOSED_TAB_TTL_MS + 1);
    reapExpiredClosedTmuxTabs();
    await vi.advanceTimersByTimeAsync(0);
    expect(getWrittenTmuxCommand(0)).toBe("kill-window -t @1\n");

    // Nothing has come back yet, so the window must be assumed alive.
    expect(listClosedTabs().map(closedTabId)).toContain("@1");

    await answerPendingTmuxCommands(transportTerminalId, [42]);
    expect(listClosedTabs().map(closedTabId)).not.toContain("@1");
  });

  it("reopens the most recently closed window", async () => {
    const transportTerminalId = "transport-closed-tab-reopen";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { windowTerminalId } = getHydratedTmuxIds();
    await closeTmuxTerminal(windowTerminalId);
    expect(useTerminalStore.getState().sessions[windowTerminalId]).toBeUndefined();
    writeTerminalMock.mockClear();

    // The window was never killed, so reopening is a matter of asking tmux to
    // describe it again rather than rebuilding it from anything remembered.
    const reopened = reopenLastClosedTmuxTab();
    await vi.advanceTimersByTimeAsync(0);
    expect(getWrittenTmuxCommand(0)).toContain("display-message -p -t @1");

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 40 0",
        "@1\thappy\t1\t*",
        "%end 40 0",
        "%begin 41 0",
        "@1\t%1\t0\t0\t80\t24\t1\t/Users/bobren\t4\t7\t0",
        "%end 41 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    // The refresh captures the pane before it finishes, so the reopen is not
    // done until that reply lands too.
    await answerPendingTmuxCommands(transportTerminalId, [42, 43]);
    await expect(reopened).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(50);

    const restored = getHydratedTmuxIds();
    expect(useTerminalStore.getState().sessions[restored.windowTerminalId]).toBeDefined();
    expect(useTerminalStore.getState().sessions[restored.paneTerminalId]).toBeDefined();
    // The row is back in the sidebar, not merely in the stores. A window that
    // is not in the session's order never gets attached to its parent, so the
    // tab comes back with nowhere to appear.
    expect(getSidebarTerminalIds()).toContain(restored.windowTerminalId);
    // And you are in it. A tab that returns to its own place among twenty
    // others, with nothing else moving, reads as the shortcut having failed.
    expect(useTerminalStore.getState().activeTerminalId).toBe(restored.paneTerminalId);
  });

  it("brings a reopened window's notes back with it", async () => {
    // The window comes back as a new terminal, and a new terminal has nothing
    // written in it. Before, the program returned and the notes did not.
    const transportTerminalId = "transport-closed-tab-notes";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { windowTerminalId, paneTerminalId } = getHydratedTmuxIds();
    useTerminalStore.getState().updateNotes(windowTerminalId, "waiting on the CI rerun");
    useTerminalStore.getState().updateNotes(paneTerminalId, "pane scratch");
    useTerminalStore.getState().patchSession(windowTerminalId, { notifyOnInaction: true });
    await closeTmuxTerminal(windowTerminalId);
    writeTerminalMock.mockClear();

    const reopened = reopenLastClosedTmuxTab();
    await vi.advanceTimersByTimeAsync(0);
    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 40 0",
        "@1\thappy\t1\t*",
        "%end 40 0",
        "%begin 41 0",
        "@1\t%1\t0\t0\t80\t24\t1\t/Users/bobren\t4\t7\t0",
        "%end 41 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    await answerPendingTmuxCommands(transportTerminalId, [42, 43]);
    await expect(reopened).resolves.toBe(true);

    const restored = getHydratedTmuxIds();
    expect(restored.windowTerminalId).not.toBe(windowTerminalId);
    const sessions = useTerminalStore.getState().sessions;
    expect(sessions[restored.windowTerminalId].notes).toBe("waiting on the CI rerun");
    expect(sessions[restored.windowTerminalId].notifyOnInaction).toBe(true);
    expect(sessions[restored.paneTerminalId].notes).toBe("pane scratch");
  });

  it("keeps a closed tab hidden when tmux -CC reattaches", async () => {
    seedTransportTerminal("transport-tombstone");
    await hydrateTwoIdentifiedWindows("transport-tombstone");
    expect(getProjectedWindowIds()).toEqual(["@1", "@2"]);

    await closeTmuxTerminal(getWindowTerminalIdByWindowId("@2"));
    expect(getProjectedWindowIds()).toEqual(["@1"]);

    // A fresh ssh and `tmux -CC a`: the same server, still listing the window
    // that was closed, because closing deliberately left it running. "I closed
    // that" has to outlast the connection it was said on.
    seedTransportTerminal("transport-tombstone-reattach");
    await hydrateTwoIdentifiedWindows("transport-tombstone-reattach");
    expect(getProjectedWindowIds()).toEqual(["@1"]);
  });

  it("keeps a closed tab hidden on a server that reports no identity", async () => {
    // An older tmux gives no host/socket/session fields, so the tombstone has
    // nothing durable to key on. Hiding by window id alone is the best answer
    // available, and better than the tab coming back.
    const transportTerminalId = "transport-tombstone-anonymous";
    seedTransportTerminal(transportTerminalId);
    await hydrateSingleWindow(transportTerminalId);
    await closeTmuxTerminal(getWindowTerminalIdByWindowId("@1"));
    expect(getProjectedWindowIds()).toEqual([]);

    seedTransportTerminal("transport-tombstone-anonymous-reattach");
    await hydrateSingleWindow("transport-tombstone-anonymous-reattach");
    expect(getProjectedWindowIds()).toEqual([]);
  });

  it("stops hiding a window once its tab has been reopened", async () => {
    seedTransportTerminal("transport-tombstone-revived");
    await hydrateTwoIdentifiedWindows("transport-tombstone-revived");
    await closeTmuxTerminal(getWindowTerminalIdByWindowId("@2"));

    const reopened = reopenLastClosedTmuxTab();
    await vi.advanceTimersByTimeAsync(0);
    routeTmuxTransportOutput(
      "transport-tombstone-revived",
      [
        "%begin 40 0",
        "@2\ttwo\t0\t-\thost\t/tmp/tmux-501/default\t$0\t1786482454",
        "%end 40 0",
        "%begin 41 0",
        "@2\t%2\t0\t0\t80\t24\t1\t/Users/bobren/two\t1\t2\t0",
        "%end 41 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();
    // The refresh captures the pane before it finishes, so the reopen is not
    // done until that reply lands too.
    await answerPendingTmuxCommands("transport-tombstone-revived", [42, 43]);
    await expect(reopened).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(getProjectedWindowIds()).toEqual(["@1", "@2"]);
    // Back in its own place, below the tab it used to sit under.
    expect(getSidebarTerminalIds()).toEqual([
      getWindowTerminalIdByWindowId("@1"),
      getWindowTerminalIdByWindowId("@2"),
    ]);

    // And the tombstone is gone, so a later reattach does not re-hide it.
    seedTransportTerminal("transport-tombstone-revived-reattach");
    await hydrateTwoIdentifiedWindows("transport-tombstone-revived-reattach");
    expect(getProjectedWindowIds()).toEqual(["@1", "@2"]);
  });

  it("brings the tab back disconnected when the server cannot be reached", async () => {
    // Reopening is often only to look at a tab again, which needs nothing from
    // the server. Refusing left the shortcut doing nothing while the newest
    // closed tab sat on a dead connection, with every older one behind it.
    const transportTerminalId = "transport-reopen-unreachable";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { windowTerminalId } = getHydratedTmuxIds();
    useTerminalStore.getState().patchSession(windowTerminalId, { notes: "why this tab exists" });
    const nodeId = Object.values(useProjectStore.getState().nodes)
      .find((node) => node.terminalId === windowTerminalId)!.id;
    useProjectStore.getState().updateNodeDescription(nodeId, "the description");
    await closeTmuxTerminal(windowTerminalId);
    expect(listClosedTabs()).toHaveLength(1);

    // The far end stops speaking control mode.
    routeTmuxTransportOutput(transportTerminalId, "zsh: command not found: capture-pane\n");
    await flushMicrotasks();

    await expect(reopenLastClosedTmuxTab()).resolves.toBe(true);
    expect(listClosedTabs()).toEqual([]);

    const reopened = Object.values(useTerminalStore.getState().sessions).find(
      (value) => value.backendKind === "tmux-window" && value.tmuxWindowId === "@1"
    )!;
    // Disconnected: no control session, so re-attaching adopts it.
    expect(reopened.tmuxControlSessionId).toBeUndefined();
    expect(reopened.notes).toBe("why this tab exists");
    const row = Object.values(useProjectStore.getState().nodes)
      .find((node) => node.terminalId === reopened.id)!;
    expect(row.description).toBe("the description");
    expect(useProjectStore.getState().nodes[row.parentId!]?.children).toContain(row.id);
  });

  it("stops offering a tab whose window the server says is gone", async () => {
    // The opposite case: the server answers and the window is not there.
    // Holding on to it would block every older tab behind something that can
    // never come back.
    const transportTerminalId = "transport-reopen-vanished";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { windowTerminalId } = getHydratedTmuxIds();
    await closeTmuxTerminal(windowTerminalId);

    const reopened = reopenLastClosedTmuxTab();
    await vi.advanceTimersByTimeAsync(0);
    // An answer with no window in it.
    completeTmuxCommandWithLines(transportTerminalId, 40, []);
    completeTmuxCommandWithLines(transportTerminalId, 41, []);
    await expect(reopened).resolves.toBe(false);

    expect(listClosedTabs()).toHaveLength(0);
  });

  it("reports that there is nothing to reopen", async () => {
    // Pressing the shortcut with an empty list should stay silent rather than
    // appear to have done something.
    await expect(reopenLastClosedTmuxTab()).resolves.toBe(false);
  });

  it("keeps an optimistically closed tmux pane hidden from a stale refresh", async () => {
    const transportTerminalId = "transport-optimistic-pane-close";
    seedTransportTerminal(transportTerminalId);

    await hydrateSplitWindow(transportTerminalId);
    const windowTerminalId = getWindowTerminalIdByWindowId("@1");
    const leftPaneTerminalId = getPaneTerminalIdByPaneId("%1");
    const rightPaneTerminalId = getPaneTerminalIdByPaneId("%2");
    writeTerminalMock.mockClear();

    // Start a refresh before closing. Its response still contains the pane,
    // exactly like a delayed SSH connection delivering an old snapshot.
    routeTmuxTransportOutput(transportTerminalId, "%layout-change @1\n");
    await vi.advanceTimersByTimeAsync(0);
    expect(writeTerminalMock).toHaveBeenCalledTimes(2);

    const closePromise = closeTmuxTerminal(leftPaneTerminalId);
    expect(useTerminalStore.getState().sessions[leftPaneTerminalId]).toBeUndefined();
    expect(findTerminalIds(useLayoutStore.getState().layouts[windowTerminalId])).toEqual([
      rightPaneTerminalId,
    ]);
    expect(getWrittenTmuxCommand(2)).toBe("kill-pane -t %1\n");
    await expect(closePromise).resolves.toBe(true);

    routeTmuxTransportOutput(
      transportTerminalId,
      [
        "%begin 40 0",
        "@1\thappy\t1\t*",
        "%end 40 0",
        "%begin 41 0",
        "@1\t%1\t0\t0\t40\t24\t1\t/Users/bobren/left\t4\t7\t0\t0",
        "@1\t%2\t40\t0\t40\t24\t0\t/Users/bobren/right\t1\t2\t0\t0",
        "%end 41 0",
        "%begin 42 0",
        "%end 42 0",
        "",
      ].join("\n")
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(useTerminalStore.getState().sessions[leftPaneTerminalId]).toBeUndefined();
    expect(findTerminalIds(useLayoutStore.getState().layouts[windowTerminalId])).toEqual([
      rightPaneTerminalId,
    ]);
  });

  it("still removes the Dispatcher tab when tmux reports that the window closed", async () => {
    const transportTerminalId = "transport-close";
    seedTransportTerminal(transportTerminalId);

    await hydrateSingleWindow(transportTerminalId);
    const { windowTerminalId, paneTerminalId } = getHydratedTmuxIds();

    routeTmuxTransportOutput(transportTerminalId, "%window-close @1\n");

    const terminalState = useTerminalStore.getState();
    expect(terminalState.sessions[windowTerminalId]).toBeUndefined();
    expect(terminalState.sessions[paneTerminalId]).toBeUndefined();
    expect(useLayoutStore.getState().layouts[windowTerminalId]).toBeUndefined();
    expect(Object.values(useProjectStore.getState().nodes).some((node) => node.terminalId === windowTerminalId)).toBe(false);
  });

  it("focuses the next tmux window when the active tmux window closes", async () => {
    const transportTerminalId = "transport-close-focus-next";
    seedTransportTerminal(transportTerminalId);

    await hydrateThreeWindows(transportTerminalId);
    const secondPaneTerminalId = getPaneTerminalIdByPaneId("%2");
    const thirdPaneTerminalId = getPaneTerminalIdByPaneId("%3");
    useTerminalStore.getState().setActiveTerminal(secondPaneTerminalId);
    focusTerminalInstanceMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%window-close @2\n");

    expect(useTerminalStore.getState().activeTerminalId).toBe(thirdPaneTerminalId);
    expect(focusTerminalInstanceMock).toHaveBeenCalledWith(thirdPaneTerminalId);
  });

  it("focuses the previous tmux window when the last active tmux window closes", async () => {
    const transportTerminalId = "transport-close-focus-previous";
    seedTransportTerminal(transportTerminalId);

    await hydrateThreeWindows(transportTerminalId);
    const secondPaneTerminalId = getPaneTerminalIdByPaneId("%2");
    const thirdPaneTerminalId = getPaneTerminalIdByPaneId("%3");
    useTerminalStore.getState().setActiveTerminal(thirdPaneTerminalId);
    focusTerminalInstanceMock.mockClear();

    routeTmuxTransportOutput(transportTerminalId, "%window-close @3\n");

    expect(useTerminalStore.getState().activeTerminalId).toBe(secondPaneTerminalId);
    expect(focusTerminalInstanceMock).toHaveBeenCalledWith(secondPaneTerminalId);
  });

  describe("snapshots for replicas", () => {
    type Frame = { kind: string; terminalId: string; data?: string; targetClientId?: string };

    function publishedFrames(): Frame[] {
      return vi.mocked(invoke).mock.calls
        .filter(([cmd]) => cmd === "publish_mirror")
        .flatMap(([, args]) => (args as { payload: { frames: Frame[] } }).payload.frames);
    }

    async function requestSnapshotFromPhone(terminalId: string) {
      await startActionListener();
      const call = [...vi.mocked(listen).mock.calls]
        .reverse()
        .find(([name]) => name === "dispatcher-action");
      (call![1] as unknown as (event: { payload: unknown }) => void)({
        payload: {
          action: { name: "requestSnapshot", args: ["phone", terminalId] },
          originClientId: "phone",
        },
      });
    }

    beforeEach(() => {
      setReplicaCount(1);
      vi.mocked(invoke).mockClear();
      // Stand in for the real bridge's side of mirroring.
      queueTerminalOutputMock.mockImplementation(
        (terminalId: string, data: string, options?: { replicaUpdate?: string }) => {
          if (options?.replicaUpdate === "invalidate") {
            invalidateMirroredTerminal(terminalId);
          } else if (options?.replicaUpdate !== "skip") {
            mirrorTerminalOutput(terminalId, data, { retain: false });
          }
          return true;
        }
      );
    });

    afterEach(() => {
      setReplicaCount(0);
    });

    it("sends a hidden pane's history straight from tmux, with output after it in order", async () => {
      // The desktop's own copy of a pane it is not showing is one screen at
      // best; replaying that left the phone with nothing to scroll.
      const transportTerminalId = "transport-replica-snapshot";
      seedTransportTerminal(transportTerminalId);
      await hydrateSingleWindow(transportTerminalId);
      const paneTerminalId = getPaneTerminalIdByPaneId("%1");
      await vi.runOnlyPendingTimersAsync();
      // Running every pending timer jumps past the idle limit, so a heartbeat
      // went out; answer it, or it takes the reply meant for the snapshot.
      if (getWrittenTmuxCommands().some((command) => command.startsWith('display-message -p "#{session_id}"'))) {
        routeTmuxTransportOutput(transportTerminalId, "%begin 9 0\n%end 9 0\n");
        await flushMicrotasks();
      }
      writeTerminalMock.mockClear();

      await requestSnapshotFromPhone(paneTerminalId);

      expect(getWrittenTmuxCommands()).toEqual([
        'display-message -p -t %1 "#{cursor_x}\\t#{cursor_y}\\t#{pane_height}\\t#{alternate_on}\\t#{cursor_flag}\\t#{keypad_cursor_flag}\\t#{keypad_flag}\\t#{history_size}"\n',
        "capture-pane -p -e -C -S -5000 -t %1\n",
      ]);

      vi.mocked(invoke).mockClear();
      const screen = Array.from({ length: 24 }, (_, row) => `screen ${row}`);
      routeTmuxTransportOutput(
        transportTerminalId,
        [
          "%output %1 inside the capture",
          "%begin 10 0",
          "2\t23\t24\t0\t1\t0\t0\t1",
          "%end 10 0",
          "%begin 11 0",
          "scrolled away",
          ...screen,
          "%end 11 0",
          // Same chunk, after the reply: this is not in the capture.
          "%output %1 after the capture",
          "",
        ].join("\n")
      );
      await vi.advanceTimersByTimeAsync(20);

      const frames = publishedFrames().filter((frame) => frame.terminalId === paneTerminalId);
      expect(frames.map((frame) => [frame.kind, frame.targetClientId ?? null])).toEqual([
        ["output", null],
        ["reset", "phone"],
        ["output", "phone"],
        ["output", null],
      ]);
      expect(frames[0].data).toBe("inside the capture");
      expect(frames[2].data).toBe(
        `\u001b[0m\u001b[?7l\u001b[H\u001b[2Jscrolled away\r\n${screen.join("\r\n")}\u001b[?7h\u001b[0m\u001b[24;3H`
      );
      expect(frames[3].data).toBe("after the capture");
    });

    it("tells replicas to ask again when a pane is reattached, instead of mirroring its history", async () => {
      const transportTerminalId = "transport-replica-invalidate";
      seedTransportTerminal(transportTerminalId);
      await hydrateSingleWindow(transportTerminalId);
      const paneTerminalId = getPaneTerminalIdByPaneId("%1");
      await vi.advanceTimersByTimeAsync(20);

      const frames = publishedFrames().filter((frame) => frame.terminalId === paneTerminalId);
      expect(frames.map((frame) => frame.kind)).toContain("invalidate");
      expect(frames.some((frame) => frame.data?.includes("initial screen"))).toBe(false);
    });
  });
});
