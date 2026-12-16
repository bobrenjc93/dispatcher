import type { Terminal } from "@xterm/xterm";
import { Unicode11Addon } from "@xterm/addon-unicode11";

/** The width table a terminal is switched to; see `applyModernCharacterWidths`. */
export const TERMINAL_UNICODE_VERSION = "11";

/**
 * Have a terminal measure characters the way the programs drawing in it do.
 *
 * Left alone, xterm.js measures by Unicode 6, from 2010, which knows no emoji
 * as a wide character. It gives each one a single cell and then draws it across
 * two, over whatever comes next -- "🧬 Moduler" shows as "🧬Moduler" -- and
 * everything after it on the line sits one column left of where the program
 * put it. A program that redraws only the cells it changed then writes its
 * updates into the wrong ones.
 *
 * Programs lay their screens out counting an emoji as two columns. Unicode 11
 * is the newest table xterm.js ships that does the same.
 */
export function applyModernCharacterWidths(xterm: Terminal) {
  xterm.loadAddon(new Unicode11Addon());
  xterm.unicode.activeVersion = TERMINAL_UNICODE_VERSION;
}
