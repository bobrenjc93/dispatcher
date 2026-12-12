import { describe, expect, it } from "vitest";
import {
  PROGRAM_WORKING_SILENCE_LIMIT_MS,
  applyProgramStatus,
  hasWorkingReportGoneSilent,
  isTabWatched,
  resolveTabProgramStatus,
  resolveTerminalScreenshotStatus,
  type TabProgramStatus,
  type TerminalScreenshotStatusInput,
} from "../terminalScreenshotStatus";
import type { ProgramStatusSummary } from "../programStatus";

const INACTIVITY_MS = 10_000;
const LONG_INACTIVITY_MS = 60 * 60 * 1000;

function status(patch: Partial<TerminalScreenshotStatusInput> = {}) {
  return resolveTerminalScreenshotStatus({
    hasDetectedActivity: true,
    isWatched: false,
    changed: false,
    now: 20_000,
    effectiveChangedAt: 1_000,
    acknowledgedTime: 0,
    wasNeedsAttention: false,
    wasPossiblyDone: false,
    wasLongInactive: false,
    inactivityMs: INACTIVITY_MS,
    longInactivityMs: LONG_INACTIVITY_MS,
    ...patch,
  });
}

describe("isTabWatched", () => {
  it("takes the open tab and the app in front, both", () => {
    expect(isTabWatched({ isActiveTab: true, appFocused: true })).toBe(true);
    // A background tab is not on screen, whatever the app is doing.
    expect(isTabWatched({ isActiveTab: false, appFocused: true })).toBe(false);
    expect(isTabWatched({ isActiveTab: false, appFocused: false })).toBe(false);
  });

  it("does not count the tab left open behind another app", () => {
    expect(isTabWatched({ isActiveTab: true, appFocused: false })).toBe(false);
  });
});

describe("terminalScreenshotStatus", () => {
  it("asks for its user when the open tab finishes behind another app", () => {
    // The tab is the one left open, and its user is in another app. They were
    // last in front of it at t=5; it printed until t=100 and stopped. Being
    // the open tab is not being read, so this is output nobody has seen --
    // it used to count as seen, and the tab went brown without a word.
    const whileAway = status({
      isWatched: isTabWatched({ isActiveTab: true, appFocused: false }),
      acknowledgedTime: 5_000,
      effectiveChangedAt: 100_000,
      now: 120_000,
    });
    expect(whileAway).toMatchObject({
      hasAcknowledgedCurrentOutput: false,
      nextNeedsAttention: true,
      nextPossiblyDone: false,
    });

    // They come back to it. It has been looked at now, and nothing new has
    // happened, so it stops asking and settles to possibly-done.
    expect(status({
      isWatched: isTabWatched({ isActiveTab: true, appFocused: true }),
      acknowledgedTime: 130_000,
      effectiveChangedAt: 100_000,
      now: 130_000,
      wasNeedsAttention: true,
    })).toMatchObject({
      hasAcknowledgedCurrentOutput: true,
      nextNeedsAttention: false,
      nextPossiblyDone: true,
    });
  });

  it("stays quiet about the open tab when it finished before they left", () => {
    // Finished at t=100 in front of its user, who left at t=103 -- the moment
    // of leaving is stamped as the last look. Nothing after that to see.
    expect(status({
      isWatched: isTabWatched({ isActiveTab: true, appFocused: false }),
      acknowledgedTime: 103_000,
      effectiveChangedAt: 100_000,
      now: 120_000,
    })).toMatchObject({
      hasAcknowledgedCurrentOutput: true,
      nextNeedsAttention: false,
      nextPossiblyDone: true,
    });
  });

  it("does not demand attention for output the reader watched arrive", () => {
    // A tab finishes at t=0 while it is the open tab and the reader is
    // watching. They switch to another app at t=5, and the inactivity window
    // runs out at t=20. Nothing changed in between, so there is nothing to
    // call them back to — the monitor keeps acknowledgement current while a
    // tab is watched, which is what makes this output count as seen.
    expect(status({
      effectiveChangedAt: 0,
      acknowledgedTime: 5_000,
      isWatched: false,
      now: 20_000,
    })).toMatchObject({
      hasAcknowledgedCurrentOutput: true,
      nextNeedsAttention: false,
      nextPossiblyDone: true,
    });
  });

  it("still demands attention for output that landed after they looked away", () => {
    expect(status({
      acknowledgedTime: 5_000,
      effectiveChangedAt: 6_000,
      isWatched: false,
      now: 20_000,
    })).toMatchObject({
      hasAcknowledgedCurrentOutput: false,
      nextNeedsAttention: true,
    });
  });

  it("marks an unacknowledged background tab as needing attention after it goes idle", () => {
    expect(status()).toMatchObject({
      hasAcknowledgedCurrentOutput: false,
      nextNeedsAttention: true,
      nextPossiblyDone: false,
      nextLongInactive: false,
    });
  });

  it("marks an acknowledged idle tab as possibly done", () => {
    expect(status({ acknowledgedTime: 1_000, effectiveChangedAt: 1_000 })).toMatchObject({
      staleStartedAt: 11_000,
      brownStartedAt: 11_000,
      nextNeedsAttention: false,
      nextPossiblyDone: true,
      nextLongInactive: false,
    });
  });

  it("turns a viewed attention tab brown without restarting the inactivity timer", () => {
    expect(status({
      isWatched: true,
      wasNeedsAttention: true,
      acknowledgedTime: 20_000,
      effectiveChangedAt: 1_000,
      now: 20_000,
    })).toMatchObject({
      hasAcknowledgedCurrentOutput: true,
      idleStartedAt: 1_000,
      staleStartedAt: 11_000,
      brownStartedAt: 20_000,
      shouldKeepAttentionUntilFocus: false,
      nextNeedsAttention: false,
      nextPossiblyDone: true,
      nextLongInactive: false,
    });
  });

  it("does not mark a tab brown before the acknowledged output is stale", () => {
    expect(status({
      acknowledgedTime: 5_000,
      effectiveChangedAt: 1_000,
      now: 5_000,
    })).toMatchObject({
      hasAcknowledgedCurrentOutput: true,
      brownStartedAt: null,
      nextNeedsAttention: false,
      nextPossiblyDone: false,
      nextLongInactive: false,
    });
  });

  it("keeps very old unacknowledged background output needing attention instead of turning it gray", () => {
    expect(status({
      acknowledgedTime: 0,
      effectiveChangedAt: 1_000,
      now: 1_000 + LONG_INACTIVITY_MS + INACTIVITY_MS + 1,
    })).toMatchObject({
      hasAcknowledgedCurrentOutput: false,
      nextNeedsAttention: true,
      nextPossiblyDone: false,
      nextLongInactive: false,
    });
  });

  it("turns brown acknowledged output gray only after it has been brown for too long", () => {
    const acknowledgedTime = 20_000;
    expect(status({
      acknowledgedTime,
      effectiveChangedAt: 1_000,
      now: acknowledgedTime + LONG_INACTIVITY_MS + 1,
    })).toMatchObject({
      brownStartedAt: acknowledgedTime,
      nextNeedsAttention: false,
      nextPossiblyDone: false,
      nextLongInactive: true,
    });
  });

  it("keeps a possibly-done tab brown across focus-only samples", () => {
    expect(status({
      isWatched: true,
      wasPossiblyDone: true,
      acknowledgedTime: 1_000,
      effectiveChangedAt: 1_000,
    })).toMatchObject({
      shouldKeepBrownUntilInput: true,
      nextNeedsAttention: false,
      nextPossiblyDone: true,
    });
  });

  it("clears brown when the screenshot monitor sees real visual progress", () => {
    expect(status({
      changed: true,
      wasPossiblyDone: true,
      acknowledgedTime: 1_000,
      effectiveChangedAt: 15_000,
    })).toMatchObject({
      changedForStatus: true,
      shouldKeepBrownUntilInput: false,
      nextNeedsAttention: false,
      nextPossiblyDone: false,
      nextLongInactive: false,
    });
  });

  it("keeps brown when a visual change is ignored as focus-only churn", () => {
    expect(status({
      changed: true,
      ignoreVisualChange: true,
      wasPossiblyDone: true,
      acknowledgedTime: 1_000,
      effectiveChangedAt: 15_000,
    })).toMatchObject({
      changedForStatus: false,
      shouldKeepBrownUntilInput: true,
      nextNeedsAttention: false,
      nextPossiblyDone: true,
      nextLongInactive: false,
    });
  });

  it("keeps long-inactive gray when resize churn is ignored", () => {
    expect(status({
      changed: true,
      ignoreVisualChange: true,
      wasLongInactive: true,
      acknowledgedTime: 1_000,
      effectiveChangedAt: 15_000,
    })).toMatchObject({
      changedForStatus: false,
      shouldKeepLongInactiveUntilInput: true,
      nextNeedsAttention: false,
      nextPossiblyDone: false,
      nextLongInactive: true,
    });
  });

  it("clears long-inactive gray when there is real progress", () => {
    expect(status({
      changed: true,
      wasLongInactive: true,
      acknowledgedTime: 1_000,
      effectiveChangedAt: 15_000,
    })).toMatchObject({
      changedForStatus: true,
      shouldKeepLongInactiveUntilInput: false,
      nextNeedsAttention: false,
      nextPossiblyDone: false,
      nextLongInactive: false,
    });
  });
});

describe("a tab that is running but has nothing new to show", () => {
  it("is not possibly done while its spinner is still turning", () => {
    // Its output is all decoration, so the progress clock is rolled back and
    // never advances -- which used to age a working agent into brown. A
    // spinner is not progress, but it is proof the thing is still running.
    const state = status({
      effectiveChangedAt: 0,
      acknowledgedTime: 5_000,
      now: 20_000,
      lastLivenessAt: 19_000,
    });
    expect(state.isPossiblyDone).toBe(false);
    expect(state.isNeedsAttention).toBe(false);
  });

  it("goes quiet once the noise actually stops", () => {
    // Same tab, but nothing has been emitted for longer than the window.
    // Brown now means what it says.
    const state = status({
      effectiveChangedAt: 0,
      acknowledgedTime: 5_000,
      now: 20_000,
      lastLivenessAt: 2_000,
    });
    expect(state.isPossiblyDone).toBe(true);
  });

  it("does not let liveness alone demand attention", () => {
    // Unacknowledged and still making noise: the tab is working, so there is
    // nothing to call anybody back to. Liveness withholds staleness; it never
    // manufactures it.
    const state = status({
      effectiveChangedAt: 0,
      acknowledgedTime: 0,
      now: 20_000,
      lastLivenessAt: 19_000,
    });
    expect(state.isNeedsAttention).toBe(false);
    expect(state.isPossiblyDone).toBe(false);
  });

  it("behaves as before when nothing reports liveness", () => {
    // Absent the new signal the old reading stands, so terminals that never
    // set it are unaffected.
    const state = status({ effectiveChangedAt: 0, acknowledgedTime: 5_000, now: 20_000 });
    expect(state.isPossiblyDone).toBe(true);
  });
});

describe("a change from before this run was watching", () => {
  it("does not claim attention after a reload", () => {
    // Acknowledgement lives in memory, so a reload zeroes it for every tab.
    // Four tabs whose last output was from the previous day then went to
    // attention together, twenty seconds after the monitor started: their
    // output was old, nothing had happened since, and that reads exactly like
    // a finish. Observed lastOutputAt values were a day and a half old.
    const state = status({
      effectiveChangedAt: 1_000,
      acknowledgedTime: 0,
      watchingSince: 15_000,
      now: 20_000,
    });
    expect(state.isNeedsAttention).toBe(false);
  });

  it("calls it seen rather than merely unmentionable", () => {
    // Withholding attention alone would leave a tab idle since yesterday
    // sitting green, claiming to be at work. Stale-and-seen is what it is,
    // and it ages on to grey from there.
    const state = status({
      effectiveChangedAt: 1_000,
      acknowledgedTime: 0,
      watchingSince: 15_000,
      now: 20_000,
    });
    expect(state.hasAcknowledgedCurrentOutput).toBe(true);
    expect(state.isPossiblyDone).toBe(true);
  });

  it("still wakes for a change this run did watch arrive", () => {
    // The point is only to distrust what happened before the lights came on.
    const state = status({
      effectiveChangedAt: 5_000,
      acknowledgedTime: 0,
      watchingSince: 1_000,
      now: 20_000,
    });
    expect(state.isNeedsAttention).toBe(true);
  });

  it("behaves as before when the start of watching is unknown", () => {
    const state = status({ effectiveChangedAt: 1_000, acknowledgedTime: 0, now: 20_000 });
    expect(state.isNeedsAttention).toBe(true);
  });
});

describe("a tab whose only news is the user's own typing", () => {
  it("does not interrupt the person who just typed into it", () => {
    // Observed: input at 17:56:57 with no output after it, and the tab
    // bounced at its user at 17:57:21 -- twenty-four seconds later, about the
    // keystroke they had just sent.
    const state = status({
      effectiveChangedAt: 1_000,
      acknowledgedTime: 0,
      hasOutputSinceUserInput: false,
      now: 20_000,
    });
    expect(state.isNeedsAttention).toBe(false);
  });

  it("wakes once the program answers", () => {
    // A command that runs and finishes is the whole point of the feature.
    const state = status({
      effectiveChangedAt: 1_000,
      acknowledgedTime: 0,
      hasOutputSinceUserInput: true,
      now: 20_000,
    });
    expect(state.isNeedsAttention).toBe(true);
  });
});

describe("a tab whose program reports itself", () => {
  // A tab judged by its silence, as the monitor would describe it: last
  // changed at t=1s, twenty seconds ago, with a ten second threshold.
  const silent: TerminalScreenshotStatusInput = {
    hasDetectedActivity: true,
    isWatched: false,
    changed: false,
    now: 20_000,
    effectiveChangedAt: 1_000,
    acknowledgedTime: 0,
    lastLivenessAt: 0,
    hasOutputSinceUserInput: true,
    wasNeedsAttention: false,
    wasPossiblyDone: false,
    wasLongInactive: false,
    inactivityMs: INACTIVITY_MS,
    longInactivityMs: LONG_INACTIVITY_MS,
  };
  const program = (patch: Partial<TabProgramStatus>): TabProgramStatus => ({
    state: "working",
    since: 0,
    newsAt: 0,
    ...patch,
  });
  const resolve = (
    says: TabProgramStatus | null,
    patch: Partial<TerminalScreenshotStatusInput> = {}
  ) => resolveTerminalScreenshotStatus(applyProgramStatus({ ...silent, ...patch }, says));

  it("is judged by its silence when it says nothing", () => {
    const input = { ...silent };
    expect(applyProgramStatus(input, null)).toBe(input);
    expect(resolve(null)).toMatchObject({ nextNeedsAttention: true });
  });

  it("stays green while it says it is working, however quiet it has gone", () => {
    // Twenty seconds without a change, twice the threshold: thinking, or
    // waiting on a tool. Silence called this finished.
    expect(resolve(program({ state: "working", since: 1_000 }))).toMatchObject({
      nextNeedsAttention: false,
      nextPossiblyDone: false,
      nextLongInactive: false,
    });
    // Hours of it, too.
    expect(
      resolve(program({ state: "working", since: 1_000 }), { now: 5 * 60 * 60 * 1000 })
    ).toMatchObject({ nextNeedsAttention: false, nextPossiblyDone: false, nextLongInactive: false });
  });

  it("goes green again from brown or from asking, the moment it starts", () => {
    expect(
      resolve(program({ state: "working", since: 19_000 }), { wasPossiblyDone: true })
    ).toMatchObject({ nextNeedsAttention: false, nextPossiblyDone: false });
    expect(
      resolve(program({ state: "working", since: 19_000 }), { wasNeedsAttention: true })
    ).toMatchObject({ nextNeedsAttention: false, nextPossiblyDone: false });
    expect(
      resolve(program({ state: "working", since: 19_000 }), { wasLongInactive: true })
    ).toMatchObject({ nextLongInactive: false });
  });

  it("asks for its user the moment it finishes unseen, with no waiting period", () => {
    // Finished at t=19.9s; it is t=20s. The tab's threshold is ten seconds
    // and has not begun to matter.
    expect(
      resolve(program({ state: "done", since: 19_900, newsAt: 19_900 }), { acknowledgedTime: 5_000 })
    ).toMatchObject({
      hasAcknowledgedCurrentOutput: false,
      staleStartedAt: 19_900,
      nextNeedsAttention: true,
      nextPossiblyDone: false,
    });
  });

  it("asks the same way when it is blocked on a prompt, or has failed", () => {
    for (const state of ["blocked", "error"] as const) {
      expect(
        resolve(program({ state, kind: "permission", since: 19_900, newsAt: 19_900 }))
      ).toMatchObject({ nextNeedsAttention: true });
    }
  });

  it("goes straight to brown when it finishes in front of its user", () => {
    expect(
      resolve(program({ state: "done", since: 19_900, newsAt: 19_900 }), {
        isWatched: true,
        acknowledgedTime: 20_000,
      })
    ).toMatchObject({ nextNeedsAttention: false, nextPossiblyDone: true });
  });

  it("stops asking once it has been looked at", () => {
    expect(
      resolve(program({ state: "done", since: 10_000, newsAt: 10_000 }), {
        acknowledgedTime: 15_000,
        // Looking clears the flag in the store before the next sample.
        wasNeedsAttention: false,
      })
    ).toMatchObject({ nextNeedsAttention: false, nextPossiblyDone: true });
  });

  it("keeps asking until then", () => {
    expect(
      resolve(program({ state: "done", since: 10_000, newsAt: 10_000 }), {
        now: 10 * 60 * 60 * 1000,
        wasNeedsAttention: true,
      })
    ).toMatchObject({ nextNeedsAttention: true, nextLongInactive: false });
  });

  it("asks about a turn that started and finished between two looks at the tab", () => {
    // Brown from the turn before. The next prompt was answered inside one
    // sample interval, so the monitor never saw it working -- only that it is
    // done again, later than anyone last looked.
    expect(
      resolve(program({ state: "done", since: 19_000, newsAt: 19_000 }), {
        acknowledgedTime: 12_000,
        wasPossiblyDone: true,
      })
    ).toMatchObject({ nextNeedsAttention: true, nextPossiblyDone: false });
    // Grey from long ago, likewise.
    expect(
      resolve(program({ state: "done", since: 19_000, newsAt: 19_000 }), {
        acknowledgedTime: 12_000,
        wasLongInactive: true,
      })
    ).toMatchObject({ nextNeedsAttention: true, nextLongInactive: false });
  });

  it("is brown at rest with nothing to announce, and never asks", () => {
    // An agent sitting at its prompt, freshly started.
    expect(resolve(program({ state: "idle", since: 19_000 }))).toMatchObject({
      hasAcknowledgedCurrentOutput: true,
      nextNeedsAttention: false,
      nextPossiblyDone: true,
    });
    // And one found already finished when the app attached: when it finished
    // is unknown, so it is not news.
    expect(resolve(program({ state: "done", since: 19_000, newsAt: 0 }))).toMatchObject({
      nextNeedsAttention: false,
      nextPossiblyDone: true,
    });
  });

  it("ages from brown to grey when left alone", () => {
    expect(
      resolve(program({ state: "idle", since: 19_000 }), {
        now: 19_000 + LONG_INACTIVITY_MS,
        wasPossiblyDone: true,
      })
    ).toMatchObject({ nextPossiblyDone: false, nextLongInactive: true });
  });

  it("does not withdraw an unseen finish by going idle afterwards", () => {
    expect(
      resolve(program({ state: "idle", since: 19_500, newsAt: 15_000 }), {
        acknowledgedTime: 5_000,
        wasNeedsAttention: true,
      })
    ).toMatchObject({ nextNeedsAttention: true });
  });

  it("is not turned green by output or typing once it has said it stopped", () => {
    // A finished agent repainting its frame, and its prompt being typed into.
    expect(
      resolve(program({ state: "done", since: 10_000, newsAt: 10_000 }), {
        isWatched: true,
        acknowledgedTime: 20_000,
        changed: true,
        effectiveChangedAt: 20_000,
        lastLivenessAt: 20_000,
        wasPossiblyDone: true,
      })
    ).toMatchObject({ nextNeedsAttention: false, nextPossiblyDone: true });
  });

  it("ignores the tab's own threshold", () => {
    const hour = 60 * 60 * 1000;
    expect(
      resolve(program({ state: "done", since: 19_900, newsAt: 19_900 }), { inactivityMs: hour })
    ).toMatchObject({ nextNeedsAttention: true });
  });

  it("counts as activity even with no output seen yet", () => {
    expect(applyProgramStatus({ ...silent, hasDetectedActivity: false }, program({ state: "idle" })))
      .toMatchObject({ hasDetectedActivity: true });
    expect(applyProgramStatus({ ...silent, hasDetectedActivity: false }, program({ state: "working" })))
      .toMatchObject({ hasDetectedActivity: true });
  });
});

describe("resolveTabProgramStatus", () => {
  const says = (patch: Partial<ProgramStatusSummary>): ProgramStatusSummary => ({
    state: "idle",
    since: 0,
    newsAt: 0,
    ...patch,
  });

  it("is nothing for a tab whose programs say nothing", () => {
    expect(resolveTabProgramStatus({ statuses: [], acknowledgedTime: 0 })).toBeNull();
  });

  it("passes a single pane through", () => {
    expect(
      resolveTabProgramStatus({
        statuses: [says({ state: "blocked", kind: "permission", app: "claude-code", since: 5, newsAt: 5 })],
        acknowledgedTime: 0,
      })
    ).toMatchObject({ state: "blocked", kind: "permission", app: "claude-code", newsAt: 5 });
  });

  it("puts a pane that finished unseen ahead of one still working", () => {
    expect(
      resolveTabProgramStatus({
        statuses: [
          says({ state: "working", since: 1_000 }),
          says({ state: "done", since: 2_000, newsAt: 2_000 }),
        ],
        acknowledgedTime: 1_500,
      })
    ).toMatchObject({ state: "done", newsAt: 2_000 });
  });

  it("is as busy as its busiest pane once the finished one has been seen", () => {
    expect(
      resolveTabProgramStatus({
        statuses: [
          says({ state: "working", since: 1_000 }),
          says({ state: "done", since: 2_000, newsAt: 2_000 }),
        ],
        acknowledgedTime: 3_000,
      })
    ).toMatchObject({ state: "working", newsAt: 0 });
  });

  it("shows the pane that needs someone, of several at rest", () => {
    expect(
      resolveTabProgramStatus({
        statuses: [
          says({ state: "done", since: 2_000, newsAt: 2_000 }),
          says({ state: "blocked", kind: "question", since: 1_000, newsAt: 1_000 }),
          says({ state: "idle", since: 3_000 }),
        ],
        acknowledgedTime: 0,
      })
    ).toMatchObject({ state: "blocked", kind: "question", newsAt: 2_000 });
  });

  it("carries no news for panes that all came to rest unwitnessed", () => {
    expect(
      resolveTabProgramStatus({
        statuses: [says({ state: "done", since: 9_000 }), says({ state: "idle", since: 9_000 })],
        acknowledgedTime: 0,
      })
    ).toMatchObject({ state: "done", newsAt: 0 });
  });
});

describe("hasWorkingReportGoneSilent", () => {
  it("trusts a working report while the tab is still making any noise", () => {
    expect(
      hasWorkingReportGoneSilent({ now: 10 * 60 * 60 * 1000, since: 0, lastHeardAt: 10 * 60 * 60 * 1000 - 1_000 })
    ).toBe(false);
  });

  it("gives a report that has just been made its full allowance", () => {
    expect(hasWorkingReportGoneSilent({ now: 60_000, since: 30_000, lastHeardAt: 0 })).toBe(false);
  });

  it("sets aside one whose program has not made a sound in minutes", () => {
    // Killed mid-turn, it never got to say it stopped.
    expect(
      hasWorkingReportGoneSilent({
        now: PROGRAM_WORKING_SILENCE_LIMIT_MS + 2_000,
        since: 0,
        lastHeardAt: 1_000,
      })
    ).toBe(true);
  });
});
