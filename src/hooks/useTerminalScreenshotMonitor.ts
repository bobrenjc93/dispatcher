import { useEffect } from "react";
import {
  captureTerminalScreenshot,
  captureTerminalVisualSnapshot,
  hasTerminalFrontend,
} from "./useTerminalBridge";
import { findLayoutKeyForTerminal } from "../lib/layoutUtils";
import { pushScreenshotDebug } from "../lib/screenshotDebug";
import { writeDebugArtifact } from "../lib/tauriCommands";
import {
  buildCompoundScreenshotHashInput,
  buildTerminalVisualHashInput,
  getTabRootTerminalIds,
  getTabStatusTerminalIds,
  getTabTerminalIds,
  summarizeTerminalVisualChange,
  type TerminalVisualChangeSummary,
  type TerminalVisualTextSnapshot,
} from "../lib/terminalScreenshotHash";
import {
  applyProgramStatus,
  hasWorkingReportGoneSilent,
  isTabWatched,
  resolveTabProgramStatus,
  resolveTerminalScreenshotStatus,
  type TabProgramStatus,
} from "../lib/terminalScreenshotStatus";
import {
  getProgramStatus,
  onProgramStatusChange,
  pruneProgramStatus,
  type ProgramStatusSummary,
} from "../lib/programStatus";
import { debugLog, previewDebugText } from "../lib/debugLog";
import {
  announcesAttention,
  clearAttentionRequest,
  hasCarriedOnSince,
  peekAttentionRequest,
  shouldTrustQuiet,
} from "../lib/attentionMarker";
import {
  notifyTerminalInaction,
  prepareInactionNotificationSound,
  shouldNotifyOnInaction,
} from "../lib/inactionNotification";
import { bounceDockForAttention, shouldBounceDock } from "../lib/dockAttention";
import { isAppFocused, onAppFocusChange } from "../lib/appFocus";
import { isSnoozeActive } from "../lib/snooze";
import { pushAttentionNotification } from "../lib/pushNotify";
import {
  resolveInactivityChangePercent,
  resolveInactivityThresholdMs,
} from "../lib/inactivityThreshold";
import { recordActivityEvent } from "../lib/activityHistory";
import { pushStatusDebug } from "../lib/statusDebug";
import { isDisconnectedTmuxPlaceholderTerminal } from "../lib/tmuxControl";
import { isPrimaryClient } from "../lib/replication";
import {
  getActiveStatusResizeSuppression,
  getStatusResizeSuppressionForActivity,
  markStatusResizeSuppression,
  type StatusResizeSuppression,
  shouldIgnoreStatusResizeChange,
} from "../lib/statusResizeSuppression";
import { useLayoutStore } from "../stores/useLayoutStore";
import { useTerminalStore } from "../stores/useTerminalStore";
import type { TerminalSession } from "../types/terminal";

/**
 * When this run started watching tabs.
 *
 * Evaluated once when the module loads, which is once per page load -- the
 * same lifetime as the acknowledgement map this stands in for. Anything that
 * changed before it belongs to a run that is over.
 */
const WATCHING_SINCE = Date.now();

const SCREENSHOT_INTERVAL_MS = 5_000;
// A stable tab becomes stale after its inactivity threshold. Background stale
// tabs require attention until the user looks at them; acknowledged stale tabs
// turn brown. The threshold itself is per tab — see lib/inactivityThreshold.
// Long inactivity applies to brown tabs only. Unacknowledged stale tabs keep
// needing attention because they still need the user's attention.
const SCREENSHOT_LONG_INACTIVITY_MS = 60 * 60 * 1000;
// Tmux focus can redraw panes without real agent progress. This short window
// prevents those focus-only redraws from clearing attention/brown state.
const FOCUS_VISUAL_SUPPRESSION_MS = SCREENSHOT_INTERVAL_MS + 2_500;
const SCREENSHOT_ARTIFACT_INTERVAL_MS = 5 * 60 * 1000;
const SCREENSHOT_ARTIFACT_GLOBAL_INTERVAL_MS = 30_000;
const MAX_VISUAL_TABS_PER_SAMPLE = 6;
const MAX_SCREENSHOT_ARTIFACT_COMPONENTS = 4;
const MAX_SCREENSHOT_IMAGE_CAPTURES_PER_SAMPLE = 1;
const MAX_SCREENSHOT_ARTIFACT_LINES = 120;
const MAX_SCREENSHOT_ARTIFACT_LINE_CHARS = 240;

type ScreenshotSample = {
  terminalId: string;
  screenshot?: string;
  snapshot: TerminalVisualTextSnapshot;
};

type FocusVisualSuppression = {
  startedAt: number;
  until: number;
  reason: string;
};

function isTmuxStatusSession(session: TerminalSession): boolean {
  return session.backendKind === "tmux-window" || session.backendKind === "tmux-pane";
}

export function shouldUseTimestampOnlyStatus(sessions: readonly TerminalSession[]): boolean {
  // Status is intentionally driven by terminal I/O timestamps, not screenshots.
  // Resize, focus, cursor blink, wrapping, and authoritative tmux replays can
  // all change the local xterm buffer without agent progress. Backend output
  // and user input are the durable signals shared by local PTYs and tmux panes.
  return sessions.length > 0;
}

export function resolveTimestampStatusChangedAt(args: {
  timestampOnlyStatus: boolean;
  latestActivityAt: number;
  previousChangedAt: number;
  now: number;
}): { changed: boolean; changedAt: number } {
  const hasTimestampBaseline = args.previousChangedAt > 0;
  const changed = hasTimestampBaseline && args.latestActivityAt > args.previousChangedAt;
  const changedAt = args.timestampOnlyStatus
    ? (args.latestActivityAt > 0 ? args.latestActivityAt : args.now)
    : changed || !hasTimestampBaseline
      ? (args.latestActivityAt > 0 ? args.latestActivityAt : args.now)
      : args.previousChangedAt;

  return { changed, changedAt };
}

export function shouldIgnoreTimestampResizeActivity(args: {
  timestampOnlyStatus: boolean;
  latestActivityAt: number;
  lastUserInputAt: number;
  lastOutputAt: number;
  resizeSuppression: StatusResizeSuppression | null;
}): boolean {
  return (
    args.timestampOnlyStatus
    && args.resizeSuppression !== null
    && args.lastOutputAt > 0
    && args.latestActivityAt === args.lastOutputAt
    && args.lastUserInputAt <= args.resizeSuppression.startedAt
  );
}

async function hashScreenshot(screenshot: string): Promise<string> {
  const bytes = new TextEncoder().encode(screenshot);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

function getActiveTabRootTerminalId(): string | null {
  const activeTerminalId = useTerminalStore.getState().activeTerminalId;
  if (!activeTerminalId) {
    return null;
  }

  const layouts = useLayoutStore.getState().layouts;
  return findLayoutKeyForTerminal(layouts, activeTerminalId) ?? activeTerminalId;
}

export function shouldIgnoreTmuxFocusVisualChange(args: {
  changed: boolean;
  hasActiveFocusVisualSuppression: boolean;
  hasTmuxStatusSession: boolean;
  lastUserInputAt: number;
  lastOutputAt: number;
  suppressionStartedAt: number;
}): boolean {
  return (
    args.changed
    && args.hasActiveFocusVisualSuppression
    && args.hasTmuxStatusSession
    && args.lastUserInputAt <= args.suppressionStartedAt
    && args.lastOutputAt <= args.suppressionStartedAt
  );
}

export function shouldWriteScreenshotDebugArtifact(args: {
  isBaselineCapture: boolean;
  statusTransitioned: boolean;
  now: number;
  lastTabArtifactAt: number;
  lastGlobalArtifactAt: number;
  perTabIntervalMs?: number;
  globalIntervalMs?: number;
}): boolean {
  if (args.isBaselineCapture || !args.statusTransitioned) {
    return false;
  }

  const perTabIntervalMs = args.perTabIntervalMs ?? SCREENSHOT_ARTIFACT_INTERVAL_MS;
  const globalIntervalMs = args.globalIntervalMs ?? SCREENSHOT_ARTIFACT_GLOBAL_INTERVAL_MS;
  return (
    args.now - args.lastTabArtifactAt >= perTabIntervalMs
    && args.now - args.lastGlobalArtifactAt >= globalIntervalMs
  );
}

function sanitizeArtifactNamePart(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  return sanitized.length > 0 ? sanitized : "terminal";
}

function artifactTimestamp(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, "-");
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case "\"":
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return char;
    }
  });
}

function buildScreenshotArtifactHtml(args: {
  title: string;
  imageDataUrl?: string;
  details: unknown;
}): string {
  return [
    "<!doctype html>",
    "<html>",
    "<head>",
    "  <meta charset=\"utf-8\">",
    `  <title>${escapeHtml(args.title)}</title>`,
    "  <style>",
    "    body { margin: 0; padding: 16px; background: #111; color: #ddd; font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; }",
    "    img { display: block; max-width: 100%; height: auto; image-rendering: auto; border: 1px solid #333; }",
    "    pre { white-space: pre-wrap; overflow-wrap: anywhere; }",
    "  </style>",
    "</head>",
    "<body>",
    `  <h1>${escapeHtml(args.title)}</h1>`,
    args.imageDataUrl
      ? `  <img src=\"${args.imageDataUrl}\" alt=\"${escapeHtml(args.title)}\">`
      : "",
    `  <pre>${escapeHtml(JSON.stringify(args.details, null, 2))}</pre>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

// Previews the live tail of the buffer (what status hashing reads), which can
// differ from the screenshot image when the user has scrolled back — the
// screenshot renders the viewport.
function buildBufferTailLinePreview(snapshot: TerminalVisualTextSnapshot) {
  const startRow = Math.max(0, snapshot.lines.length - MAX_SCREENSHOT_ARTIFACT_LINES);
  return snapshot.lines.slice(startRow).map((line, index) => ({
    row: startRow + index,
    text: previewDebugText(line, MAX_SCREENSHOT_ARTIFACT_LINE_CHARS),
  }));
}

function attachScreenshotImages(
  samples: readonly ScreenshotSample[],
  options: { maxImages: number }
): ScreenshotSample[] {
  let remainingImages = Math.max(0, options.maxImages);

  return samples.map((sample) => {
    if (remainingImages <= 0) {
      return sample;
    }

    const screenshot = captureTerminalScreenshot(sample.terminalId);
    if (!screenshot) {
      return sample;
    }

    remainingImages -= 1;
    return {
      ...sample,
      screenshot,
    };
  });
}

function getCompleteComponentImageDataUrls(samples: readonly ScreenshotSample[]): string[] | undefined {
  const imageDataUrls = samples.map((sample) => sample.screenshot);
  if (imageDataUrls.some((value) => !value)) {
    return undefined;
  }

  return imageDataUrls as string[];
}

function getStatusDotSemantic(args: {
  hasDetectedActivity: boolean;
  nextNeedsAttention: boolean;
  nextPossiblyDone: boolean;
  nextLongInactive: boolean;
}): string {
  if (!args.hasDetectedActivity) {
    return "gray-idle";
  }
  if (args.nextNeedsAttention) {
    return "green-needs-attention";
  }
  if (args.nextLongInactive) {
    return "gray-long-inactive";
  }
  if (args.nextPossiblyDone) {
    return "brown-possibly-done";
  }
  return "green-active";
}

export function selectVisualSampleTabRootTerminalIds(args: {
  tabRootTerminalIds: string[];
  activeTabRootTerminalId: string | null;
  maxTabs: number;
  cursor: number;
  canSample: (tabRootTerminalId: string) => boolean;
}): { selected: string[]; nextCursor: number } {
  if (args.maxTabs <= 0 || args.tabRootTerminalIds.length === 0) {
    return { selected: [], nextCursor: args.cursor };
  }

  const visuallyReady = args.tabRootTerminalIds.filter(args.canSample);
  if (visuallyReady.length === 0) {
    return { selected: [], nextCursor: 0 };
  }

  const selected: string[] = [];
  const activeTabRootTerminalId = args.activeTabRootTerminalId;
  if (activeTabRootTerminalId !== null && visuallyReady.includes(activeTabRootTerminalId)) {
    selected.push(activeTabRootTerminalId);
  }

  const remaining = Math.max(0, args.maxTabs - selected.length);
  const candidates = visuallyReady.filter((terminalId) => terminalId !== activeTabRootTerminalId);
  if (remaining === 0 || candidates.length === 0) {
    return { selected, nextCursor: args.cursor % Math.max(candidates.length, 1) };
  }

  const start = args.cursor % candidates.length;
  for (let offset = 0; offset < Math.min(remaining, candidates.length); offset += 1) {
    selected.push(candidates[(start + offset) % candidates.length]);
  }

  return {
    selected,
    nextCursor: (start + remaining) % candidates.length,
  };
}

async function writeScreenshotDebugArtifacts(args: {
  now: number;
  tabRootTerminalId: string;
  activeTabRootTerminalId: string | null;
  terminalIds: string[];
  statusTerminalIds: string[];
  screenshots: ScreenshotSample[];
  componentHashes: string[];
  hash: string;
  previousHash: string | null;
  visualChange: TerminalVisualChangeSummary;
  changed: boolean;
  changedForStatus: boolean;
  ignoreVisualChange: boolean;
  visualChangeIgnoredReason?: string;
  hasDetectedActivity: boolean;
  isActiveTab: boolean;
  lastUserInputAt: number;
  lastOutputAt: number;
  effectiveChangedAt: number;
  acknowledgedTime: number;
  idleStartedAt: number;
  staleStartedAt: number;
  brownStartedAt: number | null;
  nextNeedsAttention: boolean;
  nextPossiblyDone: boolean;
  nextLongInactive: boolean;
  shouldKeepAttentionUntilFocus: boolean;
  shouldKeepBrownUntilInput: boolean;
  sessions: TerminalSession[];
  previousStatusSnapshot: string | null;
  nextStatusSnapshot: string;
}) {
  const prefix = [
    artifactTimestamp(args.now),
    sanitizeArtifactNamePart(args.tabRootTerminalId),
  ].join("_");
  const statusDotSemantic = getStatusDotSemantic(args);
  const metadata = {
    timestamp: new Date(args.now).toISOString(),
    tabRootTerminalId: args.tabRootTerminalId,
    activeTabRootTerminalId: args.activeTabRootTerminalId,
    terminalIds: args.terminalIds,
    statusTerminalIds: args.statusTerminalIds,
    statusDotSemantic,
    previousStatusSnapshot: args.previousStatusSnapshot,
    nextStatusSnapshot: args.nextStatusSnapshot,
    hash: args.hash,
    previousHash: args.previousHash,
    componentHashes: args.componentHashes,
    changed: args.changed,
    changedForStatus: args.changedForStatus,
    ignoreVisualChange: args.ignoreVisualChange,
    visualChangeIgnoredReason: args.visualChangeIgnoredReason ?? null,
    exactChanged: args.visualChange.exactChanged,
    repeatingHashOscillation: args.visualChange.repeatingHashOscillation,
    hasThreeSamples: args.visualChange.hasThreeSamples,
    changedRows: args.visualChange.changedRows,
    changedChars: args.visualChange.changedChars,
    changedRowRatio: args.visualChange.changedRowRatio,
    changedCharRatio: args.visualChange.changedCharRatio,
    hasDetectedActivity: args.hasDetectedActivity,
    isActiveTab: args.isActiveTab,
    lastUserInputAt: args.lastUserInputAt,
    lastOutputAt: args.lastOutputAt,
    effectiveChangedAt: args.effectiveChangedAt,
    acknowledgedTime: args.acknowledgedTime,
    idleStartedAt: args.idleStartedAt,
    staleStartedAt: args.staleStartedAt,
    brownStartedAt: args.brownStartedAt,
    nextNeedsAttention: args.nextNeedsAttention,
    nextPossiblyDone: args.nextPossiblyDone,
    nextLongInactive: args.nextLongInactive,
    shouldKeepAttentionUntilFocus: args.shouldKeepAttentionUntilFocus,
    shouldKeepBrownUntilInput: args.shouldKeepBrownUntilInput,
    sessions: args.sessions.map((session) => ({
      id: session.id,
      title: session.title,
      backendKind: session.backendKind,
      hasDetectedActivity: session.hasDetectedActivity,
      lastUserInputAt: session.lastUserInputAt,
      lastOutputAt: session.lastOutputAt,
      isNeedsAttention: session.isNeedsAttention,
      isPossiblyDone: session.isPossiblyDone,
      isLongInactive: session.isLongInactive,
      isRecentlyFocused: session.isRecentlyFocused,
      tmuxControlSessionId: session.tmuxControlSessionId,
      tmuxWindowId: session.tmuxWindowId,
      tmuxPaneId: session.tmuxPaneId,
    })),
    components: args.screenshots.map(({ terminalId, snapshot }, index) => ({
      terminalId,
      hash: args.componentHashes[index] ?? null,
      cols: snapshot.cols,
      rows: snapshot.rows,
      lineCount: snapshot.lines.length,
      lines: buildBufferTailLinePreview(snapshot),
    })),
  };

  const paths = [
    await writeDebugArtifact(`${prefix}.json`, JSON.stringify(metadata, null, 2)),
  ];

  for (const [index, sample] of args.screenshots
    .slice(0, MAX_SCREENSHOT_ARTIFACT_COMPONENTS)
    .entries()) {
    if (!sample.screenshot) {
      continue;
    }
    const title = `${args.tabRootTerminalId} component ${index} ${sample.terminalId}`;
    paths.push(await writeDebugArtifact(
      `${prefix}_${index}_${sanitizeArtifactNamePart(sample.terminalId)}.html`,
      buildScreenshotArtifactHtml({
        title,
        imageDataUrl: sample.screenshot,
        details: {
          tabRootTerminalId: args.tabRootTerminalId,
          terminalId: sample.terminalId,
          componentHash: args.componentHashes[index] ?? null,
          statusDotSemantic,
          nextStatusSnapshot: args.nextStatusSnapshot,
          changed: args.changed,
          changedForStatus: args.changedForStatus,
          ignoreVisualChange: args.ignoreVisualChange,
          visualChangeIgnoredReason: args.visualChangeIgnoredReason ?? null,
          exactChanged: args.visualChange.exactChanged,
          repeatingHashOscillation: args.visualChange.repeatingHashOscillation,
          changedRows: args.visualChange.changedRows,
          changedChars: args.visualChange.changedChars,
        },
      })
    ));
  }

  debugLog("status.monitor", "wrote screenshot artifacts", {
    tabRootTerminalId: args.tabRootTerminalId,
    statusDotSemantic,
    paths,
  });
}

export function useTerminalScreenshotMonitor() {
  useEffect(() => {
    // Activity status is derived from terminal content and written into the
    // workspace document. The desktop window owns that judgement; a replica
    // running its own copy would fight it over the shared state.
    if (!isPrimaryClient()) {
      return;
    }

    const previousHashes = new Map<string, string>();
    const previousComponents = new Map<string, TerminalVisualTextSnapshot[]>();
    const recentHashes = new Map<string, string[]>();
    const previousTabSignatures = new Map<string, string>();
    const previousStatusSnapshots = new Map<string, string>();
    const historyInactive = new Map<string, boolean>();
    const historyInputAt = new Map<string, number>();

    // For the threshold dialog's chart: when each tab went quiet and came
    // back, and when somebody typed into it. Recorded as changes rather than
    // per tick, and not on the first look at a tab, which says only what it
    // was already doing when the app started.
    const noteStatusHistory = (
      tabRootTerminalId: string,
      args: { now: number; lastUserInputAt: number; inactive: boolean }
    ) => {
      const wasInactive = historyInactive.get(tabRootTerminalId);
      historyInactive.set(tabRootTerminalId, args.inactive);
      if (wasInactive !== undefined && wasInactive !== args.inactive) {
        recordActivityEvent(tabRootTerminalId, {
          at: args.now,
          kind: args.inactive ? "inactive" : "active",
        });
      }
      const seenInputAt = historyInputAt.get(tabRootTerminalId);
      historyInputAt.set(tabRootTerminalId, args.lastUserInputAt);
      if (seenInputAt !== undefined && args.lastUserInputAt > seenInputAt) {
        recordActivityEvent(tabRootTerminalId, { at: args.lastUserInputAt, kind: "input" });
      }
    };
    const lastChangedAt = new Map<string, number>();
    const acknowledgedAt = new Map<string, number>();
    const focusVisualSuppressions = new Map<string, FocusVisualSuppression>();
    const lastArtifactAt = new Map<string, number>();
    const notificationEnabledByTab = new Map<string, boolean>();
    const lastNotifiedChangedAt = new Map<string, number>();
    const silentWorkingReports = new Set<string>();
    const scheduledSamples = new Set<number>();
    let lastGlobalArtifactAt = 0;
    let visualSampleCursor = 0;
    let isSampling = false;
    let isDisposed = false;

    const clearTabState = (tabRootTerminalId: string) => {
      previousHashes.delete(tabRootTerminalId);
      previousComponents.delete(tabRootTerminalId);
      recentHashes.delete(tabRootTerminalId);
      previousTabSignatures.delete(tabRootTerminalId);
      previousStatusSnapshots.delete(tabRootTerminalId);
      lastChangedAt.delete(tabRootTerminalId);
      acknowledgedAt.delete(tabRootTerminalId);
      focusVisualSuppressions.delete(tabRootTerminalId);
      lastArtifactAt.delete(tabRootTerminalId);
      notificationEnabledByTab.delete(tabRootTerminalId);
      lastNotifiedChangedAt.delete(tabRootTerminalId);
      silentWorkingReports.delete(tabRootTerminalId);
    };

    /**
     * What the tab's own programs say it is doing, if they say anything.
     *
     * Claude Code, Codex and pi report it outright (programStatus.ts), and a
     * tab that does is no longer judged by how quiet it has gone. Null for
     * everything else -- a shell, `make` -- which has only its silence.
     */
    const readTabProgramStatus = (args: {
      tabRootTerminalId: string;
      terminalIds: readonly string[];
      acknowledgedTime: number;
      now: number;
      /** When the tab last produced any output at all. */
      lastHeardAt: number;
    }): TabProgramStatus | null => {
      const statuses = [...new Set(args.terminalIds)]
        .map((terminalId) => getProgramStatus(terminalId))
        .filter((status): status is ProgramStatusSummary => status !== null);
      const program = resolveTabProgramStatus({
        statuses,
        acknowledgedTime: args.acknowledgedTime,
      });
      if (
        program?.state === "working"
        && hasWorkingReportGoneSilent({
          now: args.now,
          since: program.since,
          lastHeardAt: args.lastHeardAt,
        })
      ) {
        if (!silentWorkingReports.has(args.tabRootTerminalId)) {
          silentWorkingReports.add(args.tabRootTerminalId);
          debugLog("status.program", "set aside a working report that has gone silent", {
            tabRootTerminalId: args.tabRootTerminalId,
            app: program.app ?? null,
            since: program.since,
            lastHeardAt: args.lastHeardAt,
          });
        }
        return null;
      }
      silentWorkingReports.delete(args.tabRootTerminalId);
      return program;
    };

    /** Whether any program in the tab reports itself at all. */
    const tabReportsItself = (terminalIds: readonly string[]) =>
      terminalIds.some((terminalId) => getProgramStatus(terminalId) !== null);

    const maybeNotifyForInaction = (args: {
      tabRootTerminalId: string;
      title: string;
      enabled: boolean;
      pushEnabled: boolean;
      hasDetectedActivity: boolean;
      now: number;
      staleStartedAt: number;
      effectiveChangedAt: number;
      hasAcknowledgedCurrentOutput: boolean;
      /**
       * Set for a tab whose program reports itself. "news": it has stopped to
       * say something -- finished, failed, blocked. "none": it is working, or
       * at rest with nothing to announce, and there is nothing to notify
       * about however quiet it is. Unset for a tab judged by its silence.
       */
      programNews?: "news" | "none";
    }) => {
      // The chime and the push are separate switches over one event. Both are
      // folded into `enabled` so the arming and de-duplication below happen
      // once; which outputs actually fire is decided at the end.
      const anyEnabled = args.enabled || args.pushEnabled;
      const wasEnabled = notificationEnabledByTab.get(args.tabRootTerminalId) === true;
      notificationEnabledByTab.set(args.tabRootTerminalId, anyEnabled);

      if (!anyEnabled) {
        lastNotifiedChangedAt.delete(args.tabRootTerminalId);
        return;
      }

      const notifiedChangedAt = lastNotifiedChangedAt.get(args.tabRootTerminalId) ?? 0;
      if (!wasEnabled) {
        // Enabling notifications arms the current output generation instead of
        // immediately alerting for a tab that was already idle.
        lastNotifiedChangedAt.set(args.tabRootTerminalId, args.effectiveChangedAt);
        return;
      }
      if (args.programNews === "none") {
        return;
      }
      // The program said it stopped. That is the answer the quiet period and
      // the attention marker were each half of a guess at, so neither is
      // consulted.
      const saidSo = args.programNews === "news";

      // One event, two audiences. The chime comes out of the machine you are
      // sitting at, so anything saying you are already here — Dispatcher
      // frontmost, or this tab watched since its last output — is a reason to
      // stay quiet. The push goes to a phone somewhere else, where none of
      // that is evidence of anything. Staleness and one-per-quiet-period are
      // shared.
      const inactionArgs = {
        enabled: anyEnabled,
        wasEnabled,
        hasDetectedActivity: args.hasDetectedActivity,
        now: args.now,
        staleStartedAt: args.staleStartedAt,
        effectiveChangedAt: args.effectiveChangedAt,
        lastNotifiedChangedAt: notifiedChangedAt,
        documentHasFocus: isAppFocused(),
        hasAcknowledgedCurrentOutput: args.hasAcknowledgedCurrentOutput,
      };
      // The program said so itself. Silence is the fallback for everything
      // that does not, and a poor one for an agent: pausing to think reads
      // exactly like finishing, which is how a tab still working came to be
      // announced as idle six times in one afternoon. A marker needs no
      // waiting period -- it is already the answer the timer was guessing at.
      let askedAt = saidSo
        ? null
        : peekAttentionRequest(args.tabRootTerminalId, notifiedChangedAt);
      const announces = saidSo ? false : announcesAttention(args.tabRootTerminalId);
      // Asked, then carried on. The pause it announced has ended, so the
      // request is spent -- keeping it would pair a stale marker with whatever
      // quiet stretch came next and call that a finish.
      if (
        askedAt !== null
        && hasCarriedOnSince({ askedAt, lastChangedAt: args.effectiveChangedAt })
      ) {
        clearAttentionRequest(args.tabRootTerminalId);
        askedAt = null;
      }
      if (announces || askedAt !== null) {
        // Only for tabs that have ever asked, so this is rare rather than a
        // line per tab per tick.
        debugLog("status.notification", "weighing an announced tab", {
          tabRootTerminalId: args.tabRootTerminalId,
          title: args.title,
          askedAt,
          announces,
          notifiedChangedAt,
          effectiveChangedAt: args.effectiveChangedAt,
        });
      }
      // A tab that announces itself has retired the guess. Its quiet stretches
      // are it thinking, not it finishing, and treating them as news produced
      // five pushes in eight minutes for a tab working the whole time.
      if (askedAt === null && announces) {
        return;
      }
      // Neither signal is enough on its own. Silence alone calls a thinking
      // agent finished. The marker alone is just as wrong in the other
      // direction: it means "I paused", not "I am done" -- every one of seven
      // markers in half an hour was followed by the program carrying on within
      // one to forty-nine seconds, and each produced a push.
      //
      // Together they are precise: it said it wanted you, and then it actually
      // stopped. A tab that has never announced has only the quiet to go on,
      // exactly as before.
      const askedAndSettled = shouldTrustQuiet({
        announces,
        hasPendingRequest: askedAt !== null,
      });
      const shouldChime =
        args.enabled
        && askedAndSettled
        && shouldNotifyOnInaction({ ...inactionArgs, suppressWhenAtDesktop: true });
      const shouldPush =
        args.pushEnabled
        && askedAndSettled
        && shouldNotifyOnInaction({ ...inactionArgs, suppressWhenAtDesktop: false });

      if (!shouldChime && !shouldPush) {
        return;
      }

      if (askedAt !== null) {
        clearAttentionRequest(args.tabRootTerminalId);
      }

      lastNotifiedChangedAt.set(args.tabRootTerminalId, args.effectiveChangedAt);
      debugLog("status.notification", saidSo
        ? "program reported it stopped"
        : askedAt !== null ? "terminal asked for you" : "terminal became inactive", {
        tabRootTerminalId: args.tabRootTerminalId,
        title: args.title,
        effectiveChangedAt: args.effectiveChangedAt,
        staleStartedAt: args.staleStartedAt,
        askedAt,
      });
      if (shouldChime) {
        recordActivityEvent(args.tabRootTerminalId, { at: args.now, kind: "chime" });
        void notifyTerminalInaction();
      }
      if (shouldPush) {
        recordActivityEvent(args.tabRootTerminalId, { at: args.now, kind: "push" });
        void pushAttentionNotification({
          tabRootTerminalId: args.tabRootTerminalId,
          title: args.title,
          now: args.now,
        });
      }
    };

    const maybeBounceDockForAttention = (args: {
      tabRootTerminalId: string;
      title: string;
      enabled: boolean;
      wasNeedsAttention: boolean;
      nextNeedsAttention: boolean;
      isActiveTab: boolean;
      /** The tab's program reported this itself, so there is no guess to second. */
      saidSo: boolean;
    }) => {
      if (!shouldBounceDock({
        enabled: args.enabled,
        wasNeedsAttention: args.wasNeedsAttention,
        nextNeedsAttention: args.nextNeedsAttention,
        documentHasFocus: isAppFocused(),
      })) {
        return;
      }
      // The dock reaches the same person the push does, off the same idea:
      // the tab went quiet without being watched. So it needs the same second
      // signal -- six bounces in four minutes for a tab that was thinking, not
      // finished, because this path never learned what the other one did.
      if (
        !args.saidSo
        && !shouldTrustQuiet({
          announces: announcesAttention(args.tabRootTerminalId),
          hasPendingRequest:
            peekAttentionRequest(args.tabRootTerminalId, 0) !== null,
        })
      ) {
        return;
      }
      bounceDockForAttention(args.tabRootTerminalId, args.title);
    };

    const applyTimestampStatus = (args: {
      tabRootTerminalId: string;
      now: number;
      layouts: ReturnType<typeof useLayoutStore.getState>["layouts"];
      sessionIds: Set<string>;
      activeTabRootTerminalId: string | null;
      reason: string;
    }) => {
      const terminalIds = getTabTerminalIds(args.layouts, args.tabRootTerminalId, args.sessionIds);
      const statusTerminalIds = getTabStatusTerminalIds(args.layouts, args.tabRootTerminalId, args.sessionIds);
      if (terminalIds.length === 0 || statusTerminalIds.length === 0) {
        return;
      }

      const latestStore = useTerminalStore.getState();
      const latestSessions = statusTerminalIds
        .map((terminalId) => latestStore.sessions[terminalId])
        .filter((session): session is TerminalSession => session !== undefined);
      if (latestSessions.length !== statusTerminalIds.length) {
        return;
      }

      const previousActivityAt = lastChangedAt.get(args.tabRootTerminalId) ?? 0;
      const lastUserInputAt = latestSessions.reduce(
        (maxTime, session) => Math.max(maxTime, session.lastUserInputAt ?? 0),
        0
      );
      const lastOutputAt = latestSessions.reduce(
        (maxTime, session) => Math.max(maxTime, session.lastOutputAt ?? 0),
        0
      );
      const latestActivityAt = Math.max(lastUserInputAt, lastOutputAt);
      const timestampOnlyStatus = shouldUseTimestampOnlyStatus(latestSessions);
      const resizeSuppressionForTimestamp = getStatusResizeSuppressionForActivity(
        [...terminalIds, ...statusTerminalIds],
        lastOutputAt,
        args.now
      );
      const ignoreTimestampResizeActivity = shouldIgnoreTimestampResizeActivity({
        timestampOnlyStatus,
        latestActivityAt,
        lastUserInputAt,
        lastOutputAt,
        resizeSuppression: resizeSuppressionForTimestamp,
      });
      const statusActivityAt = ignoreTimestampResizeActivity
        ? Math.max(lastUserInputAt, previousActivityAt)
        : latestActivityAt;
      const { changed, changedAt } = resolveTimestampStatusChangedAt({
        timestampOnlyStatus,
        latestActivityAt: statusActivityAt,
        previousChangedAt: previousActivityAt,
        now: args.now,
      });
      const effectiveChangedAt = Math.max(
        changedAt,
        lastUserInputAt,
        ignoreTimestampResizeActivity ? 0 : lastOutputAt
      );
      const programTerminalIds = [...terminalIds, ...statusTerminalIds];
      const hasDetectedActivity =
        latestSessions.some((session) => session.hasDetectedActivity)
        || lastUserInputAt > 0
        || lastOutputAt > 0
        || tabReportsItself(programTerminalIds);
      const isActiveTab = args.activeTabRootTerminalId === args.tabRootTerminalId;
      const isWatched = isTabWatched({ isActiveTab, appFocused: isAppFocused() });
      refreshAcknowledgementWhileWatched(args.tabRootTerminalId, isWatched, args.now);
      const acknowledgedTime = acknowledgedAt.get(args.tabRootTerminalId) ?? 0;
      const tabProgram = readTabProgramStatus({
        tabRootTerminalId: args.tabRootTerminalId,
        terminalIds: programTerminalIds,
        acknowledgedTime,
        now: args.now,
        lastHeardAt: latestSessions.reduce(
          (latest, session) =>
            Math.max(latest, session.lastOutputAt ?? 0, session.lastLivenessAt ?? 0),
          0
        ),
      });
      const statusInput = applyProgramStatus({
        hasDetectedActivity,
        isWatched,
        changed,
        ignoreVisualChange: ignoreTimestampResizeActivity,
        now: args.now,
        effectiveChangedAt,
        acknowledgedTime,
        // The clock the decoration rollback does not touch, so a tab whose
        // only output is a spinner reads as running rather than finished.
        //
        // Unless the tab names its own change threshold. "Below 5% for a
        // minute" is then the definition of inactive, and a spinner keeping
        // the tab alive would mean the setting never took effect.
        lastLivenessAt:
          resolveInactivityChangePercent(
            latestStore.sessions[args.tabRootTerminalId]?.inactivityChangePercent
          ) !== undefined
            ? 0
            : latestSessions.reduce(
              (latest, session) => Math.max(latest, session.lastLivenessAt ?? 0),
              0
            ),
        watchingSince: WATCHING_SINCE,
        hasOutputSinceUserInput: lastOutputAt > lastUserInputAt,
        wasNeedsAttention: latestSessions.some((session) => session.isNeedsAttention),
        wasPossiblyDone: latestSessions.some((session) => session.isPossiblyDone),
        wasLongInactive: latestSessions.some((session) => session.isLongInactive),
        inactivityMs: resolveInactivityThresholdMs(latestStore.sessions[args.tabRootTerminalId]?.inactivityThresholdMs),
        longInactivityMs: SCREENSHOT_LONG_INACTIVITY_MS,
      }, tabProgram);
      const {
        hasAcknowledgedCurrentOutput,
        idleStartedAt,
        staleStartedAt,
        brownStartedAt,
        changedForStatus,
        shouldKeepAttentionUntilFocus,
        shouldKeepBrownUntilInput,
        shouldKeepLongInactiveUntilInput,
        nextNeedsAttention,
        nextPossiblyDone,
        nextLongInactive,
      } = resolveTerminalScreenshotStatus(statusInput);
      const tabRootSession = latestStore.sessions[args.tabRootTerminalId];
      noteStatusHistory(args.tabRootTerminalId, {
        now: args.now,
        lastUserInputAt,
        inactive: nextNeedsAttention || nextPossiblyDone || nextLongInactive,
      });

      // A snooze suppresses every way this tab can ask for something: the
      // chime, the push, the bounce, and the derived flags that colour the dot
      // and embolden the sidebar row.
      //
      // Suppressed rather than skipped. Returning early here would freeze the
      // flags at whatever they were, so a tab snoozed while it was already
      // asking for attention would go on looking exactly like one.
      const snoozed = isSnoozeActive(tabRootSession?.snoozedUntil, args.now);
      if (!snoozed && tabRootSession?.snoozedUntil !== undefined) {
        // Lapsed. Clearing it is also what re-renders the dot, which keeps no
        // clock of its own.
        latestStore.patchSession(args.tabRootTerminalId, { snoozedUntil: undefined });
        debugLog("status.monitor", "snooze lapsed", {
          tabRootTerminalId: args.tabRootTerminalId,
          title: tabRootSession.title,
        });
      }

      if (!snoozed) {
        maybeNotifyForInaction({
          tabRootTerminalId: args.tabRootTerminalId,
          title: tabRootSession?.title ?? "Terminal",
          enabled: tabRootSession?.notifyOnInaction ?? false,
          pushEnabled: tabRootSession?.pushOnInaction ?? false,
          hasDetectedActivity,
          now: args.now,
          staleStartedAt,
          effectiveChangedAt: statusInput.effectiveChangedAt,
          hasAcknowledgedCurrentOutput,
          programNews:
            tabProgram === null
              ? undefined
              : tabProgram.state !== "working" && tabProgram.newsAt > 0
                ? "news"
                : "none",
        });
        maybeBounceDockForAttention({
          tabRootTerminalId: args.tabRootTerminalId,
          title: tabRootSession?.title ?? "Terminal",
          enabled: tabRootSession?.bounceOnAttention ?? false,
          wasNeedsAttention: latestSessions.some((session) => session.isNeedsAttention),
          nextNeedsAttention,
          isActiveTab,
          saidSo: tabProgram !== null,
        });
      }
      const statusDotSemantic = getStatusDotSemantic({
        hasDetectedActivity,
        nextNeedsAttention,
        nextPossiblyDone,
        nextLongInactive,
      });
      const nextStatusSnapshot = [
        hasDetectedActivity ? "activity" : "idle",
        isActiveTab ? "active" : "background",
        changedForStatus ? "changed" : "stable",
        hasAcknowledgedCurrentOutput ? "ack" : "unack",
        nextNeedsAttention ? "attention" : "no-attention",
        nextPossiblyDone ? "done" : "not-done",
        nextLongInactive ? "long-idle" : "not-long-idle",
        tabProgram ? `says-${tabProgram.state}` : "silent",
      ].join("|");
      const previousStatusSnapshot = previousStatusSnapshots.get(args.tabRootTerminalId) ?? null;
      const statusTransitioned = previousStatusSnapshot !== nextStatusSnapshot;
      const statusDebugDetails = {
        tabRootTerminalId: args.tabRootTerminalId,
        previousStatusSnapshot,
        nextStatusSnapshot,
        activeTabRootTerminalId: args.activeTabRootTerminalId,
        terminalIds,
        statusTerminalIds,
        statusDotSemantic,
        changed,
        changedForStatus,
        ignoreVisualChange: ignoreTimestampResizeActivity,
        visualChangeIgnoredReason: ignoreTimestampResizeActivity ? "resize" : undefined,
        resizeSuppressionUntil: resizeSuppressionForTimestamp?.until ?? null,
        resizeSuppressionReason: resizeSuppressionForTimestamp?.reason ?? null,
        resizeSuppressionTerminalId: resizeSuppressionForTimestamp?.terminalId ?? null,
        ignoreTimestampResizeActivity,
        focusVisualSuppressionUntil: focusVisualSuppressions.get(args.tabRootTerminalId)?.until ?? null,
        hasDetectedActivity,
        isActiveTab,
        isWatched,
        lastUserInputAt,
        lastOutputAt,
        effectiveChangedAt,
        acknowledgedTime,
        idleStartedAt,
        staleStartedAt,
        brownStartedAt,
        exactChanged: false,
        repeatingHashOscillation: false,
        hasThreeSamples: false,
        changedRows: 0,
        changedChars: 0,
        changedRowRatio: 0,
        changedCharRatio: 0,
        nextNeedsAttention,
        nextPossiblyDone,
        nextLongInactive,
        shouldKeepAttentionUntilFocus,
        shouldKeepBrownUntilInput,
        shouldKeepLongInactiveUntilInput,
        visualSampled: false,
        reason: args.reason,
        timestampOnlyStatus,
        backendKinds: [...new Set(latestSessions.map((session) => session.backendKind))],
        programState: tabProgram?.state ?? null,
        programKind: tabProgram?.kind ?? null,
        programApp: tabProgram?.app ?? null,
        programNewsAt: tabProgram?.newsAt ?? null,
      };

      if (statusTransitioned) {
        previousStatusSnapshots.set(args.tabRootTerminalId, nextStatusSnapshot);
        debugLog("status.monitor", "timestamp transition", statusDebugDetails);
        pushStatusDebug({
          terminalId: args.tabRootTerminalId,
          event: "transition",
          ...statusDebugDetails,
        });
      }

      lastChangedAt.set(args.tabRootTerminalId, changedAt);
      for (const terminalId of statusTerminalIds) {
        latestStore.setDetectedActivity(terminalId, hasDetectedActivity);
        latestStore.setNeedsAttention(terminalId, snoozed ? false : nextNeedsAttention);
        latestStore.setPossiblyDone(terminalId, snoozed ? false : nextPossiblyDone);
        latestStore.setLongInactive(terminalId, snoozed ? false : nextLongInactive);
      }
    };

    /**
     * Keep a tab's acknowledgement current while it is genuinely being watched.
     *
     * Acknowledgement is otherwise stamped only when a tab is switched to, so
     * output that arrived while the reader sat watching it still counted as
     * unseen the moment they looked away — a tab that finished in front of
     * them would demand attention twenty seconds later, about output they had
     * already read. Watching means both: the tab is the open one *and* the
     * window is in front of the user, since a tab left open behind another app
     * is not being read (`isTabWatched`).
     */
    const refreshAcknowledgementWhileWatched = (
      tabRootTerminalId: string,
      isWatched: boolean,
      now: number
    ) => {
      if (isWatched) {
        acknowledgedAt.set(tabRootTerminalId, now);
      }
    };

    const acknowledgeTab = (
      tabRootTerminalId: string | null,
      sessionIds: Set<string>,
      now: number,
      reason: string
    ) => {
      if (!tabRootTerminalId) {
        return;
      }

      const store = useTerminalStore.getState();
      const layouts = useLayoutStore.getState().layouts;
      const statusTerminalIds = getTabStatusTerminalIds(layouts, tabRootTerminalId, sessionIds);
      const statusSessions = statusTerminalIds
        .map((terminalId) => store.sessions[terminalId])
        .filter((session): session is TerminalSession => session !== undefined);
      const previousAcknowledgedAt = acknowledgedAt.get(tabRootTerminalId) ?? 0;
      // Acknowledgement is intentionally separate from activity. Focusing a
      // attention tab means "the user has seen this stale output"; it must clear
      // the attention state and let the next monitor pass mark it brown if nothing real
      // changed. It must not move the output's idle baseline forward, because
      // that would force a second inactivity window after focus.
      acknowledgedAt.set(tabRootTerminalId, now);
      const focusSuppression =
        reason === "active-terminal-changed" && statusSessions.some(isTmuxStatusSession)
          ? {
              startedAt: now,
              until: now + FOCUS_VISUAL_SUPPRESSION_MS,
              reason,
            }
          : null;
      const suppressedTabRootTerminalIds: string[] = [];
      if (focusSuppression) {
        const tmuxControlSessionIds = new Set(
          statusSessions
            .map((session) => session.tmuxControlSessionId)
            .filter((id): id is string => Boolean(id))
        );
        const relatedTabRootTerminalIds = tmuxControlSessionIds.size > 0
          ? getTabRootTerminalIds(layouts, sessionIds).filter((rootTerminalId) => {
              const rootStatusTerminalIds = getTabStatusTerminalIds(layouts, rootTerminalId, sessionIds);
              const rootStatusSessions = rootStatusTerminalIds
                .map((terminalId) => store.sessions[terminalId])
                .filter((session): session is TerminalSession => session !== undefined);
              return rootStatusSessions.some((session) => {
                if (!isTmuxStatusSession(session)) {
                  return false;
                }

                if (!session.tmuxControlSessionId) {
                  return true;
                }

                if (tmuxControlSessionIds.has(session.tmuxControlSessionId)) {
                  return true;
                }

                // A tmux focus/resize refresh can fan out as layout notifications on
                // sibling control sessions attached to the same server. We suppress
                // all tmux roots briefly so that redraw-only churn does not clear
                // background brown/attention state.
                return true;
              });
            })
          : [tabRootTerminalId];
        for (const rootTerminalId of new Set([tabRootTerminalId, ...relatedTabRootTerminalIds])) {
          focusVisualSuppressions.set(rootTerminalId, focusSuppression);
          suppressedTabRootTerminalIds.push(rootTerminalId);
        }
      }
      for (const terminalId of statusTerminalIds) {
        const session = store.sessions[terminalId];
        if (session?.isNeedsAttention) {
          store.setNeedsAttention(terminalId, false);
        }
      }
      debugLog("status.monitor", "focus acknowledge", {
        tabRootTerminalId,
        reason,
        previousAcknowledgedAt,
        acknowledgedAt: now,
        statusTerminalIds,
        focusVisualSuppressionUntil: focusSuppression?.until ?? null,
        suppressedTabRootTerminalIds,
      });
      pushStatusDebug({
        terminalId: tabRootTerminalId,
        event: "acknowledge",
        reason,
        statusTerminalIds,
        previousAcknowledgedAt,
        acknowledgedTime: now,
        focusVisualSuppressionUntil: focusSuppression?.until ?? null,
        terminalIds: suppressedTabRootTerminalIds,
        backendKinds: [...new Set(statusSessions.map((session) => session.backendKind))],
      });
    };

    const sampleTabs = async (tabRootTerminalIds: string[]) => {
      if (isSampling || isDisposed) {
        return;
      }

      isSampling = true;
      const now = Date.now();
      try {
        const store = useTerminalStore.getState();
        const layouts = useLayoutStore.getState().layouts;
        const sessionIds = new Set(Object.keys(store.sessions));
        const activeTabRootTerminalId = getActiveTabRootTerminalId();
        const activeTabRoots = new Set(getTabRootTerminalIds(layouts, sessionIds));

        for (const tabRootTerminalId of new Set([
          ...previousHashes.keys(),
          ...previousTabSignatures.keys(),
          ...lastChangedAt.keys(),
          ...acknowledgedAt.keys(),
        ])) {
          if (!activeTabRoots.has(tabRootTerminalId)) {
            clearTabState(tabRootTerminalId);
          }
        }

        for (const tabRootTerminalId of tabRootTerminalIds) {
          const terminalIds = getTabTerminalIds(layouts, tabRootTerminalId, sessionIds);
          const statusTerminalIds = getTabStatusTerminalIds(layouts, tabRootTerminalId, sessionIds);
          if (terminalIds.length === 0) {
            continue;
          }

          const screenshots: ScreenshotSample[] = [];
          let isReady = true;
          for (const terminalId of terminalIds) {
            const session = useTerminalStore.getState().sessions[terminalId];
            if (!session) {
              isReady = false;
              break;
            }

            if (isDisconnectedTmuxPlaceholderTerminal(terminalId)) {
              isReady = false;
              break;
            }

            if (!hasTerminalFrontend(terminalId)) {
              isReady = false;
              break;
            }

            const visualSnapshot = captureTerminalVisualSnapshot(terminalId);
            if (visualSnapshot === null) {
              isReady = false;
              break;
            }

            screenshots.push({
              terminalId,
              snapshot: {
                terminalId: visualSnapshot.terminalId,
                cols: visualSnapshot.cols,
                rows: visualSnapshot.rows,
                lines: visualSnapshot.lines,
              },
            });
          }

          if (!isReady || screenshots.length !== terminalIds.length) {
            applyTimestampStatus({
              tabRootTerminalId,
              now,
              layouts,
              sessionIds,
              activeTabRootTerminalId,
              reason: "visual-not-ready",
            });
            continue;
          }

          const componentHashes = await Promise.all(
            screenshots.map(({ snapshot }) => hashScreenshot(buildTerminalVisualHashInput(snapshot)))
          );
          const hash =
            componentHashes.length === 1
              ? componentHashes[0]
              : await hashScreenshot(buildCompoundScreenshotHashInput(componentHashes));
          if (isDisposed) {
            return;
          }

          const latestStore = useTerminalStore.getState();
          const latestSessions = statusTerminalIds
            .map((terminalId) => latestStore.sessions[terminalId])
            .filter((session): session is NonNullable<typeof session> => session !== undefined);
          if (latestSessions.length !== statusTerminalIds.length) {
            continue;
          }

          const previousHash = previousHashes.get(tabRootTerminalId) ?? null;
          const previousComponentSnapshots = previousComponents.get(tabRootTerminalId) ?? [];
          const recentTabHashes = recentHashes.get(tabRootTerminalId) ?? [];
          const tabSignature = terminalIds.join("|");
          const previousTabSignature = previousTabSignatures.get(tabRootTerminalId) ?? null;
          const isBaselineCapture =
            previousHash === null || previousTabSignature !== tabSignature;
          const visualChange = summarizeTerminalVisualChange({
            previousComponents: isBaselineCapture ? [] : previousComponentSnapshots,
            currentComponents: screenshots.map(({ snapshot }) => snapshot),
            previousHash: isBaselineCapture ? null : previousHash,
            currentHash: hash,
            recentHashes: isBaselineCapture ? [] : recentTabHashes,
          });
          const changed = !isBaselineCapture && visualChange.changed;
          const lastUserInputAt = latestSessions.reduce(
            (maxTime, session) => Math.max(maxTime, session.lastUserInputAt ?? 0),
            0
          );
          const lastOutputAt = latestSessions.reduce(
            (maxTime, session) => Math.max(maxTime, session.lastOutputAt ?? 0),
            0
          );
          const focusVisualSuppression = focusVisualSuppressions.get(tabRootTerminalId) ?? null;
          if (focusVisualSuppression && now > focusVisualSuppression.until) {
            focusVisualSuppressions.delete(tabRootTerminalId);
          }
          const activeFocusVisualSuppression =
            focusVisualSuppression && now <= focusVisualSuppression.until
              ? focusVisualSuppression
              : null;
          const ignoreTmuxFocusVisualChange = shouldIgnoreTmuxFocusVisualChange({
            changed,
            hasActiveFocusVisualSuppression: activeFocusVisualSuppression !== null,
            hasTmuxStatusSession: latestSessions.some(isTmuxStatusSession),
            lastUserInputAt,
            lastOutputAt,
            suppressionStartedAt: activeFocusVisualSuppression?.startedAt ?? 0,
          });
          const activeResizeSuppression = getActiveStatusResizeSuppression(
            [...terminalIds, ...statusTerminalIds],
            now
          );
          const ignoreResizeVisualChange = shouldIgnoreStatusResizeChange({
            changed,
            suppression: activeResizeSuppression,
            lastUserInputAt,
            lastOutputAt,
          });
          const ignoreVisualChange = ignoreTmuxFocusVisualChange || ignoreResizeVisualChange;
          const visualChangeIgnoredReason = ignoreVisualChange
            ? ignoreResizeVisualChange
              ? "resize"
              : "tmux-focus-refresh"
            : undefined;
          const changedForStatus = changed && !ignoreVisualChange;
          const changedAt =
            changedForStatus || isBaselineCapture
              ? now
              : (lastChangedAt.get(tabRootTerminalId) ?? now);
          const effectiveChangedAt = Math.max(changedAt, lastUserInputAt, lastOutputAt);
          const programTerminalIds = [...terminalIds, ...statusTerminalIds];
          const hasDetectedActivity =
            latestSessions.some((session) => session.hasDetectedActivity)
            || lastUserInputAt > 0
            || lastOutputAt > 0
            || tabReportsItself(programTerminalIds);
          const isActiveTab = activeTabRootTerminalId === tabRootTerminalId;
          const isWatched = isTabWatched({ isActiveTab, appFocused: isAppFocused() });
          refreshAcknowledgementWhileWatched(tabRootTerminalId, isWatched, now);
          const acknowledgedTime = acknowledgedAt.get(tabRootTerminalId) ?? 0;
          const tabProgram = readTabProgramStatus({
            tabRootTerminalId,
            terminalIds: programTerminalIds,
            acknowledgedTime,
            now,
            lastHeardAt: latestSessions.reduce(
              (latest, session) =>
                Math.max(latest, session.lastOutputAt ?? 0, session.lastLivenessAt ?? 0),
              0
            ),
          });
          const statusInput = applyProgramStatus({
            hasDetectedActivity,
            isWatched,
            changed,
            ignoreVisualChange,
            now,
            effectiveChangedAt,
            acknowledgedTime,
            watchingSince: WATCHING_SINCE,
            hasOutputSinceUserInput: lastOutputAt > lastUserInputAt,
            wasNeedsAttention: latestSessions.some((session) => session.isNeedsAttention),
            wasPossiblyDone: latestSessions.some((session) => session.isPossiblyDone),
            wasLongInactive: latestSessions.some((session) => session.isLongInactive),
            inactivityMs: resolveInactivityThresholdMs(latestStore.sessions[tabRootTerminalId]?.inactivityThresholdMs),
            longInactivityMs: SCREENSHOT_LONG_INACTIVITY_MS,
          }, tabProgram);
          const {
            hasAcknowledgedCurrentOutput,
            idleStartedAt,
            staleStartedAt,
            brownStartedAt,
            changedForStatus: resolvedChangedForStatus,
            shouldKeepAttentionUntilFocus,
            shouldKeepBrownUntilInput,
            shouldKeepLongInactiveUntilInput,
            nextNeedsAttention,
            nextPossiblyDone,
            nextLongInactive,
          } = resolveTerminalScreenshotStatus(statusInput);
          const tabRootSession = latestStore.sessions[tabRootTerminalId];
          noteStatusHistory(tabRootTerminalId, {
            now,
            lastUserInputAt,
            inactive: nextNeedsAttention || nextPossiblyDone || nextLongInactive,
          });
          maybeNotifyForInaction({
            tabRootTerminalId,
            title: tabRootSession?.title ?? "Terminal",
            enabled: tabRootSession?.notifyOnInaction ?? false,
            pushEnabled: tabRootSession?.pushOnInaction ?? false,
            hasDetectedActivity,
            now,
            staleStartedAt,
            effectiveChangedAt: statusInput.effectiveChangedAt,
            hasAcknowledgedCurrentOutput,
            programNews:
              tabProgram === null
                ? undefined
                : tabProgram.state !== "working" && tabProgram.newsAt > 0
                  ? "news"
                  : "none",
          });
          maybeBounceDockForAttention({
            tabRootTerminalId,
            title: tabRootSession?.title ?? "Terminal",
            enabled: tabRootSession?.bounceOnAttention ?? false,
            wasNeedsAttention: latestSessions.some((session) => session.isNeedsAttention),
            nextNeedsAttention,
            isActiveTab,
            saidSo: tabProgram !== null,
          });
          const statusDotSemantic = getStatusDotSemantic({
            hasDetectedActivity,
            nextNeedsAttention,
            nextPossiblyDone,
            nextLongInactive,
          });
          const nextStatusSnapshot = [
            hasDetectedActivity ? "activity" : "idle",
            isActiveTab ? "active" : "background",
            resolvedChangedForStatus ? "changed" : "stable",
            hasAcknowledgedCurrentOutput ? "ack" : "unack",
            nextNeedsAttention ? "attention" : "no-attention",
            nextPossiblyDone ? "done" : "not-done",
            nextLongInactive ? "long-idle" : "not-long-idle",
            tabProgram ? `says-${tabProgram.state}` : "silent",
          ].join("|");
          const previousStatusSnapshot = previousStatusSnapshots.get(tabRootTerminalId) ?? null;
          const statusTransitioned = previousStatusSnapshot !== nextStatusSnapshot;
          const statusDebugDetails = {
            tabRootTerminalId,
            previousStatusSnapshot,
            nextStatusSnapshot,
            activeTabRootTerminalId,
            terminalIds,
            statusTerminalIds,
            statusDotSemantic,
            changed,
            changedForStatus: resolvedChangedForStatus,
            ignoreVisualChange,
            visualChangeIgnoredReason,
            focusVisualSuppressionUntil: activeFocusVisualSuppression?.until ?? null,
            resizeSuppressionUntil: activeResizeSuppression?.until ?? null,
            resizeSuppressionReason: activeResizeSuppression?.reason ?? null,
            resizeSuppressionTerminalId: activeResizeSuppression?.terminalId ?? null,
            hasDetectedActivity,
            isActiveTab,
            isWatched,
            lastUserInputAt,
            lastOutputAt,
            effectiveChangedAt,
            acknowledgedTime,
            idleStartedAt,
            staleStartedAt,
            brownStartedAt,
            exactChanged: visualChange.exactChanged,
            repeatingHashOscillation: visualChange.repeatingHashOscillation,
            hasThreeSamples: visualChange.hasThreeSamples,
            changedRows: visualChange.changedRows,
            changedChars: visualChange.changedChars,
            changedRowRatio: visualChange.changedRowRatio,
            changedCharRatio: visualChange.changedCharRatio,
            nextNeedsAttention,
            nextPossiblyDone,
            nextLongInactive,
            shouldKeepAttentionUntilFocus,
            shouldKeepBrownUntilInput,
            shouldKeepLongInactiveUntilInput,
            visualSampled: true,
            timestampOnlyStatus: false,
            backendKinds: [...new Set(latestSessions.map((session) => session.backendKind))],
            programState: tabProgram?.state ?? null,
            programKind: tabProgram?.kind ?? null,
            programApp: tabProgram?.app ?? null,
            programNewsAt: tabProgram?.newsAt ?? null,
          };
          if (ignoreVisualChange) {
            debugLog("status.monitor", "ignored focus-only visual change", statusDebugDetails);
            pushStatusDebug({
              terminalId: tabRootTerminalId,
              event: "visual-change-ignored",
              reason: visualChangeIgnoredReason,
              ...statusDebugDetails,
            });
          }
          if (statusTransitioned) {
            previousStatusSnapshots.set(tabRootTerminalId, nextStatusSnapshot);
            debugLog("status.monitor", "state transition", statusDebugDetails);
            pushStatusDebug({
              terminalId: tabRootTerminalId,
              event: "transition",
              ...statusDebugDetails,
            });
          }

          const lastArtifactTime = lastArtifactAt.get(tabRootTerminalId) ?? 0;
          const shouldWriteScreenshotArtifact = shouldWriteScreenshotDebugArtifact({
            isBaselineCapture,
            statusTransitioned,
            now,
            lastTabArtifactAt: lastArtifactTime,
            lastGlobalArtifactAt,
          });
          const shouldAttachScreenshotImages = shouldWriteScreenshotArtifact;
          const screenshotsWithOptionalImages = shouldAttachScreenshotImages
            ? attachScreenshotImages(screenshots, { maxImages: MAX_SCREENSHOT_IMAGE_CAPTURES_PER_SAMPLE })
            : screenshots;
          if (shouldWriteScreenshotArtifact) {
            lastArtifactAt.set(tabRootTerminalId, now);
            lastGlobalArtifactAt = now;
            void writeScreenshotDebugArtifacts({
              now,
              tabRootTerminalId,
              activeTabRootTerminalId,
              terminalIds,
              statusTerminalIds,
              screenshots: screenshotsWithOptionalImages,
              componentHashes,
              hash,
              previousHash,
              visualChange,
              changed,
              changedForStatus: resolvedChangedForStatus,
              ignoreVisualChange,
              visualChangeIgnoredReason,
              hasDetectedActivity,
              isActiveTab,
              lastUserInputAt,
              lastOutputAt,
              effectiveChangedAt,
              acknowledgedTime,
              idleStartedAt,
              staleStartedAt,
              brownStartedAt,
              nextNeedsAttention,
              nextPossiblyDone,
              nextLongInactive,
              shouldKeepAttentionUntilFocus,
              shouldKeepBrownUntilInput,
              sessions: latestSessions,
              previousStatusSnapshot,
              nextStatusSnapshot,
            }).catch((error) => {
              debugLog("status.monitor", "failed to write screenshot artifacts; inlining first screenshot", {
                error: error instanceof Error ? error.message : String(error),
                tabRootTerminalId,
                statusDotSemantic,
                nextStatusSnapshot,
                terminalIds,
                statusTerminalIds,
                hash,
                previousHash,
                changed,
                changedForStatus: resolvedChangedForStatus,
                ignoreVisualChange,
                visualChangeIgnoredReason: visualChangeIgnoredReason ?? null,
                exactChanged: visualChange.exactChanged,
                repeatingHashOscillation: visualChange.repeatingHashOscillation,
                changedRows: visualChange.changedRows,
                changedChars: visualChange.changedChars,
                firstComponentTerminalId: screenshots[0]?.terminalId ?? null,
                firstComponentImageDataUrl: screenshots[0]?.screenshot ?? null,
              });
            });
          }

          previousHashes.set(tabRootTerminalId, hash);
          previousComponents.set(
            tabRootTerminalId,
            screenshots.map(({ snapshot }) => snapshot)
          );
          recentHashes.set(tabRootTerminalId, [...recentTabHashes, hash].slice(-2));
          previousTabSignatures.set(tabRootTerminalId, tabSignature);
          lastChangedAt.set(tabRootTerminalId, changedAt);
          for (const terminalId of statusTerminalIds) {
            store.setDetectedActivity(terminalId, hasDetectedActivity);
            store.setNeedsAttention(terminalId, nextNeedsAttention);
            store.setPossiblyDone(terminalId, nextPossiblyDone);
            store.setLongInactive(terminalId, nextLongInactive);
          }
          pushScreenshotDebug({
            terminalId: tabRootTerminalId,
            hash,
            previousHash,
            imageDataUrl: screenshotsWithOptionalImages.length === 1
              ? screenshotsWithOptionalImages[0].screenshot
              : undefined,
            changed,
            changedForStatus: resolvedChangedForStatus,
            ignoreVisualChange,
            visualChangeIgnoredReason,
            exactChanged: visualChange.exactChanged,
            repeatingHashOscillation: visualChange.repeatingHashOscillation,
            hasThreeSamples: visualChange.hasThreeSamples,
            changedRows: visualChange.changedRows,
            changedChars: visualChange.changedChars,
            changedRowRatio: visualChange.changedRowRatio,
            changedCharRatio: visualChange.changedCharRatio,
            hasDetectedActivity,
            isNeedsAttention: nextNeedsAttention,
            isPossiblyDone: nextPossiblyDone,
            isLongInactive: nextLongInactive,
            componentTerminalIds: terminalIds,
            componentHashes,
            componentImageDataUrls: getCompleteComponentImageDataUrls(screenshotsWithOptionalImages),
          });
        }
      } finally {
        isSampling = false;
      }
    };

    const sampleAllTabs = async () => {
      const store = useTerminalStore.getState();
      const layouts = useLayoutStore.getState().layouts;
      const sessionIds = new Set(Object.keys(store.sessions));
      const activeTabRootTerminalId = getActiveTabRootTerminalId();
      const tabRootTerminalIds = getTabRootTerminalIds(layouts, sessionIds);

      for (const tabRootTerminalId of tabRootTerminalIds) {
        applyTimestampStatus({
          tabRootTerminalId,
          now: Date.now(),
          layouts,
          sessionIds,
          activeTabRootTerminalId,
          reason: "interval",
        });
      }

      for (const tabRootTerminalId of tabRootTerminalIds) {
        const statusTerminalIds = getTabStatusTerminalIds(layouts, tabRootTerminalId, sessionIds);
        const statusSessions = statusTerminalIds
          .map((terminalId) => store.sessions[terminalId])
          .filter((session): session is TerminalSession => session !== undefined);
        if (statusSessions.length > 0 && shouldUseTimestampOnlyStatus(statusSessions)) {
          previousHashes.delete(tabRootTerminalId);
          previousComponents.delete(tabRootTerminalId);
          recentHashes.delete(tabRootTerminalId);
          previousTabSignatures.delete(tabRootTerminalId);
        }
      }

      const selection = selectVisualSampleTabRootTerminalIds({
        tabRootTerminalIds,
        activeTabRootTerminalId,
        maxTabs: MAX_VISUAL_TABS_PER_SAMPLE,
        cursor: visualSampleCursor,
        canSample: (tabRootTerminalId) => {
          const terminalIds = getTabTerminalIds(layouts, tabRootTerminalId, sessionIds);
          const statusTerminalIds = getTabStatusTerminalIds(layouts, tabRootTerminalId, sessionIds);
          const statusSessions = statusTerminalIds
            .map((terminalId) => store.sessions[terminalId])
            .filter((session): session is TerminalSession => session !== undefined);
          return (
            terminalIds.length > 0
            && terminalIds.every((terminalId) => hasTerminalFrontend(terminalId))
            && !shouldUseTimestampOnlyStatus(statusSessions)
          );
        },
      });
      visualSampleCursor = selection.nextCursor;
      await sampleTabs(selection.selected);
    };

    const scheduleSample = (delayMs: number) => {
      const timeoutId = window.setTimeout(() => {
        scheduledSamples.delete(timeoutId);
        void sampleAllTabs();
      }, delayMs);
      scheduledSamples.add(timeoutId);
    };

    void sampleAllTabs();
    scheduleSample(500);
    scheduleSample(1500);
    let lastWindowResizeSuppressionLogAt = 0;
    const markWindowResizeSuppression = () => {
      const terminalIds = Object.keys(useTerminalStore.getState().sessions);
      markStatusResizeSuppression(terminalIds, "window-resize");
      const now = Date.now();
      if (now - lastWindowResizeSuppressionLogAt >= 1_000) {
        lastWindowResizeSuppressionLogAt = now;
        debugLog("status.monitor", "window resize suppression", {
          terminalCount: terminalIds.length,
        });
      }
    };
    window.addEventListener("resize", markWindowResizeSuppression);
    const prepareEnabledNotificationSound = () => {
      const hasEnabledNotification = Object.values(
        useTerminalStore.getState().sessions
      ).some((session) => session.notifyOnInaction);
      if (!hasEnabledNotification) {
        return;
      }
      prepareInactionNotificationSound();
      window.removeEventListener("pointerdown", prepareEnabledNotificationSound);
      window.removeEventListener("keydown", prepareEnabledNotificationSound);
    };
    window.addEventListener("pointerdown", prepareEnabledNotificationSound);
    window.addEventListener("keydown", prepareEnabledNotificationSound);
    acknowledgeTab(
      getActiveTabRootTerminalId(),
      new Set(Object.keys(useTerminalStore.getState().sessions)),
      Date.now(),
      "startup-active-tab"
    );

    let lastSessionSignature = Object.keys(useTerminalStore.getState().sessions).sort().join("|");
    const unsubscribeSessions = useTerminalStore.subscribe((state) => {
      const nextSignature = Object.keys(state.sessions).sort().join("|");
      if (nextSignature === lastSessionSignature) {
        return;
      }

      lastSessionSignature = nextSignature;
      pruneProgramStatus(new Set(Object.keys(state.sessions)));
      scheduleSample(0);
      scheduleSample(500);
    });
    // A program saying it has started, stopped or been blocked is the whole
    // point of asking it, and should not wait up to a sample interval to
    // show. Twice, because a sample already in flight swallows the first.
    const unsubscribeProgramStatus = onProgramStatusChange(() => {
      scheduleSample(0);
      scheduleSample(250);
    });
    const unsubscribeActiveTerminal = useTerminalStore.subscribe((state, previousState) => {
      if (state.activeTerminalId === previousState.activeTerminalId) {
        return;
      }

      const now = Date.now();
      acknowledgeTab(
        getActiveTabRootTerminalId(),
        new Set(Object.keys(state.sessions)),
        now,
        "active-terminal-changed"
      );
    });

    // Leaving the app and coming back to it are acknowledgements too, and
    // neither can wait for the next sample.
    //
    // Leaving: whatever the open tab showed up to this moment has been seen,
    // including output from the seconds since a sample last stamped it. Without
    // this a tab that finished just before its user switched away called them
    // back about it, and a glance shorter than the sample interval never
    // counted as a look at all.
    //
    // Returning: the open tab is in front of them again, so it stops asking
    // now rather than up to a sample later.
    const unsubscribeAppFocus = onAppFocusChange((focused) => {
      const tabRootTerminalId = getActiveTabRootTerminalId();
      if (!tabRootTerminalId) {
        return;
      }

      const now = Date.now();
      if (!focused) {
        acknowledgedAt.set(tabRootTerminalId, now);
        return;
      }
      acknowledgeTab(
        tabRootTerminalId,
        new Set(Object.keys(useTerminalStore.getState().sessions)),
        now,
        "app-focused"
      );
    });

    const intervalId = window.setInterval(() => {
      void sampleAllTabs();
    }, SCREENSHOT_INTERVAL_MS);

    return () => {
      isDisposed = true;
      unsubscribeSessions();
      unsubscribeActiveTerminal();
      unsubscribeAppFocus();
      unsubscribeProgramStatus();
      window.removeEventListener("resize", markWindowResizeSuppression);
      window.removeEventListener("pointerdown", prepareEnabledNotificationSound);
      window.removeEventListener("keydown", prepareEnabledNotificationSound);
      window.clearInterval(intervalId);
      for (const timeoutId of scheduledSamples) {
        window.clearTimeout(timeoutId);
      }
      scheduledSamples.clear();
    };
  }, []);
}
