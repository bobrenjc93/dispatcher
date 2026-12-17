/**
 * The command that makes a tmux connection again.
 *
 * A tmux tab's program lives on the server and outlives anything that happens
 * to this machine. What does not survive a restart is the pipe to it: the
 * `ssh` or `et` that carried `tmux -CC`. Making that pipe again takes two
 * things, and this works both out from what is known while the connection is
 * up:
 *
 * - how the machine was reached, which is the command line of the program in
 *   the foreground of the connection's terminal -- host, port, jump host and
 *   every other option exactly as they were typed; and
 * - which session to attach to, which the server reports about itself.
 *
 * The result is one line for a shell, so it can be shown, read and run by
 * hand, and it attaches by itself: nothing is typed at a remote prompt, where
 * it could land in a password field instead.
 */

export type TmuxMultiplexer = "tmux" | "smux";

/** What a server says about itself; the parts of a connection key. */
export interface TmuxServerIdentity {
  /** The machine the server runs on, by its own name for itself. */
  host: string;
  socketPath: string;
  /** The session's id on that server, such as `$0`. */
  sessionId: string;
}

export function parseTmuxConnectionKey(
  connectionKey: string | null | undefined
): TmuxServerIdentity | null {
  if (!connectionKey) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(connectionKey);
    if (!Array.isArray(parsed)) {
      return null;
    }
    const [host, socketPath, sessionId] = parsed;
    if (typeof host !== "string" || typeof socketPath !== "string" || typeof sessionId !== "string") {
      return null;
    }
    return { host, socketPath, sessionId };
  } catch {
    return null;
  }
}

/** One argument, written so a shell reads it back as exactly that argument. */
export function shellQuote(argument: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(argument)) {
    return argument;
  }
  return `'${argument.replace(/'/g, `'\\''`)}'`;
}

export function shellJoin(argv: readonly string[]): string {
  return argv.map(shellQuote).join(" ");
}

function baseName(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}

/** A login shell's own name for itself starts with a dash: `-zsh`. */
function programName(argv0: string): string {
  return baseName(argv0).replace(/^-/, "");
}

const SHELL_NAMES = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "nu", "xonsh"]);

/**
 * Programs whose command line is a secret. The command is saved with the
 * workspace, and a password has no business there.
 */
const SECRET_BEARING_PROGRAMS = new Set(["sshpass"]);

/**
 * What to run on the server's machine to attach to the session.
 *
 * Always an attach, never the command that first made the session: run a
 * second time, that one starts another session on tmux and is refused on
 * smux.
 *
 * @param binary What the multiplexer is called there; its plain name unless
 *   the user ran it by some other path.
 */
export function buildTmuxAttachCommand(
  server: TmuxServerIdentity,
  multiplexer: TmuxMultiplexer,
  binary: string = multiplexer
): string {
  const socketName = baseName(server.socketPath);
  const usesDefaultSocket = socketName === "" || socketName === "default";
  if (multiplexer === "smux") {
    // One session to a server, so there is nothing to name but the server.
    return usesDefaultSocket
      ? `${shellQuote(binary)} -CC a`
      : `${shellQuote(binary)} -L ${shellQuote(socketName)} -CC a`;
  }
  const socket = usesDefaultSocket ? "" : ` -S ${shellQuote(server.socketPath)}`;
  const target = server.sessionId ? ` -t ${shellQuote(server.sessionId)}` : "";
  return `${shellQuote(binary)}${socket} -CC attach${target}`;
}

function mentionsControlMode(command: string): boolean {
  return /(^|\s)-CC(\s|$)/.test(command);
}

/**
 * Whether a command that starts control mode attaches to a session that is
 * already there, as opposed to making one.
 */
function attachesToExistingSession(command: string): boolean {
  return (
    /(^|\s)-CC\s+(a|at|att|atta|attac|attach|attach-session)(\s|$)/.test(command)
    // `new -A` attaches when the session exists; `-As name` is the same flag.
    || /(^|\s)new(-session)?(\s[^;|&]*)?\s-[A-Za-z]*A/.test(command)
  );
}

/**
 * What to do with the command the user gave to be run on the far side.
 *
 * - "attach": there is none, or it made a session; ours goes in its place.
 * - "keep": it attaches, or it is something of the user's own that led to
 *   control mode once -- a script, say -- and is the best guide to doing so
 *   again.
 */
function remoteCommandPlan(remoteCommand: string | null): "attach" | "keep" {
  if (remoteCommand === null || remoteCommand.trim() === "") {
    return "attach";
  }
  if (mentionsControlMode(remoteCommand) && !attachesToExistingSession(remoteCommand)) {
    return "attach";
  }
  return "keep";
}

/**
 * et's arguments, with the attach as the command it runs on connecting.
 *
 * @param args Everything after the program's own name.
 */
function withEtAttach(args: readonly string[], attach: string): string[] {
  const flagIndex = args.findIndex((argument) => argument === "-c" || argument === "--command");
  if (flagIndex !== -1 && flagIndex + 1 < args.length) {
    if (remoteCommandPlan(args[flagIndex + 1]) === "keep") {
      return [...args];
    }
    const next = [...args];
    next[flagIndex + 1] = attach;
    return next;
  }

  const inlineIndex = args.findIndex((argument) => argument.startsWith("--command="));
  if (inlineIndex !== -1) {
    if (remoteCommandPlan(args[inlineIndex].slice("--command=".length)) === "keep") {
      return [...args];
    }
    const next = [...args];
    next[inlineIndex] = `--command=${attach}`;
    return next;
  }

  // et types the command into the login shell it opens, so the multiplexer is
  // found exactly as it was when the user typed it there.
  return [...args, "-c", attach];
}

/** ssh options that take a value, from ssh(1). */
const SSH_VALUE_FLAGS = "BbcDEeFIiJLlmOoPpQRSWw";

/**
 * Walk ssh's options from `start`.
 *
 * @returns Where they end -- the first argument that is not an option or an
 *   option's value -- and whether any of them asked for a terminal.
 */
function skipSshOptions(
  args: readonly string[],
  start: number
): { index: number; asksForTerminal: boolean } {
  let index = start;
  let asksForTerminal = false;
  while (index < args.length) {
    const argument = args[index];
    if (argument === "--") {
      index += 1;
      break;
    }
    if (!argument.startsWith("-") || argument === "-") {
      break;
    }
    let takesNext = false;
    for (let position = 1; position < argument.length; position += 1) {
      const flag = argument[position];
      if (SSH_VALUE_FLAGS.includes(flag)) {
        // The rest of this argument is the value, or the next argument is.
        takesNext = position === argument.length - 1;
        break;
      }
      if (flag === "t") {
        asksForTerminal = true;
      }
    }
    index += takesNext ? 2 : 1;
  }
  return { index, asksForTerminal };
}

/**
 * What to give ssh after the destination so that it attaches.
 *
 * @param args Options, then possibly a command, as ssh takes them following
 *   the destination.
 * @returns "keep" when the user's own command there is to be run again as it
 *   is; otherwise the options to keep, the command to run, and whether ssh
 *   still has to be asked for a terminal -- control mode needs one on the far
 *   side, and ssh gives a command none unless told to.
 */
function planSshAttach(
  args: readonly string[],
  attach: string
): "keep" | { options: string[]; command: string; needsTerminalFlag: boolean } {
  const { index, asksForTerminal } = skipSshOptions(args, 0);
  const remoteArguments = args.slice(index);
  const remoteCommand = remoteArguments.length > 0 ? remoteArguments.join(" ") : null;
  if (remoteCommandPlan(remoteCommand) === "keep") {
    return "keep";
  }
  return {
    options: args.slice(0, index),
    // ssh runs a command in a bare shell that has read none of the user's
    // startup files, so a multiplexer installed under their home directory
    // is not on its path. A login shell is where they typed it, so it is
    // asked for.
    command: `exec "$SHELL" -lic ${shellQuote(attach)}`,
    needsTerminalFlag: !asksForTerminal,
  };
}

function reconnectThroughSsh(argv: readonly string[], attach: string): string | null {
  const { index, asksForTerminal } = skipSshOptions(argv, 1);
  if (index >= argv.length) {
    // No destination to be found; not a command line this understands.
    return null;
  }
  const plan = planSshAttach(argv.slice(index + 1), attach);
  if (plan === "keep") {
    return shellJoin(argv);
  }
  return shellJoin([
    argv[0],
    ...(plan.needsTerminalFlag && !asksForTerminal ? ["-t"] : []),
    ...argv.slice(1, index + 1),
    ...plan.options,
    plan.command,
  ]);
}

/** x2ssh's flags that are switches; every other flag of its takes a value. */
const X2SSH_SWITCHES = new Set([
  "alsologtostderr",
  "et",
  "fallback",
  "logtostderr",
  "mosh",
  "terminal_feedback",
  "tunnel",
  "version",
]);

/**
 * x2ssh reaches a machine and then hands over to ssh, et or mosh:
 * `x2ssh [flags] <host> [ssh or et arguments...]`. The attach goes among the
 * arguments it passes on, in whichever form the program it hands to takes.
 */
function reconnectThroughX2ssh(argv: readonly string[], attach: string): string | null {
  let index = 1;
  let handsTo: "ssh" | "et" | "mosh" = "ssh";
  while (index < argv.length) {
    const argument = argv[index];
    if (argument === "--") {
      index += 1;
      break;
    }
    if (!argument.startsWith("-") || argument === "-") {
      break;
    }
    const [name, value] = argument.replace(/^-+/, "").split(/=(.*)/s);
    const switchedOn = value === undefined || !/^(0|f|false)$/i.test(value);
    if (name === "et" && switchedOn) {
      handsTo = "et";
    } else if (name === "mosh" && switchedOn) {
      handsTo = "mosh";
    }
    // `-flag=value` and switches stand alone; any other flag's value follows.
    index += value !== undefined || X2SSH_SWITCHES.has(name) ? 1 : 2;
  }
  if (index >= argv.length) {
    return null;
  }

  const upToHost = argv.slice(0, index + 1);
  const passedOn = argv.slice(index + 1);
  if (handsTo === "et") {
    return shellJoin([...upToHost, ...withEtAttach(passedOn, attach)]);
  }
  if (handsTo === "ssh") {
    const plan = planSshAttach(passedOn, attach);
    if (plan === "keep") {
      return shellJoin(argv);
    }
    // After the host, where x2ssh passes it on: before it, x2ssh would take
    // the flag for one of its own.
    return shellJoin([
      ...upToHost,
      ...plan.options,
      ...(plan.needsTerminalFlag ? ["-t"] : []),
      plan.command,
    ]);
  }
  // mosh redraws the screen itself and does not carry a control stream; a
  // connection made through it leaves nothing worth running again.
  return null;
}

/**
 * The line that makes this connection again, or null when there is no telling.
 *
 * @param argv The command line of the program in the foreground of the
 *   connection's terminal, one argument each.
 */
export function buildTmuxReconnectCommand(
  argv: readonly string[],
  server: TmuxServerIdentity,
  multiplexer: TmuxMultiplexer
): string | null {
  if (argv.length === 0 || !argv[0]) {
    return null;
  }

  const program = programName(argv[0]);
  if (SHELL_NAMES.has(program) && !argv.slice(1).some((argument) => !argument.startsWith("-"))) {
    // Only the shell itself is there, so whatever reached the server ran
    // inside it and left no command line to read. A shell that was given
    // something to run is a script of the user's, and is handled below like
    // any other program of theirs.
    return null;
  }

  if (SECRET_BEARING_PROGRAMS.has(program)) {
    return null;
  }

  const attach = buildTmuxAttachCommand(server, multiplexer);
  if (program === "et") {
    return shellJoin([argv[0], ...withEtAttach(argv.slice(1), attach)]);
  }
  if (program === "ssh") {
    return reconnectThroughSsh(argv, attach);
  }
  if (program === "x2ssh") {
    return reconnectThroughX2ssh(argv, attach);
  }
  if (program === "tmux" || program === "smux") {
    // The server is on this machine. Called the way the user called it, in
    // case that was by a path.
    return buildTmuxAttachCommand(server, multiplexer, argv[0]);
  }

  // Something else of the user's -- a wrapper script, another remote shell.
  // It led here once, so it is run again as it was, unless that would make a
  // session rather than find this one.
  const whole = argv.join(" ");
  if (mentionsControlMode(whole) && !attachesToExistingSession(whole)) {
    return null;
  }
  return shellJoin(argv);
}

/**
 * Whether what an attempt printed says the session itself is no longer there,
 * as opposed to the machine not being reachable yet. Trying again cannot help
 * with the first.
 */
export function saysSessionIsGone(output: string): boolean {
  return (
    /no session to attach to/i.test(output)
    || /\bno sessions\b/i.test(output)
    || /can't find session/i.test(output)
    || /no server running on/i.test(output)
    || /error connecting to \S+ \((No such file or directory|Connection refused)\)/i.test(output)
  );
}

/** What the shell prints when a reconnect command has returned. */
export const RECONNECT_ENDED_MARKER = "dispatcher: connection ended";

/**
 * The line typed into a shell to run a reconnect command.
 *
 * After the command comes an `echo`, so that the shell itself says when the
 * command has returned -- which, for a command that was meant to stay
 * attached, is how a failed attempt is known. Watching the clock instead
 * cannot tell a command that failed at once from a shell that is still
 * reading its startup files, and just after a restart a shell can take many
 * seconds over those.
 *
 * The words are written in two pieces, so the line as typed -- which the
 * shell echoes back -- does not itself contain them.
 *
 * The leading space keeps the line out of the shell's history where the shell
 * is set up to honour that, as with the app's other typed lines.
 */
export function buildReconnectShellLine(command: string): string {
  const [head, tail] = [RECONNECT_ENDED_MARKER.slice(0, -5), RECONNECT_ENDED_MARKER.slice(-5)];
  return ` ${command}; echo "${head}""${tail}"\n`;
}

/** Whether a line of a terminal's text is the typed line or what it printed. */
function isReconnectBookkeepingLine(line: string): boolean {
  return line.includes(RECONNECT_ENDED_MARKER.slice(0, -5));
}

/** Whether the shell has said, in a terminal's text, that the command returned. */
export function reconnectCommandHasEnded(terminalText: string): boolean {
  // At the end of a line rather than the whole of one: a command that leaves
  // the cursor mid-line has the words printed straight after its own.
  return terminalText.split("\n").some((line) => line.trimEnd().endsWith(RECONNECT_ENDED_MARKER));
}

/**
 * The end of what a returned reconnect command printed, for showing: without
 * the typed line and the shell's closing words, which say nothing about why.
 */
export function readReconnectCommandOutput(terminalText: string, maxLines: number): string | null {
  const lines = terminalText
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "" && !isReconnectBookkeepingLine(line));
  return lines.length === 0 ? null : lines.slice(-maxLines).join("\n");
}

/**
 * The line a reconnect command has stopped at to ask the user for something
 * -- a password, a passcode, a yes to a host key -- or null when it has not.
 *
 * Only ever the last line of the terminal: a prompt is where the cursor is
 * waiting. Reaching a machine afresh, which is what happens after a restart,
 * is exactly when these are asked, and the tab the command runs in is one
 * nobody can see.
 */
export function findCredentialPrompt(terminalText: string): string | null {
  const lines = terminalText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const last = lines[lines.length - 1];
  if (!last) {
    return null;
  }
  const asks =
    /\b(pass(code|word|phrase)|verification code|one[- ]time (code|password)|otp|security (code|key)|pin)\b[^:]{0,60}:$/i.test(last)
    || /\(yes\/no(\/\[fingerprint\])?\)\??$/i.test(last);
  return asks ? last.slice(-120) : null;
}
