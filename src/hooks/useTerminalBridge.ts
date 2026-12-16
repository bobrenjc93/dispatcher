import { useEffect, useRef, useCallback, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebglAddon } from "@xterm/addon-webgl";
import { Channel } from "@tauri-apps/api/core";
import { readText as readClipboardText, writeText as writeClipboardText } from "@tauri-apps/plugin-clipboard-manager";
import { open } from "@tauri-apps/plugin-shell";
import {
  createTerminal as createPty,
  describeCommandError,
  writeTerminal,
  resizeTerminal,
  warmPool,
} from "../lib/tauriCommands";
import type { TerminalOutputPayload } from "../lib/tauriCommands";
import type { TerminalBackendKind } from "../types/terminal";
import { useFontStore } from "../stores/useFontStore";
import { useUiStore } from "../stores/useUiStore";
import { useColorSchemeStore } from "../stores/useColorSchemeStore";
import { buildFontFamilyCSS } from "../components/common/FontSettings";
import { findLayoutKeyForTerminal } from "../lib/layoutUtils";
import { applyModernCharacterWidths } from "../lib/terminalUnicode";
import {
  getTabStatusTerminalIds,
  getTabTerminalIds,
  type TerminalVisualTextSnapshot,
} from "../lib/terminalScreenshotHash";
import {
  buildProgramStatusProbeReply,
  getProgramStatus,
  noteProgramOutput,
} from "../lib/programStatus";
import { useLayoutStore } from "../stores/useLayoutStore";
import { useTerminalStore } from "../stores/useTerminalStore";
import { describeKeyboardEvent, describeTerminalData, pushKeyDebug } from "../lib/keyDebug";
import { resolveDictationInput, type DictationState } from "../lib/dictationInput";
import {
  cellFromPoint,
  movedTooFarForLongPress,
  selectionFromCells,
  wordRangeAt,
  LONG_PRESS_MS,
  type TerminalCell,
} from "../lib/terminalTouchSelection";
import { debugLog, debugLogError } from "../lib/debugLog";
import {
  consumeTouchScrollLines,
  isDeliberateTap,
  shouldScrollHistory,
  TouchVelocityTracker,
} from "../lib/terminalTouchScroll";
import { getScopedStorageKey } from "../lib/storageNamespace";
import {
  forgetMirroredTerminal,
  invalidateMirroredTerminal,
  isPrimaryClient,
  isReplicaClient,
  mirrorTerminalOutput,
  mirrorTerminalSize,
  performAction,
  registerActionHandler,
  setTerminalGridProvider,
} from "../lib/replication";
import { isCompactViewport } from "./useCompactViewport";
import {
  disposeAttachWatchdog,
  noteTerminalInput,
  noteTerminalOutput,
} from "../lib/tmuxAttachWatchdog";
import { recordPaneOutput, recordSessionEvent } from "../lib/sessionRecorder";
import {
  isTouchPointer,
  shouldOpenLink,
} from "../lib/terminalMouse";
import { findTerminalWebLinkMatches } from "../lib/terminalLinks";
import {
  getActiveStatusResizeSuppression,
  markStatusResizeSuppression,
} from "../lib/statusResizeSuppression";
import {
  clearTmuxTerminal,
  getActivePaneTerminalIdForWindowTerminal,
  getCurrentTmuxTransportOutputRouter,
  sendInputToTmuxTerminal,
  sendPasteToTmuxTerminal,
  TmuxPasteCancelledError,
  syncTmuxWindowSizeFromPaneTerminal,
  tmuxServerAnswersColourQuery,
  type TmuxPasteProgress,
} from "../lib/tmuxControl";
import { wrapBracketedPaste } from "../lib/tmuxControlProtocol";
import { registerRendererPageStatsSource } from "../lib/rendererHeartbeat";
import { OSC52_INTERACTION_WINDOW_MS, parseOsc52Copy } from "../lib/osc52";

// ---------------------------------------------------------------------------
// Persistent terminal instances — survive React remounts caused by layout
// tree restructuring (e.g. closing a sibling pane).
// ---------------------------------------------------------------------------

interface TerminalInstance {
  xterm: Terminal;
  fitAddon: FitAddon;
  searchAddon: SearchAddon;
  /** The DOM element xterm is rendered into. We move this between mount points. */
  element: HTMLDivElement;
  lastWidth: number;
  lastHeight: number;
}

export interface CapturedTerminalVisualSnapshot extends TerminalVisualTextSnapshot {
  imageDataUrl?: string;
}

interface SyntheticInputSuppression {
  data: string;
  expiresAt: number;
}

interface FocusSequenceSuppression {
  expiresAt: number;
}

interface QueuedTerminalOutputOptions {
  recordActivity?: boolean;
  allowParkedWrite?: boolean;
  /**
   * Authoritative tmux captures already represent the pane state at a point in
   * the tmux event stream. If ordinary output is still waiting in our RAF
   * buffer, replaying it before the capture can briefly show stale/interleaved
   * frames. A capture with this flag replaces pending buffered writes; output
   * that arrives after the capture remains queued after it.
   */
  replaceBufferedOutput?: boolean;
  /**
   * CSI 3J is part of the replay string, but xterm exposes a native clear()
   * that is more reliable when the parser is mid-frame or a previous large
   * write is still draining. Use this only for full history replays where
   * clearing scrollback is intentional.
   */
  clearScrollbackBeforeWrite?: boolean;
  /**
   * What replicas get in place of these bytes. Unset, they are mirrored like
   * any other output.
   *
   * - `skip`: a repaint the desktop needs only because it chose not to paint
   *   output it was sent. Replicas were sent that output, so they are already
   *   current — and for a history replay, mirroring would push the pane's
   *   entire scrollback down a phone's connection to tell it nothing new.
   * - `invalidate`: a rebuild from the backend that may cover output that
   *   never passed through here, such as a tmux pane reattached after its
   *   control stream dropped. Replicas are told to ask for a fresh snapshot.
   */
  replicaUpdate?: "skip" | "invalidate";
}

type SkippedTmuxWriteReason = "parked" | "missing-frontend";

interface ParkedTmuxWriteDropSummary {
  chunks: number;
  bytes: number;
  lastLoggedAt: number;
  reason: SkippedTmuxWriteReason;
}

interface TerminalBridgeRuntimeState {
  instances: Map<string, TerminalInstance>;
  createdPtys: Set<string>;
  syntheticInputSuppressions: Map<string, SyntheticInputSuppression>;
  focusSequenceSuppressions: Map<string, FocusSequenceSuppression>;
  writeBuffers: Map<string, string[]>;
  writeBufferAllowParked: Set<string>;
  writeBufferClearScrollback: Set<string>;
  writeRafs: Map<string, number>;
  writeTimeouts: Map<string, ReturnType<typeof setTimeout>>;
  writeInFlight: Set<string>;
  writeStatusRecorded: Set<string>;
  parkedTmuxWriteDrops: Map<string, ParkedTmuxWriteDropSummary>;
  parkedTmuxActivityLastRecordedAt: Map<string, number>;
  webglFailures: Map<Terminal, number>;
  webglProbeTimers: Map<Terminal, ReturnType<typeof setTimeout>>;
  pasteProgressByTerminal: Map<string, TerminalPasteProgress>;
}

export interface TerminalPasteProgress {
  terminalId: string;
  phase: TmuxPasteProgress["phase"];
  completedChunks: number;
  totalChunks: number | null;
  totalBytes: number;
  startedAt: number;
  updatedAt: number;
}

type TerminalInputRouter = (terminalId: string, data: string) => void;

declare global {
  // eslint-disable-next-line no-var
  var __dispatcherTerminalBridgeRuntimeState: TerminalBridgeRuntimeState | undefined;
  // eslint-disable-next-line no-var
  var __dispatcherTerminalInputRouter: TerminalInputRouter | undefined;
}

function getTerminalBridgeRuntimeState(): TerminalBridgeRuntimeState {
  if (globalThis.__dispatcherTerminalBridgeRuntimeState) {
    globalThis.__dispatcherTerminalBridgeRuntimeState.writeStatusRecorded ??= new Set<string>();
    debugLog("terminal.runtime", "reuse", {
      instances: globalThis.__dispatcherTerminalBridgeRuntimeState.instances.size,
      createdPtys: globalThis.__dispatcherTerminalBridgeRuntimeState.createdPtys.size,
      writeBuffers: globalThis.__dispatcherTerminalBridgeRuntimeState.writeBuffers.size,
    });
    globalThis.__dispatcherTerminalBridgeRuntimeState.writeInFlight ??= new Set<string>();
    globalThis.__dispatcherTerminalBridgeRuntimeState.writeBufferAllowParked ??= new Set<string>();
    globalThis.__dispatcherTerminalBridgeRuntimeState.writeBufferClearScrollback ??= new Set<string>();
    globalThis.__dispatcherTerminalBridgeRuntimeState.writeTimeouts ??= new Map<string, ReturnType<typeof setTimeout>>();
    globalThis.__dispatcherTerminalBridgeRuntimeState.parkedTmuxWriteDrops ??= new Map<string, ParkedTmuxWriteDropSummary>();
    globalThis.__dispatcherTerminalBridgeRuntimeState.parkedTmuxActivityLastRecordedAt ??= new Map<string, number>();
    globalThis.__dispatcherTerminalBridgeRuntimeState.pasteProgressByTerminal ??= new Map<string, TerminalPasteProgress>();
    return globalThis.__dispatcherTerminalBridgeRuntimeState;
  }

  const created: TerminalBridgeRuntimeState = {
    instances: new Map<string, TerminalInstance>(),
    createdPtys: new Set<string>(),
    syntheticInputSuppressions: new Map<string, SyntheticInputSuppression>(),
    focusSequenceSuppressions: new Map<string, FocusSequenceSuppression>(),
    writeBuffers: new Map<string, string[]>(),
    writeBufferAllowParked: new Set<string>(),
    writeBufferClearScrollback: new Set<string>(),
    writeRafs: new Map<string, number>(),
    writeTimeouts: new Map<string, ReturnType<typeof setTimeout>>(),
    writeInFlight: new Set<string>(),
    writeStatusRecorded: new Set<string>(),
    parkedTmuxWriteDrops: new Map<string, ParkedTmuxWriteDropSummary>(),
    parkedTmuxActivityLastRecordedAt: new Map<string, number>(),
    webglFailures: new Map<Terminal, number>(),
    webglProbeTimers: new Map<Terminal, ReturnType<typeof setTimeout>>(),
    pasteProgressByTerminal: new Map<string, TerminalPasteProgress>(),
  };
  globalThis.__dispatcherTerminalBridgeRuntimeState = created;
  debugLog("terminal.runtime", "initialize", {
    instances: 0,
    createdPtys: 0,
    writeBuffers: 0,
  });
  return created;
}

const terminalBridgeRuntime = getTerminalBridgeRuntimeState();
const instances = terminalBridgeRuntime.instances;
const createdPtys = terminalBridgeRuntime.createdPtys;
const syntheticInputSuppressions = terminalBridgeRuntime.syntheticInputSuppressions;
const focusSequenceSuppressions = terminalBridgeRuntime.focusSequenceSuppressions;
const SYNTHETIC_INPUT_SUPPRESSION_MS = 50;
const FOCUS_SEQUENCE_SUPPRESSION_MS = 150;
/**
 * Lines of scrollback each terminal keeps.
 *
 * Paid per terminal, not once: xterm holds four uint32s per cell, so at 119
 * columns a full buffer is about 95MB, and a workspace of two dozen tabs that
 * have been running for days had the webview at 4.8GB with the machine
 * swapping. Nothing was looping — the app was simply too large to be
 * responsive.
 *
 * 15k lines is still far more than fits on any screen, and tmux panes have
 * their own history behind them, which Dispatcher re-captures on demand. The
 * old figure bought scrollback nobody scrolled to at a cost that grew with
 * every tab.
 */
const DEFAULT_SCROLLBACK = 15_000;
const PARKED_TERMINAL_WIDTH = 1200;
const PARKED_TERMINAL_HEIGHT = 720;
const PARKING_ROOT_ID = "dispatcher-terminal-parking-root";
const MAX_SCREENSHOT_CAPTURE_DEVICE_PIXELS = 1_500_000;

registerRendererPageStatsSource("terminals", () => {
  // xterm keeps three uint32s per cell.
  let bufferLines = 0;
  let bufferCells = 0;
  for (const { xterm } of instances.values()) {
    const lines = xterm.buffer.normal.length + xterm.buffer.alternate.length;
    bufferLines += lines;
    bufferCells += lines * xterm.cols;
  }
  let writeBufferChars = 0;
  for (const chunks of terminalBridgeRuntime.writeBuffers.values()) {
    for (const chunk of chunks) {
      writeBufferChars += chunk.length;
    }
  }
  const stats: Record<string, number> = {
    instances: instances.size,
    parked: typeof document === "undefined"
      ? 0
      : document.getElementById(PARKING_ROOT_ID)?.childElementCount ?? 0,
    bufferLines,
    bufferMB: (bufferCells * 12) / (1024 * 1024),
    writeBufferChars,
  };
  // Every runtime map and set, so one that only ever grows stands out.
  for (const [name, value] of Object.entries(terminalBridgeRuntime)) {
    if (value instanceof Map || value instanceof Set) {
      stats[`runtime.${name}`] = value.size;
    }
  }
  return stats;
});
const SLOW_SCREENSHOT_CAPTURE_MS = 80;

// ---------------------------------------------------------------------------
// Write batching — coalesce PTY output per animation frame so xterm.js
// renders once instead of on every 4096-byte IPC chunk.
// ---------------------------------------------------------------------------

const writeBuffers = terminalBridgeRuntime.writeBuffers;
const writeBufferAllowParked = terminalBridgeRuntime.writeBufferAllowParked;
const writeBufferClearScrollback = terminalBridgeRuntime.writeBufferClearScrollback;
const writeRafs = terminalBridgeRuntime.writeRafs;
const writeTimeouts = terminalBridgeRuntime.writeTimeouts;
const writeInFlight = terminalBridgeRuntime.writeInFlight;
const writeStatusRecorded = terminalBridgeRuntime.writeStatusRecorded;
const parkedTmuxWriteDrops = terminalBridgeRuntime.parkedTmuxWriteDrops;
const parkedTmuxActivityLastRecordedAt = terminalBridgeRuntime.parkedTmuxActivityLastRecordedAt;
const pasteProgressByTerminal = terminalBridgeRuntime.pasteProgressByTerminal;
const TERMINAL_PASTE_PROGRESS_EVENT = "dispatcher:terminal-paste-progress";
const TERMINAL_RESPONSE_QUERY_PATTERN =
  /\x1b(?:\[(?:\??6n|>c|c)|\](?:(?:1[0-2])|4;\d+);\?(?:\x07|\x1b\\))/;
// xterm.js reports terminal-generated answers through onData, the same channel
// it uses for real keystrokes. For a direct local PTY that is correct: programs
// like vim can ask ESC[6n and receive a cursor-position reply. A tmux control
// pane is different. Our xterm instance is a passive renderer of tmux %output
// and capture replays, so feeding these renderer answers back through tmux
// send-keys can inject stale OSC/DSR bytes into whatever app is foregrounded.
// Keep this allowlist narrow: strip only well-known replies xterm itself emits.
//
// The cursor report is matched in both its forms. `CSI ?6n` asks for the
// extended one and is answered `CSI ?Pl;PcR`, with the private marker the
// plain reply does not carry — and the query side of this pair has always
// known about `?6n`. Missing the `?` on the way back let the reply through as
// if it were typing: tmux delivered it to the program, the program asked
// again, and the two traded the same eight bytes about eighty times a second
// until the renderer stopped answering its own heartbeat.
const TERMINAL_RESPONSE_SEQUENCE_PATTERN =
  /\x1b(?:\](?:(?:1[0-2])|4;\d+);[^\x07\x1b]*(?:\x07|\x1b\\)|\[\??\d+;\d+R|\[\?\d+(?:;\d+)*c|\[>\d+(?:;\d+)*c)/g;
/** Floor for foreground-against-background contrast; see the Terminal options. */
const TERMINAL_MINIMUM_CONTRAST_RATIO = 3;
const HIDDEN_WRITE_FALLBACK_MS = 50;
/**
 * Ceiling on output waiting to be written into one terminal. Reached only when
 * the frontend has stopped draining; past it the oldest output is discarded.
 */
const MAX_BUFFERED_WRITE_BYTES = 8 * 1024 * 1024;
// Longest terminal-response query we detect is ~10 chars; keep a little slack
// for sequences split across IPC chunk boundaries.
const RESPONSE_QUERY_BOUNDARY_TAIL_CHARS = 16;
const PARKED_TMUX_DROP_SUMMARY_INTERVAL_MS = 5_000;
const PARKED_TMUX_ACTIVITY_THROTTLE_MS = 1_000;
const LARGE_WRITE_DRAIN_BYTES = 1_000_000;
const SLOW_WRITE_DRAIN_MS = 100;

const WEBGL_OPT_IN_STORAGE_KEY = getScopedStorageKey("dispatcher.webgl.enabled");

function getCurrentTerminalInputRouter(): TerminalInputRouter {
  return globalThis.__dispatcherTerminalInputRouter ?? handleTerminalInputData;
}

function readWebglEnabledPreference(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(WEBGL_OPT_IN_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

let webglEnabled = readWebglEnabledPreference();

function isOptionModifierPressed(event: MouseEvent): boolean {
  return event.altKey;
}

function shouldFitFrontendToViewport(backendKind: TerminalBackendKind | undefined): boolean {
  // A replica renders the grid the desktop window dictates; fitting to its own
  // viewport would fight the mirrored size.
  if (isReplicaClient()) {
    return false;
  }
  return backendKind !== "tmux-pane" && backendKind !== "tmux-window";
}

/**
 * Push this window's terminal size to the backend. Only the desktop window
 * does this — it owns the PTY — and it tells the replicas what it settled on.
 */
function syncBackendTerminalSize(terminalId: string, cols: number, rows: number) {
  if (!isPrimaryClient()) {
    return;
  }
  resizeTerminal(terminalId, cols, rows).catch(() => {});
  mirrorTerminalSize(terminalId, cols, rows);
}

function markPastedTerminalActivity(terminalId: string, text: string) {
  if (text.includes("\n") || text.includes("\r")) {
    useTerminalStore.getState().updateCwd(terminalId, undefined);
  }
  useTerminalStore.getState().markTerminalActivity(terminalId);
  reflectImmediateTabActivity(terminalId);
}

function emitPasteProgressChange(terminalId: string) {
  if (typeof window === "undefined") {
    return;
  }
  window.dispatchEvent(
    new CustomEvent(TERMINAL_PASTE_PROGRESS_EVENT, {
      detail: { terminalId },
    })
  );
}

function setTerminalPasteProgress(
  terminalId: string,
  progress: Omit<TerminalPasteProgress, "terminalId" | "updatedAt"> | null
) {
  if (!progress) {
    if (pasteProgressByTerminal.delete(terminalId)) {
      emitPasteProgressChange(terminalId);
    }
    return;
  }

  pasteProgressByTerminal.set(terminalId, {
    terminalId,
    ...progress,
    updatedAt: Date.now(),
  });
  emitPasteProgressChange(terminalId);
}

const pasteCancellersByTerminal = new Map<string, Set<AbortController>>();

/**
 * Give up on the pastes waiting on this terminal's tmux and let typing through.
 *
 * Whatever tmux already took stays there; the paste itself is only applied by
 * its last command, so a paste cancelled before that never appears.
 */
export function cancelTerminalPaste(terminalId: string) {
  const cancellers = pasteCancellersByTerminal.get(terminalId);
  if (!cancellers) {
    return;
  }
  pasteCancellersByTerminal.delete(terminalId);
  for (const canceller of cancellers) {
    canceller.abort();
  }
}

export function getTerminalPasteProgress(terminalId: string): TerminalPasteProgress | null {
  return pasteProgressByTerminal.get(terminalId) ?? null;
}

export function subscribeTerminalPasteProgress(
  terminalId: string,
  listener: (progress: TerminalPasteProgress | null) => void
): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  const handleProgress = (event: Event) => {
    const detail = (event as CustomEvent<{ terminalId?: string }>).detail;
    if (detail?.terminalId !== terminalId) {
      return;
    }
    listener(getTerminalPasteProgress(terminalId));
  };
  window.addEventListener(TERMINAL_PASTE_PROGRESS_EVENT, handleProgress);
  return () => window.removeEventListener(TERMINAL_PASTE_PROGRESS_EVENT, handleProgress);
}

export function useTerminalPasteProgress(terminalId: string): TerminalPasteProgress | null {
  const [progress, setProgress] = useState<TerminalPasteProgress | null>(
    () => getTerminalPasteProgress(terminalId)
  );

  useEffect(() => {
    setProgress(getTerminalPasteProgress(terminalId));
    return subscribeTerminalPasteProgress(terminalId, setProgress);
  }, [terminalId]);

  return progress;
}

/**
 * `xterm` is null when nothing is mounted for this terminal, which happens
 * when a paste arrives from a phone for a tab the desktop is not showing. A
 * tmux paste is addressed by pane id and needs no instance; focusing and
 * scrolling are just courtesies to a pane that is on screen.
 */
async function pasteTextIntoTerminal(terminalId: string, xterm: Terminal | null, text: string) {
  pushKeyDebug(`terminal.paste-data:${terminalId}`, describeTerminalData(text));
  xterm?.focus();

  const backendKind = useTerminalStore.getState().sessions[terminalId]?.backendKind ?? "local";
  if (backendKind === "tmux-pane") {
    markPastedTerminalActivity(terminalId, text);
    xterm?.scrollToBottom();
    const startedAt = Date.now();
    setTerminalPasteProgress(terminalId, {
      phase: "preparing",
      completedChunks: 0,
      totalChunks: null,
      totalBytes: text.length,
      startedAt,
    });
    const canceller = new AbortController();
    let cancellers = pasteCancellersByTerminal.get(terminalId);
    if (!cancellers) {
      cancellers = new Set();
      pasteCancellersByTerminal.set(terminalId, cancellers);
    }
    cancellers.add(canceller);
    try {
      await sendPasteToTmuxTerminal(terminalId, text, {
        onProgress: (progress) => {
          setTerminalPasteProgress(terminalId, {
            ...progress,
            startedAt,
          });
        },
        signal: canceller.signal,
      });
    } catch (error) {
      if (!(error instanceof TmuxPasteCancelledError)) {
        throw error;
      }
      debugLog("tmux.paste", "cancelled", {
        terminalId,
        chars: text.length,
        waitedMs: Date.now() - startedAt,
      });
    } finally {
      const remaining = pasteCancellersByTerminal.get(terminalId);
      remaining?.delete(canceller);
      if (remaining?.size === 0) {
        pasteCancellersByTerminal.delete(terminalId);
      }
      setTerminalPasteProgress(terminalId, null);
    }
    return;
  }

  if (!xterm) {
    // A local PTY takes its paste through xterm's own onData, so with nothing
    // mounted the text has to be written straight to it.
    await writeTerminal(terminalId, text);
    return;
  }
  xterm.paste(text);
}

async function pasteClipboardIntoTerminal(terminalId: string, xterm: Terminal) {
  pushKeyDebug(`terminal.middle-paste-request:${terminalId}`, {});

  const text = await readClipboardText();
  if (!text) {
    pushKeyDebug(`terminal.middle-paste-empty:${terminalId}`, {});
    return;
  }

  await pasteTextIntoTerminal(terminalId, xterm, text);
}

/**
 * Paste text into a terminal from anywhere in the UI.
 *
 * A replica has no PTY and no tmux layer, so the desktop's paste route is not
 * available to it. xterm's own paste is, and it goes out through onData — the
 * same path ordinary typing takes to be relayed — which also keeps bracketed
 * paste, so a multi-line paste arrives as one paste rather than being run a
 * line at a time.
 */
export async function pasteTextIntoTerminalById(terminalId: string, text: string) {
  if (!text) {
    return;
  }

  const instance = instances.get(terminalId);

  if (isReplicaClient()) {
    if (instance) {
      instance.xterm.focus();
      instance.xterm.paste(text);
      return;
    }
    // No mounted xterm to paste through. A tab switched to a moment ago is
    // exactly that: the pane is known and active, but its instance has not
    // finished mounting. Returning here dropped the text silently, and the
    // compose box sent its Enter regardless -- which is why the phone's text
    // button appeared to do nothing until the terminal had been tapped once.
    //
    // Relay what xterm would have put on the wire. The desktop unwraps the
    // markers and performs a real paste, so this is the same route, just
    // without needing something on screen to bounce off.
    performAction("terminalInput", terminalId, wrapBracketedPaste(text));
    return;
  }

  await pasteTextIntoTerminal(terminalId, instance?.xterm ?? null, text);
}

async function copyTerminalSelectionToClipboard(terminalId: string, xterm: Terminal) {
  const text = xterm.getSelection();
  if (!text) {
    pushKeyDebug(`terminal.selection-copy-empty:${terminalId}`, {});
    return;
  }

  pushKeyDebug(`terminal.selection-copy:${terminalId}`, {
    selectionLength: text.length,
  });
  await writeClipboardText(text);
}

function persistWebglEnabled(enabled: boolean) {
  webglEnabled = enabled;
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(WEBGL_OPT_IN_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // Ignore storage failures (private mode, disabled storage, etc.).
  }
}

function containsTerminalResponseQuery(data: string): boolean {
  return TERMINAL_RESPONSE_QUERY_PATTERN.test(data);
}

/**
 * How long after a program asks that its answer is still its answer.
 *
 * Generous, because the round trip crosses a capture replay and an ssh hop,
 * and narrow enough that a stale reply minutes later is still discarded.
 */
const SOLICITED_RESPONSE_GRACE_MS = 3_000;

/** Panes whose program has just asked the terminal something. */
const solicitedResponseUntil = new Map<string, number>();

function noteTerminalResponseQuery(terminalId: string, now: number = Date.now()) {
  solicitedResponseUntil.set(terminalId, now + SOLICITED_RESPONSE_GRACE_MS);
}

/**
 * Whether a renderer answer is one the program asked for.
 *
 * Answers are stripped from tmux panes because our xterm is a passive
 * renderer: replaying a capture makes it emit replies to questions nobody
 * asked, and those would arrive at the foreground program as keystrokes.
 *
 * An answer to a question just asked is the opposite of that, and dropping it
 * breaks the negotiation it belongs to. Codex asks the background colour with
 * OSC 11, never hears back, assumes a light terminal, and draws its status
 * line in `38;2;0;0;0` -- black on black. No TERM or NO_COLOR setting touches
 * it, because the program is not guessing from the environment; it asked, and
 * we ate the reply.
 */
export function isSolicitedTerminalResponse(
  terminalId: string,
  now: number = Date.now()
): boolean {
  const until = solicitedResponseUntil.get(terminalId);
  if (until === undefined) {
    return false;
  }
  if (now >= until) {
    solicitedResponseUntil.delete(terminalId);
    return false;
  }
  return true;
}

/** Test seam. */
export function clearSolicitedResponsesForTests() {
  solicitedResponseUntil.clear();
}

/**
 * Whether the program in a tmux pane already has this answer from the server.
 *
 * tmux has always answered the cursor report and device attributes itself,
 * and smux has since v0.3.1, instantly and straight into the pane. Ours comes
 * a network round trip later, after the program has taken the server's and
 * stopped listening, so it is read as typing: `okc login` saw `^[[2;1Ry` where
 * its user had typed `y`. The colour answers depend on the server; see
 * multiplexerColourQueryAnswers.
 */
export function isReplyTheTmuxServerGives(terminalId: string, reply: string): boolean {
  if (reply.startsWith("\u001b]10;")) {
    return tmuxServerAnswersColourQuery(terminalId, 10);
  }
  if (reply.startsWith("\u001b]11;")) {
    return tmuxServerAnswersColourQuery(terminalId, 11);
  }
  return !reply.startsWith("\u001b]");
}

/**
 * Remove the replies xterm generated from data on its way to a program.
 *
 * Every reply goes unless `shouldStrip` is given, in which case only the
 * replies it picks do.
 */
export function stripGeneratedTerminalResponseSequences(
  data: string,
  shouldStrip?: (reply: string) => boolean
): {
  data: string;
  strippedBytes: number;
  strippedCount: number;
} {
  let strippedBytes = 0;
  let strippedCount = 0;
  TERMINAL_RESPONSE_SEQUENCE_PATTERN.lastIndex = 0;
  const sanitized = data.replace(TERMINAL_RESPONSE_SEQUENCE_PATTERN, (match) => {
    if (shouldStrip && !shouldStrip(match)) {
      return match;
    }
    strippedBytes += match.length;
    strippedCount += 1;
    return "";
  });
  TERMINAL_RESPONSE_SEQUENCE_PATTERN.lastIndex = 0;

  return {
    data: sanitized,
    strippedBytes,
    strippedCount,
  };
}

function clearBufferedWriteTimeout(terminalId: string) {
  const timeoutId = writeTimeouts.get(terminalId);
  if (timeoutId !== undefined) {
    clearTimeout(timeoutId);
    writeTimeouts.delete(terminalId);
  }
}

function scheduleHiddenWriteFallback(terminalId: string) {
  if (writeTimeouts.has(terminalId) || typeof document === "undefined") {
    return;
  }
  if (document.visibilityState === "visible") {
    return;
  }

  const timeoutId = setTimeout(() => {
    writeTimeouts.delete(terminalId);
    const rafId = writeRafs.get(terminalId);
    if (rafId !== undefined) {
      cancelAnimationFrame(rafId);
      writeRafs.delete(terminalId);
    }
    drainTerminalWriteBuffer(terminalId);
  }, HIDDEN_WRITE_FALLBACK_MS);
  writeTimeouts.set(terminalId, timeoutId);
}

function flushBufferedWrite(terminalId: string) {
  const rafId = writeRafs.get(terminalId);
  if (rafId !== undefined) {
    cancelAnimationFrame(rafId);
    writeRafs.delete(terminalId);
  }
  clearBufferedWriteTimeout(terminalId);

  drainTerminalWriteBuffer(terminalId);
}

function scheduleBufferedWrite(terminalId: string) {
  if (writeInFlight.has(terminalId)) {
    return;
  }

  if (writeRafs.has(terminalId)) {
    scheduleHiddenWriteFallback(terminalId);
    return;
  }

  const rafId = requestAnimationFrame(() => {
    writeRafs.delete(terminalId);
    clearBufferedWriteTimeout(terminalId);
    drainTerminalWriteBuffer(terminalId);
  });
  writeRafs.set(terminalId, rafId);
  scheduleHiddenWriteFallback(terminalId);
}

function drainTerminalWriteBuffer(terminalId: string) {
  if (writeInFlight.has(terminalId)) {
    return;
  }

  const buf = writeBuffers.get(terminalId);
  if (!buf || buf.length === 0) {
    writeStatusRecorded.delete(terminalId);
    return;
  }

  const instance = instances.get(terminalId);
  const xterm = instance?.xterm;
  if (!xterm) {
    // No frontend yet — keep the data (and its batch flags) buffered so it
    // renders once the instance is created, instead of silently dropping it.
    writeStatusRecorded.delete(terminalId);
    return;
  }

  const chunkCount = buf.length;
  const combined = buf.join("");
  buf.length = 0;
  const allowParkedWrite = writeBufferAllowParked.delete(terminalId);
  const clearScrollbackBeforeWrite = writeBufferClearScrollback.delete(terminalId);
  const skippedTmuxWriteReason = allowParkedWrite
    ? null
    : getSkippedTmuxWriteReason(terminalId, instance);
  if (skippedTmuxWriteReason) {
    recordParkedTmuxWriteDrop(terminalId, combined, skippedTmuxWriteReason);
    writeStatusRecorded.delete(terminalId);
    return;
  }

  const drainStartedAt = performance.now();
  if (combined.length >= LARGE_WRITE_DRAIN_BYTES) {
    debugLog("terminal.output", "large buffered write drain", {
      terminalId,
      backendKind: getTerminalBackendKind(terminalId),
      chunks: chunkCount,
      bytes: combined.length,
      visibilityState: typeof document === "undefined" ? null : document.visibilityState,
    });
  }

  writeInFlight.add(terminalId);
  let viewportOffsetFromBottom: number | null = null;
  if (clearScrollbackBeforeWrite) {
    const activeBuffer = xterm.buffer.active;
    viewportOffsetFromBottom = Math.max(0, activeBuffer.baseY - activeBuffer.viewportY);

    // xterm.clear() resets ybase/ydisp but leaves its internal
    // isUserScrolling flag alone. If a pane was ever scrolled up, rebuilding
    // tmux history from that state keeps ydisp pinned at zero while the replay
    // grows below it, leaving the pane at the very top of scrollback. Moving to
    // the bottom first releases that scroll lock; restore the user's relative
    // viewport after the authoritative replay has finished parsing.
    xterm.scrollToBottom();
    xterm.clear();
  }
  xterm.write(combined, () => {
    if (viewportOffsetFromBottom !== null) {
      if (viewportOffsetFromBottom === 0) {
        xterm.scrollToBottom();
      } else {
        xterm.scrollToLine(Math.max(0, xterm.buffer.active.baseY - viewportOffsetFromBottom));
      }
    }
    const durationMs = performance.now() - drainStartedAt;
    writeInFlight.delete(terminalId);
    writeStatusRecorded.delete(terminalId);
    if (durationMs >= SLOW_WRITE_DRAIN_MS) {
      debugLog("terminal.output", "slow buffered write drain", {
        terminalId,
        backendKind: getTerminalBackendKind(terminalId),
        bytes: combined.length,
        durationMs,
        visibilityState: typeof document === "undefined" ? null : document.visibilityState,
      });
    }
    if ((writeBuffers.get(terminalId)?.length ?? 0) > 0) {
      scheduleBufferedWrite(terminalId);
    }
  });
}

function isRecordableTerminalOutput(data: string, options?: QueuedTerminalOutputOptions): boolean {
  return (
    options?.recordActivity !== false
    && data.length > 0
    && !isTransientFocusSequence(data)
    && hasTerminalActivityOutput(data)
  );
}

function recordTerminalOutputActivity(terminalId: string) {
  const terminalStore = useTerminalStore.getState();
  const resizeSuppression = getActiveStatusResizeSuppression([terminalId]);
  const session = terminalStore.sessions[terminalId];
  if (
    resizeSuppression
    && (session?.lastUserInputAt ?? 0) <= resizeSuppression.startedAt
  ) {
    debugLog("terminal.output", "suppress output activity during resize", {
      terminalId,
      reason: resizeSuppression.reason,
      suppressionTerminalId: resizeSuppression.terminalId,
      suppressionUntil: resizeSuppression.until,
    });
    return;
  }

  terminalStore.markTerminalOutput(terminalId);
  reflectImmediateTabOutput(terminalId);
}

function markTerminalStatusResizeSuppression(terminalId: string, reason: string) {
  const terminalStore = useTerminalStore.getState();
  const layouts = useLayoutStore.getState().layouts;
  const tabRootTerminalId = findLayoutKeyForTerminal(layouts, terminalId) ?? terminalId;
  const statusTerminalIds = getTabStatusTerminalIds(
    layouts,
    tabRootTerminalId,
    new Set(Object.keys(terminalStore.sessions))
  );

  markStatusResizeSuppression([terminalId, tabRootTerminalId, ...statusTerminalIds], reason);
}

function maybeRecordDroppedParkedTmuxActivity(
  terminalId: string,
  data: string,
  options?: QueuedTerminalOutputOptions
) {
  if (!isRecordableTerminalOutput(data, options)) {
    return;
  }

  const now = Date.now();
  const lastRecordedAt = parkedTmuxActivityLastRecordedAt.get(terminalId);
  if (
    lastRecordedAt !== undefined
    && now - lastRecordedAt < PARKED_TMUX_ACTIVITY_THROTTLE_MS
  ) {
    return;
  }

  parkedTmuxActivityLastRecordedAt.set(terminalId, now);
  recordTerminalOutputActivity(terminalId);
}

function recordParkedTmuxWriteDrop(
  terminalId: string,
  data: string,
  reason: SkippedTmuxWriteReason
) {
  const now = Date.now();
  let summary = parkedTmuxWriteDrops.get(terminalId);
  if (!summary) {
    summary = {
      chunks: 0,
      bytes: 0,
      lastLoggedAt: now,
      reason,
    };
    parkedTmuxWriteDrops.set(terminalId, summary);
    // Dropped output is one of the likeliest reasons a pane ends up drawing
    // something stale, so it goes in the recording rather than only the log.
    recordSessionEvent("pane-output-dropped", {
      terminalId,
      reason,
      bytes: data.length,
      backendKind: getTerminalBackendKind(terminalId),
    });
    debugLog("terminal.output", "dropping parked tmux output", {
      terminalId,
      backendKind: getTerminalBackendKind(terminalId),
      reason,
      visibilityState: typeof document === "undefined" ? null : document.visibilityState,
    });
  }

  summary.chunks += 1;
  summary.bytes += data.length;
  summary.reason = reason;

  if (now - summary.lastLoggedAt < PARKED_TMUX_DROP_SUMMARY_INTERVAL_MS) {
    return;
  }

  debugLog("terminal.output", "parked tmux output drop summary", {
    terminalId,
    backendKind: getTerminalBackendKind(terminalId),
    reason: summary.reason,
    chunks: summary.chunks,
    bytes: summary.bytes,
    intervalMs: now - summary.lastLoggedAt,
    visibilityState: typeof document === "undefined" ? null : document.visibilityState,
  });
  summary.chunks = 0;
  summary.bytes = 0;
  summary.lastLoggedAt = now;
}

function batchedWrite(
  terminalId: string,
  data: string,
  options?: QueuedTerminalOutputOptions
): boolean {
  const backendKind = getTerminalBackendKind(terminalId);
  const isTmuxBackend = backendKind === "tmux-pane" || backendKind === "tmux-window";

  // Every terminal's output converges here — local PTYs and tmux panes alike,
  // the latter already decoded out of the control protocol. Mirroring at this
  // point is what lets a replica render tmux exactly like the desktop does.
  //
  // Before the parking check, not after it. Parking is the desktop deciding
  // not to paint a tab it is not showing, which says nothing about what a
  // phone is showing. Mirrored after it, a phone got only the desktop's
  // occasional repaints of a hidden pane — whole screens drawn over each
  // other, none of which ever scrolled — so the tab had no history and Scroll
  // had nothing to move.
  if (options?.replicaUpdate === "invalidate") {
    invalidateMirroredTerminal(terminalId);
  } else if (options?.replicaUpdate !== "skip") {
    // tmux keeps a pane's history and a snapshot asks it directly, so only a
    // local shell's output has to be held on to for replicas that join later.
    mirrorTerminalOutput(terminalId, data, { retain: !isTmuxBackend });
  }

  // A question the program asks the terminal has to reach the terminal, even
  // for a pane nothing is looking at. Parking is about not painting output
  // nobody can see; a query is not output, it is half of a conversation, and
  // dropping it leaves the program waiting for an answer that never comes.
  //
  // Codex asks the background colour once, at startup. Started in a
  // background tab, the question was parked, xterm never answered, and Codex
  // fell back to assuming a light terminal -- so it drew its status line in
  // 38;2;0;0;0, black on black, for the life of the process.
  const carriesTerminalQuery = data.includes("\u001b") && containsTerminalResponseQuery(data);
  if (!options?.allowParkedWrite && !carriesTerminalQuery) {
    const skippedTmuxWriteReason = getSkippedTmuxWriteReason(
      terminalId,
      instances.get(terminalId)
    );
    if (skippedTmuxWriteReason) {
      maybeRecordDroppedParkedTmuxActivity(terminalId, data, options);
      recordParkedTmuxWriteDrop(terminalId, data, skippedTmuxWriteReason);
      return false;
    }
  }

  noteTerminalOutput(terminalId, data.length);

  // Record the decoded stream for tmux panes. A local shell's bytes are the
  // PTY's bytes, which the backend already captured at the transport.
  if (isTmuxBackend) {
    recordPaneOutput(terminalId, data);
  }

  let buffer = writeBuffers.get(terminalId);
  if (!buffer) {
    buffer = [];
    writeBuffers.set(terminalId, buffer);
  } else if (options?.replaceBufferedOutput) {
    buffer.length = 0;
    writeBufferAllowParked.delete(terminalId);
    writeBufferClearScrollback.delete(terminalId);
  }
  buffer.push(data);

  // A terminal whose frontend is not draining (no instance yet, a stalled
  // renderer) must not accumulate without limit. Dropping the oldest output is
  // better than growing until the tab, and the backpressure behind it, seizes
  // up — that backpressure reaches all the way to a remote tmux client.
  let buffered = 0;
  for (const chunk of buffer) {
    buffered += chunk.length;
  }
  if (buffered > MAX_BUFFERED_WRITE_BYTES) {
    let dropped = 0;
    while (buffer.length > 1 && buffered > MAX_BUFFERED_WRITE_BYTES) {
      dropped += buffer[0].length;
      buffered -= buffer[0].length;
      buffer.shift();
    }
    debugLog("terminal.output", "dropped buffered output over the cap", {
      terminalId,
      dropped,
      remaining: buffered,
      cap: MAX_BUFFERED_WRITE_BYTES,
    });
    recordSessionEvent("output-buffer-overflow", { terminalId, dropped, remaining: buffered });
  }

  if (options?.allowParkedWrite) {
    writeBufferAllowParked.add(terminalId);
  }
  if (options?.clearScrollbackBeforeWrite) {
    writeBufferClearScrollback.add(terminalId);
  }

  // Activity timestamps drive the status dots and live in the workspace
  // document. The desktop window is the one that observes real terminal output,
  // so a replica leaves them alone and takes the dots from shared state.
  const shouldRecordOutput =
    isPrimaryClient()
    && isRecordableTerminalOutput(data, options)
    && !writeStatusRecorded.has(terminalId);
  if (shouldRecordOutput) {
    writeStatusRecorded.add(terminalId);
    recordTerminalOutputActivity(terminalId);
  }

  // Flush immediately when the guest queries the terminal (DSR/DA/OSC color
  // queries) so xterm can answer without a frame of latency. Scan only the
  // new chunk plus a short tail of the previous one so a query split across
  // IPC chunks is still caught without re-joining the whole buffer (which is
  // quadratic during large output bursts).
  if (data.includes("\u001b") || buffer.length > 1) {
    const previousTail = buffer.length > 1
      ? buffer[buffer.length - 2].slice(-RESPONSE_QUERY_BOUNDARY_TAIL_CHARS)
      : "";
    if (containsTerminalResponseQuery(previousTail + data)) {
      // The program is asking the terminal something, so its reply is expected
      // rather than an artefact of replaying a capture.
      noteTerminalResponseQuery(terminalId);
      flushBufferedWrite(terminalId);
      return true;
    }
  }

  scheduleBufferedWrite(terminalId);
  return true;
}

export function queueTerminalOutput(
  terminalId: string,
  data: string,
  options?: QueuedTerminalOutputOptions
): boolean {
  return batchedWrite(terminalId, data, options);
}

/**
 * Whether the tab's own program has said it is not working.
 *
 * Typing into a tab, or a byte of output from it, turns its dot green at once
 * rather than a sample later -- right for a tab judged by its activity, and
 * wrong for one whose program reports itself (programStatus.ts). A finished
 * agent repainting its frame, or its prompt being typed into, is not the
 * agent back at work; it says when it is, and the dot waits for that.
 */
function tabProgramSaysNotWorking(
  layouts: ReturnType<typeof useLayoutStore.getState>["layouts"],
  tabRootTerminalId: string,
  statusTerminalIds: readonly string[],
  sessionIds: Set<string>
): boolean {
  let reports = false;
  for (const terminalId of new Set([
    ...getTabTerminalIds(layouts, tabRootTerminalId, sessionIds),
    ...statusTerminalIds,
  ])) {
    const status = getProgramStatus(terminalId);
    if (status === null) {
      continue;
    }
    if (status.state === "working") {
      return false;
    }
    reports = true;
  }
  return reports;
}

export function reflectImmediateTabActivity(terminalId: string) {
  const terminalStore = useTerminalStore.getState();
  const layouts = useLayoutStore.getState().layouts;
  const tabRootTerminalId = findLayoutKeyForTerminal(layouts, terminalId) ?? terminalId;
  const sessionIds = new Set(Object.keys(terminalStore.sessions));
  const statusTerminalIds = getTabStatusTerminalIds(
    layouts,
    tabRootTerminalId,
    sessionIds
  );
  if (tabProgramSaysNotWorking(layouts, tabRootTerminalId, statusTerminalIds, sessionIds)) {
    return;
  }

  for (const statusTerminalId of statusTerminalIds) {
    terminalStore.setDetectedActivity(statusTerminalId, true);
    terminalStore.setNeedsAttention(statusTerminalId, false);
    terminalStore.setPossiblyDone(statusTerminalId, false);
    terminalStore.setLongInactive(statusTerminalId, false);
  }
}

function reflectImmediateTabOutput(terminalId: string) {
  const terminalStore = useTerminalStore.getState();
  const layouts = useLayoutStore.getState().layouts;
  const tabRootTerminalId = findLayoutKeyForTerminal(layouts, terminalId) ?? terminalId;
  const sessionIds = new Set(Object.keys(terminalStore.sessions));
  const statusTerminalIds = getTabStatusTerminalIds(
    layouts,
    tabRootTerminalId,
    sessionIds
  );
  if (tabProgramSaysNotWorking(layouts, tabRootTerminalId, statusTerminalIds, sessionIds)) {
    return;
  }

  for (const statusTerminalId of statusTerminalIds) {
    terminalStore.setDetectedActivity(statusTerminalId, true);
    terminalStore.setPossiblyDone(statusTerminalId, false);
    terminalStore.setLongInactive(statusTerminalId, false);
  }
}

function disposeWriteBatch(terminalId: string) {
  const rafId = writeRafs.get(terminalId);
  if (rafId !== undefined) {
    cancelAnimationFrame(rafId);
    writeRafs.delete(terminalId);
  }
  clearBufferedWriteTimeout(terminalId);
  writeBuffers.delete(terminalId);
  writeBufferAllowParked.delete(terminalId);
  writeBufferClearScrollback.delete(terminalId);
  writeInFlight.delete(terminalId);
  writeStatusRecorded.delete(terminalId);
  parkedTmuxWriteDrops.delete(terminalId);
  parkedTmuxActivityLastRecordedAt.delete(terminalId);
}

function isParkedTerminalInstance(instance: TerminalInstance): boolean {
  return instance.element.parentElement?.id === PARKING_ROOT_ID;
}

function getTerminalBackendKind(terminalId: string): TerminalBackendKind | undefined {
  return useTerminalStore.getState().sessions[terminalId]?.backendKind;
}

function getSkippedTmuxWriteReason(
  terminalId: string,
  instance: TerminalInstance | undefined
): SkippedTmuxWriteReason | null {
  const backendKind = getTerminalBackendKind(terminalId);
  if (backendKind !== "tmux-pane" && backendKind !== "tmux-window") {
    return null;
  }

  if (!instance) {
    return "missing-frontend";
  }

  return isParkedTerminalInstance(instance) ? "parked" : null;
}

function shouldSuppressSyntheticEcho(terminalId: string, data: string): boolean {
  const suppression = syntheticInputSuppressions.get(terminalId);
  if (!suppression) {
    return false;
  }

  if (suppression.expiresAt < Date.now()) {
    syntheticInputSuppressions.delete(terminalId);
    return false;
  }

  if (suppression.data !== data) {
    return false;
  }

  syntheticInputSuppressions.delete(terminalId);
  return true;
}

function shouldSuppressTransientFocusSequence(terminalId: string, data: string): boolean {
  if (data !== "\u001b[I" && data !== "\u001b[O") {
    return false;
  }

  const suppression = focusSequenceSuppressions.get(terminalId);
  if (!suppression) {
    return false;
  }

  if (suppression.expiresAt < Date.now()) {
    focusSequenceSuppressions.delete(terminalId);
    return false;
  }

  return true;
}

function isTransientFocusSequence(data: string): boolean {
  return data === "\u001b[I" || data === "\u001b[O";
}

/** Per-terminal dictation revision tracking; see `resolveDictationInput`. */
const dictationStates = new Map<string, DictationState>();

export function handleTerminalInputData(
  inputTerminalId: string,
  inputFromKeyboard: string
) {
  // A phone addresses the tab it is looking at, and a tmux tab's terminal is
  // the window -- the sidebar row, which owns the layout and no process. Only
  // the pane inside it can take input. Sent to the window, a keystroke reaches
  // `writeTerminal` against an id with no PTY and is lost to its own catch.
  const terminalId =
    useTerminalStore.getState().sessions[inputTerminalId]?.backendKind === "tmux-window"
      ? getActivePaneTerminalIdForWindowTerminal(inputTerminalId) ?? inputTerminalId
      : inputTerminalId;
  let data = inputFromKeyboard;

  // iOS dictation re-sends the whole phrase on every revision, expecting the
  // target to replace its value. A terminal has no value to replace, so the
  // revisions would concatenate; send only what is new.
  const dictation = resolveDictationInput({
    data,
    previous: dictationStates.get(terminalId) ?? null,
    now: Date.now(),
  });
  if (dictation.next === null) {
    dictationStates.delete(terminalId);
  } else {
    dictationStates.set(terminalId, dictation.next);
  }
  data = dictation.emit;
  if (data.length === 0) {
    return;
  }

  pushKeyDebug(`xterm.onData:${terminalId}`, describeTerminalData(data));

  // A replica does not hold the PTY or the tmux transport, so typing there is
  // sent to the desktop window and the desktop does the writing. The echo comes
  // back through the mirror like any other output.
  if (isReplicaClient()) {
    performAction("terminalInput", terminalId, data);
    return;
  }

  noteTerminalInput(terminalId, data);

  const backendKind = useTerminalStore.getState().sessions[terminalId]?.backendKind ?? "local";
  let inputData = data;
  if (backendKind === "tmux-pane") {
    // A question just asked is still owed whatever answers the server does not
    // give itself; anything else is a replay artefact and goes entirely.
    const sanitized = isSolicitedTerminalResponse(terminalId)
      ? stripGeneratedTerminalResponseSequences(
        inputData,
        (reply) => isReplyTheTmuxServerGives(terminalId, reply)
      )
      : stripGeneratedTerminalResponseSequences(inputData);
    if (sanitized.strippedCount > 0) {
      debugLog("terminal.input", "suppress generated terminal response for tmux pane", {
        terminalId,
        strippedBytes: sanitized.strippedBytes,
        strippedCount: sanitized.strippedCount,
        forwardedBytes: sanitized.data.length,
        rawPreview: describeTerminalData(data),
        forwardedPreview: sanitized.data.length > 0 ? describeTerminalData(sanitized.data) : "",
      });
      pushKeyDebug(
        `xterm.terminal-response-suppressed:${terminalId}`,
        describeTerminalData(data)
      );
      inputData = sanitized.data;
      if (inputData.length === 0) {
        return;
      }
      pushKeyDebug(`xterm.onData-sanitized:${terminalId}`, describeTerminalData(inputData));
    }
  }
  if (shouldSuppressSyntheticEcho(terminalId, inputData)) {
    pushKeyDebug(`xterm.synthetic-echo-suppressed:${terminalId}`, describeTerminalData(inputData));
    return;
  }
  if (shouldSuppressTransientFocusSequence(terminalId, inputData)) {
    pushKeyDebug(`xterm.focus-sequence-suppressed:${terminalId}`, describeTerminalData(inputData));
    return;
  }
  // Any submitted command may change cwd; force a fresh lookup on next spawn.
  if (inputData.includes("\r")) {
    useTerminalStore.getState().updateCwd(terminalId, undefined);
  }
  if (!isTransientFocusSequence(inputData)) {
    useTerminalStore.getState().markTerminalActivity(terminalId);
    reflectImmediateTabActivity(terminalId);
  }
  pushKeyDebug(`pty.write-request:${terminalId}`, describeTerminalData(inputData));
  if (backendKind === "tmux-pane") {
    sendInputToTmuxTerminal(terminalId, inputData).catch(() => {});
  } else {
    writeTerminal(terminalId, inputData).catch(() => {});
  }
}

/** Re-fit every terminal; the compact policy or the viewport just changed. */
export function refitAllTerminalsToViewport() {
  for (const terminalId of instances.keys()) {
    fitTerminalFontToViewport(terminalId);
  }
}

// A narrow-screen fit depends on the chosen policy and the viewport, neither of
// which the per-terminal effects watch.
useUiStore.subscribe((state, previous) => {
  if (
    state.compactTerminalFit !== previous.compactTerminalFit
    || state.compactTerminalZoom !== previous.compactTerminalZoom
  ) {
    refitAllTerminalsToViewport();
  }
});

if (typeof window !== "undefined") {
  // iOS has not always honoured touch-action for a pinch; cancelling its own
  // gesture events stops the page zooming either way. On a phone a pinch over the terminal sizes
  // its text instead (attachTouchPinch), and nowhere else should zoom at all.
  document.addEventListener("gesturestart", (event) => {
    if (isCompactViewport()) {
      event.preventDefault();
    }
  }, { passive: false });
  window.addEventListener("resize", () => refitAllTerminalsToViewport());
  window.addEventListener("orientationchange", () => refitAllTerminalsToViewport());
}

globalThis.__dispatcherTerminalInputRouter = handleTerminalInputData;

// Terminal grids live in the xterm instances here, so replication asks this
// module rather than the other way round.
setTerminalGridProvider((terminalId) => {
  const xterm = instances.get(terminalId)?.xterm;
  if (!xterm || xterm.cols <= 0 || xterm.rows <= 0) {
    return null;
  }
  return { cols: xterm.cols, rows: xterm.rows };
});

// Typing in a browser replica arrives here, on the desktop window, and is
// written to the real PTY or tmux pane exactly as if it had been typed locally.
registerActionHandler("terminalInput", (terminalId, data) => {
  handleTerminalInputData(terminalId, data);
});

registerActionHandler("clearTerminal", (terminalId) => {
  void clearTerminalById(terminalId);
});

/**
 * What Cmd+K does, from anywhere.
 *
 * Two halves: the renderer is emptied so the screen goes blank at once, and
 * tmux is told to drop the pane's history, which is the part that makes it
 * stick. A replica can only ask for the second, so it asks for both together
 * and takes the result back through the mirror.
 */
export async function clearTerminalById(terminalId: string): Promise<void> {
  if (isReplicaClient()) {
    performAction("clearTerminal", terminalId);
    return;
  }

  instances.get(terminalId)?.xterm.clear();
  // A replica's scrollback goes too. For tmux the screen follows on its own
  // when the pane redraws after C-l; the history is only ever dropped here.
  const backendKind = getTerminalBackendKind(terminalId);
  mirrorTerminalOutput(terminalId, "\u001b[3J", {
    retain: backendKind !== "tmux-pane" && backendKind !== "tmux-window",
  });
  try {
    await clearTmuxTerminal(terminalId);
  } catch (error) {
    debugLog("terminal.shortcut", "tmux clear failed", {
      terminalId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function stripTerminalControlSequences(data: string): string {
  return data
    .replace(/\u001b\][\s\S]*?(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001bP[\s\S]*?\u001b\\/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[()*+#%./-][ -~]?/g, "")
    .replace(/\u001b[@-Z\\-_]/g, "")
    .replace(/[\x00-\x1f\x7f]/g, "");
}

function hasTerminalActivityOutput(data: string): boolean {
  return /[^\s]/.test(stripTerminalControlSequences(data));
}

// ---------------------------------------------------------------------------
// WebGL addon policy:
// - default off (opt-in only via the environment-scoped WebGL localStorage key)
// - if enabled, disable automatically on first context loss for safety
// ---------------------------------------------------------------------------

const MAX_WEBGL_FAILURES = 3;
const WEBGL_PROBE_MS = 30_000;

/** Per-terminal WebGL failure state. */
const webglFailures = terminalBridgeRuntime.webglFailures;
const webglProbeTimers = terminalBridgeRuntime.webglProbeTimers;

function loadWebGLAddon(xterm: Terminal) {
  if (!webglEnabled) return;

  const failures = webglFailures.get(xterm) ?? 0;

  if (failures >= MAX_WEBGL_FAILURES) {
    // Stay on canvas for now; schedule a probe to retry later.
    scheduleWebGLProbe(xterm);
    return;
  }

  try {
    const addon = new WebglAddon();
    addon.onContextLoss(() => {
      addon.dispose();
      // Any context loss means WebGL is unstable on this machine/session.
      // Disable it persistently and stay on the safer canvas renderer.
      persistWebglEnabled(false);
      webglFailures.set(xterm, MAX_WEBGL_FAILURES);
      clearWebGLProbe(xterm);
      xterm.refresh(0, xterm.rows - 1);
    });
    xterm.loadAddon(addon);
    // Successful load — reset failure counter and cancel any pending probe.
    webglFailures.set(xterm, 0);
    clearWebGLProbe(xterm);
  } catch {
    webglFailures.set(xterm, failures + 1);
    if (failures + 1 >= MAX_WEBGL_FAILURES) {
      scheduleWebGLProbe(xterm);
    }
  }
}

function scheduleWebGLProbe(xterm: Terminal) {
  if (webglProbeTimers.has(xterm)) return;
  const timer = setTimeout(() => {
    webglProbeTimers.delete(xterm);
    // Reset counter so the probe gets a fresh set of attempts.
    webglFailures.set(xterm, 0);
    loadWebGLAddon(xterm);
  }, WEBGL_PROBE_MS);
  webglProbeTimers.set(xterm, timer);
}

function clearWebGLProbe(xterm: Terminal) {
  const timer = webglProbeTimers.get(xterm);
  if (timer !== undefined) {
    clearTimeout(timer);
    webglProbeTimers.delete(xterm);
  }
}

function cleanupWebGLState(xterm: Terminal) {
  webglFailures.delete(xterm);
  clearWebGLProbe(xterm);
}

function getTerminalParkingRoot(): HTMLDivElement {
  let root = document.getElementById(PARKING_ROOT_ID) as HTMLDivElement | null;
  if (root) {
    return root;
  }

  root = document.createElement("div");
  root.id = PARKING_ROOT_ID;
  root.style.position = "fixed";
  root.style.left = "-20000px";
  root.style.top = "0";
  root.style.width = "1px";
  root.style.height = "1px";
  root.style.pointerEvents = "none";
  root.style.opacity = "0";
  root.style.overflow = "hidden";
  root.style.zIndex = "-1";
  document.body.appendChild(root);
  return root;
}

function parkTerminalInstance(instance: TerminalInstance, width?: number, height?: number) {
  const nextWidth = width && width > 0 ? width : instance.lastWidth || PARKED_TERMINAL_WIDTH;
  const nextHeight = height && height > 0 ? height : instance.lastHeight || PARKED_TERMINAL_HEIGHT;

  instance.lastWidth = nextWidth;
  instance.lastHeight = nextHeight;
  instance.element.style.position = "absolute";
  instance.element.style.left = "0";
  instance.element.style.top = "0";
  instance.element.style.width = `${nextWidth}px`;
  instance.element.style.height = `${nextHeight}px`;
  getTerminalParkingRoot().appendChild(instance.element);
}

function attachTerminalInstance(instance: TerminalInstance, mountPoint: HTMLDivElement) {
  const width = mountPoint.clientWidth;
  const height = mountPoint.clientHeight;
  if (width > 0) {
    instance.lastWidth = width;
  }
  if (height > 0) {
    instance.lastHeight = height;
  }

  instance.element.style.position = "";
  instance.element.style.left = "";
  instance.element.style.top = "";
  instance.element.style.width = "100%";
  instance.element.style.height = "100%";
  mountPoint.appendChild(instance.element);
}

function createTerminalInstance(terminalId: string): TerminalInstance {
  const existing = instances.get(terminalId);
  if (existing) {
    return existing;
  }

  const element = document.createElement("div");
  element.style.width = "100%";
  element.style.height = "100%";

  const fontState = useFontStore.getState();
  const xterm = new Terminal({
    cursorBlink: true,
    fontSize: fontState.fontSize,
    fontFamily: buildFontFamilyCSS(fontState.fontFamily),
    fontWeight: fontState.fontWeight,
    fontWeightBold: fontState.fontWeightBold,
    lineHeight: fontState.lineHeight,
    letterSpacing: fontState.letterSpacing,
    theme: useColorSchemeStore.getState().getActiveScheme().terminal,
    // Dim text has to stay readable. A TUI marks its secondary lines with SGR
    // 2 and no colour of its own -- Codex draws its "Working" status that way
    // -- and dimming the default foreground against a near-black background
    // takes it to near-black too, which is a status line you cannot see.
    //
    // Deliberately well under AA: this is a floor for the unreadable, not a
    // push toward high contrast. Anything already legible is left as the
    // theme drew it.
    minimumContrastRatio: TERMINAL_MINIMUM_CONTRAST_RATIO,
    macOptionIsMeta: true,
    macOptionClickForcesSelection: true,
    scrollback: DEFAULT_SCROLLBACK,
    allowProposedApi: true,
    linkHandler: {
      activate: (event, text) => {
        if (!shouldOpenLink(event)) {
          return;
        }
        try {
          const url = new URL(text);
          if (url.protocol === "http:" || url.protocol === "https:") {
            event.preventDefault();
            void open(text).catch(() => {});
          }
        } catch {
          // not a valid URL
        }
      },
    },
  });

  applyModernCharacterWidths(xterm);

  const fitAddon = new FitAddon();
  xterm.loadAddon(fitAddon);

  const searchAddon = new SearchAddon();
  xterm.loadAddon(searchAddon);

  xterm.registerLinkProvider({
    provideLinks: (bufferLineNumber, callback) => {
      const links = findTerminalWebLinkMatches(xterm, bufferLineNumber).map(({ text, range }) => ({
        text,
        range,
        activate: (event: MouseEvent) => {
          // A modifier guards this on a desktop so an ordinary click still
          // goes to the terminal. A touchscreen has no modifier to hold, so
          // the tap itself is the intent — the same rule `linkHandler` already
          // used for OSC 8 hyperlinks, which is why those opened on a phone
          // and plain URLs in the text did not.
          const shouldOpen = shouldOpenLink(event);
          const backendKind = useTerminalStore.getState().sessions[terminalId]?.backendKind ?? "local";

          debugLog("terminal.link", "activate", {
            terminalId,
            backendKind,
            uri: text,
            range,
            shouldOpen,
            touchPointer: isTouchPointer(),
            button: event.button,
            metaKey: event.metaKey,
            ctrlKey: event.ctrlKey,
            altKey: event.altKey,
            shiftKey: event.shiftKey,
            defaultPrevented: event.defaultPrevented,
          });

          if (!shouldOpen) {
            return;
          }

          event.preventDefault();
          void open(text).catch(() => {});
        },
        hover: (event: MouseEvent) => {
          const target = event.target as HTMLElement | null;
          if (!target) {
            return;
          }

          const isMac = navigator.platform.startsWith("Mac");
          target.title = isMac ? `Cmd-click to open ${text}` : `Ctrl-click to open ${text}`;
        },
        leave: (event: MouseEvent) => {
          const target = event.target as HTMLElement | null;
          if (target) {
            target.removeAttribute("title");
          }
        },
      }));
      callback(links);
    },
  });

  let lastInteractionAt = Number.NEGATIVE_INFINITY;
  const noteInteraction = () => {
    lastInteractionAt = Date.now();
  };
  for (const type of ["pointerdown", "pointerup", "keydown"]) {
    element.addEventListener(type, noteInteraction, { capture: true, passive: true });
  }
  xterm.parser.registerOscHandler(52, (data) => {
    const text = parseOsc52Copy(data);
    if (text === null) {
      return true;
    }
    const sinceInteractionMs = Date.now() - lastInteractionAt;
    if (sinceInteractionMs > OSC52_INTERACTION_WINDOW_MS) {
      debugLog("terminal.clipboard", "ignored OSC 52 copy from a terminal not in use here", {
        terminalId,
        length: text.length,
      });
      return true;
    }
    debugLog("terminal.clipboard", "OSC 52 copy", { terminalId, length: text.length });
    void writeClipboardText(text).catch((error) => {
      debugLog("terminal.clipboard", "OSC 52 copy failed", {
        terminalId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return true;
  });

  const instance = {
    xterm,
    fitAddon,
    searchAddon,
    element,
    lastWidth: PARKED_TERMINAL_WIDTH,
    lastHeight: PARKED_TERMINAL_HEIGHT,
  };
  parkTerminalInstance(instance, PARKED_TERMINAL_WIDTH, PARKED_TERMINAL_HEIGHT);
  xterm.open(element);
  const backendKind = useTerminalStore.getState().sessions[terminalId]?.backendKind;
  if (shouldFitFrontendToViewport(backendKind)) {
    fitAddon.fit();
  }
  loadWebGLAddon(xterm);

  xterm.attachCustomKeyEventHandler((e) => {
    pushKeyDebug(`xterm.custom-key:${terminalId}`, describeKeyboardEvent(e));
    if (e.type !== "keydown") return true;
    if (e.defaultPrevented) return false;

    if (e.metaKey && e.key === "k") {
      e.preventDefault();
      xterm.clear();
      void clearTmuxTerminal(terminalId).catch((error) => {
        debugLog("terminal.shortcut", "tmux clear failed", {
          terminalId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      return false;
    }

    if (e.metaKey && ["t", "n", "d", "w", "f", "u", "r", "l", "b", "s", "=", "-", "0"].includes(e.key.toLowerCase())) {
      return false;
    }
    if (e.metaKey && (e.code === "BracketLeft" || e.code === "BracketRight")) {
      return false;
    }

    return true;
  });

  // Ahead of the selection gesture: it needs to see a selection that the
  // selection gesture's own touchstart is about to clear.
  attachTapGuard(terminalId, instance);
  attachTouchSelection(terminalId, instance);
  attachTouchScrollback(terminalId, instance);
  attachTouchPinch(instance);
  attachStickToBottom(terminalId, instance);
  instances.set(terminalId, instance);
  // Output that arrived before the frontend existed is still buffered;
  // schedule a drain now that there is an xterm to render it into.
  if ((writeBuffers.get(terminalId)?.length ?? 0) > 0) {
    scheduleBufferedWrite(terminalId);
  }
  return instance;
}

/**
 * Keep a narrow screen on the newest output when the grid changes size.
 *
 * The grid a phone shows is the desktop's, and it arrives after the tab is
 * already on screen — the replay, a resize on the desktop, a refit of the font.
 * Growing it leaves the box's scroll offset where it was, so a tab that opened
 * at the prompt was left showing the top of the grid with the prompt below the
 * fold, and output stopped following because the box no longer counted as at
 * the bottom.
 *
 * Whether the box was at the bottom is judged against the size it had before
 * the change, kept from the previous one. Not from a scroll listener: that
 * would read layout on every frame of a native pan, while xterm is dirtying it.
 */
function attachStickToBottom(terminalId: string, instance: TerminalInstance) {
  const screen = instance.element.querySelector<HTMLElement>(".xterm-screen");
  if (!screen || typeof ResizeObserver !== "function") {
    return;
  }

  let box: HTMLElement | null = null;
  // The box's furthest scroll before this change; null until first measured.
  let previousMaxScrollTop: number | null = null;

  new ResizeObserver(() => {
    // The element moves between panes as tabs are shown and parked.
    const current = instance.element.parentElement;
    if (current !== box) {
      box = current;
      previousMaxScrollTop = null;
    }
    if (!box || !isCompactViewport()) {
      return;
    }
    // Both ways: an offset past the old bottom was put there on purpose after
    // the change -- a pinch keeping its point under the fingers -- not left
    // behind by it.
    const wasAtBottom = previousMaxScrollTop === null
      || Math.abs(previousMaxScrollTop - box.scrollTop) <= FOLLOW_BOTTOM_TOLERANCE_PX;
    const buffer = instance.xterm.buffer.active;
    if (wasAtBottom && buffer.viewportY >= buffer.baseY) {
      scrollTerminalToBottom(terminalId);
    }
    previousMaxScrollTop = Math.max(0, box.scrollHeight - box.clientHeight);
  }).observe(screen);
}

/** Marks the scrolling box while a selection is being dragged. */
const TOUCH_SELECTING_CLASS = "terminal-touch-selecting";

/** Shortest the position indicator gets, however long the history. */
const TOUCH_SCROLL_INDICATOR_MIN_PX = 28;
/** How long the position indicator stays up once the history stops. */
const TOUCH_SCROLL_INDICATOR_LINGER_MS = 700;

/** Nominal frame, so friction means the same thing whatever the refresh rate. */
const MOMENTUM_FRAME_MS = 1000 / 60;
/** Speed lost per frame. Lower stops sooner. */
const MOMENTUM_FRICTION = 0.95;
/** Below this a flick has effectively stopped; anything less looks like drift. */
const MOMENTUM_MIN_VELOCITY_PX_PER_MS = 0.02;
/** A slow drag that happens to end while moving should not fling. */
const MOMENTUM_MIN_RELEASE_VELOCITY_PX_PER_MS = 0.15;

/**
 * Carry a flick forward after the finger lifts.
 *
 * The browser does this itself for anything it scrolls, but xterm's scrollback
 * is not something the browser scrolls — it is buffer state moved by
 * `scrollLines()`. Driving that from touch deltas alone stops dead on release,
 * so the decay has to be modelled rather than inherited.
 *
 * Framed as decay-per-frame but applied against real elapsed time, so a dropped
 * frame slows the flick by the same amount it would have if it had rendered.
 */
export function stepMomentum(args: {
  velocityPxPerMs: number;
  elapsedMs: number;
  friction?: number;
}): { velocityPxPerMs: number; distancePx: number } {
  const elapsedMs = Math.max(0, args.elapsedMs);
  const decay = Math.pow(args.friction ?? MOMENTUM_FRICTION, elapsedMs / MOMENTUM_FRAME_MS);
  const velocityPxPerMs = args.velocityPxPerMs * decay;
  return {
    velocityPxPerMs,
    distancePx: args.velocityPxPerMs * elapsedMs,
  };
}

/** Whether a flick still has enough left in it to be worth another frame. */
export function isMomentumSpent(velocityPxPerMs: number): boolean {
  return Math.abs(velocityPxPerMs) < MOMENTUM_MIN_VELOCITY_PX_PER_MS;
}

/**
 * Scroll the history with the same finger that pans the grid.
 *
 * Each swipe is given to one owner on its first move (`shouldScrollHistory`).
 * Panning is left to the browser, which runs it natively in step with the
 * finger; only a swipe into the history is taken, and that moves xterm by
 * `scrollLines()`, which is all the scrollback has. Taking the panning too, to
 * make the two one continuous scroll, made every pan lag behind the finger on
 * iOS.
 */
function attachTouchScrollback(terminalId: string, instance: TerminalInstance) {
  if (!isTouchPointer()) {
    return;
  }

  const element = instance.element;
  const velocity = new TouchVelocityTracker();
  let gesture: "idle" | "undecided" | "native" | "history" = "idle";
  let startX = 0;
  let startY = 0;
  let lastY = 0;
  let carryLines = 0;
  // Content speed for a flick, px/ms; positive walks towards newer output.
  let momentum = 0;
  let momentumFrame: number | null = null;
  let lastFrameAt = 0;

  const scroller = () =>
    element.closest<HTMLElement>(".terminal-container") ?? element.parentElement;

  // Where the screen is in the history, while it moves. The box's own bar
  // knows nothing of the history, and there is no element scrolling through
  // it for the browser to give one to.
  const indicator = document.createElement("div");
  indicator.className = "terminal-scroll-indicator";
  let indicatorHideTimer: number | null = null;
  const showIndicator = () => {
    const box = scroller();
    const host = box?.parentElement;
    if (!box || !host) {
      return;
    }
    // The element moves between panes as tabs are shown and parked.
    if (indicator.parentElement !== host) {
      host.appendChild(indicator);
    }
    const buffer = instance.xterm.buffer.active;
    const visible = box.clientHeight;
    if (indicatorHideTimer !== null) {
      window.clearTimeout(indicatorHideTimer);
      indicatorHideTimer = null;
    }
    if (buffer.baseY <= 0 || visible <= 0) {
      indicator.classList.remove("is-visible");
      return;
    }
    const lines = buffer.baseY + instance.xterm.rows;
    const thumb = Math.max(TOUCH_SCROLL_INDICATOR_MIN_PX, visible * (instance.xterm.rows / lines));
    const progress = buffer.viewportY / buffer.baseY;
    indicator.style.height = `${thumb}px`;
    indicator.style.transform = `translateY(${box.offsetTop + (visible - thumb) * progress}px)`;
    indicator.classList.add("is-visible");
    indicatorHideTimer = window.setTimeout(() => {
      indicatorHideTimer = null;
      indicator.classList.remove("is-visible");
    }, TOUCH_SCROLL_INDICATOR_LINGER_MS);
  };

  /** Move the history; false once it has run into the oldest or newest line. */
  const scrollHistoryBy = (deltaPx: number): boolean => {
    const cell = getTerminalCellSize(terminalId);
    if (!cell) {
      return false;
    }
    const consumed = consumeTouchScrollLines(carryLines, deltaPx, cell.height);
    carryLines = consumed.carryLines;
    if (consumed.lines === 0) {
      return true;
    }
    const before = instance.xterm.buffer.active.viewportY;
    instance.xterm.scrollLines(consumed.lines);
    noteTouchScroll(terminalId);
    showIndicator();
    return instance.xterm.buffer.active.viewportY !== before;
  };

  const stopMomentum = () => {
    if (momentumFrame !== null) {
      cancelAnimationFrame(momentumFrame);
      momentumFrame = null;
    }
    momentum = 0;
  };

  const coast = (now: number) => {
    momentumFrame = null;
    const step = stepMomentum({
      velocityPxPerMs: momentum,
      elapsedMs: Math.min(64, Math.max(0, now - lastFrameAt)),
    });
    lastFrameAt = now;
    momentum = step.velocityPxPerMs;
    // Coasting against a hard edge just burns frames, and without a
    // rubber-band there is nothing to show for it.
    if (!scrollHistoryBy(step.distancePx) || isMomentumSpent(momentum)) {
      momentum = 0;
      return;
    }
    momentumFrame = requestAnimationFrame(coast);
  };

  element.addEventListener("touchstart", (event) => {
    // A finger landing on a flick catches it, the way it does anywhere else.
    stopMomentum();
    if (event.touches.length !== 1 || !isCompactViewport()) {
      gesture = "idle";
      return;
    }
    const touch = event.touches[0];
    startX = touch.clientX;
    startY = touch.clientY;
    lastY = touch.clientY;
    carryLines = 0;
    gesture = "undecided";
    velocity.reset(touch.clientX, touch.clientY, event.timeStamp);
  }, { passive: true });

  element.addEventListener("touchmove", (event) => {
    if (gesture === "idle" || gesture === "native" || event.touches.length !== 1) {
      return;
    }
    // A long press already claimed this drag to extend a selection.
    if (element.classList.contains(TOUCH_SELECTING_CLASS)) {
      return;
    }

    const touch = event.touches[0];
    if (gesture === "undecided") {
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      if (dx === 0 && dy === 0) {
        return;
      }
      const buffer = instance.xterm.buffer.active;
      gesture = shouldScrollHistory({
        dx,
        dy,
        viewportY: buffer.viewportY,
        baseY: buffer.baseY,
        scrollTop: scroller()?.scrollTop ?? 0,
      })
        ? "history"
        : "native";
      if (gesture === "native") {
        return;
      }
    }

    if (event.cancelable) {
      event.preventDefault();
    }
    velocity.add(touch.clientX, touch.clientY, event.timeStamp);
    // Content follows the finger: dragging up walks towards newer output.
    // Applied here rather than on the next frame, which would only add one.
    scrollHistoryBy(lastY - touch.clientY);
    lastY = touch.clientY;
  }, { passive: false });

  element.addEventListener("touchend", (event) => {
    const wasHistory = gesture === "history";
    gesture = "idle";
    if (!wasHistory || element.classList.contains(TOUCH_SELECTING_CLASS)) {
      return;
    }
    // A finger that had come to rest before lifting was placing the view
    // deliberately, so leave it exactly where it was put.
    const release = -velocity.velocity(event.timeStamp).y;
    if (Math.abs(release) < MOMENTUM_MIN_RELEASE_VELOCITY_PX_PER_MS) {
      return;
    }
    momentum = release;
    lastFrameAt = performance.now();
    momentumFrame = requestAnimationFrame(coast);
  }, { passive: true });

  element.addEventListener("touchcancel", () => {
    gesture = "idle";
    stopMomentum();
  }, { passive: true });
}

/** How far a pinch can go from the fit, either way. */
const MIN_COMPACT_TERMINAL_ZOOM = 0.4;
const MAX_COMPACT_TERMINAL_ZOOM = 3.5;

/**
 * Pinch to make a terminal's text bigger or smaller on a phone.
 *
 * Left to the browser, a pinch zooms the whole page — the top bar and the key
 * bar with it — and leaves the grid exactly as hard to read. This zooms the
 * terminal alone, by its font size, so the cells stay real cells and a tap
 * still lands on the one under the finger.
 *
 * While the fingers move the grid is only scaled, which the compositor does
 * for free; the font size changes once, on release, since every size is a
 * fresh measure and redraw for xterm. The point between the fingers is kept
 * where it was.
 */
function attachTouchPinch(instance: TerminalInstance) {
  if (!isTouchPointer()) {
    return;
  }

  const element = instance.element;
  let pinch: {
    startDistance: number;
    startZoom: number;
    scale: number;
    // The pinch centre, against the box and against the grid.
    viewX: number;
    viewY: number;
    gridX: number;
    gridY: number;
    // Where the grid starts inside the box's scrolled content: its padding.
    insetX: number;
    insetY: number;
  } | null = null;
  let frame: number | null = null;

  const scroller = () =>
    element.closest<HTMLElement>(".terminal-container") ?? element.parentElement;

  const distance = (touches: TouchList) =>
    Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);

  const clampScale = (startZoom: number, scale: number) =>
    Math.min(MAX_COMPACT_TERMINAL_ZOOM, Math.max(MIN_COMPACT_TERMINAL_ZOOM, startZoom * scale))
      / startZoom;

  const paint = () => {
    frame = null;
    if (!pinch) {
      return;
    }
    element.style.transformOrigin = `${pinch.gridX}px ${pinch.gridY}px`;
    element.style.transform = `scale(${pinch.scale})`;
  };

  const finish = () => {
    if (frame !== null) {
      cancelAnimationFrame(frame);
      frame = null;
    }
    const ended = pinch;
    pinch = null;
    element.style.transform = "";
    element.style.transformOrigin = "";
    if (!ended || Math.abs(ended.scale - 1) < 0.02) {
      return;
    }

    const box = scroller();
    const fontBefore = instance.xterm.options.fontSize ?? 0;
    useUiStore.getState().setCompactTerminalZoom(ended.startZoom * ended.scale);
    const fontAfter = instance.xterm.options.fontSize ?? 0;
    if (!box || !(fontBefore > 0) || !(fontAfter > 0)) {
      return;
    }
    // Put the grid point that was between the fingers back under them. The
    // grid scaled by however far the font actually moved, which the clamps and
    // the rounding to half points can make a little different from the pinch.
    const ratio = fontAfter / fontBefore;
    const place = () => {
      box.scrollLeft = ended.insetX + ended.gridX * ratio - ended.viewX;
      box.scrollTop = ended.insetY + ended.gridY * ratio - ended.viewY;
    };
    place();
    // Again once xterm has redrawn at the new size and the box has grown.
    requestAnimationFrame(place);
  };

  element.addEventListener("touchstart", (event) => {
    if (event.touches.length !== 2 || !isCompactViewport()) {
      return;
    }
    const box = scroller();
    if (!box) {
      return;
    }
    const boxRect = box.getBoundingClientRect();
    const gridRect = element.getBoundingClientRect();
    const centreX = (event.touches[0].clientX + event.touches[1].clientX) / 2;
    const centreY = (event.touches[0].clientY + event.touches[1].clientY) / 2;
    pinch = {
      startDistance: distance(event.touches),
      startZoom: useUiStore.getState().compactTerminalZoom,
      scale: 1,
      viewX: centreX - boxRect.left,
      viewY: centreY - boxRect.top,
      gridX: centreX - gridRect.left,
      gridY: centreY - gridRect.top,
      insetX: gridRect.left - boxRect.left + box.scrollLeft,
      insetY: gridRect.top - boxRect.top + box.scrollTop,
    };
  }, { passive: true });

  element.addEventListener("touchmove", (event) => {
    if (!pinch || event.touches.length !== 2) {
      return;
    }
    if (event.cancelable) {
      event.preventDefault();
    }
    pinch.scale = clampScale(pinch.startZoom, distance(event.touches) / pinch.startDistance);
    if (frame === null) {
      frame = requestAnimationFrame(paint);
    }
  }, { passive: false });

  element.addEventListener("touchend", (event) => {
    if (pinch && event.touches.length < 2) {
      finish();
    }
  }, { passive: true });
  element.addEventListener("touchcancel", finish, { passive: true });
}

/** When each terminal's content last moved under a finger, by any means. */
const lastTouchScrollAt = new Map<string, number>();

function noteTouchScroll(terminalId: string) {
  lastTouchScrollAt.set(terminalId, performance.now());
}

// Native panning and its coasting, for every terminal at once. Only a
// timestamp, so nothing here reads layout on the frames of a pan.
if (typeof document !== "undefined") {
  document.addEventListener("scroll", (event) => {
    const box = event.target;
    if (!(box instanceof HTMLElement) || !box.classList.contains("terminal-container")) {
      return;
    }
    for (const [terminalId, instance] of instances) {
      if (instance.element.parentElement === box) {
        noteTouchScroll(terminalId);
        return;
      }
    }
  }, { capture: true, passive: true });
}

/**
 * Keep touches that were not meant as taps from raising the keyboard.
 *
 * xterm focuses its input on every mousedown, and a phone makes one up after
 * any touch it judges a tap. That judgement is movement alone, so catching a
 * flick or a swipe too short to scroll focused the terminal too, and the
 * keyboard came up over the output being read. Each touch is judged here
 * instead (`isDeliberateTap`), and the made-up mouse events of one that fails
 * are cancelled before xterm sees them.
 */
function attachTapGuard(terminalId: string, instance: TerminalInstance) {
  if (!isTouchPointer()) {
    return;
  }

  const element = instance.element;
  let startAt = 0;
  let startX = 0;
  let startY = 0;
  let movedPx = 0;
  let maxTouches = 0;
  let sinceScrollMs = Infinity;
  let dismissedSelection = false;
  // Mouse events from the touch just judged a slip, until the next touch.
  let swallowMouse = false;

  element.addEventListener("touchstart", (event) => {
    maxTouches = Math.max(maxTouches, event.touches.length);
    if (event.touches.length !== 1) {
      return;
    }
    const touch = event.touches[0];
    const now = performance.now();
    startAt = now;
    startX = touch.clientX;
    startY = touch.clientY;
    movedPx = 0;
    maxTouches = 1;
    swallowMouse = false;
    sinceScrollMs = now - (lastTouchScrollAt.get(terminalId) ?? -Infinity);
    // Registered ahead of the selection gesture, which clears the selection on
    // this same touch.
    dismissedSelection = instance.xterm.hasSelection();
  }, { passive: true });

  element.addEventListener("touchmove", (event) => {
    maxTouches = Math.max(maxTouches, event.touches.length);
    const touch = event.touches[0];
    if (touch) {
      movedPx = Math.max(movedPx, Math.hypot(touch.clientX - startX, touch.clientY - startY));
    }
  }, { passive: true });

  element.addEventListener("touchend", (event) => {
    if (event.touches.length > 0) {
      return;
    }
    // Where it lifted counts too. A browser can hold back the moves inside its
    // own slop -- Chrome does, up to about 15px -- so a short slip may never
    // have reported a move at all.
    const lifted = event.changedTouches[0];
    if (lifted) {
      movedPx = Math.max(movedPx, Math.hypot(lifted.clientX - startX, lifted.clientY - startY));
    }
    // Timestamps rather than comparing positions: xterm follows new output by
    // moving its viewport, which would make every tap during a busy stream
    // look like a scroll.
    const deliberate = isDeliberateTap({
      movedPx,
      durationMs: performance.now() - startAt,
      sinceScrollMs,
      scrolledDuringTouch: (lastTouchScrollAt.get(terminalId) ?? -Infinity) > startAt,
      maxTouches,
      dismissedSelection,
    });
    maxTouches = 0;
    if (deliberate) {
      return;
    }
    swallowMouse = true;
    // Cancelling the touch's end is what stops the browser making up the
    // mousedown and click; the capture listener below covers a browser that
    // sends them anyway.
    if (event.cancelable) {
      event.preventDefault();
    }
    debugLog("terminal.touch", "ignored a touch that was not a tap", {
      terminalId,
      movedPx: Math.round(movedPx),
      sinceScrollMs: Number.isFinite(sinceScrollMs) ? Math.round(sinceScrollMs) : null,
      dismissedSelection,
    });
  }, { passive: false });

  element.addEventListener("touchcancel", () => {
    maxTouches = 0;
  }, { passive: true });

  for (const type of ["mousedown", "mouseup", "click"] as const) {
    element.addEventListener(type, (event) => {
      if (swallowMouse) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, { capture: true });
  }
}

/**
 * Long-press to start selecting, then drag to move the far end of the range.
 *
 * A long press is the one gesture scrolling does not already use, so it can
 * take over without stealing the pan. While selecting, the scrolling ancestor
 * has its touch handling disabled, or the drag would scroll instead of extend.
 */
function attachTouchSelection(terminalId: string, instance: TerminalInstance) {
  if (!isTouchPointer()) {
    return;
  }

  const element = instance.element;
  let anchor: TerminalCell | null = null;
  let pressAt: { x: number; y: number } | null = null;
  let pressTimer: number | null = null;

  const cancelPendingPress = () => {
    if (pressTimer !== null) {
      window.clearTimeout(pressTimer);
      pressTimer = null;
    }
    pressAt = null;
  };

  const scroller = () => findScrollContainer(element);

  // The exact node the class was put on, so it can be taken off that one.
  //
  // Both removals used to re-run the lookup, which is only correct while it
  // keeps returning the same element. A tab switch or a relayout between the
  // press and the release can change what it finds, or find nothing — and the
  // class stranded on the original scroller sets `overflow: hidden` and
  // `touch-action: none`, so that pane stops panning with no gesture that
  // clears it. That is the freeze.
  let markedScroller: Element | null = null;

  const markSelecting = () => {
    markedScroller = scroller() ?? null;
    markedScroller?.classList.add(TOUCH_SELECTING_CLASS);
    element.classList.add(TOUCH_SELECTING_CLASS);
    debugLog("terminal.touch", "selection gesture claimed pane", {
      terminalId,
      markedScroller: markedScroller?.className ?? null,
    });
  };

  const unmarkSelecting = (reason: string) => {
    const strandedElsewhere = markedScroller !== null && markedScroller !== scroller();
    markedScroller?.classList.remove(TOUCH_SELECTING_CLASS);
    markedScroller = null;
    element.classList.remove(TOUCH_SELECTING_CLASS);
    debugLog("terminal.touch", "selection gesture released pane", {
      terminalId,
      reason,
      // True means the lookup would have missed it — the old code would have
      // left this pane frozen.
      strandedElsewhere,
    });
  };

  const endSelection = () => {
    anchor = null;
    unmarkSelecting("end-selection");
  };

  const cellAt = (touch: { clientX: number; clientY: number }): TerminalCell | null => {
    const size = getTerminalCellSize(terminalId);
    if (!size) {
      return null;
    }
    const rect = element.getBoundingClientRect();
    return cellFromPoint({
      x: touch.clientX,
      y: touch.clientY,
      rect: { left: rect.left, top: rect.top },
      cellWidth: size.width,
      cellHeight: size.height,
      cols: instance.xterm.cols,
      rows: instance.xterm.rows,
      viewportY: instance.xterm.buffer.active.viewportY,
    });
  };

  element.addEventListener("touchstart", (event) => {
    // Last resort. Every path that sets the class now clears it, but the cost
    // of one escaping is a pane that never pans again, and the cost of this
    // check is a class lookup per touch. Reported rather than swallowed: if it
    // ever fires there is a path still unaccounted for.
    if (anchor === null) {
      const stranded = document.querySelectorAll(`.${TOUCH_SELECTING_CLASS}`);
      if (stranded.length > 0) {
        debugLog("terminal.touch", "clearing stranded selection lock", {
          terminalId,
          nodes: stranded.length,
        });
        stranded.forEach((node) => node.classList.remove(TOUCH_SELECTING_CLASS));
      }
    }

    // A fresh touch while a selection is up dismisses it, the way tapping
    // away from selected text does everywhere else.
    if (anchor !== null) {
      instance.xterm.clearSelection();
      endSelection();
      return;
    }
    if (event.touches.length !== 1) {
      return;
    }
    const touch = event.touches[0];
    pressAt = { x: touch.clientX, y: touch.clientY };
    pressTimer = window.setTimeout(() => {
      pressTimer = null;
      const cell = cellAt(touch);
      if (!cell) {
        return;
      }
      anchor = cell;
      markSelecting();

      // Start on the word under the finger rather than a single cell, which
      // is almost always what was meant and is hard to hit deliberately.
      const line = instance.xterm.buffer.active.getLine(cell.row)?.translateToString(true) ?? "";
      const word = wordRangeAt(line, cell.col);
      anchor = { col: word.start, row: cell.row };
      const range = selectionFromCells(anchor, { col: word.end, row: cell.row }, instance.xterm.cols);
      instance.xterm.select(range.column, range.row, range.length);
    }, LONG_PRESS_MS);
  }, { passive: true });

  element.addEventListener("touchmove", (event) => {
    if (anchor === null) {
      // Still deciding: a finger that travels was panning, not pressing.
      if (pressAt && event.touches.length === 1) {
        const touch = event.touches[0];
        if (movedTooFarForLongPress(pressAt, { x: touch.clientX, y: touch.clientY })) {
          cancelPendingPress();
        }
      }
      return;
    }

    const touch = event.touches[0];
    const focus = touch ? cellAt(touch) : null;
    if (!focus) {
      return;
    }
    // The scroller is inert now, so this drag is ours; stop the browser
    // treating it as a pan.
    event.preventDefault();
    const range = selectionFromCells(anchor, focus, instance.xterm.cols);
    instance.xterm.select(range.column, range.row, range.length);
  }, { passive: false });

  const finish = () => {
    cancelPendingPress();
    // The selection stays put so it can be copied; only the drag is over. The
    // class comes off both nodes — leaving it on the wrapper kept the
    // scrollback gesture disabled for the rest of the pane's life.
    unmarkSelecting("touch-end");
  };
  element.addEventListener("touchend", finish, { passive: true });
  element.addEventListener("touchcancel", () => {
    cancelPendingPress();
    endSelection();
  }, { passive: true });
}

export function ensureTerminalFrontend(terminalId: string) {
  createTerminalInstance(terminalId);
}

/**
 * How long after a PTY's channel is attached its output may still be replay.
 *
 * The replay is sent before the attach call returns, but the two travel
 * separately and nothing promises the order they land in.
 */
const REPLAY_SETTLE_MS = 300;

/**
 * Hear what a local shell's program says it is doing, and tell it that this
 * terminal is listening.
 *
 * Claude Code and pi ask before they report -- `OSC 7501 ; ?`, then a
 * device-attributes query -- and take the order of the two answers as the
 * answer: device attributes first means the terminal did not understand the
 * question. xterm answers device attributes when it parses the chunk, a frame
 * from now, so the reply written here, before the chunk is even queued, is
 * ahead of it.
 *
 * Not for a replay. A question an earlier page already answered is not being
 * asked again, and an answer now would land in whatever is running as typing.
 */
function noteLocalProgramOutput(terminalId: string, data: string, live: boolean) {
  const probes = noteProgramOutput(terminalId, data, { witnessed: live });
  if (!live) {
    return;
  }
  for (const terminator of probes) {
    writeTerminal(terminalId, buildProgramStatusProbeReply(terminator)).catch(() => {});
  }
}

/**
 * Attach the backend output channel for a terminal whose PTY is already
 * running, without waiting for its tab to be mounted.
 *
 * A tmux transport tab is normally never mounted — once tmux windows become
 * the visible tabs, nothing renders the transport itself. Mounting is what
 * usually creates the channel, so after a reload the backend would keep
 * reading that PTY into its replay ring while the control stream never
 * reached the router: input still works (it writes straight to the PTY) but
 * no output is ever parsed, leaving panes blank and commands queued forever.
 */
export function ensureTerminalOutputChannel(terminalId: string) {
  ensureTerminalBackend(terminalId);
}

export function hasTerminalFrontend(terminalId: string): boolean {
  return instances.has(terminalId);
}

function ensureTerminalBackend(terminalId: string, cwd?: string) {
  const instance = createTerminalInstance(terminalId);
  const backendKind = useTerminalStore.getState().sessions[terminalId]?.backendKind ?? "local";

  if (backendKind === "tmux-pane" || backendKind === "tmux-window") {
    return instance;
  }

  // A replica has no backend of its own. The desktop window owns every PTY and
  // the tmux control stream; the replica just renders the output it mirrors.
  if (isReplicaClient()) {
    return instance;
  }

  if (!createdPtys.has(terminalId)) {
    createdPtys.add(terminalId);

    const channel = new Channel<TerminalOutputPayload>();
    // When this page began hearing the PTY live. Until then what arrives is
    // the backend replaying, to a page that has just reattached, output an
    // earlier page already saw -- sent before `createPty` resolves.
    let liveSince: number | null = null;
    let droppedChunks = 0;
    let droppedChunksLoggedAt = 0;
    channel.onmessage = (msg) => {
      // Nothing thrown in here may get out. A Tauri channel hands its messages
      // over strictly in order and counts one off only once its handler has
      // returned, so a handler that throws leaves it waiting for a message it
      // has already been given, with every later one queued behind it for
      // good. A single exception in a pane's output handling froze three tmux
      // sessions that way, until each was reattached by hand. A dropped chunk
      // is the lesser harm by a long way.
      try {
        // Tauri channels live for the lifetime of the PTY. In dev, Vite can hot
        // swap tmuxControl.ts without recreating this callback, so resolve the
        // current router lazily instead of capturing a stale module function.
        const nextData = getCurrentTmuxTransportOutputRouter()(msg.terminal_id, msg.data);
        if (nextData) {
          noteLocalProgramOutput(
            msg.terminal_id,
            nextData,
            liveSince !== null && Date.now() - liveSince >= REPLAY_SETTLE_MS
          );
          batchedWrite(msg.terminal_id, nextData);
        }
      } catch (error) {
        droppedChunks += 1;
        const now = Date.now();
        if (now - droppedChunksLoggedAt >= 1_000) {
          droppedChunksLoggedAt = now;
          debugLogError(
            "terminal.output",
            `output handler threw; dropped ${droppedChunks} chunk(s) so far for ${msg.terminal_id}`,
            error
          );
        }
      }
    };

    const cols = instance.xterm.cols || 80;
    const rows = instance.xterm.rows || 24;

    createPty(terminalId, channel, cwd, cols, rows)
      .then(() => {
        liveSince = Date.now();
        warmPool(1).catch(() => {});
      })
      .catch((err) => {
        instance.xterm.write(`\r\nError creating terminal: ${describeCommandError(err)}\r\n`);
      });
  }

  return instance;
}

function parseCssPixelValue(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function isTransparentCssColor(value: string | null | undefined): boolean {
  if (!value || value === "transparent") {
    return true;
  }

  const rgbaMatch = /^rgba?\(([^)]+)\)$/.exec(value.trim());
  if (!rgbaMatch) {
    return false;
  }

  const parts = rgbaMatch[1].split(",").map((part) => part.trim());
  if (parts.length < 4) {
    return false;
  }

  const alpha = Number.parseFloat(parts[3]);
  return Number.isFinite(alpha) && alpha <= 0;
}

function getElementCaptureSize(
  element: HTMLElement,
  fallbackWidth: number,
  fallbackHeight: number
): { width: number; height: number; rect: DOMRect } {
  const rect = element.getBoundingClientRect();
  const style = window.getComputedStyle(element);
  const width =
    (rect.width > 0 ? rect.width : null)
    ?? parseCssPixelValue(style.width)
    ?? Math.max(fallbackWidth, 1);
  const height =
    (rect.height > 0 ? rect.height : null)
    ?? parseCssPixelValue(style.height)
    ?? Math.max(fallbackHeight, 1);
  return { width, height, rect };
}

function getCanvasCaptureRect(
  canvas: HTMLCanvasElement,
  rootRect: DOMRect
): { left: number; top: number; width: number; height: number } | null {
  if (canvas.width <= 0 || canvas.height <= 0) {
    return null;
  }

  const rect = canvas.getBoundingClientRect();
  const style = window.getComputedStyle(canvas);
  const devicePixelRatio = Math.max(1, window.devicePixelRatio || 1);
  const width =
    (rect.width > 0 ? rect.width : null)
    ?? parseCssPixelValue(style.width)
    ?? (canvas.clientWidth > 0 ? canvas.clientWidth : null)
    ?? canvas.width / devicePixelRatio;
  const height =
    (rect.height > 0 ? rect.height : null)
    ?? parseCssPixelValue(style.height)
    ?? (canvas.clientHeight > 0 ? canvas.clientHeight : null)
    ?? canvas.height / devicePixelRatio;
  if (width <= 0 || height <= 0) {
    return null;
  }

  return {
    left: rect.width > 0 || rect.height > 0
      ? rect.left - rootRect.left
      : parseCssPixelValue(style.left) ?? 0,
    top: rect.width > 0 || rect.height > 0
      ? rect.top - rootRect.top
      : parseCssPixelValue(style.top) ?? 0,
    width,
    height,
  };
}

function getTerminalCanvasBackground(element: HTMLDivElement): string {
  const candidates = [
    element.querySelector(".xterm-screen") as HTMLElement | null,
    element.querySelector(".xterm-viewport") as HTMLElement | null,
    element,
  ];

  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    const color = window.getComputedStyle(candidate).backgroundColor;
    if (!isTransparentCssColor(color)) {
      return color;
    }
  }

  return "#000000";
}

function getScreenshotCaptureScale(width: number, height: number): number {
  const devicePixelRatio = Math.max(1, window.devicePixelRatio || 1);
  const cssPixels = Math.max(1, width * height);
  const maxScale = Math.sqrt(MAX_SCREENSHOT_CAPTURE_DEVICE_PIXELS / cssPixels);
  return Math.max(0.01, Math.min(devicePixelRatio, maxScale));
}

function captureCanvasScreenshot(
  element: HTMLDivElement,
  fallbackWidth: number,
  fallbackHeight: number
): string | null {
  const canvases = Array.from(element.querySelectorAll("canvas")).filter((canvas) => {
    const style = window.getComputedStyle(canvas);
    return (
      canvas.width > 0
      && canvas.height > 0
      && style.display !== "none"
      && style.visibility !== "hidden"
      && Number.parseFloat(style.opacity || "1") > 0
    );
  });
  if (canvases.length === 0) {
    return null;
  }

  const rootSize = getElementCaptureSize(element, fallbackWidth, fallbackHeight);
  const width = rootSize.width;
  const height = rootSize.height;
  if (width <= 0 || height <= 0) {
    return null;
  }

  const captureScale = getScreenshotCaptureScale(width, height);
  const composite = document.createElement("canvas");
  composite.width = Math.max(1, Math.round(width * captureScale));
  composite.height = Math.max(1, Math.round(height * captureScale));
  const context = composite.getContext("2d");
  if (!context) {
    return null;
  }

  context.scale(captureScale, captureScale);
  context.imageSmoothingEnabled = false;
  context.fillStyle = getTerminalCanvasBackground(element);
  context.fillRect(0, 0, width, height);

  const startedAt = performance.now();
  try {
    for (const canvas of canvases) {
      const target = getCanvasCaptureRect(canvas, rootSize.rect);
      if (!target) {
        continue;
      }

      const opacity = Number.parseFloat(window.getComputedStyle(canvas).opacity || "1");
      context.globalAlpha = Number.isFinite(opacity) ? Math.max(0, Math.min(1, opacity)) : 1;
      context.drawImage(
        canvas,
        0,
        0,
        canvas.width,
        canvas.height,
        target.left,
        target.top,
        target.width,
        target.height
      );
    }
    context.globalAlpha = 1;
    const dataUrl = composite.toDataURL("image/png");
    const elapsedMs = performance.now() - startedAt;
    if (elapsedMs > SLOW_SCREENSHOT_CAPTURE_MS) {
      debugLog("terminal.screenshot", "slow canvas capture", {
        elapsedMs: Math.round(elapsedMs),
        canvasCount: canvases.length,
        width,
        height,
        captureScale,
        outputWidth: composite.width,
        outputHeight: composite.height,
        encodedBytes: dataUrl.length,
      });
    }
    return dataUrl;
  } catch (error) {
    debugLog("terminal.screenshot", "canvas capture failed", {
      error: error instanceof Error ? error.message : String(error),
      canvasCount: canvases.length,
      width,
      height,
      captureScale,
      outputWidth: composite.width,
      outputHeight: composite.height,
    });
    return null;
  }
}

function renderTerminalBufferScreenshot(instance: TerminalInstance): string | null {
  const { xterm } = instance;
  const buffer = xterm.buffer.active;
  const width = Math.max(instance.lastWidth || PARKED_TERMINAL_WIDTH, 320);
  const height = Math.max(instance.lastHeight || PARKED_TERMINAL_HEIGHT, 180);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;

  const context = canvas.getContext("2d");
  if (!context) {
    return null;
  }

  const theme = xterm.options.theme ?? {};
  const background = theme.background ?? "#000000";
  const foreground = theme.foreground ?? "#f0f0f0";
  const fontSize = typeof xterm.options.fontSize === "number" ? xterm.options.fontSize : 13;
  const fontFamily = typeof xterm.options.fontFamily === "string" ? xterm.options.fontFamily : "Menlo, monospace";

  context.fillStyle = background;
  context.fillRect(0, 0, width, height);

  const cellHeight = height / Math.max(xterm.rows, 1);
  // cellHeight already reflects the configured line height; multiplying the
  // baseline by lineHeight again pushed text out of its row for lineHeight>1.
  const baselineOffset = Math.min(cellHeight - 2, Math.max(fontSize, cellHeight * 0.8));

  context.font = `${fontSize}px ${fontFamily}`;
  context.textBaseline = "alphabetic";
  context.fillStyle = foreground;

  for (let row = 0; row < xterm.rows; row++) {
    const line = buffer.getLine(buffer.viewportY + row);
    const text = line?.translateToString(false) ?? "";
    context.fillText(text, 0, row * cellHeight + baselineOffset);
  }

  return canvas.toDataURL("image/png");
}

function readTerminalVisualTextSnapshot(
  terminalId: string,
  instance: TerminalInstance
): TerminalVisualTextSnapshot {
  const { xterm } = instance;
  const buffer = xterm.buffer.active;
  const lines: string[] = [];

  // Read the live tail of the buffer (baseY), not the scrolled viewport.
  // Status hashing must track where new output lands: with viewportY, a
  // user scrolling back registers as a content change (false activity) and
  // real output below the scrolled view goes unseen (missed activity).
  for (let row = 0; row < xterm.rows; row += 1) {
    const line = buffer.getLine(buffer.baseY + row);
    lines.push(line?.translateToString(false) ?? "");
  }

  return {
    terminalId,
    cols: xterm.cols,
    rows: xterm.rows,
    lines,
  };
}

/** Focus the xterm instance for a given terminal (e.g. after renaming). */
/**
 * The text a phone cannot select by hand.
 *
 * With the WebGL renderer the screen is pixels on a canvas, so there is no DOM
 * text for the browser to select, and xterm's own selection is driven by mouse
 * drags a touchscreen never produces. Returning the visible screen gives the
 * one thing that was actually wanted: getting the text out.
 */
/**
 * Everything the terminal is holding, scrollback included.
 *
 * Goes back further than the screen on purpose: this answers "show me the
 * text so I can pick through it", which is no use if it stops at the
 * viewport.
 *
 * Capped, because a terminal keeps 50k lines and rendering all of them into a
 * textarea on a phone is a way to lock the UI up. The tail is what is kept: on
 * a terminal, recent is what you are looking for.
 */
export function readTerminalScrollbackText(terminalId: string, maxLines = 4000): string {
  const xterm = instances.get(terminalId)?.xterm;
  if (!xterm) {
    return "";
  }

  const buffer = xterm.buffer.active;
  const total = buffer.length;
  const start = Math.max(0, total - maxLines);
  const lines: string[] = [];
  for (let row = start; row < total; row += 1) {
    lines.push(buffer.getLine(row)?.translateToString(true) ?? "");
  }
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
    lines.pop();
  }
  return lines.join("\n");
}


export function focusTerminalInstance(terminalId: string) {
  instances.get(terminalId)?.xterm.focus();
  // Focusing on a phone is what raises the keyboard, which shrinks the box the
  // terminal lives in. Pin here as well as on the viewport change, so the
  // prompt is already in view rather than needing a scroll afterwards.
  scrollTerminalToBottom(terminalId, { afterKeyboard: true });
}

export function refreshAllTerminalFrontends(reason: string) {
  const sessions = useTerminalStore.getState().sessions;
  let attached = 0;
  let parked = 0;
  let fit = 0;
  let refreshed = 0;

  for (const [terminalId, instance] of instances) {
    const mountPoint = instance.element.parentElement as HTMLElement | null;
    const isParked = !mountPoint || mountPoint.id === PARKING_ROOT_ID;
    if (isParked) {
      parked += 1;
      // A parked terminal has no visible canvas. Repainting every parked xterm
      // on focus caused a large synchronous burst for restored workspaces; the
      // attach path already refreshes a terminal before it becomes visible.
      continue;
    }

    attached += 1;
    const backendKind = sessions[terminalId]?.backendKind;
    if (shouldFitFrontendToViewport(backendKind)) {
      try {
        instance.fitAddon.fit();
        fit += 1;
      } catch (error) {
        debugLog("terminal.frontend", "wake fit failed", {
          terminalId,
          reason,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (instance.xterm.rows > 0) {
      instance.xterm.refresh(0, instance.xterm.rows - 1);
      refreshed += 1;
    }
  }

  debugLog("terminal.frontend", "wake refresh", {
    reason,
    instances: instances.size,
    attached,
    parked,
    fit,
    refreshed,
  });
}

/**
 * Width of xterm's scrollbar, which sits over the right edge of the terminal.
 *
 * The fit addon leaves this much clear when it sizes a local shell. A tmux
 * pane is sized here instead and has to leave it too: without it the last
 * columns run to the pane's edge, under the scrollbar whenever that shows.
 * xterm does not export the figure (`DEFAULT_SCROLL_BAR_WIDTH`).
 */
const TERMINAL_SCROLLBAR_WIDTH_PX = 14;

function getMountPadding(style: CSSStyleDeclaration): { x: number; y: number } {
  const px = (value: string) => {
    const parsed = Number.parseFloat(value || "0");
    return Number.isFinite(parsed) ? parsed : 0;
  };
  return {
    x: px(style.paddingLeft) + px(style.paddingRight),
    y: px(style.paddingTop) + px(style.paddingBottom),
  };
}

/**
 * The inside of a mount: the box the xterm element fills, padding excluded.
 *
 * A computed `width` is the content box only when the element is sized that
 * way. Nearly everything in the app is `border-box`, where it is the whole
 * box, and reading it as the inside counted the mount's padding as room for
 * the grid -- the last column or row then hung over the edge by that much.
 */
function getTerminalMountContentSize(mountPoint: HTMLElement): { width: number; height: number } {
  const style = window.getComputedStyle(mountPoint);
  const padding = getMountPadding(style);
  const parsedWidth = Number.parseFloat(style.width);
  const parsedHeight = Number.parseFloat(style.height);
  if (
    Number.isFinite(parsedWidth)
    && parsedWidth > 0
    && Number.isFinite(parsedHeight)
    && parsedHeight > 0
  ) {
    const paddingIncluded = style.boxSizing === "border-box";
    return {
      width: Math.max(0, parsedWidth - (paddingIncluded ? padding.x : 0)),
      height: Math.max(0, parsedHeight - (paddingIncluded ? padding.y : 0)),
    };
  }

  const rect = mountPoint.getBoundingClientRect();
  return {
    width: Math.max(0, rect.width - padding.x),
    height: Math.max(0, rect.height - padding.y),
  };
}

/**
 * What a pane keeps clear around its grid, summed per axis: the mount's
 * padding and, on the right, the scrollbar.
 *
 * For whoever sizes a tmux window from the canvas its panes sit in, which is
 * measured before any of this has come off. Taken from the mount rather than
 * the terminal, so it reads the same whether or not the terminal is parked.
 */
export function getTerminalMountInsets(mountPoint: HTMLElement): { x: number; y: number } {
  const padding = getMountPadding(window.getComputedStyle(mountPoint));
  return { x: padding.x + TERMINAL_SCROLLBAR_WIDTH_PX, y: padding.y };
}

/**
 * The desktop window decides how big a terminal is; a replica renders at that
 * size rather than fitting to its own window, so the two show identical
 * wrapping. Applied from mirrored `size` frames.
 */
export function applyMirroredTerminalSize(terminalId: string, cols: number, rows: number) {
  ensureTerminalFrontend(terminalId);
  syncTerminalFrontendSize(terminalId, cols, rows);
  fitTerminalFontToViewport(terminalId);
}

/** Write mirrored output into the replica's copy of a terminal. */
export function applyMirroredTerminalOutput(terminalId: string, data: string) {
  ensureTerminalFrontend(terminalId);
  // Follow the tail unless the reader has deliberately scrolled up. A replica
  // is handed a screenful of replay the moment it connects, and landing
  // halfway up it is useless — the prompt is what you came for.
  const wasAtBottom = isTerminalScrolledToBottom(terminalId);
  batchedWrite(terminalId, data, { allowParkedWrite: true });
  if (wasAtBottom) {
    scrollTerminalToBottom(terminalId);
  }
}

/** True when the viewport is showing the newest line. */
export function isTerminalScrolledToBottom(terminalId: string): boolean {
  const instance = instances.get(terminalId);
  if (!instance) {
    return true;
  }

  const buffer = instance.xterm.buffer.active;
  if (buffer.viewportY < buffer.baseY) {
    return false;
  }

  // On a narrow screen the grid is larger than the screen, so the box that
  // scrolls is `.terminal-container` rather than xterm's own scrollback.
  // Asking only xterm meant that while the reader had scrolled up there, every
  // chunk of output still counted as "at the bottom" and yanked them back.
  const scroller = findScrollContainer(instance.element);
  if (!scroller) {
    return true;
  }
  return isScrolledToBottom(scroller.scrollTop, scroller.scrollHeight, scroller.clientHeight);
}

/**
 * Whether a scrolling box is close enough to the bottom to keep following.
 *
 * A tolerance matters because fractional layout leaves a pixel or two of slack
 * at the true bottom; without it a terminal that is visually pinned would
 * decide the reader had scrolled away and stop following.
 */
export const FOLLOW_BOTTOM_TOLERANCE_PX = 8;

export function isScrolledToBottom(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number
): boolean {
  return scrollHeight - clientHeight - scrollTop <= FOLLOW_BOTTOM_TOLERANCE_PX;
}

/**
 * Show the newest output.
 *
 * Two different boxes can be scrolled away from the bottom and both have to be
 * dealt with. xterm has its own scrollback, and on a narrow screen the grid is
 * wider and taller than the screen, so `.terminal-container` scrolls the
 * element itself — that second one is what leaves the prompt off screen when a
 * soft keyboard opens.
 *
 * Repeated on the next frame and again after the keyboard animation, because a
 * write queued through `batchedWrite` has not reached xterm yet, and because
 * iOS keeps resizing and scrolling for a few hundred milliseconds after the
 * keyboard starts moving.
 */
/**
 * Re-fit a terminal that has just become visible, and put it at the prompt.
 *
 * A tab that was parked keeps whatever font it had when it was last on screen.
 * Coming back to it on a phone — a much narrower viewport than the desktop it
 * was sized for — it renders enormous until something happens to re-fit it,
 * which is why switching tabs looked zoomed in. The horizontal scroll is reset
 * too, or a tab left scrolled sideways comes back showing the middle of its
 * lines.
 */
/**
 * Report which box actually scrolls, and whether the other one can be reached.
 *
 * There are two vertical scrollers in play and only one holds the scrollback.
 * xterm's `.xterm-viewport` is a *descendant* of the terminal element, while
 * the box `findScrollContainer` finds is an *ancestor* — so when the ancestor
 * scrolls, a gesture chains outward and can never fall through to the
 * scrollback underneath it.
 */
function logTerminalScrollGeometry(
  terminalId: string,
  instance: TerminalInstance,
  scroller: HTMLElement | null
) {
  const viewport = instance.element.querySelector<HTMLElement>(".xterm-viewport");
  const screen = instance.element.querySelector<HTMLElement>(".xterm-screen");
  const mount = instance.element.parentElement;
  const cell = getTerminalCellSize(terminalId);
  // Which box overflows decides everything, and it is not visible from a
  // desktop window: there the grid fits, so nothing overflows anywhere. The
  // element is set to height: 100% on attach, so it is the size of its box —
  // meaning any overflow has to be inside it, and the question is whether
  // xterm's own viewport is a real scroller on a phone or not.
  debugLog("terminal.frontend", "scroll geometry", {
    terminalId,
    compact: isCompactViewport(),
    fit: useUiStore.getState().compactTerminalFit,
    rows: instance.xterm.rows,
    cols: instance.xterm.cols,
    cellHeight: cell?.height ?? null,
    gridHeightFromRows: cell ? Math.ceil(instance.xterm.rows * cell.height) : null,
    mountClientHeight: mount?.clientHeight ?? null,
    mountContentHeight: mount ? getTerminalMountContentSize(mount).height : null,
    elementHeight: instance.element.getBoundingClientRect().height,
    screenHeight: screen?.getBoundingClientRect().height ?? null,
    outerScroller: scroller?.className ?? null,
    outerScrollHeight: scroller?.scrollHeight ?? null,
    outerClientHeight: scroller?.clientHeight ?? null,
    outerScrollsVertically: scroller
      ? scroller.scrollHeight > scroller.clientHeight
      : false,
    viewportScrollHeight: viewport?.scrollHeight ?? null,
    viewportClientHeight: viewport?.clientHeight ?? null,
    scrollbackReachable: viewport
      ? viewport.scrollHeight > viewport.clientHeight
      : null,
  });
}

export function presentTerminalForViewport(terminalId: string) {
  const apply = () => {
    const instance = instances.get(terminalId);
    if (!instance) {
      return;
    }
    fitTerminalFontToViewport(terminalId);
    const scroller = findScrollContainer(instance.element);
    if (scroller) {
      scroller.scrollLeft = 0;
    }
    logTerminalScrollGeometry(terminalId, instance, scroller);
    scrollTerminalToBottom(terminalId, { afterKeyboard: true });
  };

  apply();
  if (typeof requestAnimationFrame === "function") {
    // Again once laid out: a tab that just appeared measures as nothing.
    requestAnimationFrame(apply);
  }
}

export function scrollTerminalToBottom(
  terminalId: string,
  options?: { afterKeyboard?: boolean }
) {
  const scroll = () => {
    const instance = instances.get(terminalId);
    if (!instance) {
      return;
    }
    instance.xterm.scrollToBottom();
    const scroller = findScrollContainer(instance.element);
    if (scroller) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  };

  scroll();
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(scroll);
  }
  // Only the keyboard needs the late pass. Scheduling one for every chunk of
  // output would leave a timer in flight that yanks the reader back a moment
  // after they scroll away.
  if (options?.afterKeyboard && typeof window !== "undefined") {
    window.setTimeout(scroll, KEYBOARD_SETTLE_MS);
  }
}

/** How long iOS keeps moving things after the keyboard begins to open. */
const KEYBOARD_SETTLE_MS = 300;

/** The nearest ancestor that actually scrolls, if any. */
export function findScrollContainer(element: HTMLElement | null): HTMLElement | null {
  let current: HTMLElement | null = element;
  while (current) {
    const style = typeof getComputedStyle === "function" ? getComputedStyle(current) : null;
    const overflowY = style?.overflowY ?? "";
    if (
      (overflowY === "auto" || overflowY === "scroll")
      && current.scrollHeight > current.clientHeight
    ) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

/**
 * Clear a replica's terminal before the desktop replays its current screen.
 *
 * Written as a reset sequence rather than done with `xterm.reset()`, so it
 * lands in order with the writes around it. Calling reset directly cleared the
 * terminal at once while output from before the snapshot was still waiting to
 * be written — that output then landed on the fresh terminal, ahead of a
 * snapshot that already contains it, and scrolled into its history twice.
 */
export function resetMirroredTerminal(terminalId: string) {
  batchedWrite(terminalId, "\u001bc", {
    allowParkedWrite: true,
    recordActivity: false,
    // Everything still waiting is older than the snapshot that follows.
    replaceBufferedOutput: true,
  });
}

/**
 * Smallest grid worth believing. Below this the element has not been laid out
 * yet; propagating it would resize the tmux pane to nonsense.
 */
const MIN_SYNCABLE_COLS = 10;
const MIN_SYNCABLE_ROWS = 2;

export function syncTerminalFrontendSize(terminalId: string, cols: number, rows: number) {
  const instance = instances.get(terminalId);
  if (!instance) {
    return;
  }

  const nextCols = Math.floor(cols);
  const nextRows = Math.floor(rows);

  // An element that is mid-mount or hidden measures as nothing, and clamping
  // that to a floor used to produce a plausible-looking 2x1 grid which was
  // then pushed to tmux as `refresh-client -C 2x1`. tmux reflows the pane and
  // its whole scrollback to two columns, and growing back does not undo it —
  // the pane is left full of mid-word wraps and duplicated fragments. No real
  // layout is this small, so treat it as "not measurable yet" and wait.
  if (
    !Number.isFinite(nextCols)
    || !Number.isFinite(nextRows)
    || nextCols < MIN_SYNCABLE_COLS
    || nextRows < MIN_SYNCABLE_ROWS
  ) {
    debugLog("terminal.frontend", "ignoring degenerate resize", {
      terminalId,
      cols,
      rows,
      currentCols: instance.xterm.cols,
      currentRows: instance.xterm.rows,
    });
    return;
  }

  // tmux panes are sized by tmux rather than by the viewport, so this is the
  // only place their grid is decided. Replicas need that size too, otherwise
  // they render the pane at a default grid that does not match its content.
  mirrorTerminalSize(terminalId, nextCols, nextRows);

  // Geometry decisions taken here are a common cause of a pane drawing wrong,
  // so they belong in the recording next to the bytes.
  if (instance.xterm.cols !== nextCols || instance.xterm.rows !== nextRows) {
    recordSessionEvent("frontend-resize", {
      terminalId,
      from: { cols: instance.xterm.cols, rows: instance.xterm.rows },
      to: { cols: nextCols, rows: nextRows },
      backendKind: getTerminalBackendKind(terminalId),
    });
  }
  if (
    !Number.isFinite(nextCols)
    || !Number.isFinite(nextRows)
    || (instance.xterm.cols === nextCols && instance.xterm.rows === nextRows)
  ) {
    return;
  }

  const mountPoint = instance.element.parentElement as HTMLElement | null;
  const dimensions = (instance.xterm as Terminal & {
    _core?: {
      _renderService?: {
        dimensions?: {
          css: {
            cell: {
              width: number;
              height: number;
            };
          };
        };
      };
    };
  })._core?._renderService?.dimensions;
  const viewportSize = mountPoint && mountPoint.id !== PARKING_ROOT_ID
    ? getTerminalMountContentSize(mountPoint)
    : null;
  const viewportWidth = viewportSize?.width ?? null;
  const viewportHeight = viewportSize?.height ?? null;
  const cellWidth = dimensions?.css.cell.width ?? null;
  const cellHeight = dimensions?.css.cell.height ?? null;
  const requiredWidth = cellWidth ? nextCols * cellWidth : null;
  const requiredHeight = cellHeight ? nextRows * cellHeight : null;
  const overflowX = viewportWidth !== null && requiredWidth !== null ? requiredWidth - viewportWidth : null;
  const overflowY = viewportHeight !== null && requiredHeight !== null ? requiredHeight - viewportHeight : null;

  debugLog("terminal.frontend", "resize", {
    terminalId,
    previousCols: instance.xterm.cols,
    previousRows: instance.xterm.rows,
    cols: nextCols,
    rows: nextRows,
    viewportWidth,
    viewportHeight,
    cellWidth,
    cellHeight,
    requiredWidth,
    requiredHeight,
    overflowX,
    overflowY,
  });
  if (overflowX !== null && overflowY !== null && (overflowX > 1 || overflowY > 1)) {
    debugLog("terminal.frontend", "grid exceeds viewport", {
      terminalId,
      cols: nextCols,
      rows: nextRows,
      viewportWidth,
      viewportHeight,
      requiredWidth,
      requiredHeight,
      overflowX,
      overflowY,
    });
  }
  markTerminalStatusResizeSuppression(terminalId, "frontend-grid-resize");
  instance.xterm.resize(nextCols, nextRows);
}

/** Smallest and largest a pinch can take the terminal's text on a phone. */
const MIN_PINCHED_FONT_SIZE = 5;
const MAX_PINCHED_FONT_SIZE = 40;

/**
 * Scale a fitted font size by how far the terminal has been pinched.
 *
 * Kept to half points: xterm re-measures and redraws its glyphs for every size,
 * and finer steps than that are not visible on the screen anyway.
 */
export function applyCompactTerminalZoom(fittedSize: number, zoom: number): number {
  if (!Number.isFinite(zoom) || zoom <= 0 || zoom === 1) {
    return fittedSize;
  }
  const zoomed = Math.round(fittedSize * zoom * 2) / 2;
  return Math.min(MAX_PINCHED_FONT_SIZE, Math.max(MIN_PINCHED_FONT_SIZE, zoomed));
}

/** Text smaller than this is not worth rendering on a phone. */
const MIN_READABLE_FONT_SIZE = 11;
/** How much of the font size a row occupies, including line height. */
const ROW_HEIGHT_RATIO = 1.2;

/**
 * Size the font for a narrow screen.
 *
 * A replica renders the column count the desktop is running, which on a phone
 * is far wider than the display. Reflowing is not an option — the desktop owns
 * the grid, and reflowing would disagree with what it shows — so this client
 * changes its own font size instead. Scaling the font rather than
 * CSS-transforming the element keeps xterm's geometry honest, so taps still
 * land on the cell the user aimed at.
 *
 * Two ways to lose:
 *
 * - `readable` keeps text legible and fills the height, letting long lines run
 *   off the side to be panned to. Better for reading output, which is what a
 *   phone is mostly for.
 * - `fit-width` shrinks until every column is on screen, however small.
 */
export function fitTerminalFontToViewport(terminalId: string) {
  const instance = instances.get(terminalId);
  if (!instance) {
    return;
  }

  const preferredSize = useFontStore.getState().fontSize;
  if (!isCompactViewport()) {
    if (instance.xterm.options.fontSize !== preferredSize) {
      instance.xterm.options.fontSize = preferredSize;
    }
    return;
  }

  const mount = instance.element.parentElement;
  const currentSize = instance.xterm.options.fontSize ?? preferredSize;
  const cell = getTerminalCellSize(terminalId);
  const cols = instance.xterm.cols;
  const rows = instance.xterm.rows;
  if (!mount || !cell || cell.width <= 0 || cols <= 0 || rows <= 0) {
    return;
  }

  const fit = useUiStore.getState().compactTerminalFit;
  let nextSize: number;

  if (fit === "fit-width") {
    // Cell width scales with font size, so one measurement gives the ratio.
    const widthPerFontUnit = cell.width / currentSize;
    const available = mount.clientWidth;
    if (available <= 0) {
      return;
    }
    nextSize = Math.max(4, Math.min(preferredSize, Math.floor(available / (cols * widthPerFontUnit))));
  } else {
    const available = mount.clientHeight;
    if (available <= 0) {
      return;
    }
    const heightFitted = Math.floor(available / (rows * ROW_HEIGHT_RATIO));
    nextSize = Math.max(MIN_READABLE_FONT_SIZE, Math.min(preferredSize, heightFitted));
  }

  // Pinched in or out on top of whichever fit was chosen.
  nextSize = applyCompactTerminalZoom(nextSize, useUiStore.getState().compactTerminalZoom);

  if (nextSize !== currentSize) {
    instance.xterm.options.fontSize = nextSize;
  }

  // xterm clips to its element, so columns that do not fit would simply be
  // unreachable. Widen the element to the whole grid and let the pane scroll
  // it instead -- in readable mode, or in either once pinched past the width.
  const widthPerFontUnit = cell.width / currentSize;
  const gridWidth = Math.ceil(cols * widthPerFontUnit * nextSize);
  const shouldOverflow = gridWidth > mount.clientWidth;
  instance.element.style.width = shouldOverflow ? `${gridWidth}px` : "";
  instance.element.style.flexShrink = shouldOverflow ? "0" : "";
}

export function getTerminalCellSize(terminalId: string): { width: number; height: number } | null {
  const instance = instances.get(terminalId);
  if (!instance) {
    return null;
  }

  const dimensions = (instance.xterm as Terminal & {
    _core?: {
      _renderService?: {
        dimensions?: {
          css: {
            cell: {
              width: number;
              height: number;
            };
          };
        };
      };
    };
  })._core?._renderService?.dimensions;

  const width = dimensions?.css.cell.width ?? 0;
  const height = dimensions?.css.cell.height ?? 0;
  if (width <= 0 || height <= 0) {
    return null;
  }

  return { width, height };
}

export function getTerminalViewportSize(terminalId: string): { width: number; height: number } | null {
  const instance = instances.get(terminalId);
  if (!instance) {
    return null;
  }

  const mountPoint = instance.element.parentElement as HTMLElement | null;
  if (!mountPoint || mountPoint.id === PARKING_ROOT_ID) {
    return null;
  }

  const content = getTerminalMountContentSize(mountPoint);
  // Room for the grid, so the scrollbar's strip is not part of it.
  const width = content.width - TERMINAL_SCROLLBAR_WIDTH_PX;
  const height = content.height;
  if (width <= 0 || height <= 0) {
    return null;
  }

  return { width, height };
}

export function captureTerminalScreenshot(terminalId: string): string | null {
  const instance = instances.get(terminalId);
  if (!instance) {
    return null;
  }

  return (
    (isParkedTerminalInstance(instance)
      ? null
      : captureCanvasScreenshot(instance.element, instance.lastWidth, instance.lastHeight))
    ?? renderTerminalBufferScreenshot(instance)
  );
}

export function captureTerminalVisualSnapshot(
  terminalId: string,
  options?: { includeScreenshot?: boolean }
): CapturedTerminalVisualSnapshot | null {
  const instance = instances.get(terminalId);
  if (!instance) {
    return null;
  }

  const snapshot = readTerminalVisualTextSnapshot(terminalId, instance);
  if (!options?.includeScreenshot) {
    return snapshot;
  }

  const imageDataUrl = captureTerminalScreenshot(terminalId);
  return imageDataUrl === null ? null : { ...snapshot, imageDataUrl };
}

export function sendSyntheticTerminalInput(terminalId: string, data: string) {
  pushKeyDebug(`terminal.synthetic-input:${terminalId}`, describeTerminalData(data));
  syntheticInputSuppressions.set(terminalId, {
    data,
    expiresAt: Date.now() + SYNTHETIC_INPUT_SUPPRESSION_MS,
  });
  reflectImmediateTabActivity(terminalId);

  // Synthetic control/meta chords bypass xterm's native key handling, so
  // mirror the default scroll-on-user-input behavior before writing to the PTY.
  instances.get(terminalId)?.xterm.scrollToBottom();

  // Control chords (Ctrl+C, Ctrl+R, ⌘⌫ …) reach the terminal through here
  // rather than through xterm's own key handling, so a replica has to relay
  // them just like ordinary typing — it cannot write to the PTY itself.
  if (isReplicaClient()) {
    performAction("terminalInput", terminalId, data);
    return;
  }

  const backendKind = useTerminalStore.getState().sessions[terminalId]?.backendKind ?? "local";
  if (backendKind === "tmux-pane") {
    sendInputToTmuxTerminal(terminalId, data).catch(() => {
      syntheticInputSuppressions.delete(terminalId);
    });
    return;
  }

  writeTerminal(terminalId, data).catch(() => {
    syntheticInputSuppressions.delete(terminalId);
  });
}

export function suppressTransientFocusSequences(terminalId: string) {
  focusSequenceSuppressions.set(terminalId, {
    expiresAt: Date.now() + FOCUS_SEQUENCE_SUPPRESSION_MS,
  });
}

export function ensureTerminalScreenshotTarget(terminalId: string, cwd?: string) {
  ensureTerminalBackend(terminalId, cwd);
}

/** Dispose an xterm instance and its PTY tracking when a terminal is truly closed. */
export function disposeTerminalInstance(terminalId: string) {
  const inst = instances.get(terminalId);
  if (inst) {
    cleanupWebGLState(inst.xterm);
    inst.xterm.dispose();
    instances.delete(terminalId);
  }
  createdPtys.delete(terminalId);
  disposeAttachWatchdog(terminalId);
  forgetMirroredTerminal(terminalId);
  disposeWriteBatch(terminalId);
  syntheticInputSuppressions.delete(terminalId);
  focusSequenceSuppressions.delete(terminalId);
  setTerminalPasteProgress(terminalId, null);
}

// ---------------------------------------------------------------------------

interface UseTerminalBridgeOptions {
  terminalId: string;
  cwd?: string;
}

export function useTerminalBridge({ terminalId, cwd }: UseTerminalBridgeOptions) {
  const xtermRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pendingFitRef = useRef<number>(0);

  useEffect(() => {
    const mountPoint = containerRef.current;
    if (!mountPoint) return;

    const inst = ensureTerminalBackend(terminalId, cwd);

    // Attach the persistent element to the current mount point.
    attachTerminalInstance(inst, mountPoint);

    xtermRef.current = inst.xterm;
    fitAddonRef.current = inst.fitAddon;
    searchAddonRef.current = inst.searchAddon;

    // Ensure remounted terminals always pick up the latest font settings. Without
    // this, hidden tabs can remount with stale metrics and render incorrectly.
    const currentFont = useFontStore.getState();
    inst.xterm.options.fontSize = currentFont.fontSize;
    inst.xterm.options.fontFamily = buildFontFamilyCSS(currentFont.fontFamily);
    inst.xterm.options.fontWeight = currentFont.fontWeight;
    inst.xterm.options.fontWeightBold = currentFont.fontWeightBold;
    inst.xterm.options.lineHeight = currentFont.lineHeight;
    inst.xterm.options.letterSpacing = currentFont.letterSpacing;

    const handleMiddleMouseDown = (event: MouseEvent) => {
      if (event.button !== 1 || !isOptionModifierPressed(event)) {
        return;
      }

      pushKeyDebug(`terminal.middle-mousedown:${terminalId}`, {
        button: event.button,
        buttons: event.buttons,
        target: event.target instanceof Element
          ? { tag: event.target.tagName, classes: event.target.className }
          : String(event.target),
      });

      // Prevent browser middle-click behaviors like autoscroll so the click
      // can behave like a terminal paste gesture.
      event.preventDefault();
      event.stopPropagation();
      void pasteClipboardIntoTerminal(terminalId, inst.xterm).catch((error) => {
        pushKeyDebug(`terminal.middle-paste-error:${terminalId}`, {
          message: error instanceof Error ? error.message : String(error),
        });
      });
    };

    const handlePaste = (event: ClipboardEvent) => {
      const backendKind = useTerminalStore.getState().sessions[terminalId]?.backendKind ?? "local";
      if (backendKind !== "tmux-pane") {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      const text = event.clipboardData?.getData("text/plain");
      if (text !== undefined) {
        if (!text) {
          return;
        }
        void pasteTextIntoTerminal(terminalId, inst.xterm, text).catch((error) => {
          pushKeyDebug(`terminal.paste-error:${terminalId}`, {
            message: error instanceof Error ? error.message : String(error),
          });
        });
        return;
      }

      pushKeyDebug(`terminal.paste-clipboard-fallback:${terminalId}`, {});
      void readClipboardText().then((clipboardText) => {
        if (!clipboardText) {
          pushKeyDebug(`terminal.paste-fallback-empty:${terminalId}`, {});
          return;
        }
        return pasteTextIntoTerminal(terminalId, inst.xterm, clipboardText);
      }).catch((error) => {
        pushKeyDebug(`terminal.paste-fallback-error:${terminalId}`, {
          message: error instanceof Error ? error.message : String(error),
        });
      });
    };

    let optionSelectionPending = false;

    const handleOptionSelectionMouseDown = (event: MouseEvent) => {
      if (event.button !== 0 || !isOptionModifierPressed(event)) {
        optionSelectionPending = false;
        return;
      }

      optionSelectionPending = true;
      pushKeyDebug(`terminal.option-selection-start:${terminalId}`, {
        detail: event.detail,
      });
    };

    const handleOptionSelectionMouseUp = (event: MouseEvent) => {
      if (event.button !== 0 || !optionSelectionPending) {
        return;
      }

      optionSelectionPending = false;
      window.setTimeout(() => {
        void copyTerminalSelectionToClipboard(terminalId, inst.xterm).catch((error) => {
          pushKeyDebug(`terminal.selection-copy-error:${terminalId}`, {
            message: error instanceof Error ? error.message : String(error),
          });
        });
      }, 0);
    };

    const handleOptionDoubleClick = (event: MouseEvent) => {
      if (event.button !== 0 || !isOptionModifierPressed(event)) {
        return;
      }

      pushKeyDebug(`terminal.option-double-click:${terminalId}`, {
        detail: event.detail,
      });
      window.setTimeout(() => {
        void copyTerminalSelectionToClipboard(terminalId, inst.xterm).catch((error) => {
          pushKeyDebug(`terminal.selection-copy-error:${terminalId}`, {
            message: error instanceof Error ? error.message : String(error),
          });
        });
      }, 0);
    };

    inst.element.addEventListener("mousedown", handleMiddleMouseDown, true);
    inst.element.addEventListener("paste", handlePaste, true);
    inst.element.addEventListener("mousedown", handleOptionSelectionMouseDown, true);
    inst.element.addEventListener("mouseup", handleOptionSelectionMouseUp, true);
    inst.element.addEventListener("dblclick", handleOptionDoubleClick, true);

    // Sync terminal theme on remount
    inst.xterm.options.theme = useColorSchemeStore.getState().getActiveScheme().terminal;

    // Defer fit() to the next animation frame so the browser has laid out the
    // container and fit() can measure accurate dimensions.  Without this, the
    // container may report 0/stale size right after appendChild, causing the
    // PTY to be created with wrong cols/rows — which leads to garbled output
    // whenever the running program uses cursor positioning (e.g. Claude Code).
    const rafId = requestAnimationFrame(() => {
      const i = instances.get(terminalId);
      if (!i) return;

      fitTerminalFontToViewport(terminalId);

      const backendKind = useTerminalStore.getState().sessions[terminalId]?.backendKind;
      if (shouldFitFrontendToViewport(backendKind)) {
        i.fitAddon.fit();
      } else if (i.xterm.rows > 0) {
        // tmux panes keep their grid size, but a pane coming back from the
        // parking lot can hold a stale rendered frame until the next output
        // arrives. Repaint from the buffer so the visible text is current.
        i.xterm.refresh(0, i.xterm.rows - 1);
      }
      // Only steal DOM focus if this terminal is the active one.
      // Without this guard, every pane calls focus() on mount and
      // the last-rendered pane wins — breaking focus restoration.
      if (useTerminalStore.getState().activeTerminalId === terminalId) {
        i.xterm.focus();
      }

      if (backendKind === "local" || backendKind === "tmux-transport") {
        syncBackendTerminalSize(terminalId, i.xterm.cols, i.xterm.rows);
      }
    });

    // Forward user input to PTY.
    const dataDisposable = inst.xterm.onData((data) => {
      getCurrentTerminalInputRouter()(terminalId, data);
    });

    // Handle resize
    const resizeDisposable = inst.xterm.onResize(({ cols, rows }) => {
      const backendKind = useTerminalStore.getState().sessions[terminalId]?.backendKind ?? "local";
      markTerminalStatusResizeSuppression(terminalId, "xterm-resize");
      if (backendKind === "local" || backendKind === "tmux-transport") {
        syncBackendTerminalSize(terminalId, cols, rows);
      }
    });

    // Sync all font properties from store whenever they change
    const unsubFont = useFontStore.subscribe((state) => {
      const i = instances.get(terminalId);
      if (i) {
        i.xterm.options.fontSize = state.fontSize;
        i.xterm.options.fontFamily = buildFontFamilyCSS(state.fontFamily);
        fitTerminalFontToViewport(terminalId);
        i.xterm.options.fontWeight = state.fontWeight;
        i.xterm.options.fontWeightBold = state.fontWeightBold;
        i.xterm.options.lineHeight = state.lineHeight;
        i.xterm.options.letterSpacing = state.letterSpacing;
        cancelAnimationFrame(pendingFitRef.current);
        pendingFitRef.current = requestAnimationFrame(() => {
          const backendKind = useTerminalStore.getState().sessions[terminalId]?.backendKind;
          if (shouldFitFrontendToViewport(backendKind)) {
            i.fitAddon.fit();
            return;
          }
          // tmux grids are sized by tmux, not fit(). A font change alters the
          // cell size, so the same grid no longer fits the mount — ask tmux
          // for a new client size or whole rows stay clipped below the fold.
          if (backendKind === "tmux-pane" && !syncTmuxWindowSizeFromPaneTerminal(terminalId)) {
            requestAnimationFrame(() => {
              syncTmuxWindowSizeFromPaneTerminal(terminalId);
            });
          }
          if (i.xterm.rows > 0) {
            i.xterm.refresh(0, i.xterm.rows - 1);
          }
        });
      }
    });

    // Sync terminal color scheme whenever the store changes
    const unsubScheme = useColorSchemeStore.subscribe((state) => {
      const i = instances.get(terminalId);
      if (i) {
        i.xterm.options.theme = state.getActiveScheme().terminal;
      }
    });

    return () => {
      cancelAnimationFrame(rafId);
      cancelAnimationFrame(pendingFitRef.current);
      unsubFont();
      unsubScheme();
      dataDisposable.dispose();
      resizeDisposable.dispose();

      xtermRef.current = null;
      fitAddonRef.current = null;
      searchAddonRef.current = null;

      inst.element.removeEventListener("mousedown", handleMiddleMouseDown, true);
      inst.element.removeEventListener("paste", handlePaste, true);
      inst.element.removeEventListener("mousedown", handleOptionSelectionMouseDown, true);
      inst.element.removeEventListener("mouseup", handleOptionSelectionMouseUp, true);
      inst.element.removeEventListener("dblclick", handleOptionDoubleClick, true);

      // Detach the element from the DOM but do NOT dispose the xterm.
      // It will be re-attached if the component remounts (layout change).
      parkTerminalInstance(inst, mountPoint.clientWidth, mountPoint.clientHeight);
    };
  }, [terminalId]); // cwd intentionally omitted — only used for initial PTY creation

  // Debounced fit — coalesces rapid resize events (from ResizeObserver during
  // window/split-pane drag) into a single fit() per animation frame.
  const fit = useCallback(() => {
    cancelAnimationFrame(pendingFitRef.current);
    pendingFitRef.current = requestAnimationFrame(() => {
      const backendKind = useTerminalStore.getState().sessions[terminalId]?.backendKind;
      if (!shouldFitFrontendToViewport(backendKind)) {
        return;
      }
      fitAddonRef.current?.fit();
    });
  }, [terminalId]);

  return { containerRef, xtermRef, fitAddonRef, searchAddonRef, fit };
}
