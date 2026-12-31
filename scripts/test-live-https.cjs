'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { DownloadEngine } = require('../src/main/engine.cjs');

async function testLive() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'novadm-live-'));
  const engine = new DownloadEngine({
    dataDir: path.join(tmpRoot, 'data'),
    defaultDownloadDir: path.join(tmpRoot, 'downloads')
  });
  await engine.init();

  async function downloadOne(label, url, filename) {
    console.log(`Testing ${label}: ${url}`);
    const done = new Promise((resolve, reject) => {
      const onDone = (it) => {
        if (it.url === url) {
          cleanup();
          resolve(it);
        }
      };
      const onErr = (it) => {
        if (it.url === url) {
          cleanup();
          reject(new Error(it.error || 'Unknown error'));
        }
      };
      const cleanup = () => {
        engine.removeListener('download-completed', onDone);
        engine.removeListener('download-error', onErr);
      };
      engine.on('download-completed', onDone);
      engine.on('download-error', onErr);
    });

    await engine.addDownload({ url, filename, connections: 8, startNow: true });
    const res = await done;
    const st = fs.statSync(res.savePath);
    console.log(
      `  ✓ Completed: ${res.filename} | ${(st.size / 1024).toFixed(1)} KB | acceptRanges=${res.acceptRanges} | segments=${res.segments.length}`
    );
  }

  await downloadOne('GitHub Archive Redirect', 'https://github.com/anefzaoui/misterdownloadmanager/archive/refs/heads/main.zip', 'mdm-main.zip');
  await downloadOne('GitHub Release Multi-Range', 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/SHA2-256SUMS', 'SHA2-256SUMS.txt');
  await downloadOne('OVH 1MB Multi-Range', 'https://proof.ovh.net/files/1Mb.dat', 'ovh-1mb.dat');

  await engine.shutdown();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log('\nALL LIVE HTTPS DOWNLOAD TESTS PASSED!');
}

testLive().catch((err) => {
  console.error('LIVE TEST FAILED:', err);
  process.exit(1);
});
