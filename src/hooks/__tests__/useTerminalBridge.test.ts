import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  createTerminalMock,
  writeTerminalMock,
  resizeTerminalMock,
  warmPoolMock,
  appendDebugLogMock,
  createdTerminals,
  createdFitAddons,
  createdChannels,
} = vi.hoisted(() => ({
  createTerminalMock: vi.fn(async () => {}),
  writeTerminalMock: vi.fn(async () => {}),
  resizeTerminalMock: vi.fn(async () => {}),
  warmPoolMock: vi.fn(async () => {}),
  appendDebugLogMock: vi.fn(async () => {}),
  createdTerminals: [] as Array<{
    unicode: { activeVersion: string };
    scrollToBottom: ReturnType<typeof vi.fn>;
    scrollToLine: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    resize: ReturnType<typeof vi.fn>;
    clear: ReturnType<typeof vi.fn>;
    buffer: {
      active: {
        baseY: number;
        viewportY: number;
        getLine: ReturnType<typeof vi.fn>;
      };
    };
    cols: number;
    rows: number;
  }>,
  createdFitAddons: [] as Array<{
    fit: ReturnType<typeof vi.fn>;
  }>,
  createdChannels: [] as Array<{
    onmessage: ((message: { terminal_id: string; data: string }) => void) | null;
  }>,
}));

vi.mock("@xterm/xterm", () => {
  class TerminalMock {
    cols = 80;
    rows = 24;
    options: Record<string, unknown>;
    buffer = {
      active: {
        baseY: 0,
        viewportY: 0,
        getLine: vi.fn(() => null),
      },
    };

    open = vi.fn();
    loadAddon = vi.fn();
    unicode = { activeVersion: "6" };
    registerLinkProvider = vi.fn(() => ({ dispose: vi.fn() }));
    parser = { registerOscHandler: vi.fn(() => ({ dispose: vi.fn() })) };
    attachCustomKeyEventHandler = vi.fn();
    scrollToBottom = vi.fn(() => {
      this.buffer.active.viewportY = this.buffer.active.baseY;
    });
    scrollToLine = vi.fn((line: number) => {
      this.buffer.active.viewportY = line;
    });
    write = vi.fn((_data: string, callback?: () => void) => {
      callback?.();
    });
    focus = vi.fn();
    clear = vi.fn();
    paste = vi.fn();
    resize = vi.fn((cols: number, rows: number) => {
      this.cols = cols;
      this.rows = rows;
    });
    refresh = vi.fn();
    dispose = vi.fn();
    onData = vi.fn(() => ({ dispose: vi.fn() }));
    onResize = vi.fn(() => ({ dispose: vi.fn() }));

    constructor(options: Record<string, unknown>) {
      this.options = options;
      createdTerminals.push(this);
    }
  }

  return {
    Terminal: TerminalMock,
  };
});

vi.mock("@xterm/addon-fit", () => {
  class FitAddonMock {
    fit = vi.fn();

    constructor() {
      createdFitAddons.push(this);
    }
  }

  return {
    FitAddon: FitAddonMock,
  };
});

vi.mock("@xterm/addon-unicode11", () => {
  class Unicode11AddonMock {}

  return {
    Unicode11Addon: Unicode11AddonMock,
  };
});

vi.mock("@xterm/addon-search", () => {
  class SearchAddonMock {
    clearDecorations = vi.fn();
    findNext = vi.fn();
    findPrevious = vi.fn();
  }

  return {
    SearchAddon: SearchAddonMock,
  };
});

vi.mock("@xterm/addon-webgl", () => {
  class WebglAddonMock {
    onContextLoss = vi.fn();
    dispose = vi.fn();
  }

  return {
    WebglAddon: WebglAddonMock,
  };
});

vi.mock("@tauri-apps/api/core", () => {
  class ChannelMock<T> {
    onmessage: ((message: T) => void) | null = null;

    constructor() {
      createdChannels.push(this as unknown as {
        onmessage: ((message: { terminal_id: string; data: string }) => void) | null;
      });
    }
  }

  return {
    invoke: vi.fn(async () => {}),
    Channel: ChannelMock,
  };
});

vi.mock("../../lib/tauriCommands", () => ({
  createTerminal: createTerminalMock,
  describeCommandError: (error: unknown) => String((error as { message?: string })?.message ?? error),
  writeTerminal: writeTerminalMock,
  resizeTerminal: resizeTerminalMock,
  warmPool: warmPoolMock,
  appendDebugLog: appendDebugLogMock,
}));

vi.mock("../../components/common/FontSettings", () => ({
  buildFontFamilyCSS: vi.fn(() => "Menlo"),
}));

// Replica mode is off by default so every other test in this file keeps the
// desktop's behaviour; the paste relay test turns it on for itself.
const { replicaState, performActionMock } = vi.hoisted(() => ({
  replicaState: { isReplica: false },
  performActionMock: vi.fn(),
}));

vi.mock("../../lib/replication", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/replication")>();
  return {
    ...actual,
    isReplicaClient: () => replicaState.isReplica,
    isPrimaryClient: () => !replicaState.isReplica,
    performAction: (...args: unknown[]) => performActionMock(...args),
  };
});

import {
  captureTerminalScreenshot,
  clearSolicitedResponsesForTests,
  isReplyTheTmuxServerGives,
  isSolicitedTerminalResponse,
  pasteTextIntoTerminalById,
  disposeTerminalInstance,
  ensureTerminalScreenshotTarget,
  getTerminalMountInsets,
  getTerminalViewportSize,
  handleTerminalInputData,
  hasTerminalFrontend,
  queueTerminalOutput,
  reflectImmediateTabActivity,
  sendSyntheticTerminalInput,
  stripGeneratedTerminalResponseSequences,
  syncTerminalFrontendSize,
} from "../useTerminalBridge";
import { useLayoutStore } from "../../stores/useLayoutStore";
import { useTerminalStore } from "../../stores/useTerminalStore";
import { invoke } from "@tauri-apps/api/core";
import { getProgramStatus, resetProgramStatusForTests } from "../../lib/programStatus";
import { setReplicaCount } from "../../lib/replication";
import {
  clearStatusResizeSuppressionsForTests,
  markStatusResizeSuppression,
} from "../../lib/statusResizeSuppression";

describe("useTerminalBridge synthetic input", () => {
  beforeEach(() => {
    createdTerminals.length = 0;
    createdFitAddons.length = 0;
    createdChannels.length = 0;
    createTerminalMock.mockClear();
    writeTerminalMock.mockClear();
    resizeTerminalMock.mockClear();
    warmPoolMock.mockClear();
    appendDebugLogMock.mockClear();
    document.body.innerHTML = "";
    useLayoutStore.setState({ layouts: {} });
    useTerminalStore.setState({ sessions: {}, activeTerminalId: null });
    clearStatusResizeSuppressionsForTests();
    globalThis.__dispatcherTmuxTransportOutputRouter = undefined;
    replicaState.isReplica = false;
    performActionMock.mockClear();
  });

  afterEach(() => {
    disposeTerminalInstance("term-scroll-test");
    disposeTerminalInstance("term-canvas-screenshot");
    disposeTerminalInstance("term-large-canvas-screenshot");
    disposeTerminalInstance("tmux-pane-test");
    disposeTerminalInstance("tmux-pane-no-frontend");
    disposeTerminalInstance("term-query-test");
    disposeTerminalInstance("term-local-response-test");
    disposeTerminalInstance("tmux-response-test");
    globalThis.__dispatcherTmuxTransportOutputRouter = undefined;
    disposeTerminalInstance("tab-root");
    disposeTerminalInstance("pane");
    disposeTerminalInstance("term-viewport-test");
    clearStatusResizeSuppressionsForTests();
  });

  // A terminal attached to a mount styled the way a pane's is.
  function mountTerminal(terminalId: string, style: string): HTMLDivElement {
    ensureTerminalScreenshotTarget(terminalId);
    const parkingRoot = document.getElementById("dispatcher-terminal-parking-root");
    const element = parkingRoot?.firstElementChild as HTMLDivElement | null;
    expect(element).not.toBeNull();

    const mount = document.createElement("div");
    mount.style.cssText = style;
    document.body.appendChild(mount);
    mount.appendChild(element!);
    return mount;
  }

  it("has no viewport for a parked terminal", () => {
    ensureTerminalScreenshotTarget("term-viewport-test");

    expect(getTerminalViewportSize("term-viewport-test")).toBeNull();
  });

  it("measures the grid's room inside the mount's padding and short of the scrollbar", () => {
    // The pane as styled on a desktop: sized by its content box.
    mountTerminal(
      "term-viewport-test",
      "box-sizing: content-box; width: 630px; height: 388px; padding: 6px 0 6px 10px;"
    );

    expect(getTerminalViewportSize("term-viewport-test")).toEqual({ width: 616, height: 388 });
  });

  it("takes the padding off a mount whose width includes it", () => {
    // The same pane sized by its border box, as on a narrow screen: the
    // computed width is the whole box, and the grid still cannot use the
    // padded part of it.
    mountTerminal(
      "term-viewport-test",
      "box-sizing: border-box; width: 640px; height: 400px; padding: 6px 0 6px 10px;"
    );

    expect(getTerminalViewportSize("term-viewport-test")).toEqual({ width: 616, height: 388 });
  });

  it("reports what a mount keeps clear, parked terminal or not", () => {
    const mount = document.createElement("div");
    mount.style.cssText = "box-sizing: content-box; padding: 6px 0 6px 10px;";
    document.body.appendChild(mount);

    // 10px of padding and the scrollbar's 14px across; 6px above and below.
    expect(getTerminalMountInsets(mount)).toEqual({ x: 24, y: 12 });

    // What comes off the canvas is what the mount's own measurement loses, so
    // a window sized from either comes out the same.
    mountTerminal(
      "term-viewport-test",
      "box-sizing: content-box; width: 630px; height: 388px; padding: 6px 0 6px 10px;"
    );
    const insets = getTerminalMountInsets(mount);
    expect(getTerminalViewportSize("term-viewport-test")).toEqual({
      width: 640 - insets.x,
      height: 400 - insets.y,
    });
  });

  it("scrolls synthetic terminal input to the bottom before writing to the PTY", () => {
    expect(hasTerminalFrontend("term-scroll-test")).toBe(false);

    ensureTerminalScreenshotTarget("term-scroll-test");

    expect(hasTerminalFrontend("term-scroll-test")).toBe(true);
    expect(createdTerminals).toHaveLength(1);

    sendSyntheticTerminalInput("term-scroll-test", "\u0003");

    expect(createdTerminals[0].scrollToBottom).toHaveBeenCalledTimes(1);
    expect(writeTerminalMock).toHaveBeenCalledWith("term-scroll-test", "\u0003");
  });

  it("measures a new terminal's characters the way programs do", () => {
    ensureTerminalScreenshotTarget("term-unicode-test");

    // xterm's own default is "6", under which an emoji is one column wide.
    expect(createdTerminals).toHaveLength(1);
    expect(createdTerminals[0].unicode.activeVersion).toBe("11");
  });

  it("relays a replica's paste for a terminal with nothing mounted", async () => {
    // The phone's text button. Switch tabs and use it straight away and the
    // new pane's xterm has not finished mounting, so there was no instance to
    // paste through and the text was dropped without a word -- while the Enter
    // that follows it went out anyway, so the box closed having sent nothing.
    replicaState.isReplica = true;
    expect(hasTerminalFrontend("term-unmounted-paste")).toBe(false);

    await pasteTextIntoTerminalById("term-unmounted-paste", "run the thing");

    // Wrapped the way xterm would have, so the desktop recognises it as a
    // paste and not as typing.
    expect(performActionMock).toHaveBeenCalledWith(
      "terminalInput",
      "term-unmounted-paste",
      "[200~run the thing[201~"
    );
  });

  it("still pastes through a mounted xterm on a replica", async () => {
    replicaState.isReplica = true;
    ensureTerminalScreenshotTarget("term-mounted-paste");

    await pasteTextIntoTerminalById("term-mounted-paste", "hello");

    // xterm's own paste relays through onData, so this must not also be sent
    // as a second, hand-wrapped copy.
    expect(performActionMock).not.toHaveBeenCalled();
    disposeTerminalInstance("term-mounted-paste");
  });

  it("keeps an answer the pane's program actually asked for", async () => {
    // Codex asks the background colour with OSC 11. Stripping the reply --
    // correct for a capture replay making our passive renderer answer
    // questions nobody asked -- left it assuming a light terminal and drawing
    // its status line in 38;2;0;0;0: black on black. No TERM or NO_COLOR
    // setting touches that, because it asked rather than guessed.
    const terminalId = "tmux-solicited-response";
    useTerminalStore.getState().addSession(terminalId, "A");
    useTerminalStore.getState().patchSession(terminalId, {
      backendKind: "tmux-pane",
      tmuxControlSessionId: "session-1",
      tmuxWindowId: "@1",
      tmuxPaneId: "%1",
    });
    useTerminalStore.setState({ activeTerminalId: terminalId });
    ensureTerminalScreenshotTarget(terminalId);
    const reply = "\u001b]11;rgb:0a0a/0a0a/0a0a\u001b\\";

    // Unsolicited: still dropped, which is what keeps a replay quiet.
    expect(isSolicitedTerminalResponse(terminalId)).toBe(false);
    expect(stripGeneratedTerminalResponseSequences(reply).data).toBe("");

    // The program asks, and now the reply is its reply.
    queueTerminalOutput(terminalId, "\u001b]11;?\u001b\\", { allowParkedWrite: true });
    expect(isSolicitedTerminalResponse(terminalId)).toBe(true);

    clearSolicitedResponsesForTests();
    disposeTerminalInstance(terminalId);
  });

  it("lets a background pane's question reach the terminal", async () => {
    // Parking is about not painting output nobody can see. A query is not
    // output -- it is half a conversation, and dropping it leaves the program
    // waiting for an answer that never comes. Codex asks the background colour
    // once at startup; started in a background tab the question was parked,
    // xterm never answered, and it drew its status line black on black for the
    // life of the process.
    const terminalId = "tmux-parked-query";
    useTerminalStore.getState().addSession(terminalId, "A");
    useTerminalStore.getState().patchSession(terminalId, {
      backendKind: "tmux-pane",
      tmuxControlSessionId: "session-1",
      tmuxWindowId: "@1",
      tmuxPaneId: "%1",
    });
    ensureTerminalScreenshotTarget(terminalId);
    const written = createdTerminals[createdTerminals.length - 1].write;
    written.mockClear();

    // Ordinary output for a parked pane is still dropped.
    expect(queueTerminalOutput(terminalId, "just some output\r\n")).toBe(false);

    // The question is not.
    expect(queueTerminalOutput(terminalId, "\u001b]11;?\u001b\\")).toBe(true);
    expect(isSolicitedTerminalResponse(terminalId)).toBe(true);

    clearSolicitedResponsesForTests();
    disposeTerminalInstance(terminalId);
  });

  it("routes existing PTY channel output through the current tmux router", async () => {
    ensureTerminalScreenshotTarget("term-query-test");
    expect(createdChannels).toHaveLength(1);

    const router = vi.fn(() => "routed passthrough");
    globalThis.__dispatcherTmuxTransportOutputRouter = router;
    createdChannels[0].onmessage?.({
      terminal_id: "term-query-test",
      data: "raw transport output",
    });
    await new Promise((resolve) => requestAnimationFrame(resolve));

    expect(router).toHaveBeenCalledWith("term-query-test", "raw transport output");
    expect(createdTerminals[0].write).toHaveBeenCalledWith(
      "routed passthrough",
      expect.any(Function)
    );
  });

  it("tells a local shell's program it is listening, before the terminal answers anything else", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(1_000_000);
      resetProgramStatusForTests();
      ensureTerminalScreenshotTarget("term-status-probe");
      expect(createdChannels).toHaveLength(1);
      // The PTY is attached; a moment later, what arrives is live.
      await Promise.resolve();
      await Promise.resolve();
      vi.setSystemTime(1_001_000);
      writeTerminalMock.mockClear();

      // Claude Code's question, then the device-attributes query whose answer
      // it measures ours against.
      createdChannels[0].onmessage?.({
        terminal_id: "term-status-probe",
        data: "\u001b]7501;?\u0007\u001b[c",
      });

      // Written straight away, before the chunk has even been handed to xterm
      // -- which is what answers device attributes, a frame from now.
      expect(writeTerminalMock).toHaveBeenCalledTimes(1);
      expect(writeTerminalMock).toHaveBeenCalledWith("term-status-probe", "\u001b]7501;?\u0007");

      // pi asks with the other terminator, and is answered in kind.
      createdChannels[0].onmessage?.({
        terminal_id: "term-status-probe",
        data: "\u001b]7501;?\u001b\\\u001b[c",
      });
      expect(writeTerminalMock).toHaveBeenLastCalledWith(
        "term-status-probe",
        "\u001b]7501;?\u001b\\"
      );

      createdChannels[0].onmessage?.({
        terminal_id: "term-status-probe",
        data: "\u001b]7501;state=working:app=claude-code\u0007",
      });
      expect(getProgramStatus("term-status-probe")).toMatchObject({
        state: "working",
        app: "claude-code",
      });
    } finally {
      vi.useRealTimers();
      disposeTerminalInstance("term-status-probe");
    }
  });

  it("does not answer a question replayed from before a reload", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(2_000_000);
      resetProgramStatusForTests();
      ensureTerminalScreenshotTarget("term-status-replay");
      writeTerminalMock.mockClear();

      // Reattaching replays what an earlier page already saw, ahead of the
      // attach call returning: a question answered long ago, and the report
      // that followed it.
      createdChannels[0].onmessage?.({
        terminal_id: "term-status-replay",
        data: "\u001b]7501;?\u0007\u001b[c\u001b]7501;state=done:app=claude-code\u0007",
      });

      // An answer now would land in whatever is running as typing.
      expect(writeTerminalMock).not.toHaveBeenCalled();
      // The report still says what state the program is in -- just not that
      // it got there a moment ago.
      expect(getProgramStatus("term-status-replay")).toMatchObject({ state: "done", newsAt: 0 });
    } finally {
      vi.useRealTimers();
      disposeTerminalInstance("term-status-replay");
    }
  });

  it("keeps a terminal's channel alive when handling its output throws", () => {
    ensureTerminalScreenshotTarget("term-channel-guard");
    globalThis.__dispatcherTmuxTransportOutputRouter = () => {
      throw new Error("boom");
    };

    // A Tauri channel counts a message off only after its handler returns, so
    // an exception that escapes here stops every later message for good.
    expect(() =>
      createdChannels[0].onmessage?.({ terminal_id: "term-channel-guard", data: "output" })
    ).not.toThrow();

    disposeTerminalInstance("term-channel-guard");
  });

  it("resizes an existing xterm frontend to match a tmux pane grid", () => {
    ensureTerminalScreenshotTarget("term-scroll-test");

    syncTerminalFrontendSize("term-scroll-test", 109, 25);

    expect(createdTerminals[0].resize).toHaveBeenCalledWith(109, 25);
    expect(createdTerminals[0].cols).toBe(109);
    expect(createdTerminals[0].rows).toBe(25);
  });

  it("ignores a degenerate grid instead of shrinking the tmux pane to it", () => {
    ensureTerminalScreenshotTarget("term-degenerate");
    const xterm = createdTerminals[createdTerminals.length - 1];

    syncTerminalFrontendSize("term-degenerate", 88, 67);
    expect(xterm.cols).toBe(88);
    expect(xterm.rows).toBe(67);
    xterm.resize.mockClear();

    // An element mid-mount measures as nothing. Clamping that to a floor sent
    // `refresh-client -C 2x1` to tmux, which reflowed the pane and its
    // scrollback to two columns and corrupted it for good.
    syncTerminalFrontendSize("term-degenerate", 0, 0);
    syncTerminalFrontendSize("term-degenerate", 2, 1);
    syncTerminalFrontendSize("term-degenerate", Number.NaN, Number.NaN);

    expect(xterm.resize).not.toHaveBeenCalled();
    expect(xterm.cols).toBe(88);
    expect(xterm.rows).toBe(67);
  });

  it("captures attached xterm canvas layers before falling back to synthetic text rendering", () => {
    const context = {
      drawImage: vi.fn(),
      fillRect: vi.fn(),
      fillText: vi.fn(),
      scale: vi.fn(),
      globalAlpha: 1,
      imageSmoothingEnabled: true,
      fillStyle: "",
      font: "",
      textBaseline: "",
    };
    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockImplementation(() => context as unknown as CanvasRenderingContext2D);
    const toDataURLSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "toDataURL")
      .mockImplementation(function toDataURL(this: HTMLCanvasElement) {
        return `data:image/png;base64,${this.width}x${this.height}`;
      });

    try {
      ensureTerminalScreenshotTarget("term-canvas-screenshot");
      const parkingRoot = document.getElementById("dispatcher-terminal-parking-root");
      const element = parkingRoot?.firstElementChild as HTMLDivElement | null;
      expect(element).not.toBeNull();

      element!.style.width = "100px";
      element!.style.height = "50px";
      document.body.appendChild(element!);

      const layer = document.createElement("canvas");
      layer.width = 200;
      layer.height = 100;
      layer.style.width = "100px";
      layer.style.height = "50px";
      element!.appendChild(layer);

      expect(captureTerminalScreenshot("term-canvas-screenshot")).toBe("data:image/png;base64,100x50");
      expect(context.drawImage).toHaveBeenCalledWith(
        layer,
        0,
        0,
        200,
        100,
        0,
        0,
        100,
        50
      );
      expect(context.fillText).not.toHaveBeenCalled();
    } finally {
      getContextSpy.mockRestore();
      toDataURLSpy.mockRestore();
    }
  });

  it("caps debug canvas screenshot resolution before encoding", () => {
    const originalDevicePixelRatio = window.devicePixelRatio;
    Object.defineProperty(window, "devicePixelRatio", {
      configurable: true,
      value: 2,
    });

    const context = {
      drawImage: vi.fn(),
      fillRect: vi.fn(),
      fillText: vi.fn(),
      scale: vi.fn(),
      globalAlpha: 1,
      imageSmoothingEnabled: true,
      fillStyle: "",
      font: "",
      textBaseline: "",
    };
    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockImplementation(() => context as unknown as CanvasRenderingContext2D);
    const toDataURLSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "toDataURL")
      .mockImplementation(function toDataURL(this: HTMLCanvasElement) {
        return `data:image/png;base64,${this.width}x${this.height}`;
      });

    try {
      ensureTerminalScreenshotTarget("term-large-canvas-screenshot");
      const parkingRoot = document.getElementById("dispatcher-terminal-parking-root");
      const element = parkingRoot?.firstElementChild as HTMLDivElement | null;
      expect(element).not.toBeNull();

      element!.style.width = "2000px";
      element!.style.height = "1000px";
      document.body.appendChild(element!);

      const layer = document.createElement("canvas");
      layer.width = 4000;
      layer.height = 2000;
      layer.style.width = "2000px";
      layer.style.height = "1000px";
      element!.appendChild(layer);

      expect(captureTerminalScreenshot("term-large-canvas-screenshot")).toBe(
        "data:image/png;base64,1732x866"
      );
      expect(context.fillText).not.toHaveBeenCalled();
    } finally {
      getContextSpy.mockRestore();
      toDataURLSpy.mockRestore();
      Object.defineProperty(window, "devicePixelRatio", {
        configurable: true,
        value: originalDevicePixelRatio,
      });
    }
  });

  it("does not fit tmux pane frontends against the DOM viewport on creation", () => {
    useTerminalStore.getState().addSession("tmux-pane-test", "A");
    useTerminalStore.getState().patchSession("tmux-pane-test", {
      backendKind: "tmux-pane",
      tmuxControlSessionId: "session-1",
      tmuxWindowId: "@1",
      tmuxPaneId: "%1",
    });

    ensureTerminalScreenshotTarget("tmux-pane-test");

    expect(createdFitAddons).toHaveLength(1);
    expect(createdFitAddons[0].fit).not.toHaveBeenCalled();

    disposeTerminalInstance("tmux-pane-test");
  });

  it("does not render output into parked tmux panes", async () => {
    useTerminalStore.getState().addSession("tmux-pane-test", "A");
    useTerminalStore.getState().patchSession("tmux-pane-test", {
      backendKind: "tmux-pane",
      tmuxControlSessionId: "session-1",
      tmuxWindowId: "@1",
      tmuxPaneId: "%1",
    });

    ensureTerminalScreenshotTarget("tmux-pane-test");
    queueTerminalOutput("tmux-pane-test", "real progress\n");
    await new Promise((resolve) => requestAnimationFrame(resolve));

    expect(createdTerminals[0].write).not.toHaveBeenCalled();
    expect(useTerminalStore.getState().sessions["tmux-pane-test"].lastOutputAt).toBeGreaterThan(0);

    disposeTerminalInstance("tmux-pane-test");
  });

  it("drops parked tmux pane output before scheduling a frame", () => {
    useTerminalStore.getState().addSession("tmux-pane-test", "A");
    useTerminalStore.getState().patchSession("tmux-pane-test", {
      backendKind: "tmux-pane",
      tmuxControlSessionId: "session-1",
      tmuxWindowId: "@1",
      tmuxPaneId: "%1",
    });

    ensureTerminalScreenshotTarget("tmux-pane-test");
    const requestAnimationFrameSpy = vi
      .spyOn(globalThis, "requestAnimationFrame")
      .mockImplementation((_callback: FrameRequestCallback) => 1);

    try {
      queueTerminalOutput("tmux-pane-test", "real progress\n");
      queueTerminalOutput("tmux-pane-test", "more progress\n");

      expect(requestAnimationFrameSpy).not.toHaveBeenCalled();
      expect(createdTerminals[0].write).not.toHaveBeenCalled();
      expect(useTerminalStore.getState().sessions["tmux-pane-test"].lastOutputAt).toBeGreaterThan(0);
    } finally {
      requestAnimationFrameSpy.mockRestore();
      disposeTerminalInstance("tmux-pane-test");
    }
  });

  it("drops tmux pane output without a frontend before scheduling a frame", () => {
    useTerminalStore.getState().addSession("tmux-pane-no-frontend", "A");
    useTerminalStore.getState().patchSession("tmux-pane-no-frontend", {
      backendKind: "tmux-pane",
      tmuxControlSessionId: "session-1",
      tmuxWindowId: "@1",
      tmuxPaneId: "%1",
    });

    const requestAnimationFrameSpy = vi
      .spyOn(globalThis, "requestAnimationFrame")
      .mockImplementation((_callback: FrameRequestCallback) => 1);

    try {
      queueTerminalOutput("tmux-pane-no-frontend", "real progress\n");

      expect(requestAnimationFrameSpy).not.toHaveBeenCalled();
      expect(useTerminalStore.getState().sessions["tmux-pane-no-frontend"].lastOutputAt).toBeGreaterThan(0);
    } finally {
      requestAnimationFrameSpy.mockRestore();
      disposeTerminalInstance("tmux-pane-no-frontend");
    }
  });

  it("mirrors a parked tmux pane's output even though it does not render it", async () => {
    // Parking is this desktop not painting a tab it is not showing. A phone
    // may be showing it; mirroring only what got painted left the phone with
    // the desktop's occasional whole-screen repaints and no history at all.
    useTerminalStore.getState().addSession("tmux-pane-test", "A");
    useTerminalStore.getState().patchSession("tmux-pane-test", {
      backendKind: "tmux-pane",
      tmuxControlSessionId: "session-1",
      tmuxWindowId: "@1",
      tmuxPaneId: "%1",
    });
    ensureTerminalScreenshotTarget("tmux-pane-test");
    vi.mocked(invoke).mockClear();
    setReplicaCount(1);

    try {
      queueTerminalOutput("tmux-pane-test", "streamed line\n");
      // Repaints of output this desktop skipped tell a replica nothing new.
      queueTerminalOutput("tmux-pane-test", "repaint", { allowParkedWrite: true, replicaUpdate: "skip" });
      queueTerminalOutput("tmux-pane-test", "rebuilt", {
        allowParkedWrite: true,
        replicaUpdate: "invalidate",
      });
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(createdTerminals[0].write).not.toHaveBeenCalledWith("streamed line\n");
      const frames = vi.mocked(invoke).mock.calls
        .filter(([cmd]) => cmd === "publish_mirror")
        .flatMap(([, args]) => (args as { payload: { frames: Array<Record<string, unknown>> } }).payload.frames)
        .filter((frame) => frame.kind !== "size");
      expect(frames).toEqual([
        { kind: "output", terminalId: "tmux-pane-test", data: "streamed line\n" },
        { kind: "invalidate", terminalId: "tmux-pane-test" },
      ]);
    } finally {
      setReplicaCount(0);
      disposeTerminalInstance("tmux-pane-test");
    }
  });

  it("renders explicit history hydration writes into parked tmux panes", async () => {
    useTerminalStore.getState().addSession("tmux-pane-test", "A");
    useTerminalStore.getState().patchSession("tmux-pane-test", {
      backendKind: "tmux-pane",
      tmuxControlSessionId: "session-1",
      tmuxWindowId: "@1",
      tmuxPaneId: "%1",
    });

    ensureTerminalScreenshotTarget("tmux-pane-test");
    queueTerminalOutput("tmux-pane-test", "restored history\n", {
      recordActivity: false,
      allowParkedWrite: true,
    });
    await new Promise((resolve) => requestAnimationFrame(resolve));

    expect(createdTerminals[0].write).toHaveBeenCalledWith(
      "restored history\n",
      expect.any(Function)
    );
    expect(useTerminalStore.getState().sessions["tmux-pane-test"].lastOutputAt).toBe(0);

    disposeTerminalInstance("tmux-pane-test");
  });

  it("replaces buffered output and clears xterm before authoritative tmux history replay", async () => {
    useTerminalStore.getState().addSession("tmux-pane-test", "A");
    useTerminalStore.getState().patchSession("tmux-pane-test", {
      backendKind: "tmux-pane",
      tmuxControlSessionId: "session-1",
      tmuxWindowId: "@1",
      tmuxPaneId: "%1",
    });

    ensureTerminalScreenshotTarget("tmux-pane-test");
    const parkingRoot = document.getElementById("dispatcher-terminal-parking-root");
    const element = parkingRoot?.firstElementChild as HTMLDivElement | null;
    expect(element).not.toBeNull();
    document.body.appendChild(element!);

    queueTerminalOutput("tmux-pane-test", "stale buffered live output\n");
    queueTerminalOutput("tmux-pane-test", "authoritative capture\n", {
      recordActivity: false,
      allowParkedWrite: true,
      replaceBufferedOutput: true,
      clearScrollbackBeforeWrite: true,
    });
    await new Promise((resolve) => requestAnimationFrame(resolve));

    expect(createdTerminals[0].clear).toHaveBeenCalledTimes(1);
    expect(createdTerminals[0].write).toHaveBeenCalledTimes(1);
    expect(createdTerminals[0].write).toHaveBeenCalledWith(
      "authoritative capture\n",
      expect.any(Function)
    );
    expect(createdTerminals[0].clear.mock.invocationCallOrder[0]).toBeLessThan(
      createdTerminals[0].write.mock.invocationCallOrder[0]
    );

    disposeTerminalInstance("tmux-pane-test");
  });

  it("releases xterm's scroll lock and restores the viewport after tmux history replay", async () => {
    useTerminalStore.getState().addSession("tmux-pane-test", "A");
    useTerminalStore.getState().patchSession("tmux-pane-test", {
      backendKind: "tmux-pane",
      tmuxControlSessionId: "session-1",
      tmuxWindowId: "@1",
      tmuxPaneId: "%1",
    });

    ensureTerminalScreenshotTarget("tmux-pane-test");
    const terminal = createdTerminals[0];
    terminal.buffer.active.baseY = 120;
    terminal.buffer.active.viewportY = 45;
    terminal.clear.mockImplementationOnce(() => {
      terminal.buffer.active.baseY = 0;
      terminal.buffer.active.viewportY = 0;
    });
    terminal.write.mockImplementationOnce((_data: string, callback?: () => void) => {
      terminal.buffer.active.baseY = 150;
      terminal.buffer.active.viewportY = 150;
      callback?.();
    });

    queueTerminalOutput("tmux-pane-test", "authoritative capture\n", {
      recordActivity: false,
      allowParkedWrite: true,
      replaceBufferedOutput: true,
      clearScrollbackBeforeWrite: true,
    });
    await new Promise((resolve) => requestAnimationFrame(resolve));

    expect(terminal.scrollToBottom).toHaveBeenCalledTimes(1);
    expect(terminal.scrollToBottom.mock.invocationCallOrder[0]).toBeLessThan(
      terminal.clear.mock.invocationCallOrder[0]
    );
    expect(terminal.scrollToLine).toHaveBeenCalledWith(75);
    expect(terminal.scrollToLine.mock.invocationCallOrder[0]).toBeGreaterThan(
      terminal.write.mock.invocationCallOrder[0]
    );

    disposeTerminalInstance("tmux-pane-test");
  });

  it("does not record control-only output as activity", () => {
    useTerminalStore.getState().addSession("tab-root", "A");
    useTerminalStore.getState().addSession("pane", "A");
    useLayoutStore.getState().initLayout("tab-root", "pane");

    useTerminalStore.getState().setDetectedActivity("tab-root", true);
    useTerminalStore.getState().setPossiblyDone("tab-root", true);
    useTerminalStore.getState().setLongInactive("tab-root", true);
    useTerminalStore.getState().setDetectedActivity("pane", true);
    useTerminalStore.getState().setPossiblyDone("pane", true);
    useTerminalStore.getState().setLongInactive("pane", true);

    queueTerminalOutput(
      "pane",
      "\u001b]0;\u2802 Fix and restore PyTorch PR\u0007\u001b[?25l\u001b[?25h\u001b[6n\r"
    );

    expect(useTerminalStore.getState().sessions["tab-root"].isPossiblyDone).toBe(true);
    expect(useTerminalStore.getState().sessions["tab-root"].isLongInactive).toBe(true);
    expect(useTerminalStore.getState().sessions["pane"].isPossiblyDone).toBe(true);
    expect(useTerminalStore.getState().sessions["pane"].isLongInactive).toBe(true);
    expect(useTerminalStore.getState().sessions["pane"].lastOutputAt).toBe(0);
  });

  it("clears brown tab status immediately for a tab-root session when a child pane gets input", () => {
    useTerminalStore.getState().addSession("tab-root", "A");
    useTerminalStore.getState().addSession("pane", "A");
    useLayoutStore.getState().initLayout("tab-root", "pane");

    useTerminalStore.getState().setDetectedActivity("tab-root", true);
    useTerminalStore.getState().setNeedsAttention("tab-root", true);
    useTerminalStore.getState().setPossiblyDone("tab-root", true);
    useTerminalStore.getState().setLongInactive("tab-root", true);
    useTerminalStore.getState().setDetectedActivity("pane", true);
    useTerminalStore.getState().setNeedsAttention("pane", true);
    useTerminalStore.getState().setPossiblyDone("pane", true);
    useTerminalStore.getState().setLongInactive("pane", true);

    reflectImmediateTabActivity("pane");

    expect(useTerminalStore.getState().sessions["tab-root"].isNeedsAttention).toBe(false);
    expect(useTerminalStore.getState().sessions["tab-root"].isPossiblyDone).toBe(false);
    expect(useTerminalStore.getState().sessions["tab-root"].isLongInactive).toBe(false);
    expect(useTerminalStore.getState().sessions["tab-root"].hasDetectedActivity).toBe(true);
    expect(useTerminalStore.getState().sessions["pane"].isNeedsAttention).toBe(false);
    expect(useTerminalStore.getState().sessions["pane"].isPossiblyDone).toBe(false);
    expect(useTerminalStore.getState().sessions["pane"].isLongInactive).toBe(false);
  });

  it("records real output and clears brown tab status", () => {
    useTerminalStore.getState().addSession("tab-root", "A");
    useTerminalStore.getState().addSession("pane", "A");
    useLayoutStore.getState().initLayout("tab-root", "pane");

    useTerminalStore.getState().setDetectedActivity("tab-root", true);
    useTerminalStore.getState().setNeedsAttention("tab-root", true);
    useTerminalStore.getState().setPossiblyDone("tab-root", true);
    useTerminalStore.getState().setLongInactive("tab-root", true);
    useTerminalStore.getState().setDetectedActivity("pane", true);
    useTerminalStore.getState().setNeedsAttention("pane", true);
    useTerminalStore.getState().setPossiblyDone("pane", true);
    useTerminalStore.getState().setLongInactive("pane", true);

    queueTerminalOutput("pane", "still running\n");

    expect(useTerminalStore.getState().sessions["tab-root"].isNeedsAttention).toBe(true);
    expect(useTerminalStore.getState().sessions["tab-root"].isPossiblyDone).toBe(false);
    expect(useTerminalStore.getState().sessions["tab-root"].isLongInactive).toBe(false);
    expect(useTerminalStore.getState().sessions["tab-root"].hasDetectedActivity).toBe(true);
    expect(useTerminalStore.getState().sessions["pane"].isNeedsAttention).toBe(true);
    expect(useTerminalStore.getState().sessions["pane"].isPossiblyDone).toBe(false);
    expect(useTerminalStore.getState().sessions["pane"].isLongInactive).toBe(false);
    expect(useTerminalStore.getState().sessions["pane"].lastOutputAt).toBeGreaterThan(0);
  });

  it("does not mark resize-suppressed output as tab activity", () => {
    useTerminalStore.getState().addSession("tab-root", "A");
    useTerminalStore.getState().addSession("pane", "A");
    useLayoutStore.getState().initLayout("tab-root", "pane");

    useTerminalStore.getState().setDetectedActivity("tab-root", true);
    useTerminalStore.getState().setPossiblyDone("tab-root", true);
    useTerminalStore.getState().setLongInactive("tab-root", true);
    useTerminalStore.getState().setDetectedActivity("pane", true);
    useTerminalStore.getState().setPossiblyDone("pane", true);
    useTerminalStore.getState().setLongInactive("pane", true);

    markStatusResizeSuppression(["pane"], "test-resize");
    queueTerminalOutput("pane", "resize-triggered redraw\n");

    expect(useTerminalStore.getState().sessions["tab-root"].isPossiblyDone).toBe(true);
    expect(useTerminalStore.getState().sessions["tab-root"].isLongInactive).toBe(true);
    expect(useTerminalStore.getState().sessions["pane"].isPossiblyDone).toBe(true);
    expect(useTerminalStore.getState().sessions["pane"].isLongInactive).toBe(true);
    expect(useTerminalStore.getState().sessions["pane"].lastOutputAt).toBe(0);
  });

  it("keeps suppressing resize output after an earlier resize packet touched the timestamp", () => {
    useTerminalStore.getState().addSession("tab-root", "A");
    useTerminalStore.getState().addSession("pane", "A");
    useLayoutStore.getState().initLayout("tab-root", "pane");

    useTerminalStore.getState().setDetectedActivity("tab-root", true);
    useTerminalStore.getState().setLongInactive("tab-root", true);
    useTerminalStore.getState().setDetectedActivity("pane", true);
    useTerminalStore.getState().setLongInactive("pane", true);

    const resizeStartedAt = Date.now();
    const previousResizeOutputAt = resizeStartedAt + 1;
    markStatusResizeSuppression(["pane"], "test-resize", resizeStartedAt);
    useTerminalStore.getState().patchSession("pane", {
      lastOutputAt: previousResizeOutputAt,
    });

    queueTerminalOutput("pane", "another resize redraw\n");

    expect(useTerminalStore.getState().sessions["tab-root"].isLongInactive).toBe(true);
    expect(useTerminalStore.getState().sessions["pane"].isLongInactive).toBe(true);
    expect(useTerminalStore.getState().sessions["pane"].lastOutputAt).toBe(previousResizeOutputAt);
  });

  it("does not clear brown tab status for tmux focus tracking output", () => {
    useTerminalStore.getState().addSession("tab-root", "A");
    useTerminalStore.getState().addSession("pane", "A");
    useLayoutStore.getState().initLayout("tab-root", "pane");

    useTerminalStore.getState().setDetectedActivity("tab-root", true);
    useTerminalStore.getState().setPossiblyDone("tab-root", true);
    useTerminalStore.getState().setLongInactive("tab-root", true);
    useTerminalStore.getState().setDetectedActivity("pane", true);
    useTerminalStore.getState().setPossiblyDone("pane", true);
    useTerminalStore.getState().setLongInactive("pane", true);

    queueTerminalOutput("pane", "\u001b[I");

    expect(useTerminalStore.getState().sessions["tab-root"].isPossiblyDone).toBe(true);
    expect(useTerminalStore.getState().sessions["tab-root"].isLongInactive).toBe(true);
    expect(useTerminalStore.getState().sessions["pane"].isPossiblyDone).toBe(true);
    expect(useTerminalStore.getState().sessions["pane"].isLongInactive).toBe(true);
    expect(useTerminalStore.getState().sessions["pane"].lastOutputAt).toBe(0);
  });

  it("flushes terminal response queries to xterm immediately", () => {
    ensureTerminalScreenshotTarget("term-query-test");
    expect(createdTerminals).toHaveLength(1);

    queueTerminalOutput("term-query-test", "\u001b]11;?\u001b\\\u001b[6n");

    expect(createdTerminals[0].write).toHaveBeenCalledWith(
      "\u001b]11;?\u001b\\\u001b[6n",
      expect.any(Function)
    );
  });

  it("strips generated terminal responses while preserving real input sequences", () => {
    const generatedResponses =
      "\u001b]11;rgb:0a0a/0a0a/0a0a\u001b\\\u001b[4;1R\u001b[>0;276;0c";

    expect(stripGeneratedTerminalResponseSequences(generatedResponses)).toEqual({
      data: "",
      strippedBytes: generatedResponses.length,
      strippedCount: 3,
    });
    expect(stripGeneratedTerminalResponseSequences(`x${generatedResponses}\r`)).toEqual({
      data: "x\r",
      strippedBytes: generatedResponses.length,
      strippedCount: 3,
    });
    expect(stripGeneratedTerminalResponseSequences("\u001b[D")).toEqual({
      data: "\u001b[D",
      strippedBytes: 0,
      strippedCount: 0,
    });
  });

  it("strips the private cursor report as well as the plain one", () => {
    // `CSI ?6n` asks for the extended report and is answered `CSI ?Pl;PcR`.
    // Letting the private form through handed it to the program as if it were
    // typing; the program asked again, and the pair traded the same eight
    // bytes about eighty times a second until the renderer wedged.
    expect(stripGeneratedTerminalResponseSequences("\u001b[?64;3R")).toEqual({
      data: "",
      strippedBytes: 8,
      strippedCount: 1,
    });
    // The plain form still goes, and a real escape sequence is still untouched.
    expect(stripGeneratedTerminalResponseSequences("\u001b[4;1R")).toEqual({
      data: "",
      strippedBytes: 6,
      strippedCount: 1,
    });
    expect(stripGeneratedTerminalResponseSequences("\u001b[2J")).toEqual({
      data: "\u001b[2J",
      strippedBytes: 0,
      strippedCount: 0,
    });
  });

  it("never sends a tmux pane the cursor report or attributes its server already gave", () => {
    // The server answers these the instant they are asked. Ours arrived a round
    // trip later, after `okc login` had stopped listening, and was read as the
    // start of the `y` typed at its prompt.
    const colour = "\u001b]11;rgb:0a0a/0a0a/0a0a\u001b\\";
    const replies = `${colour}\u001b[2;1R\u001b[?1;2c\u001b[>0;276;0c`;
    const serverGives = (reply: string) => isReplyTheTmuxServerGives("tmux-unknown-server", reply);

    // A server not yet known to answer colours still hears ours.
    expect(stripGeneratedTerminalResponseSequences(replies, serverGives)).toEqual({
      data: colour,
      strippedBytes: replies.length - colour.length,
      strippedCount: 3,
    });
  });

  it("does not count generated terminal responses from tmux panes as user input", () => {
    useTerminalStore.getState().addSession("tmux-response-test", "A");
    useTerminalStore.getState().patchSession("tmux-response-test", {
      backendKind: "tmux-pane",
      tmuxControlSessionId: "session-1",
      tmuxWindowId: "@1",
      tmuxPaneId: "%1",
    });

    handleTerminalInputData(
      "tmux-response-test",
      "\u001b]11;rgb:0a0a/0a0a/0a0a\u001b\\\u001b[4;1R"
    );

    const session = useTerminalStore.getState().sessions["tmux-response-test"];
    expect(session.hasDetectedActivity).toBe(false);
    expect(session.lastUserInputAt).toBe(0);
    expect(writeTerminalMock).not.toHaveBeenCalled();
  });

  it("keeps local terminal responses on the local PTY path", () => {
    const generatedResponse = "\u001b]11;rgb:0a0a/0a0a/0a0a\u001b\\";
    handleTerminalInputData("term-local-response-test", generatedResponse);

    expect(writeTerminalMock).toHaveBeenCalledWith("term-local-response-test", generatedResponse);
  });
});
