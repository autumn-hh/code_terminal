import { renderedRowMovement } from './terminalProgramScroll.js';

export interface SelectionRow {
  text: string;
  wrapped: boolean;
  // String offsets indexed by terminal column (wide glyphs occupy two cells).
  offsets: number[];
}

export class SelectionRows {
  private readonly rows = new Map<number, SelectionRow>();
  first = 0;
  last: number;

  constructor(private frame: SelectionRow[], public offset: number, readonly cols: number) {
    this.last = frame.length - 1;
    this.saveFrame();
  }

  private saveFrame() {
    for (let i = this.first; i <= this.last; i++) this.rows.set(this.offset + i, this.frame[i]);
  }

  advance(next: SelectionRow[], direction: number) {
    if (!next.length || next.length !== this.frame.length) return false;
    const before = this.frame.map(row => row.text), after = next.map(row => row.text);
    const shift = renderedRowMovement(before, after);
    if (!shift || Math.sign(shift) !== direction) return false;
    // Exclude fixed headers and prompts, and only join a contiguous overlap.
    let first = 0, last = after.length - 1;
    while (first <= last && before[first] === after[first]) first++;
    while (last >= first && before[last] === after[last]) last--;
    const begin = Math.max(first, first - shift), end = Math.min(last, last - shift);
    if (end <= begin) return false;
    for (let i = begin; i <= end; i++) {
      if (after[i] !== before[i + shift]) return false;
    }
    this.offset += shift;
    this.frame = next;
    this.first = first;
    this.last = last;
    this.saveFrame();
    return true;
  }

  text(start: number, end: number, newline: string) {
    const first = Math.floor(start / this.cols), last = Math.floor((end - 1) / this.cols);
    const parts: string[] = [];
    for (let i = first; i <= last; i++) {
      const row = this.rows.get(i);
      if (!row) return null;
      if (i > first && !row.wrapped) parts.push(newline);
      const left = i === first ? start - first * this.cols : 0;
      const right = i === last ? end - last * this.cols : this.cols;
      parts.push(row.text.slice(row.offsets[left], row.offsets[right]));
    }
    return parts.join('');
  }
}
