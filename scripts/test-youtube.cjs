'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { DownloadEngine } = require('../src/main/engine.cjs');

async function testYoutube() {
  const tmpDownloads = fs.mkdtempSync(path.join(os.tmpdir(), 'novadm-yt-'));
  const engine = new DownloadEngine({
    dataDir: path.join(process.env.APPDATA, 'nova-download-manager'),
    defaultDownloadDir: tmpDownloads
  });
  // Do not overwrite user's real downloads.json during test
  engine.downloadsFile = path.join(tmpDownloads, 'test-downloads.json');
  engine.settingsFile = path.join(tmpDownloads, 'test-settings.json');
  await engine.init();

  const url = 'https://www.youtube.com/watch?v=l6L7dci9mbU';
  console.log('1. Probing YouTube video...');
  const probe = await engine.probeUrl(url);
  console.log('   ✓ Title/Filename:', probe.filename, '| isVideoSite:', probe.isVideoSite);

  console.log('2. Starting video download (720p) and verifying active byte transfer...');
  let sawProgress = false;
  await new Promise(async (resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timed out waiting for yt-dlp progress')), 25000);
    engine.on('download-updated', async (it) => {
      if (it.status === 'error') {
        clearTimeout(timeout);
        reject(new Error(it.error));
      } else if (it.progress > 0 && !sawProgress) {
        sawProgress = true;
        clearTimeout(timeout);
        console.log(
          `   ✓ Active transfer confirmed: ${it.progress}% | ${(it.speed / 1024).toFixed(1)} KB/s | total=${(it.totalBytes / 1048576).toFixed(1)} MB`
        );
        await engine.pauseDownload(it.id);
        resolve();
      }
    });

    await engine.addDownload({
      url,
      filename: probe.filename,
      category: 'video',
      saveDir: tmpDownloads,
      isVideoSite: true,
      videoFormat: '720p',
      startNow: true
    });
  });

  await engine.shutdown();
  fs.rmSync(tmpDownloads, { recursive: true, force: true });
  console.log('\nYOUTUBE DOWNLOAD VERIFICATION PASSED!');
}

testYoutube().catch((err) => {
  console.error('YOUTUBE TEST FAILED:', err);
  process.exit(1);
});
