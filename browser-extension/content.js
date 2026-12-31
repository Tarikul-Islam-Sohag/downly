'use strict';

(function () {
  let floatingEnabled = true;
  let dismissedOnPage = false;
  let pillEl = null;
  let menuEl = null;
  let menuOpen = false;
  let activeVideoEl = null;
  let hideTimer = null;
  let cachedUrl = '';
  let cachedProbe = null;
  let probeInFlight = false;

  chrome.storage.local.get({ floatingVideoBtn: true }, (res) => {
    floatingEnabled = Boolean(res.floatingVideoBtn);
  });

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.floatingVideoBtn) {
      floatingEnabled = Boolean(changes.floatingVideoBtn.newValue);
      if (!floatingEnabled) {
        closeDropdown();
        if (pillEl) pillEl.style.display = 'none';
      }
    }
  });

  function formatBytes(b) {
    if (!b || b <= 0) return '';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(3, Math.floor(Math.log(b) / Math.log(1024)));
    return `${(b / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
  }

  function truncateTitle(str, maxLen = 40) {
    const clean = String(str || 'Video').replace(/\s+/g, ' ').trim();
    return clean.length > maxLen ? clean.slice(0, maxLen) + '...' : clean;
  }

  function isVideoHostingPage() {
    const h = window.location.hostname.toLowerCase();
    return [
      'youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be',
      'vimeo.com', 'dailymotion.com', 'twitch.tv', 'facebook.com',
      'instagram.com', 'tiktok.com', 'x.com', 'twitter.com', 'reddit.com'
    ].some((d) => h === d || h.endsWith('.' + d));
  }

  // Classic IDM / MDM shortcut: Hold Alt + Click link to bypass download interception
  document.addEventListener(
    'click',
    (e) => {
      if (e.altKey) {
        const link = e.target.closest && e.target.closest('a[href]');
        if (link) {
          chrome.runtime.sendMessage({ type: 'ALT_BYPASS_CLICK' });
        }
      }
      if (menuOpen && menuEl && pillEl && !menuEl.contains(e.target) && !pillEl.contains(e.target)) {
        closeDropdown();
      }
    },
    true
  );

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && menuOpen) {
      closeDropdown();
    }
  });

  function closeDropdown() {
    menuOpen = false;
    if (menuEl) menuEl.style.display = 'none';
  }

  function prefetchFormatsIfNeeded(force = false) {
    const currentUrl = window.location.href;
    if (!isVideoHostingPage()) return;
    if (!force && cachedUrl === currentUrl && (cachedProbe || probeInFlight)) return;

    cachedUrl = currentUrl;
    cachedProbe = null;
    probeInFlight = true;

    chrome.runtime.sendMessage({ type: 'PROBE_VIDEO_FORMATS', url: currentUrl }, (res) => {
      probeInFlight = false;
      if (window.location.href !== currentUrl) return;
      if (res && res.ok && Array.isArray(res.formats) && res.formats.length > 0) {
        cachedProbe = res;
      } else {
        cachedProbe = {
          ok: false,
          error: (res && res.error) || 'Desktop app offline or formats unavailable',
          title: document.title.replace(/\s*-\s*YouTube$/i, '').trim(),
          formats: []
        };
      }
      if (menuOpen) renderDropdownMenu();
    });
  }

  function ensureMenuEl() {
    if (menuEl) return menuEl;
    menuEl = document.createElement('div');
    menuEl.id = 'novadm-quality-dropdown';
    document.documentElement.appendChild(menuEl);

    menuEl.addEventListener('mouseenter', () => {
      if (hideTimer) clearTimeout(hideTimer);
    });

    return menuEl;
  }

  function sendFormatChoice(fmt, title) {
    const safeTitle = String(title || document.title || 'video')
      .replace(/[<>:"/\\|?*]/g, '_')
      .trim()
      .slice(0, 120);
    const qualSuffix = fmt.height ? ` [${fmt.height}p${fmt.fps >= 48 ? '60' : ''}]` : '';
    const filename = `${safeTitle}${qualSuffix}.${fmt.ext || 'mp4'}`;

    const btnText = pillEl ? pillEl.querySelector('.novadm-text') : null;
    if (btnText) btnText.textContent = 'Starting...';
    closeDropdown();

    chrome.runtime.sendMessage(
      {
        type: 'SEND_URL_TO_NOVADM',
        url: window.location.href,
        filename,
        fileSize: fmt.filesize || 0,
        pageUrl: window.location.href,
        isVideoSite: true,
        videoFormat: fmt.id || 'best',
        videoFormatSpec: fmt.formatSpec || '',
        mergeContainer: fmt.container || 'mp4',
        isSubtitle: Boolean(fmt.isSubtitle),
        subLang: fmt.subLang || 'en',
        startImmediately: true
      },
      (res) => {
        if (btnText) {
          btnText.textContent = res && res.ok ? 'Started ✓' : 'Open Downly!';
          setTimeout(() => {
            btnText.textContent = 'Download';
          }, 2200);
        }
      }
    );
  }

  function renderDropdownMenu() {
    const menu = ensureMenuEl();
    menu.innerHTML = '';

    const currentUrl = window.location.href;
    if (cachedUrl !== currentUrl) {
      prefetchFormatsIfNeeded(true);
    }

    if (probeInFlight || !cachedProbe) {
      menu.innerHTML = `
        <div class="novadm-menu-header">
          <span>Nova Download Manager</span>
        </div>
        <div class="novadm-menu-loading">
          <span class="novadm-spinner"></span>
          <span>Fetching all video qualities (1440p, 1080p, 720p, Audio, Subtitles)...</span>
        </div>
      `;
      return;
    }

    const formats = cachedProbe.formats || [];
    const title = cachedProbe.title || document.title.replace(/\s*-\s*YouTube$/i, '').trim();

    // Header row: "Download all" (IDM style!)
    const header = document.createElement('div');
    header.className = 'novadm-menu-header';

    const dlAllBtn = document.createElement('button');
    dlAllBtn.type = 'button';
    dlAllBtn.className = 'novadm-dl-all-btn';
    dlAllBtn.textContent = formats.length > 0 ? `Download all (${formats.length} formats)` : 'Download Best Quality';
    dlAllBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (formats.length === 0) {
        sendFormatChoice({ id: 'best', ext: 'mp4', container: 'mp4' }, title);
      } else {
        // Send best video + subtitle if present, or open dialog
        const primary = formats[0];
        sendFormatChoice(primary, title);
      }
    });

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'novadm-refresh-btn';
    refreshBtn.title = 'Refresh qualities';
    refreshBtn.textContent = '↻';
    refreshBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      prefetchFormatsIfNeeded(true);
      renderDropdownMenu();
    });

    header.appendChild(dlAllBtn);
    header.appendChild(refreshBtn);
    menu.appendChild(header);

    if (formats.length === 0) {
      const fallbackRow = document.createElement('button');
      fallbackRow.type = 'button';
      fallbackRow.className = 'novadm-format-row';
      fallbackRow.innerHTML = `
        <span class="novadm-row-title">1. ${truncateTitle(title)}</span>
        <span class="novadm-row-qual">MP4 file, Best Available Quality</span>
      `;
      fallbackRow.addEventListener('click', (e) => {
        e.stopPropagation();
        sendFormatChoice({ id: 'best', ext: 'mp4', container: 'mp4' }, title);
      });
      menu.appendChild(fallbackRow);

      if (cachedProbe.error) {
        const note = document.createElement('div');
        note.className = 'novadm-menu-note';
        note.textContent = `Note: Make sure Nova Download Manager Desktop App is open (${cachedProbe.error})`;
        menu.appendChild(note);
      }
      return;
    }

    const listWrap = document.createElement('div');
    listWrap.className = 'novadm-format-list';

    formats.forEach((fmt, idx) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'novadm-format-row';

      const sizeTxt = fmt.filesize > 0 ? formatBytes(fmt.filesize) : '';
      row.innerHTML = `
        <span class="novadm-row-num">${idx + 1}.</span>
        <span class="novadm-row-title">${truncateTitle(title, 36)}</span>
        <span class="novadm-row-qual">${fmt.qualityText || fmt.label}</span>
        ${sizeTxt ? `<span class="novadm-row-size">${sizeTxt}</span>` : ''}
      `;

      row.addEventListener('click', (e) => {
        e.stopPropagation();
        sendFormatChoice(fmt, title);
      });

      listWrap.appendChild(row);
    });

    menu.appendChild(listWrap);
  }

  function openDropdownBelowPill() {
    const menu = ensureMenuEl();
    menuOpen = true;
    renderDropdownMenu();

    const pillRect = pillEl.getBoundingClientRect();
    const menuWidth = Math.min(590, window.innerWidth - 20);
    const left = Math.max(10, Math.min(window.innerWidth - menuWidth - 10, pillRect.right - menuWidth));
    const top = Math.min(window.innerHeight - 120, pillRect.bottom + 5);

    menu.style.width = `${menuWidth}px`;
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    menu.style.display = 'flex';
  }

  function ensureFloatingPill() {
    if (pillEl) return pillEl;
    const logoUrl = chrome.runtime.getURL('icons/icon48.png');
    pillEl = document.createElement('div');
    pillEl.id = 'novadm-floating-video-pill';
    pillEl.innerHTML = `
      <button type="button" class="novadm-dl-action" title="Download with Downly">
        <span class="novadm-icon" aria-hidden="true">
          <img src="${logoUrl}" width="22" height="22" alt="Downly" />
        </span>
        <span class="novadm-text">Download</span>
      </button>
      <button type="button" class="novadm-dl-close" title="Hide button">×</button>
    `;
    document.documentElement.appendChild(pillEl);

    pillEl.addEventListener('mouseenter', () => {
      if (hideTimer) clearTimeout(hideTimer);
      prefetchFormatsIfNeeded(false);
    });

    pillEl.addEventListener('mouseleave', () => {
      if (!menuOpen) scheduleHidePill();
    });

    pillEl.querySelector('.novadm-dl-close').addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      dismissedOnPage = true;
      closeDropdown();
      pillEl.style.display = 'none';
    });

    pillEl.querySelector('.novadm-dl-action').addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();

      if (isVideoHostingPage()) {
        if (menuOpen) {
          closeDropdown();
        } else {
          prefetchFormatsIfNeeded(false);
          openDropdownBelowPill();
        }
        return;
      }

      // Non-YouTube direct HTML5 <video> element
      const btnText = pillEl.querySelector('.novadm-text');
      const directSrc =
        activeVideoEl &&
        (activeVideoEl.currentSrc || activeVideoEl.src) &&
        !(activeVideoEl.currentSrc || activeVideoEl.src).startsWith('blob:')
          ? activeVideoEl.currentSrc || activeVideoEl.src
          : '';

      chrome.runtime.sendMessage({ type: 'GET_TAB_STREAM_FOR_VIDEO' }, (resp) => {
        const sniffed = resp && resp.stream ? resp.stream.url : '';
        const chosenUrl = directSrc || sniffed || window.location.href;
        const isPageVideo = !directSrc && !sniffed;

        btnText.textContent = 'Sending to NovaDM...';
        chrome.runtime.sendMessage(
          {
            type: 'SEND_URL_TO_NOVADM',
            url: chosenUrl,
            filename: resp && resp.stream ? resp.stream.filename : '',
            pageUrl: window.location.href,
            isVideoSite: isPageVideo
          },
          (res) => {
            btnText.textContent = res && res.ok ? 'Sent to NovaDM ✓' : 'Open NovaDM App!';
            setTimeout(() => {
              btnText.textContent = 'Download this video ▾';
            }, 2200);
          }
        );
      });
    });

    return pillEl;
  }

  function positionPillNearVideo(video) {
    if (!floatingEnabled || dismissedOnPage) return;
    const rect = video.getBoundingClientRect();
    if (rect.width < 220 || rect.height < 130) return;

    activeVideoEl = video;
    const pill = ensureFloatingPill();
    pill.style.display = 'inline-flex';
    const top = Math.max(8, rect.top + 10);
    const left = Math.max(8, Math.min(window.innerWidth - 165, rect.right - 155));
    pill.style.top = `${top}px`;
    pill.style.left = `${left}px`;
  }

  function scheduleHidePill() {
    if (menuOpen) return;
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!menuOpen && pillEl) pillEl.style.display = 'none';
    }, 2600);
  }

  document.addEventListener(
    'mouseover',
    (e) => {
      if (!floatingEnabled || dismissedOnPage) return;
      const video = e.target.tagName === 'VIDEO' ? e.target : e.target.closest && e.target.closest('video');
      if (video) {
        if (hideTimer) clearTimeout(hideTimer);
        positionPillNearVideo(video);
        prefetchFormatsIfNeeded(false);
      }
    },
    true
  );

  document.addEventListener(
    'mouseout',
    (e) => {
      if (e.target && e.target.tagName === 'VIDEO') {
        scheduleHidePill();
      }
    },
    true
  );

  // Detect YouTube SPA navigation between videos so cache refreshes cleanly
  let lastHref = window.location.href;
  setInterval(() => {
    if (window.location.href !== lastHref) {
      lastHref = window.location.href;
      dismissedOnPage = false;
      cachedUrl = '';
      cachedProbe = null;
      closeDropdown();
      if (isVideoHostingPage() && window.location.pathname.includes('/watch')) {
        setTimeout(() => prefetchFormatsIfNeeded(true), 1200);
      }
    }
  }, 1000);

  if (isVideoHostingPage() && window.location.pathname.includes('/watch')) {
    setTimeout(() => prefetchFormatsIfNeeded(true), 1500);
  }
})();
