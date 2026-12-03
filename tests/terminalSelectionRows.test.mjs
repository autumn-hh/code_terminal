import test from 'node:test';
import assert from 'node:assert/strict';
import { SelectionRows } from '../.test-dist/terminalSelectionRows.js';

const cols = 16;
const row = text => ({ text, wrapped: false, offsets: Array.from({length: cols + 1}, (_, i) => i) });
const frame = n => ['header', ...Array.from({length: 6}, (_, i) => 'line ' + (n + i)), 'footer'].map(row);

test('extends across pages and reverses without repeating lines or capturing fixed chrome', () => {
  const rows = new SelectionRows(frame(0), 0, cols);
  for (let n = 1; n <= 12; n++) assert.ok(rows.advance(frame(n), 1));
  assert.ok(rows.advance(frame(11), -1));
  assert.equal(rows.text(cols + 2, 17 * cols + 7, '\n'),
    ['ne 0', ...Array.from({length: 16}, (_, i) => 'line ' + (i+1))].join('\n'));
  assert.equal(rows.first, 1);
  assert.equal(rows.last, 6);
});

test('unrelated redraws, unchanged screens and reverse movement cannot extend a forward selection', () => {
  const rows = new SelectionRows(frame(5), 0, cols);
  for (const next of [frame(100), frame(5), frame(4), []]) assert.equal(rows.advance(next, 1), false);
  assert.equal(rows.offset, 0);
  assert.equal(rows.text(cols, cols + 6, '\n'), 'line 5');
});

test('uses terminal column offsets for wide glyphs and joins soft wraps', () => {
  const rows = new SelectionRows([
    {text:'a中😀b', wrapped:false, offsets:[0,1,2,2,4,4,5]},
    {text:'next', wrapped:true, offsets:[0,1,2,3,4,4,4]},
  ], 0, 6);
  assert.equal(rows.text(1, 8, '\r\n'), '中😀bne');
});
