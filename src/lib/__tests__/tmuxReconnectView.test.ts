import { describe, expect, it } from "vitest";
import type { TmuxReconnectStatus } from "../tmuxReconnect";
import { describeTmuxReconnect } from "../tmuxReconnectView";

const COMMAND = "et devbox:8080 -c 'smux -CC a'";
const NOW = 1_800_000_000_000;

function status(patch: Partial<TmuxReconnectStatus>): TmuxReconnectStatus {
  return {
    connectionKey: "key",
    host: "devbox",
    command: COMMAND,
    phase: "connecting",
    attempt: 1,
    slow: false,
    nextAttemptAt: null,
    terminalId: "tab",
    revealed: false,
    lastOutput: null,
    ...patch,
  };
}

function view(
  patch: Partial<TmuxReconnectStatus> | null,
  options: { command?: string; canAct?: boolean; host?: string | null } = {}
) {
  return describeTmuxReconnect({
    host: options.host === undefined ? "devbox" : options.host,
    command: "command" in options ? options.command : COMMAND,
    status: patch === null ? undefined : status(patch),
    now: NOW,
    canAct: options.canAct ?? true,
  });
}

describe("what a saved tmux tab says while it has no connection", () => {
  it("has nothing to offer a tab saved without a way back", () => {
    expect(view(null, { command: undefined })).toBeNull();
  });

  it("offers to reconnect a tab whose connection ended while the app was running", () => {
    expect(view(null)).toEqual({
      title: "Not connected",
      lines: ["The connection to devbox has ended. Dispatcher can make it again with:"],
      command: COMMAND,
      output: null,
      actions: ["reconnect"],
    });
  });

  it("offers nothing to press on a phone, where the desktop does the reconnecting", () => {
    const phone = view(null, { canAct: false })!;
    expect(phone.actions).toEqual([]);
    expect(phone.lines[0]).toContain("The desktop app can make it again");
    expect(view({ phase: "stopped", terminalId: null }, { canAct: false })!.actions).toEqual([]);
    expect(view({ phase: "connecting" }, { canAct: false })!.actions).toEqual([]);
  });

  it("says it is reconnecting, with the command and a way to see it run", () => {
    expect(view({ phase: "connecting", attempt: 1 })).toEqual({
      title: "Reconnecting to devbox…",
      lines: [],
      command: COMMAND,
      output: null,
      actions: ["show"],
    });
    // Before the first attempt has begun there is no tab to show yet.
    expect(view({ phase: "waiting", attempt: 0, terminalId: null, nextAttemptAt: NOW + 250 })).toMatchObject({
      title: "Reconnecting to devbox…",
      lines: [],
      actions: [],
    });
  });

  it("counts later attempts and points at the prompt when one is slow", () => {
    const slow = view({ phase: "connecting", attempt: 3, slow: true })!;
    expect(slow.lines[0]).toBe("Attempt 3.");
    expect(slow.lines[1]).toContain("password or a second factor");
    expect(slow.actions).toEqual(["show"]);
  });

  it("shows what the failed attempt printed and when the next one is", () => {
    expect(
      view({
        phase: "waiting",
        attempt: 2,
        terminalId: null,
        nextAttemptAt: NOW + 3_200,
        lastOutput: "ssh: Could not resolve hostname devbox",
      })
    ).toEqual({
      title: "Could not reach devbox",
      lines: ["Trying again in 4 s."],
      command: COMMAND,
      output: "ssh: Could not resolve hostname devbox",
      actions: ["retry"],
    });
    expect(view({ phase: "waiting", attempt: 2, nextAttemptAt: NOW - 50 })!.lines).toEqual(["Trying again."]);
  });

  it("says it has stopped, and when it will start again", () => {
    const stopped = view({ phase: "stopped", terminalId: null, lastOutput: "Operation timed out" })!;
    expect(stopped.title).toBe("Could not reconnect to devbox");
    expect(stopped.lines[0]).toContain("when the network comes back, or when you ask");
    expect(stopped.output).toBe("Operation timed out");
    expect(stopped.actions).toEqual(["reconnect"]);
  });

  it("points at the open tab once the user has been shown it", () => {
    const stopped = view({ phase: "stopped", revealed: true, terminalId: "tab" })!;
    expect(stopped.lines[0]).toContain("The connection's tab is open");
    expect(stopped.actions).toEqual(["reconnect", "show"]);
  });

  it("says the session is gone rather than promising to keep trying", () => {
    const gone = view({
      phase: "gone",
      terminalId: null,
      lastOutput: "no session to attach to; start one with: smux -CC",
    })!;
    expect(gone.title).toBe("This tab's session is gone");
    expect(gone.lines[0]).toContain("devbox was reached");
    expect(gone.lines[0]).toContain("the tab can be closed");
    expect(gone.output).toContain("no session to attach to");
    expect(gone.actions).toEqual(["reconnect"]);
  });

  it("still reads when the server never said what it is called", () => {
    expect(view({ phase: "connecting", host: "" }, { host: null })!.title).toBe("Reconnecting to the server…");
  });
});
