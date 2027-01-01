'use strict';

const http = require('http');
const { EventEmitter } = require('events');

const BRIDGE_PORT = 45789;
const BRIDGE_HOST = '127.0.0.1';

class ExtensionBridgeServer extends EventEmitter {
  constructor(engine) {
    super();
    this.engine = engine;
    this.server = null;
    this.lastExtensionSeenAt = 0;
    this.lastExtensionAgent = '';
    this.detectedMedia = []; // recent media streams detected across browser tabs
  }

  isExtensionConnected() {
    // Extension heartbeat alarm runs every 15-30s; consider connected if seen within last 65s
    return Date.now() - this.lastExtensionSeenAt < 65000;
  }

  getStatus() {
    return {
      running: Boolean(this.server && this.server.listening),
      port: BRIDGE_PORT,
      host: BRIDGE_HOST,
      extensionConnected: this.isExtensionConnected(),
      lastSeenAt: this.lastExtensionSeenAt,
      browserAgent: this.lastExtensionAgent,
      detectedMediaCount: this.detectedMedia.length
    };
  }

  start() {
    return new Promise((resolve) => {
      this.server = http.createServer((req, res) => this._handleRequest(req, res));
      this.server.on('error', (err) => {
        if (this.listenerCount('error') > 0) {
          this.emit('error', err);
        }
        resolve(false);
      });
      this.server.listen(BRIDGE_PORT, BRIDGE_HOST, () => {
        resolve(true);
      });
    });
  }

  stop() {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
  }

  _setCors(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Downly-Client, X-NovaDM-Client');
  }

  _sendJson(res, statusCode, body) {
    this._setCors(res);
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  _readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > 5 * 1024 * 1024) {
          req.destroy();
          return reject(new Error('Payload too large'));
        }
        chunks.push(c);
      });
      req.on('end', () => {
        try {
          const str = Buffer.concat(chunks).toString('utf8');
          resolve(str ? JSON.parse(str) : {});
        } catch (err) {
          reject(err);
        }
      });
      req.on('error', reject);
    });
  }

  async _handleRequest(req, res) {
    this._setCors(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    try {
      const urlObj = new URL(req.url || '/', `http://${BRIDGE_HOST}:${BRIDGE_PORT}`);
      const pathname = urlObj.pathname;

      const clientHeader =
        req.headers['x-downly-client'] || req.headers['x-novadm-client'] || req.headers['user-agent'] || '';
      if (clientHeader) {
        const wasConnected = this.isExtensionConnected();
        this.lastExtensionSeenAt = Date.now();
        this.lastExtensionAgent = String(clientHeader).slice(0, 120);
        if (!wasConnected) {
          this.emit('extension-status', this.getStatus());
        }
      }
      if (req.method === 'GET' && pathname === '/ping') {
        return this._sendJson(res, 200, {
          ok: true,
          app: 'Downly',
          version: '1.0.0',
          autoCatchBrowser: this.engine.settings.autoCatchBrowser,
          minInterceptSizeKB: this.engine.settings.minInterceptSizeKB,
          interceptExtensions: this.engine.settings.interceptExtensions,
          activeDownloads: this.engine._countActiveDownloads()
        });
      }

      if (req.method === 'POST' && pathname === '/catch') {
        const body = await this._readJsonBody(req);
        if (!body.url) {
          return this._sendJson(res, 400, { ok: false, error: 'Missing url' });
        }
        const headers = {
          cookie: body.cookies || '',
          referer: body.referrer || body.pageUrl || '',
          userAgent: body.userAgent || '',
          suggestedFilename: body.filename || ''
        };

        this.emit('catch-download', {
          url: body.url,
          filename: body.filename || '',
          totalBytes: Number(body.fileSize) || 0,
          qualityLabel: body.qualityLabel || '',
          headers,
          sourcePage: body.pageUrl || body.referrer || '',
          isVideoSite: Boolean(body.isVideoSite),
          videoFormat: body.videoFormat || 'best',
          videoFormatSpec: body.videoFormatSpec || '',
          mergeContainer: body.mergeContainer || 'mp4',
          isSubtitle: Boolean(body.isSubtitle),
          subLang: body.subLang || 'en',
          requireConfirm: typeof body.requireConfirm === 'boolean' ? body.requireConfirm : undefined,
          startImmediately: Boolean(body.startImmediately),
          forceDialog: Boolean(body.forceDialog)
        });

        return this._sendJson(res, 200, { ok: true, queued: true });
      }

      if (req.method === 'POST' && pathname === '/probe-video') {
        const body = await this._readJsonBody(req);
        if (!body.url) {
          return this._sendJson(res, 400, { ok: false, error: 'Missing url' });
        }
        const info = await this.engine.probeVideoUrl(body.url, {
          cookie: body.cookies || '',
          referer: body.referer || body.pageUrl || body.url,
          userAgent: body.userAgent || ''
        });
        return this._sendJson(res, 200, { ok: true, ...info });
      }

      if (req.method === 'POST' && pathname === '/batch') {
        const body = await this._readJsonBody(req);
        const links = Array.isArray(body.links) ? body.links : [];
        this.emit('catch-batch', {
          pageTitle: body.pageTitle || '',
          pageUrl: body.pageUrl || '',
          cookies: body.cookies || '',
          userAgent: body.userAgent || '',
          links
        });
        return this._sendJson(res, 200, { ok: true, count: links.length });
      }

      if (req.method === 'POST' && pathname === '/media') {
        const body = await this._readJsonBody(req);
        if (body.url) {
          const existingIdx = this.detectedMedia.findIndex((m) => m.url === body.url);
          const entry = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            url: body.url,
            filename: body.filename || 'media-stream.mp4',
            size: Number(body.size) || 0,
            contentType: body.contentType || 'video/mp4',
            tabTitle: body.tabTitle || '',
            pageUrl: body.pageUrl || '',
            cookies: body.cookies || '',
            detectedAt: Date.now()
          };
          if (existingIdx >= 0) {
            this.detectedMedia[existingIdx] = { ...this.detectedMedia[existingIdx], ...entry };
          } else {
            this.detectedMedia.unshift(entry);
            if (this.detectedMedia.length > 40) this.detectedMedia.pop();
          }
          this.emit('media-detected', this.detectedMedia);
        }
        return this._sendJson(res, 200, { ok: true });
      }

      return this._sendJson(res, 404, { ok: false, error: 'Route not found' });
    } catch (err) {
      return this._sendJson(res, 500, { ok: false, error: err.message });
    }
  }
}

module.exports = {
  ExtensionBridgeServer,
  BRIDGE_PORT,
  BRIDGE_HOST
};
