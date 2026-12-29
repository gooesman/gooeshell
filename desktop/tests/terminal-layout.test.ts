import test from 'node:test';
import assert from 'node:assert/strict';
import { detachPane, leaves, mergePage, movePage, resizePane, syncTabs, type Pane } from '../src/renderer/terminal-layout';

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
