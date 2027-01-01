'use strict';

const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  Tray,
  Menu,
  Notification,
  clipboard,
  nativeImage,
  screen
} = require('electron');

const { DownloadEngine, detectCategory, sanitizeFilename } = require('./engine.cjs');
const { ExtensionBridgeServer } = require('./bridge-server.cjs');
const crypto = require('crypto');

let mainWindow = null;
let tray = null;
let engine = null;
let bridge = null;
let isQuitting = false;
let lastClipboardText = '';
let clipboardTimer = null;

// Standalone frameless progress popups: downloadId -> BrowserWindow
const popupWindows = new Map();
const popupLastEmit = new Map(); // downloadId -> timestamp (for ~15fps throttling)
// Pending IDM-style confirm payloads: token -> { payload, win }
const pendingConfirms = new Map();

function getAppIconPath() {
  const icoPath = path.join(__dirname, '..', '..', 'build', 'icon.ico');
  const pngPath = path.join(__dirname, '..', '..', 'build', 'icon.png');
  if (process.platform === 'win32' && fs.existsSync(icoPath)) return icoPath;
  return pngPath;
}

function getBundledExtensionPath() {
  if (app.isPackaged) {
    const resExt = path.join(process.resourcesPath, 'browser-extension');
    if (fs.existsSync(resExt)) return resExt;
  }
  return path.join(__dirname, '..', '..', 'browser-extension');
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function bringWindowToFront() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}

function getCenteredPopupBounds(popupW, popupH) {
  let display;
  try {
    display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  } catch (_) {
    display = screen.getPrimaryDisplay();
  }
  const { width: workW, height: workH, x: workX, y: workY } = display.workArea;
  const openCount = popupWindows.size + pendingConfirms.size;
  const stagger = (openCount % 6) * 26;
  return {
    x: Math.round(workX + (workW - popupW) / 2 + stagger),
    y: Math.round(workY + (workH - popupH) / 2 + stagger)
  };
}

function createFramelessPopupWindow(title, queryObj, initialH = 315) {
  const popupW = 468;
  const { x, y } = getCenteredPopupBounds(popupW, initialH);

  const popup = new BrowserWindow({
    width: popupW,
    height: initialH,
    x,
    y,
    frame: false,
    transparent: true,
    resizable: false,
    minimizable: true,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: false,
    skipTaskbar: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    icon: getAppIconPath(),
    title,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'popup-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  popup.loadFile(path.join(__dirname, '..', 'renderer', 'popup.html'), {
    query: queryObj
  });

  popup.once('ready-to-show', () => {
    if (!popup.isDestroyed()) {
      // Bring cleanly to front ONCE on spawn, then release Always-on-Top so clicking Chrome/other apps puts it behind like a normal window!
      popup.setAlwaysOnTop(true, 'floating');
      popup.show();
      popup.focus();
      setTimeout(() => {
        if (!popup.isDestroyed()) {
          popup.setAlwaysOnTop(false);
        }
      }, 150);
    }
  });

  return popup;
}

/**
 * Spawn an IDM-style confirmation popup centered on the active screen, ALWAYS ON TOP of all browser tabs.
 * Never brings the main dashboard window to foreground!
 */
function spawnConfirmPopup(payload) {
  const token = crypto.randomUUID();
  const cleanName = sanitizeFilename(
    payload.filename || (payload.url ? payload.url.split('?')[0].split('/').pop() : '') || 'download.bin'
  );
  const cat = payload.isSubtitle
    ? { id: 'documents', folder: 'Documents' }
    : payload.isVideoSite
    ? { id: 'video', folder: 'Video' }
    : detectCategory(cleanName, payload.url);
  const suggestedDir = engine._getCategoryFolder(cat);

  const enriched = {
    ...payload,
    filename: cleanName,
    saveDir: suggestedDir,
    category: cat.id
  };

  const popup = createFramelessPopupWindow(`Downly — Confirm Download`, { confirm: token }, 330);
  pendingConfirms.set(token, { payload: enriched, win: popup });

  popup.on('closed', () => {
    pendingConfirms.delete(token);
  });

  return popup;
}

/**
 * Spawn an independent, frameless, floating Download Progress Popup Window (IDM / Raycast style).
 * NEVER brings the main dashboard window to foreground!
 */
function spawnDownloadPopup(record) {
  if (!record || !record.id) return null;

  // If popup for this exact download already exists (e.g. morphed from Confirm popup), show & focus it
  const existing = popupWindows.get(record.id);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return existing;
  }

  // Grouped mode: reuse existing popup window if any is open
  if (engine && engine.settings.popupMode === 'grouped' && popupWindows.size > 0) {
    const firstEntry = popupWindows.entries().next().value;
    if (firstEntry) {
      const [oldId, win] = firstEntry;
      if (win && !win.isDestroyed()) {
        popupWindows.delete(oldId);
        popupWindows.set(record.id, win);
        win.webContents.send('popup:switch-download', {
          download: record,
          autoClosePopup: Boolean(engine.settings.autoClosePopup)
        });
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
        return win;
      }
    }
  }

  const popup = createFramelessPopupWindow(`Downly — ${record.filename}`, { id: record.id }, 310);
  popupWindows.set(record.id, popup);

  popup.on('closed', () => {
    for (const [k, w] of popupWindows.entries()) {
      if (w === popup) {
        popupWindows.delete(k);
        popupLastEmit.delete(k);
      }
    }
  });

  return popup;
}

function handleProtocolUrl(rawArg) {
  if (!rawArg || (!rawArg.startsWith('downly://') && !rawArg.startsWith('novadm://'))) return;
  try {
    const parsed = new URL(rawArg);
    const targetUrl = parsed.searchParams.get('url');
    const filename = parsed.searchParams.get('filename') || '';
    const referrer = parsed.searchParams.get('referer') || '';
    if (targetUrl) {
      engine
        .addDownload({
          url: targetUrl,
          filename: filename || undefined,
          headers: { referer: referrer },
          startNow: true
        })
        .then((rec) => spawnDownloadPopup(rec))
        .catch(() => {});
    } else {
      bringWindowToFront();
    }
  } catch (_) {}
}

// Single-instance lock
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const protoArg = argv.find(
      (a) => typeof a === 'string' && (a.startsWith('downly://') || a.startsWith('novadm://'))
    );
    if (protoArg) {
      handleProtocolUrl(protoArg);
    } else {
      bringWindowToFront();
    }
  });
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 750,
    minWidth: 900,
    minHeight: 580,
    title: 'Downly',
    icon: getAppIconPath(),
    backgroundColor: '#FAF8FF',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    const protoArg = process.argv.find(
      (a) => typeof a === 'string' && (a.startsWith('downly://') || a.startsWith('novadm://'))
    );
    if (protoArg) handleProtocolUrl(protoArg);
  });

  mainWindow.on('close', (e) => {
    if (!isQuitting && engine && engine.settings.minimizeToTray) {
      e.preventDefault();
      mainWindow.hide();
      if (Notification.isSupported() && !createMainWindow._shownTrayHint) {
        createMainWindow._shownTrayHint = true;
        new Notification({
          title: 'Downly is running in the background',
          body: 'New downloads will open in a compact floating popup window.',
          icon: getAppIconPath()
        }).show();
      }
    }
  });
}

function buildTrayMenu() {
  if (!tray || !engine) return;
  const speedLimited = Boolean(engine.settings.speedLimitEnabled);
  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Open Downly Dashboard',
      click: () => bringWindowToFront()
    },
    {
      label: 'Add New Download URL...',
      click: () => {
        bringWindowToFront();
        sendToRenderer('ui:open-add-modal');
      }
    },
    { type: 'separator' },
    {
      label: 'Resume All Downloads',
      click: () => engine.resumeAll()
    },
    {
      label: 'Pause All Downloads',
      click: () => engine.pauseAll()
    },
    {
      label: `Speed Limiter (${engine.settings.speedLimitKBps} KB/s)`,
      type: 'checkbox',
      checked: speedLimited,
      click: async (menuItem) => {
        await engine.updateSettings({ speedLimitEnabled: menuItem.checked });
        buildTrayMenu();
      }
    },
    { type: 'separator' },
    {
      label: 'Browser Extension Setup...',
      click: () => {
        bringWindowToFront();
        sendToRenderer('ui:open-extension-modal');
      }
    },
    { type: 'separator' },
    {
      label: 'Exit Downly',
      click: async () => {
        isQuitting = true;
        for (const w of popupWindows.values()) {
          if (w && !w.isDestroyed()) w.destroy();
        }
        popupWindows.clear();
        if (engine) await engine.shutdown();
        if (bridge) await bridge.stop();
        app.quit();
      }
    }
  ]);
  tray.setContextMenu(contextMenu);
}

function createSystemTray() {
  try {
    const iconImg = nativeImage.createFromPath(getAppIconPath());
    tray = new Tray(iconImg);
    tray.setToolTip('Downly');
    tray.on('double-click', () => bringWindowToFront());
    tray.on('click', () => bringWindowToFront());
    buildTrayMenu();
  } catch (_) {}
}

function startClipboardWatcher() {
  if (clipboardTimer) clearInterval(clipboardTimer);
  lastClipboardText = clipboard.readText() || '';
  clipboardTimer = setInterval(() => {
    if (!engine || !engine.settings.monitorClipboard) return;
    const text = (clipboard.readText() || '').trim();
    if (!text || text === lastClipboardText || text.length > 2048) return;
    lastClipboardText = text;
    if (/^https?:\/\/\S+$/i.test(text)) {
      try {
        const u = new URL(text);
        const ext = path.extname(u.pathname).toLowerCase().replace('.', '');
        if (ext && engine.settings.interceptExtensions.includes(ext)) {
          bringWindowToFront();
          sendToRenderer('bridge:catch-download', {
            url: text,
            filename: '',
            headers: {},
            forceDialog: true
          });
        }
      } catch (_) {}
    }
  }, 1800);
}

async function copyDirRecursive(src, dest) {
  await fsp.mkdir(dest, { recursive: true });
  const entries = await fsp.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(srcPath, destPath);
    } else {
      await fsp.copyFile(srcPath, destPath);
    }
  }
}

function wireEngineAndBridgeEvents() {
  engine.on('download-added', (item, meta = {}) => {
    sendToRenderer('engine:download-added', item);
    if (item.status !== 'scheduled' && !meta.skipPopup) {
      spawnDownloadPopup(item);
    }
  });

  engine.on('download-updated', (item) => {
    sendToRenderer('engine:download-updated', item);

    // Forward to standalone popup window throttled to ~15 FPS (every 65ms), instant on state transitions
    const popup = popupWindows.get(item.id);
    if (popup && !popup.isDestroyed()) {
      const now = Date.now();
      const last = popupLastEmit.get(item.id) || 0;
      const isTerminal =
        item.status === 'completed' || item.status === 'paused' || item.status === 'error';
      if (isTerminal || now - last >= 65) {
        popupLastEmit.set(item.id, now);
        popup.webContents.send('popup:download-updated', item);
      }
    }
  });

  engine.on('download-removed', (id) => {
    sendToRenderer('engine:download-removed', id);
    popupLastEmit.delete(id);
    const popup = popupWindows.get(id);
    if (popup && !popup.isDestroyed()) {
      popup.close();
    }
  });

  engine.on('downloads-cleared', (ids) => sendToRenderer('engine:downloads-cleared', ids));

  engine.on('settings-updated', (settings) => {
    sendToRenderer('engine:settings-updated', settings);
    buildTrayMenu();
  });

  engine.on('download-completed', (item) => {
    const popup = popupWindows.get(item.id);
    if (popup && !popup.isDestroyed()) {
      popup.webContents.send('popup:download-updated', item);
    } else if (Notification.isSupported()) {
      const notif = new Notification({
        title: 'Downly — Download Complete',
        body: `${item.filename} finished downloading.`,
        icon: getAppIconPath()
      });
      notif.on('click', () => {
        shell.showItemInFolder(item.savePath);
      });
      notif.show();
    }
  });

  engine.on('queue-completed', ({ exitOnComplete }) => {
    if (exitOnComplete) {
      isQuitting = true;
      engine.shutdown().then(() => app.quit());
    }
  });

  bridge.on('error', (err) => {
    console.warn('[Downly Bridge] Server error:', err && err.message ? err.message : err);
  });
  bridge.on('extension-status', (st) => sendToRenderer('bridge:status', st));
  bridge.on('media-detected', (list) => sendToRenderer('bridge:media-detected', list));

  // CRITICAL: When catching a download from the browser, show IDM-style Confirm popup centered & ALWAYS ON TOP.
  // Do NOT bring the main dashboard window to foreground!
  bridge.on('catch-download', async (payload) => {
    const shouldConfirm =
      Boolean(payload.forceDialog) ||
      payload.requireConfirm === true ||
      (payload.requireConfirm !== false && !payload.startImmediately && engine.settings.showCatchDialog);
    if (shouldConfirm) {
      spawnConfirmPopup(payload);
    } else {
      await engine.addDownload({
        url: payload.url,
        filename: payload.filename,
        totalBytes: payload.totalBytes,
        headers: payload.headers,
        category: payload.isSubtitle ? 'documents' : payload.isVideoSite ? 'video' : undefined,
        isVideoSite: payload.isVideoSite,
        videoFormat: payload.videoFormat || 'best',
        videoFormatSpec: payload.videoFormatSpec || '',
        mergeContainer: payload.mergeContainer || 'mp4',
        isSubtitle: Boolean(payload.isSubtitle),
        subLang: payload.subLang || 'en',
        startNow: true
      });
    }
  });

  bridge.on('catch-batch', (payload) => {
    bringWindowToFront();
    sendToRenderer('bridge:catch-batch', payload);
  });
}

function registerIpcHandlers() {
  ipcMain.handle('app:init-state', async () => {
    return {
      downloads: engine.getAllDownloads(),
      settings: engine.settings,
      bridge: bridge.getStatus(),
      detectedMedia: bridge.detectedMedia,
      extensionPath: getBundledExtensionPath(),
      ytdlpInstalled: Boolean(engine.getYtDlpPath()),
      version: app.getVersion()
    };
  });

  ipcMain.handle('popup:get-download', async (_e, id) => {
    return {
      download: engine.getDownload(id),
      autoClosePopup: Boolean(engine.settings.autoClosePopup)
    };
  });

  ipcMain.handle('popup:get-pending', async (_e, token) => {
    const entry = pendingConfirms.get(token);
    if (!entry) return null;
    return {
      payload: entry.payload,
      autoClosePopup: Boolean(engine.settings.autoClosePopup)
    };
  });

  ipcMain.handle('popup:confirm-start', async (event, { token, overrides }) => {
    const entry = pendingConfirms.get(token);
    if (!entry) return null;
    const { payload, win } = entry;
    pendingConfirms.delete(token);

    const record = await engine.addDownload(
      {
        url: payload.url,
        filename: (overrides && overrides.filename) || payload.filename,
        saveDir: (overrides && overrides.saveDir) || payload.saveDir,
        totalBytes: payload.totalBytes,
        headers: payload.headers,
        category: payload.category,
        isVideoSite: payload.isVideoSite,
        videoFormat: payload.videoFormat || 'best',
        videoFormatSpec: payload.videoFormatSpec || '',
        mergeContainer: payload.mergeContainer || 'mp4',
        isSubtitle: Boolean(payload.isSubtitle),
        subLang: payload.subLang || 'en',
        startNow: true
      },
      { skipPopup: true }
    );

    // Re-bind this exact popup window to the new downloadId so it morphs cleanly without opening a 2nd window
    const senderWin = win && !win.isDestroyed() ? win : BrowserWindow.fromWebContents(event.sender);
    if (senderWin && !senderWin.isDestroyed()) {
      popupWindows.set(record.id, senderWin);
      senderWin.setTitle(`Downly — ${record.filename}`);
      senderWin.on('closed', () => {
        for (const [k, w] of popupWindows.entries()) {
          if (w === senderWin) {
            popupWindows.delete(k);
            popupLastEmit.delete(k);
          }
        }
      });
    }

    return record;
  });

  ipcMain.handle('popup:cancel-pending', (event, token) => {
    pendingConfirms.delete(token);
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) win.close();
    return true;
  });

  ipcMain.handle('popup:choose-folder', async (event, defaultPath) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const res = await dialog.showOpenDialog(win, {
      title: 'Select Save Folder',
      defaultPath: defaultPath || engine.settings.downloadDir,
      properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('popup:open-for-download', async (_e, id) => {
    const rec = engine.getDownload(id);
    if (rec) spawnDownloadPopup(rec);
    return Boolean(rec);
  });

  ipcMain.handle('popup:set-pin', (event, pinned) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) {
      win.setAlwaysOnTop(Boolean(pinned), 'floating');
      return win.isAlwaysOnTop();
    }
    return false;
  });

  ipcMain.handle('popup:set-height', (event, targetHeight) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) {
      const clamped = Math.max(210, Math.min(540, Math.round(targetHeight)));
      const [w] = win.getSize();
      win.setSize(w, clamped, true);
    }
    return true;
  });

  ipcMain.handle('popup:minimize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) win.minimize();
  });

  ipcMain.handle('popup:close', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) win.close();
  });

  ipcMain.handle('engine:probe-url', async (_e, { url, headers }) => {
    return engine.probeUrl(url, headers || {});
  });

  ipcMain.handle('engine:add-download', async (_e, payload) => {
    return engine.addDownload(payload);
  });

  ipcMain.handle('engine:add-batch', async (_e, { items, saveDir, connections, startNow }) => {
    const created = [];
    for (const entry of items) {
      const rec = await engine.addDownload({
        url: entry.url,
        filename: entry.filename,
        headers: entry.headers || {},
        saveDir: saveDir || undefined,
        connections: connections || engine.settings.defaultConnections,
        startNow: startNow !== false,
        queueName: startNow === false ? 'scheduled' : 'main'
      });
      created.push(rec);
    }
    return created;
  });

  ipcMain.handle('engine:pause', async (_e, id) => engine.pauseDownload(id));
  ipcMain.handle('engine:resume', async (_e, id) => engine.resumeDownload(id));
  ipcMain.handle('engine:pause-all', async () => engine.pauseAll());
  ipcMain.handle('engine:resume-all', async () => engine.resumeAll());
  ipcMain.handle('engine:remove', async (_e, { id, deleteFile }) =>
    engine.removeDownload(id, Boolean(deleteFile))
  );
  ipcMain.handle('engine:clear-completed', async () => engine.clearCompleted());
  ipcMain.handle('engine:verify-checksum', async (_e, id) => engine.verifyChecksum(id));

  ipcMain.handle('engine:grab-links', async (_e, { url, headers }) =>
    engine.grabLinksFromWebpage(url, headers || {})
  );
  ipcMain.handle('engine:expand-wildcard', async (_e, pattern) =>
    engine.expandWildcardPattern(pattern)
  );

  ipcMain.handle('engine:probe-video', async (_e, url) => engine.probeVideoUrl(url));
  ipcMain.handle('engine:install-ytdlp', async () => {
    const binPath = await engine.installYtDlp((pct) => {
      sendToRenderer('engine:ytdlp-progress', pct);
    });
    return { ok: true, path: binPath };
  });

  ipcMain.handle('engine:update-settings', async (_e, patch) => {
    const updated = await engine.updateSettings(patch);
    if (typeof patch.launchOnStartup === 'boolean') {
      try {
        app.setLoginItemSettings({ openAtLogin: patch.launchOnStartup });
      } catch (_) {}
    }
    return updated;
  });

  ipcMain.handle('engine:start-queue', async () => {
    engine.startScheduledQueue();
    return engine.settings;
  });
  ipcMain.handle('engine:stop-queue', async () => {
    await engine.stopScheduledQueue();
    return engine.settings;
  });

  ipcMain.handle('bridge:get-status', async () => bridge.getStatus());

  ipcMain.handle('shell:choose-folder', async (_e, defaultPath) => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Select Download Destination Folder',
      defaultPath: defaultPath || engine.settings.downloadDir,
      properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('shell:open-file', async (_e, filePath) => {
    if (filePath && fs.existsSync(filePath)) {
      return shell.openPath(filePath);
    }
    throw new Error('File does not exist on disk');
  });

  ipcMain.handle('shell:show-in-folder', async (_e, filePath) => {
    if (filePath) {
      if (fs.existsSync(filePath)) {
        shell.showItemInFolder(filePath);
        return true;
      }
      const dir = path.dirname(filePath);
      if (fs.existsSync(dir)) {
        await shell.openPath(dir);
        return true;
      }
    }
    return false;
  });

  ipcMain.handle('shell:open-extension-folder', async () => {
    const extPath = getBundledExtensionPath();
    await shell.openPath(extPath);
    return extPath;
  });

  ipcMain.handle('shell:export-extension', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose Where to Export Downly Browser Extension Folder',
      defaultPath: app.getPath('desktop'),
      properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || !res.filePaths.length) return null;
    const targetDir = path.join(res.filePaths[0], 'Downly-Browser-Extension');
    await copyDirRecursive(getBundledExtensionPath(), targetDir);
    shell.showItemInFolder(path.join(targetDir, 'manifest.json'));
    return targetDir;
  });

  ipcMain.handle('shell:copy-text', async (_e, text) => {
    lastClipboardText = text;
    clipboard.writeText(text || '');
    return true;
  });

  ipcMain.handle('app:quit', async () => {
    isQuitting = true;
    for (const w of popupWindows.values()) {
      if (w && !w.isDestroyed()) w.destroy();
    }
    popupWindows.clear();
    await engine.shutdown();
    await bridge.stop();
    app.quit();
  });
}

app.whenReady().then(async () => {
  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('downly', process.execPath, [path.resolve(process.argv[1])]);
    app.setAsDefaultProtocolClient('novadm', process.execPath, [path.resolve(process.argv[1])]);
  } else {
    app.setAsDefaultProtocolClient('downly');
    app.setAsDefaultProtocolClient('novadm');
  }

  const defaultDownloads = path.join(app.getPath('downloads'), 'Downly');
  engine = new DownloadEngine({
    dataDir: app.getPath('userData'),
    defaultDownloadDir: defaultDownloads
  });
  await engine.init();

  bridge = new ExtensionBridgeServer(engine);
  await bridge.start();

  wireEngineAndBridgeEvents();
  registerIpcHandlers();
  createMainWindow();
  createSystemTray();
  startClipboardWatcher();

  setInterval(() => {
    if (bridge) sendToRenderer('bridge:status', bridge.getStatus());
  }, 6000);
});

app.on('before-quit', async () => {
  isQuitting = true;
  if (clipboardTimer) clearInterval(clipboardTimer);
  if (engine) await engine.shutdown();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && (!engine || !engine.settings.minimizeToTray || isQuitting)) {
    app.quit();
  }
});
