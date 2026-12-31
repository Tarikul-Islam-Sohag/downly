<p align="center">
  <img src="build/icon.png" width="96" height="96" alt="Downly Logo" />
</p>

<h1 align="center">Downly</h1>

<p align="center">
  <strong>Open-source, high-performance Windows Download Manager with Floating Progress Popups &amp; Chrome/Edge Browser Extension.</strong>
</p>

---

## Features

- **Multi-Connection Byte-Range Engine:** Splits HTTP/HTTPS downloads into up to **32 parallel sockets** with direct zero-copy offset writes and crash-safe `.ndm.part` / `.ndm.meta.json` resume.
- **Standalone Floating Progress Popup:** Frameless, Linear/Raycast-inspired dark floating window (`468px`) that spawns independently when a download starts—without forcing the main dashboard to the foreground. Includes an 8-chunk segment visualizer, 30-second sparkline toggle, Always-on-Top pin, collapsible details, keyboard shortcuts (`Space` / `Esc`), and completion actions (*Open File*, *Open Folder*, *Auto-close*).
- **Clean White Light Desktop UI:** Minimal dashboard with category filters, zero-flicker in-place row updates, Windows Task Manager-style 60-second live speed grid graph, and 6 switchable themes.
- **YouTube &amp; Video Quality Picker:** Built-in `yt-dlp` + `ffmpeg` integration with a floating **Download** pill and multi-quality dropdown (`1440p 60fps MKV`, `1080p 60fps MP4`, `720p`, `480p`, `360p`, `240p`, `144p`, `M4A Audio`, and `SRT Subtitles`).
- **Chrome / Edge / Brave Browser Extension (Manifest V3):** Automatically intercepts browser downloads with authenticated cookies, sniffs tab media streams, and adds right-click context menus. Hold `Alt + Click` to bypass interception.
- **Integrity &amp; Utilities:** Built-in `SHA-256` &amp; `MD5` checksum verification, global speed limiter, system tray background mode, and `downly://` protocol handler.

---

## Quick Start (Development)

```bash
npm install
npm start
```

### Run Automated Engine Tests
```bash
npm run test:engine
```

### Build Windows Installers (`.exe`)
```bash
npm run build:exe
```
Produces `dist-installer/Downly-1.0.0-Setup.exe` and `dist-installer/Downly-1.0.0-Portable.exe`.

---

## Browser Extension Setup

1. Open `chrome://extensions` (Chrome/Brave) or `edge://extensions` (Microsoft Edge).
2. Enable **Developer mode** in the top-right corner.
3. Click **Load unpacked** and select the `browser-extension/` directory.

---

## License

Licensed under the [MIT License](LICENSE).
