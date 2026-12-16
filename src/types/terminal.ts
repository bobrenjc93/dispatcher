export type TerminalBackendKind =
  | "local"
  | "tmux-transport"
  | "tmux-window"
  | "tmux-pane";

export interface TerminalSession {
  id: string;
  title: string;
  notes: string;
  cwd?: string;
  hasDetectedActivity: boolean;
  lastUserInputAt: number;
  lastOutputAt: number;
  /**
   * Last time this terminal produced anything at all, decoration included.
   *
   * `lastOutputAt` is rolled back when a capture shows the bytes only
   * repainted the frame, which is what stops a spinner turning a tab green.
   * That rollback also made the tab look idle, so a working agent aged into
   * "possibly done". Being alive and having something new to show are
   * different claims and need different clocks.
   */
  lastLivenessAt?: number;
  isNeedsAttention: boolean;
  isPossiblyDone: boolean;
  isLongInactive: boolean;
  isRecentlyFocused: boolean;
  isPinnedGreen?: boolean;
  /**
   * Hold this tab quiet until this moment, reading as though it were working.
   *
   * A timed Pin Green. A tab that has just finished is the noisiest thing in
   * the sidebar and the least in need of attention when you already know it is
   * done — but unlike a pin, this ends on its own and cannot be forgotten.
   */
  snoozedUntil?: number;
  isPinnedGray?: boolean;
  /**
   * Play a sound when this tab goes quiet. Shown as "Notify on Inactivity";
   * the stored name is left alone so existing settings survive.
   */
  notifyOnInaction?: boolean;
  /**
   * Bounce the dock icon when this tab starts needing attention. Shown as
   * "Bounce on Inactivity"; the stored name is left alone so existing settings
   * survive.
   */
  bounceOnAttention?: boolean;
  /**
   * Send a push notification to subscribed phones when this tab goes quiet.
   *
   * Separate from the chime and the dock bounce rather than implied by them.
   * Those two reach someone sitting at the machine; this one reaches a phone
   * anywhere, so the set of tabs worth doing it for is genuinely different —
   * plenty deserve a noise on the desktop and none of your attention when you
   * are out.
   */
  pushOnInaction?: boolean;
  /**
   * How long this tab must sit unchanged before it counts as inactive, in
   * milliseconds. Unset means the app-wide default.
   *
   * Per tab because the right answer is a property of the work, not of the
   * user: a tab running a build is expected to be silent for minutes, while
   * one driving an agent going quiet for twenty seconds means it is waiting.
   * One global number makes one of those two noisy with false alarms.
   */
  inactivityThresholdMs?: number;
  /**
   * How much of the screen, in percent, output has to change to count as this
   * tab at work. Unset means the built-in rule. Set, output under it neither
   * counts nor keeps the tab green, so "below 5% for a minute" is exactly
   * what makes it inactive.
   */
  inactivityChangePercent?: number;
  backendKind: TerminalBackendKind;
  restoredFromBackendKind?: TerminalBackendKind;
  tmuxControlSessionId?: string;
  /**
   * Durable identity for the tmux server/session that owns this projection.
   * tmux window and pane IDs are only unique inside one server lifetime and
   * are routinely recycled (for example, several unrelated servers can all
   * have an `@1`). Keep this when a projection becomes a disconnected
   * placeholder so a later `tmux -CC attach` cannot adopt the wrong tab.
   */
  tmuxConnectionKey?: string;
  tmuxWindowId?: string;
  tmuxPaneId?: string;
  /**
   * The shell command that makes this tab's connection again: how the server
   * was reached, with an attach on the end. Worked out while the connection
   * is up and kept on the tab, so that after this machine restarts -- when
   * the connection is gone and the tab is all that is left -- there is
   * something to run. See tmuxReconnect.
   */
  tmuxReconnectCommand?: string;
  /**
   * A shell opened out of sight to run a reconnect command in. Saved only so
   * that one left behind when the app quits mid-attempt can be recognised and
   * closed at the next start, instead of coming back as a stray tab.
   */
  isTmuxReconnectTab?: boolean;
}
