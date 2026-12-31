'use strict';

const BRIDGE_BASE = 'http://127.0.0.1:45789';
const DEFAULT_EXTS = [
  'zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz',
  'exe', 'msi', 'dmg', 'iso', 'apk', 'deb', 'rpm', 'ccx', 'vsix',
  'mp4', 'mkv', 'webm', 'avi', 'mov', 'flv', 'ts',
  'mp3', 'flac', 'wav', 'aac', 'm4a', 'ogg',
  'pdf', 'docx', 'xlsx', 'pptx', 'epub',
  'torrent'
];

let bridgeOnline = false;
let serverConfig = {
  autoCatchBrowser: true,
  minInterceptSizeKB: 64,
  interceptExtensions: DEFAULT_EXTS
};
let altBypassUntil = 0;
const interceptedDownloadIds = new Set();
const tabMediaMap = new Map(); // tabId -> Array of detected media objects

async function getExtSettings() {
  const data = await chrome.storage.local.get({
    captureEnabled: true,
    floatingVideoBtn: true,
    excludedDomains: []
  });
  return data;
}

async function getCookieHeader(targetUrl) {
  try {
    const cookies = await chrome.cookies.getAll({ url: targetUrl });
    if (!cookies || !cookies.length) return '';
    return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  } catch (_) {
    return '';
  }
}

async function pingDesktopBridge() {
  const extSettings = await getExtSettings();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2200);
    const res = await fetch(`${BRIDGE_BASE}/ping`, {
      method: 'GET',
      headers: { 'X-NovaDM-Client': 'NovaDM-Extension/1.0' },
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) throw new Error('Bridge HTTP error');
    const json = await res.json();
    bridgeOnline = Boolean(json && json.ok);
    if (json.interceptExtensions) {
      serverConfig.interceptExtensions = json.interceptExtensions;
    }
    if (typeof json.autoCatchBrowser === 'boolean') {
      serverConfig.autoCatchBrowser = json.autoCatchBrowser;
    }
    if (typeof json.minInterceptSizeKB === 'number') {
      serverConfig.minInterceptSizeKB = json.minInterceptSizeKB;
    }
  } catch (_) {
    bridgeOnline = false;
  }

  if (!bridgeOnline) {
    chrome.action.setBadgeText({ text: 'OFF' });
    chrome.action.setBadgeBackgroundColor({ color: '#64748b' });
  } else if (!extSettings.captureEnabled || !serverConfig.autoCatchBrowser) {
    chrome.action.setBadgeText({ text: 'PAUS' });
    chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
  } else {
    chrome.action.setBadgeText({ text: 'ON' });
    chrome.action.setBadgeBackgroundColor({ color: '#10b981' });
  }

  return { bridgeOnline, serverConfig, extSettings };
}

function isVideoPageUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase();
    return [
      'youtube.com', 'www.youtube.com', 'youtu.be',
      'vimeo.com', 'dailymotion.com', 'tiktok.com', 'www.tiktok.com',
      'twitch.tv', 'www.twitch.tv', 'facebook.com', 'www.facebook.com',
      'instagram.com', 'www.instagram.com', 'x.com', 'twitter.com'
    ].some((d) => h === d || h.endsWith('.' + d));
  } catch (_) {
    return false;
  }
}

function extractExtensionFromUrl(rawUrl, filename = '') {
  const source = filename || rawUrl.split('?')[0].split('#')[0];
  const lastDot = source.lastIndexOf('.');
  const lastSlash = source.lastIndexOf('/');
  if (lastDot > lastSlash && lastDot !== -1) {
    return source.slice(lastDot + 1).toLowerCase().trim();
  }
  return '';
}

function shouldInterceptDownload(downloadItem, extSettings, suggestedFilename = '') {
  if (!extSettings.captureEnabled || !serverConfig.autoCatchBrowser) return false;
  if (Date.now() < altBypassUntil) return false;

  const url = downloadItem.finalUrl || downloadItem.url || '';
  if (!url.startsWith('http://') && !url.startsWith('https://')) return false;

  try {
    const u = new URL(url);
    if ((extSettings.excludedDomains || []).includes(u.hostname)) return false;
  } catch (_) {
    return false;
  }

  const fname = suggestedFilename || downloadItem.filename || '';
  const ext = extractExtensionFromUrl(url, fname);
  const allowedExts = serverConfig.interceptExtensions || DEFAULT_EXTS;
  if (ext && allowedExts.includes(ext)) {
    return true;
  }

  // Skip tiny non-binary web assets (e.g. .html/.css/.js/.ico) unless explicitly in allowedExts
  const ignoredExts = ['html', 'htm', 'mhtml', 'css', 'svg', 'ico', 'webp'];
  if (ext && ignoredExts.includes(ext)) {
    return false;
  }

  const mime = (downloadItem.mime || '').toLowerCase();
  if (mime.startsWith('text/html') || mime.startsWith('text/css')) {
    return false;
  }

  // Intercept any file download with unknown size or >= minInterceptSizeKB (like GitHub / Google Drive / CDN redirect downloads)
  const minBytes = (serverConfig.minInterceptSizeKB || 64) * 1024;
  const knownSize = downloadItem.totalBytes > 0 ? downloadItem.totalBytes : downloadItem.fileSize || 0;
  if (knownSize <= 0 || knownSize >= minBytes) {
    return true;
  }

  return false;
}

async function sendDownloadToDesktop(payload) {
  const cookies = await getCookieHeader(payload.url);
  const res = await fetch(`${BRIDGE_BASE}/catch`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-NovaDM-Client': 'NovaDM-Extension/1.0'
    },
    body: JSON.stringify({
      url: payload.url,
      filename: payload.filename || '',
      fileSize: payload.fileSize || 0,
      referrer: payload.referrer || '',
      pageUrl: payload.pageUrl || payload.referrer || '',
      cookies,
      userAgent: navigator.userAgent,
      isVideoSite: Boolean(payload.isVideoSite),
      videoFormat: payload.videoFormat || 'best',
      videoFormatSpec: payload.videoFormatSpec || '',
      mergeContainer: payload.mergeContainer || 'mp4',
      isSubtitle: Boolean(payload.isSubtitle),
      subLang: payload.subLang || 'en',
      qualityLabel: payload.qualityLabel || '',
      requireConfirm: payload.requireConfirm !== false,
      startImmediately: Boolean(payload.startImmediately),
      forceDialog: Boolean(payload.forceDialog)
    })
  });
  if (!res.ok) throw new Error(`Desktop bridge HTTP ${res.status}`);
  return res.json();
}

async function tryInterceptDownloadItem(downloadItem, suggestedFilename = '') {
  if (interceptedDownloadIds.has(downloadItem.id)) return false;
  if (downloadItem.state && downloadItem.state !== 'in_progress') return false;

  const status = await pingDesktopBridge();
  if (!status.bridgeOnline) return false;
  if (!shouldInterceptDownload(downloadItem, status.extSettings, suggestedFilename)) return false;

  interceptedDownloadIds.add(downloadItem.id);
  const targetUrl = downloadItem.finalUrl || downloadItem.url;
  const rawName = suggestedFilename || downloadItem.filename || '';
  const cleanName = rawName ? rawName.split(/[\\/]/).pop() : '';

  try {
    await sendDownloadToDesktop({
      url: targetUrl,
      filename: cleanName,
      fileSize: downloadItem.totalBytes || downloadItem.fileSize || 0,
      referrer: downloadItem.referrer || '',
      forceDialog: false
    });

    chrome.downloads.cancel(downloadItem.id, () => {
      void chrome.runtime.lastError;
      chrome.downloads.erase({ id: downloadItem.id }, () => {
        void chrome.runtime.lastError;
      });
    });
    return true;
  } catch (_) {
    // Desktop app did not accept; let browser complete normal download
    interceptedDownloadIds.delete(downloadItem.id);
    return false;
  }
}

// Intercept Chrome / Edge browser downloads automatically on creation AND when filename is resolved
chrome.downloads.onCreated.addListener((downloadItem) => {
  tryInterceptDownloadItem(downloadItem, '');
});

chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
  tryInterceptDownloadItem(downloadItem, downloadItem.filename || '');
  suggest();
});

// Sniff playable video & audio streams per tab
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0 || details.method !== 'GET') return;
    if (details.url.startsWith(BRIDGE_BASE)) return;

    let contentType = '';
    let contentLength = 0;
    for (const h of details.responseHeaders || []) {
      const name = h.name.toLowerCase();
      if (name === 'content-type') contentType = (h.value || '').toLowerCase();
      else if (name === 'content-length') contentLength = parseInt(h.value || '0', 10) || 0;
    }

    const urlClean = details.url.split('?')[0].toLowerCase();
    const isMediaMime =
      contentType.startsWith('video/') ||
      contentType.startsWith('audio/') ||
      contentType.includes('mpegurl') ||
      contentType.includes('dash+xml');
    const isMediaExt = /\.(mp4|webm|mkv|m3u8|flv|mov|mp3|m4a|aac)$/i.test(urlClean);

    if (!isMediaMime && !isMediaExt) return;
    // Skip tiny segment chunks (< 300 KB) unless HLS manifest
    if (!urlClean.endsWith('.m3u8') && contentLength > 0 && contentLength < 300 * 1024) return;

    chrome.tabs.get(details.tabId, async (tab) => {
      if (chrome.runtime.lastError || !tab) return;
      const list = tabMediaMap.get(details.tabId) || [];
      if (list.some((x) => x.url === details.url)) return;

      const rawName = urlClean.split('/').pop() || 'video-stream.mp4';
      const entry = {
        url: details.url,
        filename: rawName.includes('.') ? rawName : `${rawName}.mp4`,
        size: contentLength,
        contentType: contentType.split(';')[0] || 'video/mp4',
        tabTitle: tab.title || 'Media Stream',
        pageUrl: tab.url || ''
      };
      list.unshift(entry);
      if (list.length > 15) list.pop();
      tabMediaMap.set(details.tabId, list);

      if (bridgeOnline) {
        const cookies = await getCookieHeader(details.url);
        fetch(`${BRIDGE_BASE}/media`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-NovaDM-Client': 'NovaDM-Extension/1.0'
          },
          body: JSON.stringify({ ...entry, cookies })
        }).catch(() => {});
      }
    });
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

chrome.tabs.onRemoved.addListener((tabId) => {
  tabMediaMap.delete(tabId);
});

// Setup Right-Click Context Menus
function setupContextMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'novadm-dl-link',
      title: 'Download with Downly',
      contexts: ['link', 'image', 'video', 'audio']
    });
    chrome.contextMenus.create({
      id: 'novadm-dl-video-page',
      title: 'Download Page Video with Downly',
      contexts: ['page', 'video']
    });
    chrome.contextMenus.create({
      id: 'novadm-dl-all-links',
      title: 'Download All Links on Page with Downly',
      contexts: ['page']
    });
  });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  await pingDesktopBridge();

  if (info.menuItemId === 'novadm-dl-link') {
    const targetUrl = info.linkUrl || info.srcUrl;
    if (!targetUrl) return;
    if (bridgeOnline) {
      await sendDownloadToDesktop({
        url: targetUrl,
        referrer: info.pageUrl || (tab && tab.url) || '',
        pageUrl: info.pageUrl || (tab && tab.url) || '',
        isVideoSite: isVideoPageUrl(targetUrl),
        forceDialog: true
      });
    } else if (tab && tab.id) {
      chrome.tabs.update(tab.id, {
        url: `novadm://add?url=${encodeURIComponent(targetUrl)}&referer=${encodeURIComponent(info.pageUrl || '')}`
      });
    }
  } else if (info.menuItemId === 'novadm-dl-video-page') {
    const pageUrl = (tab && tab.url) || info.pageUrl;
    if (!pageUrl) return;
    if (bridgeOnline) {
      await sendDownloadToDesktop({
        url: pageUrl,
        pageUrl,
        isVideoSite: true,
        forceDialog: true
      });
    }
  } else if (info.menuItemId === 'novadm-dl-all-links' && tab && tab.id) {
    await grabAllLinksFromTab(tab);
  }
});

async function grabAllLinksFromTab(tab) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const out = [];
        const seen = new Set();
        document.querySelectorAll('a[href], video[src], audio[src], source[src]').forEach((el) => {
          const raw = el.href || el.src;
          if (!raw || (!raw.startsWith('http://') && !raw.startsWith('https://') && !raw.startsWith('magnet:'))) {
            return;
          }
          if (seen.has(raw)) return;
          seen.add(raw);
          const clean = raw.split('?')[0];
          const fname = decodeURIComponent(clean.split('/').pop() || 'download');
          out.push({ url: raw, filename: fname });
        });
        return out;
      }
    });
    const links = (results && results[0] && results[0].result) || [];
    const cookies = tab.url ? await getCookieHeader(tab.url) : '';
    await fetch(`${BRIDGE_BASE}/batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-NovaDM-Client': 'NovaDM-Extension/1.0'
      },
      body: JSON.stringify({
        pageTitle: tab.title || '',
        pageUrl: tab.url || '',
        cookies,
        userAgent: navigator.userAgent,
        links
      })
    });
  } catch (_) {}
}

// Messages from content.js & popup.js
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'ALT_BYPASS_CLICK') {
    altBypassUntil = Date.now() + 4500;
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'GET_POPUP_STATE') {
    (async () => {
      const st = await pingDesktopBridge();
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const streams = activeTab ? tabMediaMap.get(activeTab.id) || [] : [];
      sendResponse({
        bridgeOnline: st.bridgeOnline,
        extSettings: st.extSettings,
        serverConfig: st.serverConfig,
        streams,
        activeTabUrl: activeTab ? activeTab.url : '',
        activeTabTitle: activeTab ? activeTab.title : ''
      });
    })();
    return true;
  }

  if (msg.type === 'SET_EXT_SETTINGS') {
    (async () => {
      await chrome.storage.local.set(msg.patch || {});
      const st = await pingDesktopBridge();
      sendResponse({ ok: true, bridgeOnline: st.bridgeOnline });
    })();
    return true;
  }

  if (msg.type === 'PROBE_VIDEO_FORMATS') {
    (async () => {
      try {
        const res = await fetch(`${BRIDGE_BASE}/probe-video`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-NovaDM-Client': 'NovaDM-Extension/1.0'
          },
          body: JSON.stringify({ url: msg.url })
        });
        if (!res.ok) throw new Error(`Bridge HTTP ${res.status}`);
        const json = await res.json();
        sendResponse(json);
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  if (msg.type === 'SEND_URL_TO_NOVADM') {
    (async () => {
      try {
        await pingDesktopBridge();
        if (!bridgeOnline) {
          sendResponse({ ok: false, error: 'NovaDM Desktop App is not running' });
          return;
        }
        await sendDownloadToDesktop({
          url: msg.url,
          filename: msg.filename || '',
          fileSize: msg.fileSize || 0,
          pageUrl: msg.pageUrl || (sender.tab && sender.tab.url) || '',
          referrer: msg.pageUrl || (sender.tab && sender.tab.url) || '',
          isVideoSite: Boolean(msg.isVideoSite || isVideoPageUrl(msg.url)),
          videoFormat: msg.videoFormat || 'best',
          videoFormatSpec: msg.videoFormatSpec || '',
          mergeContainer: msg.mergeContainer || 'mp4',
          isSubtitle: Boolean(msg.isSubtitle),
          subLang: msg.subLang || 'en',
          qualityLabel: msg.qualityLabel || '',
          requireConfirm: msg.requireConfirm !== false,
          startImmediately: Boolean(msg.startImmediately),
          forceDialog: false
        });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  if (msg.type === 'GRAB_TAB_LINKS') {
    (async () => {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (activeTab) await grabAllLinksFromTab(activeTab);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'GET_TAB_STREAM_FOR_VIDEO') {
    const tabId = sender.tab ? sender.tab.id : -1;
    const streams = tabId >= 0 ? tabMediaMap.get(tabId) || [] : [];
    sendResponse({ stream: streams[0] || null });
    return false;
  }
});

chrome.runtime.onInstalled.addListener(() => {
  setupContextMenus();
  pingDesktopBridge();
  chrome.alarms.create('novadm-heartbeat', { periodInMinutes: 0.25 });
});

chrome.runtime.onStartup.addListener(() => {
  setupContextMenus();
  pingDesktopBridge();
  chrome.alarms.create('novadm-heartbeat', { periodInMinutes: 0.25 });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'novadm-heartbeat') {
    pingDesktopBridge();
  }
});
