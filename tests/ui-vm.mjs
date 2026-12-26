import { createRuntimeBuilderPage } from '../tui/runtime-builder.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { stripVTControlCharacters } from 'node:util';
import * as workspaces from '../web/workspaces.js';
import { DEFAULT_PARALLELISM, parseFleetLimitValue, parseFleetSelection, resolveParallelismAlias, stepTeciNodesValue, parseTeciNodesSelection, parseTeciNodesValue, normalizeTeciNodes } from '../server/lib/parallelism.mjs';
import { createSnapshotOrder } from '../web/state-stream.js';
import { requestChangeConfirmation } from '../web/change-confirmation.js';
import { needsAttention, needsDetails, needsLabel, needsApprovalEndpoint } from '../web/needs.js';
import { messageSubscriptionWait, subscriptionWake, workerSubscriptionWait } from '../web/subscription-wait.js';
import { createOutbox } from '../tui/lib/outbox.mjs';
import { createNeedsTerminal } from '../tui/lib/needs-terminal.mjs';
import { createEmbeddedInstanceManager, embeddedPtyAvailable } from '../tui/lib/embedded-im.mjs';
import { NOTE_TITLES, emptyReplyNote, isDoneNote } from '../web/turn-note.js';
import * as modelNameHelpers from '../web/model-names.js';
import { builtinCatalog } from '../server/lib/model-catalog.mjs';
import * as turnTimeline from '../web/turn-timeline.js';
import * as launchCapacityHelpers from '../web/launch-capacity.js';
import { createViewPasskeyClientBridge, readViewPasskeyConfig, writeViewPasskeyConfig } from '../server/lib/passkey-sharing.mjs';
import { resolveHarnessStateDir } from '../server/teharness-server.mjs';
import { connectStateDir, readGrant } from '../server/lib/connect-pairing.mjs';
import { candidateOperatorTokens, chooseOperatorToken, OPERATOR_TOKEN_ENV, saveHubCredential, tokenFingerprint, verifyHubHoldsToken } from '../server/lib/operator-auth.mjs';
import { fetchRemoteOperatorToken } from '../server/lib/remote-tui.mjs';
import { parseTurnTimeoutSec, parseMaxContinuations, formatDurationSec } from '../server/lib/turn-defaults.mjs';
import { resolveWorkspaceIsolation, parseIsolationCommandArgs, formatWorkspaceIsolationSummary } from '../server/lib/workspace-isolation.mjs';
import * as modelInstancesHelpers from '../server/lib/model-instances.mjs';
import * as runningGpusHelpers from '../server/lib/running-gpus.mjs';
import * as doctorSlotsHelpers from '../server/lib/doctor-slots.mjs';
import * as leadOpenShellHelpers from '../server/lib/lead-openshell.mjs';
import * as computeServersHelpers from '../server/lib/compute-servers.mjs';
import { createLocalVoiceClient } from '../server/lib/local-voice.mjs';

export function readSource(file) {
  return readFileSync(new URL('../' + file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
}

// Capture entire top-level declarations, including all async work and branch logic.
export function functionSource(source, name) {
  const start = source.match(new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, 'm'));
  assert.ok(start, `Missing function ${name}`);
  const end = source.indexOf('\n}', start.index);
  assert.ok(end > start.index, `Missing end of function ${name}`);
  return source.slice(start.index, end + 2).replace(/^export /, '');
}

export function loadFunctions(file, names, globals) {
  const source = readSource(file);
  // The web client's module imports (turn-timeline.js, launch-capacity.js, model-names.js) are available to every loaded function.
  return vm.runInNewContext([
    ...names.map(name => functionSource(source, name)),
    '({' + names.join(', ') + '})',
  ].join('\n'), Object.assign(globals ?? {}, { ...turnTimeline, ...launchCapacityHelpers, ...modelNameHelpers, NOTE_TITLES, ...globals }));
}

export function loadTui({ fetch, createAwayView = () => ({ banner: null, dismiss() {}, saveExit() {} }), globals = {} } = {}) {
  const source = readSource('tui/teharness-tui.mjs');
  const end = source.indexOf('\nawait restoreReloadSession();');
  assert.ok(end > 0, 'TUI entry boundary');
  const context = {
    fs: { statSync: () => ({ mtimeMs: 0 }) },
    path: { dirname: () => '/fixture' },
    process: { argv: ['node', 'tui', '--url', 'http://fixture.invalid'], env: {}, stdin: {}, stdout: {} },
    DEFAULT_PARALLELISM, parseFleetLimitValue, parseFleetSelection, resolveParallelismAlias, stepTeciNodesValue, parseTeciNodesSelection, parseTeciNodesValue, normalizeTeciNodes, createSnapshotOrder, createAwayView, createRuntimeBuilderPage, fetch, stripVTControlCharacters, randomUUID, ...workspaces,
    needsAttention, needsDetails, needsLabel, needsApprovalEndpoint, createNeedsTerminal, readNeedsBell: () => false,
    createOutbox: (options) => createOutbox({ ...options, folder: null }),
    createEmbeddedInstanceManager, embeddedPtyAvailable,
    messageSubscriptionWait, subscriptionWake, workerSubscriptionWait, NOTE_TITLES, emptyReplyNote, isDoneNote,
    ...modelNameHelpers, builtinCatalog,
    ...turnTimeline,
    ...launchCapacityHelpers,
    createViewPasskeyClientBridge, readViewPasskeyConfig, writeViewPasskeyConfig, resolveHarnessStateDir,
    connectStateDir, readGrant,
    candidateOperatorTokens, chooseOperatorToken, OPERATOR_TOKEN_ENV, saveHubCredential, tokenFingerprint, verifyHubHoldsToken,
    fetchRemoteOperatorToken, parseTurnTimeoutSec, parseMaxContinuations, formatDurationSec,
    resolveWorkspaceIsolation, parseIsolationCommandArgs, formatWorkspaceIsolationSummary, requestChangeConfirmation,
    ...modelInstancesHelpers, ...runningGpusHelpers, ...doctorSlotsHelpers, ...leadOpenShellHelpers, ...computeServersHelpers, createLocalVoiceClient,
    setImmediate() {}, clearInterval() {}, setTimeout: () => ({ unref() {} }), clearTimeout() {}, ...globals,
  };
  return vm.runInNewContext(source.slice(0, end).replace(/^import .*;\n/gm, '')
    .replace('fileURLToPath(import.meta.url)', '"/fixture/teharness-tui.mjs"')
    + '\nhubAuth.missUntil = Infinity;\n({ ui, away, buildFrame, cellLen, stripAnsi, handleKey, handleMouseClick, handleSlashCommand, applyHubState, getSpawnVendorsForComputer, getAllModelPickerItems, ensureInstancesView, connectSharedPick, attachInstancesView, installTerminalRestoration, cleanupAndExit, copyableRenderedLine, windowComposerText, get embeddedIm() { return embeddedIm; }, get terminalSuspended() { return terminalSuspended; }, get memoKey() { return mainViewMemo.key; }, selection: { point: selectAtPointer, text: currentSelectionText, paint: highlightSelection } })', context);
}
