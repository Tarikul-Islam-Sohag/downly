'use strict';

(function () {
  let floatingEnabled = true;
  let dismissedOnPage = false;
  let pillEl = null;
  let menuEl = null;
  let menuOpen = false;
  let activeVideoEl = null;
  let cachedUrl = '';
  let cachedProbe = null;
  let probeInFlight = false;

  chrome.storage.local.get({ floatingVideoBtn: true }, (res) => {
    floatingEnabled = Boolean(res.floatingVideoBtn);
    if (floatingEnabled) scanAndAttachVideo();
  });

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.floatingVideoBtn) {
      floatingEnabled = Boolean(changes.floatingVideoBtn.newValue);
      if (!floatingEnabled) {
        closeDropdown();
        if (pillEl) pillEl.style.display = 'none';
      } else {
        scanAndAttachVideo();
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

  // Classic IDM shortcut: Hold Alt + Click link to bypass download interception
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
          error: (res && res.error) || 'Open Downly desktop app to load all qualities',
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
    if (btnText) btnText.textContent = 'Opening...';
    closeDropdown();

    // Send with requireConfirm: true -> spawns IDM-style confirmation popup centered & on top!
    chrome.runtime.sendMessage(
      {
        type: 'SEND_URL_TO_NOVADM',
        url: window.location.href,
        filename,
        fileSize: fmt.filesize || 0,
        qualityLabel: fmt.qualityText || fmt.label || '',
        pageUrl: window.location.href,
        isVideoSite: true,
        videoFormat: fmt.id || 'best',
        videoFormatSpec: fmt.formatSpec || '',
        mergeContainer: fmt.container || 'mp4',
        isSubtitle: Boolean(fmt.isSubtitle),
        subLang: fmt.subLang || 'en',
        requireConfirm: true
      },
      (res) => {
        if (btnText) {
          btnText.textContent = res && res.ok ? 'Download' : 'Open Downly!';
          if (!res || !res.ok) {
            setTimeout(() => {
              btnText.textContent = 'Download';
            }, 2200);
          }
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
          <span>Downly — Video Qualities</span>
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

    const header = document.createElement('div');
    header.className = 'novadm-menu-header';

    const dlAllBtn = document.createElement('button');
    dlAllBtn.type = 'button';
    dlAllBtn.className = 'novadm-dl-all-btn';
    dlAllBtn.textContent = formats.length > 0 ? `Download best (${formats.length} options)` : 'Download Best Quality';
    dlAllBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      sendFormatChoice(formats[0] || { id: 'best', ext: 'mp4', container: 'mp4' }, title);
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
        <span class="novadm-row-num">1.</span>
        <span class="novadm-row-title">${truncateTitle(title)}</span>
        <span class="novadm-row-qual">MP4 file, Best Quality</span>
      `;
      fallbackRow.addEventListener('click', (e) => {
        e.stopPropagation();
        sendFormatChoice({ id: 'best', ext: 'mp4', container: 'mp4' }, title);
      });
      menu.appendChild(fallbackRow);

      if (cachedProbe.error) {
        const note = document.createElement('div');
        note.className = 'novadm-menu-note';
        note.textContent = cachedProbe.error;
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
    const top = Math.min(window.innerHeight - 120, pillRect.bottom + 6);

    menu.style.width = `${menuWidth}px`;
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    menu.style.display = 'flex';
  }

  function ensureFloatingPill() {
    if (pillEl) return pillEl;
    pillEl = document.createElement('div');
    pillEl.id = 'novadm-floating-video-pill';
    pillEl.innerHTML = `
      <button type="button" class="novadm-dl-action" title="Download with Downly">
        <span class="novadm-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
        </span>
        <span class="novadm-text">Download</span>
      </button>
      <button type="button" class="novadm-dl-close" title="Hide button">
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
      </button>
    `;
    document.documentElement.appendChild(pillEl);

    pillEl.addEventListener('mouseenter', () => {
      prefetchFormatsIfNeeded(false);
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

      // Direct HTML5 <video> element on ANY website (opens IDM-style confirm popup!)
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

        btnText.textContent = 'Opening...';
        chrome.runtime.sendMessage(
          {
            type: 'SEND_URL_TO_NOVADM',
            url: chosenUrl,
            filename: (resp && resp.stream && resp.stream.filename) || `${truncateTitle(document.title, 60)}.mp4`,
            fileSize: (resp && resp.stream && resp.stream.size) || 0,
            pageUrl: window.location.href,
            isVideoSite: isPageVideo,
            requireConfirm: true
          },
          (res) => {
            btnText.textContent = res && res.ok ? 'Download' : 'Open Downly!';
            if (!res || !res.ok) {
              setTimeout(() => {
                btnText.textContent = 'Download';
              }, 2200);
            }
          }
        );
      });
    });

    return pillEl;
  }

  function isVideoVisible(video) {
    if (!video || !video.isConnected) return false;
    const rect = video.getBoundingClientRect();
    if (rect.width < 180 || rect.height < 100) return false;
    if (rect.bottom <= 20 || rect.top >= window.innerHeight - 20) return false;
    if (rect.right <= 20 || rect.left >= window.innerWidth - 20) return false;
    const style = window.getComputedStyle(video);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    return true;
  }

  function findBestVisibleVideo(mouseX = null, mouseY = null) {
    const videos = Array.from(document.querySelectorAll('video')).filter(isVideoVisible);
    if (videos.length === 0) return null;

    // 1. If cursor coordinates provided, prefer whichever video's bounding box contains the cursor
    //    (works even when Facebook/YouTube/X covers <video> with transparent overlay <div>s!)
    if (mouseX !== null && mouseY !== null) {
      for (const v of videos) {
        const r = v.getBoundingClientRect();
        if (mouseX >= r.left && mouseX <= r.right && mouseY >= r.top && mouseY <= r.bottom) {
          return v;
        }
      }
    }

    // 2. Otherwise prefer an actively playing video
    const playing = videos.find((v) => !v.paused && !v.ended && v.readyState >= 2);
    if (playing) return playing;

    // 3. Fallback to the largest visible video on screen
    videos.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return rb.width * rb.height - ra.width * ra.height;
    });
    return videos[0];
  }

  function positionPillNearVideo(video) {
    if (!floatingEnabled || dismissedOnPage || !video) return;
    if (!isVideoVisible(video)) {
      if (!menuOpen && pillEl) pillEl.style.display = 'none';
      return;
    }

    const rect = video.getBoundingClientRect();
    activeVideoEl = video;
    const pill = ensureFloatingPill();
    pill.style.display = 'inline-flex';

    const pillW = pill.offsetWidth || 145;
    const top = Math.max(8, Math.min(window.innerHeight - 46, rect.top + 10));
    const left = Math.max(8, Math.min(window.innerWidth - pillW - 10, rect.right - pillW - 10));
    pill.style.top = `${top}px`;
    pill.style.left = `${left}px`;
  }

  function scanAndAttachVideo(mouseX = null, mouseY = null) {
    if (!floatingEnabled || dismissedOnPage) return;
    const target = findBestVisibleVideo(mouseX, mouseY);
    if (target) {
      positionPillNearVideo(target);
      prefetchFormatsIfNeeded(false);
    } else if (!menuOpen && pillEl) {
      pillEl.style.display = 'none';
    }
  }

  // Track mouse movement by bounding box (works through ANY transparent player overlay!)
  let moveRaf = null;
  document.addEventListener(
    'mousemove',
    (e) => {
      if (!floatingEnabled || dismissedOnPage || menuOpen) return;
      if (moveRaf) return;
      const mx = e.clientX;
      const my = e.clientY;
      moveRaf = requestAnimationFrame(() => {
        moveRaf = null;
        scanAndAttachVideo(mx, my);
      });
    },
    { passive: true }
  );

  // Keep pill anchored cleanly during scroll, resize, or fullscreen changes
  window.addEventListener('scroll', () => {
    if (activeVideoEl) positionPillNearVideo(activeVideoEl);
  }, { passive: true, capture: true });

  window.addEventListener('resize', () => {
    if (activeVideoEl) positionPillNearVideo(activeVideoEl);
  }, { passive: true });

  document.addEventListener('play', (e) => {
    if (e.target && e.target.tagName === 'VIDEO') {
      scanAndAttachVideo();
    }
  }, true);

  // Observe DOM mutations so dynamically loaded videos (YouTube Shorts, FB Reels, X feed, SPA players) show immediately
  const observer = new MutationObserver(() => {
    if (!menuOpen) scanAndAttachVideo();
  });
  if (document.documentElement) {
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  // Detect SPA navigation (YouTube, X, Facebook, Instagram)
  let lastHref = window.location.href;
  setInterval(() => {
    if (window.location.href !== lastHref) {
      lastHref = window.location.href;
      dismissedOnPage = false;
      cachedUrl = '';
      cachedProbe = null;
      closeDropdown();
      setTimeout(() => {
        scanAndAttachVideo();
        prefetchFormatsIfNeeded(true);
      }, 900);
    } else if (!menuOpen) {
      scanAndAttachVideo();
    }
  }, 1200);

  setTimeout(() => scanAndAttachVideo(), 800);
})();
