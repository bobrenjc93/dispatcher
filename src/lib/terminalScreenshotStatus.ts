import type { ProgramState, ProgramStatusSummary } from "./programStatus";

export interface TerminalScreenshotStatusInput {
  /** At least one terminal in the tab has ever produced user input or output. */
  hasDetectedActivity: boolean;
  /**
   * The user can see this tab right now: it is the open one *and* Dispatcher
   * is the app in front of them. A watched tab counts as acknowledged.
   *
   * Not the same as being the open tab. This used to be passed exactly that,
   * so the tab left open while its user worked in another app was treated as
   * read for as long as they were gone: it finished, went straight to brown,
   * and never asked for anyone -- no border, no bounce, no chime -- which is
   * the one tab most likely to be the one they were waiting on.
   */
  isWatched: boolean;
  /** The latest visual/timestamp sample showed real progress for this tab. */
  changed: boolean;
  /** Tmux focus/resize redraws may visually change without meaning agent progress. */
  ignoreVisualChange?: boolean;
  now: number;
  /** Most recent accepted progress time: visual change, terminal output, or user input. */
  effectiveChangedAt: number;
  /** Last time the user focused this tab after the current output generation existed. */
  acknowledgedTime: number;
  /**
   * Last time the tab produced anything at all, decoration included.
   *
   * Distinct from `effectiveChangedAt`, which only counts progress worth
   * looking at. A spinner is not progress, but it is proof the thing is still
   * running -- and a tab that is still running has not "possibly finished".
   */
  lastLivenessAt?: number;
  /**
   * When this run started watching, or 0 if that is not known.
   *
   * Acknowledgement lives in memory, so a reload resets it to zero for every
   * tab. A tab whose last output is days old then reads as "changed, and quiet
   * ever since" -- the exact shape of a finish -- and claims attention the
   * moment the monitor starts. Four tabs did that together twenty seconds
   * after one reload, none of which had run anything since the day before.
   *
   * Attention means this run watched a tab stop working. A change from before
   * it was watching was not witnessed and cannot be news.
   */
  watchingSince?: number;
  /**
   * Whether the tab has produced anything since the user last typed into it.
   *
   * Input counts as progress, which is right for keeping a tab green while you
   * work in it and wrong as grounds for interrupting you: with nothing but
   * your own keystroke to go on, a tab bounced at its user twenty-four seconds
   * after they typed into it, about the thing they had just typed.
   */
  hasOutputSinceUserInput?: boolean;
  wasNeedsAttention: boolean;
  wasPossiblyDone: boolean;
  wasLongInactive: boolean;
  inactivityMs: number;
  longInactivityMs: number;
}

export interface TerminalScreenshotStatusState {
  hasAcknowledgedCurrentOutput: boolean;
  /** The time from which "no accepted progress" is measured. */
  idleStartedAt: number;
  /** The time at which a stable green tab first becomes stale. */
  staleStartedAt: number;
  /** The time at which stale output became acknowledged brown, if it has. */
  brownStartedAt: number | null;
  isNeedsAttention: boolean;
  isPossiblyDone: boolean;
  isLongInactive: boolean;
  changedForStatus: boolean;
  shouldKeepAttentionUntilFocus: boolean;
  shouldKeepBrownUntilInput: boolean;
  shouldKeepLongInactiveUntilInput: boolean;
  nextNeedsAttention: boolean;
  nextPossiblyDone: boolean;
  nextLongInactive: boolean;
}

/**
 * Whether a tab is in front of its user: the open tab, in an app that is
 * itself in front.
 *
 * Either half alone is not watching. A background tab is not on screen, and
 * the open tab of an app sitting behind another one is not being read.
 */
export function isTabWatched(args: { isActiveTab: boolean; appFocused: boolean }): boolean {
  return args.isActiveTab && args.appFocused;
}

export function resolveTerminalScreenshotStatus(
  input: TerminalScreenshotStatusInput
): TerminalScreenshotStatusState {
  /*
   * Status dot state machine
   * ------------------------
   * Green:
   *   The tab is still within the inactivity window, or we just saw accepted
   *   progress. In product terms this means "the agent appears to be working."
   *
   * Green with attention border (needs attention):
   *   The tab was green, then became stale while nobody was watching it -- in
   *   the background, or open behind another app -- and the user has not
   *   acknowledged the current output generation yet.
   *
   * Brown (possibly done):
   *   The stale output has been acknowledged. The common path is "background tab
   *   needs attention, user focuses it, no real progress or user input follows."
   *   Focusing must not restart the stale timer; otherwise an attention tab waits a
   *   second full inactivity window before becoming brown.
   *
   * Gray (long inactive):
   *   The tab was brown, then remained unchanged for the long-inactivity window.
   *   Unacknowledged background work should keep needing attention instead of silently
   *   aging into gray, because gray means "you already looked at this stale
   *   output and it has been stale for a long time."
   */
  const changedForStatus = input.changed && !input.ignoreVisualChange;
  const isStable = input.hasDetectedActivity && !changedForStatus;
  const idleStartedAt = input.effectiveChangedAt;
  const staleStartedAt = input.effectiveChangedAt + input.inactivityMs;
  // Still making noise, even if none of it is worth reading. Going stale here
  // is what turned a working agent brown: its output was all decoration, the
  // progress clock stopped, and "no progress for a while" was read as "done".
  const aliveRecently =
    (input.lastLivenessAt ?? 0) > 0
    && input.now < (input.lastLivenessAt ?? 0) + input.inactivityMs;
  const hasReachedStaleThreshold = isStable && input.now >= staleStartedAt && !aliveRecently;
  // Older than this run's attention to it. Counted as already seen rather
  // than merely barred from attention: barring it alone would leave a tab
  // idle since yesterday sitting green, claiming to be at work. Seen-and-
  // stale is what it is, and it ages on to grey from there, which is where
  // the reload found it.
  const changePredatesWatching =
    (input.watchingSince ?? 0) > 0 && input.effectiveChangedAt < (input.watchingSince ?? 0);
  const hasAcknowledgedCurrentOutput =
    input.hasDetectedActivity &&
    (input.isWatched
      || input.acknowledgedTime >= input.effectiveChangedAt
      || changePredatesWatching);
  const acknowledgedCurrentOutputAt =
    input.acknowledgedTime >= input.effectiveChangedAt
      ? input.acknowledgedTime
      : 0;
  const brownStartedAt =
    hasReachedStaleThreshold && hasAcknowledgedCurrentOutput
      ? Math.max(staleStartedAt, acknowledgedCurrentOutputAt || staleStartedAt)
      : null;
  const isNeedsAttention =
    hasReachedStaleThreshold &&
    !input.isWatched &&
    !hasAcknowledgedCurrentOutput &&
    // Nothing has happened that the user did not do themselves.
    (input.hasOutputSinceUserInput ?? true);
  const isLongInactive =
    brownStartedAt !== null &&
    input.now - brownStartedAt >= input.longInactivityMs;
  const isPossiblyDone =
    hasReachedStaleThreshold &&
    !isNeedsAttention &&
    hasAcknowledgedCurrentOutput &&
    !isLongInactive;
  const shouldKeepAttentionUntilFocus =
    isStable && input.wasNeedsAttention && !hasAcknowledgedCurrentOutput;
  const shouldKeepBrownUntilInput = isStable && input.wasPossiblyDone;
  const shouldKeepLongInactiveUntilInput = isStable && input.wasLongInactive;
  const shouldRevertToGreen = changedForStatus && !shouldKeepAttentionUntilFocus;
  const nextNeedsAttention = shouldKeepAttentionUntilFocus
    ? true
    : shouldRevertToGreen
      ? false
      : shouldKeepBrownUntilInput || shouldKeepLongInactiveUntilInput
        ? false
        : (isNeedsAttention && !isLongInactive);
  const nextPossiblyDone = shouldKeepLongInactiveUntilInput
    ? false
    : shouldKeepAttentionUntilFocus
      ? false
      : shouldRevertToGreen
        ? false
        : shouldKeepBrownUntilInput
          ? !isLongInactive
          : isPossiblyDone;
  const nextLongInactive = shouldKeepLongInactiveUntilInput
    ? true
    : nextNeedsAttention
      ? false
      : isLongInactive;

  return {
    hasAcknowledgedCurrentOutput,
    idleStartedAt,
    staleStartedAt,
    brownStartedAt,
    isNeedsAttention,
    isPossiblyDone,
    isLongInactive,
    changedForStatus,
    shouldKeepAttentionUntilFocus,
    shouldKeepBrownUntilInput,
    shouldKeepLongInactiveUntilInput,
    nextNeedsAttention,
    nextPossiblyDone,
    nextLongInactive,
  };
}

/**
 * What a tab's programs say about themselves, as one status.
 *
 * Present only for a tab whose program speaks the Program Status Protocol
 * (programStatus.ts). Where it is, it is the tab's status: the dot stops being
 * a guess from how quiet the tab has gone.
 */
export interface TabProgramStatus {
  state: ProgramState;
  /** With `blocked`: permission, question or auth. */
  kind?: string;
  app?: string;
  message?: string;
  /** When the tab entered this state. */
  since: number;
  /**
   * When one of its programs last stopped to tell its user something --
   * finished, failed, or blocked on them -- or 0 if none has while this run of
   * the app was listening.
   */
  newsAt: number;
}

const RESTING_URGENCY: Record<ProgramState, number> = {
  blocked: 4,
  error: 3,
  done: 2,
  idle: 1,
  working: 0,
};

function mostPressing(statuses: readonly ProgramStatusSummary[]): ProgramStatusSummary {
  return statuses.reduce((chosen, status) =>
    RESTING_URGENCY[status.state] > RESTING_URGENCY[chosen.state]
    || (RESTING_URGENCY[status.state] === RESTING_URGENCY[chosen.state] && status.since > chosen.since)
      ? status
      : chosen
  );
}

/**
 * One status for a tab from the programs in its panes.
 *
 * Something its user has not seen outranks something still working: in a
 * split tab where one agent has finished and another is busy, the finished
 * one is what the dot is for. Once that has been looked at, the tab is as
 * busy as its busiest pane.
 */
export function resolveTabProgramStatus(args: {
  statuses: readonly ProgramStatusSummary[];
  acknowledgedTime: number;
}): TabProgramStatus | null {
  if (args.statuses.length === 0) {
    return null;
  }
  const resting = args.statuses.filter((status) => status.state !== "working");
  const unseen = resting.filter((status) => status.newsAt > args.acknowledgedTime);
  if (unseen.length > 0) {
    return {
      ...mostPressing(unseen),
      newsAt: Math.max(...unseen.map((status) => status.newsAt)),
    };
  }
  const working = args.statuses.filter((status) => status.state === "working");
  if (working.length > 0) {
    return { ...mostPressing(working), newsAt: 0 };
  }
  return {
    ...mostPressing(resting),
    newsAt: Math.max(...resting.map((status) => status.newsAt)),
  };
}

/**
 * How long a program may claim to be working without the tab producing a
 * single byte before the claim is set aside.
 *
 * A program that is killed never gets to say it stopped, and its last word
 * would keep the tab green for good. Every agent that reports itself also
 * animates while it works -- a spinner, a timer -- so minutes of total
 * silence under a "working" report means the report has outlived its
 * program. Past this the tab goes back to being judged by its silence, which
 * will have it ask for its user: something did go wrong.
 */
export const PROGRAM_WORKING_SILENCE_LIMIT_MS = 5 * 60_000;

export function hasWorkingReportGoneSilent(args: {
  now: number;
  /** When the tab entered `working`. */
  since: number;
  /** When the tab last produced anything at all. */
  lastHeardAt: number;
}): boolean {
  return args.now - Math.max(args.since, args.lastHeardAt) > PROGRAM_WORKING_SILENCE_LIMIT_MS;
}

/**
 * Put what the tab's programs say in place of what its silence suggests.
 *
 * The state machine below judges a tab by when it last changed and how long
 * ago that was. A program that reports itself answers the question directly,
 * so its answer is expressed here in the same terms and the machine is left
 * alone:
 *
 *   working  -- changed this instant, so never stale: green however quiet a
 *               long tool call or a long think makes the tab.
 *   done, blocked, error
 *            -- stopped at the moment it said so, with no waiting period.
 *               Unseen, that is "needs attention" at once rather than a
 *               threshold later; seen, it is brown at once.
 *   idle     -- at rest with nothing to announce: brown, and never a reason
 *               to ask for anyone. An earlier `done` nobody has looked at
 *               still stands -- going idle afterwards does not withdraw it.
 *
 * Output and keystrokes stop counting either way. A finished agent repainting
 * its frame is not back at work, and a prompt being typed into is not
 * progress; the program says when it starts again.
 */
export function applyProgramStatus(
  input: TerminalScreenshotStatusInput,
  program: TabProgramStatus | null
): TerminalScreenshotStatusInput {
  if (program === null) {
    return input;
  }
  if (program.state === "working") {
    return {
      ...input,
      hasDetectedActivity: true,
      changed: true,
      ignoreVisualChange: false,
      effectiveChangedAt: input.now,
      lastLivenessAt: input.now,
    };
  }

  const hasNews = program.newsAt > 0;
  const restedAt = hasNews ? program.newsAt : program.since;
  const isUnseenNews = hasNews && !input.isWatched && input.acknowledgedTime < restedAt;
  return {
    ...input,
    hasDetectedActivity: true,
    changed: false,
    ignoreVisualChange: false,
    effectiveChangedAt: restedAt,
    // Nothing to announce counts as already seen.
    acknowledgedTime: hasNews
      ? input.acknowledgedTime
      : Math.max(input.acknowledgedTime, restedAt),
    lastLivenessAt: 0,
    inactivityMs: 0,
    // The program said so; this is not the user's own keystroke echoing.
    hasOutputSinceUserInput: true,
    // "Stay brown until something changes" guards a guess against flapping.
    // News the user has not seen is not a guess, and a turn can start and
    // finish between two looks at the tab -- which would otherwise leave it
    // brown from the turn before.
    wasPossiblyDone: isUnseenNews ? false : input.wasPossiblyDone,
    wasLongInactive: isUnseenNews ? false : input.wasLongInactive,
  };
}
