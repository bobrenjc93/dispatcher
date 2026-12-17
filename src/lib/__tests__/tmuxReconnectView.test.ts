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
    prompt: null,
    nextAttemptAt: null,
    terminalId: "tab",
    revealed: false,
    lastOutput: null,
    ...patch,
  };
}

function view(
  patch: Partial<TmuxReconnectStatus> | null,
  options: {
    command?: string;
    canAct?: boolean;
    host?: string | null;
    reachesAnotherSession?: boolean;
  } = {}
) {
  return describeTmuxReconnect({
    host: options.host === undefined ? "devbox" : options.host,
    command: "command" in options ? options.command : COMMAND,
    status: patch === null ? undefined : status(patch),
    reachesAnotherSession: options.reachesAnotherSession ?? false,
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
      mainAction: "reconnect",
    });
  });

  it("offers nothing to press on a phone, where the desktop does the reconnecting", () => {
    const phone = view(null, { canAct: false })!;
    expect(phone.actions).toEqual([]);
    expect(phone.mainAction).toBeNull();
    expect(phone.lines[0]).toContain("The desktop app can make it again");
    expect(view({ phase: "stopped", terminalId: null }, { canAct: false })!.actions).toEqual([]);
    expect(view({ phase: "connecting" }, { canAct: false })!.actions).toEqual([]);
    expect(view({ phase: "connecting", prompt: "Passcode:" }, { canAct: false })!.actions).toEqual([]);
  });

  it("says it is reconnecting, with a way to see it run that is not pressed on the user", () => {
    expect(view({ phase: "connecting", attempt: 1 })).toEqual({
      title: "Reconnecting to devbox…",
      lines: [],
      command: COMMAND,
      output: null,
      actions: ["show"],
      mainAction: null,
    });
    // Before the first attempt has begun there is no tab to show yet.
    expect(view({ phase: "waiting", attempt: 0, terminalId: null, nextAttemptAt: NOW + 250 })).toMatchObject({
      title: "Reconnecting to devbox…",
      lines: [],
      actions: [],
      mainAction: null,
    });
  });

  it("says at once when the command has stopped to ask for something", () => {
    expect(view({ phase: "connecting", prompt: "Passcode:" })).toEqual({
      title: "devbox is waiting for you",
      lines: ["It is asking for a password or passcode. Show connection brings the prompt up."],
      command: COMMAND,
      output: "Passcode:",
      actions: ["show"],
      mainAction: "show",
    });
    // Once its tab has been brought up, that is where to answer.
    expect(view({ phase: "connecting", prompt: "Passcode:", revealed: true })!.lines).toEqual([
      "It is asking for a password or passcode in the connection's tab.",
    ]);
  });

  it("counts later attempts and points at the tab when one is slow", () => {
    const slow = view({ phase: "connecting", attempt: 3, slow: true })!;
    expect(slow.lines).toEqual([
      "Attempt 3.",
      "Still waiting. Show connection brings up the tab it is running in.",
    ]);
    expect(slow.actions).toEqual(["show"]);
    expect(slow.mainAction).toBe("show");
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
      mainAction: "retry",
    });
    expect(view({ phase: "waiting", attempt: 2, nextAttemptAt: NOW - 50 })!.lines).toEqual(["Trying again."]);
  });

  it("says it has stopped, and when it will start again", () => {
    const stopped = view({ phase: "stopped", terminalId: null, lastOutput: "Operation timed out" })!;
    expect(stopped.title).toBe("Could not reconnect to devbox");
    expect(stopped.lines[0]).toContain("when the network comes back, or when you ask");
    expect(stopped.output).toBe("Operation timed out");
    expect(stopped.actions).toEqual(["reconnect"]);
    expect(stopped.mainAction).toBe("reconnect");
  });

  it("points at the open tab once the user has been shown it", () => {
    const stopped = view({ phase: "stopped", revealed: true, terminalId: "tab" })!;
    expect(stopped.lines[0]).toContain("The connection's tab is open");
    expect(stopped.actions).toEqual(["reconnect", "show"]);
    expect(stopped.mainAction).toBe("reconnect");
  });

  it("says the session is gone, and does not press another try on the user", () => {
    const gone = view({
      phase: "gone",
      terminalId: null,
      lastOutput: "no session to attach to; start one with: smux -CC",
    })!;
    expect(gone.title).toBe("This tab's session is gone");
    expect(gone.lines[0]).toContain("devbox was reached");
    expect(gone.lines[0]).toContain("the tab can be closed");
    expect(gone.output).toContain("no session to attach to");
    // Still there to press, but it has just been tried.
    expect(gone.actions).toEqual(["reconnect"]);
    expect(gone.mainAction).toBeNull();
  });

  it("offers nothing when the command is connected to a different session", () => {
    // Whether a reconnection found that out just now, or the app started
    // with the other session already up.
    const expected = {
      title: "This tab's session is gone",
      lines: [
        "The connection to devbox now reaches a different session from the one this tab was in, "
          + "so the tab cannot be brought back. What was running in it has most likely ended, "
          + "and the tab can be closed.",
      ],
      command: null,
      output: null,
      actions: [],
      mainAction: null,
    };
    expect(view({ phase: "gone", terminalId: null }, { reachesAnotherSession: true })).toEqual(expected);
    expect(view(null, { reachesAnotherSession: true })).toEqual(expected);
    expect(view({ phase: "stopped", terminalId: null }, { reachesAnotherSession: true })).toEqual(expected);
  });

  it("goes on reporting an attempt that is under way all the same", () => {
    expect(view({ phase: "connecting" }, { reachesAnotherSession: true })!.title).toBe("Reconnecting to devbox…");
  });

  it("still reads when the server never said what it is called", () => {
    expect(view({ phase: "connecting", host: "" }, { host: null })!.title).toBe("Reconnecting to the server…");
  });
});
