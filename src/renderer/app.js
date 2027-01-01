'use strict';

(function () {
  const api = window.novadm;

  const THEME_LABELS = {
    whitelight: 'White Light',
    midnight: 'Midnight Dark',
    classic: 'Classic IDM / Aero',
    adwaita: 'Adwaita Dark',
    breeze: 'Breeze Nord',
    emerald: 'Emerald Matrix'
  };

  const state = {
    downloads: [],
    settings: {},
    bridge: { running: true, port: 45789, extensionConnected: false },
    detectedMedia: [],
    extensionPath: '',
    ytdlpInstalled: false,
    filter: 'all',
    searchQuery: '',
    selectedIds: new Set(),
    activeInspectId: null,
    progressModalId: null,
    speedHistory: new Array(60).fill(0),
    pendingHeaders: {},
    currentProbe: null,
    batchCandidates: [],
    batchSelectedUrls: new Set(),
    batchFilter: 'all',
    batchHeaders: {}
  };

  // Formatting utilities
  function formatBytes(bytes) {
    const b = Number(bytes) || 0;
    if (b <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
    const val = b / Math.pow(1024, i);
    return `${val >= 100 || i === 0 ? val.toFixed(0) : val.toFixed(2)} ${units[i]}`;
  }

  function formatSpeed(bytesPerSec) {
    const s = Number(bytesPerSec) || 0;
    if (s <= 0) return '--';
    return `${formatBytes(s)}/s`;
  }

  function formatEta(seconds) {
    if (seconds === null || seconds === undefined || seconds < 0) return '--';
    if (seconds === 0) return 'Done';
    const s = Math.round(seconds);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const remS = s % 60;
    if (m < 60) return `${m}m ${remS}s`;
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m`;
  }

  function formatShortTime(ts) {
    if (!ts) return '--';
    const d = new Date(ts);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) {
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }

  function getExtBadge(filename = '') {
    const parts = filename.split('.');
    if (parts.length < 2) return 'FILE';
    return parts.pop().toUpperCase().slice(0, 4) || 'FILE';
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showToast(msg) {
    const stack = document.getElementById('toastStack');
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    stack.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3600);
  }

  // Modal helpers
  function openModal(id) {
    document.getElementById(id).classList.remove('hidden');
  }

  function closeModal(id) {
    document.getElementById(id).classList.add('hidden');
    if (id === 'modalProgressWindow') {
      state.progressModalId = null;
    }
  }

  // Apply Theme
  function applyTheme(themeKey) {
    const key = THEME_LABELS[themeKey] ? themeKey : 'whitelight';
    document.documentElement.setAttribute('data-theme', key);
    document.getElementById('statusThemeName').textContent = `Theme: ${THEME_LABELS[key]}`;
  }

  // Filtering
  function getFilteredDownloads() {
    const q = state.searchQuery.trim().toLowerCase();
    return state.downloads.filter((item) => {
      if (q) {
        const hay = `${item.filename} ${item.url}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (state.filter === 'all') return true;
      if (state.filter === 'status:unfinished') return item.status !== 'completed';
      if (state.filter === 'status:completed') return item.status === 'completed';
      if (state.filter.startsWith('cat:')) {
        return item.category === state.filter.slice(4);
      }
      if (state.filter.startsWith('queue:')) {
        return (item.queueName || 'main') === state.filter.slice(6);
      }
      return true;
    });
  }

  function updateSidebarCounts() {
    const counts = {
      all: state.downloads.length,
      unfinished: 0,
      completed: 0,
      compressed: 0,
      documents: 0,
      music: 0,
      programs: 0,
      video: 0,
      torrents: 0,
      q_main: 0,
      q_scheduled: 0
    };

    for (const d of state.downloads) {
      if (d.status === 'completed') counts.completed++;
      else counts.unfinished++;
      if (counts[d.category] !== undefined) counts[d.category]++;
      if (d.queueName === 'scheduled') counts.q_scheduled++;
      else counts.q_main++;
    }

    document.querySelectorAll('[data-count]').forEach((el) => {
      const k = el.getAttribute('data-count');
      el.textContent = counts[k] ?? 0;
    });
  }

  function renderTable() {
    updateSidebarCounts();
    const tbody = document.getElementById('downloadTableBody');
    const emptyState = document.getElementById('emptyState');
    const filtered = getFilteredDownloads();

    const summaryEl = document.getElementById('statusSummaryText');
    if (summaryEl) {
      summaryEl.textContent = `${state.downloads.length} download${state.downloads.length === 1 ? '' : 's'}`;
    }

    if (filtered.length === 0) {
      tbody.innerHTML = '';
      emptyState.classList.remove('hidden');
      return;
    }

    emptyState.classList.add('hidden');
    tbody.innerHTML = filtered
      .map((item) => {
        const checked = state.selectedIds.has(item.id);
        const isActiveRow = state.activeInspectId === item.id || checked;
        const pct = Number(item.progress || 0).toFixed(1);
        const sizeLabel =
          item.totalBytes > 0
            ? item.status === 'completed'
              ? formatBytes(item.totalBytes)
              : `${formatBytes(item.downloadedBytes)} / ${formatBytes(item.totalBytes)}`
            : item.downloadedBytes > 0
            ? formatBytes(item.downloadedBytes)
            : 'Connecting...';

        const statusDisplay =
          item.status === 'downloading' && item.progress === 0 && item.speed === 0
            ? 'starting...'
            : item.status;

        return `
          <tr data-id="${item.id}" class="${isActiveRow ? 'selected' : ''}">
            <td class="td-center">
              <input type="checkbox" class="row-checkbox" data-check-id="${item.id}" ${checked ? 'checked' : ''} />
            </td>
            <td>
              <div class="file-cell">
                <span class="ext-badge" data-role="ext">${escapeHtml(getExtBadge(item.filename))}</span>
                <div class="file-text">
                  <div class="file-name" data-role="name" title="${escapeHtml(item.filename)}">${escapeHtml(item.filename)}</div>
                  <div class="file-url" title="${escapeHtml(item.url)}">${escapeHtml(item.url)}</div>
                </div>
              </div>
            </td>
            <td class="mono-cell" data-role="size">${sizeLabel}</td>
            <td>
              <div class="prog-cell">
                <div class="prog-top">
                  <span class="status-tag ${item.status}" data-role="status">${escapeHtml(statusDisplay)}</span>
                  <span class="prog-pct" data-role="pct">${pct}%</span>
                </div>
                <div class="prog-track">
                  <div class="prog-fill ${item.status}" data-role="bar" style="width: ${Math.min(100, Math.max(0, item.progress || 0))}%"></div>
                </div>
              </div>
            </td>
            <td class="mono-cell muted-cell" data-role="speed">${item.status === 'downloading' ? formatSpeed(item.speed) : '--'}</td>
            <td data-role="eta">${item.status === 'downloading' ? formatEta(item.eta) : item.status === 'completed' ? 'Complete' : '--'}</td>
            <td class="mono-cell muted-cell">${formatShortTime(item.addedAt)}</td>
          </tr>
        `;
      })
      .join('');
  }

  // Zero-flicker in-place row update during active downloads
  function updateRowInPlace(item) {
    updateSidebarCounts();
    const tr = document.querySelector(`#downloadTableBody tr[data-id="${item.id}"]`);
    if (!tr) {
      if (getFilteredDownloads().some((d) => d.id === item.id)) {
        renderTable();
      }
      return;
    }

    const pct = Number(item.progress || 0).toFixed(1);
    const sizeLabel =
      item.totalBytes > 0
        ? item.status === 'completed'
          ? formatBytes(item.totalBytes)
          : `${formatBytes(item.downloadedBytes)} / ${formatBytes(item.totalBytes)}`
        : item.downloadedBytes > 0
        ? formatBytes(item.downloadedBytes)
        : 'Connecting...';
    const statusDisplay =
      item.status === 'downloading' && item.progress === 0 && item.speed === 0
        ? 'starting...'
        : item.status;

    const nameEl = tr.querySelector('[data-role="name"]');
    if (nameEl && nameEl.textContent !== item.filename) {
      nameEl.textContent = item.filename;
      nameEl.title = item.filename;
      const extEl = tr.querySelector('[data-role="ext"]');
      if (extEl) extEl.textContent = getExtBadge(item.filename);
    }

    const sizeEl = tr.querySelector('[data-role="size"]');
    if (sizeEl) sizeEl.textContent = sizeLabel;

    const statusEl = tr.querySelector('[data-role="status"]');
    if (statusEl) {
      statusEl.className = `status-tag ${item.status}`;
      statusEl.textContent = statusDisplay;
    }

    const pctEl = tr.querySelector('[data-role="pct"]');
    if (pctEl) pctEl.textContent = `${pct}%`;

    const barEl = tr.querySelector('[data-role="bar"]');
    if (barEl) {
      barEl.className = `prog-fill ${item.status}`;
      barEl.style.width = `${Math.min(100, Math.max(0, item.progress || 0))}%`;
    }

    const speedEl = tr.querySelector('[data-role="speed"]');
    if (speedEl) speedEl.textContent = item.status === 'downloading' ? formatSpeed(item.speed) : '--';

    const etaEl = tr.querySelector('[data-role="eta"]');
    if (etaEl) {
      etaEl.textContent =
        item.status === 'downloading'
          ? formatEta(item.eta)
          : item.status === 'completed'
          ? 'Complete'
          : '--';
    }
  }

  function renderBlockMapHtml(blockMap) {
    const arr = Array.isArray(blockMap) && blockMap.length === 64 ? blockMap : new Array(64).fill(0);
    return arr.map((st, idx) => `<div class="bm-cell s${st}" title="Chunk #${idx + 1}"></div>`).join('');
  }

  function renderSegmentsHtml(item) {
    const segs = item.segments || [];
    if (segs.length === 0) {
      return `<div class="muted-sm">Parallel byte-range connections appear here once transfer starts.</div>`;
    }
    return segs
      .map((s) => {
        const totalSeg = s.end >= s.start ? s.end - s.start + 1 : 0;
        const doneSeg = Math.max(0, s.current - s.start);
        const pct = totalSeg > 0 ? Math.min(100, (doneSeg / totalSeg) * 100) : item.progress || 0;
        const isDone = s.status === 'completed' || pct >= 99.9;
        return `
          <div class="seg-card">
            <div class="seg-card-top">
              <strong>Socket #${s.index + 1}</strong>
              <span>${isDone ? 'Done' : s.speed > 0 ? formatSpeed(s.speed) : s.status}</span>
            </div>
            <div class="seg-bar">
              <div class="seg-bar-fill ${isDone ? 'done' : ''}" style="width: ${pct.toFixed(1)}%"></div>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderInspector() {
    // Bottom drawer removed for clean full-height White Light workspace; keep activeInspectId synced
    const item = state.downloads.find((d) => d.id === state.activeInspectId) || state.downloads[0] || null;
    state.activeInspectId = item ? item.id : null;
  }

  function renderProgressModal() {
    if (!state.progressModalId) return;
    const item = state.downloads.find((d) => d.id === state.progressModalId);
    if (!item) return;

    document.getElementById('progModalFilename').textContent = item.filename;
    document.getElementById('progStatStatus').textContent = item.status.toUpperCase();
    document.getElementById('progStatSize').textContent =
      item.totalBytes > 0
        ? `${formatBytes(item.downloadedBytes)} / ${formatBytes(item.totalBytes)}`
        : formatBytes(item.downloadedBytes);
    document.getElementById('progStatSpeed').textContent =
      item.status === 'downloading' ? formatSpeed(item.speed) : '0 B/s';
    document.getElementById('progStatEta').textContent =
      item.status === 'downloading' ? formatEta(item.eta) : item.status === 'completed' ? 'Complete' : '--';
    document.getElementById('progStatResume').textContent = item.acceptRanges ? 'Yes (Multi-Range)' : 'Standard';

    const pct = Math.min(100, Math.max(0, Number(item.progress || 0)));
    document.getElementById('progBigBarFill').style.width = `${pct}%`;
    document.getElementById('progBigBarLabel').textContent = `${pct.toFixed(1)}%`;

    document.getElementById('progModalBlockMap').innerHTML = renderBlockMapHtml(item.blockMap);
    document.getElementById('progModalSegments').innerHTML = renderSegmentsHtml(item);

    const logEl = document.getElementById('progModalLogs');
    if (logEl) logEl.textContent = (item.logs || []).join('\n');

    const csOut = document.getElementById('inspChecksumOutput');
    if (csOut) {
      if (item.checksums) {
        csOut.textContent = `SHA-256: ${item.checksums.sha256} | MD5: ${item.checksums.md5}`;
      } else {
        csOut.textContent =
          item.status === 'completed'
            ? 'Click "Verify SHA-256 & MD5" to verify integrity.'
            : 'Complete the download first to verify file integrity.';
      }
    }

    const btnPR = document.getElementById('progBtnPauseResume');
    if (item.status === 'downloading') {
      btnPR.textContent = 'Pause';
    } else if (item.status === 'completed') {
      btnPR.textContent = 'Completed';
    } else {
      btnPR.textContent = 'Resume';
    }
  }

  // Windows Task Manager-Style 60-Second Grid Sparkline Canvas
  function tickGlobalSpeedGraph() {
    let totalSpeed = 0;
    let activeTasks = 0;
    let activeSockets = 0;

    for (const d of state.downloads) {
      if (d.status === 'downloading') {
        activeTasks++;
        totalSpeed += Number(d.speed) || 0;
        const liveSegs = (d.segments || []).filter((s) => s.status === 'active').length;
        activeSockets += liveSegs || 1;
      }
    }

    state.speedHistory.push(totalSpeed);
    if (state.speedHistory.length > 60) state.speedHistory.shift();

    document.getElementById('globalSpeedValue').textContent = `${formatBytes(totalSpeed)}/s`;
    document.getElementById('activeTasksCount').textContent = `${activeTasks} active`;
    document.getElementById('activeConnsCount').textContent = `${activeSockets} sockets`;

    const canvas = document.getElementById('speedSparkline');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const styles = getComputedStyle(document.documentElement);
    const gridColor = styles.getPropertyValue('--grid-line').trim() || 'rgba(196, 197, 215, 0.55)';
    const fillColor = styles.getPropertyValue('--spark-fill').trim() || 'rgba(0, 55, 176, 0.22)';
    const strokeColor = styles.getPropertyValue('--spark-stroke').trim() || '#0037B0';

    // Draw orthogonal Task Manager gridlines (12 vertical x 4 horizontal)
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    const cols = 12;
    const rows = 4;
    for (let i = 1; i < cols; i++) {
      const x = Math.round((i / cols) * w) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
    for (let j = 1; j < rows; j++) {
      const y = Math.round((j / rows) * h) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    const maxVal = Math.max(1024 * 64, ...state.speedHistory) * 1.15;
    const len = state.speedHistory.length;

    // Area fill
    ctx.beginPath();
    ctx.moveTo(0, h);
    state.speedHistory.forEach((v, idx) => {
      const x = (idx / Math.max(1, len - 1)) * w;
      const y = h - 1 - (v / maxVal) * (h - 6);
      ctx.lineTo(x, y);
    });
    ctx.lineTo(w, h);
    ctx.closePath();
    ctx.fillStyle = fillColor;
    ctx.fill();

    // Crisp trace line
    ctx.beginPath();
    state.speedHistory.forEach((v, idx) => {
      const x = (idx / Math.max(1, len - 1)) * w;
      const y = h - 1 - (v / maxVal) * (h - 6);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = 1.75;
    ctx.lineJoin = 'round';
    ctx.stroke();
  }

  function updateSettingsUI() {
    const s = state.settings;
    applyTheme(s.theme || 'whitelight');
  }

  function updateBridgeStatusUI() {
    const btn = document.getElementById('extStatusBtn');
    const dot = document.getElementById('extStatusDot');
    const lbl = document.getElementById('extStatusLabel');
    const modalBadge = document.getElementById('extModalBadge');
    if (state.bridge && state.bridge.extensionConnected) {
      dot.classList.add('connected');
      btn.classList.add('is-connected');
      lbl.textContent = 'Browser Connected';
      modalBadge.textContent = 'Extension Connected';
    } else {
      dot.classList.remove('connected');
      btn.classList.remove('is-connected');
      lbl.textContent = 'Bridge Ready :45789';
      modalBadge.textContent = 'Listening on :45789';
    }
  }

  function renderDetectedMediaList() {
    const badge = document.getElementById('mediaCountBadge');
    if (badge) {
      if (state.detectedMedia.length > 0) {
        badge.textContent = state.detectedMedia.length;
        badge.classList.remove('hidden');
      } else {
        badge.classList.add('hidden');
      }
    }

    const container = document.getElementById('detectedMediaList');
    if (!container) return;
    if (state.detectedMedia.length === 0) {
      container.innerHTML = `<div class="muted-sm" style="padding:10px;">No media streams sniffed yet in this session. Open YouTube or play an MP4/WebM video in your browser with the Downly extension active.</div>`;
      return;
    }

    container.innerHTML = state.detectedMedia
      .map(
        (m, idx) => `
        <div class="stream-row">
          <div style="min-width:0;flex:1;">
            <div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(m.tabTitle || m.filename)}</div>
            <div class="batch-url-sub">${escapeHtml(m.contentType)} ${m.size > 0 ? '• ' + formatBytes(m.size) : ''} • ${escapeHtml(m.url)}</div>
          </div>
          <button class="btn-primary btn-sm" data-dl-stream="${idx}">⬇ Grab</button>
        </div>
      `
      )
      .join('');
  }

  // Open Add / Catch Modal
  async function openAddDownloadModal(prefill = {}) {
    state.pendingHeaders = prefill.headers || {};
    state.currentProbe = null;

    document.getElementById('addModalTitle').textContent = prefill.caughtFromBrowser
      ? 'Caught Download from Browser — File Info'
      : 'Add New Download';
    document.getElementById('addUrlInput').value = prefill.url || '';
    document.getElementById('addFilenameInput').value = prefill.filename || '';
    document.getElementById('addSaveDirInput').value = state.settings.downloadDir || '';
    document.getElementById('addConnectionsSelect').value = String(
      state.settings.defaultConnections || 16
    );
    document.getElementById('addRefererInput').value =
      (prefill.headers && (prefill.headers.referer || prefill.headers.Referer)) || '';
    document.getElementById('probeFileBadge').textContent = getExtBadge(prefill.filename || 'FILE');
    document.getElementById('probeStatusText').textContent = prefill.url
      ? 'Probing remote server for file size & byte-range capability...'
      : 'Paste a URL to inspect real size & multi-connection support';
    document.getElementById('probeSubText').textContent =
      'Supports HTTP/HTTPS parallel byte-ranges & authenticated browser sessions';

    openModal('modalAddDownload');
    document.getElementById('addUrlInput').focus();

    if (prefill.url) {
      await triggerUrlProbe(prefill.url);
    }
  }

  async function triggerUrlProbe(rawUrl) {
    const url = (rawUrl || document.getElementById('addUrlInput').value || '').trim();
    if (!url) return;

    document.getElementById('probeStatusText').textContent = 'Probing server headers...';
    try {
      const headers = {
        ...state.pendingHeaders,
        referer: document.getElementById('addRefererInput').value || state.pendingHeaders.referer || ''
      };
      const info = await api.probeUrl(url, headers);
      state.currentProbe = info;

      if (info.filename) {
        document.getElementById('addFilenameInput').value = info.filename;
        document.getElementById('probeFileBadge').textContent = getExtBadge(info.filename);
      }
      if (info.category) {
        document.getElementById('addCategorySelect').value = info.category;
      }
      if (info.suggestedDir) {
        document.getElementById('addSaveDirInput').value = info.suggestedDir;
      }

      const sizeText = info.totalBytes > 0 ? formatBytes(info.totalBytes) : 'Unknown / Stream';
      const rangeText = info.isVideoSite
        ? 'Video Stream (yt-dlp Ready)'
        : info.acceptRanges
        ? 'Multi-Connection Acceleration Supported (HTTP 206)'
        : 'Single-Stream Transfer';

      document.getElementById('probeStatusText').textContent = `${info.filename} • ${sizeText}`;
      document.getElementById('probeSubText').textContent = `${rangeText} ${info.contentType ? '• ' + info.contentType : ''}`;
    } catch (err) {
      document.getElementById('probeStatusText').textContent = 'Ready to download (direct fetch on start)';
      document.getElementById('probeSubText').textContent = err.message;
    }
  }

  async function submitAddModal(startNow) {
    const url = document.getElementById('addUrlInput').value.trim();
    if (!url) {
      showToast('Please enter a valid download URL');
      return;
    }
    const filename = document.getElementById('addFilenameInput').value.trim();
    const category = document.getElementById('addCategorySelect').value;
    const saveDir = document.getElementById('addSaveDirInput').value.trim();
    const connections = Number(document.getElementById('addConnectionsSelect').value) || 16;
    const referer = document.getElementById('addRefererInput').value.trim();

    const headers = { ...state.pendingHeaders };
    if (referer) headers.referer = referer;

    closeModal('modalAddDownload');
    try {
      const created = await api.addDownload({
        url,
        filename: filename || undefined,
        category,
        saveDir: saveDir || undefined,
        connections,
        headers,
        probe: state.currentProbe && state.currentProbe.url === url ? state.currentProbe : null,
        startNow,
        queueName: startNow ? 'main' : 'scheduled'
      });
      state.activeInspectId = created.id;
      showToast(startNow ? `Started downloading ${created.filename}` : `Added ${created.filename} to Scheduled Queue`);
    } catch (err) {
      showToast(`Failed to add download: ${err.message}`);
    }
  }

  // Batch Link Grabber rendering
  function renderBatchCandidates() {
    const box = document.getElementById('batchLinksContainer');
    const filtered = state.batchCandidates.filter((c) =>
      state.batchFilter === 'all' ? true : c.category === state.batchFilter
    );

    document.getElementById('batchSelectionSummary').textContent =
      `${state.batchSelectedUrls.size} of ${state.batchCandidates.length} links selected`;

    if (filtered.length === 0) {
      box.innerHTML = `<div class="muted-sm" style="padding:12px;">No matching links yet. Enter a webpage URL above and click Scan Page, or use "Download All Links on Page with Downly" from the Browser Extension.</div>`;
      return;
    }

    box.innerHTML = filtered
      .map((item) => {
        const isChecked = state.batchSelectedUrls.has(item.url);
        return `
          <div class="batch-row">
            <label>
              <input type="checkbox" class="batch-item-check" data-burl="${escapeHtml(item.url)}" ${isChecked ? 'checked' : ''} />
              <span class="ext-badge">${escapeHtml(getExtBadge(item.filename))}</span>
              <div style="min-width:0;flex:1;">
                <div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(item.filename)}</div>
                <div class="batch-url-sub">${escapeHtml(item.url)}</div>
              </div>
            </label>
          </div>
        `;
      })
      .join('');
  }

  // Context Menu
  function showRowContextMenu(e, itemId) {
    e.preventDefault();
    state.activeInspectId = itemId;
    if (!state.selectedIds.has(itemId)) {
      state.selectedIds.clear();
      state.selectedIds.add(itemId);
    }
    renderTable();
    renderInspector();

    const menu = document.getElementById('rowContextMenu');
    menu.classList.remove('hidden');
    const x = Math.min(window.innerWidth - 225, e.clientX);
    const y = Math.min(window.innerHeight - 260, e.clientY);
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
  }

  function getTargetIds() {
    if (state.selectedIds.size > 0) return Array.from(state.selectedIds);
    if (state.activeInspectId) return [state.activeInspectId];
    return [];
  }

  // Initialize UI bindings
  async function boot() {
    const init = await api.initState();
    state.downloads = init.downloads || [];
    state.settings = init.settings || {};
    state.bridge = init.bridge || state.bridge;
    state.detectedMedia = init.detectedMedia || [];
    state.extensionPath = init.extensionPath || '';
    state.ytdlpInstalled = Boolean(init.ytdlpInstalled);

    const verEl = document.getElementById('appVersionBadge');
    if (verEl) verEl.textContent = `v${init.version || '1.0.0'}`;
    document.getElementById('extFolderPathCode').textContent = state.extensionPath;
    document.getElementById('ytdlpStatusBadge').textContent = state.ytdlpInstalled
      ? 'Installed & Ready'
      : 'Auto-installs on first video download (or click button ->)';

    if (state.downloads.length > 0) {
      state.activeInspectId = state.downloads[0].id;
    }

    updateSettingsUI();
    updateBridgeStatusUI();
    renderDetectedMediaList();
    renderTable();
    renderInspector();

    tickGlobalSpeedGraph();
    setInterval(tickGlobalSpeedGraph, 1000);

    // Subscribe to backend events
    api.on('engine:download-added', (item) => {
      if (!state.downloads.some((d) => d.id === item.id)) {
        state.downloads.unshift(item);
      }
      state.activeInspectId = item.id;
      renderTable();
      renderInspector();
    });

    api.on('engine:download-updated', (updated) => {
      const idx = state.downloads.findIndex((d) => d.id === updated.id);
      const prevStatus = idx >= 0 ? state.downloads[idx].status : null;
      if (idx >= 0) state.downloads[idx] = updated;
      else state.downloads.unshift(updated);

      if (idx >= 0 && prevStatus === updated.status) {
        updateRowInPlace(updated);
      } else {
        renderTable();
      }
      if (state.progressModalId === updated.id) renderProgressModal();
    });

    api.on('engine:download-removed', (id) => {
      state.downloads = state.downloads.filter((d) => d.id !== id);
      state.selectedIds.delete(id);
      if (state.activeInspectId === id) {
        state.activeInspectId = state.downloads[0] ? state.downloads[0].id : null;
      }
      renderTable();
      renderInspector();
    });

    api.on('engine:downloads-cleared', (ids) => {
      const set = new Set(ids);
      state.downloads = state.downloads.filter((d) => !set.has(d.id));
      ids.forEach((id) => state.selectedIds.delete(id));
      renderTable();
      renderInspector();
    });

    api.on('engine:settings-updated', (settings) => {
      state.settings = settings;
      updateSettingsUI();
    });

    api.on('engine:ytdlp-progress', (pct) => {
      document.getElementById('ytdlpStatusBadge').textContent = `Downloading yt-dlp.exe (${pct}%)...`;
    });

    api.on('bridge:status', (st) => {
      state.bridge = st;
      updateBridgeStatusUI();
    });

    api.on('bridge:media-detected', (list) => {
      state.detectedMedia = list || [];
      renderDetectedMediaList();
    });

    api.on('bridge:catch-download', (payload) => {
      if (payload.isVideoSite) {
        document.getElementById('videoUrlInput').value = payload.url;
        openModal('modalVideoGrabber');
        document.getElementById('btnFetchVideoInfo').click();
      } else {
        openAddDownloadModal({
          url: payload.url,
          filename: payload.filename,
          headers: payload.headers || {},
          caughtFromBrowser: true
        });
      }
    });

    api.on('bridge:catch-batch', (payload) => {
      state.batchHeaders = {
        cookie: payload.cookies || '',
        referer: payload.pageUrl || '',
        userAgent: payload.userAgent || ''
      };
      document.getElementById('grabPageUrlInput').value = payload.pageUrl || '';
      state.batchCandidates = (payload.links || []).map((l) => ({
        url: l.url,
        filename: l.filename || l.url.split('/').pop() || 'file',
        category: l.category || 'general'
      }));
      state.batchSelectedUrls = new Set(
        state.batchCandidates.filter((c) => c.category !== 'general').map((c) => c.url)
      );
      state.batchFilter = 'all';
      renderBatchCandidates();
      openModal('modalBatchGrabber');
    });

    api.on('ui:open-add-modal', () => openAddDownloadModal());
    api.on('ui:open-extension-modal', () => openModal('modalExtension'));
  }

  // Event Listeners
  document.addEventListener('click', async (e) => {
    const ctxMenu = document.getElementById('rowContextMenu');
    if (!ctxMenu.contains(e.target)) {
      ctxMenu.classList.add('hidden');
    }

    const closeBtn = e.target.closest('[data-close-modal]');
    if (closeBtn) {
      closeModal(closeBtn.getAttribute('data-close-modal'));
      return;
    }

    const themePick = e.target.closest('[data-theme-pick]');
    if (themePick) {
      const th = themePick.getAttribute('data-theme-pick');
      await api.updateSettings({ theme: th });
      showToast(`Switched theme to ${THEME_LABELS[th]}`);
      return;
    }

    const menuAction = e.target.closest('[data-action]');
    if (menuAction) {
      const act = menuAction.getAttribute('data-action');
      if (act === 'open-add') openAddDownloadModal();
      else if (act === 'open-batch') openModal('modalBatchGrabber');
      else if (act === 'open-video') openModal('modalVideoGrabber');
      else if (act === 'open-scheduler') populateAndOpenScheduler();
      else if (act === 'open-extension') openModal('modalExtension');
      else if (act === 'open-settings') populateAndOpenSettings();
      else if (act === 'resume-all') await api.resumeAll();
      else if (act === 'pause-all') await api.pauseAll();
      else if (act === 'clear-completed') await api.clearCompleted();
      else if (act === 'start-queue') {
        await api.startQueue();
        showToast('Scheduled Queue started');
      } else if (act === 'stop-queue') {
        await api.stopQueue();
        showToast('Scheduled Queue stopped');
      } else if (act === 'add-demo') {
        openAddDownloadModal({
          url: 'https://proof.ovh.net/files/10Mb.dat',
          filename: 'OVH-SpeedTest-10MB.dat'
        });
      } else if (act === 'quit-app') {
        await api.quitApp();
      }
      return;
    }

    const copyBtn = e.target.closest('[data-copy-url]');
    if (copyBtn) {
      const txt = copyBtn.getAttribute('data-copy-url');
      await api.copyText(txt);
      showToast(`Copied "${txt}" — paste it into your browser address bar!`);
      return;
    }

    const streamBtn = e.target.closest('[data-dl-stream]');
    if (streamBtn) {
      const idx = Number(streamBtn.getAttribute('data-dl-stream'));
      const stream = state.detectedMedia[idx];
      if (stream) {
        closeModal('modalVideoGrabber');
        openAddDownloadModal({
          url: stream.url,
          filename: stream.filename,
          headers: { cookie: stream.cookies || '', referer: stream.pageUrl || '' },
          caughtFromBrowser: true
        });
      }
      return;
    }

    const ctxBtn = e.target.closest('[data-ctx]');
    if (ctxBtn) {
      ctxMenu.classList.add('hidden');
      const cmd = ctxBtn.getAttribute('data-ctx');
      const item = state.downloads.find((d) => d.id === state.activeInspectId);
      if (!item) return;

      if (cmd === 'open-file') {
        api.openFile(item.savePath).catch((err) => showToast(err.message));
      } else if (cmd === 'open-folder') {
        api.showInFolder(item.savePath);
      } else if (cmd === 'progress-window') {
        state.progressModalId = item.id;
        renderProgressModal();
        openModal('modalProgressWindow');
      } else if (cmd === 'resume') {
        api.resume(item.id);
      } else if (cmd === 'pause') {
        api.pause(item.id);
      } else if (cmd === 'checksum') {
        runChecksumVerification(item.id);
      } else if (cmd === 'copy-url') {
        await api.copyText(item.url);
        showToast('Download URL copied to clipboard');
      } else if (cmd === 'remove-list') {
        await api.remove(item.id, false);
      } else if (cmd === 'delete-disk') {
        if (confirm(`Delete "${item.filename}" permanently from disk as well?`)) {
          await api.remove(item.id, true);
        }
      }
    }
  });

  // Toolbar buttons (null-safe for streamlined UI)
  const onClick = (id, fn) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', fn);
  };

  onClick('btnAddUrl', () => openAddDownloadModal());
  onClick('emptyBtnAdd', () => openAddDownloadModal());
  onClick('emptyBtnExt', () => openModal('modalExtension'));
  onClick('btnVideoGrabber', () => {
    renderDetectedMediaList();
    openModal('modalVideoGrabber');
  });
  onClick('btnBatchGrabber', () => {
    renderBatchCandidates();
    openModal('modalBatchGrabber');
  });
  onClick('btnExtension', () => openModal('modalExtension'));
  onClick('extStatusBtn', () => openModal('modalExtension'));

  onClick('btnResumeSelected', async () => {
    const ids = getTargetIds();
    if (ids.length === 0) return api.resumeAll();
    for (const id of ids) await api.resume(id);
  });

  onClick('btnPauseSelected', async () => {
    const ids = getTargetIds();
    if (ids.length === 0) return;
    for (const id of ids) await api.pause(id);
  });

  onClick('btnPauseAll', () => api.pauseAll());
  onClick('btnClearCompleted', () => api.clearCompleted());

  onClick('btnDeleteSelected', async () => {
    const ids = getTargetIds();
    if (ids.length === 0) return;
    for (const id of ids) await api.remove(id, false);
  });

  onClick('btnSpeedLimit', async () => {
    const next = !state.settings.speedLimitEnabled;
    await api.updateSettings({ speedLimitEnabled: next });
    showToast(
      next
        ? `Global Speed Limiter enabled (${state.settings.speedLimitKBps} KB/s)`
        : 'Global Speed Limiter disabled (Unlimited Speed)'
    );
  });

  function populateAndOpenScheduler() {
    const sc = state.settings.scheduler || {};
    document.getElementById('schedEnabledCheck').checked = Boolean(sc.enabled);
    document.getElementById('schedStartTime').value = sc.startTime || '01:00';
    document.getElementById('schedStopTime').value = sc.stopTime || '07:00';
    document.getElementById('schedMaxConcurrent').value = sc.maxConcurrentInQueue || 2;
    document.getElementById('schedExitCheck').checked = Boolean(sc.exitOnComplete);
    openModal('modalScheduler');
  }

  onClick('btnScheduler', populateAndOpenScheduler);

  document.getElementById('btnSaveScheduler').addEventListener('click', async () => {
    await api.updateSettings({
      scheduler: {
        enabled: document.getElementById('schedEnabledCheck').checked,
        startTime: document.getElementById('schedStartTime').value || '01:00',
        stopTime: document.getElementById('schedStopTime').value || '07:00',
        maxConcurrentInQueue: Number(document.getElementById('schedMaxConcurrent').value) || 2,
        exitOnComplete: document.getElementById('schedExitCheck').checked
      }
    });
    closeModal('modalScheduler');
    showToast('Queue schedule saved');
  });

  document.getElementById('btnStartQueueNow').addEventListener('click', async () => {
    await api.startQueue();
    closeModal('modalScheduler');
    showToast('Scheduled Queue is now running');
  });

  document.getElementById('btnStopQueueNow').addEventListener('click', async () => {
    await api.stopQueue();
    showToast('Scheduled Queue paused');
  });

  function populateAndOpenSettings() {
    const s = state.settings;
    document.getElementById('optDownloadDir').value = s.downloadDir || '';
    document.getElementById('optDefaultConns').value = String(s.defaultConnections || 16);
    document.getElementById('optMaxConcurrent').value = s.maxConcurrent || 3;
    document.getElementById('optSpeedLimitKBps').value = s.speedLimitKBps || 2048;
    document.getElementById('optThemeSelect').value = s.theme || 'whitelight';
    document.getElementById('optExtensionsInput').value = (s.interceptExtensions || []).join(', ');
    const popupModeEl = document.getElementById('optPopupMode');
    if (popupModeEl) popupModeEl.value = s.popupMode || 'separate';
    const autoCloseEl = document.getElementById('optAutoClosePopup');
    if (autoCloseEl) autoCloseEl.checked = Boolean(s.autoClosePopup);
    document.getElementById('optCategoryFolders').checked = Boolean(s.useCategoryFolders);
    document.getElementById('optAutoCatch').checked = Boolean(s.autoCatchBrowser);
    document.getElementById('optShowCatchDialog').checked = Boolean(s.showCatchDialog);
    document.getElementById('optSpeedLimitEnabled').checked = Boolean(s.speedLimitEnabled);
    document.getElementById('optClipboardMonitor').checked = Boolean(s.monitorClipboard);
    document.getElementById('optMinimizeTray').checked = Boolean(s.minimizeToTray);
    document.getElementById('optLaunchStartup').checked = Boolean(s.launchOnStartup);
    openModal('modalSettings');
  }

  document.getElementById('btnSettings').addEventListener('click', populateAndOpenSettings);

  document.getElementById('btnOptBrowseDir').addEventListener('click', async () => {
    const dir = await api.chooseFolder(document.getElementById('optDownloadDir').value);
    if (dir) document.getElementById('optDownloadDir').value = dir;
  });

  document.getElementById('btnSaveSettings').addEventListener('click', async () => {
    const exts = document
      .getElementById('optExtensionsInput')
      .value.split(',')
      .map((x) => x.trim().toLowerCase().replace(/^\./, ''))
      .filter(Boolean);

    await api.updateSettings({
      downloadDir: document.getElementById('optDownloadDir').value.trim(),
      defaultConnections: Number(document.getElementById('optDefaultConns').value) || 16,
      maxConcurrent: Number(document.getElementById('optMaxConcurrent').value) || 3,
      speedLimitKBps: Number(document.getElementById('optSpeedLimitKBps').value) || 2048,
      theme: document.getElementById('optThemeSelect').value,
      popupMode: document.getElementById('optPopupMode') ? document.getElementById('optPopupMode').value : 'separate',
      autoClosePopup: document.getElementById('optAutoClosePopup') ? document.getElementById('optAutoClosePopup').checked : false,
      interceptExtensions: exts,
      useCategoryFolders: document.getElementById('optCategoryFolders').checked,
      autoCatchBrowser: document.getElementById('optAutoCatch').checked,
      showCatchDialog: document.getElementById('optShowCatchDialog').checked,
      speedLimitEnabled: document.getElementById('optSpeedLimitEnabled').checked,
      monitorClipboard: document.getElementById('optClipboardMonitor').checked,
      minimizeToTray: document.getElementById('optMinimizeTray').checked,
      launchOnStartup: document.getElementById('optLaunchStartup').checked
    });
    closeModal('modalSettings');
    showToast('Preferences updated');
  });

  // Add Modal bindings
  document.getElementById('btnProbeUrl').addEventListener('click', () => triggerUrlProbe());
  document.getElementById('addUrlInput').addEventListener('paste', () => {
    setTimeout(() => triggerUrlProbe(), 80);
  });
  document.getElementById('addUrlInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitAddModal(true);
    }
  });
  document.getElementById('btnBrowseAddDir').addEventListener('click', async () => {
    const dir = await api.chooseFolder(document.getElementById('addSaveDirInput').value);
    if (dir) document.getElementById('addSaveDirInput').value = dir;
  });
  document.getElementById('btnStartDownloadNow').addEventListener('click', () => submitAddModal(true));
  document.getElementById('btnDownloadLater').addEventListener('click', () => submitAddModal(false));

  // Video Grabber bindings
  document.getElementById('btnInstallYtDlp').addEventListener('click', async () => {
    document.getElementById('ytdlpStatusBadge').textContent = 'Installing official yt-dlp.exe...';
    try {
      await api.installYtDlp();
      state.ytdlpInstalled = true;
      document.getElementById('ytdlpStatusBadge').textContent = 'Installed & Ready';
      showToast('yt-dlp.exe installed successfully!');
    } catch (err) {
      document.getElementById('ytdlpStatusBadge').textContent = `Install failed: ${err.message}`;
    }
  });

  let lastProbedVideoFormats = [];

  document.getElementById('btnFetchVideoInfo').addEventListener('click', async () => {
    const url = document.getElementById('videoUrlInput').value.trim();
    if (!url) return;
    showToast('Fetching all available video qualities...');
    try {
      const info = await api.probeVideo(url);
      if (!info.installed) {
        showToast('Click "Download Video" — yt-dlp.exe will install automatically!');
        return;
      }
      if (info.title) {
        document.getElementById('videoTitleInput').value = `${info.title}.mp4`;
      }
      if (Array.isArray(info.formats) && info.formats.length > 0) {
        lastProbedVideoFormats = info.formats;
        const sel = document.getElementById('videoFormatSelect');
        sel.innerHTML = info.formats
          .map((f, idx) => {
            const sizeTxt = f.filesize > 0 ? ` (${formatBytes(f.filesize)})` : '';
            return `<option value="idx:${idx}">${escapeHtml(`${idx + 1}. ${f.qualityText || f.label}${sizeTxt}`)}</option>`;
          })
          .join('');
        showToast(`Loaded ${info.formats.length} qualities for: ${info.title}`);
      } else if (info.title) {
        showToast(`Found: ${info.title}`);
      }
    } catch (err) {
      showToast(`Metadata check note: ${err.message}`);
    }
  });

  document.getElementById('btnStartVideoDownload').addEventListener('click', async () => {
    const url = document.getElementById('videoUrlInput').value.trim();
    if (!url) {
      showToast('Paste a video URL first');
      return;
    }
    const title = document.getElementById('videoTitleInput').value.trim();
    const rawFormatVal = document.getElementById('videoFormatSelect').value;
    closeModal('modalVideoGrabber');

    let extra = { videoFormat: rawFormatVal, category: 'video' };
    if (rawFormatVal.startsWith('idx:')) {
      const chosen = lastProbedVideoFormats[Number(rawFormatVal.slice(4))];
      if (chosen) {
        extra = {
          videoFormat: chosen.id || 'best',
          videoFormatSpec: chosen.formatSpec || '',
          mergeContainer: chosen.container || 'mp4',
          isSubtitle: Boolean(chosen.isSubtitle),
          subLang: chosen.subLang || 'en',
          totalBytes: chosen.filesize || 0,
          category: chosen.isSubtitle ? 'documents' : chosen.container === 'm4a' ? 'music' : 'video'
        };
      }
    }

    const created = await api.addDownload({
      url,
      filename: title || undefined,
      isVideoSite: true,
      startNow: true,
      ...extra
    });
    state.activeInspectId = created.id;
    showToast(`Video task added: ${created.filename}`);
  });

  // Batch Grabber bindings
  document.getElementById('btnScanWebpage').addEventListener('click', async () => {
    const pageUrl = document.getElementById('grabPageUrlInput').value.trim();
    if (!pageUrl) return;
    showToast('Scanning webpage for downloadable links...');
    try {
      const links = await api.grabLinks(pageUrl, state.batchHeaders);
      state.batchCandidates = links;
      state.batchSelectedUrls = new Set(
        links.filter((l) => l.category !== 'general').map((l) => l.url)
      );
      renderBatchCandidates();
      showToast(`Found ${links.length} links on page`);
    } catch (err) {
      showToast(`Scan failed: ${err.message}`);
    }
  });

  document.getElementById('btnExpandWildcard').addEventListener('click', async () => {
    const pattern = document.getElementById('wildcardInput').value.trim();
    if (!pattern) return;
    const list = await api.expandWildcard(pattern);
    state.batchCandidates = list;
    state.batchSelectedUrls = new Set(list.map((l) => l.url));
    renderBatchCandidates();
  });

  document.getElementById('batchFilterBar').addEventListener('click', (e) => {
    const pill = e.target.closest('[data-bfilter]');
    if (!pill) return;
    document.querySelectorAll('#batchFilterBar .pill').forEach((p) => p.classList.remove('active'));
    pill.classList.add('active');
    state.batchFilter = pill.getAttribute('data-bfilter');
    renderBatchCandidates();
  });

  document.getElementById('batchLinksContainer').addEventListener('change', (e) => {
    if (e.target.classList.contains('batch-item-check')) {
      const u = e.target.getAttribute('data-burl');
      if (e.target.checked) state.batchSelectedUrls.add(u);
      else state.batchSelectedUrls.delete(u);
      document.getElementById('batchSelectionSummary').textContent =
        `${state.batchSelectedUrls.size} of ${state.batchCandidates.length} links selected`;
    }
  });

  async function submitBatchSelection(startNow) {
    const chosen = state.batchCandidates
      .filter((c) => state.batchSelectedUrls.has(c.url))
      .map((c) => ({ url: c.url, filename: c.filename, headers: state.batchHeaders }));
    if (chosen.length === 0) {
      showToast('Select at least 1 link to download');
      return;
    }
    closeModal('modalBatchGrabber');
    await api.addBatch({ items: chosen, startNow });
    showToast(`Added ${chosen.length} downloads`);
  }

  document.getElementById('btnBatchDownloadNow').addEventListener('click', () => submitBatchSelection(true));
  document.getElementById('btnBatchQueueLater').addEventListener('click', () => submitBatchSelection(false));

  // Browser Extension modal actions
  document.getElementById('btnOpenExtFolder').addEventListener('click', async () => {
    const p = await api.openExtensionFolder();
    showToast(`Opened folder: ${p}`);
  });
  document.getElementById('btnExportExtFolder').addEventListener('click', async () => {
    const target = await api.exportExtension();
    if (target) showToast(`Exported extension to ${target}`);
  });

  // Table row interactions
  document.getElementById('downloadTableBody').addEventListener('click', (e) => {
    const check = e.target.closest('.row-checkbox');
    if (check) {
      const id = check.getAttribute('data-check-id');
      if (check.checked) state.selectedIds.add(id);
      else state.selectedIds.delete(id);
      state.activeInspectId = id;
      renderTable();
      renderInspector();
      return;
    }
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    const id = tr.getAttribute('data-id');
    state.activeInspectId = id;
    if (!e.ctrlKey && !e.shiftKey) {
      state.selectedIds.clear();
      state.selectedIds.add(id);
    } else {
      state.selectedIds.add(id);
    }
    renderTable();
    renderInspector();
  });

  document.getElementById('downloadTableBody').addEventListener('dblclick', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    const id = tr.getAttribute('data-id');
    api.openPopupForDownload(id);
  });

  document.getElementById('downloadTableBody').addEventListener('contextmenu', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    showRowContextMenu(e, tr.getAttribute('data-id'));
  });

  document.getElementById('selectAllCheckbox').addEventListener('change', (e) => {
    if (e.target.checked) {
      getFilteredDownloads().forEach((d) => state.selectedIds.add(d.id));
    } else {
      state.selectedIds.clear();
    }
    renderTable();
  });

  // Progress Modal buttons
  document.getElementById('progBtnShowFolder').addEventListener('click', () => {
    const item = state.downloads.find((d) => d.id === state.progressModalId);
    if (item) api.showInFolder(item.savePath);
  });
  document.getElementById('progBtnOpenFile').addEventListener('click', () => {
    const item = state.downloads.find((d) => d.id === state.progressModalId);
    if (item) api.openFile(item.savePath).catch((err) => showToast(err.message));
  });
  document.getElementById('progBtnPauseResume').addEventListener('click', () => {
    const item = state.downloads.find((d) => d.id === state.progressModalId);
    if (!item) return;
    if (item.status === 'downloading') api.pause(item.id);
    else if (item.status !== 'completed') api.resume(item.id);
  });

  // Sidebar tree filters
  document.querySelectorAll('.tree-item').forEach((li) => {
    li.addEventListener('click', () => {
      document.querySelectorAll('.tree-item').forEach((x) => x.classList.remove('active'));
      li.classList.add('active');
      state.filter = li.getAttribute('data-filter') || 'all';
      renderTable();
    });
  });

  // Search box
  document.getElementById('searchInput').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderTable();
  });

  // Checksum verification button (inside Progress & Segments Modal)
  async function runChecksumVerification(id) {
    const targetId = id || state.progressModalId || state.activeInspectId;
    if (!targetId) return;
    const csEl = document.getElementById('inspChecksumOutput');
    if (csEl) csEl.textContent = 'Computing SHA-256 & MD5 hashes...';
    try {
      const res = await api.verifyChecksum(targetId);
      if (csEl) csEl.textContent = `SHA-256: ${res.sha256} | MD5: ${res.md5}`;
      showToast('SHA-256 & MD5 checksums verified!');
    } catch (err) {
      if (csEl) csEl.textContent = err.message;
      showToast(err.message);
    }
  }

  const btnVerifyCs = document.getElementById('btnVerifyChecksum');
  if (btnVerifyCs) {
    btnVerifyCs.addEventListener('click', () =>
      runChecksumVerification(state.progressModalId || state.activeInspectId)
    );
  }

  // Drag & drop URLs onto table
  const dropZone = document.getElementById('tableDropZone');
  dropZone.addEventListener('dragover', (e) => e.preventDefault());
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    const uri = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain');
    if (uri && /^https?:\/\/|^magnet:/i.test(uri.trim())) {
      openAddDownloadModal({ url: uri.trim().split(/\r?\n/)[0] });
    }
  });

  // Global keyboard shortcuts (MDM / IDM compatible)
  document.addEventListener('keydown', async (e) => {
    if (e.ctrlKey && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      openAddDownloadModal();
    } else if (e.ctrlKey && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      openModal('modalBatchGrabber');
    } else if (e.key === 'Escape') {
      document.querySelectorAll('.modal-backdrop:not(.hidden)').forEach((m) => closeModal(m.id));
      document.getElementById('rowContextMenu').classList.add('hidden');
    } else if (e.key === 'Delete' && !['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) {
      const ids = getTargetIds();
      for (const id of ids) await api.remove(id, false);
    }
  });

  boot();
})();
