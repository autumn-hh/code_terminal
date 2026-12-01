export const terminalOutputChunkSize = 4096;
export const terminalOutputBatchSize = 16384;

/** Take a bounded batch from the output queue so long streams cross fewer xterm write boundaries. */
export function takeTerminalOutputBatch(queue: (string | (() => void))[], maxChars = terminalOutputBatchSize) {
  if (queue.length === 0 || maxChars <= 0) return "";

  // Geometry changes must wait for the previous xterm.write callback.
  while (typeof queue[0] === "function") (queue.shift() as () => void)();
  if (!queue.length) return "";

  let length = 0;
  let count = 0;
  while (count < queue.length) {
    const part = queue[count];
    if (typeof part !== "string" || length + part.length > maxChars) break;
    length += part.length;
    count += 1;
  }

  // A single oversized item must still make progress.
  if (count === 0) count = 1;
  return queue.splice(0, count).join("");
}
