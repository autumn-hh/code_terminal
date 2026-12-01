import assert from "node:assert/strict";
import test from "node:test";
import xterm from "@xterm/xterm";
import { takeTerminalOutputBatch } from "../.test-dist/terminalOutputBatch.js";

test("short output stays in one write batch", () => {
  const queue = ["short output"];
  assert.equal(takeTerminalOutputBatch(queue), "short output");
  assert.deepEqual(queue, []);
});

test("long output combines four 4096-byte chunks per xterm write", () => {
  const queue = ["a".repeat(4096), "b".repeat(4096), "c".repeat(4096), "d".repeat(4096), "e"];
  assert.equal(takeTerminalOutputBatch(queue).length, 16384);
  assert.equal(queue.length, 1);
  assert.equal(takeTerminalOutputBatch(queue), "e");
  assert.deepEqual(queue, []);
});

test("an oversized queue item still makes progress", () => {
  const queue = ["x".repeat(20000), "tail"];
  assert.equal(takeTerminalOutputBatch(queue).length, 20000);
  assert.deepEqual(queue, ["tail"]);
});

test("size boundaries run in queue order between batches of adjacent text", () => {
  const sizes = [];
  const queue = [
    () => sizes.push(80), "first", " segment",
    () => sizes.push(48), () => sizes.push(64), "second", " segment",
    () => sizes.push(32),
  ];
  assert.equal(takeTerminalOutputBatch(queue), "first segment");
  assert.deepEqual(sizes, [80]);
  assert.equal(takeTerminalOutputBatch(queue), "second segment");
  assert.deepEqual(sizes, [80, 48, 64]);
  assert.equal(takeTerminalOutputBatch(queue), "");
  assert.deepEqual(sizes, [80, 48, 64, 32]);
  assert.deepEqual(queue, []);
});

test("a redraw recorded at 80 columns survives replay on a 32-column terminal", async (t) => {
  const filename = "test_execution_lifecycle.py";
  const frame = filename + " (+29 -0)\r\n258 +def test_replay():";
  // The producer moves up one physical row to repaint its two-line diff.
  const redraw = "\r\x1b[1A\x1b[J" + frame;

  async function replay(recordedWidth) {
    const terminal = new xterm.Terminal({ cols: 32, rows: 8, allowProposedApi: true });
    t.after(() => terminal.dispose());
    const queue = [
      () => terminal.resize(recordedWidth, 8), frame, redraw,
      () => terminal.resize(32, 8), "\r\nlive output",
    ];
    while (queue.length) {
      const batch = takeTerminalOutputBatch(queue);
      if (batch) await new Promise(done => terminal.write(batch, done));
    }
    assert.equal(terminal.cols, 32);
    const buffer = terminal.buffer.active;
    return Array.from({ length: buffer.length }, (_, index) =>
      buffer.getLine(index).translateToString(true)).join("\n");
  }

  const narrowReplay = await replay(32);
  assert.equal(narrowReplay.split(filename).length - 1, 2);
  const restored = await replay(80);
  assert.equal(restored.split(filename).length - 1, 1);
  assert.match(restored, /258 \+def test_replay\(\):\nlive output/);
});
