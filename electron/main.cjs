const mainStartedAt = Date.now();
const { app, BrowserWindow, ipcMain, session, protocol, dialog, desktopCapturer, safeStorage, clipboard, ClipboardItem, screen, nativeImage, systemPreferences } = require('electron');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');
let startupLogQueue = Promise.resolve();
function startupMark(stage) {
  if (!process.env.ROOMCAST_STARTUP_LOG) return;
  const entry = JSON.stringify({ stage, at: Date.now(), elapsedMs: Date.now() - mainStartedAt, pid: process.pid });
  startupLogQueue = startupLogQueue.then(() => fs.promises.appendFile(process.env.ROOMCAST_STARTUP_LOG, entry + '\n')).catch(() => {});
}
startupMark('main-entry');
const { createChromiumSessionFetch, workerRequest } = require('./worker-client.cjs');
const { resolveRuntimePaths } = require('./runtime-paths.cjs');
const { migratePreferences } = require('./preferences-migration.cjs');
const { installFloatingWindows } = require('./floating-window.cjs');
const { createDesktopLaser, registerDesktopLaserScheme } = require('./desktop-laser.cjs');
registerDesktopLaserScheme(protocol);
const { createWebInvite } = require('./web-invite.cjs');
const { createCampusNetwork } = require('./campus-network.cjs');
const { liveWebContents, ownsWindowEvent } = require('./window-owner.cjs');
const { ObsFixedFpsEngine, validateVideoSettings, waitForObsVirtualCameraAvailable } = require('./obs-fixed-fps.cjs');
const { NativeMedia } = require('./native-media.cjs');
const { createNetworkPermissions } = require('./network-permissions.cjs');
const { ensureObsVirtualCameraRegistration, registrationStatus } = require('./obs-virtualcam-registration.cjs');
const { cleanText: cleanAudioText, normalizeCaptureSources, windowsAudioSources } = require('./windows-sources.cjs');
let service;
let webInvite;
let window;
let campusActive = null;
const campusNetwork = createCampusNetwork({ app, onActive: value => {
  const previous = campusActive;
  campusActive = value;
  if (!value) {
    if (previous && window && !window.isDestroyed()) window.webContents.send('roomcast:campus-ended', previous.lease);
  }
} });
let captureSources = new Map();
let captureSelection = null;
let quitting = false;
let privateSession;
let workerFetch;
const EXIT_GRACE_MS = 5000;
const audioCaptures = new Map();
let LoopbackCapture;
let obsCaptureEngine = null;
let nativeMedia = null;
let nativeMediaStarting = null;
let nativeMediaGeneration = 0;
let networkPermissions = null;

function stopNativeMedia(captureId = '') {
  const current = nativeMedia;
  if (captureId && current && current.captureId !== captureId) return Promise.resolve();
  if (captureId && !current && captureId !== obsCaptureSessionId) return Promise.resolve();
  nativeMediaGeneration += 1;
  nativeMedia = null;
  nativeMediaStarting = null;
  return current?.close() || Promise.resolve();
}
let obsCaptureIdleTimer = null;
let obsCaptureActive = false;
let desktopLaser = null;
let obsVideoPermissionUntil = 0;
let obsCaptureSessionId = '';
let obsCaptureOperationTail = Promise.resolve();
let obsCaptureOperationGeneration = 0;
const obsCaptureOperations = new Set();
const obsCaptureClosures = new Set();

function runObsCaptureOperation(task, { captureId = '' } = {}) {
  const generation = obsCaptureOperationGeneration;
  const operation = { captureId, cancelled: false };
  const assertCurrent = () => {
    if (quitting || operation.cancelled || generation !== obsCaptureOperationGeneration) {
      const error = new Error('OBS 采集操作已取消。');
      error.code = 'OBS_CAPTURE_CANCELLED';
      throw error;
    }
  };
  const cancelled = new Promise((resolve, reject) => {
    operation.cancel = () => { operation.cancelled = true; try { assertCurrent(); } catch (error) { reject(error); } };
  });
  obsCaptureOperations.add(operation);
  const execute = () => { assertCurrent(); return task(assertCurrent); };
  const run = Promise.race([obsCaptureOperationTail.then(execute, execute), cancelled])
    .finally(() => obsCaptureOperations.delete(operation));
  obsCaptureOperationTail = run.catch(() => {});
  return run;
}

function cancelObsCaptureOperations(captureId = '') {
  if (!captureId) {
    obsCaptureOperationGeneration += 1;
    obsCaptureOperationTail = Promise.resolve();
  }
  for (const operation of obsCaptureOperations) {
    if (!captureId || operation.captureId === captureId) operation.cancel();
  }
}

function normalizeObsCaptureId(value) {
  const captureId = typeof value === 'string' ? value.trim() : '';
  return /^[A-Za-z0-9_-]{8,96}$/.test(captureId) ? captureId : '';
}

async function closeObsCaptureEngine({ expectedEngine = null, captureId = '', cancelPending = false } = {}) {
  if (expectedEngine && obsCaptureEngine !== expectedEngine) return { ok: true, stale: true };
  const requestedCaptureId = normalizeObsCaptureId(captureId);
  if (requestedCaptureId && requestedCaptureId !== obsCaptureSessionId) {
    if (cancelPending) cancelObsCaptureOperations(requestedCaptureId);
    return { ok: true, stale: true, activeCaptureId: obsCaptureSessionId || null };
  }

  if (cancelPending) cancelObsCaptureOperations();
  clearTimeout(obsCaptureIdleTimer);
  obsCaptureIdleTimer = null;
  const engine = obsCaptureEngine;
  const closedCaptureId = obsCaptureSessionId;
  void stopNativeMedia(closedCaptureId);
  desktopLaser?.stopObs();
  obsCaptureActive = false;
  obsVideoPermissionUntil = 0;
  obsCaptureSessionId = '';
  obsCaptureEngine = null;
  engine?.retire?.();
  const closing = engine ? engine.close().catch(() => ({ ok: false })) : null;
  if (closing) obsCaptureClosures.add(closing);
  const result = closing ? await closing.finally(() => obsCaptureClosures.delete(closing)) : null;
  return { ok: result?.ok !== false, stale: false, captureId: closedCaptureId || null };
}

function handleObsCaptureUnexpectedExit(engine, details = {}) {
  if (obsCaptureEngine !== engine) return;
  void stopNativeMedia(obsCaptureSessionId);
  cancelObsCaptureOperations();
  const wasActive = obsCaptureActive;
  const endedCaptureId = obsCaptureSessionId;
  desktopLaser?.stopObs();
  clearTimeout(obsCaptureIdleTimer);
  obsCaptureIdleTimer = null;
  obsCaptureActive = false;
  obsVideoPermissionUntil = 0;
  obsCaptureSessionId = '';
  obsCaptureEngine = null;
  if (!wasActive || !window || window.isDestroyed() || window.webContents.isDestroyed()) return;
  window.webContents.send('roomcast:obs-capture-ended', {
    captureId: endedCaptureId || null,
    reason: 'OBS 采集进程意外退出，当前屏幕共享已停止。',
    code: Number.isInteger(details.code) ? details.code : null,
    signal: details.signal ? String(details.signal).slice(0, 32) : '',
  });
}

const TITLEBAR_HEIGHT = 32;
const DEFAULT_TITLEBAR_COLOR = '#78ddbd';
function normalizeTitlebarColor(value) {
  if (typeof value !== 'string') return '';
  const match = value.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!match) return '';
  const raw = match[1].length === 3
    ? [...match[1]].map(character => character + character).join('')
    : match[1];
  return `#${raw.toLowerCase()}`;
}
function normalizeSystemAccentColor(value) {
  if (typeof value !== 'string') return '';
  const raw = value.trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(raw)) return '';
  return `#${raw.slice(0, 6).toLowerCase()}`;
}
function currentSystemAccentColor() {
  if (process.platform !== 'win32') return DEFAULT_TITLEBAR_COLOR;
  try {
    return normalizeSystemAccentColor(systemPreferences.getAccentColor()) || DEFAULT_TITLEBAR_COLOR;
  } catch {
    try { return normalizeSystemAccentColor(systemPreferences.getColor('selected-content-background')) || DEFAULT_TITLEBAR_COLOR; } catch { return DEFAULT_TITLEBAR_COLOR; }
  }
}
function titlebarSymbolColor(color) {
  const normalized = normalizeTitlebarColor(color) || DEFAULT_TITLEBAR_COLOR;
  const red = Number.parseInt(normalized.slice(1, 3), 16);
  const green = Number.parseInt(normalized.slice(3, 5), 16);
  const blue = Number.parseInt(normalized.slice(5, 7), 16);
  const luminance = (0.2126 * red) + (0.7152 * green) + (0.0722 * blue);
  return luminance >= 150 ? '#0b1116' : '#ffffff';
}

function loadLoopbackCapture() {
  if (LoopbackCapture) return LoopbackCapture;
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('当前系统不支持游戏声音捕获（需要 Windows x64）。');
  const addon = app.isPackaged
    ? path.join(process.resourcesPath, 'runtime', 'loopback-capture', 'loopback_capture_addon.node')
    : path.join(__dirname, '..', 'runtime', 'loopback-capture', 'loopback_capture_addon.node');
  if (!fs.existsSync(addon)) throw new Error('Roomcast 游戏声音组件不完整，请重新安装完整版本。');
  ({ LoopbackCapture } = require(addon));
  if (typeof LoopbackCapture !== 'function') throw new Error('Roomcast 游戏声音组件无法加载。');
  return LoopbackCapture;
}

function stopAudioCapture(captureId, reason = '') {
  const active = audioCaptures.get(captureId);
  if (!active) return false;
  audioCaptures.delete(captureId);
  clearInterval(active.watchTimer);
  try { active.capture.stop(); } catch { }
  if (reason && !active.sender.isDestroyed()) active.sender.send('roomcast:audio-capture-ended', { captureId, reason });
  return true;
}

function stopAllAudioCaptures() {
  for (const captureId of [...audioCaptures.keys()]) stopAudioCapture(captureId);
}
async function clearChatSession() {
  if (!privateSession) return;
  await Promise.allSettled([privateSession.clearCache(), privateSession.clearStorageData(), privateSession.clearAuthCache()]);
}
function quitAfterCleanup() {
  if (quitting) return;
  quitting = true;
  try { desktopLaser?.stop(); } catch {}
  const finish = () => {
    if (typeof process.reallyExit === 'function') process.reallyExit(0);
    else process.kill(process.pid, 'SIGTERM');
  };
  const hardExit = setTimeout(finish, EXIT_GRACE_MS);
  try {
    for (const opened of BrowserWindow.getAllWindows()) {
      try { if (!opened.isDestroyed()) opened.hide(); } catch {}
    }
  } catch {}
  const contents = window && !window.isDestroyed() ? window.webContents : null;
  const roomLeft = new Promise(resolve => {
    if (!contents || contents.isDestroyed()) { resolve(); return; }
    const finishNotice = () => {
      clearTimeout(timer);
      ipcMain.removeListener('roomcast:room-exit-ready', onReady);
      resolve();
    };
    const onReady = event => { if (event.sender === contents) finishNotice(); };
    const timer = setTimeout(finishNotice, 850);
    ipcMain.on('roomcast:room-exit-ready', onReady);
    try { contents.send('roomcast:room-closing'); } catch { finishNotice(); }
  });
  try { stopAllAudioCaptures(); } catch {}
  void Promise.allSettled([
    Promise.resolve().then(async () => {
      await closeObsCaptureEngine({ cancelPending: true });
      await Promise.allSettled([...obsCaptureClosures]);
    }),
    roomLeft.then(() => campusNetwork.stop()),
    roomLeft.then(() => service?.close()),
    Promise.resolve().then(() => webInvite?.stop()),
  ]).finally(async () => {
    await Promise.race([clearChatSession(), new Promise(resolve => setTimeout(resolve, 1000))]).catch(() => {});
    clearTimeout(hardExit);
    finish();
  });
}
function inviteFrom(args) {
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.length > 7000) continue;
    try {
      const url = new URL(arg);
      const room = url.pathname.match(/^\/([a-fA-F0-9]{8})\/?$/)?.[1];
      const relay = url.searchParams.get('relay');
      const secret = url.searchParams.get('secret');
      const campus = url.searchParams.get('campus');
      const signal = url.searchParams.get('signal');
      if (url.protocol === 'roomcast:' && url.hostname === 'join' && room
        && /^[A-Za-z0-9_-]{43}$/.test(secret || '')
        && (!relay || /^[A-Za-z0-9_-]{1,6000}$/.test(relay))
        && (!url.searchParams.has('campus') || /^[A-Za-z0-9_-]{43}$/.test(campus || ''))
        && (!signal || /^https:\/\/[^\s]+$/i.test(signal))) {
        const params = new URLSearchParams({ secret });
        for (const [key, value] of [['relay', relay], ['campus', campus], ['signal', signal]]) {
          if (value) params.set(key, value);
        }
        return `roomcast://join/${room.toUpperCase()}?${params}`;
      }
    } catch { }
  }
  return '';
}
let pendingInvite = inviteFrom(process.argv);
const physicalDirect = process.platform === 'win32' && process.arch === 'x64' &&
  (require('../package.json').roomcastNetworkMode === 'physical-direct' ||
   process.argv.includes('--physical-direct') || process.env.ROOMCAST_PHYSICAL_DIRECT === '1');
const roomcastProfile = process.env.ROOMCAST_PROFILE_DIR || app.getPath('userData');
fs.mkdirSync(roomcastProfile, { recursive: true });
app.setPath('userData', roomcastProfile);
app.setPath('sessionData', roomcastProfile);
app.setAppLogsPath(path.join(roomcastProfile, 'logs'));
const gpuPreferencesPath = path.join(app.getPath('userData'), 'gpu-preferences.json');
function readGpuPreferences() {
  try {
    const parsed = JSON.parse(fs.readFileSync(gpuPreferencesPath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return { hardwareAcceleration: parsed.hardwareAcceleration !== false };
    }
  } catch { }
  return { hardwareAcceleration: true };
}
function writeGpuPreferences(next) {
  const payload = { hardwareAcceleration: next?.hardwareAcceleration !== false };
  fs.mkdirSync(path.dirname(gpuPreferencesPath), { recursive: true });
  const temp = `${gpuPreferencesPath}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(temp, gpuPreferencesPath);
  return payload;
}
const initialGpuPreferences = readGpuPreferences();
const activeHardwareAcceleration = initialGpuPreferences.hardwareAcceleration;
if (!activeHardwareAcceleration) {
  app.disableHardwareAcceleration();
}
app.commandLine.appendSwitch('force-color-profile', 'srgb');
const allowParallelInstance = process.env.ROOMCAST_ALLOW_PARALLEL_INSTANCE === '1';
const locked = allowParallelInstance || app.requestSingleInstanceLock();
if (!locked) app.quit();
else {
  app.on('second-instance', (_event, argv) => {
    const roomId = inviteFrom(argv);
    if (window) { if (window.isMinimized()) window.restore(); window.focus(); if (roomId) window.webContents.send('roomcast:invite', roomId); }
    else if (roomId) pendingInvite = roomId;
  });
  app.whenReady().then(async () => {
    startupMark('app-ready');
    try {
      const runtimePaths = resolveRuntimePaths({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        projectDir: path.resolve(__dirname, '..'),
        dataDir: process.env.ROOMCAST_DATA_DIR || path.join(roomcastProfile, 'data'),
      });

      const obsRuntimePreflightRequested = String(process.env.ROOMCAST_OBS_PREFLIGHT_RESULT || '').trim();
      const obsRuntimePreflightResult = obsRuntimePreflightRequested ? path.resolve(obsRuntimePreflightRequested) : '';
      const obsRuntimePreflightTempRoot = path.resolve(app.getPath('temp'));
      const obsRuntimePreflightRelative = obsRuntimePreflightResult
        ? path.relative(obsRuntimePreflightTempRoot, obsRuntimePreflightResult)
        : '';
      const obsRuntimePreflightAllowed = Boolean(
        obsRuntimePreflightResult
        && (obsRuntimePreflightRelative === '' || (!obsRuntimePreflightRelative.startsWith('..') && !path.isAbsolute(obsRuntimePreflightRelative))),
      );
      if (obsRuntimePreflightAllowed) {
        const preflightEngine = new ObsFixedFpsEngine({
          runtimeRoot: runtimePaths.runtimeRoot,
          dataRoot: app.getPath('userData'),
          port: 4457,
          allowBundleOverride: !app.isPackaged,
        });
        const report = {
          ok: false,
          appIsPackaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
          execPath: process.execPath,
          runtimeRoot: runtimePaths.runtimeRoot,
          dataRoot: app.getPath('userData'),
        };
        try {
          const prepared = await preflightEngine.prepare();
          Object.assign(report, {
            ok: true,
            prepared,
          });
        } catch (error) {
          Object.assign(report, {
            ok: false,
            error: String(error?.message || error),
            code: String(error?.code || ''),
            diagnostics: Array.isArray(error?.diagnostics) ? error.diagnostics : [],
          });
        } finally {
          await preflightEngine.close().catch(() => {});
          try {
            fs.mkdirSync(path.dirname(obsRuntimePreflightResult), { recursive: true });
            fs.writeFileSync(obsRuntimePreflightResult, JSON.stringify(report, null, 2), 'utf8');
          } catch { }
          app.quit();
        }
        return;
      }

      const rootDir = runtimePaths.dataRoot;
      const getObsCaptureEngine = () => {
        if (!obsCaptureEngine) {
          let engine;
          engine = new ObsFixedFpsEngine({
            runtimeRoot: runtimePaths.runtimeRoot,
            dataRoot: app.getPath('userData'),
            port: 4457,
            allowBundleOverride: !app.isPackaged,
            onUnexpectedExit: details => handleObsCaptureUnexpectedExit(engine, details),
          });
          obsCaptureEngine = engine;
        }
        return obsCaptureEngine;
      };
      const scheduleObsCaptureIdleClose = () => {
        clearTimeout(obsCaptureIdleTimer);
        const expectedEngine = obsCaptureEngine;
        obsCaptureIdleTimer = setTimeout(() => {
          void runObsCaptureOperation(async () => {
            if (!obsCaptureActive && obsCaptureEngine === expectedEngine) {
              await closeObsCaptureEngine({ expectedEngine });
            }
          }).catch(() => {});
        }, 45_000);
      };
      const windowStatePath = path.join(app.getPath('userData'), 'window-state.json');
      const preferencesPath = path.join(app.getPath('userData'), 'preferences.bin');
      const themePreferencesPath = path.join(app.getPath('userData'), 'theme-preferences.json');
      const legacyThemePreferencesPath = path.join(rootDir, 'theme-preferences.json');
      const preferenceKeys = new Set(['shareSettings', 'relaySettings', 'audioDevices', 'playbackVolume', 'nickname', 'server', 'autoCheckUpdates', 'dismissedUpdateVersion', 'avatar', 'voiceSettings', 'panelWidths', 'appearance', 'gpuSettings']);
      let preferences = {};
      let themePreferences = {};
      let loadedThemeFromStablePath = false;
      try {
        const parsed = JSON.parse(fs.readFileSync(themePreferencesPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          themePreferences = parsed;
          loadedThemeFromStablePath = true;
        }
      } catch { }
      if (!loadedThemeFromStablePath) {
        try {
          const parsed = JSON.parse(fs.readFileSync(legacyThemePreferencesPath, 'utf8'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) themePreferences = parsed;
        } catch { }
      }
      try {
        const encrypted = fs.readFileSync(preferencesPath);
        preferences = JSON.parse(safeStorage.decryptString(encrypted));
      } catch { }
      const savePreferences = () => {
        const encoded = JSON.stringify(preferences);
        if (encoded.length > 65536 + 170000 || !safeStorage.isEncryptionAvailable()) return false;
        try {
          fs.mkdirSync(path.dirname(preferencesPath), { recursive: true });
          const temporary = `${preferencesPath}.tmp`;
          fs.writeFileSync(temporary, safeStorage.encryptString(encoded));
          fs.renameSync(temporary, preferencesPath);
          return true;
        } catch { return false; }
      };
      const saveThemePreferences = () => {
        const themeMode = themePreferences.themeMode === 'windows' ? 'windows' : 'custom';
        const themeColor = normalizeTitlebarColor(themePreferences.themeColor) || DEFAULT_TITLEBAR_COLOR;
        const encoded = JSON.stringify({ themeMode, themeColor });
        try {
          fs.mkdirSync(path.dirname(themePreferencesPath), { recursive: true });
          const temporary = `${themePreferencesPath}.tmp`;
          fs.writeFileSync(temporary, encoded, 'utf8');
          fs.renameSync(temporary, themePreferencesPath);
          return true;
        } catch { return false; }
      };
      const migration = migratePreferences(preferences);
      preferences = migration.preferences;
      if (migration.changed) savePreferences();
      if (!themePreferences.themeMode && (preferences.themeMode === 'windows' || preferences.themeMode === 'custom')) themePreferences.themeMode = preferences.themeMode;
      if (!themePreferences.themeColor && normalizeTitlebarColor(preferences.themeColor)) themePreferences.themeColor = normalizeTitlebarColor(preferences.themeColor);
      themePreferences.themeMode = themePreferences.themeMode === 'windows' ? 'windows' : 'custom';
      themePreferences.themeColor = normalizeTitlebarColor(themePreferences.themeColor) || DEFAULT_TITLEBAR_COLOR;
      saveThemePreferences();

      const preferredCaptureBackend = preferences?.shareSettings?.captureBackend === 'native' ? 'native' : 'obs';
      networkPermissions = createNetworkPermissions({ app, runtimeRoot: runtimePaths.runtimeRoot });
      const networkSetupScript = await networkPermissions.prepare();
      let networkSetupBundled = false;
      if (process.platform === 'win32' && app.isPackaged && preferredCaptureBackend === 'obs') {
        let startupRegistration;
        const logBootstrapFailure = error => {
          startupMark('obs-vcam-prewindow-unavailable');
          try {
            const logPath = path.join(app.getPath('userData'), 'obs-startup-diagnostics.log');
            if (fs.existsSync(logPath) && fs.statSync(logPath).size > 64 * 1024) fs.writeFileSync(logPath, '');
            fs.appendFileSync(logPath, `${new Date().toISOString()} ${String(error?.message || error)}\n`);
          } catch { }
        };
        try {
          startupRegistration = registrationStatus();
        } catch (error) { logBootstrapFailure(error); }
        if (startupRegistration && !startupRegistration.roomcastReady) {
          const bootstrapEngine = new ObsFixedFpsEngine({
            runtimeRoot: runtimePaths.runtimeRoot,
            dataRoot: app.getPath('userData'),
            port: 4457,
            allowBundleOverride: false,
          });
          try {
            networkPermissions.record('obs-registration', 'requested');
            const bootstrapRegistration = await ensureObsVirtualCameraRegistration({
              engine: bootstrapEngine,
              dataRoot: app.getPath('userData'),
              networkSetupScript,
              onElevation: () => {
                networkSetupBundled = Boolean(networkSetupScript);
                if (networkSetupBundled) networkPermissions.beginAttempt('bundled-elevation-requested');
              },
            });
            if (!bootstrapRegistration.installedByRoomcast) networkSetupBundled = false;
            networkPermissions.record('obs-registration', 'completed');
            startupMark(bootstrapRegistration?.installedByRoomcast ? 'obs-vcam-prewindow-installed' : 'obs-vcam-prewindow-ready');
          } catch (error) {
            networkPermissions.record('obs-registration', 'failed', error.code);
            logBootstrapFailure(error);
          } finally {
            if (networkSetupBundled) await networkPermissions.complete('bundled-registration-finished');
            await bootstrapEngine.close().catch(() => {});
          }
        }
      }

      if (networkSetupScript && !networkSetupBundled) await networkPermissions.install();

      let savedWindow = {};
      try { savedWindow = JSON.parse(fs.readFileSync(windowStatePath, 'utf8')); } catch { }
      const savedBounds = savedWindow?.bounds || {};
      privateSession = session.fromPartition('roomcast-private', { cache: false });
      workerFetch = createChromiumSessionFetch(privateSession);
      const initialTitlebarColor = themePreferences.themeMode === 'windows'
        ? currentSystemAccentColor()
        : themePreferences.themeColor;
      startupMark('create-window-start');
      window = new BrowserWindow({
        width: Number.isFinite(savedBounds.width) ? Math.max(920, savedBounds.width) : 1460,
        height: Number.isFinite(savedBounds.height) ? Math.max(640, savedBounds.height) : 930,
        ...(Number.isFinite(savedBounds.x) ? { x: savedBounds.x } : {}),
        ...(Number.isFinite(savedBounds.y) ? { y: savedBounds.y } : {}),
        minWidth: 920, minHeight: 640, title: '同屏 Roomcast', backgroundColor: '#11151c',
        ...(process.platform === 'win32' ? {
          titleBarStyle: 'hidden',
          titleBarOverlay: {
            color: initialTitlebarColor,
            symbolColor: titlebarSymbolColor(initialTitlebarColor),
            height: TITLEBAR_HEIGHT,
          },
          accentColor: false,
        } : {}),
        show: false,
        autoHideMenuBar: true,
        webPreferences: { session: privateSession,
          additionalArguments: fs.existsSync(path.join(runtimePaths.runtimeRoot, 'runtime/native-ice/RoomcastNativeIce.exe'))
            ? ['--roomcast-native-ice', ...(physicalDirect ? ['--roomcast-physical-direct'] : [])] : [],
          preload: path.join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false, backgroundThrottling: false },
      });
      startupMark('create-window-end');
      window.once('show', () => startupMark('window-show'));
      window.webContents.once('dom-ready', () => startupMark('dom-ready'));
      window.webContents.once('did-finish-load', () => startupMark('did-finish-load'));
      window.show();
      startupMark('service-import-start');
      const { startServer } = await import(pathToFileURL(path.join(__dirname, '..', 'server', 'index.mjs')).href);
      const { normalizeWorkerOrigin, normalizeRelaySettings } = await import(pathToFileURL(path.join(__dirname, 'worker-origin.mjs')).href);
      startupMark('service-import-end');
      const localCoordinatorToken = randomUUID();
      service = await startServer({
        rootDir,
        host: '127.0.0.1',
        trustedLocalToken: localCoordinatorToken,
        ...(!process.env.PORT ? { port: 0 } : {}),
      });
      await privateSession.cookies.set({
        url: service.url,
        name: 'roomcast_internal_auth',
        value: localCoordinatorToken,
        httpOnly: true,
        sameSite: 'strict',
        path: '/',
      });
      startupMark('service-ready');
      const trusted = url => { try { return new URL(url).origin === service.url; } catch { return false; } };
      desktopLaser = createDesktopLaser({ app, BrowserWindow, ipcMain, screen, session, isOwner: event => ownsWindowEvent(event, window, trusted) });
      webInvite = createWebInvite({
        viewerUrl: process.env.ROOMCAST_WEB_VIEWER_URL || undefined,
        onState: state => { if (window && !window.isDestroyed()) window.webContents.send('roomcast:web-invite-state', state); },
      });
      let playerWindowBounds = null;
      const defaultPlayerBounds = () => {
        const workArea = screen.getDisplayMatching(window.getBounds()).workArea;
        const width = Math.min(1460, Math.max(920, Math.floor(workArea.width * 0.9)));
        const height = Math.min(930, Math.max(640, Math.floor(workArea.height * 0.9)));
        return { x: workArea.x + Math.round((workArea.width - width) / 2), y: workArea.y + Math.round((workArea.height - height) / 2), width, height };
      };
      const validPlayerBounds = bounds => {
        if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) || bounds.width < 920 || bounds.height < 640) return false;
        const area = screen.getDisplayMatching(bounds).workArea;
        return bounds.width < area.width * 0.97 && bounds.height < area.height * 0.97;
      };
      privateSession.setPermissionRequestHandler((contents, permission, callback, details) => {
        const mediaTypes = details.mediaTypes || [];
        const owner = liveWebContents(window);
        const ownWindow = Boolean(owner) && contents === owner && trusted(details.requestingUrl || contents.getURL());
        const obsVideoLease = permission === 'media'
          && mediaTypes.includes('video')
          && !mediaTypes.includes('audio')
          && Date.now() <= obsVideoPermissionUntil;
        callback(ownWindow && (permission === 'fullscreen' || permission === 'display-capture' || (permission === 'media' && (!mediaTypes.includes('video') || obsVideoLease))));
      });
      privateSession.setPermissionCheckHandler((contents, permission, origin) => {
        const owner = liveWebContents(window);
        return Boolean(owner) && contents === owner && trusted(origin) && ['media', 'display-capture', 'fullscreen'].includes(permission);
      });
      privateSession.setDisplayMediaRequestHandler(async (request, callback) => {
        const selection = captureSelection;
        captureSelection = null;
        const owner = liveWebContents(window);
        if (!owner || !selection || Date.now() - selection.at > 10000 || request.frame !== owner.mainFrame || !trusted(request.securityOrigin)) return callback(null);
        const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } }).catch(() => []);
        const source = sources.find(item => item.id === selection.id);
        if (!source) return callback(null);
        desktopLaser.selectNative(source);
        callback({ video: source, ...(selection.audio && request.audioRequested ? { audio: 'loopback' } : {}) });
      });
      installFloatingWindows(window, trusted);
      window.webContents.on('render-process-gone', () => {
        desktopLaser?.stop();
        void campusNetwork.stop();
        stopAllAudioCaptures();
        void closeObsCaptureEngine({ cancelPending: true }).catch(() => {});
      });
      window.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) desktopLaser?.stop();
        if (isMainFrame && !isInPlace) void campusNetwork.stop();
        if (isMainFrame && !isInPlace && obsCaptureEngine) {
          void closeObsCaptureEngine({ cancelPending: true }).catch(() => {});
        }
      });
      window.webContents.on('will-navigate', (event, url) => { if (!trusted(url)) event.preventDefault(); });
      let saveTimer;
      const writeWindowState = () => {
        if (!window || window.isDestroyed()) return;
        const value = { bounds: window.getNormalBounds(), maximized: window.isMaximized() };
        try { fs.mkdirSync(path.dirname(windowStatePath), { recursive: true }); fs.writeFileSync(windowStatePath, JSON.stringify(value)); } catch { }
      };
      const saveWindowState = () => { clearTimeout(saveTimer); saveTimer = setTimeout(writeWindowState, 250); };
      window.on('resize', saveWindowState);
      window.on('move', saveWindowState);
      window.on('maximize', saveWindowState);
      window.on('unmaximize', saveWindowState);
      const closeWindow = event => {
        event?.preventDefault?.();
        clearTimeout(saveTimer);
        quitAfterCleanup();
        try { writeWindowState(); } catch {}
      };
      if (process.platform === 'win32') {
        window.hookWindowMessage(0x0010, closeWindow);
        window.hookWindowMessage(0x0112, wParam => {
          if ((wParam.readUInt32LE(0) & 0xfff0) === 0xf060) closeWindow();
        });
      }
      window.on('close', closeWindow);
      ipcMain.on('roomcast:system-accent-color-get', event => {
        const allowed = owns(event, window);
        event.returnValue = allowed ? currentSystemAccentColor() : DEFAULT_TITLEBAR_COLOR;
      });
      const handleSystemAccentChanged = (_event, color) => {
        const next = normalizeSystemAccentColor(color) || currentSystemAccentColor();
        if (window && !window.isDestroyed()) window.webContents.send('roomcast:system-accent-color-changed', next);
      };
      if (process.platform === 'win32') systemPreferences.on('accent-color-changed', handleSystemAccentChanged);
      window.once('closed', () => {
        if (process.platform === 'win32') systemPreferences.removeListener('accent-color-changed', handleSystemAccentChanged);
      });
      ipcMain.on('roomcast:titlebar-theme', (event, value) => {
        if (
          !owns(event, window) ||
          process.platform !== 'win32'
        ) return;
        const color = normalizeTitlebarColor(value);
        if (!color || !window || window.isDestroyed()) return;
        window.setTitleBarOverlay({
          color,
          symbolColor: titlebarSymbolColor(color),
          height: TITLEBAR_HEIGHT,
        });
        window.setAccentColor(false);
      });
      ipcMain.handle('roomcast:copy-text', (event, value) => {
        if (!owns(event, window)) throw new Error('不允许此窗口写入剪贴板。');
        if (typeof value !== 'string' || value.length < 1 || value.length > 20_000) throw new Error('复制内容格式错误。');
        clipboard.writeText(value);
        return { ok: true };
      });
      ipcMain.handle('roomcast:web-invite-start', event => {
        if (!owns(event, window)) throw new Error('不允许此窗口开启网页入口。');
        return webInvite.start();
      });
      ipcMain.handle('roomcast:campus-start', async (event, value) => {
        if (!owns(event, window)) throw new Error('不允许此窗口开启校园互联。');
        networkPermissions?.record('campus', 'start-requested');
        try {
          const result = await campusNetwork.start(value);
          networkPermissions?.record('campus', 'started');
          return result;
        }
        catch (error) {
          networkPermissions?.record('campus', 'failed', error.campusFailure?.stage || error.code);
          return { failure: error.campusFailure || { stage: 'unknown', code: '' } };
        }
      });
      ipcMain.handle('roomcast:network-diagnostics', event => {
        if (!owns(event, window)) throw new Error('不允许此窗口读取网络诊断。');
        return networkPermissions?.collectDiagnostics() || null;
      });
      ipcMain.handle('roomcast:network-prepare', async event => {
        if (!owns(event, window)) throw new Error('不允许此窗口准备网络权限。');
        await networkPermissions?.install({ retry: true });
        return networkPermissions?.diagnostics().state || null;
      });
      ipcMain.handle('roomcast:campus-stop', (event, lease) => {
        if (!owns(event, window) || typeof lease !== 'string' || !lease) throw new Error('校园互联会话无效。');
        networkPermissions?.record('campus', 'stop-requested');
        return campusNetwork.stop(lease);
      });
      ipcMain.handle('roomcast:web-invite-stop', event => {
        if (!owns(event, window)) throw new Error('不允许此窗口关闭网页入口。');
        return webInvite.stop();
      });
      ipcMain.handle('roomcast:gpu-config-get', event => {
        if (!owns(event, window)) throw new Error('不允许此窗口读取图形加速配置。');
        return {
          hardwareAcceleration: readGpuPreferences().hardwareAcceleration,
          activeHardwareAcceleration,
        };
      });
      ipcMain.handle('roomcast:gpu-hw-accel-set', (event, enabled) => {
        if (!owns(event, window)) throw new Error('不允许此窗口修改图形加速配置。');
        return {
          ...writeGpuPreferences({ hardwareAcceleration: enabled !== false }),
          activeHardwareAcceleration,
        };
      });
      ipcMain.handle('roomcast:app-relaunch', event => {
        if (!owns(event, window)) throw new Error('不允许此窗口重启应用。');
        app.relaunch({
          args: process.argv.slice(1),
          ...(app.isPackaged && process.env.PORTABLE_EXECUTABLE_FILE
            ? { execPath: process.env.PORTABLE_EXECUTABLE_FILE } : {}),
        });
        setTimeout(() => quitAfterCleanup(), 80);
        return true;
      });
      const sendWindowActivity = () => {
        if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return;
        const visible = window.isVisible() && !window.isMinimized();
        const focused = visible && window.isFocused();
        window.webContents.send('roomcast:window-activity', { visible, focused });
      };
      window.on('focus', sendWindowActivity);
      window.on('blur', sendWindowActivity);
      window.on('minimize', sendWindowActivity);
      window.on('restore', sendWindowActivity);
      window.on('show', sendWindowActivity);
      window.on('hide', sendWindowActivity);
      const owns = (event, candidate) => ownsWindowEvent(event, candidate, trusted);
      require('./share-wake-lock.cjs').installShareWakeLock({ ipcMain, owns, window });
      require('./native-ice.cjs').installNativeIce({ ipcMain, owns, window, runtimeRoot: runtimePaths.runtimeRoot, physicalDirect });
      const requireMainWindow = (event, reason) => {
        if (!owns(event, window)) throw new Error(reason);
      };
      ipcMain.handle('roomcast:update-check', async event => {
        requireMainWindow(event, '不允许此窗口检查更新。');
        throw new Error('当前版本尚未连接更新通道。');
      });
      ipcMain.handle('roomcast:update-target', async event => {
        requireMainWindow(event, '不允许此窗口读取更新方式。');
        return { kind: 'campus-lab', supported: false, reason: '当前版本尚未连接更新通道。' };
      });
      ipcMain.handle('roomcast:update-start', async event => {
        requireMainWindow(event, '不允许此窗口启动自动更新。');
        return { ok: false, unsupported: true, reason: '当前版本尚未连接更新通道。' };
      });
      const updateFailureMarkerPath = path.join(app.getPath('userData'), 'update-failed.txt');
      ipcMain.handle('roomcast:update-last-failure', event => {
        requireMainWindow(event, '不允许此窗口读取更新失败记录。');
        let marker = '';
        try { marker = fs.readFileSync(updateFailureMarkerPath, 'utf8'); } catch { return null; }
        try { fs.rmSync(updateFailureMarkerPath, { force: true }); } catch { }
        const [version = '', workDir = ''] = String(marker).split(/\r?\n/);
        return { version, workDir, logPath: workDir ? path.join(workDir, 'apply.log') : '' };
      });
      ipcMain.handle('roomcast:update-open-page', async event => {
        requireMainWindow(event, '不允许此窗口打开发布页。');
        return { ok: false, reason: '当前版本尚未连接更新通道。' };
      });
      ipcMain.handle('roomcast:copy-image', async (event, value) => {
        if (!owns(event, window)) throw new Error('不允许此窗口写入图片剪贴板。');
        const bytes = value instanceof Uint8Array
          ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
          : ArrayBuffer.isView(value)
            ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
            : value instanceof ArrayBuffer
              ? Buffer.from(value)
              : null;
        if (!bytes || bytes.length < 1 || bytes.length > 96 * 1024 * 1024) throw new Error('复制图片数据无效。');
        const image = nativeImage.createFromBuffer(bytes);
        if (image.isEmpty()) throw new Error('无法解析要复制的图片。');
        if (typeof clipboard.writeImage === 'function') {
          await Promise.resolve(clipboard.writeImage(image));
        } else if (typeof clipboard.write === 'function' && typeof ClipboardItem === 'function') {
          const png = image.toPNG();
          await clipboard.write([new ClipboardItem({
            'image/png': new Blob([png], { type: 'image/png' }),
          })]);
        } else {
          throw new Error('当前 Electron 版本不支持写入图片剪贴板。');
        }
        return { ok: true };
      });
      ipcMain.handle('roomcast:save-image', async (event, value, suggestedName) => {
        if (!owns(event, window)) throw new Error('不允许此窗口保存图片。');
        const bytes = value instanceof Uint8Array
          ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
          : ArrayBuffer.isView(value)
            ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
            : value instanceof ArrayBuffer
              ? Buffer.from(value)
              : null;
        if (!bytes || bytes.length < 1 || bytes.length > 96 * 1024 * 1024) throw new Error('保存图片数据无效。');
        const image = nativeImage.createFromBuffer(bytes);
        if (image.isEmpty()) throw new Error('无法解析要保存的图片。');
        const safeBase = String(suggestedName || `roomcast-image-${Date.now()}.png`)
          .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
          .replace(/\.[^.]+$/, '')
          .trim() || `roomcast-image-${Date.now()}`;
        const result = await dialog.showSaveDialog(window, {
          title: '保存图片',
          defaultPath: `${safeBase}.png`,
          filters: [{ name: 'PNG 图片', extensions: ['png'] }],
        });
        if (result.canceled || !result.filePath) return { ok: false, canceled: true };
        await fs.promises.writeFile(result.filePath, bytes);
        return { ok: true, canceled: false };
      });
      ipcMain.handle('roomcast:audio-sources', async event => {
        if (!owns(event, window)) throw new Error('不允许此窗口枚举声音来源。');
        return windowsAudioSources();
      });
      ipcMain.handle('roomcast:audio-capture-start', async (event, payload) => {
        if (!owns(event, window)) throw new Error('不允许此窗口捕获声音。');
        const mode = payload?.mode;
        const processId = Number(payload?.processId);
        if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !['system', 'application', 'exclude'].includes(mode)) throw new Error('声音捕获参数无效。');
        if (mode === 'application' || mode === 'exclude') {
          if (!Number.isInteger(processId) || processId <= 0) throw new Error('请选择有效的声音应用。');
          try { process.kill(processId, 0); }
          catch (error) {
            if (error?.code === 'ESRCH') throw new Error('所选游戏或应用已经退出，请刷新后重试。');
          }
        }
        stopAllAudioCaptures();
        const Capture = loadLoopbackCapture();
        const capture = new Capture();
        const captureId = randomUUID();
        const sender = event.sender;
        const active = { capture, sender, processId: mode === 'system' ? 0 : processId, watchTimer: null };
        audioCaptures.set(captureId, active);
        const onData = chunk => {
          if (!audioCaptures.has(captureId) || sender.isDestroyed()) return void stopAudioCapture(captureId);
          if (!Buffer.isBuffer(chunk) || chunk.length === 0 || chunk.length > 1024 * 1024) return;
          sender.send('roomcast:audio-capture-data', { captureId, chunk });
        };
        try {
          if (mode === 'application') capture.start(processId, true, onData);
          else capture.start(mode === 'exclude' ? processId : process.pid, false, onData);
        } catch (error) {
          stopAudioCapture(captureId);
          throw new Error(`无法启动游戏声音捕获：${cleanAudioText(error?.message, 300)}`);
        }
        if (mode === 'application' || mode === 'exclude') {
          active.watchTimer = setInterval(() => {
            try { process.kill(processId, 0); }
            catch (error) { if (error?.code === 'ESRCH') stopAudioCapture(captureId, mode === 'exclude' ? '被排除的应用已退出，请重新选择共享声音。' : '所选游戏或应用已退出，声音共享已停止。'); }
          }, 1500);
          active.watchTimer.unref?.();
        }
        return { captureId, sampleRate: 48000, channels: 2, sampleFormat: 's16le' };
      });
      ipcMain.handle('roomcast:audio-capture-stop', (event, captureId) => {
        if (!owns(event, window)) throw new Error('不允许此窗口停止声音捕获。');
        if (typeof captureId !== 'string' || !/^[a-f0-9-]{36}$/i.test(captureId)) throw new Error('声音捕获会话无效。');
        const active = audioCaptures.get(captureId);
        if (active && active.sender !== event.sender) throw new Error('声音捕获会话不属于当前窗口。');
        return { ok: stopAudioCapture(captureId) };
      });
      ipcMain.handle('roomcast:local', async (event, action, payload) => {
        if (!owns(event, window)) throw new Error('不允许此窗口执行本地服务操作');
        if (typeof action !== 'string' || action.length > 64 || (payload !== undefined && (!payload || typeof payload !== 'object' || Array.isArray(payload)))) throw new Error('IPC 请求格式错误');
        if (payload && JSON.stringify(payload).length > 96_000) throw new Error('IPC 请求过大');
        if (action === 'relay:ice') {
          const saved = preferences.relaySettings && typeof preferences.relaySettings === 'object' ? preferences.relaySettings : {};
          const endpoint = typeof payload?.endpoint === 'string' ? payload.endpoint.trim() : '';
          const origin = normalizeWorkerOrigin(endpoint);
          const savedOrigin = normalizeWorkerOrigin(saved.endpoint);
          if (!origin) throw new Error('中继地址必须是安全的 HTTPS Worker 根域名。');
          if (origin !== savedOrigin || typeof saved.accessKey !== 'string' || saved.accessKey.length < 16 || saved.accessKey.length > 512) throw new Error('请先保存有效的 Worker 访问密钥。');
          const data = await workerRequest({ workerUrl: origin, accessKey: saved.accessKey }, '/', { ttl: 3600 }, { fetchImpl: workerFetch, timeoutMs: 12_000, retries: 0 });
          const input = Array.isArray(data.iceServers) ? data.iceServers : Array.isArray(data) ? data : [];
          const iceServers = input.slice(0, 8).flatMap(item => {
            const urls = (Array.isArray(item?.urls) ? item.urls : [item?.urls]).filter(value => typeof value === 'string' && /^(stun|turn|turns):/i.test(value) && value.length <= 512);
            if (!urls.length) return [];
            const clean = { urls: urls.length === 1 ? urls[0] : urls };
            if (urls.some(value => /^turns?:/i.test(value))) {
              if (typeof item.username !== 'string' || typeof item.credential !== 'string' || item.username.length > 512 || item.credential.length > 512) return [];
              clean.username = item.username; clean.credential = item.credential;
            }
            return [clean];
          });
          if (!iceServers.some(item => (Array.isArray(item.urls) ? item.urls : [item.urls]).some(value => /^turns?:/i.test(value)))) throw new Error('中继服务没有返回可用的 TURN 地址。');
          return { ok: true, iceServers, expiresAt: Date.now() + 3_600_000 };
        }
        throw new Error('不允许的本地服务操作');
      });
      ipcMain.on('roomcast:theme-settings-get', event => {
        const allowed = owns(event, window);
        if (!allowed) return void (event.returnValue = { mode: 'custom', color: DEFAULT_TITLEBAR_COLOR });
        event.returnValue = {
          mode: themePreferences.themeMode === 'windows' ? 'windows' : 'custom',
          color: normalizeTitlebarColor(themePreferences.themeColor) || DEFAULT_TITLEBAR_COLOR,
        };
      });
      ipcMain.on('roomcast:theme-settings-set', (event, payload) => {
        const allowed = owns(event, window);
        if (!allowed || !payload || typeof payload !== 'object' || Array.isArray(payload)) return void (event.returnValue = false);
        const nextMode = payload.mode === 'windows' ? 'windows' : 'custom';
        const nextColor = normalizeTitlebarColor(payload.color);
        if (!nextColor) return void (event.returnValue = false);
        themePreferences = { themeMode: nextMode, themeColor: nextColor };
        const saved = saveThemePreferences();
        if (saved && window && !window.isDestroyed() && process.platform === 'win32') {
          const activeColor = nextMode === 'windows' ? currentSystemAccentColor() : nextColor;
          try { window.setTitleBarOverlay({ color: activeColor, symbolColor: titlebarSymbolColor(activeColor), height: TITLEBAR_HEIGHT }); } catch { }
        }
        event.returnValue = saved;
      });
      ipcMain.on('roomcast:preference-get', (event, key) => {
        const allowed = owns(event, window) && preferenceKeys.has(key);
        if (!allowed) return void (event.returnValue = undefined);
        if (key === 'relaySettings' && preferences[key] && typeof preferences[key] === 'object') {
          const { accessKey, ...safe } = preferences[key];
          return void (event.returnValue = { ...safe, accessKey: '', hasAccessKey: typeof accessKey === 'string' && accessKey.length >= 16 });
        }
        event.returnValue = preferences[key];
      });
      ipcMain.on('roomcast:preference-set', (event, payload) => {
        const allowed = owns(event, window)
          && payload && preferenceKeys.has(payload.key);
        if (!allowed) return void (event.returnValue = false);
        const previous = preferences[payload.key];
        try {
          const serialized = JSON.stringify(payload.value);
          if (serialized.length > (payload.key === 'avatar' ? 170000 : 12000)) return void (event.returnValue = false);
          if (payload.key === 'relaySettings') {
            const previous = preferences.relaySettings && typeof preferences.relaySettings === 'object' ? preferences.relaySettings : {};
            const next = payload.value && typeof payload.value === 'object' && !Array.isArray(payload.value) ? payload.value : {};
            preferences.relaySettings = normalizeRelaySettings(next, previous);
          } else preferences[payload.key] = payload.value;
          const saved = savePreferences();
          if (!saved) preferences[payload.key] = previous;
          event.returnValue = saved;
        } catch { preferences[payload.key] = previous; event.returnValue = false; }
      });
      ipcMain.handle('roomcast:capture-sources', async event => {
        if (!owns(event, window)) throw new Error('不允许此窗口枚举屏幕');
        const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } });
        const normalized = normalizeCaptureSources(sources);
        captureSources = new Map(normalized.map(item => [item.id, sources.find(source => source.id === item.id)]));
        return normalized;
      });
      ipcMain.handle('roomcast:obs-capture-sources', async (event, payload = {}) => {
        if (!owns(event, window)) throw new Error('不允许此窗口枚举 OBS 采集源。');
        const settings = validateVideoSettings(payload);
        return runObsCaptureOperation(async assertCurrent => {
          const engine = getObsCaptureEngine();
          try {
            await engine.prepare();
            assertCurrent();
            networkPermissions?.record('obs', 'source-list-start');
            await engine.launch(settings);
            assertCurrent();
            const value = await engine.sources();
            assertCurrent();
            scheduleObsCaptureIdleClose();
            return {
              ok: true,
              monitors: (value.monitors || []).slice(0, 32),
              windows: (value.windows || []).filter(item => !/(?:Roomcast|obs64\.exe)/i.test(String(item?.name || ''))).slice(0, 256),
            };
          } catch (error) {
            await closeObsCaptureEngine({ expectedEngine: engine });
            return {
              ok: false,
              fallbackNative: false,
              phase: 'sources',
              message: `OBS 来源读取失败：${String(error?.message || 'OBS 采集初始化失败。')}`,
            };
          }
        });
      });
      ipcMain.handle('roomcast:obs-capture-start', async (event, payload = {}) => {
        if (!owns(event, window)) throw new Error('不允许此窗口启动 OBS 采集。');
        const settings = validateVideoSettings(payload);
        const type = payload?.sourceType === 'monitor' ? 'monitor' : payload?.sourceType === 'window' ? 'window' : '';
        const id = typeof payload?.sourceId === 'string' ? payload.sourceId.trim().slice(0, 4096) : '';
        if (!type || !id) throw new Error('OBS 采集源无效。');
        const requestedCaptureId = normalizeObsCaptureId(payload?.captureId) || randomUUID();
        return runObsCaptureOperation(async assertCurrent => {
          clearTimeout(obsCaptureIdleTimer);
          obsCaptureIdleTimer = null;

          if (obsCaptureActive) {
            if (obsCaptureSessionId === requestedCaptureId && obsCaptureEngine) {
              const status = await obsCaptureEngine.status();
              assertCurrent();
              return { ok: true, reused: true, captureId: obsCaptureSessionId, status };
            }
            return {
              ok: false,
              busy: true,
              fallbackNative: false,
              captureId: obsCaptureSessionId || null,
              message: 'OBS 已有一个活动采集会话，请先停止当前共享。',
            };
          }

          const engine = getObsCaptureEngine();
          obsCaptureSessionId = requestedCaptureId;
          let startPhase = 'registration';
          try {
            startPhase = 'registration';
            const registration = await ensureObsVirtualCameraRegistration({ engine, dataRoot: app.getPath('userData') });
            assertCurrent();

            if (process.platform === 'win32' && app.isPackaged && registration?.installedByRoomcast) {
              await closeObsCaptureEngine({ expectedEngine: engine, captureId: requestedCaptureId });
              return {
                ok: false,
                fallbackNative: false,
                phase: 'registration',
                code: 'OBS_RESTART_REQUIRED_AFTER_INSTALL',
                message: 'OBS Virtual Camera 已完成首次注册。当前 Chromium 进程是在注册前启动的，请完全退出 Roomcast 后重新打开一次，再使用 OBS 共享。',
              };
            }

            startPhase = 'launch';
            networkPermissions?.record('obs', 'capture-start');
            await engine.launch(settings);
            assertCurrent();

            startPhase = 'virtual-camera-ready';
            await waitForObsVirtualCameraAvailable(engine, {
              timeoutMs: registration?.installedByRoomcast ? 15000 : 8000,
              pollMs: 200,
            });
            assertCurrent();

            startPhase = 'clear-source';
            await engine.clearSource();
            assertCurrent();
            startPhase = 'configure-video';
            await engine.configureVideo(settings);
            assertCurrent();
            startPhase = 'select-source';
            const selectedCapture = await engine.selectSource({ type, id, cursor: payload.cursor !== false, clientArea: payload.clientArea !== false });
            assertCurrent();
            startPhase = 'start-virtual-camera';
            await engine.startVirtualCamera();
            assertCurrent();
            if (obsCaptureEngine !== engine || obsCaptureSessionId !== requestedCaptureId) {
              throw new Error('OBS 采集启动已被取消。');
            }
            obsCaptureActive = true;
            obsVideoPermissionUntil = Date.now() + 30_000;
            startPhase = 'verify';
            const status = await engine.status();
            assertCurrent();
            if (!status.running || !status.connected || !status.virtualCamActive) {
              throw new Error('OBS 采集进程未保持运行状态。');
            }
            desktopLaser?.selectObs(selectedCapture);
            return { ok: true, captureId: requestedCaptureId, status };
          } catch (error) {
            if (error?.code === 'OBS_CAPTURE_CANCELLED' || engine.retired) {
              return { ok: false, phase: startPhase, code: 'OBS_CAPTURE_CANCELLED', message: 'OBS 采集启动已取消。' };
            }
            let diagnostics = '';
            if (startPhase === 'virtual-camera-ready') {
              let registrationLine = '';
              try {
                const currentRegistration = registrationStatus();
                registrationLine = [
                  'Virtual Camera 注册状态',
                  `x86=${currentRegistration.reg32 && currentRegistration.reg32PathExists ? 'ready' : 'missing/stale'}`,
                  `x64=${currentRegistration.reg64 && currentRegistration.reg64PathExists ? 'ready' : 'missing/stale'}`,
                  currentRegistration.reg32Path ? `reg32=${currentRegistration.reg32Path}` : '',
                  currentRegistration.reg64Path ? `reg64=${currentRegistration.reg64Path}` : '',
                ].filter(Boolean).join('；');
              } catch (registrationError) {
                registrationLine = `Virtual Camera 注册状态读取失败：${String(registrationError?.message || registrationError)}`;
              }
              const obsDiagnostics = await engine.virtualCameraDiagnostics?.().catch(() => '') || '';
              diagnostics = [registrationLine, obsDiagnostics].filter(Boolean).join('\n');
            } else if (startPhase !== 'registration') {
              diagnostics = await engine.virtualCameraDiagnostics?.().catch(() => '') || '';
            }
            if (obsCaptureEngine === engine || obsCaptureSessionId === requestedCaptureId) {
              await closeObsCaptureEngine({ expectedEngine: engine, captureId: requestedCaptureId });
            }
            return {
              ok: false,
              fallbackNative: false,
              phase: startPhase,
              code: String(error?.code || 'OBS_START_FAILED'),
              message: `OBS 启动阶段 ${startPhase} 失败：${String(error?.message || 'OBS 采集启动失败。')}${diagnostics ? `\n${diagnostics}` : ''}`,
            };
          }
        }, { captureId: requestedCaptureId });
      });
      ipcMain.handle('roomcast:obs-capture-stop', async (event, payload = {}) => {
        if (!owns(event, window)) throw new Error('不允许此窗口停止 OBS 采集。');
        const requestedCaptureId = normalizeObsCaptureId(payload?.captureId);
        return closeObsCaptureEngine({ captureId: requestedCaptureId, cancelPending: true });
      });
      ipcMain.handle('roomcast:native-media-start', async (event, payload = {}) => {
        if (!owns(event, window)) throw new Error('不允许此窗口启动媒体。');
        const captureId = normalizeObsCaptureId(payload.captureId);
        if (!captureId || captureId !== obsCaptureSessionId || !obsCaptureActive || !obsCaptureEngine) return { ok: false, message: 'OBS 采集已结束。' };
        if (nativeMedia?.captureId === captureId && nativeMediaStarting) return nativeMediaStarting;
        const stopping = stopNativeMedia();
        const generation = nativeMediaGeneration;
        await stopping;
        if (generation !== nativeMediaGeneration || captureId !== obsCaptureSessionId || !obsCaptureActive || !obsCaptureEngine) return { ok: false, message: 'OBS 采集已结束。' };
        const media = new NativeMedia({ engine: obsCaptureEngine, runtimeRoot: runtimePaths.runtimeRoot, captureId, bitrateKbps: payload.bitrateKbps });
        nativeMedia = media;
        media.on('peer', message => {
          if (nativeMedia === media && window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('roomcast:native-media-peer', message);
        });
        const pending = (async () => {
          try {
            networkPermissions?.record('native-media', 'start-requested');
            const encoder = await media.start();
            networkPermissions?.record('native-media', 'started');
            if (nativeMedia !== media || captureId !== obsCaptureSessionId) throw new Error('原生媒体启动已取消。');
            return { ok: true, encoder };
          } catch (error) {
            if (nativeMedia === media) { nativeMedia = null; nativeMediaStarting = null; }
            networkPermissions?.record('native-media', 'failed', error.code);
            await media.close();
            return { ok: false, message: String(error.message || '原生媒体不可用。') };
          }
        })();
        nativeMediaStarting = pending;
        return pending;
      });
      ipcMain.handle('roomcast:native-media-answer', async (event, payload = {}) => {
        if (!owns(event, window)) throw new Error('不允许此窗口创建媒体连接。');
        const media = nativeMedia;
        if (!media || payload.captureId !== media.captureId) return { ok: false, message: '原生媒体已停止。' };
        try {
          const sdp = await media.answer(payload);
          if (nativeMedia !== media) throw new Error('原生媒体已取消。');
          return { ok: true, sdp };
        } catch (error) { return { ok: false, message: String(error.message || '原生媒体协商失败。') }; }
      });
      ipcMain.handle('roomcast:native-media-stop', (event, captureId) => {
        if (!owns(event, window)) throw new Error('不允许此窗口停止媒体。');
        if (typeof captureId !== 'string' || !captureId) return;
        return stopNativeMedia(captureId);
      });
      ipcMain.on('roomcast:native-media-candidate', (event, payload = {}) => {
        if (owns(event, window) && nativeMedia?.captureId === payload.captureId) {
          try { nativeMedia.candidate(payload.id, payload.candidate); } catch { }
        }
      });
      ipcMain.on('roomcast:native-media-close-peer', (event, payload = {}) => {
        if (owns(event, window) && nativeMedia?.captureId === payload.captureId) nativeMedia.closePeer(payload.id);
      });
      ipcMain.on('roomcast:native-media-audio', (event, payload = {}) => {
        if (owns(event, window) && nativeMedia?.captureId === payload.captureId) nativeMedia.audio(payload);
      });
      ipcMain.handle('roomcast:fullscreen-prepare', event => {
        if (!owns(event, window)) throw new Error('不允许此窗口切换全屏。');
        const bounds = window.getBounds();
        playerWindowBounds = !window.isMaximized() && !window.isFullScreen() && validPlayerBounds(bounds) ? bounds : defaultPlayerBounds();
        return true;
      });
      ipcMain.handle('roomcast:fullscreen-finish', event => {
        if (!owns(event, window)) throw new Error('不允许此窗口恢复尺寸。');
        const bounds = validPlayerBounds(playerWindowBounds) ? playerWindowBounds : defaultPlayerBounds();
        playerWindowBounds = null;
        setTimeout(() => {
          if (!window || window.isDestroyed()) return;
          if (window.isMaximized()) window.unmaximize();
          if (window.isFullScreen()) window.setFullScreen(false);
          window.setBounds(bounds, false);
        }, 80);
        return true;
      });
      ipcMain.on('roomcast:capture-select', (event, payload) => {
        const allowed = owns(event, window) && payload && captureSources.has(payload.id);
        captureSelection = allowed ? { id: payload.id, audio: payload.audio === true, at: Date.now() } : null;
        event.returnValue = allowed;
      });
      startupMark('load-start');
      await window.loadURL(service.url + (pendingInvite ? `/?room=${encodeURIComponent(pendingInvite)}` : ''));
      startupMark('load-end');
      if (process.env.ROOMCAST_UPDATE_RECEIPT) {
        await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
          const ready = () => Boolean(document.querySelector('.app-shell') && window.roomcast?.desktop);
          if (ready()) return resolve(true);
          const observer = new MutationObserver(() => { if (ready()) { clearTimeout(timer); observer.disconnect(); resolve(true); } });
          const timer = setTimeout(() => { observer.disconnect(); reject(new Error('更新后主界面未完成加载')); }, 20000);
          observer.observe(document.documentElement, { childList: true, subtree: true });
        })`);
      }
      if (savedWindow?.maximized) window.maximize();
      setImmediate(() => {
        if (quitting || !window || window.isDestroyed()) return;
        void Promise.allSettled([session.defaultSession.clearCache(), session.defaultSession.clearStorageData()])
          .then(() => startupMark('maintenance-end'));
      });
    } catch (e) {
      dialog.showErrorBox('同屏启动失败', `${e.message}\n\n请关闭其他正在运行的 Roomcast 后重试；若仍失败，请查看使用说明。`);
      app.quit();
    }
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    event.preventDefault();
    quitAfterCleanup();
  });
}
