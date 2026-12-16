import { describe, expect, it } from "vitest";
import {
  TMUX_CAPTURE_RETRY_MAX_MS,
  TMUX_VISIBLE_CAPTURE_RETRY_MAX_MS,
  buildReplicaPaneReplay,
  buildTmuxNewWindowCommand,
  buildTmuxPaneCaptureCommand,
  buildTmuxPaneCursorCommand,
  buildTmuxPaneSnapshotCommand,
  buildTmuxReplicaPaneStateCommand,
  buildTmuxWindowSnapshotCommand,
  computeCaptureRetryDelayMs,
  countMissingCaptureRows,
  encodeTmuxSendKeysHex,
  normalizeTmuxPasteBufferText,
  parseTmuxPaneSnapshot,
  parseTmuxReplicaPaneState,
  parseTmuxWindowSnapshot,
  quoteTmuxCommandArgument,
  selectTmuxWindowSnapshot,
  unescapeTmuxOutput,
} from "../tmuxControlProtocol";

describe("tmuxControlProtocol", () => {
  it("unescapes tmux octal output sequences", () => {
    expect(unescapeTmuxOutput("\\033[?2004hhello\\015\\012")).toBe("\u001b[?2004hhello\r\n");
  });

  it("decodes octal-escaped multibyte UTF-8 sequences as bytes, not code points", () => {
    // tmux escapes each raw byte separately: "é" = 0xC3 0xA9 = \303\251
    expect(unescapeTmuxOutput("\\303\\251")).toBe("é");
    // "中" = 0xE4 0xB8 0xAD, "😀" = 0xF0 0x9F 0x98 0x80
    expect(unescapeTmuxOutput("a\\344\\270\\255b\\360\\237\\230\\200c")).toBe("a中b😀c");
  });

  it("replaces octal-escaped invalid UTF-8 bytes instead of corrupting neighbors", () => {
    expect(unescapeTmuxOutput("Q\\377Z")).toBe("Q�Z");
  });

  it("leaves text without octal escapes untouched", () => {
    expect(unescapeTmuxOutput("plain text é😀 tail")).toBe("plain text é😀 tail");
    expect(unescapeTmuxOutput("not octal \\9 \\x41")).toBe("not octal \\9 \\x41");
  });

  it("returns backslash-containing text with no escapes identically, without a decode round trip", () => {
    expect(unescapeTmuxOutput("C:\\path\\file")).toBe("C:\\path\\file");
    // A lone surrogate would become U+FFFD if round-tripped through UTF-8.
    const loneSurrogate = "bad \\x surrogate: \uD800";
    expect(unescapeTmuxOutput(loneSurrogate)).toBe(loneSurrogate);
  });

  it("does not treat a truncated trailing escape as octal", () => {
    expect(unescapeTmuxOutput("abc\\01")).toBe("abc\\01");
    expect(unescapeTmuxOutput("abc\\")).toBe("abc\\");
  });

  it("decodes the doubled backslash that capture-pane -C emits", () => {
    // `%output` octal-escapes a literal backslash, `capture-pane -C` doubles
    // it. Both have to come back as one backslash.
    expect(unescapeTmuxOutput("A\\\\B")).toBe("A\\B");
    expect(unescapeTmuxOutput("\\134")).toBe("\\");
    expect(unescapeTmuxOutput("\\\\\\\\")).toBe("\\\\");
  });

  it("keeps an OSC 8 hyperlink terminator intact from either encoding", () => {
    // Taken from a real capture-pane -C reply: the `ESC \` that ends the
    // hyperlink arrives as \033 followed by a doubled backslash. Decoding only
    // the octal half left a stray backslash printed before every link.
    expect(unescapeTmuxOutput("\\033]8;;http://x\\033\\\\E\\033]8;;\\033\\\\"))
      .toBe("\u001b]8;;http://x\u001b\\E\u001b]8;;\u001b\\");
    // The same terminator as %output writes it.
    expect(unescapeTmuxOutput("\\033\\134D117139102")).toBe("\u001b\\D117139102");
  });

  it("encodes input bytes into hex chunks for send-keys -H", () => {
    expect(encodeTmuxSendKeysHex("A€", 16)).toEqual(["41 e2 82 ac"]);
  });

  it("quotes tmux command arguments without allowing parser expansion", () => {
    expect(quoteTmuxCommandArgument('~/$HOME/"x"\\y\nz\r\t\u001b')).toBe(
      '"\\~/\\$HOME/\\"x\\"\\\\y\\nz\\r\\t\\e"'
    );
  });

  it("normalizes pasted text to tmux paste-buffer line endings", () => {
    expect(normalizeTmuxPasteBufferText("a\r\nb\rc\nd")).toBe("a\nb\nc\nd");
  });

  it("parses tmux window snapshots", () => {
    expect(parseTmuxWindowSnapshot("@1\tshell\t1\t*")).toEqual({
      windowId: "@1",
      title: "shell",
      isActive: true,
      flags: "*",
    });
  });

  it("reads which colour questions the server answers itself", () => {
    expect(parseTmuxWindowSnapshot(
      "@1\tshell\t1\t*\tremote-host\t/tmp/smux-1081/default\t$0\t1788974979\t3.2a\t"
    )?.colourQueryAnswers).toEqual({ foreground: false, background: true });
    expect(parseTmuxWindowSnapshot(
      "@1\tshell\t1\t*\tremote-host\t/tmp/tmux-501/default\t$2\t1786482454\t3.6a\t"
    )?.colourQueryAnswers).toEqual({ foreground: true, background: true });
    expect(parseTmuxWindowSnapshot("@1\tshell\t1\t*")?.colourQueryAnswers).toBeUndefined();
  });

  it("reads which program the server is, since each is attached to differently", () => {
    expect(parseTmuxWindowSnapshot(
      "@1\tshell\t1\t*\tremote-host\t/tmp/smux-1081/default\t$0\t1788974979\t3.2a\t0.3.5"
    )?.multiplexer).toBe("smux");
    // An smux from before it named itself is known by its socket.
    expect(parseTmuxWindowSnapshot(
      "@1\tshell\t1\t*\tremote-host\t/tmp/smux-1081/default\t$0\t1788974979\t3.2a\t"
    )?.multiplexer).toBe("smux");
    expect(parseTmuxWindowSnapshot(
      "@1\tshell\t1\t*\tremote-host\t/tmp/tmux-501/default\t$2\t1786482454\t3.6a\t"
    )?.multiplexer).toBe("tmux");
    expect(parseTmuxWindowSnapshot("@1\tshell\t1\t*")?.multiplexer).toBeUndefined();
  });

  it("parses a durable tmux connection identity for restored-tab matching", () => {
    expect(parseTmuxWindowSnapshot(
      "@1\tshell\t1\t*\tremote-host\t/tmp/tmux-501/default\t$2\t1786482454"
    )).toEqual({
      windowId: "@1",
      title: "shell",
      isActive: true,
      flags: "*",
      connectionKey: JSON.stringify([
        "remote-host",
        "/tmp/tmux-501/default",
        "$2",
        "1786482454",
      ]),
    });
  });

  it("parses tmux pane snapshots", () => {
    expect(parseTmuxPaneSnapshot("@1\t%3\t0\t12\t80\t24\t0\t/tmp/project")).toEqual({
      windowId: "@1",
      paneId: "%3",
      left: 0,
      top: 12,
      width: 80,
      height: 24,
      isActive: false,
      cwd: "/tmp/project",
      cursorX: 0,
      cursorY: 0,
      alternateOn: false,
      historySize: 0,
    });
  });

  it("parses tmux pane snapshots with cursor and alternate-screen metadata", () => {
    expect(parseTmuxPaneSnapshot("@1\t%3\t0\t12\t80\t24\t1\t/tmp/project\t5\t9\t1\t123")).toEqual({
      windowId: "@1",
      paneId: "%3",
      left: 0,
      top: 12,
      width: 80,
      height: 24,
      isActive: true,
      cwd: "/tmp/project",
      cursorX: 5,
      cursorY: 9,
      alternateOn: true,
      historySize: 123,
    });
  });

  it("reads what the server remembers the pane's program saying", () => {
    const base = "@1\t%3\t0\t12\t80\t24\t1\t/tmp/project\t5\t9\t1\t123";
    // smux, with a record; with none; and a server that does not know the
    // variable at all, which expands it to nothing.
    expect(parseTmuxPaneSnapshot(`${base}\tstate=working:app=claude-code`)?.programStatus).toBe(
      "state=working:app=claude-code"
    );
    expect(parseTmuxPaneSnapshot(`${base}\tnone`)?.programStatus).toBe("none");
    expect(parseTmuxPaneSnapshot(`${base}\t`)?.programStatus).toBeUndefined();
    expect(parseTmuxPaneSnapshot(base)?.programStatus).toBeUndefined();
  });

  it("selects the requested tmux window snapshot when tmux returns multiple rows", () => {
    expect(selectTmuxWindowSnapshot([
      "@1\tbash\t0\t-",
      "@2\tbash\t1\t*",
    ], "@2")).toEqual({
      windowId: "@2",
      title: "bash",
      isActive: true,
      flags: "*",
    });
  });

  it("builds hydrate pane commands across all windows for attach flows", () => {
    expect(buildTmuxWindowSnapshotCommand()).toBe(
      'list-windows -F "#{window_id}\\t#{window_name}\\t#{window_active}\\t#{window_flags}\\t#{host}\\t#{socket_path}\\t#{session_id}\\t#{session_created}\\t#{version}\\t#{smux_version}"'
    );
    expect(buildTmuxWindowSnapshotCommand("@24")).toBe(
      'display-message -p -t @24 "#{window_id}\\t#{window_name}\\t#{window_active}\\t#{window_flags}\\t#{host}\\t#{socket_path}\\t#{session_id}\\t#{session_created}\\t#{version}\\t#{smux_version}"'
    );
    expect(buildTmuxPaneSnapshotCommand({ allWindows: true })).toBe(
      'list-panes -s -F "#{window_id}\\t#{pane_id}\\t#{pane_left}\\t#{pane_top}\\t#{pane_width}\\t#{pane_height}\\t#{pane_active}\\t#{pane_current_path}\\t#{cursor_x}\\t#{cursor_y}\\t#{alternate_on}\\t#{history_size}\\t#{pane_program_status}"'
    );
    expect(buildTmuxPaneSnapshotCommand({ targetWindowId: "@24" })).toBe(
      'list-panes -t @24 -F "#{window_id}\\t#{pane_id}\\t#{pane_left}\\t#{pane_top}\\t#{pane_width}\\t#{pane_height}\\t#{pane_active}\\t#{pane_current_path}\\t#{cursor_x}\\t#{cursor_y}\\t#{alternate_on}\\t#{history_size}\\t#{pane_program_status}"'
    );
    expect(buildTmuxPaneCursorCommand("%3")).toBe(
      'display-message -p -t %3 "#{cursor_x}\\t#{cursor_y}\\t#{history_size}\\t#{pane_height}"'
    );
    expect(buildTmuxPaneCaptureCommand({ paneId: "%3" })).toBe("capture-pane -p -e -C -S -50000 -t %3");
    expect(buildTmuxPaneCaptureCommand({ paneId: "%3", historySize: 42 })).toBe(
      "capture-pane -p -e -C -S -42 -t %3"
    );
    expect(buildTmuxPaneCaptureCommand({ paneId: "%3", historySize: 0 })).toBe(
      "capture-pane -p -e -C -t %3"
    );
    expect(buildTmuxPaneCaptureCommand({ paneId: "%3", includeHistory: false })).toBe(
      "capture-pane -p -e -C -t %3"
    );
  });

  it("captures a pane on the alternate screen as it stands", () => {
    // Plain: tmux returns the screen the pane is showing. `-a` would be the
    // normal screen behind it, and `-S` that screen's scrollback.
    expect(buildTmuxPaneCaptureCommand({ paneId: "%3", alternateScreen: true })).toBe(
      "capture-pane -p -e -C -t %3"
    );
    expect(
      buildTmuxPaneCaptureCommand({ paneId: "%3", alternateScreen: true, historySize: 42 })
    ).toBe("capture-pane -p -e -C -t %3");
  });

  it("builds new-window commands that preserve the current title", () => {
    expect(buildTmuxNewWindowCommand({
      targetWindowId: "@24",
      title: "Feature A",
      inheritCurrentPanePath: true,
    })).toBe('new-window -a -t @24 -n "Feature A" -c "#{pane_current_path}"');

    expect(buildTmuxNewWindowCommand({
      targetWindowId: "@24",
      title: "   ",
      inheritCurrentPanePath: false,
    })).toBe("new-window -a -t @24");
  });
});

describe("computeCaptureRetryDelayMs", () => {
  it("does not bill a waiting user for races that happened in the background", () => {
    // The attempt count belongs to the pane and outlives any one attempt, so a
    // tab that raced while nobody watched arrives at focus near the ceiling.
    // Taking that penalty is what made switching tabs feel like a stall.
    const deep = { attempts: 4 };
    expect(computeCaptureRetryDelayMs({ ...deep, paneIsVisible: false })).toBe(
      TMUX_CAPTURE_RETRY_MAX_MS
    );
    expect(computeCaptureRetryDelayMs({ ...deep, paneIsVisible: true })).toBe(
      TMUX_VISIBLE_CAPTURE_RETRY_MAX_MS
    );
  });

  it("still backs off hard for a pane nobody is looking at", () => {
    // Busy background panes race constantly; hammering tmux for them helps
    // no one.
    const delays = [0, 1, 2, 3, 4].map((attempts) =>
      computeCaptureRetryDelayMs({ attempts, paneIsVisible: false })
    );
    expect(delays).toEqual([300, 600, 1200, 2400, TMUX_CAPTURE_RETRY_MAX_MS]);
  });

  it("keeps a floor so a visible pane cannot spin", () => {
    // A capture round trip is well under this, so retrying at the floor is a
    // retry rather than a busy loop.
    expect(computeCaptureRetryDelayMs({ attempts: 0, paneIsVisible: true })).toBe(300);
    expect(computeCaptureRetryDelayMs({ attempts: 99, paneIsVisible: true })).toBe(
      TMUX_VISIBLE_CAPTURE_RETRY_MAX_MS
    );
  });

  it("treats a nonsense attempt count as the first try", () => {
    expect(computeCaptureRetryDelayMs({ attempts: -3, paneIsVisible: false })).toBe(300);
  });
});

describe("rows missing from a capture", () => {
  it("counts the blank rows a server left off the end of the screen", () => {
    // 1842 lines of scrollback and a 36-row screen whose last two rows are
    // blank, from a server that trims them: 1876 lines where tmux sends 1878.
    expect(
      countMissingCaptureRows({
        capturedLines: 1876,
        requestedHistoryLines: 1994,
        historySize: 1842,
        paneHeight: 36,
      })
    ).toBe(2);
  });

  it("finds none in a capture that has every row", () => {
    expect(
      countMissingCaptureRows({ capturedLines: 136, requestedHistoryLines: 100, historySize: 400, paneHeight: 36 })
    ).toBe(0);
    expect(
      countMissingCaptureRows({ capturedLines: 36, requestedHistoryLines: 50_000, historySize: 0, paneHeight: 36 })
    ).toBe(0);
  });

  it("counts a wholly blank screen, and blank scrollback above it", () => {
    expect(
      countMissingCaptureRows({ capturedLines: 7, requestedHistoryLines: 10, historySize: 10, paneHeight: 24 })
    ).toBe(27);
  });

  it("leaves a capture alone when it cannot tell", () => {
    // The screen on its own is drawn from the top; short is fine.
    expect(
      countMissingCaptureRows({ capturedLines: 30, requestedHistoryLines: 0, historySize: 400, paneHeight: 36 })
    ).toBe(0);
    expect(
      countMissingCaptureRows({ capturedLines: 30, requestedHistoryLines: 100, historySize: null, paneHeight: 36 })
    ).toBe(0);
    expect(
      countMissingCaptureRows({ capturedLines: 30, requestedHistoryLines: 100, historySize: 400, paneHeight: undefined })
    ).toBe(0);
  });
});

describe("replica pane snapshots", () => {
  const normalState = {
    cursorX: 4,
    cursorY: 1,
    height: 2,
    historySize: 1,
    alternateOn: false,
    cursorVisible: true,
    applicationCursorKeys: false,
    applicationKeypad: false,
  };

  it("asks tmux for the cursor, screen and modes in one reply", () => {
    expect(buildTmuxReplicaPaneStateCommand("%3")).toBe(
      'display-message -p -t %3 "#{cursor_x}\\t#{cursor_y}\\t#{pane_height}\\t#{alternate_on}\\t#{cursor_flag}\\t#{keypad_cursor_flag}\\t#{keypad_flag}\\t#{history_size}"'
    );
    expect(parseTmuxReplicaPaneState("7\t3\t40\t1\t0\t1\t1\t1842")).toEqual({
      cursorX: 7,
      cursorY: 3,
      height: 40,
      historySize: 1842,
      alternateOn: true,
      cursorVisible: false,
      applicationCursorKeys: true,
      applicationKeypad: true,
    });
    // A server that does not say how much history it has still places the cursor.
    expect(parseTmuxReplicaPaneState("7\t3\t40\t1\t0\t1\t1")).toMatchObject({
      cursorY: 3,
      historySize: null,
    });
  });

  it("rejects a reply it cannot place a cursor from", () => {
    expect(parseTmuxReplicaPaneState(undefined)).toBeNull();
    expect(parseTmuxReplicaPaneState("not a reply")).toBeNull();
    expect(parseTmuxReplicaPaneState("1\t2\t0\t0\t1\t0\t0")).toBeNull();
  });

  it("draws history then screen from blank and puts the cursor back", () => {
    const replay = buildReplicaPaneReplay({
      lines: ["history", "\\033[31mred\\033[0m", "prompt $"],
      state: normalState,
      requestedHistoryLines: 5_000,
      fallbackHeight: 24,
      maxBytes: 1024,
    });

    expect(replay).toBe(
      "\u001b[0m\u001b[?7l\u001b[H\u001b[2Jhistory\r\n\u001b[31mred\u001b[0m\r\nprompt $\u001b[?7h\u001b[0m\u001b[2;5H"
    );
  });

  it("drops the oldest history to fit, but never the screen", () => {
    // The phone came for the screen; a long line in it is still sent whole.
    const lines = ["old ".repeat(20), "newer", "screen one", "screen two ".repeat(20)];
    const replay = buildReplicaPaneReplay({
      lines,
      state: { ...normalState, historySize: 2 },
      requestedHistoryLines: 5_000,
      fallbackHeight: 24,
      maxBytes: 20,
    });

    expect(replay).not.toContain("old");
    expect(replay).not.toContain("newer");
    expect(replay).toContain(`screen one\r\n${lines[3]}`);
  });

  it("puts back the blank rows a server left off the end of the screen", () => {
    // A four-row screen with the prompt on its second row and nothing below.
    // Without the two rows, the screen is drawn two rows low and the cursor,
    // on row two, sits above the prompt it belongs to.
    const replay = buildReplicaPaneReplay({
      lines: ["history", "output", "prompt $"],
      state: { ...normalState, cursorX: 9, cursorY: 1, height: 4, historySize: 1 },
      requestedHistoryLines: 5_000,
      fallbackHeight: 24,
      maxBytes: 1024,
    });

    expect(replay).toBe(
      "\u001b[0m\u001b[?7l\u001b[H\u001b[2Jhistory\r\noutput\r\nprompt $\r\n\r\n\u001b[?7h\u001b[0m\u001b[2;10H"
    );
  });

  it("still never cuts the screen when rows are missing from it", () => {
    const replay = buildReplicaPaneReplay({
      lines: ["old ".repeat(20), "output", "prompt $"],
      state: { ...normalState, height: 4, historySize: 1 },
      requestedHistoryLines: 5_000,
      fallbackHeight: 24,
      maxBytes: 4,
    });

    expect(replay).not.toContain("old");
    expect(replay).toContain("output\r\nprompt $\r\n\r\n\u001b[?7h");
  });

  it("restores the alternate screen and the modes a full-screen program set", () => {
    const replay = buildReplicaPaneReplay({
      lines: ["menu"],
      state: {
        ...normalState,
        cursorX: 0,
        cursorY: 0,
        height: 1,
        alternateOn: true,
        cursorVisible: false,
        applicationCursorKeys: true,
        applicationKeypad: true,
      },
      requestedHistoryLines: 0,
      fallbackHeight: 24,
      maxBytes: 1024,
    });

    expect(replay.startsWith("\u001b[?1049h")).toBe(true);
    expect(replay.endsWith("\u001b[1;1H\u001b[?25l\u001b[?1h\u001b=")).toBe(true);
  });

  it("parks the cursor on the last row when tmux did not say where it is", () => {
    const replay = buildReplicaPaneReplay({
      lines: ["one", "two", "three"],
      state: null,
      requestedHistoryLines: 5_000,
      fallbackHeight: 2,
      maxBytes: 1024,
    });

    expect(replay.endsWith("\u001b[2;1H")).toBe(true);
  });
});
