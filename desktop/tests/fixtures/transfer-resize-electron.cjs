const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { finishRendererFixture } = require('./renderer-fixture-report.cjs');
const url = process.env.GOOESHELL_RESIZE_URL, report = process.env.GOOESHELL_RESIZE_REPORT, data = process.env.GOOESHELL_RESIZE_DATA;
if (!url || new URL(url).hostname !== '127.0.0.1' || !report || !data) throw new Error('Explicit isolated fixture paths required');
app.setPath('userData', data);
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
const result = { success: false, checks: {} }; let window, phase = 'startup';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const evaluate = code => window.webContents.executeJavaScript(code);
async function until(code) { for (let i = 0; i < 200; i++) { if (await evaluate(code)) return; await wait(50); } throw new Error('Timed out: ' + code); }
async function click(label) { await evaluate(`document.querySelector(${JSON.stringify(`button[aria-label="${label}"]`)}).click()`); await wait(100); }
async function drag(selector, delta) {
  const point = await evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
  window.webContents.sendInputEvent({type:'mouseMove',...point});
  window.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...point});
  window.webContents.sendInputEvent({type:'mouseMove',x:point.x,y:point.y+delta,button:'left'});
  window.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:point.x,y:point.y+delta});
  await wait(150);
}
async function run() {
  await app.whenReady();
  window = new BrowserWindow({show:false,width:1000,height:800,webPreferences:{contextIsolation:true,sandbox:true,backgroundThrottling:false}});
  window.showInactive(); await window.loadURL(url);
  await until('document.querySelectorAll(".host").length===2');
  await evaluate(`[...document.querySelectorAll('.host')].find(button => button.textContent.includes('测试服务器 A')).click()`);
  await until('document.querySelector("[aria-label=展开文件管理]")');
  const borderless = () => evaluate(`(() => {
    const style = getComputedStyle(document.querySelector('.titlebar .files-toggle'));
    return style.borderTopWidth === '0px' || style.borderTopColor === 'rgba(0, 0, 0, 0)';
  })()`);
  assert(await borderless(), 'collapsed file manager button has a visible border');
  await click('展开文件管理');
  assert(await borderless(), 'expanded file manager button has a visible border');
  assert.equal(await evaluate(`document.querySelectorAll('.titlebar .theme-toggle,.titlebar [aria-label*="主题"]').length`), 0);
  result.checks.toolbar = true;
  const file = '[data-file-path="/home/a/alpha.txt"]';
  await until(`document.querySelector('${file}')?.getClientRects().length`);
  await evaluate(`document.querySelector('${file}').click()`);
  const selected = `document.querySelector('${file}[aria-selected="true"]')?.getClientRects().length`;
  await until(selected);
  phase = 'resize file manager independently';
  const separator = '[aria-label="调整文件管理高度"]';
  const height = () => evaluate('document.getElementById("file-manager").getBoundingClientRect().height');
  const initial = await height(); await drag(separator, -80); const expanded = await height();
  assert(expanded > initial + 50, `file manager did not expand: ${initial} -> ${expanded}`);
  await drag(separator, 50); const reduced = await height();
  assert(reduced < expanded - 30, `file manager did not shrink: ${expanded} -> ${reduced}`);
  result.checks.pointer = true;

  phase = 'open transfers over the selected terminal without changing tabs';
  const tab = '[role="tab"][data-tab-kind="transfers"]';
  const button = '.titlebar [aria-label="传输管理"]';
  const popover = '.transfer-popover[role="dialog"][aria-label="传输管理"]';
  const open = `document.querySelector('${popover} #transfer-workspace')?.getClientRects().length && document.querySelector('${button}[aria-expanded="true"]') !== null`;
  const closed = `!document.querySelector('${popover}') && document.querySelector('${button}[aria-expanded="false"]') !== null`;
  const terminal = () => evaluate(`(() => {
    const node = document.querySelector('[data-terminal-session][data-active="true"]');
    const {width,height} = node.getBoundingClientRect();
    return {id:node.dataset.terminalSession,width,height};
  })()`);
  const initialTerminal = await terminal();
  assert.equal(await evaluate(`document.querySelectorAll('${tab}, #file-manager .transfer-area, .queue-splitter').length`), 0);
  await click('传输管理');
  assert.equal(await evaluate(`document.querySelectorAll('${tab}').length`), 0, 'the transfer list must not create a tab');
  await until(open);
  assert.deepEqual(await terminal(), initialTerminal);
  await until(selected);
  assert.equal(await height(), reduced);
  assert(await evaluate(`(() => {
    const panel = document.querySelector('${popover}').getBoundingClientRect();
    const trigger = document.querySelector('${button}').getBoundingClientRect();
    return panel.top >= trigger.bottom && panel.left < trigger.left && panel.right >= trigger.right && panel.bottom <= innerHeight;
  })()`), 'transfer panel must appear below the toolbar button');
  await click('传输管理');
  await until(closed);
  result.checks.popover = true;

  phase = 'Escape dismisses the popover';
  await click('传输管理'); await until(open);
  for (const type of ['keyDown','keyUp']) window.webContents.sendInputEvent({type,keyCode:'Escape'});
  await until(closed);
  result.checks.keyboard = true;

  phase = 'clicking outside dismisses the popover';
  await click('传输管理'); await until(open);
  const point = await evaluate(`(() => {
    const r = document.querySelector('.terminal-tab.active').getBoundingClientRect();
    return {x:Math.round(r.left+10),y:Math.round(r.top+r.height/2)};
  })()`);
  for (const type of ['mouseDown','mouseUp']) window.webContents.sendInputEvent({type,button:'left',clickCount:1,...point});
  await until(closed);
  result.checks.outside = true;

  phase = 'closing the transfer list preserves file selection and height';
  await click('传输管理'); await until(open);
  await click('关闭传输管理');
  await until(closed);
  await until(selected);
  assert.deepEqual(await terminal(), initialTerminal);
  assert.equal(await height(), reduced);
  assert.equal(await evaluate(`document.querySelector('[aria-label="远程目录路径"]').value`), '/home/a');
  result.checks.restoreFiles = true;
  phase = 'file manager can shrink to its original lower bound';
  await drag(separator, 500);
  assert.equal(await height(), 260);
  assert(await evaluate('document.querySelector(".dual-files").getBoundingClientRect().height >= 115'));
  result.checks.bounds = true;

  phase = 'a background transfer completing cannot undo navigation';
  const fixture = 'window.appExplorerFixture';
  const transfer = { id: 'background', sessionId: await evaluate('document.querySelector("[data-active=true][data-terminal-session]").dataset.terminalSession'),
    direction: 'upload', name: 'new.txt', source: 'new.txt', destination: '/home/a/new.txt', destinationDir: '/home/a', state: 'completed', done: 5, total: 5 };
  await evaluate(`${fixture}.holdNext = 'remoteList'; document.querySelector('[data-file-path="/home/a/docs"]').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await until(`${fixture}.held`);
  await evaluate(`${fixture}.emit({type:'transfer',transfer:${JSON.stringify(transfer)}})`);
  await wait(100);
  await evaluate(`${fixture}.release()`);
  await wait(150);
  result.checks.navigation = await evaluate(`document.querySelector('[aria-label="远程目录路径"]').value === '/home/a/docs'`);

  phase = 'transfer counts and cleanup respect search, origin and status';
  for (const [id, state] of [['keep', 'cancelled'], ['clear', 'completed'], ['other', 'completed']]) {
    const item = { ...transfer, id, state, origin: 'mcp', name: id === 'other' ? 'note.txt' : 'log.txt' };
    await evaluate(`${fixture}.emit({type:'transfer',transfer:${JSON.stringify(item)}})`);
  }
  await click('传输管理'); await until(open);
  await evaluate(`(() => {
    const origin = document.querySelector('.transfer-tools select');
    origin.value = 'mcp'; origin.dispatchEvent(new Event('change', {bubbles:true}));
    const input = document.querySelector('.transfer-search input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'LOG');
    input.dispatchEvent(new Event('input', {bubbles:true}));
  })()`);
  await until('document.querySelectorAll(".transfer-row").length === 2');
  const counts = await evaluate(`[...document.querySelectorAll('.transfer-filters span')].map(el=>Number(el.textContent))`);
  await click('已完成');
  await click('清除已完成和已取消的记录');
  const disabled = await evaluate(`document.querySelector('button[aria-label="清除已完成和已取消的记录"]').disabled`);
  await click('关闭传输管理'); await until(closed);
  await click('传输管理'); await until(open);
  const kept = await evaluate(`[...document.querySelectorAll('.transfer-row')].map(row => row.dataset.transferId).sort()`);
  assert.deepEqual({ counts, disabled, kept }, { counts: [2,0,1,0,1], disabled: true, kept: ['background','keep','other'] });
  await click('关闭传输管理'); await until(closed);
  result.checks.filteredCleanup = true;

  phase = 'a transfer reveal cannot steal focus from a connection dialog';
  await evaluate(`[...document.querySelectorAll('button')].find(button => button.textContent.includes('快速连接')).click()`);
  await until('document.querySelector(".connection-manager-dialog input")');
  await evaluate(`document.querySelector('.connection-manager-dialog input').focus(); ${fixture}.emit({type:'aiShow', view:{kind:'transfer',transferId:'background'}, transfer:${JSON.stringify(transfer)}})`);
  await until(open);
  result.checks.dialogFocus = await evaluate(`document.activeElement.closest('.connection-manager-dialog') !== null`);
  assert(result.checks.navigation && result.checks.dialogFocus, JSON.stringify(result.checks));
  result.success = true;
}
run().catch(error => { result.phase = phase; result.error = error.stack || String(error); }).finally(() => finishRendererFixture(app, report, result));
