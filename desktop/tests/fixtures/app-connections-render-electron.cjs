const { app, BrowserWindow } = require('electron');
const fs = require('node:fs/promises');
const assert = require('node:assert/strict');
const { chooseTheme } = require('./renderer-theme.cjs');
const { configureApplicationMenu } = require('../../dist-main/main/application-menu.js');
const url = process.env.GOOESHELL_APP_CONNECTIONS_URL;
const report = process.env.GOOESHELL_APP_CONNECTIONS_REPORT;
if (!url || new URL(url).hostname !== '127.0.0.1' || !report || !process.env.GOOESHELL_APP_CONNECTIONS_DATA) throw new Error('An isolated loopback fixture and data directory are required');
app.setPath('userData', process.env.GOOESHELL_APP_CONNECTIONS_DATA);
app.commandLine.appendSwitch('force-device-scale-factor', '1');
const result = { checks: {}, errors: [], visuals: {} };
let window, phase = 'startup', mainNavigations = 0, pageLoads = 0;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const evaluate = script => window.webContents.executeJavaScript(script);
async function until(predicate, label) {
  const end = Date.now() + 10_000;
  while (!(await predicate())) { if (Date.now() > end) throw new Error('Timed out: ' + label); await delay(25); }
}
async function click(label) {
  const expression = `(() => [...document.querySelectorAll('button')].find(button => !button.disabled && button.getClientRects().length > 0 && (button.getAttribute('aria-label') === ${JSON.stringify(label)} || button.title === ${JSON.stringify(label)} || button.textContent.trim() === ${JSON.stringify(label)})))()`;
  await until(() => evaluate(`Boolean(${expression})`), label); await evaluate(`${expression}.click()`); await delay(30);
}
async function fill(selector, text) {
  await evaluate(`(() => { const input = document.querySelector(${JSON.stringify(selector)}); input.focus(); input.select(); })()`);
  await until(() => evaluate(`(() => { const input = document.querySelector(${JSON.stringify(selector)}); return input.selectionStart === 0 && input.selectionEnd === input.value.length; })()`), 'input selection');
  await window.webContents.insertText(text); await delay(30);
}
async function choose(selector, value) {
  await evaluate(`(() => { const select = document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, ${JSON.stringify(value)}); select.dispatchEvent(new Event('change', { bubbles: true })); })()`); await delay(30);
}
async function mouse(selector, button = 'left') {
  await evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'nearest' })`);
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const point = await evaluate(`(() => { const target = document.querySelector(${JSON.stringify(selector)}), bounds = target.getBoundingClientRect(); const x = Math.round(bounds.x + bounds.width / 2), y = Math.round(bounds.y + bounds.height / 2), hit = document.elementFromPoint(x, y); return { x, y, visible: bounds.width > 0 && bounds.height > 0 && (target === hit || target.contains(hit)), hit: hit?.outerHTML?.slice(0, 300) }; })()`);
  assert.equal(point.visible, true, 'mouse target must be visible and unobstructed: ' + selector + ' ' + JSON.stringify(point));
  window.webContents.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y });
  window.webContents.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button, clickCount: 1 });
  window.webContents.sendInputEvent({ type: 'mouseUp', x: point.x, y: point.y, button, clickCount: 1 });
  await delay(35);
}
const pointAt = (selector, x = .5, y = .5) => evaluate(`(() => {
  const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
  return { x: Math.round(box.left + box.width * ${x}), y: Math.round(box.top + box.height * ${y}) };
})()`);
async function drag(selector, to, cancel = false) {
  const from = await pointAt(selector);
  window.webContents.sendInputEvent({ type: 'mouseMove', ...from });
  window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...from });
  for (const fraction of [.15, .5, 1]) {
    const x = Math.round(from.x + fraction * (to.x - from.x)), y = Math.round(from.y + fraction * (to.y - from.y));
    window.webContents.sendInputEvent({ type: 'mouseMove', button: 'left', modifiers: ['leftbuttondown'], x, y });
    await delay(25);
  }
  if (cancel) {
    await until(() => evaluate(`Boolean(document.querySelector('.pane-drop'))`), 'pane drop preview');
    for (const type of ['keyDown', 'keyUp']) window.webContents.sendInputEvent({ type, keyCode: 'Escape' });
  }
  window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...to });
  await delay(60);
}
async function context(selector, menu = '.connection-context-menu') {
  await mouse(selector, 'right');
  await until(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(menu)}))`), 'native context menu');
}
async function menuClick(label, menu = '.connection-context-menu') {
  const selector = `${menu} button[data-native-click]`;
  await evaluate(`(() => { for (const button of document.querySelectorAll(${JSON.stringify(menu + ' button')})) { delete button.dataset.nativeClick; if (button.textContent.trim() === ${JSON.stringify(label)}) button.dataset.nativeClick = 'true'; } })()`);
  await mouse(selector);
}
async function openAdvanced() {
  await until(() => evaluate(`Boolean(document.querySelector('.connection-advanced-toggle'))`), 'connection advanced options');
  if (await evaluate(`document.querySelector('.connection-advanced-toggle').getAttribute('aria-expanded') !== 'true'`)) await mouse('.connection-advanced-toggle');
  await until(() => evaluate(`document.querySelector('.connection-advanced-toggle').getAttribute('aria-expanded') === 'true'`), 'advanced options expanded');
}
async function sidebarMenu() {
  await context('.host');
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('.connection-context-menu [role="menuitem"]')].map(item => item.textContent.trim())`), ['新建终端', '连接设置…']);
}
async function sidebarSettings() {
  await sidebarMenu();
  await menuClick('连接设置…');
}
const connectCount = () => evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'connect').length`);
const historySelector = '[aria-label="最近连接"] .recent-connection';
const activeSession = () => evaluate(`document.querySelector('[data-terminal-session][data-active="true"]')?.dataset.terminalSession || ''`);
const tabSerials = () => evaluate(`[...document.querySelectorAll('.terminal-tab .tab-serial')].map(node => node.innerText.trim())`);
async function checkWorkspaceIdentity() {
  const layout = await evaluate(`(() => {
    const identity = document.querySelector('.workspace-identity');
    const baseline = selector => {
      const marker = document.createElement('i');
      marker.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline';
      identity.querySelector(selector).prepend(marker);
      const y = marker.getBoundingClientRect().bottom;
      marker.remove();
      return y;
    };
    const controls = [...document.querySelectorAll('.terminal-tab, .tabbar > .icon-button')].map(node => {
      const box = node.getBoundingClientRect();
      const css = getComputedStyle(node);
      return { height: box.height, center: box.top + box.height / 2, fill: css.backgroundColor, border: css.borderColor };
    });
    return { title: baseline('.workspace-title'), address: baseline('.breadcrumb'), controls };
  })()`);
  assert.ok(layout.title > 0 && Math.abs(layout.title - layout.address) < 1, 'terminal name and address must share a text baseline');
  assert.equal(layout.controls.length, 3);
  for (const control of layout.controls) {
    assert.equal(control.height, 32);
    assert.equal(control.center, layout.controls[0].center);
  }
  assert.notEqual(layout.controls[0].border, 'rgba(0, 0, 0, 0)', 'inactive tab has a subtle outline');
  assert.equal(layout.controls[1].border, 'rgba(0, 0, 0, 0)', 'active tab has a flat fill');
  assert.notEqual(layout.controls[2].fill, 'rgba(0, 0, 0, 0)', 'new tab button has a persistent background');
  assert.notEqual(layout.controls[0].fill, layout.controls[1].fill, 'selected tab stands apart from its neighbor');
  result.checks.workspaceIdentity = true;
}
async function checkTerminalPanes(first, second, third) {
  const tab = id => `[data-workspace-tab="${id}"]`;
  const pane = id => `[data-terminal-session="${id}"]`;
  const bounds = id => evaluate(`document.querySelector('${pane(id)}').getBoundingClientRect().toJSON()`);
  const before = await workspaceSnapshot();
  const tabOrder = () => evaluate(`[...document.querySelectorAll('.terminal-tab')].map(tab => tab.dataset.workspaceTab)`);
  const [firstTab, secondTab, thirdTab] = await tabOrder();
  // Earlier settings and connection notifications can cover the lower pane.
  await evaluate(`document.querySelectorAll('.toast button[title="关闭提示"]').forEach(button => button.click())`);
  await until(() => evaluate(`!document.querySelector('.toast')`), 'clear previous notifications');
  phase = 'reorder three same-name terminals by dragging the last before the first';
  await drag(tab(thirdTab), await pointAt(tab(firstTab), .15));
  assert.deepEqual(await tabOrder(), [thirdTab, firstTab, secondTab]);
  assert.deepEqual(await tabSerials(), ['3', '1', '2'], 'dragging a tab preserves its terminal number');
  result.checks.tabDragReorder = true;

  phase = 'flat tab colors follow the interface theme';
  for (const [id, color] of [[firstTab, '橙色'], [secondTab, '紫色']]) {
    await context(tab(id)); await mouse(`.tab-colors button[aria-label="${color}"]`);
  }
  await mouse(tab(secondTab));
  const fills = [];
  for (const theme of ['light', 'dark']) {
    await evaluate(`document.documentElement.dataset.theme = '${theme}'`);
    await picture(theme + '-colored-tabs');
    const tabs = await evaluate(`[...document.querySelectorAll('.terminal-tab[data-tab-color]')].map(tab => {
      const css = getComputedStyle(tab);
      return { fill: css.backgroundColor, shadow: css.boxShadow, border: css.borderColor, width: css.borderWidth };
    })`);
    assert.equal(tabs.length, 2);
    assert.notEqual(tabs[0].fill, tabs[1].fill);
    for (const css of tabs) assert.equal(css.shadow, 'none');
    assert.equal(tabs[0].width, '1px');
    assert.notEqual(tabs[0].border, 'rgba(0, 0, 0, 0)');
    assert.equal(tabs[1].border, 'rgba(0, 0, 0, 0)');
    fills.push(tabs.map(css => css.fill));
  }
  assert.notDeepEqual(fills[0], fills[1]);
  result.checks.flatTabColors = true;

  phase = 'merge right, then merge below the right terminal';
  await mouse(tab(firstTab));
  await evaluate(`window.fixturePaneTerms = window.__appConnectionTerminals.filter(term => term.element?.isConnected);
    window.fixturePaneInput = [];
    window.fixturePaneObservers = window.fixturePaneTerms.map(term => term.onData(data => window.fixturePaneInput.push([term.element.closest('[data-terminal-session]').dataset.terminalSession, data]))); true`);
  await drag(tab(secondTab), await pointAt(pane(first), .85));
  assert.equal(await activeSession(), second);
  assert.equal((await tabOrder()).length, 2);
  assert.deepEqual(await evaluate(`['${pane(first)}', '${pane(second)}'].map(selector =>
    getComputedStyle(document.querySelector(selector + ' .pane-header')).backgroundColor)`), fills[1],
    'split headers match inactive and active tab colors');
  await drag(tab(thirdTab), await pointAt(pane(second), .5, .85));
  assert.equal(await activeSession(), third);
  assert.equal((await tabOrder()).length, 1);
  const paneSerials = () => evaluate(`['${pane(first)}', '${pane(second)}', '${pane(third)}'].map(selector =>
    document.querySelector(selector + ' .pane-header .tab-serial').innerText.trim())`);
  assert.deepEqual(await paneSerials(), ['1', '2', '3']);
  const [left, upper, lower] = await Promise.all([first, second, third].map(bounds));
  assert.ok(left.width > 100 && upper.width > 100 && upper.height > 80 && lower.height > 80);
  assert.ok(left.right <= upper.left && Math.abs(upper.left - lower.left) <= 1);
  assert.ok(upper.bottom <= lower.top && Math.abs(left.bottom - lower.bottom) <= 1);
  await picture('dark-nested-panes');
  result.checks.nestedTabMerge = true;

  phase = 'resize nested panes and type into independent xterms';
  const gridSize = id => evaluate(`(() => {
    const term = window.fixturePaneTerms.find(term => term.element.closest('${pane(id)}'));
    return { cols: term.cols, rows: term.rows };
  })()`);
  const beforeResize = await gridSize(second);
  for (const [orientation, dx, dy] of [['vertical', 70, 0], ['horizontal', 0, -50]]) {
    const divider = `.pane-divider[role="separator"][aria-orientation="${orientation}"]`;
    const point = await pointAt(divider);
    await drag(divider, { x: point.x + dx, y: point.y + dy });
  }
  assert.ok((await bounds(first)).width > left.width + 40);
  assert.ok((await bounds(third)).height > lower.height + 25);
  await until(async () => {
    const grid = await gridSize(second);
    return grid.cols < beforeResize.cols && grid.rows < beforeResize.rows;
  }, 'unfocused upper-right terminal fits both resized dimensions');
  for (const id of [first, second, third]) {
    await mouse(pane(id) + ' .xterm-screen');
    assert.equal(await activeSession(), id);
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
  }
  await until(() => evaluate('window.fixturePaneInput.length >= 3'), 'all three pane keystrokes');
  assert.deepEqual(await evaluate('window.fixturePaneInput'), [first, second, third].map(id => [id, '\r']));
  await evaluate('window.fixturePaneObservers.forEach(observer => observer.dispose())');
  result.checks.paneResizeAndInput = true;

  phase = 'cancel a pane drag and swap differently sized panes by their headers';
  const hasKeyboard = id => evaluate(`document.activeElement === document.querySelector('${pane(id)} .xterm-helper-textarea')`);
  const header = id => pane(id) + ' .pane-header';
  const original = await Promise.all([first, second, third].map(bounds));
  await drag(header(first), await pointAt(pane(second)), true);
  assert.equal(await evaluate(`Boolean(document.querySelector('.pane-drop'))`), false);
  assert.deepEqual(await Promise.all([first, second, third].map(bounds)), original);
  await drag(header(first), await pointAt(pane(second)));
  assert.deepEqual(await Promise.all([second, first, third].map(bounds)), original);
  assert.deepEqual(await paneSerials(), ['1', '2', '3'], 'swapping panes preserves each terminal number');
  assert.ok(await hasKeyboard(first), 'dragged terminal receives the keyboard');
  await drag(header(second), await pointAt(header(first)));
  assert.deepEqual(await Promise.all([first, second, third].map(bounds)), original);
  result.checks.paneSwapAndCancel = true;

  phase = 'move the full-height pane to the right of the stacked pair';
  const rightEdge = await pointAt('.terminal-region', 1, .75);
  await drag(header(first), { ...rightEdge, x: rightEdge.x - 5 });
  const [rightTall, upperLeft, lowerLeft] = await Promise.all([first, second, third].map(bounds));
  assert.ok(upperLeft.bottom <= lowerLeft.top && upperLeft.left === lowerLeft.left && upperLeft.right === lowerLeft.right);
  assert.ok(upperLeft.right <= rightTall.left && upperLeft.top === rightTall.top && lowerLeft.bottom === rightTall.bottom);
  assert.ok(await hasKeyboard(first), 'full-height right pane retains keyboard focus');
  await picture('dark-right-tall-panes');

  phase = 'move headers between nested branches and the outer edge of the workspace';
  await drag(header(third), await pointAt(pane(second), .85));
  const top = await pointAt('.terminal-region', .25, 0);
  await drag(header(first), { ...top, y: top.y + 5 });
  const [wide, bottomLeft, bottomRight] = await Promise.all([first, second, third].map(bounds));
  assert.ok(wide.bottom <= bottomLeft.top && bottomLeft.top === bottomRight.top);
  assert.ok(wide.left === bottomLeft.left && wide.right === bottomRight.right && bottomLeft.right <= bottomRight.left);
  await picture('dark-top-wide-panes');
  phase = 'move the full-width pane below the side-by-side pair';
  const bottomEdge = await pointAt('.terminal-region', .75, 1);
  await drag(header(first), { ...bottomEdge, y: bottomEdge.y - 5 });
  const [bottomWide, upperA, upperB] = await Promise.all([first, second, third].map(bounds));
  assert.ok(upperA.right <= upperB.left && upperA.top === upperB.top && upperA.bottom === upperB.bottom);
  assert.ok(upperA.bottom <= bottomWide.top && upperA.left === bottomWide.left && upperB.right === bottomWide.right);
  assert.ok(await hasKeyboard(first), 'full-width bottom pane retains keyboard focus');
  await picture('dark-bottom-wide-panes');

  phase = 'restore the full-height left pane by dragging between branches';
  await drag(header(first), await pointAt(pane(second), .15));
  await drag(header(third), await pointAt(pane(second), .5, .85));
  const [tall, topRight, lowerRight] = await Promise.all([first, second, third].map(bounds));
  assert.ok(tall.right <= topRight.left && topRight.left === lowerRight.left);
  assert.ok(tall.top === topRight.top && tall.bottom === lowerRight.bottom && topRight.bottom <= lowerRight.top);
  assert.deepEqual(await tabOrder(), [thirdTab]);
  assert.ok(await hasKeyboard(third), 'moved terminal retains keyboard focus');
  result.checks.paneDragLayouts = true;

  phase = 'detach one terminal and close another without replacing the original xterm';
  await mouse(pane(third) + ' button[title="移到独立标签页"]');
  assert.equal((await tabOrder()).length, 2);
  assert.ok(await hasKeyboard(third), 'detached pane retains keyboard focus');
  assert.equal(await evaluate('window.fixturePaneTerms.length === 3 && window.fixturePaneTerms.every(term => term.element?.isConnected)'), true);
  const after = await workspaceSnapshot();
  assert.equal(after.connects, before.connects);
  assert.equal(after.disconnects, before.disconnects);
  assert.ok(after.buffers.some(text => text.includes('SOURCE_SCROLLBACK_MUST_SURVIVE')));
  if (await activeSession() === third) await mouse('.terminal-tab:not(.active)');
  await mouse(pane(second) + ' button[title="关闭此终端"]');
  await until(async () => await activeSession() === first && await evaluate(`!document.querySelector('${pane(second)}')`), 'surviving pane takes over');
  assert.equal(await evaluate(`document.querySelector('${pane(first)} .xterm') === window.fixtureTerminalNode && !document.querySelector('.pane-divider')`), true);
  assert.equal((await workspaceSnapshot()).disconnects, before.disconnects + 1);
  assert.equal(await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'disconnect').at(-1).sessionId`), second);
  result.checks.paneDetachAndClose = true;

  phase = 'menu merges keep tab order from either tab, then ungroup';
  for (const [source, session] of [[thirdTab, third], [firstTab, first]]) {
    for (const direction of ['左右分屏', '上下分屏']) {
      assert.deepEqual(await tabOrder(), [firstTab, thirdTab]);
      await context(tab(source)); await menuClick('合并标签页…');
      await until(() => evaluate(`document.querySelectorAll('.merge-targets .merge-target').length === 1`), 'one eligible target');
      await menuClick(direction, '.merge-targets'); await noDialog();
      assert.deepEqual(await tabOrder(), [source]);
      const [a, b] = await Promise.all([first, third].map(bounds));
      assert.ok(direction === '左右分屏' ? a.right <= b.left : a.bottom <= b.top);
      assert.ok(await hasKeyboard(session), 'menu merge restores keyboard focus');
      await mouse('.terminal-tab button[title="拆分为独立标签页"]');
      assert.deepEqual(await tabOrder(), [firstTab, thirdTab]);
      assert.ok(await hasKeyboard(session), 'ungroup restores keyboard focus');
    }
  }
  assert.equal(await activeSession(), first);
  assert.equal(await evaluate(`document.querySelector('${pane(first)} .xterm') === window.fixtureTerminalNode`), true);
  const separate = await workspaceSnapshot();
  assert.equal(separate.connects, before.connects);
  assert.equal(separate.disconnects, before.disconnects + 1);
  assert.ok(separate.buffers.some(text => text.includes('SOURCE_SCROLLBACK_MUST_SURVIVE')));
  result.checks.menuMergeAndUngroup = true;
}
async function shortcut(keyCode) {
  window.focus(); window.webContents.focus();
  await until(() => window.isFocused(), 'native shortcut fixture focus');
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers: ['control', 'shift'] });
  window.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers: ['control', 'shift'] });
  await delay(35);
}
const noDialog = () => until(() => evaluate('!document.querySelector("[role=dialog]")'), 'dialog closed');
async function workspaceSnapshot() {
  return evaluate(`(async () => ({
    boot: window.fixtureBootMarker,
    tabs: [...document.querySelectorAll('.terminal-tab')].map(tab => tab.textContent),
    sessions: [...document.querySelectorAll('[data-terminal-session]')].map(node => node.dataset.terminalSession),
    active: document.querySelector('[data-terminal-session][data-active="true"]')?.dataset.terminalSession || '',
    buffers: (window.__appConnectionTerminals || []).filter(term => term.element?.isConnected).map(term => Array.from({ length: term.buffer.normal.length }, (_, index) => term.buffer.normal.getLine(index)?.translateToString(true) || '').join('\\n')),
    connects: window.appConnectionsFixture.calls.filter(call => call.method === 'connect').length,
    disconnects: window.appConnectionsFixture.calls.filter(call => call.method === 'disconnect').length,
    history: (await window.appConnectionsFixture.state()).history
  }))()`);
}
async function assertRefreshShortcutPreservesWorkspace(label) {
  await evaluate(`window.fixtureRefreshNodes = [...document.querySelectorAll('.terminal-tab, .xterm')]`);
  const before = await workspaceSnapshot(), navigations = mainNavigations, loads = pageLoads;
  await shortcut('R'); await delay(250);
  assert.equal(mainNavigations, navigations, label + ': must not start renderer navigation');
  assert.equal(pageLoads, loads, label + ': must not reload the page');
  assert.deepEqual(await workspaceSnapshot(), before, label + ': workspace, buffers and connection history must survive');
  assert.equal(await evaluate(`window.fixtureRefreshNodes.length === document.querySelectorAll('.terminal-tab, .xterm').length && window.fixtureRefreshNodes.every((node, index) => node === document.querySelectorAll('.terminal-tab, .xterm')[index])`), true, label + ': retain every original tab and terminal instance');
}
async function picture(label) {
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  window.webContents.invalidate();
  await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
  const image = await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
  await fs.writeFile(report + '.' + label + '.png', image.toPNG());
  result.visuals[label] = { width: image.getSize().width, height: image.getSize().height, theme: await evaluate('document.documentElement.dataset.theme') };
}
async function run() {
  await app.whenReady();
  configureApplicationMenu();
  window = new BrowserWindow({ show: false, width: 1280, height: 860, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false } });
  window.webContents.on('did-start-navigation', (_event, _url, _inPlace, mainFrame) => { if (mainFrame) mainNavigations++; });
  window.webContents.on('did-finish-load', () => { pageLoads++; });
  window.webContents.on('console-message', (...args) => { const details = args[0], message = typeof args[2] === 'string' ? args[2] : details.message, level = typeof args[1] === 'number' ? args[1] : details.level; if (level >= 3 || level === 'error') result.errors.push(message); });
  window.webContents.on('render-process-gone', (_event, detail) => result.errors.push(JSON.stringify(detail)));
  await window.loadURL(url);
  // Menu accelerators only run for a focused native window; a hidden fixture
  // would miss the production Ctrl+Shift+R reload even with the default menu.
  window.show(); window.focus(); window.webContents.focus();
  await until(() => window.isFocused(), 'focused App window');
  await evaluate(`window.fixtureBootMarker = crypto.randomUUID()`);
  await until(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(historySelector)})) && Boolean(document.querySelector("#connection-group-development .host"))`), 'App history and grouped sidebar');
  assert.equal(await evaluate(`document.getElementById('file-manager').hidden`), true);
  assert.equal(await evaluate(`document.getElementById('command-library-dock').hidden`), true);
  assert.equal(await connectCount(), 0);
  assert.equal(await evaluate(`document.querySelectorAll('.terminal-tab').length`), 1);
  assert.match(await evaluate(`document.querySelector('.terminal-tab.active').textContent`), /新标签页/);
  assert.equal(await evaluate(`document.querySelectorAll('.saved-connection').length`), 0);
  assert.equal(await evaluate(`document.querySelectorAll('.host .host-icon').length`), 0);
  assert.equal(await evaluate(`document.querySelectorAll('.connection-group-toggle svg').length`), 2);
  assert.equal(await evaluate(`[...document.querySelectorAll('#server-sidebar button')].some(button => [button.title, button.getAttribute('aria-label'), button.textContent.trim()].some(label => label === '设置' || label === '打开设置'))`), false);
  assert.equal(await evaluate(`[...document.querySelectorAll('.titlebar button')].some(button => /专注模式|主题/.test(button.title + ' ' + button.getAttribute('aria-label') + ' ' + button.textContent))`), false);
  assert.equal(await evaluate(`[...document.querySelectorAll('.titlebar button')].filter(button => button.title === '设置' || button.getAttribute('aria-label') === '设置').length`), 1);
  assert.equal(await evaluate(`document.querySelector('.connection-home').textContent.includes('字体与快捷键')`), false);
  result.checks.simplifiedToolbarAndSettingsEntry = true;
  result.checks.initialHomeTab = true;
  phase = 'recent menu edits and saves without connecting';
  await context(historySelector); await click('连接设置…');
  await until(() => evaluate(`!!document.getElementById('credential-remember') && !document.getElementById('credential-remember').disabled`), 'connection settings loaded');
  await fill('#host-name', '开发工作站'); await click('保存'); await noDialog();
  await until(() => evaluate(`document.querySelector('.recent-copy strong').textContent === '开发工作站' && document.querySelector('.host-name').textContent === '开发工作站'`), 'name synced in history and sidebar');
  assert.equal(await connectCount(), 0); assert.equal(await evaluate(`document.querySelectorAll('.terminal-tab').length`), 1);
  result.checks.recentEditSavesWithoutConnection = true;

  phase = 'host-key cancellation advances the pending dialog queue';
  await evaluate(`window.appConnectionsFixture.emit({ type: 'hostKey', requestId: 'key-one', host: 'one.example.test', port: 22, fingerprint: 'SHA256:fixture-one' }); window.appConnectionsFixture.emit({ type: 'hostKey', requestId: 'key-two', host: 'two.example.test', port: 22, fingerprint: 'SHA256:fixture-two' })`);
  await until(() => evaluate(`document.querySelector('.trust-fingerprint')?.textContent === 'SHA256:fixture-one'`), 'first fingerprint');
  await evaluate(`window.appConnectionsFixture.emit({ type: 'hostKeyCancelled', requestId: 'key-one' })`);
  await until(() => evaluate(`document.querySelector('.trust-fingerprint')?.textContent === 'SHA256:fixture-two'`), 'remaining fingerprint');
  await click('仅信任本次'); await noDialog();
  assert.equal(await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'hostKey').length`), 1);
  assert.equal(await evaluate(`window.appConnectionsFixture.calls.find(call => call.method === 'hostKey').requestId`), 'key-two');
  result.checks.hostKeyCancellationQueue = true;

  phase = 'group creation and context move';
  await click('新建连接分组'); await fill('#connection-group-name', '实验设备'); await choose('#connection-group-icon', 'router'); await click('保存分组'); await noDialog();
  const newGroupId = await evaluate(`window.appConnectionsFixture.state().then(state => state.groups.find(group => group.name === '实验设备').id)`);
  const groupToggle = '[aria-controls="connection-group-' + newGroupId + '"]';
  await sidebarSettings(); await openAdvanced(); await choose('#host-group', newGroupId); await click('保存'); await noDialog();
  await until(() => evaluate(`Boolean(document.getElementById(${JSON.stringify('connection-group-' + newGroupId)}).querySelector('.host'))`), 'host moved into new group');
  await context(groupToggle, '.connection-group-menu'); await menuClick('上移', '.connection-group-menu');
  await until(() => evaluate(`document.querySelector('.connection-group').getAttribute('aria-label') === '实验设备'`), 'group reordered');
  assert.equal(await connectCount(), 0);
  result.checks.groupCreateMoveAndSort = true;

  phase = 'sidebar management selects, drags and deletes connections';
  await evaluate(`window.appConnectionsFixture.addConnection('fixture-one','development').then(()=>window.appConnectionsFixture.addConnection('fixture-two','development'))`);
  await until(()=>evaluate(`document.querySelectorAll('.host').length===3`),'fixture connections');
  await click('管理连接');
  const firstHost='[aria-label^="fixture-one，"]',secondHost='[aria-label^="fixture-two，"]';
  await evaluate(`document.querySelector(${JSON.stringify(firstHost)}).click();document.querySelector(${JSON.stringify(secondHost)}).click()`);
  assert.equal(await connectCount(),0);assert.match(await evaluate(`document.querySelector('.connection-manage-bar').textContent`),/已选 2/);
  await picture('dark-management');
  await evaluate(`(()=>{const source=document.querySelector(${JSON.stringify(firstHost)}),target=document.querySelector(${JSON.stringify(groupToggle)}).closest('.connection-group-heading'),data=new DataTransfer();source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:data}));target.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:data}));target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data}));source.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer:data}));})()`);
  await until(()=>evaluate(`document.getElementById(${JSON.stringify('connection-group-'+newGroupId)}).querySelectorAll('.host').length===3`),'selected connections moved');
  await evaluate(`(()=>{const source=document.querySelector(${JSON.stringify(secondHost)}),target=document.querySelector(${JSON.stringify(firstHost)}),r=target.getBoundingClientRect(),data=new DataTransfer();source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:data}));target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data,clientY:r.top+1}));source.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer:data}));})()`);
  // Both selected rows are moved together; dropping onto another selected row is a no-op.
  await delay(100);assert.equal(await connectCount(),0);
  await evaluate(`document.querySelector(${JSON.stringify(firstHost)}).click()`);
  await evaluate(`(()=>{const source=document.querySelector(${JSON.stringify(secondHost)}),target=[...document.getElementById(${JSON.stringify('connection-group-'+newGroupId)}).querySelectorAll('.host')].find(e=>e.textContent.includes('开发工作站')),r=target.getBoundingClientRect(),data=new DataTransfer();source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:data}));target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data,clientY:r.top+1}));source.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer:data}));})()`);
  await until(()=>evaluate(`document.getElementById(${JSON.stringify('connection-group-'+newGroupId)}).querySelector('.host').textContent.includes('fixture-two')`),'connection reordered');
  await evaluate(`document.querySelector(${JSON.stringify(firstHost)}).click()`);
  await evaluate(`(()=>{const source=document.querySelector('.connection-group[aria-label="开发环境"] .group-drag-handle'),target=document.querySelector(${JSON.stringify(groupToggle)}).closest('.connection-group-heading'),r=target.getBoundingClientRect(),data=new DataTransfer();source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:data}));target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data,clientY:r.top+1}));source.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer:data}));})()`);
  await until(()=>evaluate(`document.querySelector('.connection-group').getAttribute('aria-label')==='开发环境'`),'group dragged');
  await evaluate(`(()=>{const source=document.querySelector('.connection-group[aria-label="实验设备"] .group-drag-handle'),target=document.querySelector('.connection-group[aria-label="开发环境"] .connection-group-heading'),r=target.getBoundingClientRect(),data=new DataTransfer();source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:data}));target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data,clientY:r.top+1}));source.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer:data}));})()`);
  await until(()=>evaluate(`document.querySelector('.connection-group').getAttribute('aria-label')==='实验设备'`),'group order restored');
  await click('删除');await until(()=>evaluate(`document.querySelector('[role="dialog"]')?.textContent.includes('2 个连接')`),'bulk delete confirmation');
  assert.equal(await evaluate(`window.appConnectionsFixture.state().then(state=>state.profiles.length)`),3);
  await click('取消');await noDialog();await click('删除');await click('确认删除');await noDialog();
  await until(()=>evaluate(`document.querySelectorAll('.host').length===1`),'selected connections deleted');
  await click('完成连接管理');assert.equal(await connectCount(),0);result.checks.sidebarBatchManagement=true;

  phase = 'compact sidebar preserves groups, folding and native group actions';
  await mouse(groupToggle);
  assert.equal(await evaluate(`document.getElementById(${JSON.stringify('connection-group-' + newGroupId)}).hidden`), true);
  await click('折叠侧边栏');
  await until(() => evaluate(`document.querySelector('#server-sidebar').classList.contains('collapsed')`), 'sidebar folded');
  assert.equal(await evaluate(`(() => {
    const bounds = document.querySelector('#server-sidebar').getBoundingClientRect();
    const actions = document.querySelectorAll('.connection-heading-actions button');
    return actions.length === 2 && [...actions].every(button => {
      const box = button.getBoundingClientRect();
      return box.width > 0 && box.left >= bounds.left && box.right <= bounds.right;
    });
  })()`), true, 'both actions fit within the collapsed sidebar');
  await click('管理连接');await until(()=>evaluate(`!document.querySelector('#server-sidebar').classList.contains('collapsed') && Boolean(document.querySelector('.connection-manage-bar'))`),'management expands collapsed sidebar');
  await click('完成连接管理');await click('折叠侧边栏');
  assert.equal(await evaluate(`document.getElementById(${JSON.stringify('connection-group-' + newGroupId)}).hidden`), true, 'collapsing sidebar must retain the group folding state');
  await mouse(groupToggle);
  assert.equal(await evaluate(`document.getElementById(${JSON.stringify('connection-group-' + newGroupId)}).hidden`), false);
  await context(groupToggle, '.connection-group-menu');
  await menuClick('名称与图标…', '.connection-group-menu');
  await until(() => evaluate(`document.getElementById('connection-group-name')?.value === '实验设备'`), 'compact group settings');
  await click('取消'); await noDialog();
  await mouse('[aria-label="新建连接分组"]'); await fill('#connection-group-name', '收起态分组'); await click('保存分组'); await noDialog();
  await context('.connection-group[aria-label="收起态分组"] .connection-group-toggle', '.connection-group-menu');
  await menuClick('删除分组（保留连接）', '.connection-group-menu'); await click('确认删除'); await noDialog();
  await until(() => evaluate(`!document.querySelector('.connection-group[aria-label="收起态分组"]')`), 'compact group deleted');
  await picture('dark-compact-groups');
  await click('展开侧边栏');
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(groupToggle)}).getAttribute('aria-expanded')`), 'true', 'expanding sidebar must retain the compact group expansion');
  assert.equal(await connectCount(), 0);
  result.checks.compactSidebarPreservesGroupActions = true;
  await picture('dark-home');
  await chooseTheme('light', click, evaluate, until); await picture('light-home');

  phase = 'group deletion retains saved connection';
  await context(groupToggle, '.connection-group-menu'); await menuClick('删除分组（保留连接）', '.connection-group-menu'); await click('确认删除'); await noDialog();
  await until(() => evaluate(`Boolean(document.querySelector('.ungrouped .host'))`), 'deleted group moves host to ungrouped');
  assert.equal(await evaluate(`document.querySelectorAll('.host').length`), 1);
  assert.equal(await evaluate(`window.appConnectionsFixture.state().then(state => state.profiles.length)`), 1);
  result.checks.groupDeletionPreservesConnections = true;

  phase = 'delete recent record keeps the saved connection';
  await context(historySelector); await click('删除这条最近记录');
  await until(() => evaluate(`!document.querySelector(${JSON.stringify(historySelector)})`), 'recent removed');
  assert.equal(await evaluate(`document.querySelectorAll('.host').length`), 1);
  result.checks.historyDeletionPreservesFavorite = true;

  phase = 'single click connects directly and repeated clicks reuse tab';
  await evaluate(`document.querySelector('.host').click()`);
  await until(() => evaluate(`document.querySelectorAll('.terminal-tab').length === 1 && Boolean(document.querySelector('.xterm'))`), 'terminal opened');
  assert.equal(await evaluate(`Boolean(document.querySelector('[role="dialog"]'))`), false);
  const before = await connectCount(); await evaluate(`document.querySelector('.host').click()`); await delay(50);
  assert.equal(await connectCount(), before);
  result.checks.sidebarDirectConnectsAndReusesTab = true;
  await delay(550);
  const originalId = await evaluate(`document.querySelector('[data-terminal-session][data-active="true"]').dataset.terminalSession`);
  await evaluate(`window.fixtureTerminalNode = document.querySelector('.xterm')`);
  await evaluate(`window.appConnectionsFixture.disconnect(${JSON.stringify(originalId)})`);
  await until(() => evaluate(`Boolean(document.querySelector('.terminal-reconnect'))`), 'disconnected strip');
  // Wait for style/layout and :has() invalidation after the reconnect strip mounts.
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const geometry = await evaluate(`(() => { const strip = document.querySelector('.terminal-reconnect').getBoundingClientRect(), region = document.querySelector('.terminal-region').getBoundingClientRect(), button = document.querySelector('.terminal-reconnect button').getBoundingClientRect(); return { contained: strip.left >= region.left && strip.right <= region.right && strip.top >= region.top && strip.bottom <= region.bottom, buttonVisible: button.left >= strip.left && button.right <= strip.right && button.bottom <= strip.bottom, text: document.querySelector('.terminal-reconnect').textContent }; })()`);
  assert.equal(geometry.contained, true); assert.equal(geometry.buttonVisible, true); assert.match(geometry.text, /Ctrl \+ Shift \+ R/);
  const reconnectHit = await evaluate(`(() => { const button = document.querySelector('.terminal-reconnect button'); const bounds = button.getBoundingClientRect(); const hit = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2); return { visible: hit === button || button.contains(hit), hitTag: hit?.tagName, hitClass: typeof hit?.className === 'string' ? hit.className : '', bounds: bounds.toJSON(), viewport: { width: innerWidth, height: innerHeight }, toasts: [...document.querySelectorAll('.toast')].map(toast => ({ text: toast.textContent, bounds: toast.getBoundingClientRect().toJSON() })) }; })()`);
  assert.equal(reconnectHit.visible, true, 'disconnect toasts must not cover the reconnect button: ' + JSON.stringify(reconnectHit));
  await picture('light-disconnected');
  await chooseTheme('dark', click, evaluate, until); await picture('dark-disconnected');
  result.checks.reconnectStripLayout = true;

  phase = 'reconnect shortcut keeps original terminal renderer';
  await evaluate(`document.querySelector('.xterm-helper-textarea').focus()`);
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'R', modifiers: ['control', 'shift'] });
  window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'R', modifiers: ['control', 'shift'] });
  await until(() => evaluate(`document.querySelector('[data-terminal-session][data-active="true"]').dataset.terminalSession !== ${JSON.stringify(originalId)} && !document.querySelector('.terminal-reconnect')`), 'shortcut reconnected');
  assert.equal(await evaluate(`document.querySelector('.xterm') === window.fixtureTerminalNode`), true);
  assert.equal(await evaluate(`document.querySelectorAll('.terminal-tab').length`), 1);
  result.checks.reconnectShortcutPreservesRenderer = true;

  phase = 'native sidebar and tab menus preserve each same-name terminal identity';
  const sourceSession = await activeSession(), duplicateCount = await connectCount();
  assert.deepEqual(await tabSerials(), [], 'a single terminal needs no number');
  await evaluate(`window.fixtureSourceTab = document.querySelector('.terminal-tab.active'); window.fixtureSourceTab.dataset.fixtureTab = 'source'`);
  await sidebarSettings(); await openAdvanced();
  await evaluate('window.appConnectionsFixture.holdConnect = true');
  await click('新建同名终端'); await noDialog();
  await until(async () => await connectCount() === duplicateCount + 1, 'duplicate connection held');
  phase = 'pending connection cannot take focus from global search';
  await mouse('.titlebar button[aria-label="搜索所有终端"]');
  await fill('.terminal-search-field textarea', '跨');
  await evaluate('window.appConnectionsFixture.holdConnect = false; window.appConnectionsFixture.releaseConnect()');
  await until(async () => await activeSession() !== sourceSession && (await evaluate(`document.querySelectorAll('.terminal-tab').length`)) === 2, 'expanded sidebar creates another terminal');
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  assert.equal(await evaluate(`document.activeElement === document.querySelector('.terminal-search-field textarea')`), true);
  await window.webContents.insertText('标签');
  await until(() => evaluate(`document.querySelector('.terminal-search-field textarea').value === '跨标签'`), 'typing stayed in search');
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' }); await noDialog();
  result.checks.searchRetainsFocus = true;
  const duplicateSession = await activeSession();
  await evaluate(`window.fixtureDuplicateTab = document.querySelector('.terminal-tab.active'); window.fixtureDuplicateTab.dataset.fixtureTab = 'duplicate'`);
  assert.equal(await connectCount(), duplicateCount + 1);
  assert.equal(await evaluate(`document.querySelector('.xterm') === window.fixtureTerminalNode`), true);
  assert.match(await evaluate(`window.fixtureSourceTab.textContent`), /开发工作站/);
  assert.match(await evaluate(`window.fixtureDuplicateTab.textContent`), /开发工作站/);
  assert.deepEqual(await tabSerials(), ['1', '2']);
  await checkWorkspaceIdentity();
  phase = 'search the scrollback of two same-name terminals and select the inactive result';
  await evaluate(`window.fixtureSearchSource = window.__appConnectionTerminals.find(term => term.element?.isConnected && term.element.closest('[data-terminal-session]')?.dataset.terminalSession === ${JSON.stringify(sourceSession)});
    new Promise(resolve => window.fixtureSearchSource.write('\\r\\n中文定位-跨标签\\r\\n' + 'log\\r\\n'.repeat(100), resolve))`);
  await mouse('.titlebar button[aria-label="搜索所有终端"]');
  await fill('.terminal-search-field textarea', '跨标签');
  await until(() => evaluate(`document.querySelectorAll('.terminal-search-hit').length === 1`), 'unique Chinese hit');
  await mouse('.terminal-search-hit'); await noDialog();
  await until(async () => await activeSession() === sourceSession && await evaluate(`window.fixtureSearchSource.getSelection() === '跨标签' && window.fixtureSearchSource.buffer.active.viewportY < window.fixtureSearchSource.buffer.active.baseY`), 'selected and scrolled to the correct tab');
  await mouse('[data-fixture-tab="duplicate"]');
  await until(async () => await activeSession() === duplicateSession, 'duplicate tab restored');
  result.checks.crossTabSearch = true;
  phase = 'holding Enter on a search result cannot submit a command in the destination tab';
  await evaluate(`window.fixtureSearchInputs = []; window.fixtureSearchObserver = window.fixtureSearchSource.onData(data => window.fixtureSearchInputs.push(data)); true`);
  await mouse('.titlebar button[aria-label="搜索所有终端"]');
  await fill('.terminal-search-field textarea', '跨标签');
  await until(() => evaluate(`document.querySelectorAll('.terminal-search-hit').length === 1`), 'keyboard search hit');
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
  await noDialog();
  await until(async () => await activeSession() === sourceSession && await evaluate('document.activeElement === window.fixtureSearchSource.textarea'), 'keyboard search focused destination');
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
  window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' }); await delay(35);
  assert.deepEqual(await evaluate('window.fixtureSearchInputs'), [], 'held confirmation cannot reach xterm');
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
  window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' }); await delay(35);
  assert.deepEqual(await evaluate('window.fixtureSearchInputs'), ['\r'], 'fresh Enter reaches xterm');
  await evaluate('window.fixtureSearchObserver.dispose()');
  await mouse('[data-fixture-tab="duplicate"]');
  await until(async () => await activeSession() === duplicateSession, 'duplicate tab restored after keyboard search');
  result.checks.searchEnterIsolation = true;
  phase = 'online refresh shortcut preserves both live terminals';
  await delay(550);
  await evaluate(`window.appConnectionsFixture.emit({ type: 'terminal', sessionId: ${JSON.stringify(sourceSession)}, data: btoa('\\r\\nSOURCE_SCROLLBACK_MUST_SURVIVE\\r\\n'), bytes: 0 }); window.appConnectionsFixture.emit({ type: 'terminal', sessionId: ${JSON.stringify(duplicateSession)}, data: btoa('\\r\\nDUPLICATE_SCROLLBACK_MUST_SURVIVE\\r\\n'), bytes: 0 })`);
  await until(async () => { const state = await workspaceSnapshot(); return state.buffers.some(text => text.includes('SOURCE_SCROLLBACK_MUST_SURVIVE')) && state.buffers.some(text => text.includes('DUPLICATE_SCROLLBACK_MUST_SURVIVE')); }, 'both terminal buffers populated');
  await evaluate(`document.querySelector('[data-terminal-session][data-active="true"] .xterm-helper-textarea').focus()`);
  await assertRefreshShortcutPreservesWorkspace('online terminal');
  result.checks.onlineRefreshShortcutPreservesWorkspace = true;
  phase = 'maximize shortcut invokes window control without replacing terminals';
  const maximizeBefore = await workspaceSnapshot();
  await shortcut('F10'); await shortcut('F10');
  assert.equal(await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'maximize').length`), 2);
  assert.equal(await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'fullscreen').length`), 0);
  assert.deepEqual(await workspaceSnapshot(), maximizeBefore, 'maximizing and restoring cannot reconnect or replace terminal buffers');
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'F11' });
  window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'F11' }); await delay(35);
  assert.equal(await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'fullscreen').length`), 1);
  assert.equal(await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'maximize').length`), 2);
  result.checks.maximizeShortcutPreservesWorkspace = true;

  phase = 'paste chooser remains usable after returning to a tab with file management collapsed';
  assert.equal(await evaluate(`document.getElementById('file-manager').hidden`), true);
  await evaluate(`window.fixturePasteInputs = []; window.fixturePasteSubscriptions = window.__appConnectionTerminals.filter(terminal => terminal.element?.isConnected).map(terminal => terminal.onData(data => window.fixturePasteInputs.push({ sessionId: terminal.element.closest('[data-terminal-session]').dataset.terminalSession, data }))); true`);
  const pasteEnter = async (control = false, editor = false, shift = false) => {
    const modifiers = control ? ['control'] : shift ? ['shift'] : [];
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter', modifiers });
    if (editor && !control) window.webContents.sendInputEvent({ type: 'char', keyCode: '\r', modifiers });
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter', modifiers }); await delay(35);
  };
  const openPaste = async text => {
    await evaluate(`window.appConnectionsFixture.clipboardText = ${JSON.stringify(text)}; document.querySelector('[data-terminal-session][data-active="true"] .xterm-helper-textarea').focus()`);
    await shortcut('V'); await until(() => evaluate(`Boolean(document.querySelector('.terminal-paste-dialog'))`), 'paste chooser opened');
  };
  const pasteTabRoundTrip = async () => {
    await mouse('[data-fixture-tab="source"]'); await until(async () => await activeSession() === sourceSession, 'other terminal selected');
    await mouse('[data-fixture-tab="duplicate"]'); await until(async () => await activeSession() === duplicateSession, 'paste terminal selected again');
    await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  };
  await openPaste('echo return one\necho return two'); await pasteTabRoundTrip();
  result.pasteReturnFocus = await evaluate(`document.activeElement?.outerHTML`);
  assert.equal(await evaluate(`document.activeElement?.dataset.pasteChoice`), 'all', 'the paste chooser keeps focus when switching back');
  await pasteEnter();
  assert.equal(await evaluate(`Boolean(document.querySelector('.terminal-paste-dialog'))`), false, 'Enter must choose whole paste after switching back to its terminal');
  assert.deepEqual(await evaluate(`window.fixturePasteInputs`), [{ sessionId: duplicateSession, data: 'echo return one\recho return two' }]);
  result.checks.pasteWholeAfterCollapsedTabSwitch = true;

  await evaluate(`window.fixturePasteInputs = []`); await openPaste('echo first returned line\necho second returned line'); await pasteTabRoundTrip();
  await pasteEnter(true);
  assert.equal(await evaluate(`Boolean(document.querySelector('.terminal-paste-queue[data-paste-line="1"]'))`), true, 'Ctrl+Enter must choose line mode after switching back');
  await pasteEnter(); await pasteEnter(true);
  assert.deepEqual(await evaluate(`window.fixturePasteInputs`), [{ sessionId: duplicateSession, data: 'echo first returned line' }, { sessionId: duplicateSession, data: '\r' }, { sessionId: duplicateSession, data: 'echo second returned line' }]);
  await click('取消剩余');
  result.checks.pasteLinesAfterCollapsedTabSwitch = true;

  await evaluate(`window.fixturePasteInputs = []`); await openPaste('original draft\nsecond line');
  await fill('[data-paste-editor]', 'edited draft\nsecond line');
  await evaluate(`const editor = document.querySelector('[data-paste-editor]'); editor.setSelectionRange(editor.value.length, editor.value.length)`);
  await pasteTabRoundTrip();
  assert.equal(await evaluate(`document.activeElement === document.querySelector('[data-paste-editor]')`), true, 'returning to an edited draft must preserve editor focus');
  await pasteEnter(false, true, true);
  assert.equal(await evaluate(`document.querySelector('[data-paste-editor]').value`), 'edited draft\nsecond line\n');
  assert.deepEqual(await evaluate(`window.fixturePasteInputs`), [], 'editing a returned draft must not execute or paste anything');
  await pasteEnter();
  assert.equal(await evaluate(`Boolean(document.querySelector('.terminal-paste-dialog'))`), false, 'Enter must choose whole paste from the editor');
  assert.deepEqual(await evaluate(`window.fixturePasteInputs`), [{ sessionId: duplicateSession, data: 'edited draft\rsecond line\r' }]);
  await evaluate(`window.fixturePasteInputs = []`); await openPaste('original first\noriginal second');
  await fill('[data-paste-editor]', 'edited first\nedited second'); await pasteTabRoundTrip();
  await pasteEnter(true);
  assert.deepEqual(await evaluate(`window.fixturePasteInputs`), [{ sessionId: duplicateSession, data: 'edited first' }]);
  await click('取消剩余');
  result.checks.pasteEditorAfterCollapsedTabSwitch = true;

  await click('展开文件管理'); await openPaste('echo collapse one\necho collapse two');
  await mouse('.titlebar [aria-label="收起文件管理"]');
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  await evaluate(`window.fixturePasteInputs = []`); await pasteEnter();
  assert.equal(await evaluate(`Boolean(document.querySelector('.terminal-paste-dialog'))`), false, 'collapsing files must return focus to the pending paste choice');
  assert.deepEqual(await evaluate(`window.fixturePasteInputs`), [{ sessionId: duplicateSession, data: 'echo collapse one\recho collapse two' }]);
  result.checks.pasteChoiceAfterFilesCollapse = true;
  await evaluate(`window.fixturePasteSubscriptions.forEach(subscription => subscription.dispose())`);

  phase = 'settings draft survives the refresh shortcut';
  await click('设置'); await click('字体与外观');
  await shortcut('F10');
  assert.equal(await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'maximize').length`), 2, 'settings keeps key capture instead of maximizing');
  await fill('[aria-label="背景图片路径"]', 'draft-must-survive-refresh.png');
  await evaluate(`window.fixtureRefreshDialog = document.querySelector('.settings-dialog')`);
  await assertRefreshShortcutPreservesWorkspace('settings input');
  assert.equal(await evaluate(`document.querySelector('.settings-dialog') === window.fixtureRefreshDialog && document.querySelector('[aria-label="背景图片路径"]').value === 'draft-must-survive-refresh.png'`), true);
  await click('取消'); await noDialog();
  result.checks.settingsRefreshShortcutPreservesDraft = true;
  phase = 'multiline paste owns Ctrl+Enter over a customized App shortcut';
  await click('设置'); await click('键盘与鼠标'); await click('录入最大化 / 还原窗口快捷方式');
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter', modifiers: ['control'] });
  window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter', modifiers: ['control'] }); await delay(35);
  await click('保存设置'); await noDialog();
  const controlEnter = async () => {
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter', modifiers: ['control'] });
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter', modifiers: ['control'] }); await delay(35);
  };
  await evaluate(`document.querySelector('[data-terminal-session][data-active="true"] .xterm-helper-textarea').focus()`);
  await controlEnter();
  assert.equal(await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'maximize').length`), 3, 'customized shortcut works outside a paste queue');
  await evaluate(`window.appConnectionsFixture.clipboardText = 'echo first\\necho second\\necho third'`);
  await shortcut('V'); await until(() => evaluate(`Boolean(document.querySelector('.terminal-paste-dialog'))`), 'multiline chooser');
  await controlEnter(); await until(() => evaluate(`Boolean(document.querySelector('.terminal-paste-queue[data-paste-line="1"]'))`), 'keyboard chooses line mode');
  await controlEnter();
  assert.equal(await evaluate(`document.querySelector('.terminal-paste-queue').dataset.pasteLine`), '1', 'next line waits for current Enter');
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
  window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' }); await delay(35);
  await controlEnter(); await until(() => evaluate(`Boolean(document.querySelector('.terminal-paste-queue[data-paste-line="2"]'))`), 'Ctrl+Enter fills the next line');
  assert.equal(await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'maximize').length`), 3, 'paste chooser and queue must not invoke the customized App action');
  await click('取消剩余'); await until(() => evaluate(`!document.querySelector('.terminal-paste-queue')`), 'paste cancelled');
  await controlEnter();
  assert.equal(await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'maximize').length`), 4, 'custom shortcut resumes after cancellation');
  await click('设置'); await click('键盘与鼠标'); await click('录入最大化 / 还原窗口快捷方式');
  const plainEnter = async () => {
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' }); await delay(35);
  };
  await plainEnter(); await click('保存设置'); await noDialog();
  await evaluate(`document.querySelector('[data-terminal-session][data-active="true"] .xterm-helper-textarea').focus()`);
  await plainEnter();
  assert.equal(await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'maximize').length`), 5, 'custom Enter works outside the paste queue');
  await shortcut('V'); await until(() => evaluate(`Boolean(document.querySelector('.terminal-paste-dialog'))`), 'second multiline chooser');
  await controlEnter(); await until(() => evaluate(`Boolean(document.querySelector('.terminal-paste-queue[data-paste-line="1"]'))`), 'second line queue');
  await plainEnter(); await controlEnter();
  await until(() => evaluate(`Boolean(document.querySelector('.terminal-paste-queue[data-paste-line="2"]'))`), 'ordinary Enter submits despite custom App mapping');
  assert.equal(await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'maximize').length`), 5);
  await click('取消剩余'); await until(() => evaluate(`!document.querySelector('.terminal-paste-queue')`), 'second queue cancelled');
  await plainEnter();
  assert.equal(await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'maximize').length`), 6, 'custom Enter resumes after cancellation');
  await click('设置'); await click('键盘与鼠标'); await click('录入最大化 / 还原窗口快捷方式');
  await shortcut('F10'); await click('保存设置'); await noDialog();
  result.checks.pasteQueueOverridesCustomAppShortcut = true;

  phase = 'native sidebar and tab menus preserve each same-name terminal identity';
  await mouse('.host');
  assert.equal(await activeSession(), duplicateSession, 'ordinary sidebar click keeps the selected same-name terminal');
  await context('[data-fixture-tab="source"]'); await menuClick('切换到此终端');
  await until(async () => await activeSession() === sourceSession, 'tab menu switches to the original terminal');
  await context('[data-fixture-tab="duplicate"]'); await menuClick('切换到此终端');
  await until(async () => await activeSession() === duplicateSession, 'tab menu targets the clicked duplicate instead of the first match');
  await context('[data-fixture-tab="duplicate"]'); await mouse('.tab-colors button[aria-label="蓝色"]');
  assert.equal(await evaluate(`!!window.fixtureDuplicateTab.dataset.tabColor && !window.fixtureSourceTab.dataset.tabColor`), true);
  await evaluate(`window.appConnectionsFixture.disconnect(${JSON.stringify(duplicateSession)})`);
  await until(() => evaluate(`Boolean(document.querySelector('.terminal-reconnect'))`), 'duplicate disconnected');
  await mouse('[data-fixture-tab="source"]');
  await context('[data-fixture-tab="duplicate"]'); await menuClick('重新连接此终端');
  await until(async () => ![sourceSession, duplicateSession, ''].includes(await activeSession()), 'clicked duplicate reconnected');
  assert.deepEqual(await tabSerials(), ['1', '2'], 'reconnecting preserves the original number');
  await context('[data-fixture-tab="duplicate"]');
  assert.equal(await evaluate(`document.querySelector('.tab-colors [aria-label="蓝色"]').getAttribute('aria-checked')`), 'true');
  await menuClick('重置');
  assert.equal(await evaluate(`window.fixtureDuplicateTab.hasAttribute('data-tab-color')`), false);
  result.checks.tabColorReconnect = true;
  assert.equal(await evaluate(`document.querySelector('.terminal-tab.active') === window.fixtureDuplicateTab && document.querySelector('.xterm') === window.fixtureTerminalNode`), true);
  assert.equal(await connectCount(), duplicateCount + 2);
  assert.equal(await evaluate(`document.querySelectorAll('.terminal-tab').length`), 2);
  const secondSession = await activeSession();
  await click('折叠侧边栏'); await sidebarMenu(); await picture('dark-compact-connection-menu');
  await menuClick('新建终端');
  await until(() => evaluate(`document.querySelectorAll('.terminal-tab').length === 3`), 'compact sidebar creates another terminal');
  assert.equal(await connectCount(), duplicateCount + 3);
  const thirdSession = await activeSession();
  assert.equal(new Set([sourceSession, secondSession, thirdSession]).size, 3);
  await checkTerminalPanes(sourceSession, secondSession, thirdSession);
  await mouse('.terminal-tab:not(.active) .tab-close');
  await until(() => evaluate(`document.querySelectorAll('.terminal-tab').length === 1`), 'only duplicate test terminals closed');
  assert.equal(await activeSession(), sourceSession);
  assert.deepEqual(await tabSerials(), [], 'hide the number after closing the last duplicate');
  result.checks.tabSerials = true;
  await click('展开侧边栏');
  result.checks.nativeMenusTargetSameNameTerminals = true;

  phase = 'plus opens independent home tabs and quick connect remains separate';
  const reconnectedId = await activeSession(), connectsBeforeHomes = await connectCount();
  await evaluate(`window.fixtureOriginalTab = document.querySelector('.terminal-tab.active')`);
  await click('新建标签页');
  await until(() => evaluate(`document.querySelectorAll('.terminal-tab').length === 2 && Boolean(document.querySelector('.connection-home'))`), 'first new home tab');
  assert.equal(await activeSession(), ''); assert.equal(await connectCount(), connectsBeforeHomes);
  assert.equal(await evaluate(`Boolean(document.querySelector('[role="dialog"]'))`), false);
  assert.equal(await evaluate(`document.querySelector('.xterm') === window.fixtureTerminalNode`), true);
  await evaluate(`window.fixtureFirstHomeTab = document.querySelector('.terminal-tab.active')`);
  await evaluate(`document.querySelector('.host').click()`);
  await until(async () => await activeSession() === reconnectedId, 'sidebar reuses the live connection from a home');
  assert.equal(await connectCount(), connectsBeforeHomes);
  await evaluate(`window.fixtureFirstHomeTab.click()`);
  await click('新建标签页');
  await until(() => evaluate(`document.querySelectorAll('.terminal-tab').length === 3`), 'second independent home tab');
  await evaluate(`window.fixtureSecondHomeTab = document.querySelector('.terminal-tab.active')`);
  assert.equal(await evaluate(`window.fixtureFirstHomeTab !== window.fixtureSecondHomeTab && [...document.querySelectorAll('.terminal-tab')].filter(tab => tab.textContent.includes('新标签页')).length === 2`), true);
  assert.deepEqual(await tabSerials(), [], 'independent home tabs do not count as duplicate terminals');
  await shortcut('P'); await until(() => evaluate(`Boolean(document.getElementById('host-address'))`), 'quick-connect shortcut opens settings');
  await click('关闭连接设置'); await noDialog();
  assert.equal(await connectCount(), connectsBeforeHomes);
  assert.equal(await evaluate(`document.querySelector('.terminal-tab.active') === window.fixtureSecondHomeTab`), true);
  result.checks.plusCreatesIndependentHomeTabs = true;
  phase = 'home refresh shortcut preserves hidden live terminal and both homes';
  await evaluate(`document.querySelector('.terminal-tab.active').focus()`);
  await assertRefreshShortcutPreservesWorkspace('home');
  assert.equal(await evaluate(`Boolean(document.querySelector('.connection-home')) && document.querySelector('.terminal-tab.active') === window.fixtureSecondHomeTab`), true);
  result.checks.homeRefreshShortcutPreservesWorkspace = true;

  phase = 'home only lists recent choices and never lists a remote home identity';
  const listsBeforeHome = await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'remoteList').length`);
  await click('展开文件管理'); await delay(100);
  assert.equal(await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'remoteList').length`), listsBeforeHome);
  assert.equal(await evaluate(`document.querySelector('[aria-label="远程目录路径"]').disabled`), true);
  await click('收起文件管理');
  await picture('dark-new-tab');
  assert.equal(await evaluate(`document.querySelectorAll('.saved-connection').length`), 0);
  assert.equal(await evaluate(`document.querySelectorAll(${JSON.stringify(historySelector)}).length`), 1);
  window.setSize(960, 760); await chooseTheme('light', click, evaluate, until); await picture('light-new-tab-small');
  const homeLayout = await evaluate(`(() => { const home = document.querySelector('.connection-home'), cards = [...home.querySelectorAll('.recent-connection')].map(card => card.getBoundingClientRect()), bounds = home.getBoundingClientRect(); return { overflow: document.documentElement.scrollWidth > innerWidth, contained: cards.every(card => card.left >= bounds.left && card.right <= bounds.right && card.width > 100) }; })()`);
  assert.equal(homeLayout.overflow, false); assert.equal(homeLayout.contained, true);
  await chooseTheme('dark', click, evaluate, until); window.setSize(1280, 860); await delay(60);
  result.checks.homeRemoteOperationsDisabled = true;

  phase = 'recent selections replace their blank tabs without reusing another session';
  await evaluate(`window.fixtureFirstHomeTab.click()`);
  await click('连接最近服务器 开发工作站');
  await until(async () => (await activeSession()) !== '' && (await activeSession()) !== reconnectedId, 'recent choice fills first home');
  const firstNewSession = await activeSession();
  assert.equal(await connectCount(), connectsBeforeHomes + 1);
  assert.equal(await evaluate(`document.querySelectorAll('.terminal-tab').length`), 3);
  assert.equal(await evaluate(`document.querySelector('.terminal-tab.active') === window.fixtureFirstHomeTab && !window.fixtureFirstHomeTab.textContent.includes('新标签页')`), true);
  await evaluate(`window.fixtureSecondHomeTab.click()`);
  await click('连接最近服务器 开发工作站');
  await until(async () => (await activeSession()) !== '' && ![reconnectedId, firstNewSession].includes(await activeSession()), 'recent choice fills second home');
  const secondNewSession = await activeSession();
  assert.equal(await connectCount(), connectsBeforeHomes + 2);
  assert.equal(await evaluate(`document.querySelectorAll('.terminal-tab').length`), 3);
  assert.equal(await evaluate(`document.querySelector('.terminal-tab.active') === window.fixtureSecondHomeTab && document.querySelector('.xterm') === window.fixtureTerminalNode`), true);
  result.checks.homeSelectionsReplaceExactTabs = true;

  phase = 'tab navigation includes homes and terminal renderers stay mounted';
  await shortcut('Left'); assert.equal(await activeSession(), firstNewSession);
  await shortcut('Left'); assert.equal(await activeSession(), reconnectedId);
  await shortcut('Right'); assert.equal(await activeSession(), firstNewSession);
  await evaluate(`window.fixtureOriginalTab.click(); window.fixtureFirstHomeTab.querySelector('.tab-close').click(); window.fixtureSecondHomeTab.querySelector('.tab-close').click()`);
  await until(() => evaluate(`document.querySelectorAll('.terminal-tab').length === 1`), 'extra sessions closed');
  assert.equal(await activeSession(), reconnectedId);
  await click('新建标签页'); await evaluate(`window.fixturePendingHomeTab = document.querySelector('.terminal-tab.active')`);
  await shortcut('Left'); assert.equal(await activeSession(), reconnectedId);
  await shortcut('Right'); assert.equal(await activeSession(), '');
  assert.equal(await evaluate(`document.querySelector('.terminal-tab.active') === window.fixturePendingHomeTab && document.querySelector('.xterm') === window.fixtureTerminalNode`), true);
  result.checks.homeTabNavigationPreservesRenderers = true;

  phase = 'closing a pending home cancels its attempt and disposes a late transport';
  const disconnectsBeforePending = await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'disconnect').length`);
  const pendingConnectCount = await connectCount();
  await evaluate(`window.appConnectionsFixture.holdConnect = true`); await click('连接最近服务器 开发工作站');
  await until(async () => await connectCount() === pendingConnectCount + 1, 'held home attempt started');
  const pendingAttempt = await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'connect').at(-1).requestId`);
  await evaluate(`window.fixturePendingHomeTab.querySelector('.tab-close').click()`);
  await until(() => evaluate(`document.querySelectorAll('.terminal-tab').length === 1`), 'pending home closed');
  assert.equal(await activeSession(), reconnectedId);
  assert.equal(await evaluate(`window.appConnectionsFixture.calls.some(call => call.method === 'cancelConnect' && call.requestId === ${JSON.stringify(pendingAttempt)})`), true);
  assert.equal(await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'disconnect').length`), disconnectsBeforePending);
  await evaluate(`window.appConnectionsFixture.holdConnect = false; window.appConnectionsFixture.releaseConnect()`);
  await until(() => evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'disconnect').length === ${disconnectsBeforePending + 1}`), 'late transport disposed');
  assert.equal(await activeSession(), reconnectedId);
  assert.equal(await evaluate(`document.querySelectorAll('.terminal-tab').length === 1 && document.querySelector('.xterm') === window.fixtureTerminalNode`), true);
  assert.equal(await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'disconnect').at(-1).sessionId === ${JSON.stringify(reconnectedId)}`), false);
  result.checks.pendingHomeCloseCancelsOnlyItsAttempt = true;

  phase = 'command dock shortcut and connection-scoped editing';
  await evaluate(`document.querySelector('.xterm-helper-textarea').focus()`);
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'M', modifiers: ['control', 'shift'] });
  window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'M', modifiers: ['control', 'shift'] });
  await until(() => evaluate(`!document.getElementById('command-library-dock').hidden`), 'command dock shown');
  await click('新建命令分组'); await fill('#command-editor-name', '此连接命令');
  assert.equal(await evaluate(`document.getElementById('command-group-owner').value`), 'preview');
  await click('保存'); await noDialog();
  await click('向此连接命令添加命令'); await fill('#command-editor-name', '查看工作目录'); await fill('#command-editor-text', 'pwd'); await click('保存'); await noDialog();
  await click('新建命令分组'); await fill('#command-editor-name', '常用操作'); await choose('#command-group-owner', ''); await click('保存'); await noDialog();
  await click('向常用操作添加命令'); await fill('#command-editor-name', '查看系统时间'); await fill('#command-editor-text', 'date'); await click('保存'); await noDialog();
  assert.equal(await evaluate(`window.appConnectionsFixture.commandLibrary().then(library => library.commands.length)`), 2);
  await click('收起命令库'); assert.equal(await evaluate(`document.getElementById('command-library-dock').hidden`), true);
  await evaluate(`document.querySelector('.xterm-helper-textarea').focus()`);
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'M', modifiers: ['control', 'shift'] }); window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'M', modifiers: ['control', 'shift'] });
  await until(() => evaluate(`!document.getElementById('command-library-dock').hidden && document.querySelectorAll('.command-card').length === 2`), 'command dock reopened with saved commands');
  assert.equal(await evaluate(`document.querySelector('.xterm') === window.fixtureTerminalNode`), true);
  result.checks.commandDockShortcutAndPersistence = true;

  phase = 'terminal palette remains independent of interface theme';
  await click('设置'); await click('终端配色');
  await evaluate(`[...document.querySelectorAll('.terminal-palette-choice')].find(button => button.querySelector('strong').textContent === '石墨').click()`);
  await click('保存设置'); await noDialog();
  await until(() => evaluate(`getComputedStyle(document.querySelector('[data-terminal-session][data-active="true"]')).backgroundColor === 'rgb(23, 23, 23)'`), 'palette applied live');
  assert.equal(await evaluate(`window.appConnectionsFixture.settings().then(settings => settings.terminalPalette)`), 'graphite');
  await picture('dark-command-dock');
  await chooseTheme('light', click, evaluate, until);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('[data-terminal-session][data-active="true"]')).backgroundColor`), 'rgb(23, 23, 23)');
  assert.equal(await evaluate(`document.querySelector('.xterm') === window.fixtureTerminalNode`), true);
  await picture('light-command-dock');
  window.setSize(960, 760); await delay(100);
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const dockLayout = await evaluate(`(() => { const dock = document.querySelector('.commands-dock').getBoundingClientRect(), terminal = document.querySelector('.terminal-region').getBoundingClientRect(); return { dockWidth: dock.width, terminalWidth: terminal.width, adjacent: terminal.right <= dock.left + 1, withinViewport: dock.right <= innerWidth + 1, overflow: document.documentElement.scrollWidth > innerWidth }; })()`);
  assert.ok(dockLayout.dockWidth >= 270 && dockLayout.dockWidth <= 321, JSON.stringify(dockLayout)); assert.ok(dockLayout.terminalWidth >= 200, JSON.stringify(dockLayout)); assert.equal(dockLayout.adjacent, true); assert.equal(dockLayout.withinViewport, true); assert.equal(dockLayout.overflow, false);
  const icons = await evaluate(`[...document.querySelectorAll('.command-sidebar-header .icon-button svg')].map(icon =>
    [icon.getBoundingClientRect().width, Number(icon.getAttribute('width'))])`);
  assert.ok(icons.length && icons.every(([actual, expected]) => Math.abs(actual - expected) < 0.5), 'command icons retain their width');
  await picture('light-command-dock-small'); await chooseTheme('dark', click, evaluate, until); await picture('dark-command-dock-small');
  window.setSize(1280, 860); await delay(60); await click('收起命令库');
  result.checks.independentTerminalPaletteAndDockLayout = true;

  phase = 'sidebar status follows the saved endpoint rather than only its profile id';
  const savedAddress = await evaluate(`window.appConnectionsFixture.state().then(state => state.profiles[0].host)`);
  const statusConnects = await connectCount(), statusSession = await activeSession();
  await sidebarSettings();
  await fill('#host-address', 'replacement.example.test'); await click('保存'); await noDialog();
  await until(() => evaluate(`document.querySelector('.host-address').textContent.includes('replacement.example.test')`), 'replacement address saved');
  assert.equal(await evaluate(`Boolean(document.querySelector('.host.active, .host .host-dot'))`), false, 'an old running transport must not mark its replacement endpoint active or online');
  await context('.terminal-tab.active');
  assert.equal(await evaluate(`document.querySelector('.connection-context-menu').textContent.includes('此终端仍使用原地址')`), true);
  assert.equal(await evaluate(`[...document.querySelectorAll('.connection-context-menu [role="menuitem"]')].some(item => item.textContent.includes('指纹设置'))`), false);
  await menuClick('连接设置…'); await openAdvanced();
  assert.equal(await evaluate(`document.getElementById('host-address').value`), 'replacement.example.test', 'tab settings edit the current saved configuration');
  assert.equal(await evaluate(`Boolean(document.querySelector('[aria-label="自动接受服务器指纹"]')?.getClientRects().length)`), true, 'host fingerprint preferences are inside connection advanced options');
  assert.equal(await evaluate(`document.querySelector('.breadcrumb').textContent.includes(${JSON.stringify(savedAddress + ':22')})`), true, 'the active transport keeps its original endpoint snapshot');
  assert.equal(await activeSession(), statusSession); assert.equal(await connectCount(), statusConnects);
  await click('关闭连接设置'); await noDialog();
  await click('折叠侧边栏');
  assert.equal(await evaluate(`Boolean(document.querySelector('.host.active, .host .host-dot'))`), false);
  await sidebarSettings();
  await fill('#host-address', savedAddress); await click('保存'); await noDialog();
  await until(() => evaluate(`Boolean(document.querySelector('.host.active .host-dot'))`), 'restored matching address shows live status');
  assert.equal(await connectCount(), statusConnects); assert.equal(await activeSession(), statusSession);
  await click('展开侧边栏');
  result.checks.sidebarStatusUsesConnectionIdentity = true;

  phase = 'cancel reconnect is wired to the current attempt';
  const activeId = await evaluate(`document.querySelector('[data-terminal-session][data-active="true"]').dataset.terminalSession`);
  await evaluate(`window.appConnectionsFixture.disconnect(${JSON.stringify(activeId)}); window.appConnectionsFixture.holdConnect = true`);
  await until(() => evaluate(`Boolean(document.querySelector('.terminal-reconnect'))`), 'second disconnect');
  await evaluate(`document.querySelector('.terminal-reconnect button').click()`); await click('取消重连');
  await evaluate(`window.appConnectionsFixture.holdConnect = false; window.appConnectionsFixture.releaseConnect()`);
  await until(() => evaluate(`document.querySelector('.terminal-reconnect strong')?.textContent === '连接已断开'`), 'cancel settled');
  assert.equal(await evaluate(`document.querySelector('[data-terminal-session][data-active="true"]').dataset.terminalSession`), activeId);
  result.checks.cancelReconnectWiring = true;

  phase = 'saving a brand-new connection adds a visible favorite without connecting';
  const connectsBeforeSave = await connectCount();
  await click('新建标签页'); await evaluate(`window.fixtureSaveOnlyHome = document.querySelector('.terminal-tab.active')`);
  await click('快速连接');
  for (const height of [660, 860]) {
    window.setSize(1280, height);
    await until(() => evaluate(`matchMedia('(max-height: 700px)').matches === ${height <= 700}`), 'quick connect window resized');
    const edges = await evaluate(`['.modal-header .modal-title', '.quick-connect-type', '.modal-body input'].map(selector =>
      document.querySelector('.connection-manager-dialog ' + selector).getBoundingClientRect().left)`);
    assert.ok(Math.max(...edges) - Math.min(...edges) < 0.5, 'align quick connect fields at height ' + height);
  }
  await fill('#host-address', 'new.example.test');
  await until(() => evaluate(`!!document.getElementById('credential-remember') && !document.getElementById('credential-remember').disabled`), 'new connection ready');
  await openAdvanced();
  await evaluate(`(() => { const label = [...document.querySelectorAll('.connection-manager-dialog label')].find(label => label.textContent.includes('收藏到左侧侧边栏')); const input = label.querySelector('input[type="checkbox"]'); if (!input.checked) input.click(); })()`);
  await click('保存'); await noDialog();
  await until(() => evaluate(`document.querySelectorAll('.host').length === 2`), 'saved connection is visible');
  assert.equal(await connectCount(), connectsBeforeSave);
  assert.equal(await evaluate(`window.appConnectionsFixture.state().then(state => state.profiles.some(profile => profile.host === 'new.example.test'))`), true);
  assert.equal(await evaluate(`document.querySelector('.terminal-tab.active') === window.fixtureSaveOnlyHome && Boolean(document.querySelector('.connection-home')) && document.querySelectorAll('.saved-connection').length === 0`), true);
  assert.equal(await evaluate(`document.querySelector('.connection-home').textContent.includes('new.example.test')`), false);
  await evaluate(`window.fixtureSaveOnlyHome.querySelector('.tab-close').click()`);
  await until(() => evaluate(`document.querySelectorAll('.terminal-tab').length === 1 && !document.querySelector('.connection-home')`), 'saved-only home closed without altering original terminal');
  result.checks.newSaveCreatesVisibleFavorite = true;

  phase = 'closing the last terminal and last home always leaves a usable home';
  await evaluate(`document.querySelector('.terminal-tab.active .tab-close').click()`);
  await until(() => evaluate(`document.querySelectorAll('.terminal-tab').length === 1 && Boolean(document.querySelector('.connection-home')) && !document.querySelector('.xterm')`), 'last terminal replaced by home');
  assert.match(await evaluate(`document.querySelector('.terminal-tab.active').textContent`), /新标签页/);
  assert.equal(await evaluate(`document.querySelectorAll('.saved-connection').length`), 0);
  const disconnectsBeforeHomeClose = await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'disconnect').length`);
  await evaluate(`window.fixtureLastHome = document.querySelector('.terminal-tab.active'); window.fixtureLastHome.querySelector('.tab-close').click()`);
  await until(() => evaluate(`document.querySelectorAll('.terminal-tab').length === 1 && document.querySelector('.terminal-tab.active') !== window.fixtureLastHome && Boolean(document.querySelector('.connection-home'))`), 'last home replaced by a fresh home');
  assert.equal(await evaluate(`window.appConnectionsFixture.calls.filter(call => call.method === 'disconnect').length`), disconnectsBeforeHomeClose);
  assert.equal(await connectCount(), connectsBeforeSave);
  result.checks.lastTabCloseReturnsToFreshHome = true;
  result.success = true;
}
run().catch(error => { result.success = false; result.phase = phase; result.error = error.stack || String(error); }).finally(async () => {
  if (window && !window.isDestroyed() && !result.success) { try { await picture('failure'); result.body = await evaluate('document.body.innerText'); } catch {} }
  await fs.writeFile(report, JSON.stringify(result, null, 2)); app.exit(result.success && result.errors.length === 0 ? 0 : 1);
});
