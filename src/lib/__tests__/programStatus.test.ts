import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyProgramStatusSnapshot,
  buildProgramStatusProbeReply,
  dropProgramStatus,
  getProgramStatus,
  noteProgramOutput,
  onProgramStatusChange,
  parseProgramStatusBody,
  pruneProgramStatus,
  resetProgramStatusForTests,
  scanProgramStatus,
} from "../programStatus";

// The sequences below are what Claude Code 2.1.341, Codex 0.174.0 and pi 1.8.0
// sent to a terminal that answered the question -- Claude Code ending them
// with BEL, the other two with ST.
const BEL = "\u0007";
const ST = "\u001b\\";
const osc = (body: string, end: string = ST) => `\u001b]7501;${body}${end}`;

beforeEach(() => {
  resetProgramStatusForTests();
});

describe("parseProgramStatusBody", () => {
  it("reads a report, free text and all", () => {
    expect(
      parseProgramStatusBody(
        "state=blocked:app=claude-code:kind=permission:msg=dHJ1c3QgdGhpcyBmb2xkZXI="
      )
    ).toEqual({
      state: "blocked",
      id: "",
      app: "claude-code",
      kind: "permission",
      message: "trust this folder",
    });
  });

  it("reads a named record and a clear", () => {
    expect(parseProgramStatusBody("state=blocked:app=codex:kind=permission:id=startup/trust")).toEqual({
      state: "blocked",
      id: "startup/trust",
      app: "codex",
      kind: "permission",
    });
    expect(parseProgramStatusBody("state=clear:id=startup/trust")).toEqual({
      state: "clear",
      id: "startup/trust",
    });
    expect(parseProgramStatusBody("state=clear")).toEqual({ state: "clear", id: "" });
  });

  it("takes base64 without its padding, and progress", () => {
    expect(parseProgramStatusBody("state=working:msg=aGk:progress=40")).toEqual({
      state: "working",
      id: "",
      message: "hi",
      progress: 40,
    });
  });

  it("ignores keys it does not know and values it cannot trust", () => {
    expect(parseProgramStatusBody("state=done:colour=red:app=has space:progress=400")).toEqual({
      state: "done",
      id: "",
    });
  });

  it("flattens free text to one plain line", () => {
    // "a\nb\u001b[31m" -- text from a program that already controls the screen.
    expect(parseProgramStatusBody(`state=done:msg=${btoa("a\nb\u001b[31m")}`)?.message).toBe(
      "a b [31m"
    );
  });

  it("is not a report without a state it knows", () => {
    expect(parseProgramStatusBody("app=pi")).toBeNull();
    expect(parseProgramStatusBody("state=sleeping")).toBeNull();
    expect(parseProgramStatusBody("state=done:id=a b")).toBeNull();
    expect(parseProgramStatusBody("?")).toBeNull();
  });
});

describe("scanProgramStatus", () => {
  it("finds nothing in ordinary output without looking twice", () => {
    expect(scanProgramStatus("", "hello\r\nworld")).toEqual({ reports: [], probes: [], carry: "" });
    expect(scanProgramStatus("", "\u001b[31mred\u001b[0m\u001b]0;title\u0007")).toEqual({
      reports: [],
      probes: [],
      carry: "",
    });
  });

  it("finds reports among other output, in order", () => {
    const scan = scanProgramStatus(
      "",
      `one${osc("state=working:app=pi")}two${osc("state=done:app=pi")}three`
    );
    expect(scan.reports.map((report) => report.state)).toEqual(["working", "done"]);
    expect(scan.probes).toEqual([]);
    expect(scan.carry).toBe("");
  });

  it("tells a question from a report, and how it was ended", () => {
    // Claude Code's, then pi's, each followed by the device-attributes query.
    const scan = scanProgramStatus(
      "",
      `\u001b[>0q\u001b[?u\u001b]7501;?${BEL}\u001b[c\u001b[>7u\u001b[?u\u001b]7501;?${ST}\u001b[c`
    );
    expect(scan.probes).toEqual([BEL, ST]);
    expect(scan.reports).toEqual([]);
  });

  it("joins a sequence cut anywhere across two chunks", () => {
    const whole = `before${osc("state=blocked:app=codex:kind=permission:id=startup/hooks")}after`;
    for (let cut = 1; cut < whole.length; cut += 1) {
      const first = scanProgramStatus("", whole.slice(0, cut));
      const second = scanProgramStatus(first.carry, whole.slice(cut));
      const reports = [...first.reports, ...second.reports];
      expect(reports, `cut at ${cut}`).toHaveLength(1);
      expect(reports[0]).toMatchObject({ state: "blocked", id: "startup/hooks" });
      expect(second.carry, `cut at ${cut}`).toBe("");
    }
  });

  it("drops a carry the next chunk does not continue", () => {
    const first = scanProgramStatus("", "text\u001b]75");
    expect(first.carry).toBe("\u001b]75");
    expect(scanProgramStatus(first.carry, "ordinary output")).toEqual({
      reports: [],
      probes: [],
      carry: "",
    });
  });

  it("gives up on a string another escape interrupts, as a terminal does", () => {
    const scan = scanProgramStatus("", `\u001b]7501;state=wor\u001b[2J${osc("state=done")}`);
    expect(scan.reports.map((report) => report.state)).toEqual(["done"]);
  });

  it("does not hold on to a sequence that never ends", () => {
    const scan = scanProgramStatus("", `\u001b]7501;state=working:msg=${"A".repeat(10_000)}`);
    expect(scan.carry).toBe("");
    expect(scan.reports).toEqual([]);
  });
});

describe("buildProgramStatusProbeReply", () => {
  it("answers in the terminator it was asked in", () => {
    expect(buildProgramStatusProbeReply(BEL)).toBe("\u001b]7501;?\u0007");
    expect(buildProgramStatusProbeReply(ST)).toBe("\u001b]7501;?\u001b\\");
  });
});

describe("what a terminal's program says", () => {
  it("is nothing until it says something", () => {
    noteProgramOutput("t1", "$ ls\r\nfile\r\n");
    expect(getProgramStatus("t1")).toBeNull();
  });

  it("follows Claude Code through a trust prompt, a turn and its exit", () => {
    const say = (body: string, now: number) => noteProgramOutput("t1", osc(body, BEL), { now });

    say("state=blocked:app=claude-code:kind=permission:msg=dHJ1c3QgdGhpcyBmb2xkZXI=", 1_000);
    expect(getProgramStatus("t1")).toEqual({
      state: "blocked",
      kind: "permission",
      app: "claude-code",
      message: "trust this folder",
      since: 1_000,
      newsAt: 1_000,
    });

    say("state=clear", 2_000);
    expect(getProgramStatus("t1")).toBeNull();

    say("state=idle:app=claude-code", 2_100);
    expect(getProgramStatus("t1")).toMatchObject({ state: "idle", since: 2_100, newsAt: 0 });

    say("state=working:app=claude-code", 5_000);
    expect(getProgramStatus("t1")).toMatchObject({ state: "working", since: 5_000, newsAt: 0 });

    say("state=done:app=claude-code", 9_000);
    expect(getProgramStatus("t1")).toMatchObject({ state: "done", since: 9_000, newsAt: 9_000 });

    say("state=clear", 12_000);
    expect(getProgramStatus("t1")).toBeNull();
  });

  it("lets the record that needs a person speak for a terminal with several", () => {
    // Codex names its startup prompts and leaves the session itself unnamed.
    const say = (body: string, now: number) => noteProgramOutput("t1", osc(body), { now });

    say("state=blocked:app=codex:kind=permission:id=startup/trust", 1_000);
    say("state=clear:id=startup/trust", 2_000);
    say("state=blocked:app=codex:kind=permission:id=startup/hooks", 2_100);
    say("state=idle:app=codex", 2_200);
    expect(getProgramStatus("t1")).toMatchObject({ state: "blocked", kind: "permission", since: 2_100 });

    say("state=clear:id=startup/hooks", 3_000);
    expect(getProgramStatus("t1")).toMatchObject({ state: "idle", since: 3_000 });

    say("state=working:app=codex", 4_000);
    say("state=done:app=codex", 6_000);
    expect(getProgramStatus("t1")).toMatchObject({ state: "done", newsAt: 6_000 });
  });

  it("clears a record together with everything beneath it, and nothing beside it", () => {
    const say = (body: string) => noteProgramOutput("t1", osc(body), { now: 1_000 });
    say("state=working:id=job");
    say("state=blocked:id=job/step");
    say("state=error:id=jobs");
    say("state=clear:id=job");
    expect(getProgramStatus("t1")).toMatchObject({ state: "error" });
  });

  it("keeps the time it stopped when it goes on to rest", () => {
    const say = (body: string, now: number) => noteProgramOutput("t1", osc(body), { now });
    say("state=working:app=codex", 1_000);
    say("state=done:app=codex", 2_000);
    // Going idle afterwards does not withdraw the news that it finished.
    say("state=idle:app=codex", 8_000);
    expect(getProgramStatus("t1")).toMatchObject({ state: "idle", since: 8_000, newsAt: 2_000 });
    // Starting again does: what it stopped to say is no longer the latest word.
    say("state=working:app=codex", 9_000);
    say("state=idle:app=codex", 9_500);
    expect(getProgramStatus("t1")).toMatchObject({ state: "idle", newsAt: 0 });
  });

  it("hears a report split across two chunks of output", () => {
    const whole = osc("state=working:app=pi");
    noteProgramOutput("t1", `abc${whole.slice(0, 9)}`, { now: 1_000 });
    expect(getProgramStatus("t1")).toBeNull();
    noteProgramOutput("t1", `${whole.slice(9)}def`, { now: 1_001 });
    expect(getProgramStatus("t1")).toMatchObject({ state: "working", since: 1_001 });
  });

  it("counts a turn that starts and ends inside one chunk", () => {
    // How output is cut into chunks is an accident. Taken as the chunk's net
    // effect, "done" to "done" would look like nothing had happened.
    const listener = vi.fn();
    noteProgramOutput("t1", osc("state=done:app=pi"), { now: 1_000 });
    onProgramStatusChange(listener);

    noteProgramOutput("t1", `${osc("state=working:app=pi")}ok${osc("state=done:app=pi")}`, {
      now: 5_000,
    });

    expect(listener.mock.calls.map(([, summary]) => summary?.state)).toEqual(["working", "done"]);
    expect(getProgramStatus("t1")).toMatchObject({ state: "done", since: 5_000, newsAt: 5_000 });
  });

  it("hands back the questions it was asked, for the caller to answer", () => {
    expect(noteProgramOutput("t1", `\u001b]7501;?${BEL}\u001b[c`)).toEqual([BEL]);
    expect(noteProgramOutput("t1", "plain")).toEqual([]);
    expect(getProgramStatus("t1")).toBeNull();
  });

  it("takes a replayed report as the state it is in, not as news", () => {
    // After a reload the backend replays what an earlier page already saw. A
    // tab that finished yesterday is still finished; it did not just finish.
    noteProgramOutput("t1", osc("state=done:app=claude-code", BEL), { now: 50_000, witnessed: false });
    expect(getProgramStatus("t1")).toMatchObject({ state: "done", since: 50_000, newsAt: 0 });
  });

  it("keeps terminals apart, and forgets the ones that are gone", () => {
    noteProgramOutput("t1", osc("state=working"), { now: 1 });
    noteProgramOutput("t2", osc("state=done"), { now: 2 });
    noteProgramOutput("t3", osc("state=idle"), { now: 3 });
    expect(getProgramStatus("t1")?.state).toBe("working");
    expect(getProgramStatus("t2")?.state).toBe("done");

    dropProgramStatus("t1");
    expect(getProgramStatus("t1")).toBeNull();
    pruneProgramStatus(new Set(["t3"]));
    expect(getProgramStatus("t2")).toBeNull();
    expect(getProgramStatus("t3")?.state).toBe("idle");
  });

  it("tells listeners when the answer changes, and only then", () => {
    const listener = vi.fn();
    const stop = onProgramStatusChange(listener);

    noteProgramOutput("t1", osc("state=working:app=pi"), { now: 1_000 });
    expect(listener).toHaveBeenLastCalledWith("t1", expect.objectContaining({ state: "working" }));
    // Said again, it is the same answer.
    noteProgramOutput("t1", osc("state=working:app=pi"), { now: 2_000 });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getProgramStatus("t1")?.since).toBe(1_000);

    noteProgramOutput("t1", osc("state=clear"), { now: 3_000 });
    expect(listener).toHaveBeenLastCalledWith("t1", null);
    expect(listener).toHaveBeenCalledTimes(2);

    stop();
    noteProgramOutput("t1", osc("state=done"), { now: 4_000 });
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe("what the tmux server remembers", () => {
  it("is where a pane's state comes from when the reports went past unheard", () => {
    applyProgramStatusSnapshot("p1", "state=working:app=claude-code", 10_000);
    expect(getProgramStatus("p1")).toMatchObject({ state: "working", app: "claude-code", since: 10_000 });
  });

  it("is not news about a pane this run is meeting for the first time", () => {
    // Attaching finds the agent finished. When it finished is unknown, and a
    // dozen tabs that finished overnight must not all ask for their user.
    applyProgramStatusSnapshot("p1", "state=done:app=codex", 10_000);
    expect(getProgramStatus("p1")).toMatchObject({ state: "done", newsAt: 0 });
  });

  it("is news about a pane that changed while the connection was down", () => {
    noteProgramOutput("p1", osc("state=working:app=claude-code", BEL), { now: 1_000 });
    // The laptop slept through the end of the turn; reattaching reads it back.
    applyProgramStatusSnapshot("p1", "state=done:app=claude-code", 90_000);
    expect(getProgramStatus("p1")).toMatchObject({ state: "done", since: 90_000, newsAt: 90_000 });
  });

  it("leaves a pane it agrees with exactly as it was", () => {
    const listener = vi.fn();
    noteProgramOutput(
      "p1",
      osc("state=blocked:app=claude-code:kind=permission:msg=dHJ1c3QgdGhpcyBmb2xkZXI=", BEL),
      { now: 1_000 }
    );
    onProgramStatusChange(listener);
    applyProgramStatusSnapshot("p1", "state=blocked:kind=permission:app=claude-code", 5_000);
    expect(listener).not.toHaveBeenCalled();
    // The server's copy has no free text; the message heard live stays.
    expect(getProgramStatus("p1")).toEqual({
      state: "blocked",
      kind: "permission",
      app: "claude-code",
      message: "trust this folder",
      since: 1_000,
      newsAt: 1_000,
    });
  });

  it("takes several records, as the server joins them", () => {
    applyProgramStatusSnapshot(
      "p1",
      "state=blocked:kind=permission:app=codex:id=startup/hooks;state=idle:app=codex",
      1_000
    );
    expect(getProgramStatus("p1")).toMatchObject({ state: "blocked", kind: "permission" });
  });

  it("forgets a program the server says has gone", () => {
    noteProgramOutput("p1", osc("state=working:app=pi"), { now: 1_000 });
    applyProgramStatusSnapshot("p1", "none", 5_000);
    expect(getProgramStatus("p1")).toBeNull();
  });

  it("learns nothing from a server that keeps no record", () => {
    // Stock tmux expands a variable it has never heard of to nothing. Codex
    // reports without asking, so behind tmux its live reports are all there
    // is, and an empty snapshot must not wipe them.
    noteProgramOutput("p1", osc("state=working:app=codex"), { now: 1_000 });
    applyProgramStatusSnapshot("p1", "", 5_000);
    applyProgramStatusSnapshot("p1", undefined, 5_000);
    expect(getProgramStatus("p1")).toMatchObject({ state: "working", since: 1_000 });

    applyProgramStatusSnapshot("p2", "none", 5_000);
    expect(getProgramStatus("p2")).toBeNull();
  });
});
