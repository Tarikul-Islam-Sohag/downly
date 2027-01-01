'use strict';

(function () {
  const api = window.downlyPopup;
  const params = new URLSearchParams(window.location.search);

  let downloadId = params.get('id') || '';
  let confirmToken = params.get('confirm') || '';
  let currentItem = null;
  let pinned = false;
  let showGraph = false;
  let showDetails = false;
  let cancelArmed = false;
  let cancelTimer = null;
  let autoCloseEnabled = false;
  let autoCloseTimer = null;
  const speedHistory = new Array(30).fill(0);
  let peakSpeed = 0;

  function formatBytes(b) {
    const n = Number(b) || 0;
    if (n <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    const val = n / Math.pow(1024, i);
    return `${val >= 100 || i === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[i]}`;
  }

  function formatEtaClock(sec) {
    if (sec === null || sec === undefined || sec < 0) return '--:--';
    const s = Math.round(sec);
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (hrs > 0) {
      return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
    }
    return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }

  function getExt(filename = '') {
    const parts = filename.split('.');
    if (parts.length < 2) return 'FILE';
    return parts.pop().toUpperCase().slice(0, 4) || 'FILE';
  }

  function getHost(rawUrl = '') {
    try {
      return new URL(rawUrl).hostname.replace(/^www\./, '');
    } catch (_) {
      return 'direct';
    }
  }

  function syncWindowHeight() {
    requestAnimationFrame(() => {
      const shell = document.getElementById('popupShell');
      if (shell) {
        const h = shell.offsetHeight + 16;
        api.setHeight(h);
      }
    });
  }

  function renderMiniSparkline() {
    const canvas = document.getElementById('miniSparkline');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const maxV = Math.max(64 * 1024, peakSpeed) * 1.15;
    const grad = ctx.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, '#0061FF');
    grad.addColorStop(1, '#3B9EFF');

    ctx.beginPath();
    ctx.moveTo(0, h);
    speedHistory.forEach((v, idx) => {
      const x = (idx / (speedHistory.length - 1)) * w;
      const y = h - 2 - (v / maxV) * (h - 6);
      ctx.lineTo(x, y);
    });
    ctx.lineTo(w, h);
    ctx.closePath();
    ctx.fillStyle = 'rgba(0, 97, 255, 0.18)';
    ctx.fill();

    ctx.beginPath();
    speedHistory.forEach((v, idx) => {
      const x = (idx / (speedHistory.length - 1)) * w;
      const y = h - 2 - (v / maxV) * (h - 6);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = grad;
    ctx.lineWidth = 1.8;
    ctx.stroke();

    document.getElementById('peakSpeedLabel').textContent = `Peak: ${formatBytes(peakSpeed)}/s`;
  }

  function render8Segments(item) {
    const fills = document.querySelectorAll('#segments8Row .seg8-fill');
    const segs = Array.isArray(item.segments) ? item.segments : [];
    const blockMap = Array.isArray(item.blockMap) ? item.blockMap : [];

    for (let i = 0; i < 8; i++) {
      const el = fills[i];
      if (!el) continue;
      let pct = 0;
      let isDone = false;

      if (segs.length >= 8) {
        const s = segs[i];
        const total = s.end >= s.start ? s.end - s.start + 1 : 0;
        const done = Math.max(0, s.current - s.start);
        pct = total > 0 ? Math.min(100, (done / total) * 100) : item.progress || 0;
        isDone = s.status === 'completed' || pct >= 99.9;
      } else if (blockMap.length === 64) {
        // Group 8 consecutive blocks from 64-chunk map per segment bar
        let score = 0;
        for (let b = i * 8; b < (i + 1) * 8; b++) {
          if (blockMap[b] === 2) score += 1;
          else if (blockMap[b] === 1) score += 0.5;
        }
        pct = (score / 8) * 100;
        isDone = pct >= 99.9;
      } else {
        pct = item.progress || 0;
        isDone = item.status === 'completed';
      }

      el.style.width = `${pct.toFixed(1)}%`;
      el.classList.toggle('done', isDone);
    }

    if (showDetails) {
      const grid = document.getElementById('chunkMiniGrid');
      const count = segs.length > 0 ? Math.min(8, segs.length) : 1;
      let html = '';
      for (let i = 0; i < count; i++) {
        const s = segs[i];
        const spd = s && s.speed > 0 ? `${formatBytes(s.speed)}/s` : item.status === 'completed' ? 'Done' : '--';
        html += `<div class="chunk-chip"><span>#${i + 1}</span><span class="tabular">${spd}</span></div>`;
      }
      grid.innerHTML = html;
    }
  }

  function renderItem(item) {
    if (!item) return;
    currentItem = item;

    const extEl = document.getElementById('extBadge');
    const nameEl = document.getElementById('fileName');
    const pillEl = document.getElementById('statusPill');

    extEl.textContent = getExt(item.filename);
    nameEl.textContent = item.filename;
    nameEl.title = item.filename;

    const statusText =
      item.status === 'downloading' && item.progress >= 99.5 && item.isVideoSite
        ? 'Merging'
        : item.status === 'downloading' && item.progress === 0
        ? 'Connecting'
        : item.status.charAt(0).toUpperCase() + item.status.slice(1);

    pillEl.textContent = statusText;
    pillEl.className = `status-pill ${item.status}`;

    const activeView = document.getElementById('activeView');
    const completedView = document.getElementById('completedView');

    if (item.status === 'completed') {
      const wasActive = !activeView.classList.contains('hidden');
      activeView.classList.add('hidden');
      completedView.classList.remove('hidden');

      const elapsedSec = Math.max(1, Math.round(((item.completedAt || Date.now()) - (item.addedAt || Date.now())) / 1000));
      document.getElementById('completedSummary').textContent = `${formatBytes(item.totalBytes || item.downloadedBytes)} • Completed in ${elapsedSec}s`;

      if (wasActive) {
        syncWindowHeight();
        if (autoCloseEnabled && !autoCloseTimer) {
          let left = 3;
          document.getElementById('autoCloseLabel').textContent = `Auto-closing in ${left}s...`;
          autoCloseTimer = setInterval(() => {
            left--;
            if (left <= 0) {
              clearInterval(autoCloseTimer);
              api.close();
            } else {
              document.getElementById('autoCloseLabel').textContent = `Auto-closing in ${left}s...`;
            }
          }, 1000);
        }
      }
      return;
    }

    activeView.classList.remove('hidden');
    completedView.classList.add('hidden');

    const pct = Math.min(100, Math.max(0, Number(item.progress || 0)));
    const totalStr = item.totalBytes > 0 ? formatBytes(item.totalBytes) : '--';
    document.getElementById('metricDownloaded').textContent =
      `${formatBytes(item.downloadedBytes)} / ${totalStr} (${pct.toFixed(1)}%)`;

    const spd = item.status === 'downloading' ? Number(item.speed || 0) : 0;
    document.getElementById('metricSpeed').textContent = spd > 0 ? `${formatBytes(spd)}/s` : '0 B/s';
    document.getElementById('metricEta').textContent =
      item.status === 'downloading' ? formatEtaClock(item.eta) : '--:--';

    const activeConns = (item.segments || []).filter((s) => s.status === 'active').length || item.connections || 1;
    document.getElementById('metricSource').textContent =
      `${activeConns} Active • ${getHost(item.url)}`;

    const fill = document.getElementById('mainProgressFill');
    fill.style.width = `${pct}%`;
    fill.className = `main-progress-fill ${item.status}`;

    render8Segments(item);

    document.getElementById('detailUrl').textContent = item.url;
    document.getElementById('detailPath').textContent = item.savePath;

    const btnPR = document.getElementById('btnPauseResume');
    btnPR.textContent = item.status === 'downloading' ? 'Pause' : 'Resume';

    const btnFolder = document.getElementById('btnOpenFolderActive');
    btnFolder.disabled = !item.savePath;
  }

  // Record 30s sparkline once per second
  setInterval(() => {
    const spd = currentItem && currentItem.status === 'downloading' ? Number(currentItem.speed || 0) : 0;
    speedHistory.push(spd);
    if (speedHistory.length > 30) speedHistory.shift();
    if (spd > peakSpeed) peakSpeed = spd;
    if (showGraph) renderMiniSparkline();
  }, 1000);

  // Controls
  document.getElementById('btnPin').addEventListener('click', async () => {
    pinned = await api.setAlwaysOnTop(!pinned);
    document.getElementById('btnPin').classList.toggle('pinned', pinned);
  });

  document.getElementById('btnMinimize').addEventListener('click', () => api.minimize());
  document.getElementById('btnClose').addEventListener('click', () => api.close());
  document.getElementById('btnDoneClose').addEventListener('click', () => api.close());

  document.getElementById('btnPauseResume').addEventListener('click', async () => {
    if (!currentItem) return;
    if (currentItem.status === 'downloading') await api.pause(currentItem.id);
    else await api.resume(currentItem.id);
  });

  document.getElementById('btnCancel').addEventListener('click', async () => {
    if (!currentItem) return;
    const btn = document.getElementById('btnCancel');
    if (!cancelArmed) {
      cancelArmed = true;
      btn.textContent = 'Confirm?';
      btn.classList.add('confirm-danger');
      cancelTimer = setTimeout(() => {
        cancelArmed = false;
        btn.textContent = 'Cancel';
        btn.classList.remove('confirm-danger');
      }, 3000);
      return;
    }
    if (cancelTimer) clearTimeout(cancelTimer);
    await api.cancel(currentItem.id);
    api.close();
  });

  document.getElementById('btnToggleGraph').addEventListener('click', () => {
    showGraph = !showGraph;
    document.getElementById('sparklinePanel').classList.toggle('hidden', !showGraph);
    document.getElementById('btnToggleGraph').classList.toggle('active-sub', showGraph);
    if (showGraph) renderMiniSparkline();
    syncWindowHeight();
  });

  document.getElementById('btnToggleDetails').addEventListener('click', () => {
    showDetails = !showDetails;
    document.getElementById('detailsPanel').classList.toggle('hidden', !showDetails);
    document.getElementById('btnToggleDetails').classList.toggle('active-sub', showDetails);
    if (showDetails && currentItem) render8Segments(currentItem);
    syncWindowHeight();
  });

  document.getElementById('btnOpenFolderActive').addEventListener('click', () => {
    if (currentItem && currentItem.savePath) api.showInFolder(currentItem.savePath);
  });

  document.getElementById('btnDoneOpenFile').addEventListener('click', () => {
    if (currentItem) api.openFile(currentItem.savePath);
  });

  document.getElementById('btnDoneOpenFolder').addEventListener('click', () => {
    if (currentItem) api.showInFolder(currentItem.savePath);
  });

  document.getElementById('chkAutoClose').addEventListener('change', (e) => {
    autoCloseEnabled = e.target.checked;
    api.updateAutoClose(autoCloseEnabled);
    if (!autoCloseEnabled && autoCloseTimer) {
      clearInterval(autoCloseTimer);
      autoCloseTimer = null;
      document.getElementById('autoCloseLabel').textContent = 'Auto-close after 3s';
    }
  });

  // Keyboard shortcuts: Enter (Confirm Start), Space (Pause/Resume), Esc (Minimize/Cancel)
  document.addEventListener('keydown', (e) => {
    if (confirmToken) {
      if (e.key === 'Enter') {
        e.preventDefault();
        document.getElementById('btnConfirmStart').click();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        api.cancelPending(confirmToken);
      }
      return;
    }
    if (e.code === 'Space') {
      e.preventDefault();
      if (currentItem && currentItem.status !== 'completed') {
        if (currentItem.status === 'downloading') api.pause(currentItem.id);
        else api.resume(currentItem.id);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      api.minimize();
    }
  });

  // Confirm view actions
  document.getElementById('btnConfirmBrowse').addEventListener('click', async () => {
    const dir = await api.chooseFolder(document.getElementById('confirmSaveDir').value);
    if (dir) document.getElementById('confirmSaveDir').value = dir;
  });

  document.getElementById('btnConfirmCancel').addEventListener('click', () => {
    if (confirmToken) api.cancelPending(confirmToken);
    else api.close();
  });

  document.getElementById('btnConfirmStart').addEventListener('click', async () => {
    if (!confirmToken) return;
    const btn = document.getElementById('btnConfirmStart');
    btn.disabled = true;
    btn.textContent = 'Starting...';
    const token = confirmToken;
    confirmToken = '';
    try {
      const record = await api.confirmStart(token, {
        filename: document.getElementById('confirmFileName').value.trim(),
        saveDir: document.getElementById('confirmSaveDir').value.trim()
      });
      if (record && record.id) {
        downloadId = record.id;
        document.getElementById('confirmView').classList.add('hidden');
        renderItem(record);
        syncWindowHeight();
      } else {
        api.close();
      }
    } catch (_) {
      confirmToken = token;
      btn.disabled = false;
      btn.textContent = 'Start Download';
    }
  });

  // Live IPC listeners
  api.onDownloadUpdated((updated) => {
    if (updated && updated.id === downloadId) {
      renderItem(updated);
    }
  });

  api.onSwitchDownload(({ download, autoClosePopup }) => {
    if (!download) return;
    confirmToken = '';
    downloadId = download.id;
    autoCloseEnabled = Boolean(autoClosePopup);
    document.getElementById('chkAutoClose').checked = autoCloseEnabled;
    document.getElementById('confirmView').classList.add('hidden');
    if (autoCloseTimer) {
      clearInterval(autoCloseTimer);
      autoCloseTimer = null;
    }
    if (cancelTimer) {
      clearTimeout(cancelTimer);
      cancelTimer = null;
    }
    cancelArmed = false;
    const cancelBtn = document.getElementById('btnCancel');
    cancelBtn.textContent = 'Cancel';
    cancelBtn.classList.remove('confirm-danger');
    speedHistory.fill(0);
    peakSpeed = 0;
    renderItem(download);
    syncWindowHeight();
  });

  // Initial load: either IDM-style Confirm mode OR live Download Progress mode
  if (confirmToken) {
    api.getPendingConfirm(confirmToken).then((res) => {
      if (!res || !res.payload) {
        api.close();
        return;
      }
      const p = res.payload;
      autoCloseEnabled = Boolean(res.autoClosePopup);
      document.getElementById('chkAutoClose').checked = autoCloseEnabled;
      document.getElementById('activeView').classList.add('hidden');
      document.getElementById('completedView').classList.add('hidden');
      document.getElementById('confirmView').classList.remove('hidden');

      document.getElementById('extBadge').textContent = getExt(p.filename);
      document.getElementById('fileName').textContent = 'Confirm Download';
      document.getElementById('fileName').title = p.filename;
      const pillEl = document.getElementById('statusPill');
      pillEl.textContent = 'Ready';
      pillEl.className = 'status-pill downloading';

      const parts = [];
      if (p.qualityLabel) parts.push(p.qualityLabel);
      if (p.totalBytes > 0) parts.push(formatBytes(p.totalBytes));
      parts.push(getHost(p.url));
      document.getElementById('confirmMetaText').textContent = parts.join(' • ');

      document.getElementById('confirmFileName').value = p.filename || '';
      document.getElementById('confirmSaveDir').value = p.saveDir || '';
      syncWindowHeight();
      document.getElementById('btnConfirmStart').focus();
    });
  } else {
    api.getInitialDownload(downloadId).then(({ download, autoClosePopup }) => {
      autoCloseEnabled = Boolean(autoClosePopup);
      document.getElementById('chkAutoClose').checked = autoCloseEnabled;
      if (download) {
        renderItem(download);
        syncWindowHeight();
      }
    });
  }
})();
