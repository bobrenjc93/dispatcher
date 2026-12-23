import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../debugLog", () => ({
  debugLog: vi.fn(),
  debugLogError: vi.fn(),
}));

import { debugLog } from "../debugLog";
import { collectRendererPageStats } from "../rendererHeartbeat";
import {
  dropPerformanceMeasures,
  resetPerformanceMeasuresForTests,
  startDroppingPerformanceMeasures,
} from "../performanceMeasures";

/** The part of a browser's performance timeline that holds measures. */
function fakeTimeline() {
  let measures: { name: string; entryType: string }[] = [];
  return {
    measure(name: string) {
      measures.push({ name, entryType: "measure" });
    },
    getEntriesByType(type: string) {
      return type === "measure" ? [...measures] : [];
    },
    clearMeasures() {
      measures = [];
    },
    held: () => measures.length,
  };
}

describe("performance measures", () => {
  let timeline: ReturnType<typeof fakeTimeline>;

  beforeEach(() => {
    vi.useFakeTimers();
    timeline = fakeTimeline();
    vi.stubGlobal("performance", timeline);
    vi.mocked(debugLog).mockClear();
  });

  afterEach(() => {
    resetPerformanceMeasuresForTests();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("throws away what has collected and reports the names that came up most", () => {
    for (let i = 0; i < 3; i += 1) {
      timeline.measure("\u200bTabRow");
    }
    timeline.measure("\u200bSidebar");
    timeline.measure("Mount");

    expect(dropPerformanceMeasures()).toBe(5);

    expect(timeline.held()).toBe(0);
    expect(debugLog).toHaveBeenCalledWith("app.memory", "dropped performance measures", {
      count: 5,
      names: 3,
      mostFrequent: [
        ["TabRow", 3],
        ["Sidebar", 1],
        ["Mount", 1],
      ],
    });
  });

  it("says nothing when there is nothing to throw away", () => {
    expect(dropPerformanceMeasures()).toBe(0);
    expect(debugLog).not.toHaveBeenCalled();
  });

  it("keeps the pile from building for as long as the page lives", () => {
    startDroppingPerformanceMeasures();

    for (let minute = 0; minute < 3; minute += 1) {
      for (let i = 0; i < 100; i += 1) {
        timeline.measure("\u200bTabRow");
      }
      expect(timeline.held()).toBe(100);
      vi.advanceTimersByTime(60_000);
      expect(timeline.held()).toBe(0);
    }
  });

  it("does not sweep twice when started twice", () => {
    startDroppingPerformanceMeasures();
    startDroppingPerformanceMeasures();
    timeline.measure("\u200bTabRow");

    vi.advanceTimersByTime(60_000);

    expect(debugLog).toHaveBeenCalledTimes(1);
  });

  it("puts what is held and what was dropped in the page stats", () => {
    startDroppingPerformanceMeasures();
    for (let i = 0; i < 7; i += 1) {
      timeline.measure("\u200bTabRow");
    }
    vi.advanceTimersByTime(60_000);
    timeline.measure("\u200bTabRow");
    timeline.measure("\u200bTabRow");

    expect(collectRendererPageStats()).toMatchObject({
      "performance.measures": 2,
      "performance.measuresDropped": 7,
    });
  });

  it("leaves a page without a performance timeline alone", () => {
    vi.stubGlobal("performance", { now: () => 0 });

    expect(dropPerformanceMeasures()).toBe(0);
    startDroppingPerformanceMeasures();
    expect(collectRendererPageStats()).toMatchObject({ "performance.measures": 0 });
  });
});
