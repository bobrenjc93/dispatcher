import { describe, expect, it } from "vitest";
import { Terminal } from "@xterm/xterm";
import { applyModernCharacterWidths } from "../terminalUnicode";

// The real terminal, not a stand-in: what is being tested is which cell a
// character lands in.
function makeTerminal(modern: boolean): Terminal {
  const terminal = new Terminal({ cols: 40, rows: 4, allowProposedApi: true });
  if (modern) {
    applyModernCharacterWidths(terminal);
  }
  return terminal;
}

/** The column the character written straight after `text` lands in. */
async function columnAfter(terminal: Terminal, text: string): Promise<number> {
  await new Promise<void>((resolve) => terminal.write(`\u001b[2J\u001b[H${text}|`, resolve));
  const line = terminal.buffer.active.getLine(0);
  for (let x = 0; x < terminal.cols; x += 1) {
    if (line?.getCell(x)?.getChars() === "|") {
      return x;
    }
  }
  return -1;
}

describe("applyModernCharacterWidths", () => {
  it("gives an emoji the two columns the program drawing it counted", async () => {
    const terminal = makeTerminal(true);

    // The three from a Codex hook line that drew over the text after them.
    expect(await columnAfter(terminal, "\u{1F9EC}")).toBe(2);
    expect(await columnAfter(terminal, "\u{1F4DA}")).toBe(2);
    expect(await columnAfter(terminal, "\u{1F4A1}")).toBe(2);
    // And the ones agents print most.
    expect(await columnAfter(terminal, "✅")).toBe(2);
    expect(await columnAfter(terminal, "❌")).toBe(2);
    expect(await columnAfter(terminal, "\u{1F680}")).toBe(2);
  });

  it("keeps the text after an emoji where the program put it", async () => {
    const terminal = makeTerminal(true);

    await new Promise<void>((resolve) => terminal.write("\u{1F9EC} Moduler", resolve));
    const line = terminal.buffer.active.getLine(0);

    // Columns 0 and 1 are the emoji, 2 is the space, and the word starts at 3.
    expect(line?.getCell(0)?.getWidth()).toBe(2);
    expect(line?.getCell(2)?.getChars()).toBe(" ");
    expect(line?.getCell(3)?.getChars()).toBe("M");
  });

  it("leaves ordinary text, box drawing and CJK as they were", async () => {
    const terminal = makeTerminal(true);

    expect(await columnAfter(terminal, "a")).toBe(1);
    expect(await columnAfter(terminal, "└")).toBe(1);
    expect(await columnAfter(terminal, "•")).toBe(1);
    expect(await columnAfter(terminal, "中")).toBe(2);
  });

  it("is what makes the difference: untouched, xterm gives an emoji one column", async () => {
    const terminal = makeTerminal(false);

    expect(await columnAfter(terminal, "\u{1F9EC}")).toBe(1);
  });
});
