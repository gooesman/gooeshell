import test from 'node:test';
import assert from 'node:assert/strict';
import { detachPane, leaves, mergePage, movePage, movePane, resizePane, syncTabs, type Pane } from '../src/renderer/terminal-layout';

const pair: Pane = { axis: 'x', first: 'a', second: 'b', ratio: 0.37 };
const nested: Pane = { axis: 'y', first: pair, second: 'c', ratio: 0.6 };

test('dragging a grouped tab before or after another tab moves the whole page', () => {
  const pages = ['home', pair, 'c', 'd'];
  assert.deepEqual(movePage(pages, 'b', 'home', false), [pair, 'home', 'c', 'd']);
  assert.deepEqual(movePage(pages, 'a', 'd', true), ['home', 'c', 'd', pair]);
  assert.deepEqual(movePage(pages, 'd', 'b', false), ['home', 'd', pair, 'c']);
  assert.equal(movePage(pages, 'a', 'c', false), pages);
  assert.equal(movePage(pages, 'home', 'b', false), pages);
});

test('menu merges keep the current tab order regardless of which tab opened the menu', () => {
  const pages = movePage(['b', 'a', 'home'], 'a', 'b', false);
  for (const axis of ['x', 'y'] as const) {
    const expected: Pane[] = [{ ...pair, axis, ratio: 0.5 }, 'home'];
    assert.deepEqual(mergePage(pages, 'a', 'b', axis), expected);
    assert.deepEqual(mergePage(pages, 'b', 'a', axis), expected);
  }
  assert.deepEqual(mergePage([pair, 'c'], 'b', 'c', 'y'), [{ ...nested, ratio: 0.5 }]);
  assert.deepEqual(mergePage(pages, 'a', 'b', 'right'), [{ ...pair, first: 'b', second: 'a', ratio: 0.5 }, 'home']);
});

test('dropping tabs on each edge nests splits at the chosen leaf without losing any terminal', () => {
  const pages = ['a', 'b', 'c', 'd', 'home'];
  const horizontal = mergePage(pages, 'b', 'a', 'right');
  const vertical = mergePage(horizontal, 'c', 'b', 'top');
  const three = { axis: 'x', first: 'a', second: { axis: 'y', first: 'c', second: 'b', ratio: 0.5 }, ratio: 0.5 };
  assert.deepEqual(vertical, [three, 'd', 'home']);
  assert.deepEqual(mergePage(vertical, 'c', 'd', 'left'), [{ axis: 'x', first: three, second: 'd', ratio: 0.5 }, 'home']);
  const bottom = mergePage(vertical, 'd', 'a', 'bottom');
  assert.deepEqual(bottom.flatMap(leaves), ['a', 'd', 'c', 'b', 'home']);
  assert.deepEqual(pages, ['a', 'b', 'c', 'd', 'home']);
});

test('pane drags can change axis or swap slots without resetting an existing divider', () => {
  const pages = [nested, 'home'];
  assert.equal(movePane(pages, 'b', 'a', 'right'), pages);
  assert.deepEqual(movePane(pages, 'a', 'b', 'right'), [{ ...nested, first: { ...pair, first: 'b', second: 'a' } }, 'home']);
  assert.deepEqual(movePane(pages, 'c', 'a', 'center'), [{ ...nested, first: { ...pair, first: 'c' }, second: 'a' }, 'home']);
  assert.deepEqual(movePane([pair], 'b', 'a', 'top'), [{ axis: 'y', first: 'b', second: 'a', ratio: 0.5 }]);
});

test('moving panes between branches and to the outer edge keeps all other panes and pages', () => {
  const stack = { axis: 'y', first: 'b', second: 'c', ratio: 0.5 } as const;
  const leftLarge = movePane([nested, 'home'], 'c', 'b', 'bottom');
  assert.deepEqual(leftLarge, [{ ...pair, second: stack }, 'home']);
  assert.equal(movePane(leftLarge, 'a', 'a', 'left', true), leftLarge);
  const row = movePane(leftLarge, 'c', 'b', 'right');
  const topLarge = movePane(row, 'a', 'a', 'top', true);
  const bottom = { ...stack, axis: 'x' } as const;
  assert.deepEqual(topLarge, [{ axis: 'y', first: 'a', second: bottom, ratio: 0.5 }, 'home']);
  const four = mergePage([...topLarge, 'd'], 'd', 'a', 'left');
  const shifted = movePane(four, 'd', 'c', 'bottom');
  assert.deepEqual(shifted, [{ axis: 'y', first: 'a', second: { ...bottom, second: { ...stack, first: 'c', second: 'd' } }, ratio: 0.5 }, 'home']);
  assert.deepEqual(movePane(shifted, 'd', 'a', 'left', true), [{ ...pair, first: 'd', second: topLarge[0], ratio: 0.5 }, 'home']);
  assert.deepEqual(four.flatMap(leaves), ['d', 'a', 'b', 'c', 'home']);
});

test('pane drags ignore stale, cross-page, self and unsplit targets', () => {
  const pages = [nested, 'home'];
  for (const [source, target] of [['b', 'b'], ['a', 'home'], ['gone', 'a'], ['a', 'gone']]) {
    assert.equal(movePane(pages, source, target, 'left'), pages);
    assert.equal(movePane(pages, source, target, 'center'), pages);
  }
  assert.equal(movePane(pages, 'home', 'home', 'top', true), pages);
});

test('closing or detaching collapses only the affected branch and keeps sibling split ratios', () => {
  const pages = ['home', nested, 'd'];
  assert.deepEqual(detachPane(pages, 'b'), ['home', { ...nested, first: 'a' }, 'b', 'd']);
  assert.deepEqual(detachPane(pages, 'c'), ['home', pair, 'c', 'd']);
  assert.deepEqual(syncTabs(pages, ['a', 'b', 'd', 'e']), [pair, 'd', 'e']);
  assert.deepEqual(syncTabs(pages, ['b', 'e']), ['b', 'e']);
  assert.deepEqual(syncTabs(pages, []), []);
  assert.equal(syncTabs(pages, pages.flatMap(leaves)), pages);
  assert.equal(detachPane(pages, 'd'), pages);
});

test('resize distinguishes nested dividers sharing their first leaf and ignores invalid ratios', () => {
  const pages = [nested, 'home'];
  assert.deepEqual(resizePane(pages, 'a', 'c', 0.75), [{ ...nested, ratio: 0.75 }, 'home']);
  assert.deepEqual(resizePane(pages, 'a', 'b', 0.25), [{ ...nested, first: { ...pair, ratio: 0.25 } }, 'home']);
  for (const ratio of [0, 1, NaN, -0.5, Infinity, 0.37]) assert.equal(resizePane(pages, 'a', 'b', ratio), pages);
  assert.equal(resizePane(pages, 'b', 'c', 0.72), pages);
});

test('a stale drop or a drop onto the same page is a no-op', () => {
  const pages = [nested, 'home'];
  for (const [source, target] of [['b', 'b'], ['a', 'c'], ['gone', 'a'], ['a', 'gone']]) {
    assert.equal(movePage(pages, source, target, true), pages);
    assert.equal(mergePage(pages, source, target, 'right'), pages);
  }
  assert.equal(detachPane(pages, 'gone'), pages);
});
