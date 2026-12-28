import type { IBuffer, IBufferLine } from '@xterm/xterm';

export interface TerminalHit {
  row: number; column: number; endRow: number; endColumn: number;
  before: string; text: string; after: string;
}
export interface TerminalSearchTarget {
  buffer: () => IBuffer;
  show: (hit: TerminalHit) => void;
}

// JavaScript offsets count UTF-16 code units. xterm selections count terminal cells.
function columnAt(line: IBufferLine, offset: number, end: boolean) {
  for (let col = 0; col < line.length; col++) {
    const cell = line.getCell(col);
    if (!cell?.getWidth()) continue;
    offset -= cell.getChars().length || 1;
    if (offset < 0) return col + (end ? cell.getWidth() : 0);
  }
  return line.length;
}

export async function searchScrollback(buffer: IBuffer, query: string, limit: number, signal?: AbortSignal): Promise<TerminalHit[]> {
  const needle = query.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
  if (!needle || signal?.aborted) return [];
  const lines: string[] = [], starts: number[] = [];
  const length = buffer.length;
  let offset = 0, sliceStart = performance.now();
  for (let row = 0; row < length; row++) {
    const line = buffer.getLine(row);
    if (!line) return [];
    const next = buffer.getLine(row + 1);
    let text = line.translateToString(!next?.isWrapped);
    // A double-width character can wrap with one unused cell at the right edge.
    const tail = next?.isWrapped ? line.getCell(line.length - 1) : undefined;
    if (tail?.getWidth() === 1 && tail.getCode() === 0 && next?.getCell(0)?.getWidth() === 2) {
      text = text.slice(0, -1);
    }
    if (next && !next.isWrapped) text += '\n';
    starts.push(offset);
    lines.push(text);
    offset += text.length;
    if (row % 128 === 127 && performance.now() - sliceStart >= 5) {
      await new Promise(resolve => setTimeout(resolve, 0));
      if (signal?.aborted) return [];
      sliceStart = performance.now();
    }
  }
  const output = lines.join('');
  const pattern = new RegExp(needle.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&'), 'giu');
  const hits: TerminalHit[] = [];
  let row = 0;
  for (let match; hits.length < limit && (match = pattern.exec(output));) {
    while (starts[row + 1] <= match.index) row++;
    let endRow = row;
    while (starts[endRow + 1] < pattern.lastIndex) endRow++;
    const first = buffer.getLine(row), last = buffer.getLine(endRow);
    if (!first || !last) break;
    hits.push({
      row, column: columnAt(first, match.index - starts[row], false),
      endRow, endColumn: columnAt(last, pattern.lastIndex - 1 - starts[endRow], true),
      before: output.slice(Math.max(0, match.index - 48), match.index).split('\n').at(-1)!,
      text: match[0], after: output.slice(pattern.lastIndex, pattern.lastIndex + 64).split('\n')[0],
    });
  }
  return hits;
}
