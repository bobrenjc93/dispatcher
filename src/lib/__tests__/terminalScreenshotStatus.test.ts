import { describe, expect, it } from "vitest";
import {
  isTabWatched,
  resolveTerminalScreenshotStatus,
  type TerminalScreenshotStatusInput,
} from "../terminalScreenshotStatus";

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
