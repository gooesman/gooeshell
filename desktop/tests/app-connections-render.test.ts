import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

test('full App creates independent home tabs, connects in place, and preserves connection management', {
  skip: process.env.GOOESHELL_APP_CONNECTIONS_TEST !== '1' && 'Set GOOESHELL_APP_CONNECTIONS_TEST=1 with Electron installed', timeout: 130_000,
}, async t => {
  const root = process.cwd(), artifactsRoot = path.resolve('../.build'); await fs.mkdir(artifactsRoot, { recursive: true });
  const artifacts = await fs.mkdtemp(path.join(artifactsRoot, 'app-connections-')), report = path.join(artifacts, 'result.json');
  const vite = await createServer({ configFile: false, root, cacheDir: path.join(artifacts, 'vite-cache'), plugins: [react()], resolve: { alias: [{ find: /^@xterm\/xterm$/, replacement: path.join(root, 'tests/fixtures/xterm-app-connections-observed.ts') }] }, server: { host: '127.0.0.1', port: 0, hmr: false } });
  await vite.listen(); t.after(() => vite.close()); const port = (vite.httpServer!.address() as { port: number }).port;
  const executable = process.platform === 'darwin' ? path.join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron') : path.join(root, 'node_modules/electron/dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  const env = { ...process.env, GOOESHELL_APP_CONNECTIONS_URL: `http://127.0.0.1:${port}/tests/fixtures/app-connections-render.html`, GOOESHELL_APP_CONNECTIONS_REPORT: report, GOOESHELL_APP_CONNECTIONS_DATA: path.join(artifacts, 'data') }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(executable, [...(process.platform === 'linux' && process.env.CI ? ['--no-sandbox'] : []), path.join(root, 'tests/fixtures/app-connections-render-electron.cjs')], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = ''; child.stderr.on('data', data => { stderr += data; }); child.stdout.on('data', () => {});
  const timeout = setTimeout(() => child.kill(), 120_000); timeout.unref(); child.once('close', () => clearTimeout(timeout)); t.after(() => { if (child.exitCode === null) child.kill(); });
  const exit = await new Promise<number | null>((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
  const result = JSON.parse(await fs.readFile(report, 'utf8').catch(() => { throw new Error('No App connections report: ' + stderr); }));
  t.diagnostic(`full App connections artifacts: ${artifacts}`); assert.equal(exit, 0, JSON.stringify(result, null, 2) + stderr); assert.equal(result.success, true);
  for (const name of ['initialHomeTab', 'recentEditSavesWithoutConnection', 'hostKeyCancellationQueue', 'groupCreateMoveAndSort', 'groupDeletionPreservesConnections', 'historyDeletionPreservesFavorite', 'sidebarDirectConnectsAndReusesTab', 'reconnectStripLayout', 'reconnectShortcutPreservesRenderer', 'plusCreatesIndependentHomeTabs', 'homeRemoteOperationsDisabled', 'homeSelectionsReplaceExactTabs', 'homeTabNavigationPreservesRenderers', 'pendingHomeCloseCancelsOnlyItsAttempt', 'commandDockShortcutAndPersistence', 'independentTerminalPaletteAndDockLayout', 'cancelReconnectWiring', 'newSaveCreatesVisibleFavorite', 'lastTabCloseReturnsToFreshHome']) assert.equal(result.checks[name], true, name);
  for (const name of ['compactSidebarPreservesGroupActions', 'nativeMenusTargetSameNameTerminals', 'sidebarStatusUsesConnectionIdentity']) assert.equal(result.checks[name], true, name);
  for (const name of ['onlineRefreshShortcutPreservesWorkspace', 'homeRefreshShortcutPreservesWorkspace', 'settingsRefreshShortcutPreservesDraft']) assert.equal(result.checks[name], true, name);
  assert.equal(result.checks.simplifiedToolbarAndSettingsEntry, true);
  assert.equal(result.checks.crossTabSearch, true);
  for (const name of ['tabDragReorder', 'nestedTabMerge', 'paneResizeAndInput', 'paneSwapAndCancel', 'paneDragLayouts', 'paneDetachAndClose', 'menuMergeAndUngroup']) assert.equal(result.checks[name], true, name);
  assert.equal(result.checks.searchRetainsFocus, true);
  assert.equal(result.checks.searchEnterIsolation, true);
  assert.equal(result.checks.tabColorReconnect, true);
  assert.equal(result.checks.flatTabColors, true);
  assert.equal(result.checks.workspaceIdentity, true);
  assert.equal(result.checks.tabSerials, true);
  assert.equal(result.checks.sidebarBatchManagement, true);
  assert.equal(result.checks.maximizeShortcutPreservesWorkspace, true);
  assert.equal(result.checks.pasteQueueOverridesCustomAppShortcut, true);
  for (const name of ['pasteWholeAfterCollapsedTabSwitch', 'pasteLinesAfterCollapsedTabSwitch', 'pasteEditorAfterCollapsedTabSwitch', 'pasteChoiceAfterFilesCollapse']) assert.equal(result.checks[name], true, name);
  assert.deepEqual(result.errors, []); assert.equal(result.visuals['dark-home'].theme, 'dark'); assert.equal(result.visuals['light-home'].theme, 'light');
});
