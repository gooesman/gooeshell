import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

test('App explorer manages files with explicit targets and independent terminal directory tracking', {
  skip: process.env.GOOESHELL_APP_EXPLORER_TEST !== '1' && 'Set GOOESHELL_APP_EXPLORER_TEST=1 with Electron installed', timeout: 220_000,
}, async t => {
  const root = process.cwd(), artifactsRoot = path.resolve('../.build'); await fs.mkdir(artifactsRoot, { recursive: true });
  const artifacts = await fs.mkdtemp(path.join(artifactsRoot, 'app-explorer-')), report = path.join(artifacts, 'result.json');
  const vite = await createServer({ configFile: false, root, cacheDir: path.join(artifacts, 'vite-cache'), plugins: [react()], server: { host: '127.0.0.1', port: 0, hmr: false } });
  await vite.listen(); t.after(() => vite.close()); const port = (vite.httpServer!.address() as { port: number }).port;
  const executable = process.platform === 'darwin' ? path.join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron') : path.join(root, 'node_modules/electron/dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  const env = { ...process.env, GOOESHELL_APP_EXPLORER_URL: `http://127.0.0.1:${port}/tests/fixtures/app-explorer-render.html`, GOOESHELL_APP_EXPLORER_REPORT: report, GOOESHELL_APP_EXPLORER_DATA: path.join(artifacts, 'data') }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(executable, [...(process.platform === 'linux' && process.env.CI ? ['--no-sandbox'] : []), path.join(root, 'tests/fixtures/app-explorer-render-electron.cjs')], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = ''; child.stderr.on('data', data => { stderr += data; }); child.stdout.on('data', () => {});
  const timeout = setTimeout(() => child.kill(), 210_000); timeout.unref(); child.once('close', () => clearTimeout(timeout)); t.after(() => { if (child.exitCode === null) child.kill(); });
  const exit = await new Promise<number | null>((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
  const result = JSON.parse(await fs.readFile(report, 'utf8').catch(() => { throw new Error('No App explorer report: ' + stderr); }));
  t.diagnostic(`App explorer artifacts: ${artifacts}`); assert.equal(exit, 0, JSON.stringify(result, null, 2) + stderr); assert.equal(result.success, true);
  for (const name of ['remoteColumnsSortWithArrows', 'paneSortingIsIndependentAndPersists', 'remoteContextCreatesFileAndFolder', 'existingFileIsPreserved', 'blankMenuCreatesFile', 'selectionDoesNotShiftRows', 'blankListClickClearsSelection', 'renameKeepsParent', 'deleteCancellationDoesNotMutate', 'multiDeleteIncludesFolderContents', 'localActionsMatchRemote', 'pendingSudoKeepsOriginalTarget', 'partialDeletionSudoSkipsCompleted', 'directoryTrackingIsPerTerminal', 'manualNavigationPausesFollowing', 'hiddenExplorerStopsPolling', 'closedSessionDisablesActions', 'transferChoiceCancellationDoesNotStart', 'ordinaryTransferRemainsAvailable', 'packedTransferKeepsOriginalTarget', 'uploadPickerKeepsOriginalTarget', 'draggedTransferOffersCompression', 'packedStagesCanCancelAndRetry', 'pendingTransferStopsWhenDisconnected', 'remoteDragKeepsOriginalSession', 'minimalFileControlsKeepFollow', 'transferSpeedAndEtaStayCurrent', 'transferTaskMenuStopsWork', 'deletingActiveTaskWaitsForStop', 'deletingFailedTaskOnlyRemovesQueueEntry', 'failedTaskCancellationKeepsRow']) assert.equal(result.checks[name], true, name);
  assert.deepEqual(result.errors, []);
  assert.equal(result.checks.distinctFileHover,true);
  assert.equal(result.checks.transferFilterBaselines,true);
  assert.equal(result.checks.serverTransferUsesExplicitTargetAndQueue,true);
  assert.equal(result.checks.transferFiltersAndAiTarget,true);
  assert.equal(result.checks.transferOriginsAndNames,true);
  assert.equal(result.checks.revealCompletedDownloads,true);
  assert.equal(result.checks.directoryComparison,true);
  assert.equal(result.checks.perTransferControls,true);
  assert.equal(result.checks.compactLightTransfers,true);
  assert.equal(result.checks.directoryTrackingRecoversAfterForegroundPermission,true);
  for (const name of ['downloadDirectoryPickerKeepsTarget', 'packedDownloadUsesChosenDirectory']) assert.equal(result.checks[name], true, name);
  for (const name of ['externalExitOpensFileList', 'externalEditorFileTypes', 'externalEditorSettingsPersist', 'externalEditorConflictWorkflow', 'externalEditorTargetsAndFileOnlyEntry']) assert.equal(result.checks[name], true, name);
  for (const name of ['verificationUsesIndependentProgress', 'preparingDoesNotShowCompletedTransferProgress', 'archiveVerificationAndStageChangesStayCurrent']) assert.equal(result.checks[name], true, name);
});
