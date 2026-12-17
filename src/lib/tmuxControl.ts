import type { LayoutNode } from "../types/layout";
import type { TreeNode } from "../types/project";
import type { TerminalSession } from "../types/terminal";
import { useLayoutStore } from "../stores/useLayoutStore";
import { useProjectStore } from "../stores/useProjectStore";
import { useTerminalStore } from "../stores/useTerminalStore";
import { useColorSchemeStore } from "../stores/useColorSchemeStore";
import { buildLayoutFromTmuxPanes, type TmuxPaneLayoutRecord } from "./tmuxLayout";
import {
  TMUX_CONTROL_END,
  TMUX_CONTROL_START,
  buildTmuxNewWindowCommand,
  buildTmuxPaneCaptureCommand,
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  buildTmuxPaneCursorCommand,
  buildReplicaPaneReplay,
  buildTmuxPaneSnapshotCommand,
  buildTmuxReplicaPaneStateCommand,
  buildTmuxWindowSnapshotCommand,
  computeCaptureRetryDelayMs,
  countMissingCaptureRows,
  encodeTmuxSendKeysHex,
  normalizeTmuxPasteBufferText,
  parseTmuxPaneSnapshot,
  parseTmuxReplicaPaneState,
  parseTmuxWindowSnapshot,
  quoteTmuxCommandArgument,
  resolveTmuxCaptureHistoryLines,
  type TmuxPaneSnapshot,
  type TmuxReplicaPaneState,
  type TmuxWindowSnapshot,
  unescapeTmuxOutput,
} from "./tmuxControlProtocol";
import {
  buildPreferredTmuxWindowOrder,
  reconcileTmuxWindowNodePlacements,
  resolveAdjacentTmuxWindowAfterClose,
} from "./tmuxWindowOrder";
import { createLeaf, findLayoutKeyForTerminal, findTerminalIds } from "./layoutUtils";
import {
  findDisconnectedTmuxWindowPlaceholder,
  findNodeByTerminalId,
  findProjectIdForTerminal,
  findProjectIdForNode,
  type DisconnectedTmuxWindowPlaceholderRef,
} from "./treeUtils";
import { closeTerminal, writeTerminal } from "./tauriCommands";
import {
  isPrimaryClient,
  isReplicaClient,
  performAction,
  registerActionHandler,
  setTerminalSnapshotSource,
} from "./replication";
import { noteControlModeStarted } from "./tmuxAttachWatchdog";
import {
  noteTmuxControlSessionHydrated,
  reconnectCommandForConnection,
  reconnectFocusAfterAttach,
} from "./tmuxReconnect";
import { carryOverTabSettings } from "./tabSettingsCarryOver";
import {
  buildControlStreamStalledNotice,
  buildInputHeldNotice,
  hasControlStreamStalled,
  isControlStreamQuiet,
  isShellRejectingControlCommand,
  shouldSendHeartbeat,
  TMUX_HEARTBEAT_IDLE_MS,
  TMUX_OWED_REPLY_WINDOW_MS,
} from "./tmuxControlStall";
import {
  classifyViewportChange,
  describeViewportChange,
  hashViewportLines,
  isBlankViewport,
  resolveViewportChange,
  screenChangePercent,
  stripViewportStyling,
} from "./viewportSignature";
import { recordActivitySample } from "./activityHistory";
import { notePendingEdit } from "./pendingEdits";
import { resolveInactivityChangePercent } from "./inactivityThreshold";
import { recordSessionEvent } from "./sessionRecorder";
import { debugLog, debugLogError, previewDebugText } from "./debugLog";
import {
  buildBackgroundColorReply,
  hasBackgroundColorQuery,
  stripBackgroundColorQuery,
  type ColourQueryAnswers,
} from "./backgroundColorQuery";
import {
  findAttentionMarkers,
  hasAttentionMarker,
  noteAttentionRequested,
} from "./attentionMarker";
import { applyProgramStatusSnapshot, noteProgramOutput } from "./programStatus";
import type { ClosedTab, ClosedTabSettings, ClosedTmuxTab } from "./closedTabs";
import {
  expiredClosedTabs,
  forgetClosedTab,
  isClosedLocalTab,
  isClosedTmuxTab,
  pickClosedTabSettings,
  hiddenWindowIdsForConnection,
  rememberClosedTab,
  peekMostRecentlyClosedTmux,
} from "./closedTabs";
import {
  disposeTerminalInstance,
  ensureTerminalFrontend,
  ensureTerminalOutputChannel,
  focusTerminalInstance,
  getTerminalCellSize,
  getTerminalViewportSize,
  queueTerminalOutput,
  syncTerminalFrontendSize,
} from "../hooks/useTerminalBridge";
import {
  computeTmuxWindowSizeFromPaneViewport,
  isUsableTmuxWindowSize,
} from "./tmuxSizing";
import {
  resolveRecoveredTmuxSessionPlacement,
  resolveTmuxWindowPlacementFromPlaceholder,
} from "./tmuxSessionPlacement";
import {
  markStatusResizeSuppression,
  STATUS_RESIZE_SUPPRESSION_MS,
} from "./statusResizeSuppression";
import { registerRendererPageStatsSource } from "./rendererHeartbeat";

interface PendingCommand {
  command: string;
  /** When it was written, so an unanswered queue can be recognised. */
  sentAt: number;
  resolve: (lines: string[]) => void;
  reject: (error: Error) => void;
  // Runs synchronously as the reply block closes, before the awaiting
  // continuation resumes. tmux control mode is one ordered stream, so this is
  // the only point where a caller can sample pane state that is guaranteed to
  // describe exactly what the reply describes — by the time an `await`
  // resumes, later %output in the same chunk has already been applied.
  onSettle?: (lines: string[]) => void;
}

class TmuxCommandResponseError extends Error {}

interface CommandCapture {
  pending: PendingCommand | null;
  lines: string[];
}

interface PendingTmuxCloseCleanup {
  key: string;
  command: string;
  kind: "window" | "pane";
  targetId: string;
  windowId: string;
  paneIds: string[];
  attempts: number;
  retryTimerIds: Set<number>;
  /** Run once the server has agreed the target is gone. */
  onConfirmed?: () => void;
}

interface PendingNewWindowAnchor {
  token: string;
  anchorWindowId: string;
}

interface TmuxWindowState {
  windowId: string;
  terminalId: string;
  nodeId: string;
  title: string;
  flags: string;
  connectionKey?: string;
  activePaneId: string | null;
}

interface TmuxPaneState {
  paneId: string;
  windowId: string;
  terminalId: string;
  left: number;
  top: number;
  width: number;
  height: number;
  isActive: boolean;
  cwd?: string;
  cursorX: number;
  cursorY: number;
  // tmux %output notifications carry bytes only; they do not include the
  // resulting cursor position. Once pane output arrives, the cached
  // #{cursor_x}/#{cursor_y} values from the last pane snapshot are unsafe for
  // capture replays until we refresh them explicitly.
  cursorStaleSinceOutput: boolean;
  // Authoritative tmux pane mode from #{alternate_on} and live output. This is
  // the pane's server-side state, not necessarily what our local xterm is
  // currently displaying: hidden pane output is intentionally dropped instead
  // of being written into parked frontends.
  alternateOn: boolean;
  // Last alternate-screen state we know we synchronized into the local xterm.
  // Keep this separate from alternateOn so normal-buffer replays do not send
  // ESC[?1049l unless the local xterm actually needs to leave the alternate
  // buffer. xterm treats that sequence as a buffer restore, and sending it
  // unconditionally while already in the normal buffer can disturb scrollback.
  displayedAlternateOn: boolean;
  historySize: number;
  initialContentCaptured: boolean;
  lastHistoryCaptureSize: number;
  lastHistoryRefreshAt: number;
  lastHistoryRefreshDeferredLogAt: number;
  historyCaptureInFlight: boolean;
  historyRefreshRetryTimer: number | null;
  historyRefreshRetryDeadline: number;
  historyRefreshRetryAttempts: number;
  visibleRedrawTimer: number | null;
  // Why the repair waiting on that timer was asked for, so that something
  // which has to put the repair off can ask for the same one again.
  visibleRedrawReason: string | null;
  visibleRedrawRaceCount: number;
  // When the currently pending repair was first asked for. The quiet-output
  // wait is measured against this so a pane that never goes quiet still gets
  // repaired instead of deferring forever.
  visibleRedrawRequestedAt: number;
  backgroundViewportRefreshTimer: number | null;
  backgroundViewportRefreshInFlight: boolean;
  // Wall-clock time of the last tmux %output chunk for this pane. Visible
  // replay repairs wait for a quiet period so they do not fight fast TUI
  // redraw loops that are still moving the cursor.
  lastTmuxOutputAt: number;
  /** Hash of the last trustworthy capture, for spotting a repaint that changed nothing. */
  viewportSignature: string | null;
  /** That capture's lines, so a wake can say what changed rather than that something did. */
  viewportLines: readonly string[] | null;
  /**
   * Where this tab's activity clock stood before output nobody has seen yet.
   *
   * Set when a hidden pane produces output and cleared once a capture says
   * whether the screen actually changed. Restoring it is how a tab that was
   * woken by a no-op repaint goes back to being done.
   */
  outputActivityRevertPoint: number | null;
  /** When this sample was first asked for, so it cannot be deferred forever. */
  backgroundViewportRefreshFirstRequestedAt: number | null;
  /** When this pane last reported a wake, so a busy one cannot flood the log. */
  lastWokeLogAt: number;
  // While tmux and xterm are being resized/replayed, cursor-relative live
  // output can be interpreted against the old local grid. A short barrier lets
  // the authoritative capture win instead of layering those transient frames
  // onto a half-resized terminal.
  layoutRedrawBarrierUntil: number;
  layoutRedrawBarrierReason: string | null;
  layoutRedrawSuppressedChunks: number;
  layoutRedrawSuppressedBytes: number;
  layoutRedrawSuppressionLastLoggedAt: number;
  missedOutputSinceHistoryCapture: boolean;
  contentClearGeneration: number;
  outputGeneration: number;
  inputGeneration: number;
  alternateGeneration: number;
}

export type TmuxPasteProgressPhase = "preparing" | "buffering" | "pasting";

export interface TmuxPasteProgress {
  phase: TmuxPasteProgressPhase;
  completedChunks: number;
  totalChunks: number;
  totalBytes: number;
}

interface TmuxPasteOptions {
  onProgress?: (progress: TmuxPasteProgress) => void;
  /** Stop waiting on tmux and give the pane back; whatever was sent stays sent. */
  signal?: AbortSignal;
}

export class TmuxPasteCancelledError extends Error {
  constructor() {
    super("paste cancelled");
    this.name = "TmuxPasteCancelledError";
  }
}

/**
 * Send a command and wait for its reply, or for the cancellation, whichever
 * comes first. Nothing is sent once the paste has been cancelled.
 *
 * Cancelling does not take a sent command back out of the queue. It has been
 * written, tmux will answer it, and that answer has to be matched to it rather
 * than to whatever is queued next.
 */
function sendCommandUnlessCancelled(
  session: TmuxControlSession,
  command: string,
  signal: AbortSignal | undefined
): Promise<string[]> {
  if (!signal) {
    return sendCommand(session, command);
  }
  if (signal.aborted) {
    return Promise.reject(new TmuxPasteCancelledError());
  }
  const reply = sendCommand(session, command);
  return new Promise<string[]>((resolve, reject) => {
    const onAbort = () => {
      void reply.catch(() => {});
      reject(new TmuxPasteCancelledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    reply.then(
      (lines) => {
        signal.removeEventListener("abort", onAbort);
        resolve(lines);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

interface WindowProjectionResult {
  changedPaneIds: Set<string>;
  layoutNeedsSettlement: boolean;
  paneIdsNeedingInitialContent: string[];
}

interface TmuxControlSession {
  id: string;
  transportTerminalId: string;
  projectId: string;
  transportProjectId: string;
  transportNodeId: string;
  parentNodeId: string;
  transportParentNodeId: string;
  transportTitle: string;
  transportNotes: string;
  transportMetadataAdopted: boolean;
  controlModeActive: boolean;
  /** When the far end stopped speaking control mode, or null while it is. */
  controlStreamStalledSince: number | null;
  /** When the last byte of any kind arrived from the far end. */
  lastControlTrafficAt: number;
  /** Panes already told their typing is being held, this quiet spell. */
  inputHeldPaneIds: Set<string>;
  /** Windows being reopened right now, whose tombstone is still on disk. */
  reopeningWindowIds: Set<string>;
  /** Reply blocks to swallow before matching pending commands. See transportUnmatchedBlocksOwed. */
  unmatchedBlocksOwed: number;
  /**
   * When to write off unclaimed reply blocks, or 0 for never.
   *
   * A debt only makes sense while the answers are still coming. If the far end
   * died instead, they never will, and a debt left standing would swallow the
   * first good replies after it -- which starves a command, which trips the
   * stall detector sixty seconds later, which owes more. Backlogs arrive all
   * at once, so a short window covers them and bounds that.
   */
  unmatchedBlocksOwedUntil: number;
  /**
   * Which colour questions the server answers itself, once a window snapshot
   * has said what the server is; null until then.
   */
  colourQueryAnswers: ColourQueryAnswers | null;
  lineBuffer: string;
  pendingCommands: PendingCommand[];
  currentCommand: CommandCapture | null;
  windows: Map<string, TmuxWindowState>;
  panes: Map<string, TmuxPaneState>;
  windowOrder: string[];
  refreshTimer: number | null;
  pendingWindowRefreshes: Set<string>;
  fullRefreshPending: boolean;
  hydrationPromise: Promise<void> | null;
  bootstrapRefreshTimer: number | null;
  pendingNewWindowAnchors: PendingNewWindowAnchor[];
  pendingNewWindowActivations: Map<string, string>;
  windowSizes: Map<string, string>;
  clientSize: string | null;
  clientResizeLayoutSuppressionWindowId: string | null;
  clientResizeLayoutSuppressionUntil: number;
  clientResizeLayoutSuppressedCount: number;
  pendingWindowRedraws: Set<string>;
  userPaneResizeLocks: Map<string, number>;
  gridOverflowCorrections: Map<string, { size: string; count: number; windowStartedAt: number }>;
  outputLogCount: number;
  outputLogSuppressed: boolean;
  transportLogCount: number;
  transportLogSuppressed: boolean;
  transportSummaryChunks: number;
  transportSummaryBytes: number;
  transportSummaryPassthroughBytes: number;
  transportSummaryLastLoggedAt: number;
  needsBootstrapRefresh: boolean;
  pendingPaneOutput: Map<string, string[]>;
  pendingInitialPaneCaptures: string[];
  initialPaneCaptureTimer: number | null;
  initialPaneCaptureActive: boolean;
  paneOutputActivitySuppressionUntil: Map<string, number>;
  suppressedPaneOutputActivitySummaries: Map<string, SuppressedPaneOutputActivitySummary>;
  optimisticallyClosedWindowIds: Set<string>;
  optimisticallyClosedPaneIds: Set<string>;
  pendingCloseCleanups: Map<string, PendingTmuxCloseCleanup>;
}

interface SuppressedPaneOutputActivitySummary {
  chunks: number;
  bytes: number;
  firstPreview: string;
  lastPreview: string;
  lastLoggedAt: number;
}

interface TmuxRuntimeState {
  controlSessions: Map<string, TmuxControlSession>;
  paneTerminalToSessionId: Map<string, string>;
  windowTerminalToSessionId: Map<string, string>;
  transportTerminalToSessionId: Map<string, string>;
  transportRawCarry: Map<string, string>;
}

export type TmuxTransportOutputRouter = (terminalId: string, data: string) => string;

declare global {
  // eslint-disable-next-line no-var
  var __dispatcherTmuxRuntimeState: TmuxRuntimeState | undefined;
  // eslint-disable-next-line no-var
  var __dispatcherTmuxTransportOutputRouter: TmuxTransportOutputRouter | undefined;
}

function generateId(): string {
  return crypto.randomUUID();
}

function getTmuxRuntimeState(): TmuxRuntimeState {
  if (globalThis.__dispatcherTmuxRuntimeState) {
    debugLog("tmux.runtime", "reuse", {
      controlSessions: globalThis.__dispatcherTmuxRuntimeState.controlSessions.size,
      paneBindings: globalThis.__dispatcherTmuxRuntimeState.paneTerminalToSessionId.size,
      windowBindings: globalThis.__dispatcherTmuxRuntimeState.windowTerminalToSessionId.size,
      transportBindings: globalThis.__dispatcherTmuxRuntimeState.transportTerminalToSessionId.size,
    });
    return globalThis.__dispatcherTmuxRuntimeState;
  }

  const created: TmuxRuntimeState = {
    controlSessions: new Map<string, TmuxControlSession>(),
    paneTerminalToSessionId: new Map<string, string>(),
    windowTerminalToSessionId: new Map<string, string>(),
    transportTerminalToSessionId: new Map<string, string>(),
    transportRawCarry: new Map<string, string>(),
  };
  globalThis.__dispatcherTmuxRuntimeState = created;
  debugLog("tmux.runtime", "initialize", {
    controlSessions: 0,
    paneBindings: 0,
    windowBindings: 0,
    transportBindings: 0,
  });
  return created;
}

const tmuxRuntime = getTmuxRuntimeState();
const controlSessions = tmuxRuntime.controlSessions;
const paneTerminalToSessionId = tmuxRuntime.paneTerminalToSessionId;
const windowTerminalToSessionId = tmuxRuntime.windowTerminalToSessionId;
const transportTerminalToSessionId = tmuxRuntime.transportTerminalToSessionId;

registerRendererPageStatsSource("tmux", () => {
  let panes = 0;
  let pendingCommands = 0;
  let lineBufferChars = 0;
  let pendingPaneOutputChars = 0;
  let viewportLines = 0;
  for (const session of controlSessions.values()) {
    panes += session.panes.size;
    pendingCommands += session.pendingCommands.length;
    lineBufferChars += session.lineBuffer.length;
    for (const chunks of session.pendingPaneOutput.values()) {
      for (const chunk of chunks) {
        pendingPaneOutputChars += chunk.length;
      }
    }
    for (const pane of session.panes.values()) {
      viewportLines += pane.viewportLines?.length ?? 0;
    }
  }
  return {
    sessions: controlSessions.size,
    panes,
    pendingCommands,
    lineBufferChars,
    pendingPaneOutputChars,
    viewportLines,
  };
});
/**
 * Reply blocks a transport owes that no command is waiting for.
 *
 * The resume nudge is written straight to the PTY rather than through
 * `sendCommand`, because at that moment there is no session to queue it on.
 * tmux still answers it with a `%begin`/`%end` block, and if a session appears
 * in the meantime that block is handed to the first real command in the
 * queue — every reply after it is then off by one. That is not a subtle
 * failure: a `display-message` for a live window came back with the previous
 * command's empty output, was read as "the window is gone", and the tab was
 * deleted.
 */
const transportUnmatchedBlocksOwed = new Map<string, number>();

/** Claim the blocks a transport owes, so exactly one session swallows them. */
function takeUnmatchedBlocksOwed(transportTerminalId: string): number {
  const owed = transportUnmatchedBlocksOwed.get(transportTerminalId) ?? 0;
  transportUnmatchedBlocksOwed.delete(transportTerminalId);
  return owed;
}

const transportRawCarry = tmuxRuntime.transportRawCarry;
const TMUX_OUTPUT_LOG_LIMIT = 25;

/**
 * How long a pane must have been silent for its next output to count as a
 * tab waking up, rather than as part of ongoing work.
 *
 * Deliberately short. A minute was too long to see the complaint that matters:
 * a tab that goes green every twenty seconds never clears the bar, so the log
 * stayed silent about the very thing being asked about.
 */
const TMUX_WOKE_AFTER_QUIET_MS = 10_000;

/** Least time between two wake reports for one pane, so a busy pane cannot flood. */
const TMUX_WOKE_LOG_INTERVAL_MS = 20_000;
const TMUX_TRANSPORT_LOG_LIMIT = 25;
const TMUX_TRANSPORT_SUMMARY_INTERVAL_MS = 5_000;
const TMUX_BOOTSTRAP_FALLBACK_DELAY_MS = 100;
const TMUX_USER_PANE_RESIZE_LOCK_MS = 4_000;
/**
 * How long a reattach's own repaint keeps arriving.
 *
 * Reconnecting re-captures every pane, one after another, so the bytes it
 * causes are spread over the whole queue rather than landing at once. At one
 * reload the first arrived a second in and another eleven seconds later, with
 * twenty-odd panes to get through. The ordinary five-second window covers the
 * first and not the rest.
 *
 * Long enough for the queue to drain, and nothing is lost if a program really
 * does speak inside it: the tab holds its previous reading and the next thing
 * it says counts as normal.
 */
const TMUX_REATTACH_SUPPRESSION_MS = 30_000;

const TMUX_INITIAL_CAPTURE_BACKGROUND_DELAY_MS = 250;
const TMUX_INITIAL_CAPTURE_RETRY_DELAY_MS = 50;
const TMUX_INITIAL_CAPTURE_MAX_RACE_RETRIES = 3;
// How far back a replica's snapshot of a tmux pane reaches. The byte limit
// the replica sets usually binds first; this only stops tmux formatting
// thousands of lines that would be thrown away.
const TMUX_REPLICA_HISTORY_LINES = 5_000;
const TMUX_PENDING_PANE_OUTPUT_MAX_CHUNKS = 512;
const TMUX_PENDING_PANE_OUTPUT_MAX_CHARS = 2_000_000;
const TMUX_CLIENT_RESIZE_LAYOUT_SUPPRESSION_MS = 1_000;
const TMUX_PANE_OUTPUT_ACTIVITY_SUPPRESSION_MS = 2_000;
const TMUX_SUPPRESSED_ACTIVITY_SUMMARY_INTERVAL_MS = 5_000;
const TMUX_HISTORY_REFRESH_COOLDOWN_MS = 30_000;
const TMUX_HISTORY_REFRESH_DEFER_LOG_INTERVAL_MS = 10_000;
// How much further output may push a scheduled history refresh back. Waiting
// for a quiet moment avoids racing the capture, but a pane that never goes
// quiet -- an agent with a spinner, a build log -- would otherwise never get
// its scrollback back, leaving a tab that cannot be scrolled up at all.
const TMUX_HISTORY_REFRESH_MAX_OUTPUT_DEFER_MS = 3_000;
const TMUX_VISIBLE_REDRAW_SETTLE_MS = 180;
const TMUX_VISIBLE_REDRAW_RETRY_MS = 300;
const TMUX_VISIBLE_REDRAW_QUIET_MS = 1_200;
// Longest a pending repair will hold out for a quiet pane before redrawing
// over live output anyway.
const TMUX_VISIBLE_REDRAW_QUIET_DEADLINE_MS = 5_000;
const TMUX_VISIBLE_REDRAW_RETRY_MAX_MS = 3_000;
/**
 * Consecutive races after which a repair paints anyway.
 *
 * Discarding a capture that output overtook is right once or twice: the frame
 * it describes is already behind, and the bytes that overtook it are on their
 * way to the same screen. It stops being right when it never ends. A pane
 * running a spinner writes every hundred milliseconds or so, which is faster
 * than the capture round trip, so the check can refuse every attempt for as
 * long as the pane stays busy -- and the frame it is refusing to repair is a
 * corrupted one, because a repair is only ever scheduled when something has
 * already gone wrong with it.
 *
 * The same reasoning the quiet deadline already makes: a frame a few hundred
 * milliseconds stale but whole beats a current one with a duplicated line in
 * it, and the next write brings it up to date regardless.
 */
const TMUX_VISIBLE_REDRAW_RACE_LIMIT = 4;

/** Whether a raced capture should be painted rather than dropped again. */
export function shouldPaintRacedVisibleRedraw(
  raceCount: number,
  limit: number = TMUX_VISIBLE_REDRAW_RACE_LIMIT
): boolean {
  return raceCount >= limit;
}
const TMUX_BACKGROUND_VIEWPORT_REFRESH_DEBOUNCE_MS = 350;
/**
 * Longest a background sample can be put off by more output arriving.
 *
 * The debounce is reset by every chunk, which is fine for a pane that pauses
 * and starves the sample completely for one that does not: a pane emitting
 * 28KB every five seconds went a whole day on eleven samples. That matters
 * because the sample is what decides whether the output meant anything -- and
 * until it runs, the activity timestamp it would have reverted stands, so the
 * tab reads as busy for as long as it keeps talking.
 *
 * Waiting for a gap is an optimisation, not a precondition, exactly as it is
 * for the visible repair below.
 */
const TMUX_BACKGROUND_VIEWPORT_REFRESH_MAX_DEFER_MS = 5_000;

/** How long to wait, given how long this sample has already been put off. */
export function resolveBackgroundRefreshDelayMs(args: {
  requestedDelayMs: number;
  waitedMs: number;
  maxDeferMs?: number;
}): number {
  const remaining = (args.maxDeferMs ?? TMUX_BACKGROUND_VIEWPORT_REFRESH_MAX_DEFER_MS)
    - args.waitedMs;
  return Math.max(0, Math.min(args.requestedDelayMs, remaining));
}
const TMUX_BACKGROUND_VIEWPORT_REFRESH_RETRY_MS = 1_000;
/**
 * How long a hidden pane's sample waits after the user types into the same
 * connection.
 *
 * Keystrokes and samples share one control connection, answered strictly in
 * order, so every sample sent while someone is typing is a reply each
 * keystroke waits behind -- a capture and a cursor query apiece. Three busy
 * hidden tabs sampling every few seconds put a median of six commands ahead of
 * each keystroke, and typing echoed most of a second late.
 */
const TMUX_BACKGROUND_REFRESH_TYPING_HOLD_MS = 1_500;
/** How soon a sample held back for another one in flight looks again. */
const TMUX_BACKGROUND_REFRESH_YIELD_RETRY_MS = 250;
/** When each connection was last typed or pasted into. */
const lastSessionInputAt = new WeakMap<TmuxControlSession, number>();
/** Hidden-pane samples out on each connection right now. */
const backgroundRefreshesInFlight = new WeakMap<TmuxControlSession, number>();
const TMUX_LAYOUT_REDRAW_BARRIER_MS = 1_500;
const TMUX_LAYOUT_REDRAW_SUPPRESSION_SUMMARY_INTERVAL_MS = 1_000;
const TMUX_PASTE_BUFFER_CHUNK_SIZE = 8_000;
const TMUX_CLOSE_CLEANUP_RETRY_DELAYS_MS = [0, 1_000, 5_000, 15_000, 45_000] as const;
let tmuxPasteBufferSequence = 0;
const TMUX_CONTROL_LINE_PREFIXES = [
  "%begin",
  "%client-",
  "%end",
  "%error",
  "%exit",
  "%extended-output",
  "%layout-change",
  "%output",
  "%pane-",
  "%session",
  "%sessions-",
  "%unlinked-window-",
  "%window-",
] as const;
const TMUX_CONTROL_LINE_PATTERN =
  /(?:^|[\r\n])(%(?:begin|client-|end|error|exit|extended-output|layout-change|output|pane-|session|sessions-|unlinked-window-|window-)(?:\s|$))/;

function ensureInitialPaneCaptureState(session: TmuxControlSession) {
  session.pendingInitialPaneCaptures ??= [];
  session.initialPaneCaptureTimer ??= null;
  session.initialPaneCaptureActive ??= false;
}

function ensurePaneHistoryCaptureState(pane: TmuxPaneState) {
  pane.lastHistoryCaptureSize ??= 0;
  pane.lastHistoryRefreshAt ??= 0;
  pane.lastHistoryRefreshDeferredLogAt ??= 0;
  pane.historyCaptureInFlight ??= false;
  pane.historyRefreshRetryTimer ??= null;
  pane.historyRefreshRetryDeadline ??= 0;
  pane.historyRefreshRetryAttempts ??= 0;
  pane.visibleRedrawTimer ??= null;
  pane.visibleRedrawReason ??= null;
  pane.visibleRedrawRaceCount ??= 0;
  pane.visibleRedrawRequestedAt ??= 0;
  pane.backgroundViewportRefreshTimer ??= null;
  pane.backgroundViewportRefreshInFlight ??= false;
  pane.lastTmuxOutputAt ??= 0;
  pane.viewportSignature ??= null;
  pane.viewportLines ??= null;
  pane.outputActivityRevertPoint ??= null;
  pane.backgroundViewportRefreshFirstRequestedAt ??= null;
  pane.lastWokeLogAt ??= 0;
  pane.layoutRedrawBarrierUntil ??= 0;
  pane.layoutRedrawBarrierReason ??= null;
  pane.layoutRedrawSuppressedChunks ??= 0;
  pane.layoutRedrawSuppressedBytes ??= 0;
  pane.layoutRedrawSuppressionLastLoggedAt ??= 0;
  pane.missedOutputSinceHistoryCapture ??= false;
  pane.contentClearGeneration ??= 0;
  pane.outputGeneration ??= 0;
  pane.inputGeneration ??= 0;
  pane.alternateGeneration ??= 0;
  pane.cursorStaleSinceOutput ??= false;
  pane.displayedAlternateOn ??= false;
}

function ensurePaneOutputActivitySuppressionState(session: TmuxControlSession) {
  session.paneOutputActivitySuppressionUntil ??= new Map();
  session.suppressedPaneOutputActivitySummaries ??= new Map();
}

function ensureTransportLogState(session: TmuxControlSession) {
  session.transportLogCount ??= 0;
  session.transportLogSuppressed ??= false;
  session.transportSummaryChunks ??= 0;
  session.transportSummaryBytes ??= 0;
  session.transportSummaryPassthroughBytes ??= 0;
  session.transportSummaryLastLoggedAt ??= 0;
}

function ensureTmuxClientSizeState(session: TmuxControlSession) {
  session.clientSize ??= null;
  session.clientResizeLayoutSuppressionWindowId ??= null;
  session.clientResizeLayoutSuppressionUntil ??= 0;
  session.clientResizeLayoutSuppressedCount ??= 0;
  session.gridOverflowCorrections ??= new Map();
}

function ensureOptimisticCloseState(session: TmuxControlSession) {
  session.optimisticallyClosedWindowIds ??= new Set();
  session.optimisticallyClosedPaneIds ??= new Set();
  session.pendingCloseCleanups ??= new Map();
}

function suppressPaneOutputActivity(
  session: TmuxControlSession,
  paneId: string,
  reason: string,
  durationMs: number = TMUX_PANE_OUTPUT_ACTIVITY_SUPPRESSION_MS
) {
  ensurePaneOutputActivitySuppressionState(session);
  const now = Date.now();
  const expiresAt = now + Math.max(0, durationMs);
  const previousExpiresAt = session.paneOutputActivitySuppressionUntil.get(paneId) ?? 0;
  session.paneOutputActivitySuppressionUntil.set(
    paneId,
    Math.max(previousExpiresAt, expiresAt)
  );
  debugLog("tmux.activity", "suppress pane output activity", {
    sessionId: session.id,
    paneId,
    reason,
    durationMs,
    expiresAt,
  });
}

function suppressWindowOutputActivity(
  session: TmuxControlSession,
  windowId: string,
  reason: string,
  durationMs?: number
) {
  for (const pane of session.panes.values()) {
    if (pane.windowId === windowId) {
      suppressPaneOutputActivity(session, pane.paneId, reason, durationMs);
    }
  }
}

function suppressSessionOutputActivity(
  session: TmuxControlSession,
  reason: string,
  durationMs?: number
) {
  for (const pane of session.panes.values()) {
    suppressPaneOutputActivity(session, pane.paneId, reason, durationMs);
  }
}

function getTmuxSessionStatusTerminalIds(session: TmuxControlSession): string[] {
  return [
    ...[...session.windows.values()].map((windowState) => windowState.terminalId),
    ...[...session.panes.values()].map((pane) => pane.terminalId),
  ];
}

function shouldRecordPaneOutputActivity(session: TmuxControlSession, paneId: string): boolean {
  ensurePaneOutputActivitySuppressionState(session);
  const expiresAt = session.paneOutputActivitySuppressionUntil.get(paneId) ?? 0;
  if (expiresAt <= 0) {
    return true;
  }

  const now = Date.now();
  if (now <= expiresAt) {
    return false;
  }

  session.paneOutputActivitySuppressionUntil.delete(paneId);
  return true;
}

function recordSuppressedPaneOutputActivity(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  value: string
) {
  ensurePaneOutputActivitySuppressionState(session);

  const now = Date.now();
  const preview = previewDebugText(value, 120);
  let summary = session.suppressedPaneOutputActivitySummaries.get(pane.paneId);
  if (!summary) {
    summary = {
      chunks: 0,
      bytes: 0,
      firstPreview: preview,
      lastPreview: preview,
      lastLoggedAt: now,
    };
    session.suppressedPaneOutputActivitySummaries.set(pane.paneId, summary);
  }

  if (summary.chunks === 0) {
    summary.firstPreview = preview;
  }
  summary.chunks += 1;
  summary.bytes += value.length;
  summary.lastPreview = preview;

  if (now - summary.lastLoggedAt < TMUX_SUPPRESSED_ACTIVITY_SUMMARY_INTERVAL_MS) {
    return;
  }

  debugLog("tmux.activity", "suppressed output activity summary", {
    sessionId: session.id,
    paneId: pane.paneId,
    terminalId: pane.terminalId,
    chunks: summary.chunks,
    bytes: summary.bytes,
    intervalMs: now - summary.lastLoggedAt,
    firstPreview: summary.firstPreview,
    lastPreview: summary.lastPreview,
  });

  summary.chunks = 0;
  summary.bytes = 0;
  summary.firstPreview = "";
  summary.lastPreview = preview;
  summary.lastLoggedAt = now;
}

function markTmuxClientSize(session: TmuxControlSession, nextSize: string) {
  ensureTmuxClientSizeState(session);
  session.clientSize = nextSize;
  for (const windowState of session.windows.values()) {
    session.windowSizes.set(windowState.windowId, nextSize);
  }
}

function beginTmuxClientResizeLayoutSuppression(
  session: TmuxControlSession,
  targetWindowId: string
) {
  ensureTmuxClientSizeState(session);
  session.clientResizeLayoutSuppressionWindowId = targetWindowId;
  session.clientResizeLayoutSuppressionUntil = Date.now() + TMUX_CLIENT_RESIZE_LAYOUT_SUPPRESSION_MS;
  session.clientResizeLayoutSuppressedCount = 0;
}

function shouldSuppressTmuxLayoutChange(
  session: TmuxControlSession,
  windowId: string
): boolean {
  ensureTmuxClientSizeState(session);
  const targetWindowId = session.clientResizeLayoutSuppressionWindowId;
  if (!targetWindowId) {
    return false;
  }

  if (Date.now() > session.clientResizeLayoutSuppressionUntil) {
    session.clientResizeLayoutSuppressionWindowId = null;
    session.clientResizeLayoutSuppressionUntil = 0;
    session.clientResizeLayoutSuppressedCount = 0;
    return false;
  }

  if (windowId === targetWindowId || !session.windows.has(windowId)) {
    return false;
  }

  session.clientResizeLayoutSuppressedCount += 1;
  if (
    session.clientResizeLayoutSuppressedCount <= 3
    || session.clientResizeLayoutSuppressedCount === 10
  ) {
    debugLog("tmux.refresh", "suppress background layout change during client resize", {
      sessionId: session.id,
      windowId,
      targetWindowId,
      suppressedCount: session.clientResizeLayoutSuppressedCount,
    });
  }
  return true;
}

function maybeLogTmuxTransportSummary(
  session: TmuxControlSession,
  terminalId: string,
  remainingCarryLength?: number
) {
  ensureTransportLogState(session);
  if (!session.transportLogSuppressed) {
    return;
  }

  const now = Date.now();
  if (session.transportSummaryLastLoggedAt <= 0) {
    session.transportSummaryLastLoggedAt = now;
    return;
  }
  if (now - session.transportSummaryLastLoggedAt < TMUX_TRANSPORT_SUMMARY_INTERVAL_MS) {
    return;
  }

  debugLog("tmux.transport", "chunk summary", {
    sessionId: session.id,
    terminalId,
    chunks: session.transportSummaryChunks,
    bytes: session.transportSummaryBytes,
    passthroughBytes: session.transportSummaryPassthroughBytes,
    remainingCarryLength: remainingCarryLength ?? null,
    intervalMs: now - session.transportSummaryLastLoggedAt,
  });
  session.transportSummaryChunks = 0;
  session.transportSummaryBytes = 0;
  session.transportSummaryPassthroughBytes = 0;
  session.transportSummaryLastLoggedAt = now;
}

function debugTmuxTransportChunk(
  session: TmuxControlSession,
  terminalId: string,
  data: string,
  carryLength: number,
  existingSessionId: string | null
) {
  ensureTransportLogState(session);
  session.transportSummaryChunks += 1;
  session.transportSummaryBytes += data.length;

  if (session.transportLogCount < TMUX_TRANSPORT_LOG_LIMIT) {
    session.transportLogCount += 1;
    debugLog("tmux.transport", "chunk", {
      terminalId,
      existingSessionId,
      carryLength,
      bytes: data.length,
      preview: previewDebugText(data, 200),
    });
    return;
  }

  if (!session.transportLogSuppressed) {
    session.transportLogSuppressed = true;
    session.transportSummaryChunks = 0;
    session.transportSummaryBytes = 0;
    session.transportSummaryPassthroughBytes = 0;
    session.transportSummaryLastLoggedAt = Date.now();
    debugLog("tmux.transport", "chunk logging suppressed", {
      sessionId: session.id,
      terminalId,
      limit: TMUX_TRANSPORT_LOG_LIMIT,
      summaryIntervalMs: TMUX_TRANSPORT_SUMMARY_INTERVAL_MS,
    });
    return;
  }

  maybeLogTmuxTransportSummary(session, terminalId);
}

function recordTmuxTransportComplete(
  session: TmuxControlSession,
  terminalId: string,
  passthroughBytes: number,
  remainingCarryLength: number
) {
  ensureTransportLogState(session);
  session.transportSummaryPassthroughBytes += passthroughBytes;
  maybeLogTmuxTransportSummary(session, terminalId, remainingCarryLength);
}

function isGenericDispatcherTitle(title: string): boolean {
  return title === "Shell" || /^Terminal \d+$/.test(title);
}

function getMarkerCarry(input: string, marker: string): string {
  const maxLength = Math.min(input.length, marker.length - 1);
  for (let length = maxLength; length > 0; length -= 1) {
    if (marker.startsWith(input.slice(-length))) {
      return input.slice(-length);
    }
  }
  return "";
}

function findTmuxControlLineStart(input: string): number {
  const match = TMUX_CONTROL_LINE_PATTERN.exec(input);
  if (!match) {
    return -1;
  }

  return match.index + match[0].indexOf("%");
}

function getBareTmuxControlCarry(input: string): string {
  const lastLineBreakIndex = Math.max(input.lastIndexOf("\n"), input.lastIndexOf("\r"));
  const suffix = input.slice(lastLineBreakIndex + 1);
  if (!suffix.startsWith("%")) {
    return "";
  }

  return TMUX_CONTROL_LINE_PREFIXES.some((prefix) => prefix.startsWith(suffix))
    ? suffix
    : "";
}

function getTransportControlStartCarry(input: string): string {
  const dcsCarry = getMarkerCarry(input, TMUX_CONTROL_START);
  const bareCarry = getBareTmuxControlCarry(input);
  return bareCarry.length > dcsCarry.length ? bareCarry : dcsCarry;
}

function getTerminalSession(terminalId: string): TerminalSession | undefined {
  return useTerminalStore.getState().sessions[terminalId];
}

function pushPendingPaneOutput(session: TmuxControlSession, paneId: string, value: string) {
  const buffer = session.pendingPaneOutput.get(paneId) ?? [];
  buffer.push(value);

  let totalChars = buffer.reduce((total, chunk) => total + chunk.length, 0);
  let droppedChunks = 0;
  while (
    buffer.length > TMUX_PENDING_PANE_OUTPUT_MAX_CHUNKS
    || totalChars > TMUX_PENDING_PANE_OUTPUT_MAX_CHARS
  ) {
    const removed = buffer.shift();
    if (removed === undefined) {
      break;
    }
    totalChars -= removed.length;
    droppedChunks += 1;
  }

  session.pendingPaneOutput.set(paneId, buffer);
  return {
    chunks: buffer.length,
    totalChars,
    droppedChunks,
  };
}

function recoverControlSessionFromStore(sessionId: string): TmuxControlSession | null {
  const existing = controlSessions.get(sessionId);
  if (existing) {
    return existing;
  }

  const terminalState = useTerminalStore.getState();
  const transportSession = terminalState.sessions[sessionId];
  if (!transportSession || transportSession.backendKind !== "tmux-transport") {
    return null;
  }

  const projectState = useProjectStore.getState();
  const transportNodeEntry = findNodeByTerminalId(projectState.nodes, sessionId);
  const projectId = findProjectIdForTerminal(
    projectState.projects,
    projectState.projectOrder,
    projectState.nodes,
    terminalState.sessions,
    sessionId
  );

  if (!transportNodeEntry || !transportNodeEntry.node.parentId || !projectId) {
    debugLog("tmux.runtime", "recover failed", {
      sessionId,
      reason: "missing-transport-context",
      hasTransportNode: Boolean(transportNodeEntry),
      parentNodeId: transportNodeEntry?.node.parentId ?? null,
      projectId: projectId ?? null,
    });
    return null;
  }

  let recoveredWindowProjectId: string | null = null;
  let recoveredWindowParentNodeId: string | null = null;

  const recovered: TmuxControlSession = {
    id: sessionId,
    unmatchedBlocksOwed: takeUnmatchedBlocksOwed(sessionId),
    unmatchedBlocksOwedUntil: 0,
    colourQueryAnswers: null,
    controlStreamStalledSince: null,
    lastControlTrafficAt: Date.now(),
    inputHeldPaneIds: new Set(),
    reopeningWindowIds: new Set<string>(),
    transportTerminalId: sessionId,
    projectId,
    transportProjectId: projectId,
    transportNodeId: transportNodeEntry.nodeId,
    parentNodeId: transportNodeEntry.node.parentId,
    transportParentNodeId: transportNodeEntry.node.parentId,
    transportTitle: transportSession.title,
    transportNotes: transportSession.notes,
    transportMetadataAdopted: true,
    controlModeActive: true,
    lineBuffer: "",
    pendingCommands: [],
    currentCommand: null,
    windows: new Map(),
    panes: new Map(),
    windowOrder: [],
    refreshTimer: null,
    pendingWindowRefreshes: new Set(),
    fullRefreshPending: false,
    hydrationPromise: null,
    bootstrapRefreshTimer: null,
    pendingNewWindowAnchors: [],
    pendingNewWindowActivations: new Map(),
    windowSizes: new Map(),
    clientSize: null,
    clientResizeLayoutSuppressionWindowId: null,
    clientResizeLayoutSuppressionUntil: 0,
    clientResizeLayoutSuppressedCount: 0,
    pendingWindowRedraws: new Set(),
    userPaneResizeLocks: new Map(),
    gridOverflowCorrections: new Map(),
    outputLogCount: 0,
    outputLogSuppressed: false,
    transportLogCount: 0,
    transportLogSuppressed: false,
    transportSummaryChunks: 0,
    transportSummaryBytes: 0,
    transportSummaryPassthroughBytes: 0,
    transportSummaryLastLoggedAt: 0,
    needsBootstrapRefresh: false,
    pendingPaneOutput: new Map(),
    pendingInitialPaneCaptures: [],
    initialPaneCaptureTimer: null,
    initialPaneCaptureActive: false,
    paneOutputActivitySuppressionUntil: new Map(),
    suppressedPaneOutputActivitySummaries: new Map(),
    optimisticallyClosedWindowIds: new Set(),
    optimisticallyClosedPaneIds: new Set(),
    pendingCloseCleanups: new Map(),
  };

  for (const [nodeId, node] of Object.entries(projectState.nodes)) {
    if (node.type !== "terminal" || !node.terminalId) {
      continue;
    }

    const session = terminalState.sessions[node.terminalId];
    if (
      !session
      || session.backendKind !== "tmux-window"
      || session.tmuxControlSessionId !== sessionId
      || !session.tmuxWindowId
    ) {
      continue;
    }

    recovered.windows.set(session.tmuxWindowId, {
      windowId: session.tmuxWindowId,
      terminalId: session.id,
      nodeId,
      title: session.title,
      flags: "",
      connectionKey: session.tmuxConnectionKey,
      activePaneId: null,
    });
    windowTerminalToSessionId.set(session.id, sessionId);

    if (!recoveredWindowParentNodeId && node.parentId) {
      recoveredWindowParentNodeId = node.parentId;
    }
    if (!recoveredWindowProjectId) {
      recoveredWindowProjectId = findProjectIdForNode(
        projectState.projects,
        projectState.projectOrder,
        projectState.nodes,
        nodeId
      );
    }
  }

  for (const session of Object.values(terminalState.sessions)) {
    if (
      session.backendKind !== "tmux-pane"
      || session.tmuxControlSessionId !== sessionId
      || !session.tmuxWindowId
      || !session.tmuxPaneId
    ) {
      continue;
    }

    recovered.panes.set(session.tmuxPaneId, {
      paneId: session.tmuxPaneId,
      windowId: session.tmuxWindowId,
      terminalId: session.id,
      left: 0,
      top: 0,
      width: 0,
      height: 0,
      isActive: false,
      cwd: session.cwd,
      cursorX: 0,
      cursorY: 0,
      cursorStaleSinceOutput: false,
      alternateOn: false,
      displayedAlternateOn: false,
      historySize: 0,
      initialContentCaptured: false,
      lastHistoryCaptureSize: 0,
      lastHistoryRefreshAt: 0,
      lastHistoryRefreshDeferredLogAt: 0,
      historyCaptureInFlight: false,
      historyRefreshRetryTimer: null,
      historyRefreshRetryDeadline: 0,
      historyRefreshRetryAttempts: 0,
      visibleRedrawTimer: null,
      visibleRedrawReason: null,
      visibleRedrawRaceCount: 0,
      visibleRedrawRequestedAt: 0,
      backgroundViewportRefreshTimer: null,
      backgroundViewportRefreshInFlight: false,
      lastTmuxOutputAt: 0,
      layoutRedrawBarrierUntil: 0,
      layoutRedrawBarrierReason: null,
      layoutRedrawSuppressedChunks: 0,
      layoutRedrawSuppressedBytes: 0,
      layoutRedrawSuppressionLastLoggedAt: 0,
      missedOutputSinceHistoryCapture: false,
      contentClearGeneration: 0,
      outputGeneration: 0,
      inputGeneration: 0,
      alternateGeneration: 0,
      viewportSignature: null,
      viewportLines: null,
      outputActivityRevertPoint: null,
      backgroundViewportRefreshFirstRequestedAt: null,
      lastWokeLogAt: 0,
    });
    paneTerminalToSessionId.set(session.id, sessionId);

    const window = recovered.windows.get(session.tmuxWindowId);
    if (window && !window.activePaneId) {
      window.activePaneId = session.tmuxPaneId;
    }
  }

  if (recovered.windows.size === 0) {
    debugLog("tmux.runtime", "recover failed", {
      sessionId,
      reason: "missing-window-bindings",
      paneCount: recovered.panes.size,
    });
    return null;
  }

  const recoveredPlacement = resolveRecoveredTmuxSessionPlacement({
    transportProjectId: projectId,
    transportParentNodeId: transportNodeEntry.node.parentId,
    windowProjectId: recoveredWindowProjectId,
    windowParentNodeId: recoveredWindowParentNodeId,
  });
  recovered.projectId = recoveredPlacement.projectId;
  recovered.parentNodeId = recoveredPlacement.parentNodeId;

  const parentChildren = projectState.nodes[recovered.parentNodeId]?.children ?? [];
  recovered.windowOrder = buildPreferredTmuxWindowOrder({
    currentChildren: parentChildren,
    windows: [...recovered.windows.values()].map((window) => ({
      windowId: window.windowId,
      nodeId: window.nodeId,
    })),
    snapshotWindowOrder: [...recovered.windows.keys()],
  });

  controlSessions.set(recovered.id, recovered);
  transportTerminalToSessionId.set(recovered.transportTerminalId, recovered.id);
  transportRawCarry.set(recovered.transportTerminalId, transportRawCarry.get(recovered.transportTerminalId) ?? "");

  debugLog("tmux.runtime", "recover from store", {
    sessionId,
    transportTerminalId: recovered.transportTerminalId,
    transportProjectId: recovered.transportProjectId,
    transportParentNodeId: recovered.transportParentNodeId,
    projectId: recovered.projectId,
    parentNodeId: recovered.parentNodeId,
    windows: recovered.windows.size,
    panes: recovered.panes.size,
    windowOrder: recovered.windowOrder,
  });

  // The store is a memory of what tmux had, not a statement of what it has.
  // Windows created elsewhere, renamed, or wrongly dropped by this app are all
  // invisible until somebody asks the server — and a tab that exists on the
  // server with no row on the screen has no way back on its own. Ask.
  scheduleRefresh(recovered);

  return recovered;
}

/**
 * tmux control mode multiplexes commands and their replies over a single
 * stream, and replies carry no client attribution — two clients driving one
 * transport would mis-attribute each other's replies. The desktop window is
 * the master and the only driver.
 *
 * Replicas reach tmux through relayed actions instead, so nothing here should
 * ever run in one. This is the backstop that guarantees it: with no control
 * session resolvable, every tmux command path is inert.
 */
function ownsTmuxControlSessions(): boolean {
  return isPrimaryClient();
}

function getControlSessionById(sessionId: string | undefined): TmuxControlSession | null {
  if (!sessionId || !ownsTmuxControlSessions()) {
    return null;
  }
  const session = controlSessions.get(sessionId) ?? recoverControlSessionFromStore(sessionId);
  if (session) {
    ensureInitialPaneCaptureState(session);
    ensurePaneOutputActivitySuppressionState(session);
  }
  return session;
}

/** Leaves output untouched; used by clients that do not drive tmux. */
function passthroughTransportOutput(_terminalId: string, data: string): string {
  return data;
}

export function getCurrentTmuxTransportOutputRouter(): TmuxTransportOutputRouter {
  if (!ownsTmuxControlSessions()) {
    return passthroughTransportOutput;
  }
  return globalThis.__dispatcherTmuxTransportOutputRouter ?? routeTmuxTransportOutput;
}

function getControlSessionForTerminal(terminalId: string): TmuxControlSession | null {
  const terminal = getTerminalSession(terminalId);
  return getControlSessionById(terminal?.tmuxControlSessionId);
}

function getTmuxWindowStateByTerminal(terminalId: string): TmuxWindowState | null {
  const session = getControlSessionForTerminal(terminalId);
  if (!session) {
    return null;
  }
  const terminal = getTerminalSession(terminalId);
  if (!terminal?.tmuxWindowId) {
    return null;
  }
  return session.windows.get(terminal.tmuxWindowId) ?? null;
}

function getTmuxPaneStateByTerminal(terminalId: string): TmuxPaneState | null {
  const session = getControlSessionForTerminal(terminalId);
  if (!session) {
    return null;
  }
  const terminal = getTerminalSession(terminalId);
  if (!terminal?.tmuxPaneId) {
    return null;
  }
  return session.panes.get(terminal.tmuxPaneId) ?? null;
}

function addSessionWithoutActivating(session: TerminalSession) {
  useTerminalStore.setState((state) => ({
    sessions: {
      ...state.sessions,
      [session.id]: session,
    },
  }));
}

function addOrUpdateTreeNode(nodeId: string, node: TreeNode) {
  useProjectStore.setState((state) => ({
    nodes: {
      ...state.nodes,
      [nodeId]: node,
    },
  }));
}

function setLayout(layoutId: string, layout: LayoutNode) {
  useLayoutStore.setState((state) => ({
    layouts: {
      ...state.layouts,
      [layoutId]: layout,
    },
  }));
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return left.every((value, index) => value === right[index]);
}

function waitForFrontendLayoutSettlement(): Promise<void> {
  if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    // tmux geometry changes can replace the React split tree entirely, for
    // example when two panes collapse into one. xterm must not be resized or
    // repainted while its DOM node is still mounted in the old split slot: a
    // full-height tmux capture written into a stale short viewport leaves old
    // cells visible and looks like clear-screen sequences were ignored.
    //
    // Two frames gives React time to commit the layout store update, run the
    // TerminalPane passive mount/unmount effects that park/re-attach xterm,
    // and let the browser expose the new container metrics.
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => resolve());
    });
  });
}

async function settleTmuxFrontendLayoutIfNeeded(
  session: TmuxControlSession,
  windowId: string,
  projection: WindowProjectionResult | null,
  reason: string
) {
  if (!projection?.layoutNeedsSettlement) {
    return;
  }

  debugLog("tmux.layout", "wait for frontend layout settlement", {
    sessionId: session.id,
    windowId,
    reason,
    changedPaneIds: [...projection.changedPaneIds],
    initialPaneIds: projection.paneIdsNeedingInitialContent,
  });
  await waitForFrontendLayoutSettlement();
}

function syncProjectedPaneFrontendSizes(
  session: TmuxControlSession,
  paneSnapshots: readonly TmuxPaneSnapshot[]
) {
  for (const paneSnapshot of paneSnapshots) {
    const paneState = session.panes.get(paneSnapshot.paneId);
    if (!paneState) {
      continue;
    }
    syncTerminalFrontendSize(paneState.terminalId, paneSnapshot.width, paneSnapshot.height);
  }
}

const TMUX_GRID_OVERFLOW_CORRECTION_WINDOW_MS = 2_000;
const TMUX_GRID_OVERFLOW_CORRECTION_MAX_ATTEMPTS = 2;

// After a layout settles, tmux's confirmed grid can still be larger than the
// visible viewport with no DOM resize event to correct it: another attached
// client forced a bigger window (window-size latest), a shrink landed inside
// the user-pane-resize lock, or a refresh-client failed after its size was
// optimistically cached. Every such path funnels through refreshSingleWindow,
// so compare the settled grid against the mount here and re-send the client
// size when whole rows/cols are clipped.
function correctTmuxFrontendGridOverflowIfNeeded(
  session: TmuxControlSession,
  windowId: string,
  paneSnapshots: readonly TmuxPaneSnapshot[]
): boolean {
  ensureTmuxClientSizeState(session);
  const windowState = session.windows.get(windowId) ?? null;
  if (!windowState || isTmuxWindowUserPaneResizeLocked(session, windowId)) {
    return false;
  }

  const windowPanes = paneSnapshots.filter((pane) => pane.windowId === windowId);
  const referencePane = windowPanes.find((pane) => pane.isActive) ?? windowPanes[0];
  const paneState = referencePane ? session.panes.get(referencePane.paneId) : null;
  if (!referencePane || !paneState) {
    return false;
  }

  const cellSize = getTerminalCellSize(paneState.terminalId);
  const viewportSize = getTerminalViewportSize(paneState.terminalId);
  if (!cellSize || !viewportSize || cellSize.width <= 0 || cellSize.height <= 0) {
    // Parked or not-yet-measured panes report no viewport; remount observers
    // will re-run sizing when they come back.
    return false;
  }

  const totalWindowCols = Math.max(1, ...windowPanes.map((pane) => pane.left + pane.width));
  const totalWindowRows = Math.max(1, ...windowPanes.map((pane) => pane.top + pane.height));
  const fitCols = Math.floor(viewportSize.width / cellSize.width);
  const fitRows = Math.floor(viewportSize.height / cellSize.height);
  if (referencePane.width <= fitCols && referencePane.height <= fitRows) {
    // Pane grid fits its mount; reset the damper on a healthy settle.
    session.gridOverflowCorrections.delete(windowId);
    return false;
  }

  const targetSize = computeTmuxWindowSizeFromPaneViewport({
    viewportWidthPx: viewportSize.width,
    viewportHeightPx: viewportSize.height,
    cellWidthPx: cellSize.width,
    cellHeightPx: cellSize.height,
    activePaneCols: referencePane.width,
    activePaneRows: referencePane.height,
    totalWindowCols,
    totalWindowRows,
  });
  if (!targetSize || (targetSize.cols === totalWindowCols && targetSize.rows === totalWindowRows)) {
    // Resizing to the same grid tmux already has can't fix anything.
    return false;
  }

  const nextSize = `${targetSize.cols}x${targetSize.rows}`;
  const now = Date.now();
  const damper = session.gridOverflowCorrections.get(windowId);
  if (damper && now - damper.windowStartedAt <= TMUX_GRID_OVERFLOW_CORRECTION_WINDOW_MS) {
    // Cap correction attempts so a foreign client re-asserting a larger size
    // (window-size latest tug-of-war) can't turn this into a resize loop.
    if (damper.count >= TMUX_GRID_OVERFLOW_CORRECTION_MAX_ATTEMPTS || damper.size === nextSize) {
      debugLog("tmux.size", "grid overflow correction damped", {
        sessionId: session.id,
        windowId,
        size: nextSize,
        attempts: damper.count,
      });
      return false;
    }
    damper.count += 1;
    damper.size = nextSize;
  } else {
    session.gridOverflowCorrections.set(windowId, { size: nextSize, count: 1, windowStartedAt: now });
  }

  debugLog("tmux.size", "grid overflow correction", {
    sessionId: session.id,
    windowId,
    paneId: referencePane.paneId,
    paneCols: referencePane.width,
    paneRows: referencePane.height,
    viewportWidthPx: viewportSize.width,
    viewportHeightPx: viewportSize.height,
    cellWidth: cellSize.width,
    cellHeight: cellSize.height,
    size: nextSize,
  });
  return applyTmuxWindowSize(session, windowState, targetSize.cols, targetSize.rows, {
    terminalId: paneState.terminalId,
    paneId: referencePane.paneId,
    source: "grid-overflow-correction",
  }, {
    forceRefresh: true,
    forceReason: "frontend-grid-overflow",
  });
}

function queueProjectedInitialPaneCaptures(
  session: TmuxControlSession,
  projection: WindowProjectionResult | null
) {
  if (!projection) {
    return;
  }

  for (const paneId of projection.paneIdsNeedingInitialContent) {
    const pane = session.panes.get(paneId);
    if (!pane || pane.initialContentCaptured) {
      continue;
    }
    queueInitialPaneContentCapture(session, pane, {
      reason: "window-projection",
    });
  }
}

function lockTmuxWindowForUserPaneResize(
  session: TmuxControlSession,
  windowId: string,
  reason: string
) {
  const expiresAt = Date.now() + TMUX_USER_PANE_RESIZE_LOCK_MS;
  const previousExpiresAt = session.userPaneResizeLocks.get(windowId) ?? 0;
  session.userPaneResizeLocks.set(windowId, Math.max(previousExpiresAt, expiresAt));
  debugLog("tmux.resize", "user pane resize lock", {
    sessionId: session.id,
    windowId,
    reason,
    previousExpiresAt,
    expiresAt: session.userPaneResizeLocks.get(windowId),
  });
}

function clearTmuxWindowUserPaneResizeLock(
  session: TmuxControlSession,
  windowId: string,
  reason: string
) {
  if (!session.userPaneResizeLocks.delete(windowId)) {
    return;
  }

  debugLog("tmux.resize", "user pane resize unlock", {
    sessionId: session.id,
    windowId,
    reason,
  });
}

function isTmuxWindowUserPaneResizeLocked(
  session: TmuxControlSession,
  windowId: string
): boolean {
  const expiresAt = session.userPaneResizeLocks.get(windowId) ?? 0;
  if (expiresAt === 0) {
    return false;
  }

  if (expiresAt <= Date.now()) {
    session.userPaneResizeLocks.delete(windowId);
    debugLog("tmux.resize", "user pane resize lock expired", {
      sessionId: session.id,
      windowId,
      expiresAt,
    });
    return false;
  }

  return true;
}

function findDisconnectedWindowPlaceholder(
  session: TmuxControlSession,
  snapshot: TmuxWindowSnapshot
): DisconnectedTmuxWindowPlaceholderRef | null {
  const { windowId, title, connectionKey } = snapshot;
  const projectState = useProjectStore.getState();
  const terminalState = useTerminalStore.getState();
  const allCandidates = Object.entries(terminalState.sessions)
    .filter(([, s]) =>
      s.backendKind === "tmux-window"
      && !s.tmuxControlSessionId
      && s.tmuxWindowId === windowId
    )
    .map(([id, s]) => {
      const node = findNodeByTerminalId(projectState.nodes, id);
      return {
        terminalId: id,
        title: s.title,
        nodeId: node?.nodeId ?? null,
        parentNodeId: node?.node.parentId ?? null,
      };
    });
  if (allCandidates.length > 0) {
    debugLog("tmux.session", "placeholder candidates", {
      sessionId: session.id,
      windowId,
      title: title ?? null,
      connectionKey: connectionKey ?? null,
      sessionParentNodeId: session.parentNodeId,
      sessionProjectId: session.projectId,
      candidates: allCandidates,
    });
  }
  const placeholder = findDisconnectedTmuxWindowPlaceholder(
    projectState.projects,
    projectState.projectOrder,
    projectState.nodes,
    terminalState.sessions,
    windowId,
    {
      parentNodeId: session.parentNodeId,
      projectId: session.projectId,
      title,
      connectionKey,
    }
  );
  if (!placeholder) {
    return null;
  }

  const nextPlacement = resolveTmuxWindowPlacementFromPlaceholder({
    currentProjectId: session.projectId,
    currentParentNodeId: session.parentNodeId,
    existingWindowCount: session.windows.size,
    placeholderProjectId: placeholder.projectId,
    placeholderParentNodeId: placeholder.parentNodeId,
  });
  if (nextPlacement.adopted) {
    debugLog("tmux.session", "adopt disconnected window placement", {
      sessionId: session.id,
      windowId,
      title: title ?? null,
      nodeId: placeholder.nodeId,
      terminalId: placeholder.terminalId,
      fromTransportParentNodeId: session.transportParentNodeId,
      fromTransportProjectId: session.transportProjectId,
      toParentNodeId: nextPlacement.parentNodeId,
      toProjectId: nextPlacement.projectId,
    });
    session.parentNodeId = nextPlacement.parentNodeId;
    session.projectId = nextPlacement.projectId;
  }

  return placeholder;
}

function getDisconnectedPanePlaceholders(
  windowTerminalId: string,
  windowId: string,
  connectionKey?: string
): Map<string, string> {
  const layouts = useLayoutStore.getState().layouts;
  const layout = layouts[windowTerminalId];
  if (!layout) {
    return new Map();
  }

  const placeholders = new Map<string, string>();
  for (const terminalId of findTerminalIds(layout)) {
    const terminal = getTerminalSession(terminalId);
    if (
      terminal?.backendKind === "tmux-pane"
      && !terminal.tmuxControlSessionId
      && terminal.tmuxWindowId === windowId
      && terminal.tmuxPaneId
      && (
        !connectionKey
        || !terminal.tmuxConnectionKey
        || terminal.tmuxConnectionKey === connectionKey
      )
    ) {
      placeholders.set(terminal.tmuxPaneId, terminalId);
    }
  }

  return placeholders;
}

function hasDisconnectedWindowPlaceholder(windowId: string): boolean {
  return Object.values(useTerminalStore.getState().sessions).some((session) =>
    session.backendKind === "tmux-window"
    && !session.tmuxControlSessionId
    && session.tmuxWindowId === windowId
  );
}

function removeWindowNodeFromParent(parentNodeId: string, nodeId: string) {
  const parent = useProjectStore.getState().nodes[parentNodeId];
  if (!parent?.children) {
    return;
  }

  useProjectStore.setState((state) => ({
    nodes: {
      ...state.nodes,
      [parentNodeId]: {
        ...state.nodes[parentNodeId],
        children: (state.nodes[parentNodeId].children ?? []).filter((childId) => childId !== nodeId),
      },
    },
  }));
}

/**
 * Put one tab node where another is, taking it out of wherever it was.
 *
 * Returns whether it moved. The node being replaced is left in its parent's
 * list until it is removed, so it is the caller's to remove.
 */
function moveWindowNodeIntoPlaceOf(movingNodeId: string, placeNodeId: string): boolean {
  if (movingNodeId === placeNodeId) {
    return false;
  }
  const nodes = useProjectStore.getState().nodes;
  const moving = nodes[movingNodeId];
  const place = nodes[placeNodeId];
  const parentId = place?.parentId;
  const parent = parentId ? nodes[parentId] : undefined;
  if (!moving || !parentId || !parent?.children?.includes(placeNodeId)) {
    return false;
  }
  useProjectStore.setState((state) => {
    const next = { ...state.nodes };
    for (const [id, node] of Object.entries(next)) {
      if (id !== parentId && node.children?.includes(movingNodeId)) {
        next[id] = { ...node, children: node.children.filter((child) => child !== movingNodeId) };
      }
    }
    const currentParent = next[parentId];
    const children = (currentParent.children ?? []).filter((child) => child !== movingNodeId);
    const at = children.indexOf(placeNodeId);
    children.splice(at + 1, 0, movingNodeId);
    next[parentId] = { ...currentParent, children };
    next[movingNodeId] = { ...next[movingNodeId], parentId };
    return { nodes: next };
  });
  return true;
}

function removeWindowNodeFromAllParents(nodeId: string) {
  const projectState = useProjectStore.getState();
  const parentNodeIds = Object.entries(projectState.nodes)
    .filter(([, node]) => node.children?.includes(nodeId))
    .map(([parentNodeId]) => parentNodeId);

  if (parentNodeIds.length === 0) {
    return;
  }

  useProjectStore.setState((state) => {
    const nodes = { ...state.nodes };
    for (const parentNodeId of parentNodeIds) {
      const parent = nodes[parentNodeId];
      if (!parent?.children) {
        continue;
      }
      nodes[parentNodeId] = {
        ...parent,
        children: parent.children.filter((childId) => childId !== nodeId),
      };
    }
    return { nodes };
  });
}

function getWindowPlacement(session: TmuxControlSession, window: TmuxWindowState): {
  parentNodeId: string;
  projectId: string;
} {
  const projectState = useProjectStore.getState();
  const node = projectState.nodes[window.nodeId];
  const parentNodeId = node?.parentId ?? session.parentNodeId;
  const projectId = findProjectIdForNode(
    projectState.projects,
    projectState.projectOrder,
    projectState.nodes,
    node ? window.nodeId : parentNodeId
  ) ?? session.projectId;

  return { parentNodeId, projectId };
}

function adoptSessionPlacementFromWindow(session: TmuxControlSession, window: TmuxWindowState) {
  const placement = getWindowPlacement(session, window);
  session.parentNodeId = placement.parentNodeId;
  session.projectId = placement.projectId;
  return placement;
}

function insertWindowIdAfterAnchor(
  windowOrder: readonly string[],
  windowId: string,
  anchorWindowId: string | null
): string[] {
  const order = windowOrder.filter((id) => id !== windowId);
  const anchorIndex = anchorWindowId ? order.indexOf(anchorWindowId) : -1;
  const insertIndex = anchorIndex === -1 ? order.length : anchorIndex + 1;
  order.splice(insertIndex, 0, windowId);
  return order;
}

function syncWindowNodeOrder(
  session: TmuxControlSession,
  options?: {
    preserveExistingSidebarOrder?: boolean;
  }
) {
  const projectState = useProjectStore.getState();

  const windowNodeIds = session.windowOrder
    .map((windowId) => session.windows.get(windowId)?.nodeId)
    .filter((nodeId): nodeId is string => Boolean(nodeId));

  if (windowNodeIds.length === 0) {
    return;
  }

  const windowNodeIdSet = new Set(windowNodeIds);
  const parentNodeIds = new Set<string>();
  const nodeParentByNodeId: Record<string, string | null | undefined> = {};

  for (const nodeId of windowNodeIds) {
    const parentNodeId = projectState.nodes[nodeId]?.parentId ?? session.parentNodeId;
    nodeParentByNodeId[nodeId] = parentNodeId;
    if (projectState.nodes[parentNodeId]?.children) {
      parentNodeIds.add(parentNodeId);
    }
  }

  for (const [parentNodeId, node] of Object.entries(projectState.nodes)) {
    if (node.children?.some((childId) => windowNodeIdSet.has(childId))) {
      parentNodeIds.add(parentNodeId);
    }
  }

  const currentChildrenByParentId: Record<string, readonly string[]> = {};
  for (const parentNodeId of parentNodeIds) {
    const parent = projectState.nodes[parentNodeId];
    if (parent?.children) {
      currentChildrenByParentId[parentNodeId] = parent.children;
    }
  }

  const nextChildrenByParentId = reconcileTmuxWindowNodePlacements({
    currentChildrenByParentId,
    nodeParentByNodeId,
    windowNodeIds,
    preferredWindowNodeOrder: windowNodeIds,
    transportNodeId: session.transportNodeId,
    missingWindowPlacement: options?.preserveExistingSidebarOrder ? "append" : "after-anchor",
  });

  const changedParentNodeIds = Object.entries(nextChildrenByParentId)
    .filter(([parentNodeId, nextChildren]) => {
      const currentChildren = projectState.nodes[parentNodeId]?.children ?? [];
      return nextChildren.length !== currentChildren.length
        || nextChildren.some((childId, index) => childId !== currentChildren[index]);
    })
    .map(([parentNodeId]) => parentNodeId);

  if (changedParentNodeIds.length === 0) {
    return;
  }

  useProjectStore.setState((state) => {
    const nodes = { ...state.nodes };
    for (const parentNodeId of changedParentNodeIds) {
      const parent = nodes[parentNodeId];
      if (!parent?.children) {
        continue;
      }
      nodes[parentNodeId] = {
        ...parent,
        children: nextChildrenByParentId[parentNodeId],
      };
    }
    return { nodes };
  });
}

function disposePaneTerminal(
  terminalId: string,
  details?: {
    sessionId?: string;
    windowId?: string;
    paneId?: string;
    reason?: string;
  }
) {
  debugLog("tmux.session", "dispose pane terminal", {
    terminalId,
    sessionId: details?.sessionId ?? null,
    windowId: details?.windowId ?? null,
    paneId: details?.paneId ?? null,
    reason: details?.reason ?? null,
  });
  disposeTerminalInstance(terminalId);
  useTerminalStore.getState().removeSession(terminalId);
  paneTerminalToSessionId.delete(terminalId);
}

function getTmuxCloseCleanupKey(kind: "window" | "pane", targetId: string): string {
  return `${kind}:${targetId}`;
}

function finishOptimisticTmuxClose(
  session: TmuxControlSession,
  kind: "window" | "pane",
  targetId: string,
  reason: string
) {
  ensureOptimisticCloseState(session);
  const key = getTmuxCloseCleanupKey(kind, targetId);
  const cleanup = session.pendingCloseCleanups.get(key);
  if (cleanup) {
    for (const timerId of cleanup.retryTimerIds) {
      window.clearTimeout(timerId);
    }
    session.pendingCloseCleanups.delete(key);
  }

  const paneIds = cleanup?.paneIds ?? [];
  const releaseProjectionTombstones = () => {
    if (kind === "window") {
      session.optimisticallyClosedWindowIds.delete(targetId);
      for (const paneId of paneIds) {
        session.optimisticallyClosedPaneIds.delete(paneId);
        session.pendingPaneOutput.delete(paneId);
      }
    } else {
      session.optimisticallyClosedPaneIds.delete(targetId);
    }
  };
  if (reason === "snapshot-confirmed") {
    releaseProjectionTombstones();
  } else {
    // Promise continuations for an older snapshot can run after tmux's kill
    // response when both arrive in one transport chunk. Keep the tombstone
    // through that microtask checkpoint so the stale snapshot stays hidden.
    window.setTimeout(releaseProjectionTombstones, 0);
  }

  debugLog("tmux.action", "optimistic close cleanup finished", {
    sessionId: session.id,
    kind,
    targetId,
    reason,
    attempts: cleanup?.attempts ?? 0,
  });

  // Every reason we get here means the target is gone: tmux accepted the kill,
  // rejected it because something already removed the target, or a snapshot
  // came back without it.
  cleanup?.onConfirmed?.();
}

function scheduleOptimisticTmuxCloseCleanup(
  session: TmuxControlSession,
  kind: "window" | "pane",
  targetId: string,
  windowId: string,
  command: string,
  paneIds: readonly string[] = [],
  onConfirmed?: () => void
) {
  ensureOptimisticCloseState(session);
  const key = getTmuxCloseCleanupKey(kind, targetId);
  const cleanup: PendingTmuxCloseCleanup = {
    key,
    command,
    kind,
    targetId,
    windowId,
    paneIds: [...paneIds],
    attempts: 0,
    retryTimerIds: new Set(),
    onConfirmed,
  };
  session.pendingCloseCleanups.set(key, cleanup);

  const issueCleanup = () => {
    if (
      session.pendingCloseCleanups.get(key) !== cleanup
      || !session.controlModeActive
      || controlSessions.get(session.id) !== session
    ) {
      return;
    }

    cleanup.attempts += 1;
    debugLog("tmux.action", "optimistic close cleanup attempt", {
      sessionId: session.id,
      kind,
      targetId,
      command,
      attempt: cleanup.attempts,
    });
    void sendCommand(session, command).then(() => {
      finishOptimisticTmuxClose(session, kind, targetId, "command-complete");
    }).catch((error) => {
      if (error instanceof TmuxCommandResponseError) {
        // kill-window/kill-pane only fail after tmux is responsive again. The
        // usual reason is that an earlier retry already removed the target.
        finishOptimisticTmuxClose(session, kind, targetId, "command-rejected");
        return;
      }
      debugLog("tmux.action", "optimistic close cleanup attempt failed", {
        sessionId: session.id,
        kind,
        targetId,
        command,
        attempt: cleanup.attempts,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };

  for (const delayMs of TMUX_CLOSE_CLEANUP_RETRY_DELAYS_MS) {
    if (delayMs === 0) {
      issueCleanup();
      continue;
    }
    const timerId = window.setTimeout(() => {
      cleanup.retryTimerIds.delete(timerId);
      issueCleanup();
    }, delayMs);
    cleanup.retryTimerIds.add(timerId);
  }
}

function reconcileOptimisticTmuxClosesFromSnapshot(
  session: TmuxControlSession,
  windowSnapshots: readonly TmuxWindowSnapshot[],
  paneSnapshots: readonly TmuxPaneSnapshot[],
  scopedWindowId?: string
) {
  ensureOptimisticCloseState(session);
  const windowIds = new Set(windowSnapshots.map((snapshot) => snapshot.windowId));
  const paneIds = new Set(paneSnapshots.map((snapshot) => snapshot.paneId));

  for (const cleanup of [...session.pendingCloseCleanups.values()]) {
    if (cleanup.kind === "window") {
      if (
        (!scopedWindowId || cleanup.targetId === scopedWindowId)
        && !windowIds.has(cleanup.targetId)
      ) {
        finishOptimisticTmuxClose(session, "window", cleanup.targetId, "snapshot-confirmed");
      }
      continue;
    }

    if (
      (!scopedWindowId || cleanup.windowId === scopedWindowId)
      && !paneIds.has(cleanup.targetId)
    ) {
      finishOptimisticTmuxClose(session, "pane", cleanup.targetId, "snapshot-confirmed");
    }
  }
}

function removePaneProjection(session: TmuxControlSession, paneId: string) {
  const pane = session.panes.get(paneId);
  if (!pane) {
    return;
  }

  const windowState = session.windows.get(pane.windowId);
  const remainingPanes = [...session.panes.values()].filter(
    (candidate) => candidate.windowId === pane.windowId && candidate.paneId !== paneId
  );
  if (!windowState || remainingPanes.length === 0) {
    removeWindowProjection(session, pane.windowId);
    return;
  }

  const activeTerminalId = useTerminalStore.getState().activeTerminalId;
  clearPaneRenderingTimers(pane);
  session.panes.delete(paneId);
  session.pendingPaneOutput.delete(paneId);
  session.pendingInitialPaneCaptures = session.pendingInitialPaneCaptures.filter(
    (pendingPaneId) => pendingPaneId !== paneId
  );
  session.paneOutputActivitySuppressionUntil.delete(paneId);
  session.suppressedPaneOutputActivitySummaries.delete(paneId);
  disposePaneTerminal(pane.terminalId, {
    sessionId: session.id,
    windowId: pane.windowId,
    paneId,
    reason: "optimistic-close-pane",
  });

  const fallbackPane = remainingPanes.find((candidate) => candidate.isActive) ?? remainingPanes[0];
  windowState.activePaneId = fallbackPane.paneId;
  setLayout(
    windowState.terminalId,
    buildLayoutFromTmuxPanes(
      remainingPanes.map((candidate) => ({
        paneId: candidate.paneId,
        terminalId: candidate.terminalId,
        left: candidate.left,
        top: candidate.top,
        width: candidate.width,
        height: candidate.height,
      }))
    )
  );

  if (activeTerminalId === pane.terminalId) {
    useTerminalStore.getState().setActiveTerminal(fallbackPane.terminalId);
    focusTerminalInstance(fallbackPane.terminalId);
  }
}

function removeWindowProjection(session: TmuxControlSession, windowId: string) {
  const window = session.windows.get(windowId);
  if (!window) {
    return;
  }

  debugLog("tmux.session", "remove window projection", {
    sessionId: session.id,
    windowId,
    terminalId: window.terminalId,
    nodeId: window.nodeId,
  });

  const paneTerminalIds = [...session.panes.values()]
    .filter((pane) => pane.windowId === windowId)
    .map((pane) => pane.terminalId);
  const paneIds = [...session.panes.values()]
    .filter((pane) => pane.windowId === windowId)
    .map((pane) => pane.paneId);
  const activeTerminalIdBeforeRemoval = useTerminalStore.getState().activeTerminalId;
  const shouldFocusAfterRemoval = Boolean(
    activeTerminalIdBeforeRemoval
    && (activeTerminalIdBeforeRemoval === window.terminalId || paneTerminalIds.includes(activeTerminalIdBeforeRemoval))
  );
  const windowOrderBeforeRemoval = [...session.windowOrder];
  const availableWindowIdsAfterRemoval = new Set(session.windows.keys());
  availableWindowIdsAfterRemoval.delete(windowId);
  const fallbackWindowId = shouldFocusAfterRemoval
    ? resolveAdjacentTmuxWindowAfterClose({
        windowOrder: windowOrderBeforeRemoval,
        closingWindowId: windowId,
        availableWindowIds: availableWindowIdsAfterRemoval,
      })
    : null;

  for (const pane of [...session.panes.values()]) {
    if (pane.windowId === windowId) {
      clearPaneRenderingTimers(pane);
      session.panes.delete(pane.paneId);
      session.pendingPaneOutput.delete(pane.paneId);
      session.paneOutputActivitySuppressionUntil.delete(pane.paneId);
      session.suppressedPaneOutputActivitySummaries.delete(pane.paneId);
      disposePaneTerminal(pane.terminalId, {
        sessionId: session.id,
        windowId,
        paneId: pane.paneId,
        reason: "remove-window-projection",
      });
    }
  }
  session.pendingInitialPaneCaptures = session.pendingInitialPaneCaptures.filter(
    (paneId) => !paneIds.includes(paneId)
  );

  removeWindowNodeFromAllParents(window.nodeId);
  useProjectStore.getState().removeNode(window.nodeId);
  useLayoutStore.getState().removeLayout(window.terminalId);
  useTerminalStore.getState().removeSession(window.terminalId);
  windowTerminalToSessionId.delete(window.terminalId);
  session.windows.delete(windowId);
  session.windowOrder = session.windowOrder.filter((id) => id !== windowId);
  session.pendingNewWindowActivations.delete(windowId);
  session.pendingWindowRedraws.delete(windowId);
  session.userPaneResizeLocks.delete(windowId);

  if (shouldFocusAfterRemoval) {
    const fallbackWindow = fallbackWindowId ? session.windows.get(fallbackWindowId) : null;
    const fallbackPaneTerminal = fallbackWindow?.activePaneId
      ? session.panes.get(fallbackWindow.activePaneId)?.terminalId
      : null;
    const fallbackTerminalId = fallbackPaneTerminal ?? fallbackWindow?.terminalId ?? session.transportTerminalId;
    if (fallbackWindow) {
      const placement = getWindowPlacement(session, fallbackWindow);
      useProjectStore.getState().setActiveProject(placement.projectId);
    }
    debugLog("tmux.focus", "focus adjacent window after close", {
      sessionId: session.id,
      closedWindowId: windowId,
      activeTerminalIdBeforeRemoval,
      fallbackWindowId,
      fallbackTerminalId,
      windowOrderBeforeRemoval,
      windowOrderAfterRemoval: session.windowOrder,
    });
    useTerminalStore.getState().setActiveTerminal(fallbackTerminalId);
    focusTerminalInstance(fallbackTerminalId);
  }
}

function rejectPendingCommands(session: TmuxControlSession, reason: string) {
  const error = new Error(`tmux control session ended: ${reason}`);
  const current = session.currentCommand;
  session.currentCommand = null;
  if (current?.pending) {
    current.pending.reject(error);
  }

  const pendingCommands = session.pendingCommands;
  session.pendingCommands = [];
  for (const pending of pendingCommands) {
    pending.reject(error);
  }
}

function detachControlSessionProjections(session: TmuxControlSession, reason: string) {
  debugLog("tmux.session", "detach projections", {
    sessionId: session.id,
    transportTerminalId: session.transportTerminalId,
    reason,
    windows: session.windows.size,
    panes: session.panes.size,
  });

  clearInitialPaneCaptureQueue(session);
  session.pendingWindowRedraws.clear();
  session.userPaneResizeLocks.clear();

  for (const pane of session.panes.values()) {
    clearPaneRenderingTimers(pane);
    paneTerminalToSessionId.delete(pane.terminalId);
    useTerminalStore.getState().patchSession(pane.terminalId, {
      backendKind: "tmux-pane",
      tmuxControlSessionId: undefined,
      tmuxWindowId: pane.windowId,
      tmuxPaneId: pane.paneId,
      cwd: pane.cwd,
    });
  }

  for (const window of session.windows.values()) {
    windowTerminalToSessionId.delete(window.terminalId);
    useTerminalStore.getState().patchSession(window.terminalId, {
      title: window.title,
      backendKind: "tmux-window",
      tmuxControlSessionId: undefined,
      tmuxWindowId: window.windowId,
      tmuxPaneId: undefined,
    });
    useProjectStore.getState().patchNode(window.nodeId, {
      name: window.title,
      hidden: false,
    });
  }

  session.windows.clear();
  session.panes.clear();
  session.windowOrder = [];
  session.pendingNewWindowAnchors = [];
  session.pendingNewWindowActivations.clear();
  session.pendingPaneOutput.clear();
}

/**
 * Copies of a window left over from a duplicated projection.
 *
 * Retiring the superseded session stops new duplicates, but a run that already
 * made them has two tabs per window saved in the workspace, and only one of
 * them is adopted on the way back. The rest would sit in the sidebar forever,
 * pointing at a window that another tab is already showing.
 *
 * Only ever an abandoned copy: a tab some live session is still driving is a
 * real tab, not litter, and the identity has to be the full connection key,
 * because a window id on its own is recycled between servers.
 */
function pruneDuplicateWindowProjections(
  keep: TmuxWindowState,
  connectionKey: string | undefined
) {
  if (!connectionKey) {
    return;
  }

  const terminals = useTerminalStore.getState().sessions;
  for (const [terminalId, terminal] of Object.entries(terminals)) {
    if (
      terminalId === keep.terminalId
      || terminal.backendKind !== "tmux-window"
      || terminal.tmuxWindowId !== keep.windowId
      || terminal.tmuxConnectionKey !== connectionKey
      || (terminal.tmuxControlSessionId && controlSessions.has(terminal.tmuxControlSessionId))
    ) {
      continue;
    }

    const layout = useLayoutStore.getState().layouts[terminalId];
    const paneTerminalIds = layout ? findTerminalIds(layout) : [];
    const nodeId = findNodeByTerminalId(useProjectStore.getState().nodes, terminalId)?.nodeId;
    // Removing the tab being looked at otherwise lands on whichever tab the
    // store happens to list last. The copy that is being kept shows the same
    // window, so it is the one place the user expects to still be.
    const activeTerminalId = useTerminalStore.getState().activeTerminalId;
    const wasLookingAtThisCopy =
      activeTerminalId === terminalId
      || (activeTerminalId !== null && paneTerminalIds.includes(activeTerminalId));
    debugLog("tmux.session", "prune duplicate window projection", {
      windowId: keep.windowId,
      connectionKey,
      keptTerminalId: keep.terminalId,
      removedTerminalId: terminalId,
      removedNodeId: nodeId ?? null,
      removedPaneTerminalIds: paneTerminalIds,
      title: terminal.title,
    });

    // The copy going may be the one the user set up -- the older one, from
    // before a reconnect -- so what they set on it, and where they put it,
    // moves to the copy that stays rather than going with it.
    const keptSession = useTerminalStore.getState().sessions[keep.terminalId];
    const carried = keptSession ? carryOverTabSettings(terminal, keptSession) : {};
    if (Object.keys(carried).length > 0) {
      useTerminalStore.getState().patchSession(keep.terminalId, carried);
    }
    const tookPlace = nodeId ? moveWindowNodeIntoPlaceOf(keep.nodeId, nodeId) : false;
    if (Object.keys(carried).length > 0 || tookPlace) {
      debugLog("tmux.session", "carried duplicate window settings over", {
        windowId: keep.windowId,
        keptTerminalId: keep.terminalId,
        removedTerminalId: terminalId,
        settings: Object.keys(carried),
        tookPlace,
      });
    }

    for (const paneTerminalId of paneTerminalIds) {
      disposePaneTerminal(paneTerminalId, {
        windowId: keep.windowId,
        reason: "duplicate-window-projection",
      });
    }
    if (nodeId) {
      removeWindowNodeFromAllParents(nodeId);
      useProjectStore.getState().removeNode(nodeId);
    }
    useLayoutStore.getState().removeLayout(terminalId);
    useTerminalStore.getState().removeSession(terminalId);
    windowTerminalToSessionId.delete(terminalId);
    if (wasLookingAtThisCopy) {
      useTerminalStore.getState().setActiveTerminal(keep.terminalId);
    }
  }
}

function upsertWindowProjection(
  session: TmuxControlSession,
  snapshot: TmuxWindowSnapshot,
  panes: readonly TmuxPaneSnapshot[],
  options?: {
    preserveLayout?: boolean;
    captureInitialContent?: boolean;
  }
): WindowProjectionResult | null {
  ensureOptimisticCloseState(session);
  // A tab closed in an earlier run of the app, or on an earlier connection to
  // the same tmux server. The window is still alive by design, so without this
  // it would walk back in as a tab the next time anything attaches — "I closed
  // that" has to outlast the connection it was said on.
  //
  // Keyed on the server's own identity, because window ids mean nothing across
  // servers. A snapshot with no identity is matched against tombstones that
  // had none either, which is the best available answer for a tmux too old to
  // report one.
  if (
    !session.reopeningWindowIds?.has(snapshot.windowId)
    && hiddenWindowIdsForConnection(snapshot.connectionKey ?? null).includes(snapshot.windowId)
  ) {
    session.optimisticallyClosedWindowIds.add(snapshot.windowId);
  }
  if (session.optimisticallyClosedWindowIds.has(snapshot.windowId)) {
    debugLog("tmux.session", "suppress optimistically closed window projection", {
      sessionId: session.id,
      windowId: snapshot.windowId,
      title: snapshot.title,
    });
    return null;
  }

  const projectedPanes = panes.filter(
    (pane) => !session.optimisticallyClosedPaneIds.has(pane.paneId)
  );
  if (projectedPanes.length === 0) {
    debugLog("tmux.session", "skip window projection with no panes", {
      sessionId: session.id,
      windowId: snapshot.windowId,
      title: snapshot.title,
      suppressedPanes: panes.length - projectedPanes.length,
    });
    return null;
  }

  let windowState = session.windows.get(snapshot.windowId);
  const disconnectedWindowPlaceholder = !windowState
    ? findDisconnectedWindowPlaceholder(session, snapshot)
    : null;
  if (!windowState) {
    const terminalId = disconnectedWindowPlaceholder?.terminalId ?? generateId();
    const nodeId = disconnectedWindowPlaceholder?.nodeId ?? generateId();
    windowState = {
      windowId: snapshot.windowId,
      terminalId,
      nodeId,
      title: snapshot.title,
      flags: snapshot.flags,
      connectionKey: snapshot.connectionKey,
      activePaneId: null,
    };
    session.windows.set(snapshot.windowId, windowState);
    windowTerminalToSessionId.set(terminalId, session.id);

    if (disconnectedWindowPlaceholder) {
      session.transportMetadataAdopted = true;
      debugLog("tmux.session", "reuse disconnected window placeholder", {
        sessionId: session.id,
        windowId: snapshot.windowId,
        terminalId,
        nodeId,
      });
    } else {
      addSessionWithoutActivating({
        id: terminalId,
        title: snapshot.title,
        notes: "",
        cwd: undefined,
        hasDetectedActivity: false,
        lastUserInputAt: 0,
        lastOutputAt: 0,
        isNeedsAttention: false,
        isPossiblyDone: false,
        isLongInactive: false,
        isRecentlyFocused: false,
        backendKind: "tmux-window",
        tmuxControlSessionId: session.id,
        tmuxConnectionKey: snapshot.connectionKey,
        tmuxWindowId: snapshot.windowId,
      });

      addOrUpdateTreeNode(nodeId, {
        id: nodeId,
        type: "terminal",
        name: snapshot.title,
        terminalId,
        parentId: session.parentNodeId,
      });
    }
  }

  // Outside the branch above: a session recovered from the store comes back
  // with its windows already in hand, so it never takes the create-or-adopt
  // path, and that is exactly the session holding one half of a duplicate
  // saved by an earlier run.
  pruneDuplicateWindowProjections(windowState, snapshot.connectionKey);

  // A tab opened on a connection that is already up is saved with the same
  // way back as the connection's other tabs. Only ever added here: a listing
  // that comes before the way back has been worked out must not wipe one the
  // tab was saved with.
  const reconnectCommand = reconnectCommandForConnection(snapshot.connectionKey);
  useTerminalStore.getState().patchSession(windowState.terminalId, {
    title: snapshot.title,
    backendKind: "tmux-window",
    tmuxControlSessionId: session.id,
    tmuxConnectionKey: snapshot.connectionKey,
    tmuxWindowId: snapshot.windowId,
    ...(reconnectCommand ? { tmuxReconnectCommand: reconnectCommand } : {}),
  });

  useProjectStore.getState().patchNode(windowState.nodeId, {
    name: snapshot.title,
    hidden: false,
  });

  windowState.title = snapshot.title;
  windowState.flags = snapshot.flags;
  windowState.connectionKey = snapshot.connectionKey;

  const previousLayoutTerminalIds = (() => {
    const currentLayout = useLayoutStore.getState().layouts[windowState.terminalId];
    return currentLayout ? findTerminalIds(currentLayout) : [];
  })();
  const disconnectedPanePlaceholders = getDisconnectedPanePlaceholders(
    windowState.terminalId,
    snapshot.windowId,
    snapshot.connectionKey
  );
  const paneIds = new Set(projectedPanes.map((pane) => pane.paneId));
  if (windowState.activePaneId && !paneIds.has(windowState.activePaneId)) {
    windowState.activePaneId = null;
  }
  for (const pane of [...session.panes.values()]) {
    if (pane.windowId === snapshot.windowId && !paneIds.has(pane.paneId)) {
      clearPaneRenderingTimers(pane);
      session.panes.delete(pane.paneId);
      disposePaneTerminal(pane.terminalId);
    }
  }

  const layoutPanes: TmuxPaneLayoutRecord[] = [];
  const changedPaneIds = new Set<string>();
  const paneIdsNeedingInitialContent: string[] = [];
  for (const paneSnapshot of projectedPanes) {
    let paneState = session.panes.get(paneSnapshot.paneId);
    const existingPaneState = paneState;
    if (!paneState) {
      const placeholderTerminalId = disconnectedPanePlaceholders.get(paneSnapshot.paneId);
      const terminalId = placeholderTerminalId ?? generateId();
      paneState = {
        paneId: paneSnapshot.paneId,
        windowId: paneSnapshot.windowId,
        terminalId,
        left: paneSnapshot.left,
        top: paneSnapshot.top,
        width: paneSnapshot.width,
        height: paneSnapshot.height,
        isActive: paneSnapshot.isActive,
        cwd: paneSnapshot.cwd,
        cursorX: paneSnapshot.cursorX,
        cursorY: paneSnapshot.cursorY,
        cursorStaleSinceOutput: false,
        alternateOn: paneSnapshot.alternateOn,
        displayedAlternateOn: false,
        historySize: paneSnapshot.historySize,
        initialContentCaptured: false,
        lastHistoryCaptureSize: 0,
        lastHistoryRefreshAt: 0,
        lastHistoryRefreshDeferredLogAt: 0,
        historyCaptureInFlight: false,
        historyRefreshRetryTimer: null,
        historyRefreshRetryDeadline: 0,
        historyRefreshRetryAttempts: 0,
        visibleRedrawTimer: null,
        visibleRedrawReason: null,
        visibleRedrawRaceCount: 0,
        visibleRedrawRequestedAt: 0,
        backgroundViewportRefreshTimer: null,
        backgroundViewportRefreshInFlight: false,
        lastTmuxOutputAt: 0,
        layoutRedrawBarrierUntil: 0,
        layoutRedrawBarrierReason: null,
        layoutRedrawSuppressedChunks: 0,
        layoutRedrawSuppressedBytes: 0,
        layoutRedrawSuppressionLastLoggedAt: 0,
        missedOutputSinceHistoryCapture: false,
        contentClearGeneration: 0,
        outputGeneration: 0,
        inputGeneration: 0,
        alternateGeneration: 0,
        viewportSignature: null,
        viewportLines: null,
        outputActivityRevertPoint: null,
        backgroundViewportRefreshFirstRequestedAt: null,
        lastWokeLogAt: 0,
      };
      session.panes.set(paneSnapshot.paneId, paneState);
      paneTerminalToSessionId.set(terminalId, session.id);

      if (placeholderTerminalId) {
        debugLog("tmux.session", "reuse disconnected pane placeholder", {
          sessionId: session.id,
          windowId: paneSnapshot.windowId,
          paneId: paneSnapshot.paneId,
          terminalId,
        });
      } else {
        addSessionWithoutActivating({
          id: terminalId,
          title: snapshot.title,
          notes: "",
          cwd: paneSnapshot.cwd,
          hasDetectedActivity: false,
          lastUserInputAt: 0,
          lastOutputAt: 0,
          isNeedsAttention: false,
          isPossiblyDone: false,
          isLongInactive: false,
          isRecentlyFocused: false,
          backendKind: "tmux-pane",
          tmuxControlSessionId: session.id,
          tmuxConnectionKey: snapshot.connectionKey,
          tmuxWindowId: paneSnapshot.windowId,
          tmuxPaneId: paneSnapshot.paneId,
        });
      }
      ensureTerminalFrontend(terminalId);

      const buffered = session.pendingPaneOutput.get(paneSnapshot.paneId);
      if (buffered) {
        session.pendingPaneOutput.delete(paneSnapshot.paneId);
        debugLog("tmux.session", "replay buffered pane output", {
          sessionId: session.id,
          paneId: paneSnapshot.paneId,
          terminalId,
          chunks: buffered.length,
        });
        for (const value of buffered) {
          const output = unescapeTmuxOutput(value);
          noteProgramOutput(terminalId, output);
          queueTerminalOutput(terminalId, output);
        }
      }
    }
    ensurePaneHistoryCaptureState(paneState);

    if (
      existingPaneState
      && (
        existingPaneState.left !== paneSnapshot.left
        || existingPaneState.top !== paneSnapshot.top
        || existingPaneState.width !== paneSnapshot.width
        || existingPaneState.height !== paneSnapshot.height
      )
    ) {
      changedPaneIds.add(paneSnapshot.paneId);
    }

    const previousHistorySize = paneState.historySize;
    paneState.left = paneSnapshot.left;
    paneState.top = paneSnapshot.top;
    paneState.width = paneSnapshot.width;
    paneState.height = paneSnapshot.height;
    paneState.isActive = paneSnapshot.isActive;
    paneState.cwd = paneSnapshot.cwd;
    paneState.cursorX = paneSnapshot.cursorX;
    paneState.cursorY = paneSnapshot.cursorY;
    paneState.cursorStaleSinceOutput = false;
    setPaneAlternateScreen(session, paneState, paneSnapshot.alternateOn, "snapshot");
    paneState.historySize = paneSnapshot.historySize;
    // What the server remembers the pane's program saying about itself. The
    // reports themselves went past while nobody was attached, and a repaint
    // from a capture carries none of them.
    applyProgramStatusSnapshot(paneState.terminalId, paneSnapshot.programStatus);
    if (
      paneState.initialContentCaptured
      && paneState.historySize !== previousHistorySize
      && shouldCaptureAuthoritativePaneHistory(paneState)
    ) {
      debugLog("tmux.capture", "pane history coverage stale after snapshot", {
        sessionId: session.id,
        paneId: paneState.paneId,
        terminalId: paneState.terminalId,
        previousHistorySize,
        historySize: paneState.historySize,
        lastHistoryCaptureSize: paneState.lastHistoryCaptureSize,
        missedOutputSinceHistoryCapture: paneState.missedOutputSinceHistoryCapture,
      });
    }

    useTerminalStore.getState().patchSession(paneState.terminalId, {
      title: snapshot.title,
      cwd: paneSnapshot.cwd,
      backendKind: "tmux-pane",
      tmuxControlSessionId: session.id,
      tmuxConnectionKey: snapshot.connectionKey,
      tmuxWindowId: paneSnapshot.windowId,
      tmuxPaneId: paneSnapshot.paneId,
    });

    layoutPanes.push({
      paneId: paneSnapshot.paneId,
      terminalId: paneState.terminalId,
      left: paneSnapshot.left,
      top: paneSnapshot.top,
      width: paneSnapshot.width,
      height: paneSnapshot.height,
    });

    if (paneSnapshot.isActive) {
      windowState.activePaneId = paneSnapshot.paneId;
    }

    if (!paneState.initialContentCaptured && options?.captureInitialContent !== false) {
      paneIdsNeedingInitialContent.push(paneState.paneId);
    }
  }

  if (!windowState.activePaneId && projectedPanes.length > 0) {
    windowState.activePaneId = projectedPanes[0].paneId;
  }

  const nextPaneTerminalIds = new Set(layoutPanes.map((pane) => pane.terminalId));
  for (const terminalId of previousLayoutTerminalIds) {
    if (nextPaneTerminalIds.has(terminalId)) {
      continue;
    }

    const previousSession = getTerminalSession(terminalId);
    if (
      previousSession?.backendKind === "tmux-pane"
      && previousSession.tmuxWindowId === snapshot.windowId
    ) {
      debugLog("tmux.session", "remove stale pane from layout", {
        sessionId: session.id,
        windowId: snapshot.windowId,
        terminalId,
        paneId: previousSession.tmuxPaneId ?? null,
        title: snapshot.title,
      });
      paneTerminalToSessionId.delete(terminalId);
      disposeTerminalInstance(terminalId);
      useTerminalStore.getState().removeSession(terminalId);
    }
  }

  if (options?.preserveLayout) {
    debugLog("tmux.resize", "preserve user pane layout during tmux refresh", {
      sessionId: session.id,
      windowId: snapshot.windowId,
      terminalId: windowState.terminalId,
      panes: layoutPanes.length,
    });
    return {
      changedPaneIds: new Set(),
      layoutNeedsSettlement: false,
      paneIdsNeedingInitialContent,
    };
  }

  const nextLayout = buildLayoutFromTmuxPanes(layoutPanes);
  const nextLayoutTerminalIds = findTerminalIds(nextLayout);
  const layoutNeedsSettlement =
    changedPaneIds.size > 0 || !sameStringArray(previousLayoutTerminalIds, nextLayoutTerminalIds);
  setLayout(windowState.terminalId, nextLayout);
  return { changedPaneIds, layoutNeedsSettlement, paneIdsNeedingInitialContent };
}

function setFocusedTmuxPane(
  session: TmuxControlSession,
  windowId: string,
  paneId: string,
  options?: {
    allowWindowSwitch?: boolean;
    requiredActiveWindowId?: string;
  }
): boolean {
  const window = session.windows.get(windowId);
  const pane = session.panes.get(paneId);
  if (!window || !pane) {
    return false;
  }

  window.activePaneId = paneId;
  const activeTerminalId = useTerminalStore.getState().activeTerminalId;
  const activeSession = activeTerminalId ? getTerminalSession(activeTerminalId) : null;
  const belongsToWindow =
    activeTerminalId === window.terminalId
    || (
      activeSession?.tmuxControlSessionId === session.id
      && activeSession.tmuxWindowId === windowId
    );
  const canAdoptFromTransport = activeTerminalId === session.transportTerminalId;
  const canSwitchFromActiveWindow =
    activeSession?.tmuxControlSessionId === session.id
    && (
      !options?.requiredActiveWindowId
      || activeSession.tmuxWindowId === options.requiredActiveWindowId
    );
  const canSwitchWindow =
    options?.allowWindowSwitch === true
    && (
      canAdoptFromTransport
      || canSwitchFromActiveWindow
    );
  if (!belongsToWindow && !canAdoptFromTransport && !canSwitchWindow) {
    debugLog("tmux.focus", "ignore sibling window notification", {
      sessionId: session.id,
      windowId,
      paneId,
      activeTerminalId,
      activeTmuxWindowId: activeSession?.tmuxWindowId ?? null,
      requiredActiveWindowId: options?.requiredActiveWindowId ?? null,
    });
    return false;
  }

  const placement = adoptSessionPlacementFromWindow(session, window);
  useProjectStore.getState().setActiveProject(placement.projectId);
  useTerminalStore.getState().setActiveTerminal(pane.terminalId);
  focusTerminalInstance(pane.terminalId);
  return true;
}

function isPaneVisibleInActiveWindow(session: TmuxControlSession, pane: TmuxPaneState): boolean {
  const activeTerminalId = useTerminalStore.getState().activeTerminalId;
  if (!activeTerminalId) {
    return false;
  }

  if (activeTerminalId === pane.terminalId) {
    return true;
  }

  const window = session.windows.get(pane.windowId);
  if (activeTerminalId === window?.terminalId) {
    return true;
  }

  const activeSession = getTerminalSession(activeTerminalId);
  return (
    activeSession?.tmuxControlSessionId === session.id
    && activeSession.tmuxWindowId === pane.windowId
  );
}

function markPaneOutputMissedByHistoryCapture(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  bytes: number
) {
  ensurePaneHistoryCaptureState(pane);
  if (isPaneVisibleInActiveWindow(session, pane)) {
    return;
  }

  if (!pane.missedOutputSinceHistoryCapture) {
    debugLog("tmux.capture", "mark pane history stale from hidden output", {
      sessionId: session.id,
      paneId: pane.paneId,
      terminalId: pane.terminalId,
      historySize: pane.historySize,
      lastHistoryCaptureSize: pane.lastHistoryCaptureSize,
      bytes,
    });
  }
  pane.missedOutputSinceHistoryCapture = true;
}

type PaneHistoryStaleReason =
  | "hidden-output"
  | "initial-history-growth"
  | "history-shrank";

function getPaneHistoryStaleReason(
  pane: TmuxPaneState,
  options?: { ignoreCaptureInFlight?: boolean }
): PaneHistoryStaleReason | null {
  ensurePaneHistoryCaptureState(pane);
  if (
    !pane.initialContentCaptured
    || (!options?.ignoreCaptureInFlight && pane.historyCaptureInFlight)
    || pane.alternateOn
  ) {
    return null;
  }

  if (pane.lastHistoryCaptureSize === 0 && pane.historySize > 0) {
    return "initial-history-growth";
  }

  if (pane.historySize < pane.lastHistoryCaptureSize) {
    return "history-shrank";
  }

  if (pane.missedOutputSinceHistoryCapture) {
    return "hidden-output";
  }

  return null;
}

function shouldCaptureAuthoritativePaneHistory(pane: TmuxPaneState): boolean {
  return getPaneHistoryStaleReason(pane) !== null;
}

function canRefreshPaneHistoryForDisplay(
  pane: TmuxPaneState,
  displayReason: string,
  staleReason: PaneHistoryStaleReason,
  now: number
): boolean {
  if (displayReason !== "focus") {
    return false;
  }

  if (staleReason === "initial-history-growth" || pane.lastHistoryRefreshAt <= 0) {
    return true;
  }

  return now - pane.lastHistoryRefreshAt >= TMUX_HISTORY_REFRESH_COOLDOWN_MS;
}

function shouldUseFallbackHistoryCapture(
  pane: TmuxPaneState,
  staleReason: PaneHistoryStaleReason
): boolean {
  return (
    staleReason === "hidden-output"
    && pane.historySize <= 0
    && pane.lastHistoryCaptureSize <= 0
  );
}

function logDeferredPaneHistoryRefresh(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  displayReason: string,
  staleReason: PaneHistoryStaleReason,
  now: number
) {
  ensurePaneHistoryCaptureState(pane);
  if (
    pane.lastHistoryRefreshDeferredLogAt > 0
    && now - pane.lastHistoryRefreshDeferredLogAt < TMUX_HISTORY_REFRESH_DEFER_LOG_INTERVAL_MS
  ) {
    return;
  }

  pane.lastHistoryRefreshDeferredLogAt = now;
  debugLog("tmux.capture", "defer pane history refresh", {
    sessionId: session.id,
    paneId: pane.paneId,
    terminalId: pane.terminalId,
    displayReason,
    staleReason,
    historySize: pane.historySize,
    lastHistoryCaptureSize: pane.lastHistoryCaptureSize,
    lastHistoryRefreshAt: pane.lastHistoryRefreshAt,
    cooldownMs: TMUX_HISTORY_REFRESH_COOLDOWN_MS,
    missedOutputSinceHistoryCapture: pane.missedOutputSinceHistoryCapture,
  });
}

function getPaneHistoryRetryDelayMs(pane: TmuxPaneState): number {
  // Always the background schedule. Unlike the initial capture, this one is
  // repairing scrollback the user is not staring at, so the long backoff is
  // the right answer even for the visible pane.
  return computeCaptureRetryDelayMs({
    attempts: pane.historyRefreshRetryAttempts,
    paneIsVisible: false,
  });
}

function clearPaneHistoryRefreshRetry(pane: TmuxPaneState) {
  ensurePaneHistoryCaptureState(pane);
  if (pane.historyRefreshRetryTimer !== null) {
    window.clearTimeout(pane.historyRefreshRetryTimer);
    pane.historyRefreshRetryTimer = null;
  }
  pane.historyRefreshRetryDeadline = 0;
}

function clearPaneVisibleRedraw(pane: TmuxPaneState) {
  ensurePaneHistoryCaptureState(pane);
  if (pane.visibleRedrawTimer !== null) {
    window.clearTimeout(pane.visibleRedrawTimer);
    pane.visibleRedrawTimer = null;
  }
  pane.visibleRedrawReason = null;
  pane.visibleRedrawRequestedAt = 0;
}

function clearPaneBackgroundViewportRefresh(pane: TmuxPaneState) {
  ensurePaneHistoryCaptureState(pane);
  if (pane.backgroundViewportRefreshTimer !== null) {
    window.clearTimeout(pane.backgroundViewportRefreshTimer);
    pane.backgroundViewportRefreshTimer = null;
  }
}

function getVisibleRedrawRetryDelayMs(pane: TmuxPaneState, requestedDelayMs: number): number {
  ensurePaneHistoryCaptureState(pane);
  if (pane.visibleRedrawRaceCount <= 0) {
    return requestedDelayMs;
  }

  const exponent = Math.min(Math.max(0, pane.visibleRedrawRaceCount - 1), 4);
  return Math.max(
    requestedDelayMs,
    Math.min(TMUX_VISIBLE_REDRAW_RETRY_MS * 2 ** exponent, TMUX_VISIBLE_REDRAW_RETRY_MAX_MS)
  );
}

function shouldRequireQuietPaneOutputForVisibleRedraw(reason: string): boolean {
  return (
    reason.includes("output-settle")
    || reason.includes("raced-output")
    || reason.includes("history-in-flight")
    || reason.includes("layout-redraw-barrier")
  );
}

function getVisibleRedrawQuietDelayMs(pane: TmuxPaneState, reason: string, now: number): number {
  ensurePaneHistoryCaptureState(pane);
  if (
    !shouldRequireQuietPaneOutputForVisibleRedraw(reason)
    || pane.lastTmuxOutputAt <= 0
  ) {
    return 0;
  }

  // Waiting for quiet is an optimisation, not a precondition: it avoids
  // fighting a TUI mid-redraw. A pane running a spinner never goes quiet, so
  // an unbounded wait would defer the repair forever and leave the corrupted
  // frame on screen. Past the deadline, repair anyway.
  if (
    pane.visibleRedrawRequestedAt > 0
    && now - pane.visibleRedrawRequestedAt >= TMUX_VISIBLE_REDRAW_QUIET_DEADLINE_MS
  ) {
    return 0;
  }

  const quietForMs = now - pane.lastTmuxOutputAt;
  return quietForMs >= TMUX_VISIBLE_REDRAW_QUIET_MS
    ? 0
    : TMUX_VISIBLE_REDRAW_QUIET_MS - quietForMs;
}

function flushPaneLayoutRedrawSuppressionSummary(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  reason: string
) {
  ensurePaneHistoryCaptureState(pane);
  if (pane.layoutRedrawSuppressedChunks <= 0) {
    return;
  }

  debugLog("tmux.capture", "layout redraw output suppression summary", {
    sessionId: session.id,
    paneId: pane.paneId,
    terminalId: pane.terminalId,
    reason,
    barrierReason: pane.layoutRedrawBarrierReason,
    chunks: pane.layoutRedrawSuppressedChunks,
    bytes: pane.layoutRedrawSuppressedBytes,
  });
  pane.layoutRedrawSuppressedChunks = 0;
  pane.layoutRedrawSuppressedBytes = 0;
  pane.layoutRedrawSuppressionLastLoggedAt = Date.now();
}

function beginPaneLayoutRedrawBarrier(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  reason: string
) {
  ensurePaneHistoryCaptureState(pane);
  const now = Date.now();
  const nextUntil = now + TMUX_LAYOUT_REDRAW_BARRIER_MS;
  if (
    pane.layoutRedrawBarrierUntil >= nextUntil
    && pane.layoutRedrawBarrierReason === reason
  ) {
    return;
  }

  pane.layoutRedrawBarrierUntil = Math.max(pane.layoutRedrawBarrierUntil, nextUntil);
  pane.layoutRedrawBarrierReason = reason;
  debugLog("tmux.capture", "begin layout redraw barrier", {
    sessionId: session.id,
    paneId: pane.paneId,
    terminalId: pane.terminalId,
    reason,
    expiresInMs: pane.layoutRedrawBarrierUntil - now,
    outputGeneration: pane.outputGeneration,
  });
}

function beginWindowLayoutRedrawBarrier(
  session: TmuxControlSession,
  windowId: string,
  reason: string
) {
  // The failure mode this protects against is subtle: tmux sends output as
  // cursor-relative byte streams, while Dispatcher resizes xterm and then
  // replays an absolute capture. If those streams are written during the
  // resize/replay window, later relative moves can land on the wrong local row.
  // We only fence panes that are actually visible; parked panes already drop
  // live output and will be restored from capture when focused.
  for (const pane of session.panes.values()) {
    if (pane.windowId === windowId && isPaneVisibleInActiveWindow(session, pane)) {
      beginPaneLayoutRedrawBarrier(session, pane, reason);
    }
  }
}

function clearPaneLayoutRedrawBarrier(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  reason: string
) {
  ensurePaneHistoryCaptureState(pane);
  if (pane.layoutRedrawBarrierUntil <= 0 && pane.layoutRedrawSuppressedChunks <= 0) {
    return;
  }

  flushPaneLayoutRedrawSuppressionSummary(session, pane, reason);
  debugLog("tmux.capture", "clear layout redraw barrier", {
    sessionId: session.id,
    paneId: pane.paneId,
    terminalId: pane.terminalId,
    reason,
    barrierReason: pane.layoutRedrawBarrierReason,
  });
  pane.layoutRedrawBarrierUntil = 0;
  pane.layoutRedrawBarrierReason = null;
}

function shouldSuppressPaneOutputDuringLayoutRedraw(pane: TmuxPaneState, now: number): boolean {
  ensurePaneHistoryCaptureState(pane);
  if (pane.layoutRedrawBarrierUntil <= 0) {
    return false;
  }

  if (now <= pane.layoutRedrawBarrierUntil) {
    return true;
  }

  pane.layoutRedrawBarrierUntil = 0;
  pane.layoutRedrawBarrierReason = null;
  return false;
}

function recordLayoutRedrawSuppressedOutput(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  bytes: number,
  now: number
) {
  ensurePaneHistoryCaptureState(pane);
  pane.layoutRedrawSuppressedChunks += 1;
  pane.layoutRedrawSuppressedBytes += bytes;

  if (
    pane.layoutRedrawSuppressedChunks > 1
    && now - pane.layoutRedrawSuppressionLastLoggedAt < TMUX_LAYOUT_REDRAW_SUPPRESSION_SUMMARY_INTERVAL_MS
  ) {
    return;
  }

  flushPaneLayoutRedrawSuppressionSummary(
    session,
    pane,
    pane.layoutRedrawBarrierReason ?? "layout-redraw-barrier"
  );
}

function clearPaneRenderingTimers(pane: TmuxPaneState) {
  clearPaneHistoryRefreshRetry(pane);
  clearPaneVisibleRedraw(pane);
  clearPaneBackgroundViewportRefresh(pane);
}

function markPaneUserInput(session: TmuxControlSession, pane: TmuxPaneState, reason: string) {
  ensurePaneHistoryCaptureState(pane);
  // A capture already on its way was asked for before this input, so the frame
  // it brings back is one the user has since acted on. Moving the generation on
  // is what makes redrawVisiblePaneContent drop that frame when it lands.
  pane.inputGeneration += 1;
  // A repair that has not been sent yet is put off, not forgotten. It used to
  // be dropped here on the reasoning that the output the keystroke produces
  // would ask for another. That holds on the normal screen. On the alternate
  // screen output never asks for a repair, so the one that was owed -- for
  // output this window threw away while the tab was hidden, say -- was simply
  // gone, and the pane kept its old picture with the program's small updates
  // drawn over it.
  const owedReason = pane.visibleRedrawTimer !== null ? pane.visibleRedrawReason : null;
  clearPaneVisibleRedraw(pane);
  if (owedReason !== null) {
    schedulePaneVisibleRedraw(session, pane, owedReason, TMUX_VISIBLE_REDRAW_RETRY_MS);
  }
  debugLog("tmux.input", "invalidate visible redraws", {
    terminalId: pane.terminalId,
    paneId: pane.paneId,
    reason,
    inputGeneration: pane.inputGeneration,
  });
}

function resetPaneHistoryRefreshRetry(pane: TmuxPaneState) {
  clearPaneHistoryRefreshRetry(pane);
  pane.historyRefreshRetryAttempts = 0;
}

function schedulePaneHistoryRefreshRetry(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  reason: string
) {
  ensurePaneHistoryCaptureState(pane);
  if (
    !session.controlModeActive
    || pane.alternateOn
    || !isPaneVisibleInActiveWindow(session, pane)
  ) {
    return;
  }

  const staleReason = getPaneHistoryStaleReason(pane, { ignoreCaptureInFlight: true });
  if (!staleReason) {
    resetPaneHistoryRefreshRetry(pane);
    return;
  }

  const wasAlreadyScheduled = pane.historyRefreshRetryTimer !== null;
  if (pane.historyRefreshRetryTimer !== null) {
    window.clearTimeout(pane.historyRefreshRetryTimer);
    pane.historyRefreshRetryTimer = null;
  }

  const paneId = pane.paneId;
  const terminalId = pane.terminalId;
  const now = Date.now();
  let delayMs = getPaneHistoryRetryDelayMs(pane);
  if (!wasAlreadyScheduled || pane.historyRefreshRetryDeadline <= 0) {
    pane.historyRefreshRetryDeadline = now + delayMs + TMUX_HISTORY_REFRESH_MAX_OUTPUT_DEFER_MS;
  } else {
    delayMs = Math.max(0, Math.min(delayMs, pane.historyRefreshRetryDeadline - now));
  }
  if (!wasAlreadyScheduled) {
    debugLog("tmux.capture", "schedule pane history refresh retry", {
      sessionId: session.id,
      paneId,
      terminalId,
      reason,
      staleReason,
      delayMs,
      retryAttempts: pane.historyRefreshRetryAttempts,
      historySize: pane.historySize,
      lastHistoryCaptureSize: pane.lastHistoryCaptureSize,
      missedOutputSinceHistoryCapture: pane.missedOutputSinceHistoryCapture,
    });
  }

  pane.historyRefreshRetryTimer = window.setTimeout(() => {
    const currentPane = session.panes.get(paneId);
    if (!currentPane || currentPane.terminalId !== terminalId) {
      return;
    }

    ensurePaneHistoryCaptureState(currentPane);
    currentPane.historyRefreshRetryTimer = null;
    currentPane.historyRefreshRetryDeadline = 0;
    if (
      !session.controlModeActive
      || currentPane.historyCaptureInFlight
      || currentPane.alternateOn
      || !isPaneVisibleInActiveWindow(session, currentPane)
    ) {
      return;
    }

    const currentStaleReason = getPaneHistoryStaleReason(currentPane);
    if (!currentStaleReason) {
      currentPane.historyRefreshRetryAttempts = 0;
      return;
    }

    debugLog("tmux.capture", "retry pane history refresh", {
      sessionId: session.id,
      paneId,
      terminalId,
      reason,
      staleReason: currentStaleReason,
      retryAttempts: currentPane.historyRefreshRetryAttempts,
      historySize: currentPane.historySize,
      lastHistoryCaptureSize: currentPane.lastHistoryCaptureSize,
      missedOutputSinceHistoryCapture: currentPane.missedOutputSinceHistoryCapture,
    });
    void capturePaneFullContent(session, currentPane, {
      reason: `${reason}-retry`,
      forceFallbackHistory: shouldUseFallbackHistoryCapture(currentPane, currentStaleReason),
    });
  }, delayMs);
}

function schedulePaneHistoryRefreshRetryAfterRace(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  reason: string
) {
  ensurePaneHistoryCaptureState(pane);
  pane.historyRefreshRetryAttempts += 1;
  schedulePaneHistoryRefreshRetry(session, pane, reason);
}

function scheduleBackgroundPaneViewportRefresh(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  reason: string,
  delayMs: number = TMUX_BACKGROUND_VIEWPORT_REFRESH_DEBOUNCE_MS
) {
  ensurePaneHistoryCaptureState(pane);
  if (
    !session.controlModeActive
    || !pane.initialContentCaptured
    || isPaneVisibleInActiveWindow(session, pane)
  ) {
    clearPaneBackgroundViewportRefresh(pane);
    return;
  }

  if (pane.backgroundViewportRefreshTimer !== null) {
    window.clearTimeout(pane.backgroundViewportRefreshTimer);
    pane.backgroundViewportRefreshTimer = null;
  }

  const requestedAt = Date.now();
  pane.backgroundViewportRefreshFirstRequestedAt ??= requestedAt;
  const effectiveDelayMs = resolveBackgroundRefreshDelayMs({
    requestedDelayMs: delayMs,
    waitedMs: requestedAt - pane.backgroundViewportRefreshFirstRequestedAt,
  });

  const paneId = pane.paneId;
  const terminalId = pane.terminalId;
  pane.backgroundViewportRefreshTimer = window.setTimeout(() => {
    const currentPane = session.panes.get(paneId);
    if (!currentPane || currentPane.terminalId !== terminalId) {
      return;
    }

    ensurePaneHistoryCaptureState(currentPane);
    currentPane.backgroundViewportRefreshTimer = null;
    currentPane.backgroundViewportRefreshFirstRequestedAt = null;
    if (
      !session.controlModeActive
      || !currentPane.initialContentCaptured
      || isPaneVisibleInActiveWindow(session, currentPane)
    ) {
      return;
    }

    if (currentPane.historyCaptureInFlight || currentPane.backgroundViewportRefreshInFlight) {
      scheduleBackgroundPaneViewportRefresh(
        session,
        currentPane,
        `${reason}-busy`,
        TMUX_BACKGROUND_VIEWPORT_REFRESH_RETRY_MS
      );
      return;
    }

    // Typing first. A sample is a background courtesy; a keystroke stuck
    // behind one is the thing the user feels. One sample at a time, too, so a
    // keystroke never queues behind more than one.
    const sinceInputMs = Date.now() - (lastSessionInputAt.get(session) ?? -Infinity);
    if (sinceInputMs < TMUX_BACKGROUND_REFRESH_TYPING_HOLD_MS) {
      scheduleBackgroundPaneViewportRefresh(
        session,
        currentPane,
        reason,
        TMUX_BACKGROUND_REFRESH_TYPING_HOLD_MS - sinceInputMs
      );
      return;
    }
    if ((backgroundRefreshesInFlight.get(session) ?? 0) > 0) {
      scheduleBackgroundPaneViewportRefresh(
        session,
        currentPane,
        reason,
        TMUX_BACKGROUND_REFRESH_YIELD_RETRY_MS
      );
      return;
    }

    debugLog("tmux.capture", "background pane viewport refresh", {
      sessionId: session.id,
      paneId,
      terminalId,
      reason,
      outputGeneration: currentPane.outputGeneration,
      alternateOn: currentPane.alternateOn,
    });
    currentPane.backgroundViewportRefreshInFlight = true;
    backgroundRefreshesInFlight.set(session, (backgroundRefreshesInFlight.get(session) ?? 0) + 1);
    void redrawVisiblePaneContent(session, currentPane, reason, {
      allowParkedWrite: true,
      backgroundRefresh: true,
    }).finally(() => {
      backgroundRefreshesInFlight.set(
        session,
        Math.max(0, (backgroundRefreshesInFlight.get(session) ?? 0) - 1)
      );
      const latestPane = session.panes.get(paneId);
      if (latestPane?.terminalId === terminalId) {
        latestPane.backgroundViewportRefreshInFlight = false;
      } else {
        currentPane.backgroundViewportRefreshInFlight = false;
      }
    });
  }, effectiveDelayMs);
}

function isTmuxOutputLikelyToNeedAuthoritativeRedraw(output: string): boolean {
  // Claude Code and many TUIs repaint by jumping the cursor around and clearing
  // individual rows. If one such burst races with focus, resize, or a previous
  // capture replay, xterm can be left with stale cells even though tmux's pane
  // grid is correct. Plain shell output should stay purely live-rendered.
  return (
    /\x1b\[[0-9;?]*[HfABCDGJK]/.test(output)
    || /\x1b\[\?2026[hl]/.test(output)
    || /\r(?!\n)/.test(output)
  );
}

function schedulePaneVisibleRedraw(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  reason: string,
  delayMs: number = TMUX_VISIBLE_REDRAW_SETTLE_MS
) {
  ensurePaneHistoryCaptureState(pane);
  if (!session.controlModeActive || !isPaneVisibleInActiveWindow(session, pane)) {
    clearPaneVisibleRedraw(pane);
    return;
  }

  if (pane.visibleRedrawTimer !== null) {
    window.clearTimeout(pane.visibleRedrawTimer);
    pane.visibleRedrawTimer = null;
  }
  if (pane.visibleRedrawRequestedAt === 0) {
    // Stamped once per pending repair. Deferrals that reschedule this timer
    // keep the original stamp, so the quiet-wait deadline measures how long
    // the repair has been owed rather than restarting on every deferral.
    pane.visibleRedrawRequestedAt = Date.now();
  }

  const paneId = pane.paneId;
  const terminalId = pane.terminalId;
  const nextDelayMs = getVisibleRedrawRetryDelayMs(pane, delayMs);
  pane.visibleRedrawReason = reason;
  pane.visibleRedrawTimer = window.setTimeout(() => {
    const currentPane = session.panes.get(paneId);
    if (!currentPane || currentPane.terminalId !== terminalId) {
      return;
    }

    ensurePaneHistoryCaptureState(currentPane);
    currentPane.visibleRedrawTimer = null;
    currentPane.visibleRedrawReason = null;
    if (!session.controlModeActive || !isPaneVisibleInActiveWindow(session, currentPane)) {
      return;
    }

    const quietDelayMs = getVisibleRedrawQuietDelayMs(currentPane, reason, Date.now());
    if (quietDelayMs > 0) {
      schedulePaneVisibleRedraw(session, currentPane, reason, quietDelayMs);
      return;
    }

    if (currentPane.historyCaptureInFlight) {
      schedulePaneVisibleRedraw(
        session,
        currentPane,
        `${reason}-history-in-flight`,
        TMUX_VISIBLE_REDRAW_RETRY_MS
      );
      return;
    }

    // The repair is running now; a retry it schedules starts its own
    // quiet-wait deadline rather than inheriting an already-expired one.
    currentPane.visibleRedrawRequestedAt = 0;
    debugLog("tmux.capture", "repair visible pane after settled output", {
      sessionId: session.id,
      paneId,
      terminalId,
      reason,
      outputGeneration: currentPane.outputGeneration,
      inputGeneration: currentPane.inputGeneration,
      alternateOn: currentPane.alternateOn,
      alternateGeneration: currentPane.alternateGeneration,
    });
    void redrawVisiblePaneContent(session, currentPane, reason).catch((error) => {
      debugLogError("tmux.capture", "settled pane redraw failed", error);
    });
  }, nextDelayMs);
}

/**
 * Say that the far end has stopped speaking control mode, once.
 *
 * Everything queued is failed so the awaiting code unwinds instead of hanging,
 * and the panes are told in the only place the user is looking — their own
 * screen. Nothing is torn down: the session, its windows and its terminals all
 * stay, because the connection may well come back and because two earlier
 * versions of this detector destroyed sessions that were alive.
 */
function markControlStreamStalled(session: TmuxControlSession, reason: string) {
  if (session.controlStreamStalledSince !== null) {
    return;
  }
  session.controlStreamStalledSince = Date.now();

  const pending = session.pendingCommands;
  session.pendingCommands = [];
  // Abandoned, but still owed an answer.
  //
  // Giving up on a command does not tell tmux to stop working on it. A laptop
  // that slept for three and a half minutes came back to eighty-eight reply
  // blocks in one breath -- tmux had gone on answering the whole time -- and
  // the first four of them were handed to four commands queued seconds
  // earlier, because the queue had been emptied and those were now at its
  // head. Their `%begin` timestamps say it plainly: replies stamped 17:52:46
  // paired with commands sent at 17:56:16.
  //
  // Everything after that is a reply answering the wrong question. One of
  // them put eight windows' panes into one tab's layout.
  //
  // So owe them. This is the same debt the resume nudge already records, for
  // the same reason: a block nobody is waiting for must be counted off rather
  // than handed to whoever is next in line.
  session.unmatchedBlocksOwed = (session.unmatchedBlocksOwed ?? 0) + pending.length;
  if (pending.length > 0) {
    session.unmatchedBlocksOwedUntil = Date.now() + TMUX_OWED_REPLY_WINDOW_MS;
  }
  debugLog("tmux.session", "control stream is no longer answering", {
    sessionId: session.id,
    transportTerminalId: session.transportTerminalId,
    reason,
    abandonedCommands: pending.length,
    oldestCommand: pending[0]?.command ?? null,
  });
  recordSessionEvent("tmux-control-stream-stalled", {
    terminalId: session.transportTerminalId,
    reason,
    abandonedCommands: pending.length,
  });
  for (const command of pending) {
    command.reject(new Error("tmux control stream is not answering"));
  }

  const notice = buildControlStreamStalledNotice(
    `ssh ${session.transportTitle || "the host"} and run \`smux -CC a\` (or \`tmux -CC a\`)`
  );
  for (const pane of session.panes.values()) {
    // Written, but not counted. This is Dispatcher talking, not the program:
    // the same reason the recovery below suppresses the repaint, applied to
    // the other end of the stall. Counted, one hiccup marked every pane on the
    // server as having just produced output -- nine tabs in the same second,
    // eight of which claimed attention together twenty seconds later, none of
    // which had run anything. And it lands where nothing can take it back:
    // there is no capture to compare a notice against, so the decoration
    // filter never sees it.
    queueTerminalOutput(pane.terminalId, notice, {
      allowParkedWrite: true,
      recordActivity: false,
    });
  }
}

/** Control-mode traffic means the far end is back; a wrong guess costs nothing. */
function noteControlStreamAlive(session: TmuxControlSession) {
  if (session.controlStreamStalledSince === null) {
    return;
  }
  debugLog("tmux.session", "control stream is answering again", {
    sessionId: session.id,
    transportTerminalId: session.transportTerminalId,
    stalledForMs: Date.now() - session.controlStreamStalledSince,
    panes: session.panes.size,
  });
  session.controlStreamStalledSince = null;

  // Coming back means every pane in the session is repainted from a fresh
  // capture, and a repaint is a visual change whether or not anything in the
  // pane changed. The status sampler cannot tell the two apart, so a stall
  // lasting a single second turned every tab on the server green at once --
  // five of them, in the same second, none of which had produced any output.
  //
  // The same suppression a resize uses, for the same reason: this is a repaint
  // Dispatcher caused, not news from the program.
  markStatusResizeSuppression(
    getTmuxSessionStatusTerminalIds(session),
    "control-stream-recovered"
  );
}

const controlStreamStallChecks = new Map<TmuxControlSession, ReturnType<typeof setTimeout>>();

/**
 * How often to look at a queue that is waiting on replies. A look is cheap and
 * the limit itself is a minute; this only bounds how late past that minute the
 * stall is noticed.
 */
const CONTROL_STREAM_STALL_CHECK_MS = 5_000;

/**
 * Keep looking while anything is waiting on a reply.
 *
 * The check in `sendCommand` only runs when something new is queued. A paste
 * waits on its own reply and holds the pane's typing until it gets one, so
 * nothing new is queued for that pane: one sat on "Preparing paste" for a
 * minute and a half, unable to type, until a background redraw on another
 * pane happened to queue a command and trip the detector.
 */
function scheduleControlStreamStallCheck(session: TmuxControlSession) {
  if (session.pendingCommands.length === 0 || controlStreamStallChecks.has(session)) {
    return;
  }
  controlStreamStallChecks.set(session, setTimeout(() => {
    controlStreamStallChecks.delete(session);
    if (
      controlSessions.get(session.id) !== session
      || session.controlStreamStalledSince !== null
    ) {
      return;
    }
    if (
      hasControlStreamStalled({
        pendingCommandCount: session.pendingCommands.length,
        oldestPendingSentAt: session.pendingCommands[0]?.sentAt ?? null,
        now: Date.now(),
      })
    ) {
      markControlStreamStalled(session, "no reply to a queued command");
      return;
    }
    scheduleControlStreamStallCheck(session);
  }, CONTROL_STREAM_STALL_CHECK_MS));
}

const controlStreamHeartbeats = new Map<TmuxControlSession, ReturnType<typeof setTimeout>>();

/**
 * Ask a silent connection whether it is still there.
 *
 * Armed by traffic and by nothing else, so a session that has gone is not
 * asked forever: a heartbeat that is never answered leaves a command pending,
 * the stall check takes it from there, and only traffic arms the next one.
 */
function scheduleControlStreamHeartbeat(session: TmuxControlSession) {
  if (controlStreamHeartbeats.has(session)) {
    return;
  }
  const delayMs = Math.max(
    1_000,
    session.lastControlTrafficAt + TMUX_HEARTBEAT_IDLE_MS - Date.now()
  );
  controlStreamHeartbeats.set(session, setTimeout(() => {
    controlStreamHeartbeats.delete(session);
    if (
      controlSessions.get(session.id) !== session
      || !session.controlModeActive
      || session.controlStreamStalledSince !== null
    ) {
      return;
    }
    if (
      !shouldSendHeartbeat({
        pendingCommandCount: session.pendingCommands.length,
        lastTrafficAt: session.lastControlTrafficAt,
        now: Date.now(),
      })
    ) {
      // Traffic since, or a command already out that will answer the same
      // question. Either way traffic re-arms this; a pending command that never
      // answers is the stall check's business.
      if (session.pendingCommands.length === 0) {
        scheduleControlStreamHeartbeat(session);
      }
      return;
    }
    void sendCommand(session, 'display-message -p "#{session_id}"').catch(() => {});
  }, delayMs));
}

/**
 * Whether typing into this session would only queue behind a dead connection.
 *
 * Returns how long it has been quiet, or null when typing can go.
 */
function controlStreamInputHoldMs(session: TmuxControlSession, now: number): number | null {
  if (session.controlStreamStalledSince !== null) {
    return now - Math.min(session.controlStreamStalledSince, session.lastControlTrafficAt);
  }
  const oldestPendingSentAt = session.pendingCommands[0]?.sentAt ?? null;
  if (
    isControlStreamQuiet({
      oldestPendingSentAt,
      lastTrafficAt: session.lastControlTrafficAt,
      now,
    })
  ) {
    return now - (oldestPendingSentAt ?? now);
  }
  return null;
}

/**
 * Hold typing that would go into a connection that is not moving, and say so.
 *
 * Returns whether the input was held.
 */
function holdInputForQuietControlStream(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  data: string,
  kind: "send-keys" | "paste"
): boolean {
  const quietForMs = controlStreamInputHoldMs(session, Date.now());
  if (quietForMs === null) {
    return false;
  }
  debugLog("tmux.input", "held input for a quiet connection", {
    sessionId: session.id,
    paneId: pane.paneId,
    terminalId: pane.terminalId,
    kind,
    quietForMs,
    stalled: session.controlStreamStalledSince !== null,
    pendingCommands: session.pendingCommands.length,
    bytes: data.length,
  });
  if (!session.inputHeldPaneIds.has(pane.paneId)) {
    session.inputHeldPaneIds.add(pane.paneId);
    // Dispatcher talking, not the program; see markControlStreamStalled.
    queueTerminalOutput(pane.terminalId, buildInputHeldNotice(quietForMs), {
      allowParkedWrite: true,
      recordActivity: false,
    });
  }
  return true;
}

async function sendCommand(
  session: TmuxControlSession,
  command: string,
  options?: { onSettle?: (lines: string[]) => void }
): Promise<string[]> {
  if (
    !session.controlModeActive
    || controlSessions.get(session.id) !== session
  ) {
    debugLog("tmux.command", "skip inactive session", {
      sessionId: session.id,
      transportTerminalId: session.transportTerminalId,
      command,
    });
    throw new Error(`tmux control session is no longer active: ${session.id}`);
  }

  if (
    hasControlStreamStalled({
      pendingCommandCount: session.pendingCommands.length,
      oldestPendingSentAt: session.pendingCommands[0]?.sentAt ?? null,
      now: Date.now(),
    })
  ) {
    markControlStreamStalled(session, "no reply to a queued command");
  }
  if (session.controlStreamStalledSince !== null) {
    // Writing more would only add to a queue nothing is reading, which is how
    // one session accumulated thirty-five commands over half an hour.
    throw new Error(`tmux control stream is not answering: ${session.id}`);
  }

  debugLog("tmux.command", "queue", {
    sessionId: session.id,
    transportTerminalId: session.transportTerminalId,
    command,
    pendingCommands: session.pendingCommands.length + 1,
    activeCommand: session.currentCommand?.pending?.command ?? null,
  });

  return new Promise<string[]>((resolve, reject) => {
    const pending: PendingCommand = {
      command,
      sentAt: Date.now(),
      resolve,
      reject,
      onSettle: options?.onSettle,
    };
    session.pendingCommands.push(pending);
    scheduleControlStreamStallCheck(session);
    writeTerminal(session.transportTerminalId, `${command}\n`).catch((error) => {
      session.pendingCommands = session.pendingCommands.filter((entry) => entry !== pending);
      debugLog("tmux.command", "write failed", {
        sessionId: session.id,
        transportTerminalId: session.transportTerminalId,
        command,
        error: error instanceof Error ? error.message : String(error),
      });
      reject(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

interface PaneCursorReading {
  cursorX: number;
  cursorY: number;
  /**
   * tmux's history size and the pane's height, from a query that ran in the
   * same drain as the capture it is for. Null from any other source: both can
   * change with no output to say so -- a cleared history, a resize, another
   * client -- so a remembered pair is not known to describe the capture.
   */
  geometry: { historySize: number; height: number } | null;
}

function parsePaneCursorLine(line: string): PaneCursorReading | null {
  const [cursorXRaw, cursorYRaw, historySizeRaw, heightRaw] = line.split("\t");
  const cursorX = Number.parseInt(cursorXRaw ?? "", 10);
  const cursorY = Number.parseInt(cursorYRaw ?? "", 10);
  if (!Number.isFinite(cursorX) || !Number.isFinite(cursorY)) {
    return null;
  }
  const historySize = Number.parseInt(historySizeRaw ?? "", 10);
  const height = Number.parseInt(heightRaw ?? "", 10);
  return {
    cursorX: Math.max(0, cursorX),
    cursorY: Math.max(0, cursorY),
    geometry:
      Number.isFinite(historySize) && Number.isFinite(height) && height > 0
        ? { historySize: Math.max(0, historySize), height }
        : null,
  };
}

function setPaneAlternateScreen(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  alternateOn: boolean,
  source: string
) {
  ensurePaneHistoryCaptureState(pane);
  if (pane.alternateOn === alternateOn) {
    return;
  }

  pane.alternateOn = alternateOn;
  pane.alternateGeneration += 1;
  clearPaneVisibleRedraw(pane);
  debugLog("tmux.capture", "pane alternate screen mode changed", {
    sessionId: session.id,
    paneId: pane.paneId,
    terminalId: pane.terminalId,
    alternateOn: pane.alternateOn,
    alternateGeneration: pane.alternateGeneration,
    source,
  });
}

function updatePaneAlternateScreenFromOutput(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  output: string
) {
  let nextAlternateOn = pane.alternateOn;
  let sawAlternateMode = false;
  const privateModePattern = /\x1b\[\?([0-9;]+)([hl])/g;

  for (const match of output.matchAll(privateModePattern)) {
    const modes = match[1].split(";");
    if (!modes.some((mode) => mode === "47" || mode === "1047" || mode === "1049")) {
      continue;
    }
    sawAlternateMode = true;
    nextAlternateOn = match[2] === "h";
  }

  if (!sawAlternateMode) {
    return;
  }

  setPaneAlternateScreen(session, pane, nextAlternateOn, "output");
}

function buildPaneReplayOutput(options: {
  pane: TmuxPaneState;
  content: string;
  cursorX: number;
  cursorY: number;
  clearScrollback: boolean;
}): string {
  const screenModePrefix = options.pane.alternateOn === options.pane.displayedAlternateOn
    ? ""
    : options.pane.alternateOn
      ? "\u001b[?1049h"
      : "\u001b[?1049l";
  const clearScrollbackSequence = options.clearScrollback ? "\u001b[3J" : "";
  const cursorRow = Math.max(1, Math.floor(options.cursorY) + 1);
  const cursorCol = Math.max(1, Math.floor(options.cursorX) + 1);
  return `${screenModePrefix}\u001b[0m\u001b[?7l\u001b[H\u001b[2J${clearScrollbackSequence}${options.content}\u001b[?7h\u001b[0m\u001b[${cursorRow};${cursorCol}H`;
}

/**
 * Queue the cursor query without awaiting it, so the caller can put the capture
 * behind it in the same tmux command queue drain.
 *
 * The two have to travel together. tmux runs queued commands back to back and
 * only flushes pane output between drains, so replies queued together describe
 * the same pane state. Awaiting the capture and *then* asking for the cursor
 * opens a whole round trip in between, and any output landing in it makes the
 * capture stale — which on a pane that emits continuously is every single
 * attempt, so the repair can never complete.
 *
 * Ordering the cursor first also means it has already settled by the time the
 * capture's staleness check runs, so an abort never strands a queued command.
 */
function beginPaneCursorQuery(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  options?: {
    // Ask even when the cursor is known: the reply also says how much history
    // the pane has and how tall it is, which a capture reaching into
    // scrollback needs from its own drain.
    always?: boolean;
  }
): Promise<string[]> | null {
  ensurePaneHistoryCaptureState(pane);
  if (!pane.cursorStaleSinceOutput && !options?.always) {
    return null;
  }

  const pending = sendCommand(session, buildTmuxPaneCursorCommand(pane.paneId));
  // An early abort can leave this unawaited. Keep a handler attached so it
  // never surfaces as an unhandled rejection; awaiting it later still sees the
  // error.
  pending.catch(() => {});
  return pending;
}

async function resolvePaneCursorForCapture(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  outputGeneration: number,
  reason: string,
  options?: {
    outputRaceRepair?: "history" | "visible" | "background";
    // Return the freshly queried cursor even when pane output raced the
    // query instead of aborting the replay. Used by initial captures, where
    // a best-effort replay beats leaving the pane blank on a busy stream.
    acceptRacedCursor?: boolean;
    // A cursor query the caller already queued via beginPaneCursorQuery.
    pendingCursorLines?: Promise<string[]> | null;
  }
): Promise<PaneCursorReading | null> {
  ensurePaneHistoryCaptureState(pane);
  const pendingCursorLines = options?.pendingCursorLines ?? null;
  if (!pendingCursorLines && !pane.cursorStaleSinceOutput) {
    return {
      cursorX: pane.cursorX,
      cursorY: pane.cursorY,
      geometry: null,
    };
  }

  debugLog("tmux.capture", "refresh stale pane cursor for replay", {
    sessionId: session.id,
    paneId: pane.paneId,
    terminalId: pane.terminalId,
    reason,
    outputGeneration,
    cachedCursorX: pane.cursorX,
    cachedCursorY: pane.cursorY,
  });

  const lines = await (
    pendingCursorLines ?? sendCommand(session, buildTmuxPaneCursorCommand(pane.paneId))
  );
  const currentPane = session.panes.get(pane.paneId);
  if (currentPane?.terminalId !== pane.terminalId) {
    debugLog("tmux.capture", "skip cursor refresh for stale pane", {
      sessionId: session.id,
      paneId: pane.paneId,
      terminalId: pane.terminalId,
      reason,
    });
    return null;
  }
  ensurePaneHistoryCaptureState(currentPane);
  if (currentPane.outputGeneration !== outputGeneration && !options?.acceptRacedCursor) {
    if (options?.outputRaceRepair === "visible") {
      currentPane.visibleRedrawRaceCount += 1;
    }
    debugLog("tmux.capture", "pane replay cursor refresh raced output", {
      sessionId: session.id,
      paneId: pane.paneId,
      terminalId: pane.terminalId,
      reason,
      outputGeneration,
      currentOutputGeneration: currentPane.outputGeneration,
      visibleRedrawRaceCount: currentPane.visibleRedrawRaceCount,
    });
    if (options?.outputRaceRepair === "history") {
      currentPane.missedOutputSinceHistoryCapture = true;
      schedulePaneHistoryRefreshRetryAfterRace(
        session,
        currentPane,
        `${reason}-cursor-raced-output`
      );
    } else if (options?.outputRaceRepair === "visible") {
      schedulePaneVisibleRedraw(
        session,
        currentPane,
        `${reason}-cursor-raced-output`,
        TMUX_VISIBLE_REDRAW_RETRY_MS
      );
    } else if (options?.outputRaceRepair === "background") {
      scheduleBackgroundPaneViewportRefresh(
        session,
        currentPane,
        `${reason}-cursor-raced-output`,
        TMUX_BACKGROUND_VIEWPORT_REFRESH_RETRY_MS
      );
    }
    return null;
  }

  const parsed = parsePaneCursorLine(lines[0] ?? "");
  if (!parsed) {
    debugLog("tmux.capture", "pane cursor refresh parse failed", {
      sessionId: session.id,
      paneId: pane.paneId,
      terminalId: pane.terminalId,
      reason,
      response: previewDebugText(lines.join("\n"), 120),
    });
    return {
      cursorX: currentPane.cursorX,
      cursorY: currentPane.cursorY,
      geometry: null,
    };
  }

  currentPane.cursorX = parsed.cursorX;
  currentPane.cursorY = parsed.cursorY;
  currentPane.cursorStaleSinceOutput = false;
  // Only a query queued ahead of the capture shares its drain.
  return pendingCursorLines ? parsed : { ...parsed, geometry: null };
}

function clearInitialPaneCaptureQueue(session: TmuxControlSession) {
  ensureInitialPaneCaptureState(session);
  if (session.initialPaneCaptureTimer !== null) {
    window.clearTimeout(session.initialPaneCaptureTimer);
    session.initialPaneCaptureTimer = null;
  }
  session.pendingInitialPaneCaptures = [];
}

function scheduleInitialPaneCaptureFlush(session: TmuxControlSession, delayMs: number) {
  ensureInitialPaneCaptureState(session);
  if (session.initialPaneCaptureTimer !== null) {
    if (delayMs > 0) {
      return;
    }
    window.clearTimeout(session.initialPaneCaptureTimer);
  }

  session.initialPaneCaptureTimer = window.setTimeout(() => {
    session.initialPaneCaptureTimer = null;
    flushInitialPaneCaptureQueue(session);
  }, delayMs);
}

function queueInitialPaneContentCapture(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  options?: {
    priority?: boolean;
    reason?: string;
    delayMs?: number;
  }
) {
  ensureInitialPaneCaptureState(session);
  if (pane.initialContentCaptured) {
    session.pendingInitialPaneCaptures = session.pendingInitialPaneCaptures.filter(
      (paneId) => paneId !== pane.paneId
    );
    return;
  }

  const existingIndex = session.pendingInitialPaneCaptures.indexOf(pane.paneId);
  if (existingIndex !== -1) {
    // Repeated layout/window refreshes commonly rediscover a pane while its
    // initial capture is queued. A background rediscovery must not demote the
    // active pane from the head of the queue; priority may only be upgraded.
    if (options?.priority && existingIndex > 0) {
      session.pendingInitialPaneCaptures.splice(existingIndex, 1);
      session.pendingInitialPaneCaptures.unshift(pane.paneId);
    }
    scheduleInitialPaneCaptureFlush(
      session,
      options?.delayMs
        ?? (options?.priority ? 0 : TMUX_INITIAL_CAPTURE_BACKGROUND_DELAY_MS)
    );
    return;
  }

  if (options?.priority) {
    session.pendingInitialPaneCaptures.unshift(pane.paneId);
  } else {
    session.pendingInitialPaneCaptures.push(pane.paneId);
  }

  debugLog("tmux.capture", "queue initial pane content", {
    sessionId: session.id,
    paneId: pane.paneId,
    terminalId: pane.terminalId,
    priority: Boolean(options?.priority),
    reason: options?.reason ?? null,
    delayMs: options?.delayMs ?? null,
    queuedPanes: session.pendingInitialPaneCaptures.length,
  });

  scheduleInitialPaneCaptureFlush(
    session,
    options?.delayMs
      ?? (options?.priority ? 0 : TMUX_INITIAL_CAPTURE_BACKGROUND_DELAY_MS)
  );
}

function scheduleInitialPaneContentCaptureRetryAfterRace(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  reason: string
) {
  ensurePaneHistoryCaptureState(pane);
  pane.historyRefreshRetryAttempts += 1;
  const paneIsVisible = isPaneVisibleInActiveWindow(session, pane);
  const delayMs = computeCaptureRetryDelayMs({
    attempts: pane.historyRefreshRetryAttempts,
    paneIsVisible,
  });
  queueInitialPaneContentCapture(session, pane, {
    priority: paneIsVisible,
    reason,
    delayMs,
  });
}

function flushInitialPaneCaptureQueue(session: TmuxControlSession) {
  ensureInitialPaneCaptureState(session);
  if (!controlSessions.has(session.id)) {
    return;
  }
  if (session.initialPaneCaptureActive) {
    return;
  }
  if (session.currentCommand !== null || session.pendingCommands.length > 0) {
    scheduleInitialPaneCaptureFlush(session, TMUX_INITIAL_CAPTURE_RETRY_DELAY_MS);
    return;
  }

  let pane: TmuxPaneState | null = null;
  while (session.pendingInitialPaneCaptures.length > 0) {
    const paneId = session.pendingInitialPaneCaptures.shift()!;
    const candidate = session.panes.get(paneId) ?? null;
    if (candidate && !candidate.initialContentCaptured) {
      pane = candidate;
      break;
    }
  }
  if (!pane) {
    return;
  }

  session.initialPaneCaptureActive = true;
  debugLog("tmux.capture", "flush initial pane content", {
    sessionId: session.id,
    paneId: pane.paneId,
    terminalId: pane.terminalId,
    remainingQueuedPanes: session.pendingInitialPaneCaptures.length,
  });

  void captureInitialPaneContent(session, pane).finally(() => {
    session.initialPaneCaptureActive = false;
    if (!controlSessions.has(session.id)) {
      return;
    }
    if (session.pendingInitialPaneCaptures.length > 0) {
      scheduleInitialPaneCaptureFlush(session, TMUX_INITIAL_CAPTURE_BACKGROUND_DELAY_MS);
    }
  });
}

function queueHydratedInitialPaneCaptures(
  session: TmuxControlSession,
  windowSnapshots: readonly TmuxWindowSnapshot[],
  panesByWindowId: ReadonlyMap<string, readonly TmuxPaneSnapshot[]>,
  activeWindowId: string | null,
  activePaneId: string | null
) {
  const orderedPaneIds: string[] = [];
  const seenPaneIds = new Set<string>();
  const appendPaneId = (paneId: string | null | undefined) => {
    if (!paneId || seenPaneIds.has(paneId)) {
      return;
    }
    seenPaneIds.add(paneId);
    orderedPaneIds.push(paneId);
  };

  appendPaneId(activePaneId);
  for (const pane of activeWindowId ? panesByWindowId.get(activeWindowId) ?? [] : []) {
    appendPaneId(pane.paneId);
  }

  const snapshotWindowOrder = windowSnapshots.map((snapshot) => snapshot.windowId);
  const windowOrder = session.windowOrder.length > 0 ? session.windowOrder : snapshotWindowOrder;
  for (const windowId of windowOrder) {
    if (windowId === activeWindowId) {
      continue;
    }
    for (const pane of panesByWindowId.get(windowId) ?? []) {
      appendPaneId(pane.paneId);
    }
  }
  for (const windowId of snapshotWindowOrder) {
    for (const pane of panesByWindowId.get(windowId) ?? []) {
      appendPaneId(pane.paneId);
    }
  }

  let queuedCount = 0;
  orderedPaneIds.forEach((paneId, index) => {
    const pane = session.panes.get(paneId);
    if (!pane || pane.initialContentCaptured) {
      return;
    }
    queuedCount += 1;
    queueInitialPaneContentCapture(session, pane, {
      priority: index === 0,
      reason: index === 0 ? "hydrate-active-pane" : "hydrate-background-pane",
    });
  });

  debugLog("tmux.capture", "hydrated initial pane capture queue", {
    sessionId: session.id,
    activeWindowId,
    activePaneId,
    orderedPanes: orderedPaneIds.length,
    queuedPanes: queuedCount,
  });
}

async function capturePaneFullContent(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  options: {
    initial?: boolean;
    reason: string;
    forceFallbackHistory?: boolean;
  }
) {
  ensurePaneHistoryCaptureState(pane);
  if (pane.historyCaptureInFlight) {
    return;
  }

  // Replicas are fed the pane's raw output whether or not this desktop is
  // showing it, so a replay that only repairs what this desktop skipped is
  // nothing they need. They do need telling when their copy may be wrong in a
  // way more output will not fix: a fresh attach (whatever they hold predates
  // it) or history tmux has dropped (a clear-history they still show).
  const replicaMayDiffer =
    options.initial === true
    || getPaneHistoryStaleReason(pane, { ignoreCaptureInFlight: true }) === "history-shrank";

  if (options.initial) {
    if (pane.initialContentCaptured) {
      return;
    }
    pane.initialContentCaptured = true;
  }

  pane.historyCaptureInFlight = true;
  const captureGeneration = pane.contentClearGeneration;
  const outputGeneration = pane.outputGeneration;
  const inputGeneration = pane.inputGeneration;
  const useFallbackHistory =
    options.forceFallbackHistory === true
    && !pane.alternateOn
    && pane.historySize <= pane.lastHistoryCaptureSize;
  const requestedHistorySize = useFallbackHistory ? undefined : pane.historySize;
  // What the command below asks tmux for; the alternate screen has no history.
  const requestedHistoryLines = pane.alternateOn
    ? 0
    : resolveTmuxCaptureHistoryLines(requestedHistorySize);
  debugLog(
    "tmux.capture",
    options.initial ? "initial pane content start" : "pane history refresh start",
    {
      sessionId: session.id,
      paneId: pane.paneId,
      terminalId: pane.terminalId,
      reason: options.reason,
      alternateOn: pane.alternateOn,
      historySize: pane.historySize,
      requestedHistorySize: requestedHistorySize ?? null,
      lastHistoryCaptureSize: pane.lastHistoryCaptureSize,
      lastHistoryRefreshAt: pane.lastHistoryRefreshAt,
      missedOutputSinceHistoryCapture: pane.missedOutputSinceHistoryCapture,
      cursorX: pane.cursorX,
      cursorY: pane.cursorY,
    }
  );

  try {
    // Queued ahead of the capture in the same drain; see beginPaneCursorQuery.
    // Always, when the capture reaches into scrollback: the reply is what
    // says where its history ends and its screen begins.
    const pendingCursorLines = beginPaneCursorQuery(session, pane, {
      always: requestedHistoryLines > 0,
    });
    // Output that preceded the capture's %end is already inside the capture.
    let outputGenerationAtCapture = outputGeneration;
    const lines = await sendCommand(
      session,
      buildTmuxPaneCaptureCommand({
        paneId: pane.paneId,
        alternateScreen: pane.alternateOn,
        historySize: requestedHistorySize,
      }),
      {
        onSettle: () => {
          outputGenerationAtCapture =
            session.panes.get(pane.paneId)?.outputGeneration ?? outputGeneration;
        },
      }
    );
    const currentPane = session.panes.get(pane.paneId);
    const terminal = getTerminalSession(pane.terminalId);
    if (currentPane?.terminalId !== pane.terminalId || !terminal) {
      debugLog("tmux.capture", "pane full content skipped for stale pane", {
        sessionId: session.id,
        paneId: pane.paneId,
        terminalId: pane.terminalId,
        reason: options.reason,
      });
      return;
    }
    ensurePaneHistoryCaptureState(currentPane);
    if (
      !options.initial
      && (
        currentPane.inputGeneration !== inputGeneration
        || !isPaneVisibleInActiveWindow(session, currentPane)
      )
    ) {
      debugLog("tmux.capture", "skip pane history replay after display changed", {
        sessionId: session.id,
        paneId: pane.paneId,
        terminalId: pane.terminalId,
        reason: options.reason,
        inputGeneration,
        currentInputGeneration: currentPane.inputGeneration,
        visible: isPaneVisibleInActiveWindow(session, currentPane),
      });
      // The reply was good — tmux sent the whole history — it just arrived
      // after a keystroke made it untrustworthy. Dropping it without asking
      // again left the pane believing it had captured nothing, and nothing
      // else marks a pane stale twice, so one badly timed keypress cost the
      // scrollback permanently. The raced-output branch below already retries
      // for the same reason; this one simply did not.
      schedulePaneHistoryRefreshRetryAfterRace(
        session,
        currentPane,
        `${options.reason}-display-changed`
      );
      return;
    }
    if (currentPane.contentClearGeneration !== captureGeneration) {
      debugLog("tmux.capture", "skip stale pane full content after clear", {
        sessionId: session.id,
        paneId: pane.paneId,
        terminalId: pane.terminalId,
        reason: options.reason,
        captureGeneration,
        currentGeneration: currentPane.contentClearGeneration,
      });
      return;
    }
    const racedOutput = currentPane.outputGeneration !== outputGenerationAtCapture;
    // Initial captures on a continuously-streaming pane (e.g. a TUI mid-
    // redraw right after `tmux -CC a`) can race with %output on every
    // attempt. Discarding the capture each time livelocks: the reattached
    // pane never gets its full frame and shows only the live deltas at the
    // bottom of an otherwise blank screen. After a few retries, accept the
    // slightly-stale frame and let a settled visible redraw reconcile it.
    const acceptRacedCapture =
      options.initial === true
      && currentPane.historyRefreshRetryAttempts >= TMUX_INITIAL_CAPTURE_MAX_RACE_RETRIES;
    if (racedOutput && !acceptRacedCapture) {
      if (options.initial) {
        currentPane.initialContentCaptured = false;
      }
      currentPane.missedOutputSinceHistoryCapture = true;
      debugLog("tmux.capture", "skip pane full content after raced output", {
        sessionId: session.id,
        paneId: pane.paneId,
        terminalId: pane.terminalId,
        reason: options.reason,
        outputGeneration,
        outputGenerationAtCapture,
        currentOutputGeneration: currentPane.outputGeneration,
      });
      if (options.initial) {
        scheduleInitialPaneContentCaptureRetryAfterRace(
          session,
          currentPane,
          `${options.reason}-raced-output`
        );
      } else {
        schedulePaneHistoryRefreshRetryAfterRace(
          session,
          currentPane,
          `${options.reason}-raced-output`
        );
      }
      return;
    }
    if (racedOutput) {
      debugLog("tmux.capture", "apply raced initial pane content", {
        sessionId: session.id,
        paneId: pane.paneId,
        terminalId: pane.terminalId,
        reason: options.reason,
        outputGeneration,
        currentOutputGeneration: currentPane.outputGeneration,
        retryAttempts: currentPane.historyRefreshRetryAttempts,
      });
    }

    const cursor = await resolvePaneCursorForCapture(
      session,
      currentPane,
      outputGenerationAtCapture,
      options.reason,
      {
        outputRaceRepair: "history",
        acceptRacedCursor: acceptRacedCapture,
        pendingCursorLines,
      }
    );
    if (!cursor) {
      return;
    }
    if (
      !options.initial
      && (
        currentPane.inputGeneration !== inputGeneration
        || !isPaneVisibleInActiveWindow(session, currentPane)
      )
    ) {
      debugLog("tmux.capture", "skip pane history replay after cursor refresh changed display", {
        sessionId: session.id,
        paneId: pane.paneId,
        terminalId: pane.terminalId,
        reason: options.reason,
        inputGeneration,
        currentInputGeneration: currentPane.inputGeneration,
        visible: isPaneVisibleInActiveWindow(session, currentPane),
      });
      return;
    }

    ensureTerminalFrontend(pane.terminalId);
    // Blank rows the server left off the end of the screen go back on, or the
    // screen lands that many rows below the cursor's idea of it.
    const missingRows = countMissingCaptureRows({
      capturedLines: lines.length,
      requestedHistoryLines,
      historySize: cursor.geometry?.historySize,
      paneHeight: cursor.geometry?.height,
    });
    if (missingRows > 0) {
      debugLog("tmux.capture", "restore blank rows missing from capture", {
        sessionId: session.id,
        paneId: pane.paneId,
        terminalId: pane.terminalId,
        reason: options.reason,
        missingRows,
        lines: lines.length,
        requestedHistoryLines,
        historySize: cursor.geometry?.historySize ?? null,
        paneHeight: cursor.geometry?.height ?? null,
      });
    }
    const content = unescapeTmuxOutput(lines.join("\r\n")) + "\r\n".repeat(missingRows);
    const queued = queueTerminalOutput(
      pane.terminalId,
      buildPaneReplayOutput({
        pane: currentPane,
        content,
        cursorX: cursor.cursorX,
        cursorY: cursor.cursorY,
        clearScrollback: true,
      }),
      {
        recordActivity: false,
        allowParkedWrite: true,
        replaceBufferedOutput: true,
        clearScrollbackBeforeWrite: true,
        replicaUpdate: replicaMayDiffer ? "invalidate" : "skip",
      }
    );
    if (queued) {
      currentPane.displayedAlternateOn = currentPane.alternateOn;
      currentPane.visibleRedrawRaceCount = 0;
      clearPaneVisibleRedraw(currentPane);
      clearPaneLayoutRedrawBarrier(session, currentPane, options.reason);
    }
    // Seed the screen this pane will be compared against. Without it the first
    // output after every launch has no baseline, so a spinner tick on each of
    // twenty-odd panes wakes its tab once for free. The viewport is the tail
    // of a history capture, after as much scrollback as tmux had of what was
    // asked for -- which is less than asked once a program has cleared it. The
    // number asked for stands in when tmux did not say how much it had.
    const capturedHistoryLines =
      cursor.geometry && requestedHistoryLines > 0
        ? Math.min(requestedHistoryLines, cursor.geometry.historySize)
        : requestedHistorySize;
    if (capturedHistoryLines !== undefined && lines.length > capturedHistoryLines) {
      const viewportLines = lines.slice(capturedHistoryLines);
      currentPane.viewportLines = viewportLines;
      currentPane.viewportSignature = hashViewportLines(viewportLines);
    }
    currentPane.initialContentCaptured = true;
    currentPane.lastHistoryCaptureSize = currentPane.historySize;
    currentPane.lastHistoryRefreshDeferredLogAt = 0;
    if (!options.initial) {
      currentPane.lastHistoryRefreshAt = Date.now();
    }
    if (racedOutput) {
      // The replayed frame predates output that raced the capture. Keep the
      // pane marked stale and let a settled redraw repaint the raced rows.
      currentPane.missedOutputSinceHistoryCapture = true;
      schedulePaneVisibleRedraw(session, currentPane, `${options.reason}-raced-output-replay`);
    } else {
      currentPane.missedOutputSinceHistoryCapture = false;
      resetPaneHistoryRefreshRetry(currentPane);
    }
    debugLog(
      "tmux.capture",
      options.initial ? "initial pane content complete" : "pane history refresh complete",
      {
        sessionId: session.id,
        paneId: pane.paneId,
        terminalId: pane.terminalId,
        reason: options.reason,
        lines: lines.length,
        includesHistory: !pane.alternateOn && (useFallbackHistory || pane.historySize > 0),
        historySize: currentPane.historySize,
        lastHistoryCaptureSize: currentPane.lastHistoryCaptureSize,
        lastHistoryRefreshAt: currentPane.lastHistoryRefreshAt,
      }
    );
  } catch (error) {
    if (options.initial) {
      pane.initialContentCaptured = false;
    }
    debugLogError(
      "tmux.capture",
      options.initial ? "initial pane content failed" : "pane history refresh failed",
      error
    );
  } finally {
    const currentPane = session.panes.get(pane.paneId);
    if (currentPane?.terminalId === pane.terminalId) {
      ensurePaneHistoryCaptureState(currentPane);
      currentPane.historyCaptureInFlight = false;
    } else {
      pane.historyCaptureInFlight = false;
    }
  }
}

async function captureInitialPaneContent(session: TmuxControlSession, pane: TmuxPaneState) {
  await capturePaneFullContent(session, pane, {
    initial: true,
    reason: "initial",
  });
}

/**
 * How many cells the pane's screen has, for measuring a change as a share of it.
 *
 * The pane's own width when tmux has reported one; before that, the widest
 * captured row is the best stand-in.
 */
function countViewportCells(pane: TmuxPaneState, lines: readonly string[]): number {
  const width = pane.width > 0
    ? pane.width
    : lines.reduce((widest, line) => Math.max(widest, stripViewportStyling(line).length), 0);
  return Math.max(1, lines.length) * Math.max(1, width);
}

/**
 * Decide whether output was worth waking the tab for.
 *
 * A tab's status runs on timestamps, which every byte advances whether or not
 * anything visible changed. This is the one place with a screen to check
 * against: the capture taken right after the output. If it matches the last
 * one, those bytes repainted the frame and changed nothing, and the tab goes
 * back to where it was.
 *
 * Run for every capture, not only a background one. Whether a capture was
 * scheduled in the background says nothing about whether anybody is looking
 * at the tab -- a pane can be the active one in its window while its tab sits
 * quietly behind another.
 *
 * Only ever puts a tab back — it never withholds a wake. Every uncertain case,
 * from a missing baseline to a capture that never arrives, leaves the tab
 * green: a tab left green costs a glance, and a tab wrongly cleared costs the
 * one you were waiting on.
 */
function settleOutputActivity(
  pane: TmuxPaneState,
  tabRootTerminalId: string,
  signature: string,
  previousSignature: string | null,
  previousLines: readonly string[] | null,
  lines: readonly string[]
): "adopt" | "keep" {
  const revertPoint = pane.outputActivityRevertPoint;
  pane.outputActivityRevertPoint = null;
  const cells = countViewportCells(pane, lines);
  // The tab's own setting, if it has one; otherwise the built-in rule.
  const changePercent = resolveInactivityChangePercent(
    useTerminalStore.getState().sessions[tabRootTerminalId]?.inactivityChangePercent
  );

  const verdict = resolveViewportChange({ signature, previousSignature });
  if (verdict === "unknown") {
    if (revertPoint !== null) {
      recordActivitySample(tabRootTerminalId, {
        at: Date.now(),
        kind: "baseline",
        percent: 0,
        changedRows: 0,
        changedTextRows: 0,
        changedTextChars: 0,
        digitOnlyTextRows: 0,
        cells,
        changePercent,
      });
    }
    return "adopt";
  }

  const change = verdict === "changed" && previousLines
    ? describeViewportChange(previousLines, lines)
    : null;
  const changeClass = change ? classifyViewportChange(change, { cells, changePercent }) : null;
  const decorationOnly = changeClass !== null && changeClass !== "work";
  // Nothing left on screen to call anybody over to read.
  const blankNow = isBlankViewport(lines);
  const worthWaking = !decorationOnly && !blankNow;
  const quietForMs = revertPoint === null ? 0 : Date.now() - revertPoint;

  // Only output is judged. A capture nothing wrote to -- a focus, a resize --
  // has no bearing on the tab's status, so it has no place in its history.
  if (revertPoint !== null) {
    recordActivitySample(tabRootTerminalId, {
      at: Date.now(),
      kind: verdict === "unchanged"
        ? "identical"
        : blankNow
          ? "blank"
          : changeClass === "numbers"
            ? "numbers"
            : changeClass === "small"
              ? "small"
              : "work",
      percent: change ? screenChangePercent(change, cells) : 0,
      changedRows: change?.changedRows ?? 0,
      changedTextRows: change?.changedTextRows ?? 0,
      changedTextChars: change?.changedTextChars ?? 0,
      digitOnlyTextRows: change?.digitOnlyTextRows ?? 0,
      cells,
      changePercent,
    });
  }

  if (verdict === "changed" && worthWaking) {
    // Real work. Logged when it follows a quiet spell, because that is the
    // case somebody asks about later.
    const now = Date.now();
    if (
      change
      && revertPoint !== null
      && quietForMs >= TMUX_WOKE_AFTER_QUIET_MS
      && now - pane.lastWokeLogAt >= TMUX_WOKE_LOG_INTERVAL_MS
    ) {
      pane.lastWokeLogAt = now;
      debugLog("tmux.activity", "background output woke a quiet tab", {
        paneId: pane.paneId,
        terminalId: pane.terminalId,
        quietForMs,
        changedRows: change.changedRows,
        changedChars: change.changedChars,
        changedTextRows: change.changedTextRows,
        changedTextChars: change.changedTextChars,
        totalRows: lines.length,
        firstChangedRow: change.firstChangedRow,
        before: previewDebugText(change.before, 160),
        after: previewDebugText(change.after, 160),
      });
    }
    return "adopt";
  }

  if (revertPoint !== null) {
    const terminal = getTerminalSession(pane.terminalId);
    if (terminal && terminal.lastOutputAt > revertPoint) {
      debugLog("tmux.activity", "background output was not worth waking for", {
        paneId: pane.paneId,
        terminalId: pane.terminalId,
        kind: blankNow ? "blank" : decorationOnly ? "decoration" : "identical",
        changePercent: changePercent ?? null,
        screenPercent: change ? Number(screenChangePercent(change, cells).toFixed(3)) : 0,
        changedRows: change?.changedRows ?? 0,
        changedChars: change?.changedChars ?? 0,
        changedTextRows: change?.changedTextRows ?? 0,
        changedTextChars: change?.changedTextChars ?? 0,
        firstChangedRow: change?.firstChangedRow ?? null,
        before: change ? previewDebugText(change.before, 160) : "",
        after: change ? previewDebugText(change.after, 160) : "",
        wokeAt: terminal.lastOutputAt,
        restoredTo: revertPoint,
        quietForMs,
      });
      useTerminalStore.getState().patchSession(pane.terminalId, { lastOutputAt: revertPoint });
    }
  }

  // Keep the old baseline. A spinner ticking would otherwise reset the
  // comparison every time, and a screen creeping a few characters at a time
  // would never add up to anything — measuring from where the tab last had
  // something to say is what lets drift eventually count.
  return "keep";
}

/**
 * Whether input is the terminal announcing that it gained or lost focus.
 *
 * xterm writes this by itself when a program has asked for focus events, as
 * Codex and pi do. It arrives through the same path as a keystroke.
 */
function isTerminalFocusReport(data: string): boolean {
  return data === "\u001b[I" || data === "\u001b[O";
}

/**
 * Ask again for a repair whose capture was thrown away because the user typed.
 *
 * The capture was stale; the reason it was taken is not. Whatever asked for it
 * -- focus, a resize, output that needed tidying -- left the pane owed a
 * repaint, and the programs these panes run only rewrite the cells they think
 * changed, so nothing they write later makes up for it. The branch for a
 * capture that raced output has always asked again for this reason, and so does
 * the history capture; this one returned and left the pane as it was.
 *
 * A hidden pane is left alone: its next output asks for a fresh sample, and
 * showing it asks for a repaint.
 */
function retryVisibleRedrawDroppedForInput(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  reason: string,
  options?: { backgroundRefresh?: boolean }
) {
  if (options?.backgroundRefresh) {
    return;
  }
  schedulePaneVisibleRedraw(
    session,
    pane,
    reason.includes("after-input") ? reason : `${reason}-after-input`,
    TMUX_VISIBLE_REDRAW_RETRY_MS
  );
}

async function redrawVisiblePaneContent(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  reason: string,
  options?: {
    allowParkedWrite?: boolean;
    backgroundRefresh?: boolean;
  }
) {
  ensurePaneHistoryCaptureState(pane);
  const captureGeneration = pane.contentClearGeneration;
  const outputGeneration = pane.outputGeneration;
  const inputGeneration = pane.inputGeneration;
  const alternateGeneration = pane.alternateGeneration;
  const alternateOn = pane.alternateOn;
  debugLog("tmux.capture", options?.backgroundRefresh ? "background pane viewport redraw start" : "visible pane redraw start", {
    sessionId: session.id,
    paneId: pane.paneId,
    terminalId: pane.terminalId,
    reason,
    alternateOn,
    alternateGeneration,
    inputGeneration,
    outputGeneration,
    cursorX: pane.cursorX,
    cursorY: pane.cursorY,
  });

  // Queued ahead of the capture in the same drain; see beginPaneCursorQuery.
  const pendingCursorLines = beginPaneCursorQuery(session, pane);
  // Everything tmux emitted before the capture's %end is already in the
  // capture, so only output that lands after this point makes it stale.
  let outputGenerationAtCapture = outputGeneration;
  const lines = await sendCommand(
    session,
    buildTmuxPaneCaptureCommand({
      paneId: pane.paneId,
      alternateScreen: alternateOn,
      includeHistory: false,
    }),
    {
      onSettle: () => {
        outputGenerationAtCapture =
          session.panes.get(pane.paneId)?.outputGeneration ?? outputGeneration;
      },
    }
  );
  const currentPane = session.panes.get(pane.paneId);
  const terminal = getTerminalSession(pane.terminalId);
  if (currentPane?.terminalId !== pane.terminalId || !terminal) {
    debugLog("tmux.capture", "visible pane redraw skipped for stale pane", {
      sessionId: session.id,
      paneId: pane.paneId,
      terminalId: pane.terminalId,
      reason,
    });
    return;
  }
  ensurePaneHistoryCaptureState(currentPane);
  if (currentPane.contentClearGeneration !== captureGeneration) {
    debugLog("tmux.capture", "skip stale pane redraw after clear", {
      sessionId: session.id,
      paneId: pane.paneId,
      terminalId: pane.terminalId,
      reason,
      captureGeneration,
      currentGeneration: currentPane.contentClearGeneration,
    });
    return;
  }
  if (currentPane.inputGeneration !== inputGeneration) {
    debugLog("tmux.capture", "skip visible pane redraw after user input", {
      sessionId: session.id,
      paneId: pane.paneId,
      terminalId: pane.terminalId,
      reason,
      inputGeneration,
      currentInputGeneration: currentPane.inputGeneration,
    });
    retryVisibleRedrawDroppedForInput(session, currentPane, reason, options);
    return;
  }
  if (
    currentPane.alternateGeneration !== alternateGeneration
    || currentPane.alternateOn !== alternateOn
  ) {
    debugLog("tmux.capture", "skip visible pane redraw after alternate mode change", {
      sessionId: session.id,
      paneId: pane.paneId,
      terminalId: pane.terminalId,
      reason,
      alternateOn,
      currentAlternateOn: currentPane.alternateOn,
      alternateGeneration,
      currentAlternateGeneration: currentPane.alternateGeneration,
    });
    return;
  }
  if (
    currentPane.outputGeneration !== outputGenerationAtCapture
    // A visible repair that has lost this race too many times in a row paints
    // regardless. Background refreshes keep deferring: nothing is on screen to
    // be wrong, so there is no corrupted frame to weigh against staleness.
    && !(
      !options?.backgroundRefresh
      && shouldPaintRacedVisibleRedraw(currentPane.visibleRedrawRaceCount)
    )
  ) {
    if (!options?.backgroundRefresh) {
      currentPane.visibleRedrawRaceCount += 1;
    }
    debugLog("tmux.capture", options?.backgroundRefresh ? "skip background pane viewport redraw after raced output" : "skip visible pane redraw after raced output", {
      sessionId: session.id,
      paneId: pane.paneId,
      terminalId: pane.terminalId,
      reason,
      outputGeneration,
      outputGenerationAtCapture,
      currentOutputGeneration: currentPane.outputGeneration,
      visibleRedrawRaceCount: currentPane.visibleRedrawRaceCount,
    });
    // Always reschedule. Whatever prompted this redraw — focus, resize, a
    // layout change — is a repair the pane is still owed, and the diff-
    // rendering TUIs these panes run only rewrite cells they believe changed,
    // so no later write will fix the frame on its own. Dropping the retry
    // strands the pane on a corrupted grid indefinitely.
    if (options?.backgroundRefresh) {
      scheduleBackgroundPaneViewportRefresh(
        session,
        currentPane,
        `${reason}-raced-output`,
        TMUX_BACKGROUND_VIEWPORT_REFRESH_RETRY_MS
      );
    } else {
      schedulePaneVisibleRedraw(
        session,
        currentPane,
        `${reason}-raced-output`,
        TMUX_VISIBLE_REDRAW_RETRY_MS
      );
    }
    return;
  }

  // Nothing raced this capture, so it is a true picture of the pane. Comparing
  // it with the last one is what separates a repaint from real work.
  const signature = hashViewportLines(lines);
  const previousSignature = currentPane.viewportSignature;
  const previousLines = currentPane.viewportLines;
  // Judged the same way whichever capture asked for it. This used to skip the
  // comparison for a visible redraw, reasoning that what is on screen has been
  // seen -- true of the chime, false of the tab's dot, and the two are decided
  // from the same timestamp. "Visible" here means the active pane of its
  // window, which a tab sitting quietly in the background still has: those
  // panes took this branch, had their verdict thrown away, and went green for
  // a spinner. One woke five times in a day with the filter running once.
  const adoptBaseline = settleOutputActivity(
    currentPane,
    session.windows.get(currentPane.windowId)?.terminalId ?? currentPane.terminalId,
    signature,
    previousSignature,
    previousLines,
    lines
  ) === "adopt";
  if (adoptBaseline) {
    currentPane.viewportSignature = signature;
    currentPane.viewportLines = lines;
  }

  const cursor = await resolvePaneCursorForCapture(
    session,
    currentPane,
    outputGenerationAtCapture,
    reason,
    {
      outputRaceRepair: options?.backgroundRefresh ? "background" : "visible",
      pendingCursorLines,
    }
  );
  if (!cursor) {
    return;
  }
  if (currentPane.inputGeneration !== inputGeneration) {
    debugLog("tmux.capture", "skip visible pane redraw after user input during cursor refresh", {
      sessionId: session.id,
      paneId: pane.paneId,
      terminalId: pane.terminalId,
      reason,
      inputGeneration,
      currentInputGeneration: currentPane.inputGeneration,
    });
    retryVisibleRedrawDroppedForInput(session, currentPane, reason, options);
    return;
  }
  if (
    currentPane.alternateGeneration !== alternateGeneration
    || currentPane.alternateOn !== alternateOn
  ) {
    debugLog("tmux.capture", "skip visible pane redraw after alternate mode changed during cursor refresh", {
      sessionId: session.id,
      paneId: pane.paneId,
      terminalId: pane.terminalId,
      reason,
      alternateOn,
      currentAlternateOn: currentPane.alternateOn,
      alternateGeneration,
      currentAlternateGeneration: currentPane.alternateGeneration,
    });
    return;
  }

  ensureTerminalFrontend(pane.terminalId);
  const content = unescapeTmuxOutput(lines.join("\r\n"));
  const queued = queueTerminalOutput(
    pane.terminalId,
    buildPaneReplayOutput({
      pane: currentPane,
      content,
      cursorX: cursor.cursorX,
      cursorY: cursor.cursorY,
      clearScrollback: false,
    }),
    {
      recordActivity: false,
      allowParkedWrite: options?.allowParkedWrite,
      replaceBufferedOutput: true,
      // A hidden pane is redrawn to make up for output this desktop parked;
      // replicas were sent that output as it arrived.
      replicaUpdate: options?.backgroundRefresh ? "skip" : undefined,
    }
  );
  if (queued) {
    currentPane.displayedAlternateOn = currentPane.alternateOn;
    currentPane.visibleRedrawRaceCount = 0;
    clearPaneVisibleRedraw(currentPane);
    clearPaneLayoutRedrawBarrier(session, currentPane, reason);
  }
  debugLog("tmux.capture", options?.backgroundRefresh ? "background pane viewport redraw complete" : "visible pane redraw complete", {
    sessionId: session.id,
    paneId: pane.paneId,
    terminalId: pane.terminalId,
    reason,
    lines: lines.length,
  });
}

async function refreshPaneContentForDisplay(
  session: TmuxControlSession,
  pane: TmuxPaneState,
  reason: string
) {
  ensurePaneHistoryCaptureState(pane);
  if (pane.historyCaptureInFlight) {
    debugLog("tmux.capture", "skip pane display refresh during history capture", {
      sessionId: session.id,
      paneId: pane.paneId,
      terminalId: pane.terminalId,
      reason,
    });
    return;
  }

  const staleReason = getPaneHistoryStaleReason(pane);
  if (staleReason) {
    const now = Date.now();
    if (!canRefreshPaneHistoryForDisplay(pane, reason, staleReason, now)) {
      logDeferredPaneHistoryRefresh(session, pane, reason, staleReason, now);
      await redrawVisiblePaneContent(session, pane, reason);
      return;
    }

    await capturePaneFullContent(session, pane, {
      reason,
      forceFallbackHistory: shouldUseFallbackHistoryCapture(pane, staleReason),
    });
    return;
  }

  await redrawVisiblePaneContent(session, pane, reason);
}

async function refreshPaneContentForFocus(
  session: TmuxControlSession,
  pane: TmuxPaneState
) {
  ensurePaneHistoryCaptureState(pane);
  clearPaneBackgroundViewportRefresh(pane);
  if (pane.historyCaptureInFlight) {
    debugLog("tmux.capture", "skip focus refresh during history capture", {
      sessionId: session.id,
      paneId: pane.paneId,
      terminalId: pane.terminalId,
    });
    return;
  }

  const staleReason = getPaneHistoryStaleReason(pane);
  if (!staleReason) {
    await redrawVisiblePaneContent(session, pane, "focus");
    return;
  }

  const now = Date.now();
  if (!canRefreshPaneHistoryForDisplay(pane, "focus", staleReason, now)) {
    logDeferredPaneHistoryRefresh(session, pane, "focus", staleReason, now);
    await redrawVisiblePaneContent(session, pane, "focus");
    return;
  }

  // Focus has two different jobs: make the current viewport correct now, and
  // make old scrollback complete eventually. Over SSH, a full-history capture
  // can be large enough to make tab switching feel synchronous. Paint the
  // viewport first, then let the existing history retry path repair scrollback
  // shortly after focus has returned.
  debugLog("tmux.capture", "focus viewport first, defer history refresh", {
    sessionId: session.id,
    paneId: pane.paneId,
    terminalId: pane.terminalId,
    staleReason,
    historySize: pane.historySize,
    lastHistoryCaptureSize: pane.lastHistoryCaptureSize,
    missedOutputSinceHistoryCapture: pane.missedOutputSinceHistoryCapture,
  });
  await redrawVisiblePaneContent(session, pane, "focus-viewport");
  schedulePaneHistoryRefreshRetry(session, pane, "focus-history-after-viewport");
}

function noteColourQueryAnswers(
  session: TmuxControlSession,
  snapshots: readonly TmuxWindowSnapshot[]
) {
  const answers = snapshots.find((snapshot) => snapshot.colourQueryAnswers)?.colourQueryAnswers;
  if (
    !answers
    || (session.colourQueryAnswers?.foreground === answers.foreground
      && session.colourQueryAnswers?.background === answers.background)
  ) {
    return;
  }
  session.colourQueryAnswers = answers;
  debugLog("tmux.session", "server colour query answers", {
    sessionId: session.id,
    ...answers,
  });
}

/**
 * Whether the server behind a tmux pane answers this colour question itself.
 *
 * If it does, any answer from us is a late duplicate the program will read as
 * typing. Unknown until the first window snapshot, and treated as no.
 */
export function tmuxServerAnswersColourQuery(terminalId: string, osc: 10 | 11): boolean {
  const state = getTmuxRuntimeState();
  const sessionId = state.paneTerminalToSessionId.get(terminalId);
  const answers = sessionId ? state.controlSessions.get(sessionId)?.colourQueryAnswers : null;
  if (!answers) {
    return false;
  }
  return osc === 10 ? answers.foreground : answers.background;
}

async function refreshSingleWindow(session: TmuxControlSession, windowId: string) {
  debugLog("tmux.refresh", "refresh window start", {
    sessionId: session.id,
    windowId,
  });

  const [windowLines, paneLines] = await Promise.all([
    sendCommand(session, buildTmuxWindowSnapshotCommand(windowId)),
    sendCommand(session, buildTmuxPaneSnapshotCommand({ targetWindowId: windowId })),
  ]);

  const windowSnapshots = windowLines
    .map(parseTmuxWindowSnapshot)
    .filter((value): value is TmuxWindowSnapshot => Boolean(value));
  noteColourQueryAnswers(session, windowSnapshots);
  const snapshot = windowSnapshots.find((value) => value.windowId === windowId) ?? null;
  if (!snapshot) {
    debugLog("tmux.refresh", "refresh window missing snapshot", {
      sessionId: session.id,
      windowId,
      windowLineCount: windowLines.length,
      paneLineCount: paneLines.length,
      windowLines: windowLines.map((line) => previewDebugText(line, 120)),
    });
    if (windowLines.length > 0) {
      return;
    }
    // An empty reply is not proof the window is gone, and deleting a tab is
    // not undoable: the node, the layout and the session go with it. A live
    // window has been seen answering `display-message` with nothing while its
    // pane was printing three milliseconds later, and that cost real tabs,
    // one per click.
    //
    // A window that has genuinely closed says so — tmux sends
    // `%window-close`, and a full refresh finds it missing from
    // `list-windows`. Both of those still remove it. Nor is it retried here:
    // a window that keeps answering with nothing would have this asking again
    // forever, over ssh. The next output, focus or full refresh picks it up.
    debugLog("tmux.refresh", "empty window snapshot; keeping the tab", {
      sessionId: session.id,
      windowId,
      paneLineCount: paneLines.length,
    });
    return;
  }

  const parsedPaneSnapshots = paneLines
    .map(parseTmuxPaneSnapshot)
    .filter((value): value is TmuxPaneSnapshot => Boolean(value));
  // Only the panes of the window this actually asked about.
  //
  // The window side above already refuses a reply describing some other
  // window; the pane side took whatever arrived. Replies can be paired with
  // the wrong command -- a stall abandons everything queued while their
  // replies are still on their way, so the next command reads the previous
  // one's answer -- and on one resume `list-panes -t @39` was handed the
  // answer to the session-wide `list-panes -s`. Eight panes from eight
  // windows went into one tab's layout, so clicking that tab opened a
  // different tab's pane, and its status dot answered to all eight.
  //
  // Every line names its own window, so this needs nothing the reply does not
  // already carry. A wholly mismatched reply now leaves no panes and the
  // "missing panes" check below keeps the tab as it was.
  const rawPaneSnapshots = parsedPaneSnapshots.filter(
    (pane) => pane.windowId === windowId
  );
  if (rawPaneSnapshots.length !== parsedPaneSnapshots.length) {
    debugLog("tmux.refresh", "ignoring panes belonging to another window", {
      sessionId: session.id,
      windowId,
      kept: rawPaneSnapshots.length,
      ignored: parsedPaneSnapshots.length - rawPaneSnapshots.length,
      ignoredWindowIds: [
        ...new Set(
          parsedPaneSnapshots
            .filter((pane) => pane.windowId !== windowId)
            .map((pane) => pane.windowId)
        ),
      ],
    });
  }
  reconcileOptimisticTmuxClosesFromSnapshot(
    session,
    [snapshot],
    rawPaneSnapshots,
    windowId
  );
  ensureOptimisticCloseState(session);
  if (session.optimisticallyClosedWindowIds.has(windowId)) {
    return;
  }
  const paneSnapshots = rawPaneSnapshots.filter(
    (pane) => !session.optimisticallyClosedPaneIds.has(pane.paneId)
  );
  if (paneSnapshots.length === 0) {
    debugLog("tmux.refresh", "refresh window missing panes", {
      sessionId: session.id,
      windowId,
      title: snapshot.title,
      windowLineCount: windowLines.length,
      paneLineCount: paneLines.length,
      paneLines: paneLines.map((line) => previewDebugText(line, 120)),
    });
    return;
  }

  const preserveUserPaneLayout = isTmuxWindowUserPaneResizeLocked(session, snapshot.windowId);
  const projection = upsertWindowProjection(session, snapshot, paneSnapshots, {
    preserveLayout: preserveUserPaneLayout,
  });
  syncWindowNodeOrder(session);

  const pendingActivationAnchorWindowId = session.pendingNewWindowActivations.get(snapshot.windowId) ?? null;
  const shouldActivateNewWindow = pendingActivationAnchorWindowId !== null;
  if (snapshot.isActive || shouldActivateNewWindow) {
    const activePaneId = paneSnapshots.find((pane) => pane.isActive)?.paneId
      ?? session.windows.get(snapshot.windowId)?.activePaneId
      ?? null;
    if (activePaneId) {
      debugLog("tmux.focus", "refresh active window", {
        sessionId: session.id,
        windowId: snapshot.windowId,
        paneId: activePaneId,
        userCreatedWindow: shouldActivateNewWindow,
      });
      setFocusedTmuxPane(
        session,
        snapshot.windowId,
        activePaneId,
        shouldActivateNewWindow
          ? {
            allowWindowSwitch: true,
            requiredActiveWindowId: pendingActivationAnchorWindowId ?? undefined,
          }
          : undefined
      );
      if (shouldActivateNewWindow) {
        session.pendingNewWindowActivations.delete(snapshot.windowId);
      }
    }
  }

  await settleTmuxFrontendLayoutIfNeeded(session, snapshot.windowId, projection, "refresh-window");
  syncProjectedPaneFrontendSizes(session, paneSnapshots);
  correctTmuxFrontendGridOverflowIfNeeded(session, snapshot.windowId, paneSnapshots);
  queueProjectedInitialPaneCaptures(session, projection);

  const shouldRedrawWindow = session.pendingWindowRedraws.delete(snapshot.windowId);
  const paneStates = paneSnapshots
    .map((paneSnapshot) => session.panes.get(paneSnapshot.paneId))
    .filter((pane): pane is TmuxPaneState => Boolean(pane));
  const paneStatesToRedraw = shouldRedrawWindow
    ? paneStates
    : paneStates.filter((pane) => projection?.changedPaneIds.has(pane.paneId));

  if (paneStatesToRedraw.length > 0) {
    const reason = shouldRedrawWindow ? "resize" : "layout-change";
    for (const pane of paneStatesToRedraw) {
      beginPaneLayoutRedrawBarrier(session, pane, reason);
    }
    void Promise.all(
      paneStatesToRedraw.map((pane) => refreshPaneContentForDisplay(session, pane, reason))
    ).catch((error) => {
      debugLogError("tmux.capture", `${reason} pane redraw failed`, error);
    });
  } else {
    for (const pane of paneStates) {
      clearPaneLayoutRedrawBarrier(session, pane, "refresh-window-no-redraw");
    }
  }

  debugLog("tmux.refresh", "refresh window complete", {
    sessionId: session.id,
    windowId,
    title: snapshot.title,
    panes: paneSnapshots.length,
  });
}

/**
 * Two control clients on one tmux server.
 *
 * `tmux -CC a` from a second terminal is an ordinary thing to do, usually
 * because the first one looks wedged, and tmux is happy to have both attached.
 * Dispatcher is not: a tab is a projection of a window, so two sessions
 * projecting one server give every window two tabs, both live, both streaming
 * the same pane.
 *
 * The newest attach is the one that was just asked for, so the older session
 * yields the whole server rather than a window at a time -- they are the same
 * windows, so there is nothing left for it to hold. Tearing it down unbinds
 * its tabs, which is the disconnected-placeholder state hydration already
 * knows how to adopt, so the new session inherits the existing tabs instead of
 * building new ones. It also leaves `controlSessions`, so it cannot claim them
 * back on its next refresh and trade the duplicate to and fro.
 */
function retireSupersededControlSessions(
  session: TmuxControlSession,
  snapshots: readonly TmuxWindowSnapshot[]
) {
  const connectionKey = snapshots.find((snapshot) => snapshot.connectionKey)?.connectionKey;
  if (!connectionKey) {
    // Nothing durable to compare. Window ids are recycled between servers, so
    // an id alone cannot tell "the same server twice" from two servers.
    return;
  }

  for (const other of [...controlSessions.values()]) {
    if (other.id === session.id) {
      continue;
    }
    const sharesServer = [...other.windows.values()].some(
      (window) => window.connectionKey === connectionKey
    );
    if (!sharesServer) {
      continue;
    }
    debugLog("tmux.session", "retire superseded control session", {
      sessionId: other.id,
      transportTerminalId: other.transportTerminalId,
      supersededBySessionId: session.id,
      supersededByTransportTerminalId: session.transportTerminalId,
      connectionKey,
      windows: other.windows.size,
      panes: other.panes.size,
    });
    teardownControlSession(other, "superseded-by-reattach");
  }
}

async function hydrateControlSession(session: TmuxControlSession) {
  if (
    !session.controlModeActive
    || controlSessions.get(session.id) !== session
  ) {
    debugLog("tmux.session", "hydrate skipped inactive session", {
      sessionId: session.id,
      transportTerminalId: session.transportTerminalId,
    });
    return;
  }

  if (session.hydrationPromise) {
    debugLog("tmux.session", "hydrate reused", {
      sessionId: session.id,
      transportTerminalId: session.transportTerminalId,
    });
    return session.hydrationPromise;
  }

  session.hydrationPromise = (async () => {
    debugLog("tmux.session", "hydrate start", {
      sessionId: session.id,
      transportTerminalId: session.transportTerminalId,
      existingWindows: session.windows.size,
      existingPanes: session.panes.size,
    });

    const [windowLines, paneLines] = await Promise.all([
      sendCommand(session, buildTmuxWindowSnapshotCommand()),
      // Attach flows can restore a session with multiple windows; tmux defaults
      // list-panes to the current window only, so hydrate must enumerate all panes.
      sendCommand(session, buildTmuxPaneSnapshotCommand({ allWindows: true })),
    ]);

    const rawWindowSnapshots = windowLines
      .map(parseTmuxWindowSnapshot)
      .filter((value): value is TmuxWindowSnapshot => Boolean(value));
    noteColourQueryAnswers(session, rawWindowSnapshots);
    const rawPaneSnapshots = paneLines
      .map(parseTmuxPaneSnapshot)
      .filter((value): value is TmuxPaneSnapshot => Boolean(value));

    if (rawWindowSnapshots.length === 0 || rawPaneSnapshots.length === 0) {
      debugLog("tmux.session", "hydrate skipped unsafe snapshot", {
        sessionId: session.id,
        transportTerminalId: session.transportTerminalId,
        windowLineCount: windowLines.length,
        paneLineCount: paneLines.length,
        parsedWindows: rawWindowSnapshots.length,
        parsedPanes: rawPaneSnapshots.length,
        windowLines: windowLines.slice(0, 5).map((line) => previewDebugText(line, 120)),
        paneLines: paneLines.slice(0, 5).map((line) => previewDebugText(line, 120)),
      });
      return;
    }

    // Before anything is projected, so the windows this session is about to
    // claim are unbound and can be adopted rather than built a second time.
    retireSupersededControlSessions(session, rawWindowSnapshots);

    reconcileOptimisticTmuxClosesFromSnapshot(
      session,
      rawWindowSnapshots,
      rawPaneSnapshots
    );
    ensureOptimisticCloseState(session);
    const windowSnapshots = rawWindowSnapshots.filter(
      (snapshot) => !session.optimisticallyClosedWindowIds.has(snapshot.windowId)
    );
    const visibleWindowIds = new Set(windowSnapshots.map((snapshot) => snapshot.windowId));
    const paneSnapshots = rawPaneSnapshots.filter(
      (snapshot) => (
        visibleWindowIds.has(snapshot.windowId)
        && !session.optimisticallyClosedPaneIds.has(snapshot.paneId)
      )
    );

    const panesByWindowId = new Map<string, TmuxPaneSnapshot[]>();
    for (const pane of paneSnapshots) {
      const group = panesByWindowId.get(pane.windowId);
      if (group) {
        group.push(pane);
      } else {
        panesByWindowId.set(pane.windowId, [pane]);
      }
    }

    const preserveExistingSidebarOrder =
      session.windows.size > 0
      || windowSnapshots.some((snapshot) => hasDisconnectedWindowPlaceholder(snapshot.windowId));

    const nextWindowIds = new Set(windowSnapshots.map((snapshot) => snapshot.windowId));
    for (const existingWindowId of [...session.windows.keys()]) {
      if (!nextWindowIds.has(existingWindowId)) {
        removeWindowProjection(session, existingWindowId);
      }
    }

    const hydratedPaneSnapshots: Array<readonly TmuxPaneSnapshot[]> = [];

    for (const snapshot of windowSnapshots) {
      const windowPaneSnapshots = panesByWindowId.get(snapshot.windowId) ?? [];
      upsertWindowProjection(session, snapshot, windowPaneSnapshots, {
        captureInitialContent: false,
      });
      hydratedPaneSnapshots.push(windowPaneSnapshots);
    }

    const parentChildren = useProjectStore.getState().nodes[session.parentNodeId]?.children ?? [];
    session.windowOrder = buildPreferredTmuxWindowOrder({
      currentChildren: parentChildren,
      windows: [...session.windows.values()].map((window) => ({
        windowId: window.windowId,
        nodeId: window.nodeId,
      })),
      snapshotWindowOrder: windowSnapshots.map((snapshot) => snapshot.windowId),
    });

    syncWindowNodeOrder(session, { preserveExistingSidebarOrder });

    for (const windowPaneSnapshots of hydratedPaneSnapshots) {
      syncProjectedPaneFrontendSizes(session, windowPaneSnapshots);
      const windowId = windowPaneSnapshots[0]?.windowId;
      if (windowId) {
        correctTmuxFrontendGridOverflowIfNeeded(session, windowId, windowPaneSnapshots);
      }
    }

    const activeWindow = windowSnapshots.find((snapshot) => snapshot.isActive) ?? windowSnapshots[0];
    const activePane = activeWindow
      ? (panesByWindowId.get(activeWindow.windowId) ?? []).find((pane) => pane.isActive)
        ?? (panesByWindowId.get(activeWindow.windowId) ?? [])[0]
      : null;
    // A connection Dispatcher remade by itself leaves the user where they
    // are, or puts them back where they were if they were brought to its tab
    // to answer a prompt. tmux's current window is the one from before the
    // connection was lost; the tab the user is on is the newer fact, so tmux
    // is told about it instead of the screen being moved to match tmux.
    const focusPlan = reconnectFocusAfterAttach(session.transportTerminalId);
    const stayOnTerminalId = focusPlan === "default" ? null : focusPlan.stayOn;
    if (activeWindow && activePane) {
      setFocusedTmuxPane(session, activeWindow.windowId, activePane.paneId, {
        allowWindowSwitch: stayOnTerminalId === null,
      });
    }
    if (stayOnTerminalId !== null && getTerminalSession(stayOnTerminalId)) {
      // What a click on the tab does. A saved tab was a single empty
      // terminal, and if this connection has just filled it in, the pane
      // that took its place is the one to type into.
      const targetTerminalId = resolvePreferredTerminalFocus(stayOnTerminalId);
      if (useTerminalStore.getState().activeTerminalId !== targetTerminalId) {
        useTerminalStore.getState().setActiveTerminal(targetTerminalId);
        focusTerminalInstance(targetTerminalId);
      }
      const target = getTerminalSession(targetTerminalId);
      if (
        target?.tmuxControlSessionId === session.id
        && target.tmuxWindowId !== activeWindow?.windowId
      ) {
        handleTmuxTerminalFocus(targetTerminalId);
      }
    }
    queueHydratedInitialPaneCaptures(
      session,
      windowSnapshots,
      panesByWindowId,
      activeWindow?.windowId ?? null,
      activePane?.paneId ?? null
    );
    if (activeWindow && !session.transportMetadataAdopted) {
      adoptTransportMetadataForWindow(session, activeWindow.windowId);
    }

    debugLog("tmux.session", "hydrate complete", {
      sessionId: session.id,
      windows: windowSnapshots.length,
      panes: paneSnapshots.length,
      activeWindowId: activeWindow?.windowId ?? null,
      activePaneId: activePane?.paneId ?? null,
    });

    // Last, once the tabs are in place: it is now known which server this
    // transport reached, which is what a reconnection was waiting to hear and
    // what the way back to it is recorded against.
    noteTmuxControlSessionHydrated({
      transportTerminalId: session.transportTerminalId,
      connectionKey: rawWindowSnapshots.find((snapshot) => snapshot.connectionKey)?.connectionKey,
      multiplexer: rawWindowSnapshots.find((snapshot) => snapshot.multiplexer)?.multiplexer ?? "tmux",
    });
  })().catch((error) => {
    debugLogError("tmux.session", "hydrate failed", error);
    throw error;
  }).finally(() => {
    session.hydrationPromise = null;
  });

  return session.hydrationPromise;
}

function adoptTransportMetadataForWindow(session: TmuxControlSession, windowId: string) {
  if (session.transportMetadataAdopted) {
    return;
  }

  const window = session.windows.get(windowId);
  if (!window) {
    return;
  }

  session.transportMetadataAdopted = true;

  if (session.transportNotes) {
    useTerminalStore.getState().patchSession(window.terminalId, {
      notes: session.transportNotes,
    });
  }

  const inheritedTitle = session.transportTitle.trim();
  if (!inheritedTitle || isGenericDispatcherTitle(inheritedTitle)) {
    return;
  }

  window.title = inheritedTitle;
  useTerminalStore.getState().patchSession(window.terminalId, {
    title: inheritedTitle,
  });
  useProjectStore.getState().patchNode(window.nodeId, {
    name: inheritedTitle,
  });

  debugLog("tmux.session", "adopt transport metadata", {
    sessionId: session.id,
    windowId,
    title: inheritedTitle,
    notesLength: session.transportNotes.length,
  });

  void sendCommand(
    session,
    `rename-window -t ${window.windowId} ${quoteTmuxCommandArgument(inheritedTitle)}`
  ).catch((error) => {
    debugLogError("tmux.session", "rename inherited title failed", error);
  });
}

function scheduleRefresh(session: TmuxControlSession, windowId?: string) {
  if (
    !session.controlModeActive
    || controlSessions.get(session.id) !== session
  ) {
    debugLog("tmux.refresh", "skip inactive session", {
      sessionId: session.id,
      windowId: windowId ?? null,
    });
    return;
  }

  debugLog("tmux.refresh", "schedule", {
    sessionId: session.id,
    windowId: windowId ?? null,
    fullRefresh: !windowId,
    alreadyScheduled: session.refreshTimer !== null,
  });

  if (windowId) {
    session.pendingWindowRefreshes.add(windowId);
  } else {
    session.fullRefreshPending = true;
  }

  if (session.refreshTimer !== null) {
    return;
  }

  session.refreshTimer = window.setTimeout(() => {
    session.refreshTimer = null;
    if (
      !session.controlModeActive
      || controlSessions.get(session.id) !== session
    ) {
      return;
    }
    const fullRefresh = session.fullRefreshPending;
    const windowIds = [...session.pendingWindowRefreshes];
    session.fullRefreshPending = false;
    session.pendingWindowRefreshes.clear();

    debugLog("tmux.refresh", "flush", {
      sessionId: session.id,
      fullRefresh,
      windowIds,
    });

    if (fullRefresh) {
      void hydrateControlSession(session).catch((error) => {
        debugLogError("tmux.refresh", "full refresh failed", error);
      });
      return;
    }

    for (const pendingWindowId of windowIds) {
      void refreshSingleWindow(session, pendingWindowId).catch((error) => {
        debugLog("tmux.refresh", "window refresh failed", {
          sessionId: session.id,
          windowId: pendingWindowId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }, 0);
}

function flushBootstrapRefresh(session: TmuxControlSession) {
  if (
    !session.needsBootstrapRefresh
    || !session.controlModeActive
    || controlSessions.get(session.id) !== session
  ) {
    return;
  }

  if (session.bootstrapRefreshTimer !== null) {
    window.clearTimeout(session.bootstrapRefreshTimer);
    session.bootstrapRefreshTimer = null;
  }
  session.needsBootstrapRefresh = false;
  debugLog("tmux.session", "bootstrap refresh scheduled", {
    sessionId: session.id,
    transportTerminalId: session.transportTerminalId,
  });
  scheduleRefresh(session);
}

function scheduleBootstrapRefresh(session: TmuxControlSession) {
  if (session.bootstrapRefreshTimer !== null) {
    return;
  }

  session.bootstrapRefreshTimer = window.setTimeout(() => {
    session.bootstrapRefreshTimer = null;
    if (!controlSessions.has(session.id)) {
      return;
    }
    if (
      session.currentCommand !== null
      || session.pendingCommands.length > 0
    ) {
      scheduleBootstrapRefresh(session);
      return;
    }
    flushBootstrapRefresh(session);
  }, TMUX_BOOTSTRAP_FALLBACK_DELAY_MS);
}

// ---------------------------------------------------------------------------
// Client hygiene
//
// A control-mode client that stops reading cannot be detached by the server —
// detaching means writing to it. Dispatcher used to abandon such clients on
// every failed attach, and they accumulated on the remote session forever. So:
// record the client we are using, clean up the ones we left behind last time,
// and detach ourselves properly on the way out.
// ---------------------------------------------------------------------------

/**
 * Detach this client before we stop reading its output. Without this the server
 * keeps the client attached forever, which is how they piled up.
 */
function detachOurClient(session: TmuxControlSession) {
  if (!session.controlModeActive) {
    return;
  }

  // With no -t, tmux detaches the client that issued the command — us. Fire and
  // forget: the transport is going away, so nobody is left to read a reply, and
  // a failure here must not block teardown.
  writeTerminal(session.transportTerminalId, "detach-client\n").catch(() => {});
  debugLog("tmux.clients", "detached our client", { sessionId: session.id });
}

function teardownControlSession(session: TmuxControlSession, reason: string) {
  // Do this first, while the transport can still carry the command.
  if (reason !== "tmux-%exit" && reason !== "transport-pty-exit") {
    detachOurClient(session);
  }

  debugLog("tmux.session", "teardown start", {
    sessionId: session.id,
    transportTerminalId: session.transportTerminalId,
    reason,
    windows: session.windows.size,
    panes: session.panes.size,
  });

  session.controlModeActive = false;
  session.needsBootstrapRefresh = false;
  session.fullRefreshPending = false;
  session.pendingWindowRefreshes.clear();

  if (session.refreshTimer !== null) {
    window.clearTimeout(session.refreshTimer);
    session.refreshTimer = null;
  }
  if (session.bootstrapRefreshTimer !== null) {
    window.clearTimeout(session.bootstrapRefreshTimer);
    session.bootstrapRefreshTimer = null;
  }
  ensureOptimisticCloseState(session);
  for (const cleanup of session.pendingCloseCleanups.values()) {
    for (const timerId of cleanup.retryTimerIds) {
      window.clearTimeout(timerId);
    }
  }
  session.pendingCloseCleanups.clear();
  session.optimisticallyClosedWindowIds.clear();
  session.optimisticallyClosedPaneIds.clear();

  const activeTerminalId = useTerminalStore.getState().activeTerminalId;
  const activeSession = activeTerminalId ? getTerminalSession(activeTerminalId) : null;
  const activeBelongsToSession =
    activeTerminalId === session.transportTerminalId
    || activeSession?.tmuxControlSessionId === session.id;

  rejectPendingCommands(session, reason);
  detachControlSessionProjections(session, reason);

  useProjectStore.getState().patchNode(session.transportNodeId, { hidden: false });
  useTerminalStore.getState().patchSession(session.transportTerminalId, {
    backendKind: "local",
    tmuxControlSessionId: undefined,
    tmuxConnectionKey: undefined,
    tmuxWindowId: undefined,
    tmuxPaneId: undefined,
  });

  if (activeBelongsToSession) {
    useProjectStore.getState().setActiveProject(session.projectId);
    useTerminalStore.getState().setActiveTerminal(session.transportTerminalId);
    focusTerminalInstance(session.transportTerminalId);
  }

  controlSessions.delete(session.id);
  transportTerminalToSessionId.delete(session.transportTerminalId);
  transportRawCarry.delete(session.transportTerminalId);
  debugLog("tmux.session", "teardown complete", {
    sessionId: session.id,
    transportTerminalId: session.transportTerminalId,
    reason,
  });
}

function parseOutputNotification(line: string): { paneId: string; value: string } | null {
  const match = /^%output\s+(\S+)\s?(.*)$/.exec(line);
  if (!match) {
    const extendedMatch = /^%extended-output\s+(\S+)\s+\S+(?:\s+(?!:)\S+)*\s+:\s?(.*)$/.exec(line);
    if (!extendedMatch) {
      return null;
    }
    return {
      paneId: extendedMatch[1],
      value: extendedMatch[2] ?? "",
    };
  }
  return {
    paneId: match[1],
    value: match[2] ?? "",
  };
}

function handleNotification(session: TmuxControlSession, line: string) {
  if (line.startsWith("%output ") || line.startsWith("%extended-output ")) {
    const parsed = parseOutputNotification(line);
    if (!parsed) {
      debugLog("tmux.notify", "output parse failed", {
        sessionId: session.id,
        line: previewDebugText(line, 200),
      });
      return;
    }
    const pane = session.panes.get(parsed.paneId);
    if (!pane) {
      ensureOptimisticCloseState(session);
      if (session.optimisticallyClosedPaneIds.has(parsed.paneId)) {
        debugLog("tmux.notify", "drop output for optimistically closed pane", {
          sessionId: session.id,
          paneId: parsed.paneId,
          bytes: parsed.value.length,
        });
        return;
      }
      const pending = pushPendingPaneOutput(session, parsed.paneId, parsed.value);
      debugLog("tmux.notify", "buffer output for pending pane", {
        sessionId: session.id,
        paneId: parsed.paneId,
        bufferedChunks: pending.chunks,
        bufferedChars: pending.totalChars,
        droppedChunks: pending.droppedChunks,
        preview: previewDebugText(parsed.value, 120),
      });
      return;
    }

    const recordActivity = shouldRecordPaneOutputActivity(session, parsed.paneId);
    if (session.outputLogCount < TMUX_OUTPUT_LOG_LIMIT) {
      session.outputLogCount += 1;
      debugLog("tmux.notify", "output", {
        sessionId: session.id,
        paneId: parsed.paneId,
        bytes: parsed.value.length,
        recordActivity,
        preview: previewDebugText(parsed.value, 120),
      });
    } else if (!session.outputLogSuppressed) {
      session.outputLogSuppressed = true;
      debugLog("tmux.notify", "output logging suppressed", {
        sessionId: session.id,
        limit: TMUX_OUTPUT_LOG_LIMIT,
      });
    }

    let output = unescapeTmuxOutput(parsed.value);
    ensurePaneHistoryCaptureState(pane);
    const now = Date.now();

    // Answered here rather than by the renderer. Letting xterm reply means the
    // question crosses ssh, is parsed and painted, comes back out through
    // onData and returns as a tmux command -- two hops and a paint, behind
    // whatever the control stream already has queued. Codex waits a moment,
    // gives up, assumes a light terminal and draws its status line in black.
    // Dispatcher chose the colour, so it can just say.
    //
    // Unless the server already has. tmux 3.6+ and smux answer it themselves
    // the instant it is asked, and a second answer from here arrives after the
    // program has stopped listening, as typing.
    if (hasBackgroundColorQuery(output)) {
      // Taken out of the stream either way: left in, the renderer answers it
      // too and the program reads the second reply as keystrokes.
      output = stripBackgroundColorQuery(output);
      if (session.colourQueryAnswers?.background) {
        debugLog("tmux.notify", "left a background colour query to the server", {
          sessionId: session.id,
          paneId: pane.paneId,
          terminalId: pane.terminalId,
        });
      } else {
        const reply = buildBackgroundColorReply(
          useColorSchemeStore.getState().getActiveScheme().terminal.background ?? "#000000"
        );
        debugLog("tmux.notify", "answered a background colour query", {
          sessionId: session.id,
          paneId: pane.paneId,
          terminalId: pane.terminalId,
          reply: reply === null ? null : previewDebugText(reply, 40),
        });
        if (reply !== null) {
          void sendInputToTmuxTerminal(pane.terminalId, reply).catch(() => {});
        }
      }
    }

    // A program asking for attention outright, rather than Dispatcher
    // inferring it from silence. Recorded even for a parked pane: the whole
    // point is that this arrives while nothing is watching the tab.
    if (hasAttentionMarker(output)) {
      const windowTerminalId = session.windows.get(pane.windowId)?.terminalId;
      if (windowTerminalId) {
        noteAttentionRequested(windowTerminalId, now);
        debugLog("status.notification", "pane asked for attention", {
          sessionId: session.id,
          paneId: pane.paneId,
          tabRootTerminalId: windowTerminalId,
          markers: findAttentionMarkers(output).map((text) => previewDebugText(text, 60)),
        });
      }
    }

    // What the program says it is doing, where it says so -- for a parked
    // pane as much as a visible one, since a tab nobody is looking at is the
    // one its dot is for. The question some programs ask first is not
    // answered from here: the server has already answered the device
    // attributes query that follows it, and a reply sent now would arrive as
    // typing. smux answers it itself.
    noteProgramOutput(pane.terminalId, output, { now });

    pane.outputGeneration += 1;
    pane.lastTmuxOutputAt = now;
    pane.cursorStaleSinceOutput = true;
    const paneWasVisible = isPaneVisibleInActiveWindow(session, pane);
    updatePaneAlternateScreenFromOutput(session, pane, output);
    markPaneOutputMissedByHistoryCapture(session, pane, parsed.value.length);
    if (pane.initialContentCaptured) {
      // "Bytes arrived" is all a tab's status has to go on, and a TUI
      // repainting its frame on a timer looks exactly like the agent going
      // back to work. Note where the clock stood; the capture that follows is
      // what decides whether to put it back.
      //
      // Noted for a visible pane too. Visible means the active pane of its
      // window, which a tab quietly behind another still has -- and those are
      // the tabs a green dot is for. Skipping them left the capture with
      // nothing to restore, so they went green for a spinner.
      if (pane.outputActivityRevertPoint === null) {
        pane.outputActivityRevertPoint = getTerminalSession(pane.terminalId)?.lastOutputAt ?? null;
      }
      if (!paneWasVisible) {
        scheduleBackgroundPaneViewportRefresh(session, pane, "hidden-output");
      }
    }
    let queued: boolean;
    const suppressLiveOutput = paneWasVisible && shouldSuppressPaneOutputDuringLayoutRedraw(pane, now);
    if (suppressLiveOutput) {
      recordLayoutRedrawSuppressedOutput(session, pane, parsed.value.length, now);
      schedulePaneVisibleRedraw(
        session,
        pane,
        `${pane.layoutRedrawBarrierReason ?? "layout-redraw-barrier"}-suppressed-output`,
        TMUX_VISIBLE_REDRAW_SETTLE_MS
      );
      queued = false;
    } else if (recordActivity) {
      queued = queueTerminalOutput(pane.terminalId, output);
    } else {
      recordSuppressedPaneOutputActivity(session, pane, parsed.value);
      queued = queueTerminalOutput(pane.terminalId, output, { recordActivity: false });
    }
    if (queued && paneWasVisible) {
      pane.displayedAlternateOn = pane.alternateOn;
    }
    if (pane.historyRefreshRetryTimer !== null) {
      schedulePaneHistoryRefreshRetry(session, pane, "output-debounce");
    }
    if (
      queued
      && paneWasVisible
      && !pane.alternateOn
      && isTmuxOutputLikelyToNeedAuthoritativeRedraw(output)
    ) {
      schedulePaneVisibleRedraw(session, pane, "output-settle");
    }
    return;
  }

  debugLog("tmux.notify", "event", {
    sessionId: session.id,
    line: previewDebugText(line, 200),
  });

  if (line.startsWith("%window-add ")) {
    const windowId = line.slice("%window-add ".length).trim();
    if (windowId) {
      const anchor = session.pendingNewWindowAnchors.shift() ?? null;
      session.windowOrder = insertWindowIdAfterAnchor(
        session.windowOrder,
        windowId,
        anchor?.anchorWindowId ?? null
      );
      if (anchor) {
        session.pendingNewWindowActivations.set(windowId, anchor.anchorWindowId);
      }
      scheduleRefresh(session, windowId);
    }
    return;
  }

  if (line.startsWith("%window-close ") || line.startsWith("%unlinked-window-close ")) {
    const prefix = line.startsWith("%window-close ")
      ? "%window-close "
      : "%unlinked-window-close ";
    const windowId = line.slice(prefix.length).trim();
    if (windowId) {
      finishOptimisticTmuxClose(session, "window", windowId, "window-close-notification");
      removeWindowProjection(session, windowId);
      syncWindowNodeOrder(session);
    }
    return;
  }

  if (line.startsWith("%window-renamed ")) {
    const [, windowId = "", title = ""] = /^%window-renamed\s+(\S+)\s?(.*)$/.exec(line) ?? [];
    const window = session.windows.get(windowId);
    if (!window) {
      return;
    }
    applyTmuxWindowTitle(session, window, title);
    return;
  }

  if (line.startsWith("%layout-change ")) {
    const parts = line.split(" ");
    const windowId = parts[1];
    if (windowId) {
      if (shouldSuppressTmuxLayoutChange(session, windowId)) {
        return;
      }
      beginWindowLayoutRedrawBarrier(session, windowId, "layout-change-event");
      scheduleRefresh(session, windowId);
    }
    return;
  }

  if (line.startsWith("%window-pane-changed ")) {
    const [, windowId = "", paneId = ""] = /^%window-pane-changed\s+(\S+)\s+(\S+)$/.exec(line) ?? [];
    if (windowId && paneId) {
      const window = session.windows.get(windowId);
      if (window) {
        window.activePaneId = paneId;
      }
      setFocusedTmuxPane(session, windowId, paneId);
    }
    return;
  }

  if (line.startsWith("%session-window-changed ")) {
    const [, , windowId = ""] = /^%session-window-changed\s+(\S+)\s+(\S+)$/.exec(line) ?? [];
    if (windowId) {
      scheduleRefresh(session, windowId);
      const window = session.windows.get(windowId);
      if (window?.activePaneId) {
        setFocusedTmuxPane(session, windowId, window.activePaneId);
      }
    }
    return;
  }

  if (line.startsWith("%sessions-changed") || line.startsWith("%session-changed ")) {
    scheduleRefresh(session);
    return;
  }

  if (line.startsWith("%exit")) {
    teardownControlSession(session, "tmux-%exit");
  }
}

function processControlLine(session: TmuxControlSession, line: string) {
  if (session.currentCommand) {
    if (line.startsWith("%end ")) {
      const current = session.currentCommand;
      session.currentCommand = null;
      debugLog("tmux.command", "complete", {
        sessionId: session.id,
        command: current.pending?.command ?? null,
        responseLines: current.lines.length,
      });
      current.pending?.onSettle?.(current.lines);
      current.pending?.resolve(current.lines);
      return;
    }
    if (line.startsWith("%error ")) {
      const current = session.currentCommand;
      session.currentCommand = null;
      const failedCommand = current.pending?.command ?? "<none>";
      debugLog("tmux.command", "error", {
        sessionId: session.id,
        command: failedCommand,
        responseLines: current.lines.length,
        responsePreview: previewDebugText(current.lines.join("\n"), 200),
      });
      current.pending?.reject(
        new TmuxCommandResponseError(
          current.lines.join("\n") || `tmux command failed: ${failedCommand}`
        )
      );
      return;
    }
    session.currentCommand.lines.push(line);
    return;
  }

  if (line.startsWith("%begin ")) {
    if (
      (session.unmatchedBlocksOwed ?? 0) > 0
      && (session.unmatchedBlocksOwedUntil ?? 0) > 0
      && Date.now() > session.unmatchedBlocksOwedUntil
    ) {
      // The answers never came. Written off rather than carried, so this
      // block goes to the command actually waiting for it.
      debugLog("tmux.command", "writing off unclaimed reply blocks", {
        sessionId: session.id,
        owed: session.unmatchedBlocksOwed,
      });
      session.unmatchedBlocksOwed = 0;
      session.unmatchedBlocksOwedUntil = 0;
    }
    if ((session.unmatchedBlocksOwed ?? 0) > 0) {
      // The resume nudge's own reply. Taking a pending command for it would
      // shift every reply after it by one.
      session.unmatchedBlocksOwed -= 1;
      debugLog("tmux.command", "swallowing an unmatched reply block", {
        sessionId: session.id,
        remainingOwed: session.unmatchedBlocksOwed,
        pendingCommands: session.pendingCommands.length,
      });
      session.currentCommand = { pending: null, lines: [] };
      return;
    }
    const pending = session.pendingCommands.shift() ?? null;
    debugLog("tmux.command", "begin", {
      sessionId: session.id,
      command: pending?.command ?? null,
      remainingQueue: session.pendingCommands.length,
      line: previewDebugText(line, 120),
    });
    session.currentCommand = {
      pending,
      lines: [],
    };
    return;
  }

  if (line.length === 0) {
    return;
  }

  if (!line.startsWith("%")) {
    debugLog("tmux.protocol", "unscoped line", {
      sessionId: session.id,
      line: previewDebugText(line, 200),
    });
    if (isShellRejectingControlCommand(line)) {
      // A shell naming one of our own commands. Application output cannot
      // produce this, which is what makes it safe to act on.
      markControlStreamStalled(session, "shell rejected a control command");
    }
  } else {
    noteControlStreamAlive(session);
  }

  handleNotification(session, line);
}

function processControlChunk(session: TmuxControlSession, chunk: string) {
  session.lastControlTrafficAt = Date.now();
  session.inputHeldPaneIds.clear();
  scheduleControlStreamHeartbeat(session);
  session.lineBuffer += chunk;

  while (true) {
    const newlineIndex = session.lineBuffer.indexOf("\n");
    if (newlineIndex === -1) {
      break;
    }

    let line = session.lineBuffer.slice(0, newlineIndex);
    session.lineBuffer = session.lineBuffer.slice(newlineIndex + 1);
    if (line.endsWith("\r")) {
      line = line.slice(0, -1);
    }
    processControlLine(session, line);
  }

  if (
    session.needsBootstrapRefresh
    && session.lineBuffer.length === 0
    && session.currentCommand === null
    && session.pendingCommands.length === 0
  ) {
    flushBootstrapRefresh(session);
  }
}

function createControlSession(transportTerminalId: string): TmuxControlSession | null {
  const existing = transportTerminalToSessionId.get(transportTerminalId);
  if (existing) {
    debugLog("tmux.session", "reuse existing session", {
      transportTerminalId,
      sessionId: existing,
    });
    return controlSessions.get(existing) ?? null;
  }

  const projectState = useProjectStore.getState();
  const terminalState = useTerminalStore.getState();
  const layouts = useLayoutStore.getState().layouts;
  const tabRootTerminalId = findLayoutKeyForTerminal(layouts, transportTerminalId) ?? transportTerminalId;
  const transportSession = terminalState.sessions[tabRootTerminalId] ?? terminalState.sessions[transportTerminalId];
  const transportNodeEntry = findNodeByTerminalId(projectState.nodes, tabRootTerminalId);
  const projectId = findProjectIdForTerminal(
    projectState.projects,
    projectState.projectOrder,
    projectState.nodes,
    terminalState.sessions,
    tabRootTerminalId
  );

  if (!transportNodeEntry || !projectId || !transportNodeEntry.node.parentId) {
    debugLog("tmux.session", "create failed", {
      transportTerminalId,
      tabRootTerminalId,
      hasTransportNode: Boolean(transportNodeEntry),
      projectId: projectId ?? null,
      parentNodeId: transportNodeEntry?.node.parentId ?? null,
    });
    return null;
  }

  const session: TmuxControlSession = {
    id: transportTerminalId,
    unmatchedBlocksOwed: takeUnmatchedBlocksOwed(transportTerminalId),
    unmatchedBlocksOwedUntil: 0,
    colourQueryAnswers: null,
    controlStreamStalledSince: null,
    lastControlTrafficAt: Date.now(),
    inputHeldPaneIds: new Set(),
    reopeningWindowIds: new Set<string>(),
    transportTerminalId,
    projectId,
    transportProjectId: projectId,
    transportNodeId: transportNodeEntry.nodeId,
    parentNodeId: transportNodeEntry.node.parentId,
    transportParentNodeId: transportNodeEntry.node.parentId,
    transportTitle: transportSession?.title ?? "",
    transportNotes: transportSession?.notes ?? "",
    transportMetadataAdopted: false,
    controlModeActive: true,
    lineBuffer: "",
    pendingCommands: [],
    currentCommand: null,
    windows: new Map(),
    panes: new Map(),
    windowOrder: [],
    refreshTimer: null,
    pendingWindowRefreshes: new Set(),
    fullRefreshPending: false,
    hydrationPromise: null,
    bootstrapRefreshTimer: null,
    pendingNewWindowAnchors: [],
    pendingNewWindowActivations: new Map(),
    windowSizes: new Map(),
    clientSize: null,
    clientResizeLayoutSuppressionWindowId: null,
    clientResizeLayoutSuppressionUntil: 0,
    clientResizeLayoutSuppressedCount: 0,
    pendingWindowRedraws: new Set(),
    userPaneResizeLocks: new Map(),
    gridOverflowCorrections: new Map(),
    outputLogCount: 0,
    outputLogSuppressed: false,
    transportLogCount: 0,
    transportLogSuppressed: false,
    transportSummaryChunks: 0,
    transportSummaryBytes: 0,
    transportSummaryPassthroughBytes: 0,
    transportSummaryLastLoggedAt: 0,
    needsBootstrapRefresh: true,
    pendingPaneOutput: new Map(),
    pendingInitialPaneCaptures: [],
    initialPaneCaptureTimer: null,
    initialPaneCaptureActive: false,
    paneOutputActivitySuppressionUntil: new Map(),
    suppressedPaneOutputActivitySummaries: new Map(),
    optimisticallyClosedWindowIds: new Set(),
    optimisticallyClosedPaneIds: new Set(),
    pendingCloseCleanups: new Map(),
  };

  controlSessions.set(session.id, session);
  transportTerminalToSessionId.set(transportTerminalId, session.id);
  noteControlModeStarted(transportTerminalId);
  useTerminalStore.getState().patchSession(transportTerminalId, {
    backendKind: "tmux-transport",
    tmuxControlSessionId: session.id,
  });
  useProjectStore.getState().patchNode(transportNodeEntry.nodeId, { hidden: true });
  debugLog("tmux.session", "create", {
    sessionId: session.id,
    transportTerminalId,
    tabRootTerminalId,
    projectId,
    transportNodeId: transportNodeEntry.nodeId,
    parentNodeId: transportNodeEntry.node.parentId,
  });
  return session;
}

export function routeTmuxTransportOutput(terminalId: string, data: string): string {
  const existingSession = getControlSessionById(transportTerminalToSessionId.get(terminalId) ?? terminalId);
  const existingSessionId = existingSession?.id ?? null;
  let session = existingSession;
  const priorCarry = transportRawCarry.get(terminalId) ?? "";
  let remaining = priorCarry + data;
  let passthrough = "";
  transportRawCarry.set(terminalId, "");
  const hasBareControlOutput = findTmuxControlLineStart(data) !== -1;
  const shouldLogTransportChunk = Boolean(
    existingSessionId
    || priorCarry.length > 0
    || data.includes(TMUX_CONTROL_START)
    || data.includes(TMUX_CONTROL_END)
    || hasBareControlOutput
  );

  if (shouldLogTransportChunk) {
    if (existingSession) {
      debugTmuxTransportChunk(existingSession, terminalId, data, priorCarry.length, existingSessionId);
    } else {
      debugLog("tmux.transport", "chunk", {
        terminalId,
        existingSessionId: existingSessionId ?? null,
        carryLength: priorCarry.length,
        bytes: data.length,
        preview: previewDebugText(data, 200),
      });
    }
  }

  while (remaining.length > 0) {
    if (!session) {
      const dcsStartIndex = remaining.indexOf(TMUX_CONTROL_START);
      const bareStartIndex = findTmuxControlLineStart(remaining);
      const hasDcsStart = dcsStartIndex !== -1;
      const hasBareStart = bareStartIndex !== -1;
      if (!hasDcsStart && !hasBareStart) {
        const carry = getTransportControlStartCarry(remaining);
        passthrough += remaining.slice(0, remaining.length - carry.length);
        transportRawCarry.set(terminalId, carry);
        if (shouldLogTransportChunk && carry.length > 0) {
          debugLog("tmux.transport", "waiting for start marker continuation", {
            terminalId,
            carryLength: carry.length,
            carryPreview: previewDebugText(carry, 40),
          });
        }
        break;
      }

      const useBareStart = hasBareStart && (!hasDcsStart || bareStartIndex < dcsStartIndex);
      const startIndex = useBareStart ? bareStartIndex : dcsStartIndex;
      debugLog("tmux.transport", useBareStart ? "bare control stream detected" : "start marker detected", {
        terminalId,
        startIndex,
      });
      passthrough += remaining.slice(0, startIndex);
      remaining = useBareStart
        ? remaining.slice(startIndex)
        : remaining.slice(startIndex + TMUX_CONTROL_START.length);
      session = createControlSession(terminalId);
      if (!session) {
        debugLog("tmux.transport", "control stream fallback to passthrough", {
          terminalId,
          bareControl: useBareStart,
        });
        if (useBareStart) {
          passthrough += remaining;
          remaining = "";
          break;
        }
        passthrough += TMUX_CONTROL_START;
        continue;
      }
      scheduleBootstrapRefresh(session);
      continue;
    }

    const endIndex = remaining.indexOf(TMUX_CONTROL_END);
    if (endIndex === -1) {
      const carry = getMarkerCarry(remaining, TMUX_CONTROL_END);
      processControlChunk(session, remaining.slice(0, remaining.length - carry.length));
      transportRawCarry.set(terminalId, carry);
      if (carry.length > 0) {
        debugLog("tmux.transport", "waiting for end marker continuation", {
          terminalId,
          sessionId: session.id,
          carryLength: carry.length,
          carryPreview: previewDebugText(carry, 40),
        });
      }
      break;
    }

    processControlChunk(session, remaining.slice(0, endIndex));
    remaining = remaining.slice(endIndex + TMUX_CONTROL_END.length);
    if (session.currentCommand !== null) {
      processControlChunk(session, TMUX_CONTROL_END);
      debugLog("tmux.transport", "end marker treated as command output", {
        terminalId,
        sessionId: session.id,
        command: session.currentCommand.pending?.command ?? null,
      });
      continue;
    }
    if (controlSessions.has(session.id)) {
      debugLog("tmux.transport", "end marker detected", {
        terminalId,
        sessionId: session.id,
      });
      teardownControlSession(session, "transport-end-marker");
    }
    session = null;
  }

  if (shouldLogTransportChunk) {
    const activeSession = session
      ?? getControlSessionById(transportTerminalToSessionId.get(terminalId) ?? terminalId)
      ?? existingSession;
    if (activeSession) {
      recordTmuxTransportComplete(
        activeSession,
        terminalId,
        passthrough.length,
        (transportRawCarry.get(terminalId) ?? "").length
      );
    } else {
      debugLog("tmux.transport", "chunk complete", {
        terminalId,
        passthroughBytes: passthrough.length,
        remainingCarryLength: (transportRawCarry.get(terminalId) ?? "").length,
        activeSessionId: null,
      });
    }
  }

  return passthrough;
}

globalThis.__dispatcherTmuxTransportOutputRouter = routeTmuxTransportOutput;

export function isTmuxPaneTerminal(terminalId: string): boolean {
  return getTerminalSession(terminalId)?.backendKind === "tmux-pane";
}

export function isTmuxWindowTerminal(terminalId: string): boolean {
  return getTerminalSession(terminalId)?.backendKind === "tmux-window";
}

export function resolvePreferredTerminalFocus(terminalId: string): string {
  const session = getTerminalSession(terminalId);
  if (session?.backendKind !== "tmux-window" || !session.tmuxControlSessionId || !session.tmuxWindowId) {
    return terminalId;
  }

  const controlSession = controlSessions.get(session.tmuxControlSessionId);
  const windowState = controlSession?.windows.get(session.tmuxWindowId);
  if (!controlSession || !windowState?.activePaneId) {
    return terminalId;
  }

  return controlSession.panes.get(windowState.activePaneId)?.terminalId ?? terminalId;
}

export async function clearTmuxTerminal(terminalId: string): Promise<boolean> {
  const preferredTerminalId = resolvePreferredTerminalFocus(terminalId);
  const pane = getTmuxPaneStateByTerminal(preferredTerminalId);
  const session = pane ? getControlSessionForTerminal(preferredTerminalId) : null;
  if (!pane || !session) {
    return false;
  }

  ensurePaneHistoryCaptureState(pane);
  markPaneUserInput(session, pane, "clear-history");
  pane.contentClearGeneration += 1;
  pane.initialContentCaptured = true;
  pane.historySize = 0;
  pane.lastHistoryCaptureSize = 0;
  pane.lastHistoryRefreshAt = Date.now();
  pane.lastHistoryRefreshDeferredLogAt = 0;
  pane.missedOutputSinceHistoryCapture = false;
  ensureInitialPaneCaptureState(session);
  session.pendingInitialPaneCaptures = session.pendingInitialPaneCaptures.filter(
    (paneId) => paneId !== pane.paneId
  );
  suppressPaneOutputActivity(session, pane.paneId, "clear-history");
  debugLog("tmux.action", "clear pane history", {
    terminalId,
    preferredTerminalId,
    sessionId: session.id,
    paneId: pane.paneId,
    generation: pane.contentClearGeneration,
  });

  await sendCommand(session, `clear-history -t ${pane.paneId}`);
  await sendCommand(session, `send-keys -t ${pane.paneId} C-l`);
  return true;
}

function getBracketedPastePayload(data: string): string | null {
  if (!data.startsWith(BRACKETED_PASTE_START) || !data.endsWith(BRACKETED_PASTE_END)) {
    return null;
  }

  return data.slice(
    BRACKETED_PASTE_START.length,
    data.length - BRACKETED_PASTE_END.length
  );
}

function chunkTmuxPasteBufferText(data: string): string[] {
  const chunks: string[] = [];
  let chunk = "";
  for (const char of data) {
    chunk += char;
    if (chunk.length >= TMUX_PASTE_BUFFER_CHUNK_SIZE) {
      chunks.push(chunk);
      chunk = "";
    }
  }
  if (chunk.length > 0) {
    chunks.push(chunk);
  }
  return chunks;
}

/**
 * A multi-command write still going out to a pane.
 *
 * Some input is not one command. A paste is a run of `set-buffer` commands and
 * then `paste-buffer`; a long `send-keys` is chunked. Both wait for replies in
 * the middle, and anything else sent meanwhile is written *into* those gaps —
 * so the Enter that follows a composed message submits whatever had arrived
 * and leaves the rest sitting in the prompt. That is exactly what a phone's
 * compose sheet did, and it is why input waits here.
 *
 * Empty unless one of those is in flight, which is almost always: ordinary
 * typing is a single command and pays nothing for this. Input that does wait
 * resumes in a microtask, so it still goes out ahead of whatever arrives next.
 */
const paneWritesInFlight = new Map<string, Promise<unknown>>();

/** Run a multi-command write, holding the pane's other writes back until done. */
function holdPaneWrites<T>(terminalId: string, run: () => Promise<T>): Promise<T> {
  const previous = paneWritesInFlight.get(terminalId);
  const started = previous ? previous.then(run, run) : run();
  const tracked = started.catch(() => {});
  paneWritesInFlight.set(terminalId, tracked);
  void tracked.then(() => {
    if (paneWritesInFlight.get(terminalId) === tracked) {
      paneWritesInFlight.delete(terminalId);
    }
  });
  return started;
}

/**
 * How many `send-keys` chunks to write before waiting for their replies.
 *
 * A chunk is 64 bytes, so this is a kilobyte of input in flight at once —
 * enough that anything typed or composed by hand goes out in a single
 * uninterruptible burst, and little enough that pasting a log file does not
 * hand the transport tens of thousands of commands in one turn.
 */
const TMUX_SEND_KEYS_BURST_CHUNKS = 16;

export function sendPasteToTmuxTerminal(
  terminalId: string,
  data: string,
  options?: TmuxPasteOptions
): Promise<boolean> {
  // Behind anything already going out to this pane, so two pastes cannot
  // interleave their buffers either.
  return holdPaneWrites(terminalId, () => performTmuxPaste(terminalId, data, options));
}

async function performTmuxPaste(
  terminalId: string,
  data: string,
  options?: TmuxPasteOptions
): Promise<boolean> {
  const pane = getTmuxPaneStateByTerminal(terminalId);
  const session = pane ? getControlSessionForTerminal(terminalId) : null;
  if (!pane || !session) {
    const terminal = getTerminalSession(terminalId);
    debugLog("tmux.paste", "missing pane/session", {
      terminalId,
      backendKind: terminal?.backendKind ?? null,
      tmuxControlSessionId: terminal?.tmuxControlSessionId ?? null,
      tmuxWindowId: terminal?.tmuxWindowId ?? null,
      tmuxPaneId: terminal?.tmuxPaneId ?? null,
      hasPane: Boolean(pane),
      hasSession: Boolean(session),
      preview: previewDebugText(data, 120),
    });
    return false;
  }

  const normalized = normalizeTmuxPasteBufferText(data);
  if (normalized.length === 0) {
    return true;
  }
  if (holdInputForQuietControlStream(session, pane, normalized, "paste")) {
    return false;
  }
  markPaneUserInput(session, pane, "paste");
  lastSessionInputAt.set(session, Date.now());

  const bufferName = `dispatcher-paste-${Date.now().toString(36)}-${tmuxPasteBufferSequence++}`;
  const chunks = chunkTmuxPasteBufferText(normalized);
  options?.onProgress?.({
    phase: "preparing",
    completedChunks: 0,
    totalChunks: chunks.length,
    totalBytes: normalized.length,
  });
  debugLog("tmux.paste", "send", {
    terminalId,
    sessionId: session.id,
    paneId: pane.paneId,
    chars: normalized.length,
    chunks: chunks.length,
    bufferName,
    preview: previewDebugText(normalized, 120),
  });

  const signal = options?.signal;
  for (const [index, chunk] of chunks.entries()) {
    const appendFlag = index === 0 ? "" : " -a";
    await sendCommandUnlessCancelled(
      session,
      `set-buffer${appendFlag} -b ${bufferName} -- ${quoteTmuxCommandArgument(chunk)}`,
      signal
    );
    options?.onProgress?.({
      phase: "buffering",
      completedChunks: index + 1,
      totalChunks: chunks.length,
      totalBytes: normalized.length,
    });
  }
  options?.onProgress?.({
    phase: "pasting",
    completedChunks: chunks.length,
    totalChunks: chunks.length,
    totalBytes: normalized.length,
  });
  await sendCommandUnlessCancelled(
    session,
    `paste-buffer -p -d -b ${bufferName} -t ${pane.paneId}`,
    signal
  );

  return true;
}

/**
 * The pane that input aimed at a whole tab should land in.
 *
 * A tmux tab is two terminals: the window, which is the row in the sidebar and
 * owns the layout, and the pane inside it, which owns the PTY. Only the pane
 * can take input, and anything addressed to the window has nowhere to go --
 * `writeTerminal` fails against an id with no process behind it, and the
 * failure is swallowed, so the keystroke simply disappears.
 *
 * Returns null for anything that is not a tmux window, including a pane, which
 * is already the right target.
 */
export function getActivePaneTerminalIdForWindowTerminal(
  windowTerminalId: string
): string | null {
  const sessionId = windowTerminalToSessionId.get(windowTerminalId);
  const session = sessionId ? controlSessions.get(sessionId) : null;
  if (!session) {
    return null;
  }
  const window = [...session.windows.values()].find(
    (candidate) => candidate.terminalId === windowTerminalId
  );
  if (!window) {
    return null;
  }
  const activePane = window.activePaneId ? session.panes.get(window.activePaneId) : null;
  if (activePane) {
    return activePane.terminalId;
  }
  // No active pane recorded yet -- a tab hydrated but never focused. Any pane
  // of the window beats dropping the input.
  const anyPane = [...session.panes.values()].find(
    (pane) => pane.windowId === window.windowId
  );
  return anyPane?.terminalId ?? null;
}

/**
 * How many cells a tab's screen has: its active pane, columns by rows.
 *
 * What a change percentage is measured against, so the threshold dialog can
 * say where the built-in rule falls on this particular screen.
 */
export function getTmuxWindowScreenCells(windowTerminalId: string): number | null {
  const paneTerminalId = getActivePaneTerminalIdForWindowTerminal(windowTerminalId);
  const sessionId = windowTerminalToSessionId.get(windowTerminalId);
  const session = sessionId ? controlSessions.get(sessionId) : null;
  const pane = session
    ? [...session.panes.values()].find((candidate) => candidate.terminalId === paneTerminalId)
    : null;
  return pane && pane.width > 0 && pane.height > 0 ? pane.width * pane.height : null;
}

export async function sendInputToTmuxTerminal(terminalId: string, data: string): Promise<boolean> {
  const bracketedPastePayload = getBracketedPastePayload(data);
  if (bracketedPastePayload !== null) {
    return sendPasteToTmuxTerminal(terminalId, bracketedPastePayload);
  }

  const inFlight = paneWritesInFlight.get(terminalId);
  if (inFlight) {
    await inFlight;
  }

  const pane = getTmuxPaneStateByTerminal(terminalId);
  const session = pane ? getControlSessionForTerminal(terminalId) : null;
  if (!pane || !session) {
    const terminal = getTerminalSession(terminalId);
    debugLog("tmux.input", "missing pane/session", {
      terminalId,
      backendKind: terminal?.backendKind ?? null,
      tmuxControlSessionId: terminal?.tmuxControlSessionId ?? null,
      tmuxWindowId: terminal?.tmuxWindowId ?? null,
      tmuxPaneId: terminal?.tmuxPaneId ?? null,
      hasPane: Boolean(pane),
      hasSession: Boolean(session),
      runtimeSessionCount: controlSessions.size,
      runtimePaneBindingCount: paneTerminalToSessionId.size,
      runtimeWindowBindingCount: windowTerminalToSessionId.size,
      runtimeTransportBindingCount: transportTerminalToSessionId.size,
      preview: previewDebugText(data, 120),
    });
    return false;
  }

  if (holdInputForQuietControlStream(session, pane, data, "send-keys")) {
    return false;
  }

  // The terminal reports its own focus to a program that asked to be told. It
  // is sent the moment a tab is switched to, which is exactly while the capture
  // that brings that tab up to date is on its way -- so counted as typing, it
  // cancelled that capture every time, for every program that asks. Nobody
  // typed anything.
  if (!isTerminalFocusReport(data)) {
    markPaneUserInput(session, pane, "send-keys");
  }
  lastSessionInputAt.set(session, Date.now());
  debugLog("tmux.input", "send", {
    terminalId,
    sessionId: session.id,
    paneId: pane.paneId,
    bytes: data.length,
    preview: previewDebugText(data, 120),
  });

  const chunks = encodeTmuxSendKeysHex(data);
  const writeBurst = (burst: readonly string[]) =>
    Promise.all(
      burst.map((encodedChunk) =>
        sendCommand(session, `send-keys -t ${pane.paneId} -H ${encodedChunk}`)
      )
    );

  // A whole burst goes out in one turn rather than one chunk per reply.
  // `sendCommand` writes as it is called, so issuing them together is what
  // keeps them contiguous: waiting for each reply left a gap that the next
  // input — an Enter, usually — was written into.
  if (chunks.length <= TMUX_SEND_KEYS_BURST_CHUNKS) {
    await writeBurst(chunks);
    return true;
  }

  // Too big for one burst, so it has to pause for replies. Hold the pane while
  // it does, because those pauses are the gaps this is all about.
  return holdPaneWrites(terminalId, async () => {
    for (let offset = 0; offset < chunks.length; offset += TMUX_SEND_KEYS_BURST_CHUNKS) {
      await writeBurst(chunks.slice(offset, offset + TMUX_SEND_KEYS_BURST_CHUNKS));
    }
    return true;
  });
}

export function handleTmuxTerminalFocus(terminalId: string) {
  // Selecting a tmux window is a tmux command, so a replica asks the desktop
  // window to do it rather than reaching for the control stream itself.
  if (isReplicaClient()) {
    performAction("focusTerminal", terminalId);
    return;
  }

  const session = getControlSessionForTerminal(terminalId);
  if (!session) {
    return;
  }

  const preferredTerminalId = resolvePreferredTerminalFocus(terminalId);
  const pane = getTmuxPaneStateByTerminal(preferredTerminalId);
  const window = pane
    ? session.windows.get(pane.windowId) ?? null
    : getTmuxWindowStateByTerminal(terminalId);
  if (!window) {
    return;
  }

  const placement = adoptSessionPlacementFromWindow(session, window);
  debugLog("tmux.focus", "sync focus", {
    terminalId,
    sessionId: session.id,
    windowId: window.windowId,
    paneId: pane?.paneId ?? null,
    projectId: placement.projectId,
    parentNodeId: placement.parentNodeId,
  });

  suppressWindowOutputActivity(session, window.windowId, "focus-sync");
  void sendCommand(session, `select-window -t ${window.windowId}`).catch((error) => {
    debugLogError("tmux.focus", "select-window failed", error);
  });
  if (pane) {
    suppressPaneOutputActivity(session, pane.paneId, "focus-pane-sync");
    clearPaneBackgroundViewportRefresh(pane);
    if (pane.initialContentCaptured) {
      void refreshPaneContentForFocus(session, pane).catch((error) => {
        debugLogError("tmux.capture", "focus pane redraw failed", error);
      });
    } else {
      queueInitialPaneContentCapture(session, pane, {
        priority: true,
        reason: "focus",
      });
    }
    void sendCommand(session, `select-pane -t ${pane.paneId}`).catch((error) => {
      debugLogError("tmux.focus", "select-pane failed", error);
    });
  }
}

export async function createTmuxWindowForTerminal(terminalId: string): Promise<boolean> {
  const session = getControlSessionForTerminal(terminalId);
  const preferredTerminalId = resolvePreferredTerminalFocus(terminalId);
  const pane = getTmuxPaneStateByTerminal(preferredTerminalId);
  const window = pane
    ? session?.windows.get(pane.windowId) ?? null
    : getTmuxWindowStateByTerminal(terminalId);
  if (!session || !window) {
    debugLog("tmux.action", "new window skipped", {
      terminalId,
      preferredTerminalId,
      reason: !session ? "missing-session" : "missing-window",
      sessionId: session?.id ?? null,
      paneId: pane?.paneId ?? null,
      paneWindowId: pane?.windowId ?? null,
      sessionWindowIds: session ? [...session.windows.keys()] : [],
    });
    return false;
  }

  const placement = adoptSessionPlacementFromWindow(session, window);
  const command = buildTmuxNewWindowCommand({
    targetWindowId: window.windowId,
  });
  debugLog("tmux.action", "new window", {
    terminalId,
    sessionId: session.id,
    windowId: window.windowId,
    paneId: pane?.paneId ?? null,
    projectId: placement.projectId,
    parentNodeId: placement.parentNodeId,
    command,
  });
  const pendingAnchor: PendingNewWindowAnchor = {
    token: generateId(),
    anchorWindowId: window.windowId,
  };
  session.pendingNewWindowAnchors.push(pendingAnchor);
  try {
    await sendCommand(session, command);
  } catch (error) {
    session.pendingNewWindowAnchors = session.pendingNewWindowAnchors.filter(
      (anchor) => anchor.token !== pendingAnchor.token
    );
    throw error;
  }
  return true;
}

export async function splitTmuxTerminal(terminalId: string, direction: "horizontal" | "vertical"): Promise<boolean> {
  const pane = getTmuxPaneStateByTerminal(resolvePreferredTerminalFocus(terminalId));
  const session = pane ? getControlSessionForTerminal(terminalId) : null;
  if (!pane || !session) {
    return false;
  }

  const flag = direction === "horizontal" ? "-h" : "-v";
  debugLog("tmux.action", "split pane", {
    terminalId,
    sessionId: session.id,
    paneId: pane.paneId,
    direction,
  });
  await sendCommand(session, `split-window ${flag} -t ${pane.paneId}`);
  return true;
}

/**
 * Whether a live session is still talking to the server a closed tab came from.
 *
 * The guard that matters: window ids are recycled between tmux server
 * lifetimes, so a transport that has since reattached to a *new* server may
 * well have a window called `@3`, and it is not the one that was closed.
 * Reopening the wrong window is confusing; killing it is destructive.
 *
 * A session with no windows left cannot disagree — closing the last tab is how
 * it got that way — so it counts as a match.
 */
function controlSessionMatchesClosedTab(
  session: TmuxControlSession,
  connectionKey: string | null
): boolean {
  const windows = [...session.windows.values()];
  if (windows.length === 0) {
    return true;
  }
  return windows.some((window) => (window.connectionKey ?? null) === connectionKey);
}

/**
 * The live control session a closed tab belongs to, if any.
 *
 * Deliberately not a search for the window id: closing removed the window from
 * the projection, so by the time anything wants to reopen or reap it, no
 * session claims it.
 */
function findControlSessionForClosedTab(
  tab: Pick<ClosedTmuxTab, "connectionKey" | "sessionId">
): TmuxControlSession | null {
  const remembered = controlSessions.get(tab.sessionId);
  if (remembered && controlSessionMatchesClosedTab(remembered, tab.connectionKey)) {
    return remembered;
  }
  // The transport was rebuilt under a new id, which an app restart does. The
  // connection key is what survives that, so it is the only thing worth
  // matching on here.
  if (tab.connectionKey === null) {
    return null;
  }
  return [...controlSessions.values()].find((candidate) =>
    [...candidate.windows.values()].some(
      (window) => (window.connectionKey ?? null) === tab.connectionKey
    )
  ) ?? null;
}

/**
 * Really destroy a window whose grace period is over.
 *
 * Routed through the same optimistic-cleanup machinery as any other close so
 * it retries and reconciles identically; the only difference is when it runs.
 */
function killClosedTmuxWindow(
  session: TmuxControlSession,
  windowId: string,
  reason: string,
  onConfirmed?: () => void
) {
  ensureOptimisticCloseState(session);
  session.optimisticallyClosedWindowIds.add(windowId);
  debugLog("tmux.action", "killing a closed window", {
    sessionId: session.id,
    windowId,
    reason,
  });
  scheduleOptimisticTmuxCloseCleanup(
    session,
    "window",
    windowId,
    windowId,
    `kill-window -t ${windowId}`,
    [],
    onConfirmed
  );
}

/** The window listed above this one, which is where it belongs on the way back. */
function windowIdAbove(session: TmuxControlSession, windowId: string): string | null {
  const index = session.windowOrder.indexOf(windowId);
  return index > 0 ? session.windowOrder[index - 1] : null;
}

/**
 * What the user put on each of a window's panes, read before they go.
 *
 * The projection is torn down on close, and with it the terminals holding the
 * notes. Reopening builds new ones.
 */
function collectPaneSettings(
  session: TmuxControlSession,
  paneIds: readonly string[]
): Record<string, ClosedTabSettings> {
  const sessions = useTerminalStore.getState().sessions;
  const settings: Record<string, ClosedTabSettings> = {};
  for (const paneId of paneIds) {
    const terminalId = session.panes.get(paneId)?.terminalId;
    const picked = pickClosedTabSettings(terminalId ? sessions[terminalId] : undefined);
    if (Object.keys(picked).length > 0) {
      settings[paneId] = picked;
    }
  }
  return settings;
}

interface ClosedWindowPlacement {
  description?: string;
  parentNodeId: string | null;
  anchorNodeId: string | null;
}

/** A window tab's row, read before closing takes it out of the sidebar. */
function readClosedWindowPlacement(windowTerminalId: string | undefined): ClosedWindowPlacement {
  const found = windowTerminalId
    ? findNodeByTerminalId(useProjectStore.getState().nodes, windowTerminalId)
    : null;
  if (!found) {
    return { parentNodeId: null, anchorNodeId: null };
  }
  const parentNodeId = found.node.parentId ?? null;
  const siblings = parentNodeId ? useProjectStore.getState().nodes[parentNodeId]?.children ?? [] : [];
  const index = siblings.indexOf(found.nodeId);
  return {
    ...(found.node.description ? { description: found.node.description } : {}),
    parentNodeId,
    anchorNodeId: index > 0 ? siblings[index - 1] : null,
  };
}

/**
 * Stop projecting a window but leave it running, so the tab can come back.
 *
 * `kill-window` is irreversible — the pane and everything in it are gone the
 * moment it lands — so closing a tab defers the kill instead. That is the only
 * way reopening can hand back the session rather than an empty shell.
 *
 * Anything evicted past the cap is killed now rather than left running with
 * nothing remembering it.
 */
function tombstoneTmuxWindow(options: {
  session: TmuxControlSession;
  windowId: string;
  paneIds: readonly string[];
  title: string;
  connectionKey: string | null;
  anchorWindowId: string | null;
  settings: ClosedTabSettings;
  paneSettings: Record<string, ClosedTabSettings>;
  placement: ClosedWindowPlacement;
}) {
  const evicted = rememberClosedTab({
    kind: "tmux",
    connectionKey: options.connectionKey,
    sessionId: options.session.id,
    windowId: options.windowId,
    paneIds: [...options.paneIds],
    anchorWindowId: options.anchorWindowId,
    settings: options.settings,
    paneSettings: options.paneSettings,
    title: options.title,
    ...options.placement,
    closedAt: Date.now(),
  });
  endEvictedClosedTmuxTabs(evicted);
  // A local tab pushed out by this one is a shell nothing will reopen now.
  for (const stale of evicted.filter(isClosedLocalTab)) {
    for (const terminalId of stale.terminalIds) {
      closeTerminal(terminalId).catch(() => {});
    }
  }
}

/** Kill the tmux windows behind tabs that fell off the end of the list. */
export function endEvictedClosedTmuxTabs(evicted: readonly ClosedTab[]) {
  for (const stale of evicted.filter(isClosedTmuxTab)) {
    // An evicted entry can belong to another server entirely, so it is not
    // safe to kill it through the session doing the closing.
    const owner = findControlSessionForClosedTab(stale);
    if (owner) {
      killClosedTmuxWindow(owner, stale.windowId, "closed-tab-evicted");
    }
  }
}

export async function closeTmuxTerminal(terminalId: string): Promise<boolean> {
  const terminal = getTerminalSession(terminalId);
  const session = getControlSessionForTerminal(terminalId);
  if (!terminal || !session) {
    return false;
  }
  ensureOptimisticCloseState(session);

  if (terminal.backendKind === "tmux-window" && terminal.tmuxWindowId) {
    const windowId = terminal.tmuxWindowId;
    const paneIds = [...session.panes.values()]
      .filter((pane) => pane.windowId === windowId)
      .map((pane) => pane.paneId);
    debugLog("tmux.action", "close window optimistically", {
      terminalId,
      sessionId: session.id,
      windowId,
    });
    session.optimisticallyClosedWindowIds.add(windowId);
    for (const paneId of paneIds) {
      session.optimisticallyClosedPaneIds.add(paneId);
    }
    const anchorWindowId = windowIdAbove(session, windowId);
    const settings = pickClosedTabSettings(terminal);
    const paneSettings = collectPaneSettings(session, paneIds);
    const placement = readClosedWindowPlacement(terminalId);
    removeWindowProjection(session, windowId);
    syncWindowNodeOrder(session);
    tombstoneTmuxWindow({
      session,
      windowId,
      paneIds,
      title: terminal.title,
      connectionKey: terminal.tmuxConnectionKey ?? null,
      anchorWindowId,
      settings,
      paneSettings,
      placement,
    });
    return true;
  }

  if (terminal.backendKind === "tmux-pane" && terminal.tmuxPaneId && terminal.tmuxWindowId) {
    const paneId = terminal.tmuxPaneId;
    const windowId = terminal.tmuxWindowId;
    const paneCount = [...session.panes.values()].filter((pane) => pane.windowId === windowId).length;
    debugLog("tmux.action", "close pane optimistically", {
      terminalId,
      sessionId: session.id,
      windowId,
      paneId,
      paneCount,
      closesWindow: paneCount <= 1,
    });
    if (paneCount <= 1) {
      const paneIds = [...session.panes.values()]
        .filter((pane) => pane.windowId === windowId)
        .map((pane) => pane.paneId);
      // Read the window before the projection goes: closing the last pane
      // closes the tab, and the tab is what gets reopened.
      const windowState = session.windows.get(windowId);
      const windowTerminal = windowState ? getTerminalSession(windowState.terminalId) : null;
      session.optimisticallyClosedWindowIds.add(windowId);
      for (const closedPaneId of paneIds) {
        session.optimisticallyClosedPaneIds.add(closedPaneId);
      }
      const anchorWindowId = windowIdAbove(session, windowId);
      const settings = pickClosedTabSettings(windowTerminal ?? undefined);
      const paneSettings = collectPaneSettings(session, paneIds);
      const placement = readClosedWindowPlacement(windowState?.terminalId);
      removeWindowProjection(session, windowId);
      syncWindowNodeOrder(session);
      tombstoneTmuxWindow({
        session,
        windowId,
        paneIds,
        title: windowTerminal?.title ?? terminal.title,
        connectionKey: windowState?.connectionKey ?? terminal.tmuxConnectionKey ?? null,
        anchorWindowId,
        settings,
        paneSettings,
        placement,
      });
    } else {
      session.optimisticallyClosedPaneIds.add(paneId);
      removePaneProjection(session, paneId);
      scheduleOptimisticTmuxCloseCleanup(
        session,
        "pane",
        paneId,
        windowId,
        `kill-pane -t ${paneId}`
      );
    }
    return true;
  }

  return false;
}

/**
 * Give a tmux window its name everywhere it shows: the window terminal, each
 * of its panes, and its row in the sidebar.
 *
 * The panes carry the window's name too -- every projection sets them from the
 * same window snapshot, so this is the name they are meant to have. Leaving
 * them out let a rename land in some places and not others: the sidebar and
 * the detail panel read the window terminal and changed at once, while the
 * mobile top bar reads whichever pane is focused and sat on the old name for
 * ten minutes, until something happened to re-project that window.
 */
function applyTmuxWindowTitle(session: TmuxControlSession, window: TmuxWindowState, title: string) {
  window.title = title;
  const terminals = useTerminalStore.getState();
  terminals.patchSession(window.terminalId, { title });
  for (const pane of session.panes.values()) {
    if (pane.windowId === window.windowId) {
      terminals.patchSession(pane.terminalId, { title });
    }
  }
  useProjectStore.getState().patchNode(window.nodeId, { name: title });
}

/**
 * Show a rename on a replica before the desktop has made it.
 *
 * A replica has no tmux session to consult, so the window's panes are found
 * the way the shared document links them: same window, same server.
 */
function applyReplicaRename(terminalId: string, title: string) {
  const terminals = useTerminalStore.getState();
  const terminal = terminals.sessions[terminalId];
  if (!terminal) {
    return;
  }
  const tabTerminalIds = terminal.backendKind === "tmux-window" && terminal.tmuxWindowId
    ? Object.values(terminals.sessions)
      .filter((other) =>
        other.tmuxWindowId === terminal.tmuxWindowId
        && (other.tmuxConnectionKey ?? null) === (terminal.tmuxConnectionKey ?? null))
      .map((other) => other.id)
    : [terminalId];
  for (const id of tabTerminalIds) {
    notePendingEdit("session", id, { title });
    terminals.patchSession(id, { title });
  }
  const projects = useProjectStore.getState();
  for (const node of Object.values(projects.nodes)) {
    if (node.terminalId === terminalId) {
      notePendingEdit("node", node.id, { name: title });
      projects.patchNode(node.id, { name: title });
    }
  }
}

export async function renameTmuxTerminal(terminalId: string, title: string): Promise<boolean> {
  if (isReplicaClient()) {
    // Shown here at once and held against stale snapshots until the desktop's
    // own copy has the new name; waiting for the round trip took seconds.
    applyReplicaRename(terminalId, title);
    performAction("renameTerminal", terminalId, title);
    // The rename lands via the desktop window and comes back in shared state,
    // so the caller must not also apply its local fallback rename.
    const terminal = getTerminalSession(terminalId);
    return terminal?.backendKind === "tmux-window";
  }

  const terminal = getTerminalSession(terminalId);
  const session = getControlSessionForTerminal(terminalId);
  if (!terminal || !session || terminal.backendKind !== "tmux-window" || !terminal.tmuxWindowId) {
    return false;
  }

  debugLog("tmux.action", "rename window", {
    terminalId,
    sessionId: session.id,
    windowId: terminal.tmuxWindowId,
    title,
  });
  // Named here before tmux confirms rather than when %window-renamed comes
  // back. A rename relayed from a phone is published the moment its handler
  // returns, and waiting for tmux meant that snapshot still had the old name
  // -- the phone then heard nothing until the next save, seconds later.
  const window = session.windows.get(terminal.tmuxWindowId);
  const previousTitle = window?.title;
  if (window) {
    applyTmuxWindowTitle(session, window, title);
  }
  try {
    await sendCommand(session, `rename-window -t ${terminal.tmuxWindowId} ${quoteTmuxCommandArgument(title)}`);
  } catch (error) {
    if (window && previousTitle !== undefined && window.title === title) {
      applyTmuxWindowTitle(session, window, previousTitle);
    }
    throw error;
  }
  return true;
}

function getTmuxWindowGridSize(session: TmuxControlSession, windowId: string) {
  const panes = [...session.panes.values()].filter((pane) => pane.windowId === windowId);
  return {
    cols: Math.max(1, ...panes.map((pane) => pane.left + pane.width)),
    rows: Math.max(1, ...panes.map((pane) => pane.top + pane.height)),
  };
}

function applyTmuxWindowSize(
  session: TmuxControlSession,
  windowState: TmuxWindowState,
  cols: number,
  rows: number,
  details: Record<string, unknown>,
  options: {
    forceRefresh?: boolean;
    forceReason?: string;
  } = {}
): boolean {
  const nextCols = Math.max(2, Math.floor(cols));
  const nextRows = Math.max(1, Math.floor(rows));
  if (!Number.isFinite(nextCols) || !Number.isFinite(nextRows)) {
    return false;
  }

  // Checked here rather than at the call sites. One of the three checked it
  // and two did not, so a ResizeObserver that measured a pane mid-layout --
  // 42 pixels wide, five columns -- went straight to tmux as a real size.
  // tmux reflowed the pane to five columns and back forty times, which is
  // what left one tab's spinner frozen while it churned.
  if (!isUsableTmuxWindowSize(nextCols, nextRows)) {
    debugLog("tmux.size", "ignoring an unusable window measurement", {
      sessionId: session.id,
      windowId: windowState.windowId,
      ...details,
      size: `${nextCols}x${nextRows}`,
    });
    return false;
  }

  const nextSize = `${nextCols}x${nextRows}`;
  ensureTmuxClientSizeState(session);
  const cachedWindowSize = session.windowSizes.get(windowState.windowId) ?? null;
  const forceRefresh = options.forceRefresh === true;
  if (cachedWindowSize === nextSize && !forceRefresh) {
    return false;
  }

  if (session.clientSize === nextSize && !forceRefresh) {
    session.windowSizes.set(windowState.windowId, nextSize);
    debugLog("tmux.size", "skip client resize for already-applied size", {
      sessionId: session.id,
      windowId: windowState.windowId,
      ...details,
      size: nextSize,
    });
    return false;
  }

  const previousClientSize = session.clientSize;
  markTmuxClientSize(session, nextSize);
  beginTmuxClientResizeLayoutSuppression(session, windowState.windowId);
  const resizeReason = options.forceReason ?? "tmux-client-resize";
  session.pendingWindowRedraws.add(windowState.windowId);
  // refresh-client -C is a client-wide operation even when Dispatcher initiates
  // it from one visible tab. tmux can fan out layout/redraw output for sibling
  // windows; treating that as pane activity turns inactive tabs green. Mark the
  // whole control session as resize-related for status and output accounting.
  markStatusResizeSuppression(getTmuxSessionStatusTerminalIds(session), resizeReason);
  suppressSessionOutputActivity(session, resizeReason, STATUS_RESIZE_SUPPRESSION_MS);
  beginWindowLayoutRedrawBarrier(session, windowState.windowId, options.forceReason ?? "client-resize");
  debugLog("tmux.size", forceRefresh ? "force window size refresh" : "sync window size", {
    sessionId: session.id,
    windowId: windowState.windowId,
    ...details,
    size: nextSize,
    cachedWindowSize,
    forceRefresh,
    forceReason: options.forceReason ?? null,
  });
  void sendCommand(session, `refresh-client -C ${nextSize}`)
    .then(() => {
      scheduleRefresh(session, windowState.windowId);
    })
    .catch((error) => {
      if (session.clientSize === nextSize) {
        session.clientSize = previousClientSize;
        for (const knownWindow of session.windows.values()) {
          if (session.windowSizes.get(knownWindow.windowId) === nextSize) {
            if (previousClientSize) {
              session.windowSizes.set(knownWindow.windowId, previousClientSize);
            } else {
              session.windowSizes.delete(knownWindow.windowId);
            }
          }
        }
      }
      session.pendingWindowRedraws.delete(windowState.windowId);
      debugLogError("tmux.size", "refresh-client failed", error);
    });
  return true;
}

export function syncTmuxWindowSize(layoutId: string, widthPx: number, heightPx: number) {
  const windowState = getTmuxWindowStateByTerminal(layoutId);
  const session = getControlSessionForTerminal(layoutId);
  if (!windowState || !session || !windowState.activePaneId) {
    return false;
  }

  if (isTmuxWindowUserPaneResizeLocked(session, windowState.windowId)) {
    debugLog("tmux.size", "skip window size sync during user pane resize", {
      layoutId,
      sessionId: session.id,
      windowId: windowState.windowId,
      widthPx,
      heightPx,
    });
    return false;
  }

  const activePaneTerminalId = session.panes.get(windowState.activePaneId)?.terminalId;
  if (!activePaneTerminalId) {
    return false;
  }

  const cellSize = getTerminalCellSize(activePaneTerminalId);
  if (!cellSize || cellSize.width <= 0 || cellSize.height <= 0) {
    debugLog("tmux.size", "missing cell size", {
      layoutId,
      sessionId: session.id,
      activePaneTerminalId,
      widthPx,
      heightPx,
    });
    return false;
  }

  const activePane = session.panes.get(windowState.activePaneId) ?? null;
  const totalWindowGrid = getTmuxWindowGridSize(session, windowState.windowId);
  const paneCount = [...session.panes.values()].filter(
    (candidate) => candidate.windowId === windowState.windowId
  ).length;
  const viewportSize = getTerminalViewportSize(activePaneTerminalId);
  const cols = Math.max(2, Math.floor(widthPx / cellSize.width));
  const rows = Math.max(1, Math.floor(heightPx / cellSize.height));
  if (!isUsableTmuxWindowSize(cols, rows)) {
    // The container is hidden or not laid out yet. Passing this on would
    // reflow the pane to a couple of columns and destroy its contents; the
    // next honest measurement will resize it properly.
    debugLog("tmux.size", "ignoring an unusable window measurement", {
      layoutId,
      sessionId: session.id,
      widthPx,
      heightPx,
      cols,
      rows,
      cachedWindowSize: `${totalWindowGrid.cols}x${totalWindowGrid.rows}`,
    });
    return false;
  }
  const windowGridStale = totalWindowGrid.cols !== cols || totalWindowGrid.rows !== rows;
  if (windowGridStale && paneCount === 1) {
    // If the React canvas resized while tmux still reports the old grid, our
    // cached client size can look "already applied" even though the pane model
    // and xterm are stale. Re-send refresh-client so tmux emits a fresh layout.
    if (activePane) {
      syncTerminalFrontendSize(activePaneTerminalId, cols, rows);
    }
  }
  return applyTmuxWindowSize(session, windowState, cols, rows, {
    layoutId,
    activePaneTerminalId,
    widthPx,
    heightPx,
    cellWidth: cellSize.width,
    cellHeight: cellSize.height,
    viewportWidthPx: viewportSize?.width ?? null,
    viewportHeightPx: viewportSize?.height ?? null,
    activePaneCols: activePane?.width ?? null,
    activePaneRows: activePane?.height ?? null,
    paneCount,
    totalWindowCols: totalWindowGrid.cols,
    totalWindowRows: totalWindowGrid.rows,
    source: "outer-canvas",
    windowGridStale,
  }, {
    forceRefresh: windowGridStale,
    forceReason: windowGridStale ? "window-grid-stale" : undefined,
  });
}

export function syncTmuxWindowSizeFromPaneTerminal(terminalId: string): boolean {
  const pane = getTmuxPaneStateByTerminal(terminalId);
  const session = pane ? getControlSessionForTerminal(terminalId) : null;
  const windowState = pane && session ? session.windows.get(pane.windowId) ?? null : null;
  if (!pane || !session || !windowState) {
    return false;
  }

  if (isTmuxWindowUserPaneResizeLocked(session, pane.windowId)) {
    debugLog("tmux.size", "skip pane viewport sync during user pane resize", {
      terminalId,
      sessionId: session.id,
      windowId: pane.windowId,
      paneId: pane.paneId,
    });
    return false;
  }

  const cellSize = getTerminalCellSize(terminalId);
  const viewportSize = getTerminalViewportSize(terminalId);
  if (!cellSize || !viewportSize || cellSize.width <= 0 || cellSize.height <= 0) {
    debugLog("tmux.size", "missing pane viewport metrics", {
      terminalId,
      sessionId: session.id,
      windowId: pane.windowId,
      hasCellSize: Boolean(cellSize),
      hasViewportSize: Boolean(viewportSize),
    });
    return false;
  }

  const totalWindowGrid = getTmuxWindowGridSize(session, pane.windowId);
  const paneCount = [...session.panes.values()].filter((candidate) => candidate.windowId === pane.windowId).length;
  if (paneCount > 1) {
    debugLog("tmux.size", "skip pane viewport sync for split window", {
      terminalId,
      sessionId: session.id,
      windowId: pane.windowId,
      paneId: pane.paneId,
      paneCount,
      viewportWidthPx: viewportSize.width,
      viewportHeightPx: viewportSize.height,
      cellWidth: cellSize.width,
      cellHeight: cellSize.height,
      paneCols: pane.width,
      paneRows: pane.height,
      totalWindowCols: totalWindowGrid.cols,
      totalWindowRows: totalWindowGrid.rows,
    });
    // Split windows are sized from the outer canvas, which can't see
    // container shrinks inside the pane (e.g. the search bar opening). If the
    // pane grid no longer fits its mount, settle the window so the grid
    // overflow corrector re-sends the client size.
    if (
      pane.width > Math.floor(viewportSize.width / cellSize.width)
      || pane.height > Math.floor(viewportSize.height / cellSize.height)
    ) {
      scheduleRefresh(session, pane.windowId);
    }
    return false;
  }

  const inferredWindowSize = computeTmuxWindowSizeFromPaneViewport({
    viewportWidthPx: viewportSize.width,
    viewportHeightPx: viewportSize.height,
    cellWidthPx: cellSize.width,
    cellHeightPx: cellSize.height,
    activePaneCols: pane.width,
    activePaneRows: pane.height,
    totalWindowCols: totalWindowGrid.cols,
    totalWindowRows: totalWindowGrid.rows,
  });
  if (!inferredWindowSize) {
    return false;
  }

  const paneGridStale =
    pane.width !== inferredWindowSize.cols || pane.height !== inferredWindowSize.rows;
  // Keep the local xterm grid tied to the visible viewport even before tmux's
  // layout-change arrives. A stale xterm row count is what makes cursor-addressed
  // redraws from Claude/vim paint over the wrong part of the screen.
  syncTerminalFrontendSize(
    terminalId,
    paneGridStale ? inferredWindowSize.cols : pane.width,
    paneGridStale ? inferredWindowSize.rows : pane.height
  );

  return applyTmuxWindowSize(session, windowState, inferredWindowSize.cols, inferredWindowSize.rows, {
    terminalId,
    paneId: pane.paneId,
    viewportWidthPx: viewportSize.width,
    viewportHeightPx: viewportSize.height,
    cellWidth: cellSize.width,
    cellHeight: cellSize.height,
    activePaneCols: pane.width,
    activePaneRows: pane.height,
    totalWindowCols: totalWindowGrid.cols,
    totalWindowRows: totalWindowGrid.rows,
    source: "pane-resize-observer",
    paneGridStale,
  }, {
    forceRefresh: paneGridStale,
    forceReason: paneGridStale ? "pane-grid-stale" : undefined,
  });
}

export function isTmuxTransportTerminal(terminalId: string): boolean {
  return getTerminalSession(terminalId)?.backendKind === "tmux-transport";
}

export function isLiveTmuxTerminal(terminalId: string): boolean {
  const terminal = getTerminalSession(terminalId);
  if (!terminal?.tmuxControlSessionId) {
    return false;
  }

  return (
    terminal.backendKind === "tmux-transport"
    || terminal.backendKind === "tmux-window"
    || terminal.backendKind === "tmux-pane"
  );
}

export function isDisconnectedTmuxPlaceholderTerminal(terminalId: string): boolean {
  const terminal = getTerminalSession(terminalId);
  if (!terminal || terminal.tmuxControlSessionId) {
    return false;
  }

  return terminal.backendKind === "tmux-window" || terminal.backendKind === "tmux-pane";
}

export function getTmuxLayoutKeyForTerminal(terminalId: string): string | null {
  const terminal = getTerminalSession(terminalId);
  if (!terminal?.tmuxControlSessionId) {
    return null;
  }
  const layouts = useLayoutStore.getState().layouts;
  return findLayoutKeyForTerminal(layouts, terminalId);
}

export function beginTmuxPaneResizeByTerminal(terminalId: string): boolean {
  const pane = getTmuxPaneStateByTerminal(terminalId);
  const session = pane ? getControlSessionForTerminal(terminalId) : null;
  if (!pane || !session) {
    return false;
  }

  lockTmuxWindowForUserPaneResize(session, pane.windowId, "drag-start");
  return true;
}

export function resizeTmuxPaneByTerminal(
  terminalId: string,
  direction: "horizontal" | "vertical",
  delta: number
): boolean {
  const pane = getTmuxPaneStateByTerminal(terminalId);
  const session = pane ? getControlSessionForTerminal(terminalId) : null;
  if (!pane || !session) {
    return false;
  }

  if (delta === 0) {
    clearTmuxWindowUserPaneResizeLock(session, pane.windowId, "drag-end-noop");
    // A container resize landing while the lock was held was dropped by the
    // sync paths with only a one-frame retry; settle the window so the grid
    // overflow corrector can catch any clipping the drop left behind.
    scheduleRefresh(session, pane.windowId);
    return false;
  }

  lockTmuxWindowForUserPaneResize(session, pane.windowId, "resize-pane-command");
  const absDelta = Math.abs(delta);
  let flag: string;
  if (direction === "horizontal") {
    flag = delta > 0 ? "-R" : "-L";
  } else {
    flag = delta > 0 ? "-D" : "-U";
  }

  debugLog("tmux.action", "resize pane", {
    terminalId,
    sessionId: session.id,
    paneId: pane.paneId,
    direction,
    delta,
    flag,
  });
  void sendCommand(session, `resize-pane -t ${pane.paneId} ${flag} ${absDelta}`)
    .then(() => {
      clearTmuxWindowUserPaneResizeLock(session, pane.windowId, "resize-pane-complete");
      scheduleRefresh(session, pane.windowId);
    })
    .catch((error) => {
      clearTmuxWindowUserPaneResizeLock(session, pane.windowId, "resize-pane-failed");
      scheduleRefresh(session, pane.windowId);
      debugLogError("tmux.action", "resize-pane failed", error);
    });
  return true;
}

export function handleTransportTerminalExit(terminalId: string) {
  const sessionId = transportTerminalToSessionId.get(terminalId);
  if (!sessionId) {
    return;
  }

  const session = controlSessions.get(sessionId);
  if (!session) {
    return;
  }

  debugLog("tmux.session", "transport terminal exited", {
    terminalId,
    sessionId: session.id,
    windows: session.windows.size,
    panes: session.panes.size,
  });

  teardownControlSession(session, "transport-pty-exit");
}

// The desktop window is the only tmux driver, so it is also the one that
// performs these when a replica relays them.
registerActionHandler("focusTerminal", (terminalId) => {
  // Move the master's own active tab too, not just tmux's focus. The master
  // publishes the shared document, so leaving its value behind meant the next
  // snapshot reverted the replica that asked for the change.
  const preferredTerminalId = resolvePreferredTerminalFocus(terminalId);
  useTerminalStore.getState().setActiveTerminal(preferredTerminalId);
  handleTmuxTerminalFocus(preferredTerminalId);
});
registerActionHandler("renameTerminal", (terminalId, name) => {
  void renameTmuxTerminal(terminalId, name);
});

/**
 * Answer a replica's snapshot request for a tmux pane straight from tmux.
 *
 * This desktop's own copy of a pane is no use for it: a pane that is not on
 * screen here has its output parked rather than rendered, and only gets its
 * history back when someone looks at it, so a phone opening a tab the desktop
 * had hidden used to get one screenful and nothing to scroll. tmux has the
 * whole thing regardless.
 *
 * The replay is handed over from the capture's `%end`, synchronously. tmux
 * answers a command only after the output it had already queued, so the
 * capture describes the pane exactly as of that point in the stream; output
 * after it is broadcast as it is parsed, which is after this returns, so it
 * lands behind the snapshot rather than being lost or applied twice.
 */
function captureTmuxPaneForReplica(
  terminalId: string,
  maxBytes: number,
  deliver: (replay: string | null) => void
): boolean {
  const session = getControlSessionForTerminal(terminalId);
  const pane = getTmuxPaneStateByTerminal(terminalId);
  if (!session || !pane) {
    return false;
  }

  let delivered = false;
  const finish = (replay: string | null) => {
    if (delivered) {
      return;
    }
    delivered = true;
    deliver(replay);
  };

  let state: TmuxReplicaPaneState | null = null;
  // The alternate screen has no scrollback to send, and asking for history
  // there would return the normal screen's lines above it instead.
  const replicaHistoryLines = pane.alternateOn
    ? 0
    : resolveTmuxCaptureHistoryLines(TMUX_REPLICA_HISTORY_LINES);
  // Queued together so tmux runs them in the same drain, with no pane output
  // in between to make the cursor disagree with the text.
  sendCommand(session, buildTmuxReplicaPaneStateCommand(pane.paneId), {
    onSettle: (lines) => {
      state = parseTmuxReplicaPaneState(lines[0]);
    },
  }).catch(() => {});
  sendCommand(
    session,
    buildTmuxPaneCaptureCommand({
      paneId: pane.paneId,
      includeHistory: replicaHistoryLines > 0,
      historySize: replicaHistoryLines,
    }),
    {
      onSettle: (lines) => {
        finish(buildReplicaPaneReplay({
          lines,
          state,
          requestedHistoryLines: replicaHistoryLines,
          fallbackHeight: pane.height,
          maxBytes,
        }));
      },
    }
  ).catch((error) => {
    debugLog("tmux.capture", "replica pane capture failed", {
      sessionId: session.id,
      paneId: pane.paneId,
      terminalId,
      error: error instanceof Error ? error.message : String(error),
    });
    finish(null);
  });
  return true;
}

setTerminalSnapshotSource(captureTmuxPaneForReplica);

/**
 * Re-establish control sessions for transports that outlived the UI.
 *
 * The PTY carrying `tmux -CC` survives a reload, so the tmux client on the far
 * end is still attached and still in control mode — but this process has
 * forgotten every window and pane it knew. Rather than make the user attach
 * again (another ssh, another passcode, another `tmux -CC a`), poke the live
 * transport with a harmless command. tmux answers with a `%begin`/`%end` block,
 * the transport router recognises the control stream exactly as it does for a
 * fresh attach, and the session bootstraps itself from there.
 */
export function resumeLiveControlSessions(liveTerminalIds: ReadonlySet<string>) {
  if (!isPrimaryClient() || liveTerminalIds.size === 0) {
    return;
  }

  const sessions = useTerminalStore.getState().sessions;
  const transportIds = Object.entries(sessions)
    .filter(([, terminal]) => terminal.backendKind === "tmux-transport")
    .map(([id]) => id);
  debugLog("tmux.session", "resume scan", {
    liveTerminalIds: liveTerminalIds.size,
    transports: transportIds.length,
    liveTransports: transportIds.filter((id) => liveTerminalIds.has(id)).length,
    sampleLive: [...liveTerminalIds].slice(0, 3).map((id) => id.slice(0, 8)),
    sampleTransports: transportIds.slice(0, 3).map((id) => id.slice(0, 8)),
  });
  // Before a single channel is attached, because everything that arrives
  // from here is this reconnection's own noise.
  //
  // Arming it per session as each one was recovered was too late: the store
  // brings the terminals back before the control sessions are rebuilt, so
  // output reached them first. Measured -- suppression armed at 15:15:45.8,
  // the bytes that set the timestamps arrived at 15:15:41, and the tabs
  // claimed attention anyway. There is no ordering to get right if every
  // terminal is covered before the reconnect begins.
  markStatusResizeSuppression(
    Object.keys(sessions),
    "reattached-after-reload",
    Date.now(),
    TMUX_REATTACH_SUPPRESSION_MS
  );
  for (const [terminalId, terminal] of Object.entries(sessions)) {
    if (terminal.backendKind !== "tmux-transport" || !liveTerminalIds.has(terminalId)) {
      continue;
    }
    // Re-attach the backend output channel first, and do it even for a session
    // that was already recovered from the store. The transport tab is normally
    // never mounted — once tmux windows become the visible tabs, nothing
    // renders the transport — so a mount will not do this for us. Without a
    // channel the backend reads this PTY into its replay ring and the control
    // stream never reaches the router: input still works, but no output is
    // parsed, so panes stay blank and queued commands never run.
    ensureTerminalOutputChannel(terminalId);

    const existingSessionId = transportTerminalToSessionId.get(terminalId) ?? terminalId;
    const existing = controlSessions.get(existingSessionId);
    if (existing) {
      // The session came back from the store with its windows and panes, but
      // this UI has never seen a single byte of their output — the xterms are
      // empty. Ask tmux what is on each screen, or a pane stays blank until it
      // happens to produce output, which for a finished agent is never.
      for (const pane of existing.panes.values()) {
        pane.initialContentCaptured = false;
        queueInitialPaneContentCapture(existing, pane, {
          reason: "resume-after-reload",
          priority: isPaneVisibleInActiveWindow(existing, pane),
        });
      }
      // And ask what windows there are. The store's idea of them can be out
      // of date — a window created elsewhere, renamed, or one this app
      // wrongly dropped — and until something asks, a tab that exists on the
      // server has no way back onto the screen.
      scheduleRefresh(existing);
      debugLog("tmux.session", "requested pane content and window list after reload", {
        transportTerminalId: terminalId,
        panes: existing.panes.size,
      });
      continue;
    }
    if (transportTerminalToSessionId.has(terminalId)) {
      continue;
    }

    debugLog("tmux.session", "resuming control session after reload", {
      transportTerminalId: terminalId,
    });
    recordSessionEvent("tmux-control-session-resumed", { terminalId });

    // The frontend must already be listening before the reply arrives.
    ensureTerminalFrontend(terminalId);
    // A no-op query: it changes nothing but forces tmux to emit a control-mode
    // block, which is what the router needs in order to latch on.
    transportUnmatchedBlocksOwed.set(
      terminalId,
      (transportUnmatchedBlocksOwed.get(terminalId) ?? 0) + 1
    );
    writeTerminal(terminalId, "list-sessions -F ''\n").catch((error) => {
      transportUnmatchedBlocksOwed.set(
        terminalId,
        Math.max(0, (transportUnmatchedBlocksOwed.get(terminalId) ?? 1) - 1)
      );
      debugLogError("tmux.session", "resume nudge failed", error);
    });
  }
}

/**
 * Put back what the user had written on a reopened tab.
 *
 * The window returns as a new terminal, so its notes would otherwise be blank:
 * the program is back and everything said about it is gone. Only into a
 * terminal that has nothing of its own, in case it was somehow written to on
 * the way back.
 */
function restoreClosedTabSettings(
  session: TmuxControlSession,
  windowTerminalId: string,
  closed: ClosedTmuxTab
) {
  const store = useTerminalStore.getState();
  const apply = (terminalId: string | undefined, settings: ClosedTabSettings | undefined) => {
    if (!terminalId || !settings || Object.keys(settings).length === 0) {
      return;
    }
    const current = store.sessions[terminalId];
    if (!current) {
      return;
    }
    const patch: ClosedTabSettings = { ...settings };
    if (current.notes) {
      delete patch.notes;
    }
    store.patchSession(terminalId, patch);
  };
  apply(windowTerminalId, closed.settings);
  for (const [paneId, settings] of Object.entries(closed.paneSettings ?? {})) {
    apply(session.panes.get(paneId)?.terminalId, settings);
  }
  debugLog("tmux.action", "restored a reopened tab's settings", {
    windowId: closed.windowId,
    notesLength: closed.settings?.notes?.length ?? 0,
    panes: Object.keys(closed.paneSettings ?? {}).length,
  });
}

/**
 * Bring back the most recently closed tab, Chrome-style.
 *
 * The window was never killed, so this is only a matter of letting it be
 * projected again and asking tmux to describe it. Returns false when there is
 * nothing left to reopen, so the caller can stay silent rather than appear to
 * have done something.
 */
export async function reopenLastClosedTmuxTab(): Promise<boolean> {
  const closed = peekMostRecentlyClosedTmux(Date.now());
  if (!closed) {
    debugLog("tmux.action", "nothing left to reopen", {});
    return false;
  }
  return reopenClosedTmuxTab(closed);
}

/**
 * Bring a closed tab back while its server cannot be reached.
 *
 * Reopening is often just to look at a tab again -- its title, its notes,
 * what it was for -- and none of that needs the server. Refusing because the
 * window could not be asked for left the shortcut doing nothing at all for as
 * long as the newest closed tab sat on a dead connection, and every older one
 * stuck behind it. So the tab comes back as a disconnected one, the same thing
 * a restart leaves for a server that is down, with what was set on it; when
 * the server is attached again the window is adopted into it as usual.
 */
function reopenClosedTmuxTabOffline(
  closed: ClosedTmuxTab,
  session: TmuxControlSession | null,
  reason: string
): boolean {
  if (session) {
    // So that the window, if the connection comes back, is projected into
    // this tab rather than kept hidden as closed.
    ensureOptimisticCloseState(session);
    session.optimisticallyClosedWindowIds.delete(closed.windowId);
    for (const paneId of closed.paneIds ?? []) {
      session.optimisticallyClosedPaneIds.delete(paneId);
    }
  }

  const projectState = useProjectStore.getState();
  const terminalState = useTerminalStore.getState();
  const windowTerminalId = generateId();
  const panes = (closed.paneIds ?? []).map((paneId) => ({ paneId, terminalId: generateId() }));
  const disconnected = (id: string, extra: Partial<TerminalSession>): TerminalSession => ({
    id,
    title: closed.title,
    notes: "",
    hasDetectedActivity: false,
    lastUserInputAt: 0,
    lastOutputAt: 0,
    isNeedsAttention: false,
    isPossiblyDone: false,
    isLongInactive: false,
    isRecentlyFocused: false,
    backendKind: "tmux-window",
    tmuxConnectionKey: closed.connectionKey ?? undefined,
    tmuxWindowId: closed.windowId,
    ...extra,
  });
  useTerminalStore.setState((state) => {
    const sessions = { ...state.sessions };
    sessions[windowTerminalId] = disconnected(windowTerminalId, { ...(closed.settings ?? {}) });
    for (const pane of panes) {
      sessions[pane.terminalId] = disconnected(pane.terminalId, {
        backendKind: "tmux-pane",
        tmuxPaneId: pane.paneId,
        ...(closed.paneSettings?.[pane.paneId] ?? {}),
      });
    }
    return { sessions };
  });
  useLayoutStore.setState((state) => ({
    layouts: {
      ...state.layouts,
      [windowTerminalId]: createLeaf(panes[0]?.terminalId ?? windowTerminalId),
    },
  }));

  // Where it was, then beside the window that sat above it, then with the
  // rest of its connection's tabs, then wherever the user is.
  const anchorWindowNode = closed.anchorWindowId
    ? Object.entries(terminalState.sessions)
      .filter(([, value]) =>
        value.backendKind === "tmux-window"
        && value.tmuxWindowId === closed.anchorWindowId
        && (value.tmuxConnectionKey ?? null) === closed.connectionKey
      )
      .map(([id]) => findNodeByTerminalId(projectState.nodes, id))
      .find((entry) => entry !== null) ?? null
    : null;
  const activeProject = projectState.activeProjectId
    ? projectState.projects[projectState.activeProjectId]
    : projectState.projects[projectState.projectOrder[0]];
  const parentNodeId = [
    closed.parentNodeId ?? null,
    anchorWindowNode?.node.parentId ?? null,
    session?.parentNodeId ?? null,
    activeProject?.rootGroupId ?? null,
  ].find((id): id is string => Boolean(id && projectState.nodes[id])) ?? null;
  if (!parentNodeId) {
    debugLog("tmux.action", "nowhere to put a reopened tab", { windowId: closed.windowId });
    return false;
  }
  const nodeId = generateId();
  projectState.addNode({
    id: nodeId,
    type: "terminal",
    name: closed.title,
    ...(closed.description ? { description: closed.description } : {}),
    terminalId: windowTerminalId,
    parentId: parentNodeId,
  });
  const siblings = useProjectStore.getState().nodes[parentNodeId]?.children ?? [];
  const anchorNodeId = parentNodeId === closed.parentNodeId && closed.anchorNodeId !== undefined
    ? closed.anchorNodeId
    : anchorWindowNode?.node.parentId === parentNodeId
      ? anchorWindowNode.nodeId
      : undefined;
  const anchorIndex = anchorNodeId ? siblings.indexOf(anchorNodeId) : -1;
  if (anchorNodeId === null) {
    projectState.insertChildAt(parentNodeId, nodeId, 0);
  } else if (anchorIndex >= 0) {
    projectState.insertChildAt(parentNodeId, nodeId, anchorIndex + 1);
  } else {
    projectState.addChildToNode(parentNodeId, nodeId);
  }

  forgetClosedTab(closed);
  const projectId = findProjectIdForTerminal(
    useProjectStore.getState().projects,
    useProjectStore.getState().projectOrder,
    useProjectStore.getState().nodes,
    useTerminalStore.getState().sessions,
    windowTerminalId
  );
  if (projectId) {
    useProjectStore.getState().setActiveProject(projectId);
  }
  useTerminalStore.getState().setActiveTerminal(panes[0]?.terminalId ?? windowTerminalId);
  debugLog("tmux.action", "reopened a closed tab while its server is unreachable", {
    windowId: closed.windowId,
    title: closed.title,
    reason,
    sessionId: session?.id ?? null,
    parentNodeId,
    closedForMs: Date.now() - closed.closedAt,
  });
  return true;
}

/** Bring back one particular closed tmux tab. */
export async function reopenClosedTmuxTab(closed: ClosedTmuxTab): Promise<boolean> {
  const session = findControlSessionForClosedTab(closed);
  if (!session) {
    return reopenClosedTmuxTabOffline(closed, null, "no control session");
  }
  if (session.controlStreamStalledSince !== null || !session.controlModeActive) {
    return reopenClosedTmuxTabOffline(closed, session, "control stream not answering");
  }

  // Un-hide the window and its panes. Both halves matter: a window whose panes
  // are still suppressed projects as empty and is skipped, which looks exactly
  // like the reopen having done nothing.
  ensureOptimisticCloseState(session);
  session.optimisticallyClosedWindowIds.delete(closed.windowId);
  for (const paneId of closed.paneIds ?? []) {
    session.optimisticallyClosedPaneIds.delete(paneId);
  }

  // Back into the session's window order before the refresh, because the
  // sidebar row is inserted from that order. Without it the window projects
  // and its terminals come back, but the row is never attached to its parent —
  // the tab returns with nowhere to appear.
  session.windowOrder = insertWindowIdAfterAnchor(
    session.windowOrder,
    closed.windowId,
    closed.anchorWindowId ?? null
  );

  debugLog("tmux.action", "reopening a closed tab", {
    sessionId: session.id,
    windowId: closed.windowId,
    title: closed.title,
    closedForMs: Date.now() - closed.closedAt,
  });

  // The tombstone stays on disk until this succeeds, so the check that keeps a
  // closed tab hidden has to be told this one is on its way back.
  session.reopeningWindowIds ??= new Set<string>();
  session.reopeningWindowIds.add(closed.windowId);
  try {
    await refreshSingleWindow(session, closed.windowId);
  } catch (error) {
    // The server could not be asked -- a dropped ssh leaves the control stream
    // answering nothing. Bring the tab back disconnected instead.
    debugLogError("tmux.action", "could not reach the server to reopen a tab", error);
    session.reopeningWindowIds.delete(closed.windowId);
    return reopenClosedTmuxTabOffline(closed, session, "window list request failed");
  } finally {
    session.reopeningWindowIds.delete(closed.windowId);
  }

  const restored = session.windows.get(closed.windowId);
  if (!restored) {
    // The server answered and the window is not there. Nothing will bring it
    // back, so stop offering it and let the next press reach an older tab.
    forgetClosedTab(closed);
    debugLog("tmux.action", "reopened window is gone; forgetting it", {
      sessionId: session.id,
      windowId: closed.windowId,
      title: closed.title,
    });
    return false;
  }

  forgetClosedTab(closed);
  restoreClosedTabSettings(session, restored.terminalId, closed);
  // The window comes back as a new row, and the description lived on the old
  // one.
  if (closed.description && !useProjectStore.getState().nodes[restored.nodeId]?.description) {
    useProjectStore.getState().updateNodeDescription(restored.nodeId, closed.description);
  }

  // Land in the tab, the way a browser does. Without this the reopen is
  // invisible: the window returns to its own place among twenty others and
  // nothing else moves, which reads as the shortcut having done nothing — and
  // the next press brings back something closed hours ago.
  const focusTarget = resolvePreferredTerminalFocus(restored.terminalId);
  const placement = adoptSessionPlacementFromWindow(session, restored);
  if (placement.projectId) {
    useProjectStore.getState().setActiveProject(placement.projectId);
  }
  useTerminalStore.getState().setActiveTerminal(focusTarget);
  handleTmuxTerminalFocus(focusTarget);
  debugLog("tmux.action", "focused a reopened tab", {
    sessionId: session.id,
    windowId: closed.windowId,
    terminalId: restored.terminalId,
    focusTarget,
    projectId: placement.projectId,
  });
  return true;
}

/**
 * Kill anything whose grace period has run out.
 *
 * Driven from a timer rather than checked on close, because the whole point is
 * that the deadline falls long after anyone was interacting with the tab.
 */
export function reapExpiredClosedTmuxTabs(): void {
  for (const tab of expiredClosedTabs(Date.now()).filter(isClosedTmuxTab)) {
    const session = findControlSessionForClosedTab(tab);
    if (!session || !session.controlModeActive) {
      // Nothing can reach it right now: the transport has not attached yet,
      // the server is gone, or it has restarted and the window id belongs to
      // somebody else. The entry stays, so the tab stays closed, and a later
      // tick kills the window if the server comes back.
      //
      // Control mode is checked as well as the session, because this sweep
      // runs at startup: a session recovered from the store is matched by any
      // tombstone — it has no windows yet, so it cannot disagree with one —
      // but it cannot carry a command, and every retry would be dropped.
      debugLog("tmux.action", "expired closed tab has no reachable session", {
        windowId: tab.windowId,
        title: tab.title,
        sessionId: session?.id ?? null,
      });
      continue;
    }
    // Forgotten only once the server agrees the window is gone. The kill is
    // optimistic and everything chasing it is in memory, so dropping the entry
    // up front means a kill that never lands — the app quits, the ssh link
    // drops — leaves the window running with nothing left to suppress it, and
    // the tab comes back on the next attach.
    killClosedTmuxWindow(session, tab.windowId, "grace-period-expired", () => {
      forgetClosedTab(tab);
    });
  }
}
