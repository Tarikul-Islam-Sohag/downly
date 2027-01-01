'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const os = require('os');

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

// High-throughput persistent Keep-Alive agents for parallel connections
const HTTP_AGENT = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 15000,
  maxSockets: 128,
  maxFreeSockets: 32,
  scheduling: 'lifo'
});

const HTTPS_AGENT = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15000,
  maxSockets: 128,
  maxFreeSockets: 32,
  scheduling: 'lifo',
  rejectUnauthorized: false
});

const WRITE_BUFFER_BYTES = 256 * 1024; // 256 KB coalesced disk writes for max throughput

const CATEGORY_RULES = [
  {
    id: 'compressed',
    label: 'Compressed',
    folder: 'Compressed',
    exts: ['.zip', '.rar', '.7z', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.zst', '.cab']
  },
  {
    id: 'documents',
    label: 'Documents',
    folder: 'Documents',
    exts: ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.epub', '.mobi', '.csv', '.rtf', '.md', '.odt']
  },
  {
    id: 'music',
    label: 'Music',
    folder: 'Music',
    exts: ['.mp3', '.flac', '.wav', '.aac', '.ogg', '.m4a', '.opus', '.wma', '.alac', '.aiff']
  },
  {
    id: 'programs',
    label: 'Programs',
    folder: 'Programs',
    exts: ['.exe', '.msi', '.msix', '.bat', '.cmd', '.dmg', '.pkg', '.deb', '.rpm', '.appimage', '.apk', '.aab', '.iso', '.img', '.vsix', '.ccx']
  },
  {
    id: 'video',
    label: 'Video',
    folder: 'Video',
    exts: ['.mp4', '.mkv', '.webm', '.avi', '.mov', '.flv', '.wmv', '.m4v', '.ts', '.mpeg', '.mpg', '.3gp']
  },
  {
    id: 'torrents',
    label: 'Torrents',
    folder: 'Torrents',
    exts: ['.torrent']
  }
];

function detectCategory(filename = '', url = '') {
  if (url && url.trim().toLowerCase().startsWith('magnet:')) {
    return { id: 'torrents', label: 'Torrents', folder: 'Torrents' };
  }
  const ext = path.extname(filename).toLowerCase();
  for (const rule of CATEGORY_RULES) {
    if (rule.exts.includes(ext)) {
      return { id: rule.id, label: rule.label, folder: rule.folder };
    }
  }
  return { id: 'general', label: 'General', folder: 'General' };
}

function sanitizeFilename(name) {
  if (!name || typeof name !== 'string') return 'download.bin';
  let cleaned = name
    .replace(/[\x00-\x1f\x80-\x9f]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  cleaned = cleaned.replace(/^\.+/, '').replace(/\.+$/, '');
  if (!cleaned || cleaned.length === 0) return 'download.bin';
  if (cleaned.length > 200) {
    const ext = path.extname(cleaned);
    cleaned = cleaned.slice(0, 200 - ext.length) + ext;
  }
  return cleaned;
}

function parseContentDisposition(header) {
  if (!header) return null;
  // RFC 5987 filename*=UTF-8''...
  const starMatch = header.match(/filename\*\s*=\s*(?:UTF-8|utf-8)?''([^;]+)/i);
  if (starMatch && starMatch[1]) {
    try {
      return sanitizeFilename(decodeURIComponent(starMatch[1].trim().replace(/^["']|["']$/g, '')));
    } catch (_) {
      // ignore decode failure
    }
  }
  const quotedMatch = header.match(/filename\s*=\s*"([^"]+)"/i);
  if (quotedMatch && quotedMatch[1]) {
    try {
      return sanitizeFilename(decodeURIComponent(quotedMatch[1]));
    } catch (_) {
      return sanitizeFilename(quotedMatch[1]);
    }
  }
  const plainMatch = header.match(/filename\s*=\s*([^;]+)/i);
  if (plainMatch && plainMatch[1]) {
    return sanitizeFilename(plainMatch[1].trim().replace(/^["']|["']$/g, ''));
  }
  return null;
}

function guessFilenameFromUrl(rawUrl, contentType = '') {
  try {
    if (rawUrl.toLowerCase().startsWith('magnet:')) {
      const u = new URL(rawUrl);
      const dn = u.searchParams.get('dn');
      return sanitizeFilename(dn ? `${dn}.magnet` : 'magnet-download.magnet');
    }
    const parsed = new URL(rawUrl);
    const pathname = decodeURIComponent(parsed.pathname || '');
    let base = path.basename(pathname);
    if (!base || base === '/' || base === '.') {
      base = parsed.hostname.replace(/[^a-zA-Z0-9.-]/g, '_') || 'download';
    }
    if (!path.extname(base) && contentType) {
      const mimeMap = {
        'application/zip': '.zip',
        'application/pdf': '.pdf',
        'application/x-msdownload': '.exe',
        'application/vnd.microsoft.portable-executable': '.exe',
        'application/x-iso9660-image': '.iso',
        'video/mp4': '.mp4',
        'video/webm': '.webm',
        'video/x-matroska': '.mkv',
        'audio/mpeg': '.mp3',
        'audio/mp4': '.m4a',
        'image/png': '.png',
        'image/jpeg': '.jpg',
        'image/webp': '.webp',
        'text/html': '.html',
        'text/plain': '.txt',
        'application/json': '.json',
        'application/x-bittorrent': '.torrent'
      };
      const cleanMime = contentType.split(';')[0].trim().toLowerCase();
      if (mimeMap[cleanMime]) base += mimeMap[cleanMime];
    }
    return sanitizeFilename(base);
  } catch (_) {
    return 'download.bin';
  }
}

function resolveUniqueFilePath(dir, filename) {
  const safeName = sanitizeFilename(filename);
  const ext = path.extname(safeName);
  const stem = path.basename(safeName, ext);
  let candidate = path.join(dir, safeName);
  let counter = 1;
  while (fs.existsSync(candidate) || fs.existsSync(`${candidate}.ndm.part`)) {
    candidate = path.join(dir, `${stem} (${counter})${ext}`);
    counter++;
  }
  return {
    fullPath: candidate,
    filename: path.basename(candidate)
  };
}

function isHlsOrDashUrl(rawUrl) {
  if (!rawUrl) return false;
  const clean = rawUrl.split('?')[0].split('#')[0].toLowerCase();
  return clean.endsWith('.m3u8') || clean.endsWith('.mpd');
}

function isVideoSiteUrl(rawUrl) {
  if (!rawUrl) return false;
  if (isHlsOrDashUrl(rawUrl)) return true;
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    const videoHosts = [
      'youtube.com',
      'www.youtube.com',
      'm.youtube.com',
      'youtu.be',
      'vimeo.com',
      'www.vimeo.com',
      'dailymotion.com',
      'www.dailymotion.com',
      'twitch.tv',
      'www.twitch.tv',
      'clips.twitch.tv',
      'tiktok.com',
      'www.tiktok.com',
      'facebook.com',
      'www.facebook.com',
      'fb.watch',
      'instagram.com',
      'www.instagram.com',
      'twitter.com',
      'x.com',
      'reddit.com',
      'www.reddit.com',
      'soundcloud.com'
    ];
    if (videoHosts.some((vh) => host === vh || host.endsWith('.' + vh))) {
      const ext = path.extname(u.pathname).toLowerCase();
      if (!['.zip', '.exe', '.pdf', '.png', '.jpg', '.mp4', '.webm'].includes(ext)) {
        return true;
      }
    }
    return false;
  } catch (_) {
    return false;
  }
}

class TokenBucketLimiter {
  constructor() {
    this.limitBytesPerSec = 0; // 0 = unlimited
    this.tokens = 0;
    this.lastRefill = Date.now();
  }

  setLimitKBps(kbps) {
    const val = Math.max(0, Number(kbps) || 0);
    this.limitBytesPerSec = Math.round(val * 1024);
    this.tokens = this.limitBytesPerSec;
    this.lastRefill = Date.now();
  }

  async consume(bytes) {
    if (this.limitBytesPerSec <= 0) return;
    let remaining = bytes;
    while (remaining > 0 && this.limitBytesPerSec > 0) {
      const now = Date.now();
      const elapsedSec = (now - this.lastRefill) / 1000;
      if (elapsedSec > 0) {
        this.tokens = Math.min(
          this.limitBytesPerSec,
          this.tokens + elapsedSec * this.limitBytesPerSec
        );
        this.lastRefill = now;
      }
      if (this.tokens >= 1024 || this.tokens >= remaining) {
        const take = Math.min(remaining, Math.max(1, Math.floor(this.tokens)));
        this.tokens -= take;
        remaining -= take;
      } else {
        await new Promise((r) => setTimeout(r, 35));
      }
    }
  }
}

class DownloadEngine extends EventEmitter {
  constructor({ dataDir, defaultDownloadDir }) {
    super();
    this.dataDir = dataDir;
    this.defaultDownloadDir = defaultDownloadDir || path.join(os.homedir(), 'Downloads', 'Downly');
    this.binDir = path.join(this.dataDir, 'bin');
    this.settingsFile = path.join(this.dataDir, 'settings.json');
    this.downloadsFile = path.join(this.dataDir, 'downloads.json');

    this.settings = {
      downloadDir: this.defaultDownloadDir,
      useCategoryFolders: true,
      defaultConnections: 16,
      maxConcurrent: 4,
      speedLimitEnabled: false,
      speedLimitKBps: 2048,
      autoCatchBrowser: true,
      showCatchDialog: true,
      monitorClipboard: false,
      minimizeToTray: true,
      launchOnStartup: false,
      theme: 'whitelight',
      popupMode: 'separate', // 'separate' | 'grouped'
      autoClosePopup: false,
      minInterceptSizeKB: 64,
      interceptExtensions: [
        'zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz',
        'exe', 'msi', 'dmg', 'iso', 'apk', 'deb', 'rpm', 'ccx', 'vsix',
        'mp4', 'mkv', 'webm', 'avi', 'mov', 'flv', 'ts',
        'mp3', 'flac', 'wav', 'aac', 'm4a', 'ogg',
        'pdf', 'docx', 'xlsx', 'pptx', 'epub',
        'torrent'
      ],
      scheduler: {
        enabled: false,
        startTime: '01:00',
        stopTime: '07:00',
        maxConcurrentInQueue: 2,
        exitOnComplete: false,
        queueRunning: false
      }
    };

    this.items = new Map(); // id -> download record
    this.activeControllers = new Map(); // id -> runtime controller
    this.videoProbeCache = new Map(); // url -> { ts, data }
    this.limiter = new TokenBucketLimiter();
    this._saveTimer = null;
    this._schedulerInterval = null;
  }

  async init() {
    await fsp.mkdir(this.dataDir, { recursive: true });
    await fsp.mkdir(this.binDir, { recursive: true });
    await this._loadSettings();
    await fsp.mkdir(this.settings.downloadDir, { recursive: true });
    await this._loadDownloads();
    this._applyLimiter();
    this._startSchedulerClock();
  }

  async _loadSettings() {
    try {
      const raw = await fsp.readFile(this.settingsFile, 'utf8');
      const parsed = JSON.parse(raw);
      this.settings = {
        ...this.settings,
        ...parsed,
        scheduler: {
          ...this.settings.scheduler,
          ...(parsed.scheduler || {})
        }
      };
    } catch (_) {
      await this._saveSettings();
    }
  }

  async _saveSettings() {
    await fsp.writeFile(this.settingsFile, JSON.stringify(this.settings, null, 2), 'utf8');
  }

  async updateSettings(patch) {
    this.settings = {
      ...this.settings,
      ...patch,
      scheduler: {
        ...this.settings.scheduler,
        ...(patch.scheduler || {})
      }
    };
    this._applyLimiter();
    await fsp.mkdir(this.settings.downloadDir, { recursive: true });
    await this._saveSettings();
    this.emit('settings-updated', this.settings);
    this._pumpQueue();
    return this.settings;
  }

  _applyLimiter() {
    if (this.settings.speedLimitEnabled && this.settings.speedLimitKBps > 0) {
      this.limiter.setLimitKBps(this.settings.speedLimitKBps);
    } else {
      this.limiter.setLimitKBps(0);
    }
  }

  async _loadDownloads() {
    try {
      const raw = await fsp.readFile(this.downloadsFile, 'utf8');
      const list = JSON.parse(raw);
      for (const item of list) {
        // Recover crash-interrupted items gracefully via .ndm.meta.json sidecar
        if (item.status === 'downloading' || item.status === 'probing') {
          item.status = 'paused';
          item.speed = 0;
          item.eta = null;
          await this._recoverSidecarMeta(item);
        }
        item.speed = 0;
        this.items.set(item.id, item);
      }
    } catch (_) {
      // Fresh installation
    }
  }

  async _recoverSidecarMeta(item) {
    const metaPath = `${item.savePath}.ndm.meta.json`;
    try {
      const raw = await fsp.readFile(metaPath, 'utf8');
      const meta = JSON.parse(raw);
      if (Array.isArray(meta.segments) && meta.segments.length > 0) {
        item.segments = meta.segments.map((s) => ({
          ...s,
          speed: 0,
          status: s.current > s.end ? 'completed' : 'paused'
        }));
        item.downloadedBytes = item.segments.reduce(
          (acc, s) => acc + Math.max(0, Math.min(s.current, s.end + 1) - s.start),
          0
        );
        item.progress = item.totalBytes > 0 ? Math.min(100, (item.downloadedBytes / item.totalBytes) * 100) : 0;
      }
    } catch (_) {
      // No sidecar yet
    }
  }

  scheduleSave() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(async () => {
      this._saveTimer = null;
      await this.saveDownloadsNow();
    }, 600);
  }

  async saveDownloadsNow() {
    const serializable = Array.from(this.items.values());
    try {
      await fsp.writeFile(this.downloadsFile, JSON.stringify(serializable, null, 2), 'utf8');
    } catch (_) {
      // ignore transient write collision
    }
  }

  getAllDownloads() {
    return Array.from(this.items.values()).sort((a, b) => b.addedAt - a.addedAt);
  }

  getDownload(id) {
    return this.items.get(id) || null;
  }

  _buildHeaders(customHeaders = {}) {
    const headers = {
      'User-Agent': customHeaders.userAgent || customHeaders['User-Agent'] || DEFAULT_USER_AGENT,
      Accept: '*/*',
      'Accept-Encoding': 'identity',
      Connection: 'keep-alive'
    };
    if (customHeaders.referer || customHeaders.Referer) {
      headers.Referer = customHeaders.referer || customHeaders.Referer;
    }
    if (customHeaders.cookie || customHeaders.Cookie) {
      headers.Cookie = customHeaders.cookie || customHeaders.Cookie;
    }
    if (customHeaders.authorization || customHeaders.Authorization) {
      headers.Authorization = customHeaders.authorization || customHeaders.Authorization;
    }
    return headers;
  }

  /**
   * Perform an HTTP/HTTPS request following up to 10 redirects.
   */
  _requestWithRedirects(targetUrl, options = {}, redirectCount = 0) {
    return new Promise((resolve, reject) => {
      if (redirectCount > 10) {
        return reject(new Error('Too many HTTP redirects'));
      }
      let parsed;
      try {
        parsed = new URL(targetUrl);
      } catch (err) {
        return reject(new Error(`Invalid URL: ${targetUrl}`));
      }

      const isHttps = parsed.protocol === 'https:';
      const transport = isHttps ? https : http;

      const reqOptions = {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: options.method || 'GET',
        headers: { ...(options.headers || {}) },
        timeout: options.timeout || 45000,
        agent: isHttps ? HTTPS_AGENT : HTTP_AGENT,
        rejectUnauthorized: false
      };

      const req = transport.request(reqOptions, (res) => {
        const code = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
          res.resume();
          let nextUrl;
          try {
            nextUrl = new URL(res.headers.location, targetUrl).toString();
          } catch (e) {
            return reject(e);
          }
          const nextMethod = code === 303 ? 'GET' : reqOptions.method;
          // Strip Cookie / Authorization when redirecting across different hosts (e.g. GitHub -> S3/CDN)
          const nextHeaders = { ...(options.headers || {}) };
          try {
            const nextHost = new URL(nextUrl).hostname.toLowerCase();
            if (nextHost !== parsed.hostname.toLowerCase()) {
              delete nextHeaders.Cookie;
              delete nextHeaders.cookie;
              delete nextHeaders.Authorization;
              delete nextHeaders.authorization;
            }
          } catch (_) {}

          return resolve(
            this._requestWithRedirects(
              nextUrl,
              { ...options, method: nextMethod, headers: nextHeaders },
              redirectCount + 1
            )
          );
        }
        resolve({ req, res, finalUrl: targetUrl });
      });

      req.on('socket', (socket) => {
        if (socket && typeof socket.setNoDelay === 'function') {
          socket.setNoDelay(true);
        }
      });
      req.on('timeout', () => {
        req.destroy(new Error('Connection timed out'));
      });
      req.on('error', (err) => reject(err));
      if (options.onRequest) options.onRequest(req);
      req.end();
    });
  }

  /**
   * Probe a URL to extract real filename, byte size, range capability, MIME type, and category.
   */
  async probeUrl(rawUrl, customHeaders = {}) {
    if (!rawUrl || typeof rawUrl !== 'string') {
      throw new Error('URL is required');
    }
    const trimmed = rawUrl.trim();

    if (trimmed.toLowerCase().startsWith('magnet:')) {
      const filename = guessFilenameFromUrl(trimmed);
      const cat = detectCategory(filename, trimmed);
      return {
        url: trimmed,
        finalUrl: trimmed,
        filename,
        totalBytes: 0,
        acceptRanges: false,
        contentType: 'application/x-magnet',
        etag: null,
        lastModified: null,
        category: cat.id,
        suggestedDir: this._getCategoryFolder(cat),
        isVideoSite: false,
        isMagnet: true
      };
    }

    if (isVideoSiteUrl(trimmed)) {
      const ytdlpInfo = await this.probeVideoUrl(trimmed).catch(() => null);
      const filename = sanitizeFilename(
        ytdlpInfo && ytdlpInfo.title ? `${ytdlpInfo.title}.mp4` : guessFilenameFromUrl(trimmed, 'video/mp4')
      );
      const cat = { id: 'video', label: 'Video', folder: 'Video' };
      return {
        url: trimmed,
        finalUrl: trimmed,
        filename,
        totalBytes: (ytdlpInfo && ytdlpInfo.filesize) || 0,
        acceptRanges: false,
        contentType: 'video/mp4',
        etag: null,
        lastModified: null,
        category: 'video',
        suggestedDir: this._getCategoryFolder(cat),
        isVideoSite: true,
        videoInfo: ytdlpInfo
      };
    }

    const baseHeaders = this._buildHeaders(customHeaders);
    let finalUrl = trimmed;
    let totalBytes = 0;
    let acceptRanges = false;
    let contentType = '';
    let etag = null;
    let lastModified = null;
    let cdFilename = null;

    // Step 1: Probe via GET with Range: bytes=0-0 (most reliable across CDNs, GitHub Releases, S3, Cloudflare)
    let probeSucceeded = false;
    try {
      const { req, res, finalUrl: resolvedUrl } = await this._requestWithRedirects(trimmed, {
        method: 'GET',
        headers: {
          ...baseHeaders,
          Range: 'bytes=0-0'
        },
        timeout: 15000
      });
      const code = res.statusCode || 0;
      if (code >= 200 && code < 300) {
        probeSucceeded = true;
        finalUrl = resolvedUrl;
        contentType = res.headers['content-type'] || '';
        etag = res.headers.etag || null;
        lastModified = res.headers['last-modified'] || null;
        cdFilename = parseContentDisposition(res.headers['content-disposition']);

        if (code === 206 && res.headers['content-range']) {
          acceptRanges = true;
          const crMatch = String(res.headers['content-range']).match(/\/(\d+)/);
          if (crMatch && crMatch[1]) {
            totalBytes = Number(crMatch[1]);
          }
        } else {
          if (String(res.headers['accept-ranges'] || '').toLowerCase().includes('bytes')) {
            acceptRanges = true;
          }
          if (res.headers['content-length']) {
            totalBytes = Number(res.headers['content-length']) || 0;
          }
        }
      }
      res.destroy();
      req.destroy();
    } catch (_) {}

    // Step 2: Fallback to HEAD if Range probe was rejected (e.g. 400/403/405/416)
    if (!probeSucceeded) {
      try {
        const { req, res, finalUrl: resolvedUrl } = await this._requestWithRedirects(trimmed, {
          method: 'HEAD',
          headers: baseHeaders,
          timeout: 12000
        });
        const code = res.statusCode || 0;
        if (code >= 200 && code < 300) {
          probeSucceeded = true;
          finalUrl = resolvedUrl;
          contentType = res.headers['content-type'] || '';
          etag = res.headers.etag || null;
          lastModified = res.headers['last-modified'] || null;
          cdFilename = parseContentDisposition(res.headers['content-disposition']);
          acceptRanges = String(res.headers['accept-ranges'] || '').toLowerCase().includes('bytes');
          totalBytes = Number(res.headers['content-length']) || 0;
        }
        res.destroy();
        req.destroy();
      } catch (_) {}
    }

    // Step 3: Fallback to plain GET header peek if both Range and HEAD were rejected
    if (!probeSucceeded) {
      try {
        const { req, res, finalUrl: resolvedUrl } = await this._requestWithRedirects(trimmed, {
          method: 'GET',
          headers: baseHeaders,
          timeout: 12000
        });
        finalUrl = resolvedUrl;
        contentType = res.headers['content-type'] || '';
        etag = res.headers.etag || null;
        lastModified = res.headers['last-modified'] || null;
        cdFilename = parseContentDisposition(res.headers['content-disposition']);
        acceptRanges = String(res.headers['accept-ranges'] || '').toLowerCase().includes('bytes');
        totalBytes = Number(res.headers['content-length']) || 0;
        res.destroy();
        req.destroy();
      } catch (_) {}
    }

    const filename = sanitizeFilename(
      customHeaders.suggestedFilename || cdFilename || guessFilenameFromUrl(finalUrl, contentType)
    );
    const cat = detectCategory(filename, finalUrl);

    return {
      url: trimmed,
      finalUrl,
      filename,
      totalBytes,
      acceptRanges: acceptRanges && totalBytes > 256 * 1024,
      contentType,
      etag,
      lastModified,
      category: cat.id,
      suggestedDir: this._getCategoryFolder(cat),
      isVideoSite: false
    };
  }

  _getCategoryFolder(catObj) {
    if (!this.settings.useCategoryFolders || !catObj || !catObj.folder) {
      return this.settings.downloadDir;
    }
    return path.join(this.settings.downloadDir, catObj.folder);
  }

  /**
   * Add a new download task and optionally start immediately or put in queue.
   */
  async addDownload(payload, options = {}) {
    const rawUrl = (payload.url || '').trim();
    if (!rawUrl) throw new Error('Download URL cannot be empty');

    const videoSite = Boolean(payload.isVideoSite || isVideoSiteUrl(rawUrl));
    let probe = payload.probe || null;

    // Fast path: never block startup with a slow yt-dlp/HTTP probe if we already know filename or it's a video site
    if (!probe) {
      if (videoSite || payload.filename) {
        const guessedName = sanitizeFilename(
          payload.filename || guessFilenameFromUrl(rawUrl, videoSite ? 'video/mp4' : '')
        );
        probe = {
          url: rawUrl,
          finalUrl: rawUrl,
          filename: guessedName,
          totalBytes: Number(payload.totalBytes) || 0,
          acceptRanges: false,
          contentType: videoSite ? 'video/mp4' : '',
          etag: null,
          lastModified: null,
          category: payload.category || (videoSite ? 'video' : detectCategory(guessedName, rawUrl).id),
          isVideoSite: videoSite,
          _skipPreProbe: true
        };
      } else {
        probe = {
          url: rawUrl,
          finalUrl: rawUrl,
          filename: sanitizeFilename(guessFilenameFromUrl(rawUrl)),
          totalBytes: Number(payload.totalBytes) || 0,
          acceptRanges: false,
          contentType: '',
          etag: null,
          lastModified: null,
          category: detectCategory(guessFilenameFromUrl(rawUrl), rawUrl).id,
          isVideoSite: false,
          _skipPreProbe: true
        };
      }
    }

    const chosenName = sanitizeFilename(payload.filename || probe.filename || 'download.bin');
    const cat = detectCategory(chosenName, rawUrl);
    const targetDir = payload.saveDir || this._getCategoryFolder(cat);
    await fsp.mkdir(targetDir, { recursive: true });

    const unique = resolveUniqueFilePath(targetDir, chosenName);
    const connections = Math.max(
      1,
      Math.min(32, Number(payload.connections) || this.settings.defaultConnections || 8)
    );

    const id = crypto.randomUUID();
    const startImmediately = payload.startNow !== false && !payload.addToQueueOnly;

    const record = {
      id,
      url: rawUrl,
      finalUrl: probe.finalUrl || rawUrl,
      filename: unique.filename,
      saveDir: targetDir,
      savePath: unique.fullPath,
      category: payload.category || cat.id,
      totalBytes: Number(payload.totalBytes || probe.totalBytes) || 0,
      downloadedBytes: 0,
      progress: 0,
      speed: 0,
      eta: null,
      status: startImmediately ? 'downloading' : 'scheduled',
      queueName: payload.queueName || 'main',
      connections,
      acceptRanges: Boolean(probe.acceptRanges),
      _alreadyProbed: Boolean(!probe._skipPreProbe && probe.totalBytes > 0),
      etag: probe.etag || null,
      lastModified: probe.lastModified || null,
      contentType: probe.contentType || '',
      headers: payload.headers || {},
      isVideoSite: videoSite,
      videoFormat: payload.videoFormat || 'best',
      videoFormatSpec: payload.videoFormatSpec || '',
      mergeContainer: payload.mergeContainer || 'mp4',
      isSubtitle: Boolean(payload.isSubtitle),
      subLang: payload.subLang || 'en',
      segments: [],
      blockMap: new Array(64).fill(0), // 0=empty, 1=active, 2=done
      logs: [
        `[${new Date().toLocaleTimeString()}] Task created (${unique.filename})`
      ],
      error: null,
      checksums: null,
      addedAt: Date.now(),
      completedAt: null,
      sourcePage: payload.sourcePage || (payload.headers && payload.headers.referer) || ''
    };

    this.items.set(id, record);
    this.scheduleSave();
    this.emit('download-added', record, { skipPopup: Boolean(options.skipPopup) });

    if (startImmediately) {
      // Mark queued internally so _pumpQueue starts it immediately on next tick without blocking IPC return
      record.status = 'queued';
      setImmediate(() => this._pumpQueue(id));
    }

    return record;
  }

  _appendLog(item, message) {
    const line = `[${new Date().toLocaleTimeString()}] ${message}`;
    item.logs = [...(item.logs || []).slice(-79), line];
  }

  _countActiveDownloads() {
    return this.activeControllers.size;
  }

  _pumpQueue(forceStartId = null) {
    const maxConcurrent = Math.max(1, Number(this.settings.maxConcurrent) || 3);

    if (forceStartId) {
      const target = this.items.get(forceStartId);
      if (target && (target.status === 'queued' || target.status === 'paused' || target.status === 'error' || target.status === 'scheduled')) {
        if (this._countActiveDownloads() < maxConcurrent) {
          this._startItemExecution(target);
          return;
        } else {
          target.status = 'queued';
          this.emit('download-updated', target);
        }
      }
    }

    for (const item of this.items.values()) {
      if (this._countActiveDownloads() >= maxConcurrent) break;
      if (item.status === 'queued') {
        this._startItemExecution(item);
      }
    }

    // Also pump scheduled queue if queueRunning is true
    if (this.settings.scheduler && this.settings.scheduler.queueRunning) {
      const qMax = Math.max(1, Number(this.settings.scheduler.maxConcurrentInQueue) || 2);
      let activeScheduled = 0;
      for (const id of this.activeControllers.keys()) {
        const it = this.items.get(id);
        if (it && it.queueName === 'scheduled') activeScheduled++;
      }
      let remainingScheduled = 0;
      for (const item of this.items.values()) {
        if (item.status === 'scheduled') {
          remainingScheduled++;
          if (
            this._countActiveDownloads() < maxConcurrent &&
            activeScheduled < qMax
          ) {
            activeScheduled++;
            remainingScheduled--;
            this._startItemExecution(item);
          }
        }
      }
      if (activeScheduled === 0 && remainingScheduled === 0) {
        this.settings.scheduler.queueRunning = false;
        this._saveSettings().catch(() => {});
        this.emit('queue-completed', { exitOnComplete: this.settings.scheduler.exitOnComplete });
      }
    }
  }

  async _startItemExecution(item) {
    if (this.activeControllers.has(item.id)) return;

    if (item.url.toLowerCase().startsWith('magnet:')) {
      item.status = 'error';
      item.error = 'Magnet URI saved. Enable external torrent handler or open .torrent directly.';
      this._appendLog(item, item.error);
      this.emit('download-updated', item);
      this.scheduleSave();
      return;
    }

    if (item.isVideoSite) {
      return this._executeVideoDownload(item);
    }

    let resolveDone;
    const donePromise = new Promise((r) => {
      resolveDone = r;
    });

    const controller = {
      aborted: false,
      paused: false,
      requests: new Set(),
      responses: new Set(),
      fileHandle: null,
      speedSamples: [],
      lastBytesSnapshot: item.downloadedBytes || 0,
      lastTickTime: Date.now(),
      tickTimer: null,
      metaTimer: null,
      donePromise,
      resolveDone
    };
    this.activeControllers.set(item.id, controller);

    item.status = 'downloading';
    item.error = null;
    this._appendLog(item, `Connecting to ${item.finalUrl || item.url}...`);
    this.emit('download-updated', item);

    try {
      await fsp.mkdir(item.saveDir, { recursive: true });

      // Only probe if not already probed during Add URL dialog
      if ((!item.segments || item.segments.length === 0) && !item._alreadyProbed) {
        const freshProbe = await this.probeUrl(item.url, item.headers);
        item.finalUrl = freshProbe.finalUrl || item.url;
        if (freshProbe.totalBytes > 0) item.totalBytes = freshProbe.totalBytes;
        item.acceptRanges = freshProbe.acceptRanges;
        if (freshProbe.etag) item.etag = freshProbe.etag;
        if (freshProbe.lastModified) item.lastModified = freshProbe.lastModified;
        if (freshProbe.contentType) item.contentType = freshProbe.contentType;
        item._alreadyProbed = true;
      }

      const partPath = `${item.savePath}.ndm.part`;
      const metaPath = `${item.savePath}.ndm.meta.json`;

      // Prepare segments
      const useMulti = item.acceptRanges && item.totalBytes > 256 * 1024 && item.connections > 1;
      const numSegments = useMulti ? item.connections : 1;

      if (!item.segments || item.segments.length === 0 || !useMulti) {
        if (!useMulti) {
          item.downloadedBytes = 0;
          item.segments = [
            {
              index: 0,
              start: 0,
              current: 0,
              end: item.totalBytes > 0 ? item.totalBytes - 1 : -1,
              speed: 0,
              status: 'active'
            }
          ];
          await fsp.writeFile(partPath, Buffer.alloc(0));
        } else {
          // Initialize segmented ranges
          const chunkSize = Math.floor(item.totalBytes / numSegments);
          item.segments = [];
          for (let i = 0; i < numSegments; i++) {
            const start = i * chunkSize;
            const end = i === numSegments - 1 ? item.totalBytes - 1 : (i + 1) * chunkSize - 1;
            item.segments.push({
              index: i,
              start,
              current: start,
              end,
              speed: 0,
              status: 'active'
            });
          }
          item.downloadedBytes = 0;
          // Create sparse / pre-sized part file
          const fhInit = await fsp.open(partPath, 'w');
          await fhInit.truncate(item.totalBytes);
          await fhInit.close();
          this._appendLog(
            item,
            `Pre-allocated ${(item.totalBytes / (1024 * 1024)).toFixed(2)} MB across ${numSegments} parallel connections`
          );
        }
      } else {
        // Resuming existing multi-segment download!
        if (!fs.existsSync(partPath)) {
          // Part file was removed externally; restart cleanly
          for (const seg of item.segments) {
            seg.current = seg.start;
            seg.status = 'active';
          }
          item.downloadedBytes = 0;
          const fhInit = await fsp.open(partPath, 'w');
          if (item.totalBytes > 0) await fhInit.truncate(item.totalBytes);
          await fhInit.close();
          this._appendLog(item, 'Part file missing on resume; restarting segments from offset 0');
        } else {
          this._appendLog(
            item,
            `Resuming from ${((item.downloadedBytes / Math.max(1, item.totalBytes)) * 100).toFixed(1)}% (${item.segments.length} segments)`
          );
        }
      }

      controller.fileHandle = await fsp.open(partPath, 'r+');
      controller.lastBytesSnapshot = item.downloadedBytes;
      controller.lastTickTime = Date.now();

      // Start 250ms live UI & speed telemetry timer
      controller.tickTimer = setInterval(() => {
        this._updateTelemetry(item, controller);
      }, 250);

      // Start 1000ms crash-safe sidecar saver
      controller.metaTimer = setInterval(() => {
        this._writeSidecarMeta(metaPath, item).catch(() => {});
      }, 1000);

      // Launch workers for all unfinished segments
      const workers = item.segments.map((seg) =>
        this._runSegmentWorker(item, seg, controller, useMulti)
      );

      await Promise.all(workers);

      this._clearTimers(controller);
      if (controller.fileHandle) {
        await controller.fileHandle.sync().catch(() => {});
        await controller.fileHandle.close().catch(() => {});
        controller.fileHandle = null;
      }

      if (controller.aborted) {
        this.activeControllers.delete(item.id);
        if (controller.paused) {
          item.status = 'paused';
          item.speed = 0;
          item.eta = null;
          await this._writeSidecarMeta(metaPath, item).catch(() => {});
          this._appendLog(item, 'Download paused safely.');
        }
        this.emit('download-updated', item);
        this.scheduleSave();
        controller.resolveDone();
        this._pumpQueue();
        return;
      }

      // Verify all segments completed
      await fsp.rename(partPath, item.savePath);
      await fsp.unlink(metaPath).catch(() => {});

      const stat = await fsp.stat(item.savePath).catch(() => null);
      if (stat && stat.size > 0) {
        item.totalBytes = stat.size;
        item.downloadedBytes = stat.size;
      }
      item.progress = 100;
      item.speed = 0;
      item.eta = 0;
      item.status = 'completed';
      item.completedAt = Date.now();
      item.blockMap = new Array(64).fill(2);
      for (const s of item.segments) {
        s.status = 'completed';
        s.speed = 0;
      }
      this._appendLog(item, `Download completed -> ${item.savePath}`);

      this.activeControllers.delete(item.id);
      this.emit('download-updated', item);
      this.emit('download-completed', item);
      this.scheduleSave();
      controller.resolveDone();
      this._pumpQueue();
    } catch (err) {
      this._clearTimers(controller);
      if (controller.fileHandle) {
        await controller.fileHandle.close().catch(() => {});
        controller.fileHandle = null;
      }
      this.activeControllers.delete(item.id);

      if (controller.aborted && controller.paused) {
        item.status = 'paused';
        item.speed = 0;
        item.eta = null;
        await this._writeSidecarMeta(`${item.savePath}.ndm.meta.json`, item).catch(() => {});
        this._appendLog(item, 'Download paused.');
      } else if (!controller.aborted) {
        item.status = 'error';
        item.speed = 0;
        item.eta = null;
        item.error = err.message || 'Network transfer error';
        await this._writeSidecarMeta(`${item.savePath}.ndm.meta.json`, item).catch(() => {});
        this._appendLog(item, `Error: ${item.error}`);
        this.emit('download-error', item);
      }

      this.emit('download-updated', item);
      this.scheduleSave();
      controller.resolveDone();
      this._pumpQueue();
    }
  }

  _stealWorkForIdleSegment(item, idleSeg) {
    // Dynamic Work-Stealing (IDM technique): split the largest remaining active segment in half!
    if (!item.acceptRanges || !Array.isArray(item.segments) || item.segments.length < 2 || item.segments.length >= 64) {
      return null;
    }
    let bestDonor = null;
    let maxRemaining = 512 * 1024; // Only split if donor has > 512 KB left
    for (const s of item.segments) {
      if (s === idleSeg || s.status !== 'active' || s.end < 0) continue;
      const safeCurrent = Math.max(s.current, s.reservedEnd || s.current);
      const rem = s.end - safeCurrent;
      if (rem > maxRemaining) {
        maxRemaining = rem;
        bestDonor = { seg: s, safeCurrent };
      }
    }
    if (!bestDonor) return null;

    const mid = bestDonor.safeCurrent + Math.floor((bestDonor.seg.end - bestDonor.safeCurrent) / 2);
    const stolenEnd = bestDonor.seg.end;
    bestDonor.seg.end = mid;

    const stolenSeg = {
      index: item.segments.length,
      start: mid + 1,
      current: mid + 1,
      end: stolenEnd,
      speed: 0,
      status: 'active'
    };
    item.segments.push(stolenSeg);
    return stolenSeg;
  }

  async _runSegmentWorker(item, initialSeg, controller, useRange) {
    let seg = initialSeg;
    while (!controller.aborted) {
      if (useRange && seg.end >= 0 && seg.current > seg.end) {
        seg.status = 'completed';
        seg.speed = 0;
        const stolen = this._stealWorkForIdleSegment(item, seg);
        if (stolen) {
          seg = stolen;
          continue;
        }
        return;
      }

      let retries = 0;
      const maxRetries = 10;
      let outcome = null;

      while (!controller.aborted && retries <= maxRetries) {
        try {
          outcome = await this._transferSegmentOnce(item, seg, controller, useRange);
          if (controller.aborted) return;
          break; // Completed this range; loop outer while to check for work-stealing!
        } catch (err) {
          if (controller.aborted) return;
          retries++;
          seg.speed = 0;
          if (retries > maxRetries) {
            seg.status = 'error';
            throw err;
          }
          const backoffMs = Math.min(8000, 450 * Math.pow(1.6, retries - 1) + Math.random() * 400);
          this._appendLog(
            item,
            `Connection #${seg.index + 1} retrying (${retries}/${maxRetries}): ${err.message}`
          );
          await new Promise((r) => setTimeout(r, backoffMs));
        }
      }

      if (outcome && (outcome.abortSegment || outcome.downgradedToSingle)) {
        seg.status = 'completed';
        seg.speed = 0;
        return;
      }

      if (!useRange || !item.acceptRanges) {
        seg.status = 'completed';
        seg.speed = 0;
        return;
      }
    }
  }

  async _transferSegmentOnce(item, seg, controller, useRange) {
    if (controller.aborted) return;
    if (useRange && seg.end >= 0 && seg.current > seg.end) return;

    const headers = this._buildHeaders(item.headers);
    if (useRange && seg.end >= 0) {
      headers.Range = `bytes=${seg.current}-${seg.end}`;
    }

    seg.status = 'active';
    let segBytesSinceTick = 0;
    let segLastTick = Date.now();

    const { req, res } = await this._requestWithRedirects(item.finalUrl || item.url, {
      method: 'GET',
      headers,
      timeout: 45000,
      onRequest: (r) => {
        controller.requests.add(r);
        r.on('close', () => controller.requests.delete(r));
      }
    });

    controller.responses.add(res);
    res.on('close', () => controller.responses.delete(res));

    // Coalesced 256KB write buffer dramatically reduces Windows disk syscalls & boosts speed
    let pendingChunks = [];
    let pendingLen = 0;

    const flushBuffer = async (allowOnPause = false) => {
      if (pendingLen === 0 || !controller.fileHandle || (controller.aborted && !allowOnPause)) {
        pendingChunks = [];
        pendingLen = 0;
        return;
      }
      const combined = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks, pendingLen);
      pendingChunks = [];
      pendingLen = 0;

      let writeLen = combined.length;
      if (useRange && seg.end >= 0) {
        const maxAllowed = seg.end - seg.current + 1;
        if (maxAllowed <= 0) return;
        if (writeLen > maxAllowed) writeLen = maxAllowed;
      }

      const writeOffset = seg.current;
      seg.reservedEnd = writeOffset + writeLen;
      try {
        await controller.fileHandle.write(combined, 0, writeLen, writeOffset);
      } finally {
        seg.reservedEnd = 0;
      }
      seg.current = writeOffset + writeLen;
      segBytesSinceTick += writeLen;

      const now = Date.now();
      if (now - segLastTick >= 200) {
        seg.speed = Math.round((segBytesSinceTick * 1000) / Math.max(1, now - segLastTick));
        segBytesSinceTick = 0;
        segLastTick = now;
      }

      if (item.segments.length > 1) {
        let sum = 0;
        for (const s of item.segments) {
          sum += Math.max(0, s.current - s.start);
        }
        item.downloadedBytes = sum;
      } else {
        item.downloadedBytes = seg.current;
      }
    };

    try {
      if (controller.aborted) {
        res.destroy();
        req.destroy();
        return;
      }

      const code = res.statusCode || 0;
      if (code < 200 || code >= 300) {
        res.destroy();
        throw new Error(`HTTP ${code} (${res.statusMessage || 'Request failed'})`);
      }

      let downgradedToSingle = false;
      // Guard: if we requested Range for segment > 0, server MUST return 206
      if (useRange && code === 200 && seg.index > 0) {
        res.destroy();
        return { abortSegment: true };
      }
      if (useRange && code === 200 && seg.index === 0) {
        const totalLen = Number(res.headers['content-length']) || 0;
        item.acceptRanges = false;
        item.totalBytes = totalLen;
        seg.start = 0;
        seg.current = 0;
        seg.end = totalLen > 0 ? totalLen - 1 : -1;
        item.segments = [seg];
        useRange = false;
        downgradedToSingle = true;
      }

      for await (const chunk of res) {
        if (controller.aborted || !controller.fileHandle) {
          await flushBuffer(controller.paused).catch(() => {});
          res.destroy();
          return;
        }

        if (this.limiter.limitBytesPerSec > 0) {
          await this.limiter.consume(chunk.length);
          if (controller.aborted || !controller.fileHandle) {
            await flushBuffer(controller.paused).catch(() => {});
            res.destroy();
            return;
          }
        }

        pendingChunks.push(chunk);
        pendingLen += chunk.length;

        const reachedEnd = useRange && seg.end >= 0 && seg.current + pendingLen > seg.end;
        if (pendingLen >= WRITE_BUFFER_BYTES || reachedEnd) {
          await flushBuffer(false);
          if (useRange && seg.end >= 0 && seg.current > seg.end) {
            res.destroy();
            return;
          }
        }
      }

      await flushBuffer(controller.paused);

      if (controller.aborted) return;
      if (useRange && seg.end >= 0 && seg.current <= seg.end) {
        throw new Error('Premature stream EOF before byte range completed');
      }
      return downgradedToSingle ? { downgradedToSingle: true } : null;
    } catch (err) {
      await flushBuffer(controller.paused).catch(() => {});
      if (controller.aborted) return;
      throw err;
    } finally {
      controller.responses.delete(res);
    }
  }

  _updateTelemetry(item, controller) {
    const now = Date.now();
    const elapsedSec = Math.max(0.05, (now - controller.lastTickTime) / 1000);
    const deltaBytes = Math.max(0, item.downloadedBytes - controller.lastBytesSnapshot);
    const instantSpeed = deltaBytes / elapsedSec;

    controller.lastBytesSnapshot = item.downloadedBytes;
    controller.lastTickTime = now;

    controller.speedSamples.push(instantSpeed);
    if (controller.speedSamples.length > 8) controller.speedSamples.shift();
    const avgSpeed =
      controller.speedSamples.reduce((a, b) => a + b, 0) / controller.speedSamples.length;

    item.speed = Math.round(avgSpeed);
    if (item.totalBytes > 0) {
      item.progress = Math.min(100, Number(((item.downloadedBytes / item.totalBytes) * 100).toFixed(2)));
      const remaining = Math.max(0, item.totalBytes - item.downloadedBytes);
      item.eta = item.speed > 0 ? Math.ceil(remaining / item.speed) : null;
      item.blockMap = this._computeBlockMap(item);
    } else {
      item.progress = 0;
      item.eta = null;
    }

    this.emit('download-updated', item);
  }

  _computeBlockMap(item) {
    const blocks = new Array(64).fill(0);
    if (!item.totalBytes || item.totalBytes <= 0 || !item.segments || item.segments.length === 0) {
      return blocks;
    }
    const blockSize = item.totalBytes / 64;
    for (let b = 0; b < 64; b++) {
      const bStart = b * blockSize;
      const bEnd = (b + 1) * blockSize;
      let filled = 0;
      let activeHere = false;
      for (const seg of item.segments) {
        const dlStart = seg.start;
        const dlEnd = seg.current;
        const overlap = Math.max(0, Math.min(bEnd, dlEnd) - Math.max(bStart, dlStart));
        filled += overlap;
        if (seg.status === 'active' && seg.current >= bStart && seg.current <= bEnd) {
          activeHere = true;
        }
      }
      if (filled >= blockSize * 0.92) {
        blocks[b] = 2; // completed block
      } else if (filled > 0 || activeHere) {
        blocks[b] = 1; // actively filling block
      }
    }
    return blocks;
  }

  async _writeSidecarMeta(metaPath, item) {
    const meta = {
      id: item.id,
      url: item.url,
      finalUrl: item.finalUrl,
      totalBytes: item.totalBytes,
      etag: item.etag,
      segments: item.segments
    };
    await fsp.writeFile(metaPath, JSON.stringify(meta), 'utf8');
  }

  _clearTimers(controller) {
    if (controller.tickTimer) {
      clearInterval(controller.tickTimer);
      controller.tickTimer = null;
    }
    if (controller.metaTimer) {
      clearInterval(controller.metaTimer);
      controller.metaTimer = null;
    }
  }

  async pauseDownload(id) {
    const item = this.items.get(id);
    if (!item) return null;

    const ctrl = this.activeControllers.get(id);
    if (ctrl) {
      ctrl.paused = true;
      ctrl.aborted = true;
      item.status = 'paused';
      item.speed = 0;
      if (ctrl.ytdlpProc) {
        try {
          ctrl.ytdlpProc.kill();
        } catch (_) {}
      }
      if (ctrl.responses) {
        for (const res of ctrl.responses) {
          try {
            res.destroy();
          } catch (_) {}
        }
      }
      for (const req of ctrl.requests) {
        try {
          req.destroy();
        } catch (_) {}
      }
      if (ctrl.donePromise) {
        await ctrl.donePromise;
      }
    } else if (item.status === 'queued' || item.status === 'scheduled') {
      item.status = 'paused';
      item.speed = 0;
      this.emit('download-updated', item);
      this.scheduleSave();
    }
    return item;
  }

  async resumeDownload(id) {
    const item = this.items.get(id);
    if (!item) return null;
    if (item.status === 'completed' || item.status === 'downloading') return item;

    item.status = 'queued';
    item.error = null;
    this.emit('download-updated', item);
    this.scheduleSave();
    this._pumpQueue(id);
    return item;
  }

  async pauseAll() {
    const ids = Array.from(this.items.keys());
    for (const id of ids) {
      const it = this.items.get(id);
      if (it && (it.status === 'downloading' || it.status === 'queued')) {
        await this.pauseDownload(id);
      }
    }
  }

  async resumeAll() {
    for (const item of this.items.values()) {
      if (item.status === 'paused' || item.status === 'error') {
        item.status = 'queued';
        item.error = null;
        this.emit('download-updated', item);
      }
    }
    this.scheduleSave();
    this._pumpQueue();
  }

  async removeDownload(id, deleteFileFromDisk = false) {
    const item = this.items.get(id);
    if (!item) return false;

    const ctrl = this.activeControllers.get(id);
    if (ctrl) {
      ctrl.paused = false;
      ctrl.aborted = true;
      this._clearTimers(ctrl);
      if (ctrl.ytdlpProc) {
        try {
          ctrl.ytdlpProc.kill();
        } catch (_) {}
      }
      if (ctrl.responses) {
        for (const res of ctrl.responses) {
          try {
            res.destroy();
          } catch (_) {}
        }
      }
      for (const req of ctrl.requests) {
        try {
          req.destroy();
        } catch (_) {}
      }
      if (ctrl.donePromise) {
        await ctrl.donePromise;
      }
      if (ctrl.fileHandle) {
        await ctrl.fileHandle.close().catch(() => {});
        ctrl.fileHandle = null;
      }
      this.activeControllers.delete(id);
    }

    // Remove .part and .meta files
    await fsp.unlink(`${item.savePath}.ndm.part`).catch(() => {});
    await fsp.unlink(`${item.savePath}.ndm.meta.json`).catch(() => {});

    if (deleteFileFromDisk) {
      await fsp.unlink(item.savePath).catch(() => {});
    }

    this.items.delete(id);
    this.emit('download-removed', id);
    this.scheduleSave();
    this._pumpQueue();
    return true;
  }

  async clearCompleted() {
    const removed = [];
    for (const [id, item] of this.items.entries()) {
      if (item.status === 'completed') {
        this.items.delete(id);
        removed.push(id);
      }
    }
    if (removed.length > 0) {
      this.emit('downloads-cleared', removed);
      this.scheduleSave();
    }
    return removed;
  }

  /**
   * Compute SHA-256 and MD5 checksums of a completed file.
   */
  async verifyChecksum(id) {
    const item = this.items.get(id);
    if (!item || !fs.existsSync(item.savePath)) {
      throw new Error('Completed file not found on disk');
    }
    const sha256 = crypto.createHash('sha256');
    const md5 = crypto.createHash('md5');

    await new Promise((resolve, reject) => {
      const stream = fs.createReadStream(item.savePath);
      stream.on('data', (chunk) => {
        sha256.update(chunk);
        md5.update(chunk);
      });
      stream.on('end', resolve);
      stream.on('error', reject);
    });

    item.checksums = {
      sha256: sha256.digest('hex'),
      md5: md5.digest('hex'),
      verifiedAt: Date.now()
    };
    this._appendLog(item, `SHA-256 verified: ${item.checksums.sha256}`);
    this.emit('download-updated', item);
    this.scheduleSave();
    return item.checksums;
  }

  /**
   * Webpage Link Grabber + Wildcard Pattern Expander (Batch Downloader).
   */
  async grabLinksFromWebpage(pageUrl, customHeaders = {}) {
    const headers = this._buildHeaders(customHeaders);
    const { res, finalUrl } = await this._requestWithRedirects(pageUrl, {
      method: 'GET',
      headers,
      timeout: 15000
    });

    const chunks = [];
    let total = 0;
    await new Promise((resolve, reject) => {
      res.on('data', (c) => {
        total += c.length;
        if (total <= 3 * 1024 * 1024) chunks.push(c);
      });
      res.on('end', resolve);
      res.on('error', reject);
    });

    const html = Buffer.concat(chunks).toString('utf8');
    const found = new Map();

    const attrRegex = /(?:href|src|data-src)\s*=\s*["']([^"'#]+)["']/gi;
    let match;
    while ((match = attrRegex.exec(html)) !== null) {
      const raw = match[1].trim();
      if (!raw || raw.startsWith('javascript:') || raw.startsWith('mailto:') || raw.startsWith('data:')) {
        continue;
      }
      try {
        const abs = new URL(raw, finalUrl).toString();
        if (!abs.startsWith('http://') && !abs.startsWith('https://') && !abs.startsWith('magnet:')) {
          continue;
        }
        const fname = guessFilenameFromUrl(abs);
        const ext = path.extname(fname).toLowerCase();
        const cat = detectCategory(fname, abs);
        if (!found.has(abs)) {
          found.set(abs, {
            url: abs,
            filename: fname,
            ext: ext || '(page)',
            category: cat.id
          });
        }
      } catch (_) {}
    }

    return Array.from(found.values());
  }

  expandWildcardPattern(pattern) {
    // Supports e.g. https://example.com/img_[01-20].jpg or https://example.com/part_[a-f].zip
    const numMatch = pattern.match(/\[(\d+)-(\d+)\]/);
    if (numMatch) {
      const startStr = numMatch[1];
      const endStr = numMatch[2];
      const padLen = startStr.length;
      const start = parseInt(startStr, 10);
      const end = parseInt(endStr, 10);
      if (!isNaN(start) && !isNaN(end) && end >= start && end - start <= 500) {
        const out = [];
        for (let i = start; i <= end; i++) {
          const num = String(i).padStart(padLen, '0');
          const url = pattern.replace(numMatch[0], num);
          const filename = guessFilenameFromUrl(url);
          out.push({ url, filename, category: detectCategory(filename, url).id });
        }
        return out;
      }
    }
    const charMatch = pattern.match(/\[([a-zA-Z])-([a-zA-Z])\]/);
    if (charMatch) {
      const start = charMatch[1].charCodeAt(0);
      const end = charMatch[2].charCodeAt(0);
      if (end >= start && end - start <= 52) {
        const out = [];
        for (let c = start; c <= end; c++) {
          const url = pattern.replace(charMatch[0], String.fromCharCode(c));
          const filename = guessFilenameFromUrl(url);
          out.push({ url, filename, category: detectCategory(filename, url).id });
        }
        return out;
      }
    }
    return [{ url: pattern, filename: guessFilenameFromUrl(pattern), category: detectCategory(guessFilenameFromUrl(pattern), pattern).id }];
  }

  /**
   * Video Grabber (yt-dlp integration + 1-click official binary installer).
   */
  getYtDlpPath() {
    const binName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
    const localBin = path.join(this.binDir, binName);
    if (fs.existsSync(localBin)) return localBin;
    // Also check legacy nova-download-manager/bin so existing tools work seamlessly
    if (process.env.APPDATA) {
      const legacyBin = path.join(process.env.APPDATA, 'nova-download-manager', 'bin', binName);
      if (fs.existsSync(legacyBin)) return legacyBin;
    }

    // Check system PATH
    const pathDirs = (process.env.PATH || '').split(path.delimiter);
    for (const dir of pathDirs) {
      const candidate = path.join(dir, binName);
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }

  async installYtDlp(onProgress) {
    const existing = this.getYtDlpPath();
    if (existing) return existing;

    const targetPath = path.join(this.binDir, 'yt-dlp.exe');
    const tempPath = `${targetPath}.tmp`;
    const downloadUrl = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe';

    const { res } = await this._requestWithRedirects(downloadUrl, {
      method: 'GET',
      headers: this._buildHeaders(),
      timeout: 30000
    });

    if ((res.statusCode || 0) >= 400) {
      res.destroy();
      throw new Error(`Failed to download yt-dlp.exe (HTTP ${res.statusCode})`);
    }

    const total = Number(res.headers['content-length']) || 0;
    let received = 0;
    const out = fs.createWriteStream(tempPath);

    await new Promise((resolve, reject) => {
      res.on('data', (chunk) => {
        received += chunk.length;
        if (onProgress && total > 0) {
          onProgress(Math.round((received / total) * 100));
        }
      });
      res.pipe(out);
      out.on('finish', resolve);
      out.on('error', reject);
      res.on('error', reject);
    });

    await fsp.rename(tempPath, targetPath);
    return targetPath;
  }

  _appendYtDlpHeaderArgs(args, headers = {}) {
    const ua = headers.userAgent || headers['User-Agent'] || DEFAULT_USER_AGENT;
    args.push('--user-agent', ua);
    const ref = headers.referer || headers.Referer || '';
    if (ref) args.push('--referer', ref);
    const cookie = headers.cookie || headers.Cookie || '';
    if (cookie) args.push('--add-header', `Cookie:${cookie}`);
  }

  async probeVideoUrl(videoUrl, customHeaders = {}) {
    const cleanUrl = (videoUrl || '').trim();
    const cached = this.videoProbeCache.get(cleanUrl);
    if (cached && Date.now() - cached.ts < 10 * 60 * 1000) {
      return cached.data;
    }

    const bin = this.getYtDlpPath();
    if (!bin) {
      return {
        installed: false,
        title: null,
        formats: []
      };
    }

    const result = await new Promise((resolve, reject) => {
      const probeArgs = ['--dump-single-json', '--no-playlist', '--no-warnings', '--force-ipv4', '--no-check-certificates'];
      const nodePath = this.getNodePath();
      if (nodePath) probeArgs.push('--js-runtimes', `node:${nodePath}`);
      this._appendYtDlpHeaderArgs(probeArgs, customHeaders);
      probeArgs.push(cleanUrl);
      const proc = spawn(bin, probeArgs, {
        windowsHide: true
      });
      let stdout = '';
      let stderr = '';
      proc.stdout.on('data', (d) => (stdout += d.toString()));
      proc.stderr.on('data', (d) => (stderr += d.toString()));
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code !== 0) {
          return reject(new Error(stderr.trim() || `yt-dlp exited with code ${code}`));
        }
        try {
          const info = JSON.parse(stdout);
          const rawFormats = Array.isArray(info.formats) ? info.formats : [];
          const title = info.title || 'Video';

          // Find best audio size to estimate combined file size accurately
          const audioFormats = rawFormats.filter(
            (f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none')
          );
          const bestM4a = audioFormats
            .filter((f) => f.ext === 'm4a' || (f.acodec || '').includes('mp4a'))
            .sort((a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0))[0];
          const bestAnyAudio = audioFormats.sort(
            (a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0)
          )[0];
          const audioSize =
            (bestM4a && (bestM4a.filesize || bestM4a.filesize_approx)) ||
            (bestAnyAudio && (bestAnyAudio.filesize || bestAnyAudio.filesize_approx)) ||
            0;

          // Group video formats by (height + fps + container) to produce clean IDM-style choices
          const seenKeys = new Map();
          for (const f of rawFormats) {
            if (!f.vcodec || f.vcodec === 'none' || !f.height) continue;
            if (f.ext === 'mhtml') continue;
            const height = Number(f.height);
            const fps = f.fps ? Math.round(Number(f.fps)) : 30;
            const fpsLabel = fps >= 48 ? ` ${fps} fps` : '';
            const hdTag = height >= 2160 ? ' 4K' : height >= 720 ? ' HD' : '';
            const hasAudio = Boolean(f.acodec && f.acodec !== 'none');
            const isVp9OrAv1 =
              (f.vcodec || '').startsWith('vp') || (f.vcodec || '').startsWith('av01') || f.ext === 'webm';
            const container = height >= 1440 && isVp9OrAv1 ? 'mkv' : 'mp4';
            const containerLabel = container.toUpperCase();

            // Prefer https over m3u8 for same height+fps+container
            const key = `${height}-${fps >= 48 ? 60 : 30}-${container}`;
            const isHttps = (f.protocol || '').startsWith('http');
            const rawSize = f.filesize || f.filesize_approx || 0;
            const estSize = rawSize > 0 ? rawSize + (hasAudio ? 0 : audioSize) : 0;

            const existing = seenKeys.get(key);
            if (!existing || (isHttps && !existing._isHttps) || (isHttps === existing._isHttps && estSize > existing.filesize)) {
              const formatSpec = hasAudio
                ? String(f.format_id)
                : container === 'mp4'
                ? `${f.format_id}+bestaudio[ext=m4a]/${f.format_id}+ba/bv*[height<=${height}]+ba/b`
                : `${f.format_id}+ba/bv*[height<=${height}]+ba/b`;

              seenKeys.set(key, {
                id: `${f.format_id}`,
                formatSpec,
                container,
                ext: container,
                height,
                fps,
                filesize: estSize,
                qualityText: `${containerLabel} file, quality ${height}p${hdTag}${fpsLabel}`,
                label: `${containerLabel} • ${height}p${hdTag}${fpsLabel}`,
                _isHttps: isHttps
              });
            }
          }

          const videoOptions = Array.from(seenKeys.values())
            .sort((a, b) => {
              if (b.height !== a.height) return b.height - a.height;
              if (b.fps !== a.fps) return b.fps - a.fps;
              return a.container === 'mp4' ? -1 : 1;
            })
            .map(({ _isHttps, ...rest }) => rest);

          // Add Audio Only option
          if (bestAnyAudio) {
            videoOptions.push({
              id: 'audio',
              formatSpec: 'bestaudio[ext=m4a]/bestaudio/ba',
              container: 'm4a',
              ext: 'm4a',
              height: 0,
              fps: 0,
              filesize: audioSize,
              qualityText: 'M4A file, Audio Only (Best Quality)',
              label: 'Audio Only (M4A)'
            });
          }

          // Add Subtitle options (English & Bengali if present)
          const subSources = [
            { map: info.subtitles || {}, auto: false },
            { map: info.automatic_captions || {}, auto: true }
          ];
          const addedSubLangs = new Set();
          for (const langPref of [
            { code: 'en', label: 'EN subtitles' },
            { code: 'bn', label: 'BN subtitles' }
          ]) {
            for (const src of subSources) {
              if (addedSubLangs.has(langPref.code)) break;
              const matchKey = Object.keys(src.map).find(
                (k) => k === langPref.code || k.startsWith(`${langPref.code}-`)
              );
              if (matchKey) {
                addedSubLangs.add(langPref.code);
                videoOptions.push({
                  id: `sub-${langPref.code}`,
                  formatSpec: '',
                  container: 'srt',
                  ext: 'srt',
                  height: 0,
                  fps: 0,
                  filesize: 0,
                  isSubtitle: true,
                  subLang: matchKey,
                  qualityText: `SRT file, ${langPref.label}${src.auto ? ' (ASR)' : ''}`,
                  label: `Subtitles (${langPref.label})`
                });
              }
            }
          }

          resolve({
            installed: true,
            title,
            duration: info.duration || 0,
            thumbnail: info.thumbnail || '',
            uploader: info.uploader || '',
            filesize: (videoOptions[0] && videoOptions[0].filesize) || info.filesize || info.filesize_approx || 0,
            formats: videoOptions
          });
        } catch (e) {
          reject(e);
        }
      });
    });

    this.videoProbeCache.set(cleanUrl, { ts: Date.now(), data: result });
    return result;
  }

  getFfmpegPath() {
    const binName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
    const localBin = path.join(this.binDir, binName);
    if (fs.existsSync(localBin)) return localBin;
    if (process.env.APPDATA) {
      const legacyBin = path.join(process.env.APPDATA, 'nova-download-manager', 'bin', binName);
      if (fs.existsSync(legacyBin)) return legacyBin;
    }
    const pathDirs = (process.env.PATH || '').split(path.delimiter);
    for (const dir of pathDirs) {
      const candidate = path.join(dir, binName);
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }

  hasFfmpeg() {
    return Boolean(this.getFfmpegPath());
  }

  getNodePath() {
    const binName = process.platform === 'win32' ? 'node.exe' : 'node';
    const pathDirs = (process.env.PATH || '').split(path.delimiter);
    for (const dir of pathDirs) {
      const candidate = path.join(dir, binName);
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }

  async _executeVideoDownload(item) {
    let bin = this.getYtDlpPath();
    let resolveDone;
    const donePromise = new Promise((r) => {
      resolveDone = r;
    });
    const controller = {
      aborted: false,
      paused: false,
      requests: new Set(),
      ytdlpProc: null,
      donePromise,
      resolveDone
    };
    this.activeControllers.set(item.id, controller);
    item.status = 'downloading';
    item.error = null;
    this.emit('download-updated', item);

    try {
      if (!bin) {
        this._appendLog(item, 'yt-dlp engine not found locally; downloading official yt-dlp.exe...');
        this.emit('download-updated', item);
        bin = await this.installYtDlp((pct) => {
          item.progress = Math.min(99, pct * 0.15);
          this.emit('download-updated', item);
        });
        this._appendLog(item, 'yt-dlp.exe installed ready.');
      }

      await fsp.mkdir(item.saveDir, { recursive: true });
      const ffmpegPath = this.getFfmpegPath();
      const ffmpegAvailable = Boolean(ffmpegPath);
      const nodePath = this.getNodePath();

      const args = [
        '--newline',
        '--progress',
        '--force-ipv4',
        '--no-check-certificates',
        '--no-playlist',
        '--continue',
        '--no-warnings',
        '--retries',
        '15',
        '--fragment-retries',
        '15',
        '--retry-sleep',
        '2',
        '--file-access-retries',
        '10',
        '--socket-timeout',
        '30',
        '--http-chunk-size',
        '10M',
        '--buffer-size',
        '1M',
        '--concurrent-fragments',
        String(Math.min(16, Math.max(8, Number(item.connections) || 16))),
        '--print',
        'after_move:DOWNLY_FINAL:%(filepath)s'
      ];

      if (nodePath) {
        args.push('--js-runtimes', `node:${nodePath}`);
      }
      if (ffmpegAvailable) {
        args.push('--ffmpeg-location', path.dirname(ffmpegPath));
      }
      this._appendYtDlpHeaderArgs(args, item.headers || {});

      // Subtitle-only download mode
      if (item.isSubtitle) {
        args.push(
          '--skip-download',
          '--write-subs',
          '--write-auto-subs',
          '--sub-langs',
          item.subLang || 'en',
          '--convert-subs',
          'srt'
        );
      } else if (item.videoFormatSpec) {
        // Exact format selected from YouTube quality dropdown menu
        args.push('-f', item.videoFormatSpec);
      } else if (item.videoFormat === '1080p') {
        args.push(
          '-f',
          ffmpegAvailable
            ? 'bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b'
            : 'b[height<=1080]/b/bv*[height<=1080]/bv*'
        );
      } else if (item.videoFormat === '720p') {
        args.push(
          '-f',
          ffmpegAvailable
            ? 'bv*[height<=720]+ba/b[height<=720]/bv*+ba/b'
            : 'b[height<=720]/b/bv*[height<=720]/bv*'
        );
      } else if (item.videoFormat === '480p') {
        args.push(
          '-f',
          ffmpegAvailable
            ? 'bv*[height<=480]+ba/b[height<=480]/bv*+ba/b'
            : 'b[height<=480]/b/bv*[height<=480]/bv*'
        );
      } else if (item.videoFormat === 'audio') {
        args.push('-f', 'ba/b');
      } else {
        args.push(
          '-f',
          ffmpegAvailable
            ? 'bv*+ba/b'
            : 'b/bv*'
        );
      }

      if (ffmpegAvailable && !item.isSubtitle && item.videoFormat !== 'audio' && item.mergeContainer !== 'm4a') {
        args.push('--merge-output-format', item.mergeContainer === 'mkv' ? 'mkv' : 'mp4');
      }

      if (this.settings.speedLimitEnabled && this.settings.speedLimitKBps > 0) {
        args.push('--limit-rate', `${this.settings.speedLimitKBps}K`);
      }

      const isGenericName = /^(watch|video|download)(\s*\(\d+\))?\.[^.]+$/i.test(item.filename || '');
      const outputTemplate = isGenericName
        ? path.join(item.saveDir, '%(title).120B.%(ext)s')
        : `${item.savePath.replace(/\.[^.]+$/, '')}.%(ext)s`;
      args.push('-o', outputTemplate, item.url);

      this._appendLog(
        item,
        `Starting yt-dlp (ffmpeg=${ffmpegAvailable ? 'yes' : 'no'}, format=${item.videoFormat || 'best'})`
      );

      let actualFinalPath = null;
      await new Promise((resolve, reject) => {
        const proc = spawn(bin, args, { windowsHide: true });
        controller.ytdlpProc = proc;

        proc.stdout.on('data', (buf) => {
          const lines = buf.toString().split(/\r?\n/);
          for (const line of lines) {
            if (line.startsWith('DOWNLY_FINAL:')) {
              const p = line.slice('DOWNLY_FINAL:'.length).trim();
              if (p) actualFinalPath = p;
              continue;
            }
            const pctMatch = line.match(/(\d+(?:\.\d+)?)%\s+of\s+~?\s*([\d.]+)([KMGTP]?i?B)/i);
            if (pctMatch) {
              const pct = parseFloat(pctMatch[1]);
              const sizeVal = parseFloat(pctMatch[2]);
              const unit = pctMatch[3].toUpperCase();
              const mult = unit.startsWith('G')
                ? 1073741824
                : unit.startsWith('M')
                ? 1048576
                : unit.startsWith('K')
                ? 1024
                : 1;
              item.totalBytes = Math.round(sizeVal * mult);
              item.downloadedBytes = Math.round((pct / 100) * item.totalBytes);
              item.progress = Math.min(100, pct);

              const filledBlocks = Math.round((pct / 100) * 64);
              item.blockMap = new Array(64).fill(0).map((_, idx) =>
                idx < filledBlocks ? 2 : idx === filledBlocks ? 1 : 0
              );
            }
            const speedMatch = line.match(/at\s+([\d.]+)([KMGTP]?i?B)\/s/i);
            if (speedMatch) {
              const sv = parseFloat(speedMatch[1]);
              const su = speedMatch[2].toUpperCase();
              const sm = su.startsWith('G')
                ? 1073741824
                : su.startsWith('M')
                ? 1048576
                : su.startsWith('K')
                ? 1024
                : 1;
              item.speed = Math.round(sv * sm);
            }
            const etaMatch = line.match(/ETA\s+(\d+):(\d+)(?::(\d+))?/i);
            if (etaMatch) {
              if (etaMatch[3] !== undefined) {
                item.eta =
                  parseInt(etaMatch[1], 10) * 3600 +
                  parseInt(etaMatch[2], 10) * 60 +
                  parseInt(etaMatch[3], 10);
              } else {
                item.eta = parseInt(etaMatch[1], 10) * 60 + parseInt(etaMatch[2], 10);
              }
            }
            if (pctMatch || speedMatch || etaMatch) {
              this.emit('download-updated', item);
            }
          }
        });

        let errOut = '';
        proc.stderr.on('data', (d) => (errOut += d.toString()));
        proc.on('error', reject);
        proc.on('close', (code) => {
          if (controller.aborted) return resolve();
          if (code === 0) return resolve();
          reject(new Error(errOut.trim().split('\n').pop() || `yt-dlp failed (${code})`));
        });
      });

      this.activeControllers.delete(item.id);
      if (controller.aborted) {
        if (controller.paused) {
          item.status = 'paused';
          item.speed = 0;
          item.eta = null;
          this.emit('download-updated', item);
          this.scheduleSave();
        }
        controller.resolveDone();
        return;
      }

      if (actualFinalPath && fs.existsSync(actualFinalPath)) {
        item.savePath = actualFinalPath;
        item.filename = path.basename(actualFinalPath);
      }

      const st = await fsp.stat(item.savePath).catch(() => null);
      if (st) {
        item.totalBytes = st.size;
        item.downloadedBytes = st.size;
      }
      item.progress = 100;
      item.speed = 0;
      item.eta = 0;
      item.status = 'completed';
      item.completedAt = Date.now();
      item.blockMap = new Array(64).fill(2);
      this._appendLog(item, `Video saved -> ${item.savePath}`);
      this.emit('download-updated', item);
      this.emit('download-completed', item);
      this.scheduleSave();
      controller.resolveDone();
      this._pumpQueue();
    } catch (err) {
      this.activeControllers.delete(item.id);
      if (controller.aborted && !controller.paused) {
        controller.resolveDone();
        this._pumpQueue();
        return;
      }
      item.status = controller.aborted ? 'paused' : 'error';
      item.speed = 0;
      item.eta = null;
      if (!controller.aborted) {
        item.error = err.message;
        this._appendLog(item, `Video error: ${err.message}`);
      }
      this.emit('download-updated', item);
      this.scheduleSave();
      controller.resolveDone();
      this._pumpQueue();
    }
  }

  /**
   * Queue & Scheduler controls
   */
  startScheduledQueue() {
    this.settings.scheduler.queueRunning = true;
    this._saveSettings().catch(() => {});
    this.emit('settings-updated', this.settings);
    this._pumpQueue();
  }

  async stopScheduledQueue() {
    this.settings.scheduler.queueRunning = false;
    this._saveSettings().catch(() => {});
    for (const item of this.items.values()) {
      if (item.queueName === 'scheduled' && item.status === 'downloading') {
        await this.pauseDownload(item.id);
        item.status = 'scheduled';
        this.emit('download-updated', item);
      }
    }
    this.emit('settings-updated', this.settings);
  }

  _startSchedulerClock() {
    if (this._schedulerInterval) clearInterval(this._schedulerInterval);
    this._schedulerInterval = setInterval(() => {
      const sched = this.settings.scheduler;
      if (!sched || !sched.enabled) return;
      const now = new Date();
      const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      if (hhmm === sched.startTime && !sched.queueRunning) {
        this.startScheduledQueue();
      } else if (sched.stopTime && hhmm === sched.stopTime && sched.queueRunning) {
        this.stopScheduledQueue();
      }
    }, 20000);
  }

  async shutdown() {
    if (this._schedulerInterval) clearInterval(this._schedulerInterval);
    await this.pauseAll();
    await this.saveDownloadsNow();
  }
}

module.exports = {
  DownloadEngine,
  CATEGORY_RULES,
  detectCategory,
  sanitizeFilename,
  isVideoSiteUrl
};
