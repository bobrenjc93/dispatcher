import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  buildReconnectShellLine,
  buildTmuxAttachCommand,
  buildTmuxReconnectCommand,
  findCredentialPrompt,
  parseTmuxConnectionKey,
  readReconnectCommandOutput,
  RECONNECT_ENDED_MARKER,
  reconnectCommandHasEnded,
  saysSessionIsGone,
  shellJoin,
  shellQuote,
} from "../tmuxReconnectCommand";

const SMUX = { host: "devbox.example.com", socketPath: "/tmp/smux-1081/default", sessionId: "$0" };
const TMUX = { host: "devbox.example.com", socketPath: "/tmp/tmux-501/default", sessionId: "$3" };

/**
 * Run a line the way the app does -- typed into a shell -- with stand-ins for
 * `et` and `ssh` on the path that report the arguments they were given, one
 * per line. What the stand-in saw is what the real program would have.
 */
const sandbox = mkdtempSync(join(tmpdir(), "dispatcher-reconnect-"));
for (const name of ["et", "ssh", "x2ssh"]) {
  const path = join(sandbox, name);
  writeFileSync(path, '#!/bin/sh\nfor argument in "$@"; do printf \'%s\\n\' "$argument"; done\n');
  chmodSync(path, 0o755);
}
/** A stand-in for the user's login shell on the far side. */
const fakeLoginShell = join(sandbox, "login-shell");
writeFileSync(fakeLoginShell, '#!/bin/sh\nfor argument in "$@"; do printf \'%s\\n\' "$argument"; done\n');
chmodSync(fakeLoginShell, 0o755);

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

function argumentsSeenByProgram(line: string): string[] {
  const output = execFileSync("/bin/sh", ["-c", line], {
    env: { PATH: `${sandbox}:/usr/bin:/bin` },
    encoding: "utf8",
  });
  return output.replace(/\n$/, "").split("\n");
}

describe("the parts of a connection key", () => {
  it("reads the server's machine, socket and session back out of a key", () => {
    const key = JSON.stringify(["devbox.example.com", "/tmp/smux-1081/default", "$0", "1788974979"]);
    expect(parseTmuxConnectionKey(key)).toEqual(SMUX);
  });

  it("gives nothing for a key that is missing or is not one", () => {
    expect(parseTmuxConnectionKey(undefined)).toBeNull();
    expect(parseTmuxConnectionKey("")).toBeNull();
    expect(parseTmuxConnectionKey("not json")).toBeNull();
    expect(parseTmuxConnectionKey(JSON.stringify({ host: "x" }))).toBeNull();
    expect(parseTmuxConnectionKey(JSON.stringify(["host", 5, "$0"]))).toBeNull();
  });
});

describe("writing arguments for a shell", () => {
  it("leaves plain words alone and quotes the rest", () => {
    expect(shellQuote("devbox.example.com:8080")).toBe("devbox.example.com:8080");
    expect(shellQuote("smux -CC a")).toBe("'smux -CC a'");
    expect(shellQuote("$0")).toBe("'$0'");
    expect(shellQuote("")).toBe("''");
  });

  it("is read back by a shell as exactly the arguments given", () => {
    const awkward = ["et", "it's", "a b", "$HOME", "`date`", 'say "hi"', "back\\slash", "*", ""];
    expect(argumentsSeenByProgram(shellJoin(awkward))).toEqual(awkward.slice(1));
  });
});

describe("the attach that goes on the end", () => {
  it("attaches to smux by its socket name, and says nothing for the default one", () => {
    expect(buildTmuxAttachCommand(SMUX, "smux")).toBe("smux -CC a");
    expect(buildTmuxAttachCommand({ ...SMUX, socketPath: "/tmp/smux-1081/work" }, "smux"))
      .toBe("smux -L work -CC a");
  });

  it("attaches to tmux by session, so a server with several finds the right one", () => {
    expect(buildTmuxAttachCommand(TMUX, "tmux")).toBe("tmux -CC attach -t '$3'");
    expect(buildTmuxAttachCommand({ ...TMUX, socketPath: "/home/me/sock dir/main" }, "tmux"))
      .toBe("tmux -S '/home/me/sock dir/main' -CC attach -t '$3'");
  });
});

describe("reconnecting through et", () => {
  it("adds the attach to a command line that only reached the machine", () => {
    const line = buildTmuxReconnectCommand(["et", "-x", "devbox.example.com:8080"], SMUX, "smux");
    expect(line).toBe("et -x devbox.example.com:8080 -c 'smux -CC a'");
    expect(argumentsSeenByProgram(line!)).toEqual(["-x", "devbox.example.com:8080", "-c", "smux -CC a"]);
  });

  it("keeps every option the user gave, by whatever path et was run", () => {
    const line = buildTmuxReconnectCommand(
      ["/usr/local/bin/et", "-p", "2022", "--jumphost", "bastion", "me@devbox", "-t", "8080:80"],
      TMUX,
      "tmux"
    );
    expect(argumentsSeenByProgram(line!.replace("/usr/local/bin/et", "et"))).toEqual([
      "-p", "2022", "--jumphost", "bastion", "me@devbox", "-t", "8080:80",
      "-c", "tmux -CC attach -t '$3'",
    ]);
  });

  it("runs again, unchanged, a command line that already attaches", () => {
    const argv = ["et", "devbox:8080", "-c", "smux -CC a"];
    expect(buildTmuxReconnectCommand(argv, SMUX, "smux")).toBe("et devbox:8080 -c 'smux -CC a'");
    expect(
      buildTmuxReconnectCommand(["et", "devbox", "--command=tmux -CC new -A -s main"], TMUX, "tmux")
    ).toBe("et devbox '--command=tmux -CC new -A -s main'");
  });

  it("is the same line again when read from a connection it made itself", () => {
    const first = buildTmuxReconnectCommand(["et", "devbox:8080"], SMUX, "smux")!;
    const second = buildTmuxReconnectCommand(["et", ...argumentsSeenByProgram(first)], SMUX, "smux");
    expect(second).toBe(first);
  });

  it("attaches where the original command line made the session", () => {
    // Run a second time, `smux -CC` is refused and `tmux -CC` starts another
    // session beside the one the tabs are in.
    expect(buildTmuxReconnectCommand(["et", "devbox", "-c", "smux -CC"], SMUX, "smux"))
      .toBe("et devbox -c 'smux -CC a'");
    expect(buildTmuxReconnectCommand(["et", "devbox", "--command=tmux -CC new -s work"], TMUX, "tmux"))
      .toBe("et devbox '--command=tmux -CC attach -t '\\''$3'\\'''");
  });

  it("runs the user's own remote command again when it is not plainly tmux", () => {
    // A script of theirs that led to control mode once is the best guide to
    // getting there again.
    expect(buildTmuxReconnectCommand(["et", "devbox", "-c", "~/bin/work"], SMUX, "smux"))
      .toBe("et devbox -c '~/bin/work'");
  });
});

describe("reconnecting through ssh", () => {
  it("asks for a terminal and attaches from a login shell", () => {
    const line = buildTmuxReconnectCommand(["ssh", "devbox"], SMUX, "smux")!;
    const seen = argumentsSeenByProgram(line);
    expect(seen.slice(0, 2)).toEqual(["-t", "devbox"]);
    // What ssh hands to the far side is run by the user's shell there, and
    // ends up as a login shell running the attach.
    const remote = execFileSync("/bin/sh", ["-c", seen[2]], {
      env: { PATH: "/usr/bin:/bin", SHELL: fakeLoginShell },
      encoding: "utf8",
    });
    expect(remote.replace(/\n$/, "").split("\n")).toEqual(["-lic", "smux -CC a"]);
  });

  it("finds the destination past options that take a value", () => {
    const line = buildTmuxReconnectCommand(
      ["ssh", "-p", "2222", "-o", "ServerAliveInterval=30", "-J", "bastion", "-A", "-i/keys/id", "me@devbox"],
      TMUX,
      "tmux"
    )!;
    const seen = argumentsSeenByProgram(line);
    expect(seen.slice(0, -1)).toEqual([
      "-t", "-p", "2222", "-o", "ServerAliveInterval=30", "-J", "bastion", "-A", "-i/keys/id", "me@devbox",
    ]);
    expect(seen[seen.length - 1]).toBe(`exec "$SHELL" -lic 'tmux -CC attach -t '\\''$3'\\'''`);
  });

  it("does not ask for a terminal twice", () => {
    const line = buildTmuxReconnectCommand(["ssh", "-tt", "devbox"], SMUX, "smux")!;
    expect(argumentsSeenByProgram(line).slice(0, 2)).toEqual(["-tt", "devbox"]);
  });

  it("runs again, unchanged, a command line that already attaches", () => {
    expect(buildTmuxReconnectCommand(["ssh", "-t", "devbox", "tmux", "-CC", "attach"], TMUX, "tmux"))
      .toBe("ssh -t devbox tmux -CC attach");
    expect(buildTmuxReconnectCommand(["ssh", "-t", "devbox", "tmux -CC new -As main"], TMUX, "tmux"))
      .toBe("ssh -t devbox 'tmux -CC new -As main'");
  });

  it("attaches where the original command line made the session", () => {
    const line = buildTmuxReconnectCommand(["ssh", "-t", "devbox", "tmux", "-CC"], TMUX, "tmux")!;
    const seen = argumentsSeenByProgram(line);
    expect(seen.slice(0, 2)).toEqual(["-t", "devbox"]);
    expect(seen[2]).toContain("tmux -CC attach -t");
  });

  it("gives up on a command line with no destination in it", () => {
    expect(buildTmuxReconnectCommand(["ssh", "-p", "22"], TMUX, "tmux")).toBeNull();
  });
});

describe("reconnecting through x2ssh", () => {
  it("passes the attach on to et when x2ssh is using et", () => {
    const line = buildTmuxReconnectCommand(["x2ssh", "-et", "devbox.example.com"], SMUX, "smux");
    expect(line).toBe("x2ssh -et devbox.example.com -c 'smux -CC a'");
    expect(argumentsSeenByProgram(line!)).toEqual(["-et", "devbox.example.com", "-c", "smux -CC a"]);
  });

  it("finds the host past x2ssh's own flags, with their values in either form", () => {
    expect(
      buildTmuxReconnectCommand(
        ["/usr/local/bin/x2ssh", "-et", "-terminal_feedback", "-etport", "8080", "-jumphost=shell.example.com", "devbox"],
        SMUX,
        "smux"
      )
    ).toBe("/usr/local/bin/x2ssh -et -terminal_feedback -etport 8080 -jumphost=shell.example.com devbox -c 'smux -CC a'");
    // A flag's value is not mistaken for the host.
    expect(buildTmuxReconnectCommand(["x2ssh", "--et", "-et_path", "et-nightly", "devbox", "-x"], SMUX, "smux"))
      .toBe("x2ssh --et -et_path et-nightly devbox -x -c 'smux -CC a'");
  });

  it("is the same line again when read from a connection it made itself", () => {
    const first = buildTmuxReconnectCommand(["x2ssh", "-et", "devbox"], SMUX, "smux")!;
    expect(buildTmuxReconnectCommand(["x2ssh", ...argumentsSeenByProgram(first)], SMUX, "smux")).toBe(first);
  });

  it("attaches from a login shell when x2ssh is using ssh", () => {
    const line = buildTmuxReconnectCommand(["x2ssh", "devbox"], TMUX, "tmux")!;
    const seen = argumentsSeenByProgram(line);
    expect(seen.slice(0, 2)).toEqual(["devbox", "-t"]);
    expect(seen[2]).toBe(`exec "$SHELL" -lic 'tmux -CC attach -t '\\''$3'\\'''`);
    // With ssh options of the user's after the host, the attach follows them.
    const withOptions = argumentsSeenByProgram(
      buildTmuxReconnectCommand(["x2ssh", "-et=false", "devbox", "-A", "-p", "2222"], SMUX, "smux")!
    );
    expect(withOptions.slice(0, 6)).toEqual(["-et=false", "devbox", "-A", "-p", "2222", "-t"]);
    expect(withOptions[6]).toBe(`exec "$SHELL" -lic 'smux -CC a'`);
  });

  it("runs again, unchanged, a command line that already attaches", () => {
    expect(buildTmuxReconnectCommand(["x2ssh", "-et", "devbox", "-c", "smux -CC a"], SMUX, "smux"))
      .toBe("x2ssh -et devbox -c 'smux -CC a'");
    expect(buildTmuxReconnectCommand(["x2ssh", "devbox", "-t", "tmux", "-CC", "attach"], TMUX, "tmux"))
      .toBe("x2ssh devbox -t tmux -CC attach");
  });

  it("records nothing for mosh, or with no host", () => {
    expect(buildTmuxReconnectCommand(["x2ssh", "-mosh", "devbox"], SMUX, "smux")).toBeNull();
    expect(buildTmuxReconnectCommand(["x2ssh", "-et"], SMUX, "smux")).toBeNull();
    expect(buildTmuxReconnectCommand(["x2ssh", "-etport", "8080"], SMUX, "smux")).toBeNull();
  });
});

describe("other ways a server is reached", () => {
  it("attaches to a server on this machine the way the user ran it", () => {
    expect(buildTmuxReconnectCommand(["smux", "-CC"], SMUX, "smux")).toBe("smux -CC a");
    expect(buildTmuxReconnectCommand(["/opt/bin/tmux", "-CC", "new"], TMUX, "tmux"))
      .toBe("/opt/bin/tmux -CC attach -t '$3'");
  });

  it("runs a wrapper of the user's own again as it was", () => {
    expect(buildTmuxReconnectCommand(["dev", "box 1"], SMUX, "smux")).toBe("dev 'box 1'");
    // A script is seen as the shell that is running it, with the script as
    // its first argument.
    expect(buildTmuxReconnectCommand(["/bin/sh", "/Users/me/bin/dev", "box 1"], SMUX, "smux"))
      .toBe("/bin/sh /Users/me/bin/dev 'box 1'");
    expect(buildTmuxReconnectCommand(["mosh", "devbox", "--", "tmux", "-CC", "attach"], TMUX, "tmux"))
      .toBe("mosh devbox -- tmux -CC attach");
  });

  it("records nothing for one that would make a second session", () => {
    expect(buildTmuxReconnectCommand(["mosh", "devbox", "--", "tmux", "-CC"], TMUX, "tmux")).toBeNull();
  });

  it("records nothing for a command line with a password in it", () => {
    expect(buildTmuxReconnectCommand(["sshpass", "-p", "hunter2", "ssh", "devbox"], SMUX, "smux")).toBeNull();
  });

  it("records nothing when only the shell is there", () => {
    expect(buildTmuxReconnectCommand(["-zsh"], SMUX, "smux")).toBeNull();
    expect(buildTmuxReconnectCommand(["/bin/bash", "-l"], SMUX, "smux")).toBeNull();
    expect(buildTmuxReconnectCommand([], SMUX, "smux")).toBeNull();
  });
});

describe("telling a session that is gone from a machine that is not there yet", () => {
  it("recognises what smux and tmux say when there is nothing to attach to", () => {
    expect(saysSessionIsGone("no session to attach to; start one with: smux -CC")).toBe(true);
    expect(saysSessionIsGone("no sessions")).toBe(true);
    expect(saysSessionIsGone("can't find session: $3")).toBe(true);
    expect(saysSessionIsGone("no server running on /tmp/tmux-501/default")).toBe(true);
    expect(saysSessionIsGone("error connecting to /tmp/tmux-501/default (No such file or directory)")).toBe(true);
  });

  it("does not take a network failure for it", () => {
    expect(saysSessionIsGone("ssh: Could not resolve hostname devbox: nodename nor servname provided")).toBe(false);
    expect(saysSessionIsGone("ssh: connect to host devbox port 22: Operation timed out")).toBe(false);
    expect(saysSessionIsGone("Could not reach the ET server: devbox:2022")).toBe(false);
    expect(saysSessionIsGone("")).toBe(false);
  });
});

describe("the line typed into the shell", () => {
  const command = "et devbox:8080 -c 'smux -CC a'";

  it("has the shell say when the command has returned", () => {
    const line = buildReconnectShellLine(command);
    expect(line.startsWith(` ${command}; echo `)).toBe(true);
    expect(line.endsWith("\n")).toBe(true);

    // Run for real, with a stand-in for et that returns at once.
    const output = execFileSync("/bin/sh", ["-c", line], {
      env: { PATH: `${sandbox}:/usr/bin:/bin` },
      encoding: "utf8",
    });
    expect(output.trimEnd().split("\n").pop()).toBe(RECONNECT_ENDED_MARKER);
    expect(reconnectCommandHasEnded(output)).toBe(true);
  });

  it("is not taken for its own result when the shell echoes it back", () => {
    const line = buildReconnectShellLine(command);
    expect(line).not.toContain(RECONNECT_ENDED_MARKER);
    expect(reconnectCommandHasEnded(`me@mac ~ % ${line}`)).toBe(false);
    // Nor when the terminal has wrapped the line anywhere along it.
    for (let width = 20; width <= line.length; width += 1) {
      const wrapped = line.match(new RegExp(`.{1,${width}}`, "g"))!.join("\n");
      expect(reconnectCommandHasEnded(wrapped)).toBe(false);
    }
  });

  it("sees the shell's words even when the command left the cursor mid-line", () => {
    expect(reconnectCommandHasEnded(`Connection closed.${RECONNECT_ENDED_MARKER}\nme@mac ~ % `)).toBe(true);
    expect(reconnectCommandHasEnded("me@mac ~ % ")).toBe(false);
    expect(reconnectCommandHasEnded("")).toBe(false);
  });

  it("shows what the command printed, and neither the line nor the shell's words", () => {
    const screen = [
      `me@mac ~ % ${buildReconnectShellLine(command).trimEnd()}`,
      "",
      "ssh: Could not resolve hostname devbox",
      "Could not make initial connection to devbox:8080",
      RECONNECT_ENDED_MARKER,
      "me@mac ~ % ",
    ].join("\n");

    expect(readReconnectCommandOutput(screen, 6)).toBe(
      "ssh: Could not resolve hostname devbox\nCould not make initial connection to devbox:8080\nme@mac ~ %"
    );
    expect(readReconnectCommandOutput(screen, 1)).toBe("me@mac ~ %");
    expect(readReconnectCommandOutput(`me@mac ~ % ${buildReconnectShellLine(command)}`, 6)).toBeNull();
  });
});

describe("seeing that a command has stopped to ask for something", () => {
  const typed = `me@mac ~ % ${buildReconnectShellLine("x2ssh -et devbox -c 'smux -CC a'")}`;

  it("finds the prompt the cursor is waiting at", () => {
    expect(findCredentialPrompt(`${typed}(me@devbox) Duo two-factor login for me\nEnter a passcode:\nPasscode:`))
      .toBe("Passcode:");
    expect(findCredentialPrompt(`${typed}me@devbox's password: `)).toBe("me@devbox's password:");
    expect(findCredentialPrompt(`${typed}Enter passphrase for key '/Users/me/.ssh/id_ed25519': `))
      .toBe("Enter passphrase for key '/Users/me/.ssh/id_ed25519':");
    expect(findCredentialPrompt(`${typed}Passcode or option (1-3): `)).toBe("Passcode or option (1-3):");
    expect(findCredentialPrompt(`${typed}Verification code: `)).toBe("Verification code:");
    expect(
      findCredentialPrompt(`${typed}Are you sure you want to continue connecting (yes/no/[fingerprint])? `)
    ).toBe("Are you sure you want to continue connecting (yes/no/[fingerprint])?");
  });

  it("finds nothing while the command is simply running, or once it is past the prompt", () => {
    expect(findCredentialPrompt("")).toBeNull();
    expect(findCredentialPrompt("me@mac ~ % ")).toBeNull();
    // The line as typed, which the shell echoes back, is not a prompt.
    expect(findCredentialPrompt(typed)).toBeNull();
    expect(findCredentialPrompt(`${typed}Connecting to devbox...`)).toBeNull();
    expect(findCredentialPrompt(`${typed}Passcode:\nSuccess. Logging you in...`)).toBeNull();
    // Something that only mentions a password.
    expect(findCredentialPrompt(`${typed}Your password expires in 3 days.`)).toBeNull();
    expect(findCredentialPrompt(`${typed}Password accepted: welcome`)).toBeNull();
  });

  it("keeps a long prompt to a length that can be shown", () => {
    const prompt = findCredentialPrompt(`${typed}${"x".repeat(300)} password:`);
    expect(prompt).toHaveLength(120);
    expect(prompt!.endsWith("password:")).toBe(true);
  });
});
