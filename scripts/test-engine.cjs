'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

const { DownloadEngine } = require('../src/main/engine.cjs');
const { ExtensionBridgeServer } = require('../src/main/bridge-server.cjs');

async function runTests() {
  console.log('1. Starting local HTTP 206 Byte-Range test server...');
  // Generate 2.5 MB deterministic payload
  const payloadSize = 2621440;
  const payload = crypto.randomBytes(payloadSize);
  const expectedSha256 = crypto.createHash('sha256').update(payload).digest('hex');

  const testServer = http.createServer((req, res) => {
    const delayMs = req.url.includes('slow') ? 15 : 0;
    const range = req.headers.range;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('ETag', '"novadm-test-etag-v1"');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="test-archive.zip"');

    let start = 0;
    let end = payloadSize - 1;
    let statusCode = 200;

    if (range) {
      const m = range.match(/bytes=(\d+)-(\d*)/);
      if (m) {
        start = parseInt(m[1], 10);
        end = m[2] ? parseInt(m[2], 10) : payloadSize - 1;
        statusCode = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${payloadSize}`);
      }
    }

    const slice = payload.subarray(start, end + 1);
    res.setHeader('Content-Length', slice.length);
    res.writeHead(statusCode);

    if (req.method === 'HEAD') return res.end();

    if (delayMs === 0) {
      res.end(slice);
    } else {
      // Stream in 32KB chunks so pause/resume can intercept mid-flight
      let offset = 0;
      const timer = setInterval(() => {
        if (res.destroyed || offset >= slice.length) {
          clearInterval(timer);
          if (!res.destroyed) res.end();
          return;
        }
        const chunk = slice.subarray(offset, Math.min(slice.length, offset + 32768));
        offset += chunk.length;
        res.write(chunk);
      }, delayMs);
      req.on('close', () => clearInterval(timer));
    }
  });

  await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
  const port = testServer.address().port;

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'novadm-test-'));
  const engine = new DownloadEngine({
    dataDir: path.join(tmpRoot, 'data'),
    defaultDownloadDir: path.join(tmpRoot, 'downloads')
  });
  await engine.init();

  console.log('2. Testing 8-connection parallel byte-range download...');
  const dlDonePromise = new Promise((resolve, reject) => {
    engine.once('download-completed', resolve);
    engine.once('download-error', (it) => reject(new Error(it.error)));
  });

  const rec1 = await engine.addDownload({
    url: `http://127.0.0.1:${port}/fast.zip`,
    connections: 8,
    startNow: true
  });

  const completed1 = await dlDonePromise;
  assert.strictEqual(completed1.id, rec1.id);
  assert.strictEqual(completed1.category, 'compressed');
  assert.strictEqual(completed1.segments.length, 8);

  const hashes1 = await engine.verifyChecksum(rec1.id);
  assert.strictEqual(hashes1.sha256, expectedSha256, '8-segment download SHA-256 mismatch!');
  console.log(`   ✓ 8-connection SHA-256 verified (${hashes1.sha256.slice(0, 16)}...)`);

  console.log('3. Testing mid-transfer Pause & Crash-Safe Resume across 8 sockets...');
  const rec2 = await engine.addDownload({
    url: `http://127.0.0.1:${port}/slow.zip`,
    filename: 'resumable-test.zip',
    connections: 8,
    startNow: true
  });

  await new Promise((r) => setTimeout(r, 120));
  await engine.pauseDownload(rec2.id);
  const pausedState = engine.getDownload(rec2.id);
  assert.strictEqual(pausedState.status, 'paused');
  assert(pausedState.downloadedBytes > 0 && pausedState.downloadedBytes < payloadSize, 'Expected partial progress on pause');
  console.log(`   ✓ Paused cleanly at ${pausedState.downloadedBytes} / ${payloadSize} bytes`);

  const resumeDonePromise = new Promise((resolve, reject) => {
    engine.once('download-completed', resolve);
    engine.once('download-error', (it) => reject(new Error(it.error)));
  });
  await engine.resumeDownload(rec2.id);
  await resumeDonePromise;

  const hashes2 = await engine.verifyChecksum(rec2.id);
  assert.strictEqual(hashes2.sha256, expectedSha256, 'Resumed download SHA-256 mismatch!');
  console.log('   ✓ Resumed download completed & SHA-256 matched 100%!');

  console.log('4. Testing Browser Extension Local RPC Bridge (127.0.0.1:45789)...');
  const bridge = new ExtensionBridgeServer(engine);
  const started = await bridge.start();
  assert.strictEqual(started, true, 'Bridge failed to listen on 45789');

  const pingRes = await fetch('http://127.0.0.1:45789/ping', {
    headers: { 'X-NovaDM-Client': 'NovaDM-TestExtension/1.0' }
  });
  const pingJson = await pingRes.json();
  assert.strictEqual(pingJson.ok, true);
  assert.strictEqual(bridge.isExtensionConnected(), true);

  let caughtPayload = null;
  bridge.once('catch-download', (p) => {
    caughtPayload = p;
  });

  const catchRes = await fetch('http://127.0.0.1:45789/catch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: `http://127.0.0.1:${port}/from-browser.zip`,
      filename: 'browser-caught.zip',
      cookies: 'session_id=xyz123',
      referrer: 'https://github.com/releases'
    })
  });
  const catchJson = await catchRes.json();
  assert.strictEqual(catchJson.ok, true);
  assert(caughtPayload && caughtPayload.headers.cookie === 'session_id=xyz123');
  console.log('   ✓ Browser Extension RPC Bridge /ping & /catch verified!');

  await bridge.stop();
  await engine.shutdown();
  testServer.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log('\nALL ENGINE & EXTENSION BRIDGE TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
