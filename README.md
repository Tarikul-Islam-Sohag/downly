<p align="center">
  <img src="build/icon.png" width="96" height="96" alt="Downly Logo" />
</p>

<h1 align="center">Downly</h1>

<p align="center">
  <strong>Open-source, high-performance Windows Download Manager with Floating Progress Popups &amp; Chrome/Edge Browser Extension.</strong>
</p>

<p align="center">
  <a href="https://github.com/Tarikul-Islam-Sohag/downly/releases/latest/download/Downly-1.0.0-Setup.exe">
    <img src="https://img.shields.io/badge/Download-Windows%20Setup%20(.exe)-0037B0?style=for-the-badge&logo=windows&logoColor=white" alt="Download Windows Setup.exe" />
  </a>
  <a href="https://github.com/Tarikul-Islam-Sohag/downly/releases/latest/download/Downly-1.0.0-Portable.exe">
    <img src="https://img.shields.io/badge/Download-Portable%20(.exe)-1D4ED8?style=for-the-badge&logo=windows&logoColor=white" alt="Download Portable.exe" />
  </a>
  <a href="https://github.com/Tarikul-Islam-Sohag/downly/releases/latest/download/Downly-Browser-Extension.zip">
    <img src="https://img.shields.io/badge/Download-Browser%20Extension%20(.zip)-15803D?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Download Browser Extension" />
  </a>
</p>

---

## Direct Downloads (v1.0.0)

| File | Description | Download |
| :--- | :--- | :--- |
| **Downly Windows Installer** | Full Windows installer with Desktop & Start Menu shortcuts + Uninstaller | [Download `Downly-1.0.0-Setup.exe`](https://github.com/Tarikul-Islam-Sohag/downly/releases/latest/download/Downly-1.0.0-Setup.exe) |
| **Downly Portable** | Single-file portable `.exe` (no installation required) | [Download `Downly-1.0.0-Portable.exe`](https://github.com/Tarikul-Islam-Sohag/downly/releases/latest/download/Downly-1.0.0-Portable.exe) |
| **Chrome / Edge / Brave Extension** | Manifest V3 extension with auto-catch & frosted-glass video overlay | [Download `Downly-Browser-Extension.zip`](https://github.com/Tarikul-Islam-Sohag/downly/releases/latest/download/Downly-Browser-Extension.zip) |

> Browse all releases: [GitHub Releases](https://github.com/Tarikul-Islam-Sohag/downly/releases)

---

## Features

- **Multi-Connection Byte-Range Engine:** Splits HTTP/HTTPS downloads into up to **32 parallel sockets** with direct zero-copy offset writes and crash-safe `.ndm.part` / `.ndm.meta.json` resume.
- **Standalone Floating Confirm & Progress Popup:** Frameless White Light pill window (`468px`) that opens centered on top of all browser tabs without forcing the main dashboard to the foreground. Features IDM-style confirmation (*File Name*, *Save To*, *Start Download*), 8-chunk segment visualizer, 30-second sparkline toggle, Always-on-Top pin, keyboard shortcuts (`Enter` / `Space` / `Esc`), and completion actions (*Open File*, *Open Folder*, *Auto-close*).
- **Clean White Light Desktop UI:** Minimal dashboard with category filters, zero-flicker in-place row updates, Windows Task Manager-style 60-second live speed grid graph, and 6 switchable themes.
- **Universal Video Overlay & Quality Picker:** Compact frosted-glass **Download** pill across YouTube, Facebook, X, Instagram, TikTok, and embedded HTML5 videos with `yt-dlp` + `ffmpeg` multi-quality dropdown (`2160p 4K`, `1440p 60fps MKV`, `1080p 60fps MP4`, `720p`, `480p`, `360p`, `240p`, `144p`, `M4A Audio`, and `SRT Subtitles`).
- **Chrome / Edge / Brave Browser Extension (Manifest V3):** Automatically intercepts browser downloads with authenticated cookies, sniffs tab media streams, and adds right-click context menus. Hold `Alt + Click` to bypass interception.
- **Integrity & Utilities:** Built-in `SHA-256` & `MD5` checksum verification, global speed limiter, system tray background mode, and `downly://` protocol handler.

---

## Browser Extension Installation

1. Download and unzip [`Downly-Browser-Extension.zip`](https://github.com/Tarikul-Islam-Sohag/downly/releases/latest/download/Downly-Browser-Extension.zip) (or use the `browser-extension/` folder bundled inside the installed Downly app).
2. Open `chrome://extensions` (Chrome / Brave) or `edge://extensions` (Microsoft Edge).
3. Turn ON **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the extracted extension folder.

---

## Build From Source

```bash
npm install
npm start            # Run desktop app in development mode
npm run test:engine  # Run multi-connection & pause/resume verification suite
npm run build:exe    # Build Windows Setup.exe + Portable.exe installers
```

---

## License

Licensed under the [MIT License](LICENSE).
