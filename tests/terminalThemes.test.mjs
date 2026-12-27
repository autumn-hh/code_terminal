import assert from "node:assert/strict";
import test from "node:test";
import {
  getTerminalChrome,
  normalizeTerminalFontWeight,
  defaultTerminalFontFamily,
  getTerminalFontFamily,
  getXtermTheme,
  getTerminalPalette,
  normalizeTerminalAppearance,
  terminalThemePresets,
} from "../.test-dist/terminalThemes.js";

test("terminal font choices preserve fallback and validate stored weights", () => {
  assert.equal(getTerminalFontFamily("  等距字体 SC "), '"等距字体 SC", ' + defaultTerminalFontFamily);
  for (const name of ["", "a,b", 'font"', "x".repeat(81)]) assert.equal(getTerminalFontFamily(name), defaultTerminalFontFamily);
  assert.equal(normalizeTerminalFontWeight("600"), 600);
  for (const value of [null, "", "NaN", "999"]) assert.equal(normalizeTerminalFontWeight(value), 400);
});

test("Christmas chrome and ANSI colors stay in sync after restoring settings", () => {
  const saved = { preset: "christmas", background: "#091f20", fontSize: 17, lineHeight: 1.5 };
  const restored = normalizeTerminalAppearance(JSON.parse(JSON.stringify(saved)));
  assert.equal(restored.preset, "christmas");
  assert.equal(restored.fontSize, 17);
  assert.equal(restored.lineHeight, 1.5);
  const terminal = getXtermTheme(restored);
  const chrome = getTerminalChrome(restored);
  assert.equal(restored.background, "#300c13");
  assert.equal(terminal.background, restored.background);
  assert.equal(chrome.sidebar, "#671322");
  assert.equal(chrome.background, terminal.background);
  assert.equal(chrome.accent, terminal.cursor);
  assert.equal(terminal.red, "#ff8088");
  assert.equal(terminal.green, "#75d9a2");
});

test("new workspaces use daylight and saved dark workspaces stay dark", () => {
  for (const preset of ["daylight", "workbench"]) {
    const appearance = normalizeTerminalAppearance(preset === "daylight" ? undefined : { preset });
    assert.equal(appearance.preset, preset);
    const chrome = getTerminalChrome(appearance);
    const terminal = getXtermTheme(appearance);
    assert.equal(chrome.background, terminal.background);
    assert.equal(chrome.accent, terminal.cursor);
    assert.notEqual(chrome.sidebar, chrome.background);
  }
});

test("stored built-in themes adopt the current palette", () => {
  const appearance = normalizeTerminalAppearance({
    preset: "daylight",
    fontSize: 15,
    lineHeight: 1.52,
    background: "#f8fafc",
    foreground: "#1f2933",
    cursor: "#1769aa",
  });

  assert.deepEqual(appearance, {
    preset: "daylight",
    fontSize: 15,
    lineHeight: 1.52,
    background: terminalThemePresets.daylight.background,
    foreground: terminalThemePresets.daylight.foreground,
    cursor: terminalThemePresets.daylight.cursor,
  });
});

test("custom themes keep valid saved colors", () => {
  const appearance = normalizeTerminalAppearance({
    preset: "custom",
    fontSize: 16,
    lineHeight: 1.4,
    background: "#101820",
    foreground: "#e8edf2",
    cursor: "#ff7a45",
  });

  assert.equal(appearance.background, "#101820");
  assert.equal(appearance.foreground, "#e8edf2");
  assert.equal(appearance.cursor, "#ff7a45");
});

test("built-in palettes ignore stale appearance colors", () => {
  const palette = getTerminalPalette({
    preset: "workbench",
    fontSize: 14,
    lineHeight: 1.34,
    background: "#000000",
    foreground: "#ffffff",
    cursor: "#00ff00",
  });

  assert.equal(palette.background, terminalThemePresets.workbench.background);
  assert.equal(palette.foreground, terminalThemePresets.workbench.foreground);
  assert.equal(palette.cursor, terminalThemePresets.workbench.cursor);
});
