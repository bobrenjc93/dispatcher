/**
 * A program saying what it is doing: OSC 7501, the Program Status Protocol.
 *
 * A tab's dot has always been a guess from how quiet the tab has gone, and for
 * an agent quiet is a poor witness: thinking, or waiting two minutes on a
 * tool, looks exactly like having finished, and a spinner repainting looks
 * exactly like work. Every refinement since -- thresholds per tab, the
 * decoration rollback, attention markers -- has been a better guess.
 *
 * The program knows. Claude Code, Codex and pi all report it with this
 * escape sequence: `working` the moment a prompt is submitted, `done` when the
 * turn ends, `blocked` with a reason while a permission prompt is up, `idle`
 * at rest, `clear` on the way out. Where a tab's program says so, that is the
 * tab's status and the guessing stops (see applyProgramStatus in
 * terminalScreenshotStatus.ts). A shell, or `make`, says nothing and is judged
 * by its silence as before.
 *
 * Two of those three ask first: `OSC 7501 ; ?` followed by a device-attributes
 * query, and a terminal that answers the second without having answered the
 * first is taken not to speak the protocol. For a local shell that answer is
 * Dispatcher's to give (buildProgramStatusProbeReply). For a tmux pane it
 * cannot be: the server answers device attributes itself, at once, and
 * anything sent from here arrives after the program has stopped listening.
 * smux answers the question itself; stock tmux does not, so behind tmux only a
 * program that reports without asking -- Codex -- is heard.
 *
 * The wire format, from the published spec:
 *
 *   OSC 7501 ; state=<state>[:kind=<kind>][:app=<name>][:id=<id>]
 *              [:progress=<0-100>][:msg=<base64>][:title=<base64>] ST
 *
 * A record is addressed by `id` (absent for a program's single record), ids
 * nest with `/`, and `state=clear` removes a record and everything beneath it.
 */

import { debugLog } from "./debugLog";

export type ProgramState = "idle" | "working" | "done" | "blocked" | "error";

const PROGRAM_STATES: ReadonlySet<string> = new Set([
  "idle",
  "working",
  "done",
  "blocked",
  "error",
]);

/** The states in which a program has stopped to tell its user something. */
const CALLS_FOR_ITS_USER: ReadonlySet<ProgramState> = new Set(["blocked", "error", "done"]);

/**
 * Which record speaks for a terminal that holds several.
 *
 * Codex keeps a named record for a prompt at startup beside the unnamed one
 * for the session, so "blocked" and "idle" are both true at once -- and the
 * one that needs a person is the one worth showing.
 */
const STATE_URGENCY: Record<ProgramState, number> = {
  blocked: 4,
  error: 3,
  working: 2,
  done: 1,
  idle: 0,
};

export interface ProgramStatusReport {
  /** `clear` removes records rather than describing one. */
  state: ProgramState | "clear";
  /** "" addresses the program's single unnamed record, or with `clear`, all of them. */
  id: string;
  kind?: string;
  app?: string;
  /** Why it is blocked, or what it is doing, in the program's own words. */
  message?: string;
  title?: string;
  progress?: number;
}

const INTRODUCER = "\u001b]7501;";
const BEL = "\u0007";
const ST = "\u001b\\";
/** The protocol's own ceiling on one sequence. */
const MAX_SEQUENCE_CHARS = 4096;
/** How many records one terminal may hold; the protocol asks for at least 64. */
const MAX_RECORDS = 64;

const TOKEN_PATTERN = /^[A-Za-z0-9_.+/-]{1,128}$/;

export type ProgramStatusTerminator = typeof BEL | typeof ST;

export interface ProgramStatusScan {
  reports: ProgramStatusReport[];
  /** How each "do you speak this?" question in the chunk was terminated, in order. */
  probes: ProgramStatusTerminator[];
  /** The start of a sequence the chunk ended in the middle of. */
  carry: string;
}

const EMPTY_SCAN: ProgramStatusScan = Object.freeze({
  reports: [],
  probes: [],
  carry: "",
}) as ProgramStatusScan;

function decodeFreeText(value: string | undefined, maxChars: number): string | undefined {
  if (!value) {
    return undefined;
  }
  try {
    const padded = value + "=".repeat((4 - (value.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    const text = new TextDecoder("utf-8", { fatal: false })
      .decode(bytes)
      // One line of plain text is all it is for. Whatever else is in there
      // came from a program that already controls the screen, and is not to
      // be trusted with a tooltip or a log line.
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .trim();
    return text ? text.slice(0, maxChars) : undefined;
  } catch {
    return undefined;
  }
}

/** One report's body -- what follows `OSC 7501 ;` -- or null if it is not one. */
export function parseProgramStatusBody(body: string): ProgramStatusReport | null {
  const fields = new Map<string, string>();
  for (const part of body.split(":")) {
    const equals = part.indexOf("=");
    if (equals <= 0) {
      continue;
    }
    const key = part.slice(0, equals);
    if (!fields.has(key)) {
      fields.set(key, part.slice(equals + 1));
    }
  }

  const state = fields.get("state");
  if (!state || (state !== "clear" && !PROGRAM_STATES.has(state))) {
    // Malformed, or a state from a later revision. Not ours to guess at.
    return null;
  }
  const id = fields.get("id") ?? "";
  if (id !== "" && !TOKEN_PATTERN.test(id)) {
    return null;
  }

  const report: ProgramStatusReport = { state: state as ProgramStatusReport["state"], id };
  const kind = fields.get("kind");
  if (kind && TOKEN_PATTERN.test(kind)) {
    report.kind = kind;
  }
  const app = fields.get("app");
  if (app && TOKEN_PATTERN.test(app)) {
    report.app = app;
  }
  const progress = Number.parseInt(fields.get("progress") ?? "", 10);
  if (Number.isFinite(progress) && progress >= 0 && progress <= 100) {
    report.progress = progress;
  }
  const message = decodeFreeText(fields.get("msg"), 200);
  if (message) {
    report.message = message;
  }
  const title = decodeFreeText(fields.get("title"), 120);
  if (title) {
    report.title = title;
  }
  return report;
}

/**
 * Every status sequence in a chunk of terminal output.
 *
 * `carry` is what the previous chunk left unfinished. Output arrives in
 * whatever pieces the pty and the network cut it into, and a sequence split
 * across two of them is still one sequence.
 */
export function scanProgramStatus(carry: string, data: string): ProgramStatusScan {
  if (carry === "" && !data.includes("\u001b")) {
    return EMPTY_SCAN;
  }
  const text = carry + data;
  const reports: ProgramStatusReport[] = [];
  const probes: ProgramStatusTerminator[] = [];
  let nextCarry = "";
  let index = 0;

  while (index < text.length) {
    const start = text.indexOf(INTRODUCER, index);
    if (start < 0) {
      break;
    }
    const bodyStart = start + INTRODUCER.length;
    let bodyEnd = -1;
    let terminator: ProgramStatusTerminator | null = null;
    let abandonedAt = -1;
    for (let cursor = bodyStart; cursor < text.length; cursor += 1) {
      const code = text.charCodeAt(cursor);
      if (code === 0x07) {
        bodyEnd = cursor;
        terminator = BEL;
        break;
      }
      if (code === 0x1b) {
        if (cursor + 1 >= text.length) {
          break; // Possibly the first half of ST; the next chunk will say.
        }
        if (text[cursor + 1] === "\\") {
          bodyEnd = cursor;
          terminator = ST;
        } else {
          // Any other escape ends the string unfinished, as it does in a terminal.
          abandonedAt = cursor;
        }
        break;
      }
      if (cursor - bodyStart >= MAX_SEQUENCE_CHARS) {
        abandonedAt = cursor;
        break;
      }
    }

    if (abandonedAt >= 0) {
      index = abandonedAt;
      continue;
    }
    if (terminator === null) {
      nextCarry = text.slice(start);
      break;
    }

    const body = text.slice(bodyStart, bodyEnd);
    if (body === "?") {
      probes.push(terminator);
    } else {
      const report = parseProgramStatusBody(body);
      if (report) {
        reports.push(report);
      }
    }
    index = bodyEnd + terminator.length;
  }

  if (nextCarry === "") {
    // The chunk may end inside the introducer itself.
    const tail = text.slice(Math.max(index, text.length - (INTRODUCER.length - 1)));
    for (let length = Math.min(INTRODUCER.length - 1, tail.length); length > 0; length -= 1) {
      if (tail.endsWith(INTRODUCER.slice(0, length))) {
        nextCarry = INTRODUCER.slice(0, length);
        break;
      }
    }
  }

  if (reports.length === 0 && probes.length === 0 && nextCarry === "") {
    return EMPTY_SCAN;
  }
  return { reports, probes, carry: nextCarry };
}

/** The answer to "do you speak this?", ended the way the question was. */
export function buildProgramStatusProbeReply(terminator: ProgramStatusTerminator): string {
  return `${INTRODUCER}?${terminator}`;
}

interface ProgramRecord {
  id: string;
  state: ProgramState;
  kind?: string;
  app?: string;
  message?: string;
  title?: string;
}

/** What a terminal's program is saying, reduced to the one thing a dot can show. */
export interface ProgramStatusSummary {
  state: ProgramState;
  /** With `blocked`: permission, question or auth. */
  kind?: string;
  app?: string;
  message?: string;
  /** When the terminal entered this state. */
  since: number;
  /**
   * When the program last stopped to tell its user something -- finished,
   * failed, or blocked on them -- or 0 if it has not, or did so before this
   * run of the app was listening.
   *
   * Zero for the unwitnessed case on purpose. A report replayed after a
   * reload, or read back from the server on attach, says what state the
   * program is in and nothing about when it got there; treating it as fresh
   * would have every tab that finished yesterday ask for its user at once.
   */
  newsAt: number;
}

interface TerminalProgramStatus {
  records: Map<string, ProgramRecord>;
  carry: string;
  summary: ProgramStatusSummary | null;
}

type ProgramStatusListener = (terminalId: string, summary: ProgramStatusSummary | null) => void;

interface ProgramStatusRuntime {
  terminals: Map<string, TerminalProgramStatus>;
  listeners: Set<ProgramStatusListener>;
}

declare global {
  // eslint-disable-next-line no-var
  var __dispatcherProgramStatusRuntime: ProgramStatusRuntime | undefined;
}

/**
 * Held on globalThis, like every other piece of state two modules share here:
 * recorded where output is decoded, read where the dot is decided, and a dev
 * reload must not hand the two sides different maps.
 */
function runtime(): ProgramStatusRuntime {
  const existing = globalThis.__dispatcherProgramStatusRuntime;
  if (existing) {
    return existing;
  }
  const created: ProgramStatusRuntime = { terminals: new Map(), listeners: new Set() };
  globalThis.__dispatcherProgramStatusRuntime = created;
  return created;
}

function pickSpeakingRecord(records: Map<string, ProgramRecord>): ProgramRecord | null {
  let chosen: ProgramRecord | null = null;
  for (const record of records.values()) {
    if (chosen === null || STATE_URGENCY[record.state] > STATE_URGENCY[chosen.state]) {
      chosen = record;
    }
  }
  return chosen;
}

function applyReport(records: Map<string, ProgramRecord>, report: ProgramStatusReport) {
  if (report.state === "clear") {
    if (report.id === "") {
      records.clear();
      return;
    }
    for (const id of [...records.keys()]) {
      if (id === report.id || id.startsWith(`${report.id}/`)) {
        records.delete(id);
      }
    }
    return;
  }
  if (!records.has(report.id) && records.size >= MAX_RECORDS) {
    return;
  }
  records.set(report.id, {
    id: report.id,
    state: report.state,
    kind: report.kind,
    app: report.app,
    message: report.message,
    title: report.title,
  });
}

/**
 * Re-derive a terminal's summary after its records changed, and say so if the
 * answer is different.
 */
function settle(
  terminalId: string,
  terminal: TerminalProgramStatus,
  now: number,
  witnessed: boolean,
  cause: string
) {
  const previous = terminal.summary;
  const speaking = pickSpeakingRecord(terminal.records);
  let next: ProgramStatusSummary | null = null;
  if (speaking) {
    const entered =
      previous === null || previous.state !== speaking.state || previous.kind !== speaking.kind;
    let newsAt = previous?.newsAt ?? 0;
    if (entered) {
      if (CALLS_FOR_ITS_USER.has(speaking.state)) {
        newsAt = witnessed ? now : 0;
      } else if (speaking.state === "working") {
        // Back at work: whatever it stopped to say before is no longer the
        // latest word, and must not resurface when it next comes to rest.
        newsAt = 0;
      }
    }
    next = {
      state: speaking.state,
      kind: speaking.kind,
      app: speaking.app,
      message: speaking.message ?? speaking.title,
      since: entered ? now : (previous?.since ?? now),
      newsAt,
    };
  }
  terminal.summary = next;

  const changed =
    (previous === null) !== (next === null)
    || previous?.state !== next?.state
    || previous?.kind !== next?.kind
    || previous?.app !== next?.app
    || previous?.message !== next?.message;
  if (!changed) {
    return;
  }
  debugLog("status.program", "program reported its status", {
    terminalId,
    cause,
    witnessed,
    previous: previous ? `${previous.state}${previous.kind ? `/${previous.kind}` : ""}` : null,
    state: next?.state ?? null,
    kind: next?.kind ?? null,
    app: next?.app ?? null,
    message: next?.message ?? null,
    records: terminal.records.size,
  });
  for (const listener of runtime().listeners) {
    listener(terminalId, next);
  }
}

export interface NoteProgramOutputOptions {
  now?: number;
  /**
   * False when the output is a replay of something an earlier page already
   * saw. Its reports still say what state the program is in; they are just
   * not news, and its questions were answered long ago.
   */
  witnessed?: boolean;
}

/**
 * Take a chunk of one terminal's output: remember what its program reports,
 * and hand back any "do you speak this?" questions for the caller to answer --
 * or not, when the answer is someone else's to give.
 */
export function noteProgramOutput(
  terminalId: string,
  data: string,
  options?: NoteProgramOutputOptions
): ProgramStatusTerminator[] {
  const terminals = runtime().terminals;
  const existing = terminals.get(terminalId);
  const scan = scanProgramStatus(existing?.carry ?? "", data);
  if (scan === EMPTY_SCAN) {
    if (existing) {
      existing.carry = "";
    }
    return EMPTY_SCAN.probes;
  }

  const terminal = existing ?? { records: new Map(), carry: "", summary: null };
  if (!existing) {
    terminals.set(terminalId, terminal);
  }
  terminal.carry = scan.carry;
  // One report at a time, not the chunk's net effect. How output is cut into
  // chunks is an accident of the pty and the network, and "working" then
  // "done" arriving together is still a turn that finished -- which, settled
  // as one step from an earlier "done", would look like nothing happened.
  for (const report of scan.reports) {
    applyReport(terminal.records, report);
    settle(terminalId, terminal, options?.now ?? Date.now(), options?.witnessed ?? true, "output");
  }
  return scan.probes;
}

/** What a server that keeps no record says, as against one with nothing to report. */
const SNAPSHOT_EMPTY = "none";

/**
 * Take what the tmux server remembers of a pane's program.
 *
 * smux keeps the latest reports and offers them as `#{pane_program_status}`,
 * which is how a pane's state survives a dropped connection or a restart of
 * this app: the reports themselves went past while nobody was attached, and a
 * repaint from a capture carries no escape sequences at all.
 *
 * An empty value means the server does not know the variable -- stock tmux,
 * or an older smux -- and says nothing about the pane. Reports heard live
 * stand. A server that does keep them and has none says `none`.
 */
export function applyProgramStatusSnapshot(
  terminalId: string,
  snapshot: string | undefined,
  now: number = Date.now()
) {
  if (!snapshot) {
    return;
  }
  const terminals = runtime().terminals;
  const existing = terminals.get(terminalId);
  const records = new Map<string, ProgramRecord>();
  if (snapshot !== SNAPSHOT_EMPTY) {
    for (const body of snapshot.split(";")) {
      const report = parseProgramStatusBody(body);
      if (report && report.state !== "clear") {
        applyReport(records, report);
      }
    }
  }
  if (!existing && records.size === 0) {
    return;
  }

  const terminal = existing ?? { records: new Map(), carry: "", summary: null };
  if (!existing) {
    terminals.set(terminalId, terminal);
  }
  // The server's copy has no free text, so a record it agrees with keeps the
  // message heard live.
  for (const [id, record] of records) {
    const known = terminal.records.get(id);
    if (known && known.state === record.state && known.kind === record.kind) {
      records.set(id, { ...record, message: known.message, title: known.title });
    }
  }
  // A pane this run has heard from before changed while nobody was listening,
  // which is news. One it is meeting for the first time was already like that.
  const witnessed = existing !== undefined && existing.summary !== null;
  terminal.records = records;
  settle(terminalId, terminal, now, witnessed, "server-snapshot");
}

/** What this terminal's program last said, or null if it says nothing. */
export function getProgramStatus(terminalId: string): ProgramStatusSummary | null {
  return runtime().terminals.get(terminalId)?.summary ?? null;
}

/** Forget a terminal that is gone. */
export function dropProgramStatus(terminalId: string) {
  runtime().terminals.delete(terminalId);
}

/** Forget every terminal that is not in `liveTerminalIds`. */
export function pruneProgramStatus(liveTerminalIds: ReadonlySet<string>) {
  const terminals = runtime().terminals;
  for (const terminalId of [...terminals.keys()]) {
    if (!liveTerminalIds.has(terminalId)) {
      terminals.delete(terminalId);
    }
  }
}

/** Be told when any terminal's program changes what it says. */
export function onProgramStatusChange(listener: ProgramStatusListener): () => void {
  const listeners = runtime().listeners;
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test seam. */
export function resetProgramStatusForTests() {
  const state = runtime();
  state.terminals.clear();
  state.listeners.clear();
}
