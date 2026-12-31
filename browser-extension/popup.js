'use strict';

function formatBytes(b) {
  if (!b || b <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(3, Math.floor(Math.log(b) / Math.log(1024)));
  return `${(b / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

let activeTabUrl = '';

document.addEventListener('DOMContentLoaded', () => {
  chrome.runtime.sendMessage({ type: 'GET_POPUP_STATE' }, (state) => {
    if (!state) return;
    activeTabUrl = state.activeTabUrl || '';

    const connDot = document.getElementById('connDot');
    const connText = document.getElementById('connText');
    const offlineBox = document.getElementById('offlineBox');

    if (state.bridgeOnline) {
      connDot.classList.add('online');
      connText.textContent = 'Connected • :45789';
      offlineBox.classList.add('hidden');
    } else {
      connDot.classList.remove('online');
      connText.textContent = 'Offline • :45789';
      offlineBox.classList.remove('hidden');
    }

    const captureOn = Boolean(state.extSettings && state.extSettings.captureEnabled);
    const videoBtnOn = Boolean(state.extSettings && state.extSettings.floatingVideoBtn);

    document.getElementById('chkMaster').checked = captureOn;
    document.getElementById('chkCapture').checked = captureOn;
    document.getElementById('chkVideoBtn').checked = videoBtnOn;

    const listEl = document.getElementById('streamsList');
    const countEl = document.getElementById('streamsCount');
    const streams = state.streams || [];
    if (countEl) countEl.textContent = String(streams.length);

    if (streams.length > 0) {
      listEl.innerHTML = '';
      streams.forEach((s) => {
        const row = document.createElement('div');
        row.className = 'stream-item';
        const nameSpan = document.createElement('div');
        nameSpan.className = 'stream-name';
        const sizeLabel = s.size ? ` (${formatBytes(s.size)})` : '';
        nameSpan.textContent = `${s.filename}${sizeLabel}`;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-primary';
        btn.style.padding = '4px 9px';
        btn.textContent = '⬇';
        btn.addEventListener('click', () => {
          chrome.runtime.sendMessage(
            {
              type: 'SEND_URL_TO_NOVADM',
              url: s.url,
              filename: s.filename,
              pageUrl: s.pageUrl,
              startImmediately: true
            },
            () => window.close()
          );
        });

        row.appendChild(nameSpan);
        row.appendChild(btn);
        listEl.appendChild(row);
      });
    }
  });

  document.getElementById('chkMaster').addEventListener('change', (e) => {
    const val = e.target.checked;
    document.getElementById('chkCapture').checked = val;
    chrome.runtime.sendMessage({
      type: 'SET_EXT_SETTINGS',
      patch: { captureEnabled: val }
    });
  });

  document.getElementById('chkCapture').addEventListener('change', (e) => {
    const val = e.target.checked;
    document.getElementById('chkMaster').checked = val;
    chrome.runtime.sendMessage({
      type: 'SET_EXT_SETTINGS',
      patch: { captureEnabled: val }
    });
  });

  document.getElementById('chkVideoBtn').addEventListener('change', (e) => {
    chrome.runtime.sendMessage({
      type: 'SET_EXT_SETTINGS',
      patch: { floatingVideoBtn: e.target.checked }
    });
  });

  document.getElementById('btnLaunchDesktop').addEventListener('click', () => {
    chrome.tabs.create({ url: 'downly://open' });
  });

  document.getElementById('btnGrabVideoPage').addEventListener('click', () => {
    if (!activeTabUrl || !activeTabUrl.startsWith('http')) return;
    chrome.runtime.sendMessage(
      {
        type: 'SEND_URL_TO_NOVADM',
        url: activeTabUrl,
        pageUrl: activeTabUrl,
        isVideoSite: true,
        startImmediately: true
      },
      () => window.close()
    );
  });

  document.getElementById('btnGrabAllLinks').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'GRAB_TAB_LINKS' }, () => window.close());
  });

  document.getElementById('btnSendManual').addEventListener('click', () => {
    const url = document.getElementById('manualUrlInput').value.trim();
    if (!url) return;
    chrome.runtime.sendMessage(
      {
        type: 'SEND_URL_TO_NOVADM',
        url,
        pageUrl: activeTabUrl,
        startImmediately: true
      },
      () => window.close()
    );
  });
});
