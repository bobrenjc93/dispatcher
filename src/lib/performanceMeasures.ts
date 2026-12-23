import { debugLog } from "./debugLog";
import { registerRendererPageStatsSource } from "./rendererHeartbeat";

/**
 * How often the page's `performance.measure` entries are thrown away.
 *
 * A browser keeps every such entry until it is cleared. React's development
 * build makes one for each render of a component whose props changed, with a
 * text diff of those props attached, and never clears them. In this app that
 * was about 120 a second: the web process grew 12 MB a minute and passed 10 GB
 * in fourteen hours. Nothing in the app reads the entries back, and a
 * browser's performance recording takes each one as it is made, so React's
 * tracks in a recording are not affected.
 */
const DROP_INTERVAL_MS = 60_000;
const MOST_FREQUENT_NAMES_LOGGED = 5;

let dropTimer: ReturnType<typeof setInterval> | null = null;
let droppedTotal = 0;

function heldMeasures(): PerformanceEntry[] {
  if (
    typeof performance === "undefined"
    || typeof performance.getEntriesByType !== "function"
    || typeof performance.clearMeasures !== "function"
  ) {
    return [];
  }
  return performance.getEntriesByType("measure");
}

/**
 * Clear the entries collected so far and say how many there were. The names
 * that came up most go to the debug log: in a development build they are the
 * components that re-rendered most.
 */
export function dropPerformanceMeasures(): number {
  const measures = heldMeasures();
  if (measures.length === 0) {
    return 0;
  }

  const countByName = new Map<string, number>();
  for (const measure of measures) {
    // React marks its component entries with a leading zero-width space.
    const name = measure.name.replace(/^\u200b/, "");
    countByName.set(name, (countByName.get(name) ?? 0) + 1);
  }
  const mostFrequent = [...countByName.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MOST_FREQUENT_NAMES_LOGGED);

  performance.clearMeasures();
  droppedTotal += measures.length;
  debugLog("app.memory", "dropped performance measures", {
    count: measures.length,
    names: countByName.size,
    mostFrequent,
  });
  return measures.length;
}

/**
 * Keep the entries from piling up for as long as the page lives, and put the
 * count in the page stats so a pile that does build shows next to the web
 * process's footprint in the memory log.
 */
export function startDroppingPerformanceMeasures() {
  if (dropTimer !== null) {
    return;
  }

  registerRendererPageStatsSource("performance", () => ({
    measures: heldMeasures().length,
    measuresDropped: droppedTotal,
  }));
  dropTimer = setInterval(dropPerformanceMeasures, DROP_INTERVAL_MS);
}

export function resetPerformanceMeasuresForTests() {
  if (dropTimer !== null) {
    clearInterval(dropTimer);
    dropTimer = null;
  }
  droppedTotal = 0;
}
