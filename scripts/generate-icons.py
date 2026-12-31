"""Generate high-resolution app icons (build/icon.ico, build/icon.png) and browser extension icons (16, 32, 48, 128 px)."""
import os
from PIL import Image, ImageDraw

BASE_DIR = r"e:\App\NovaDownloadManager"
BUILD_DIR = os.path.join(BASE_DIR, "build")
EXT_ICON_DIR = os.path.join(BASE_DIR, "browser-extension", "icons")

os.makedirs(BUILD_DIR, exist_ok=True)
os.makedirs(EXT_ICON_DIR, exist_ok=True)


def draw_novadm_icon(size: int) -> Image.Image:
    # Draw at 4x supersampling for crisp anti-aliased edges
    ss = max(size * 4, 512)
    img = Image.new("RGBA", (ss, ss), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    pad = int(ss * 0.06)
    radius = int(ss * 0.23)

    # Rich gradient rounded square background (deep cobalt -> electric cyan)
    bg = Image.new("RGBA", (ss, ss), (0, 0, 0, 0))
    bg_px = bg.load()
    for y in range(ss):
        t_y = y / max(ss - 1, 1)
        for x in range(ss):
            t_x = x / max(ss - 1, 1)
            t = 0.65 * t_y + 0.35 * t_x
            r = int(12 + 20 * (1 - t))
            g = int(105 + 95 * (1 - t))
            b = int(235 + 20 * (1 - t))
            bg_px[x, y] = (r, g, b, 255)

    mask = Image.new("L", (ss, ss), 0)
    mask_draw = ImageDraw.Draw(mask)
    mask_draw.rounded_rectangle([pad, pad, ss - pad, ss - pad], radius=radius, fill=255)
    img.paste(bg, (0, 0), mask)

    draw = ImageDraw.Draw(img)
    # Subtle inner border highlight
    draw.rounded_rectangle(
        [pad + 4, pad + 4, ss - pad - 4, ss - pad - 4],
        radius=radius - 2,
        outline=(255, 255, 255, 65),
        width=max(4, ss // 90),
    )

    # Segmented acceleration bars above arrow (representing multi-connection engine)
    cx = ss // 2
    bar_w = int(ss * 0.085)
    gap = int(ss * 0.035)
    top_y = int(ss * 0.20)
    heights = [int(ss * 0.14), int(ss * 0.22), int(ss * 0.14)]
    offsets = [-(bar_w + gap), 0, (bar_w + gap)]

    for dx, h in zip(offsets, heights):
        x0 = cx + dx - bar_w // 2
        x1 = x0 + bar_w
        y0 = top_y + (int(ss * 0.22) - h)
        y1 = top_y + int(ss * 0.22)
        draw.rounded_rectangle([x0, y0, x1, y1], radius=bar_w // 3, fill=(165, 243, 252, 235))

    # Bold white download arrow head + shaft
    shaft_w = int(ss * 0.15)
    shaft_top = int(ss * 0.36)
    shaft_bot = int(ss * 0.54)
    draw.rounded_rectangle(
        [cx - shaft_w // 2, shaft_top, cx + shaft_w // 2, shaft_bot + 16],
        radius=shaft_w // 4,
        fill=(255, 255, 255, 255),
    )

    arrow_half_w = int(ss * 0.24)
    arrow_y_top = int(ss * 0.50)
    arrow_y_tip = int(ss * 0.72)
    draw.polygon(
        [
            (cx - arrow_half_w, arrow_y_top),
            (cx + arrow_half_w, arrow_y_top),
            (cx, arrow_y_tip),
        ],
        fill=(255, 255, 255, 255),
    )

    # Bottom tray / progress bar with bright emerald completion accent
    tray_x0 = int(ss * 0.23)
    tray_x1 = int(ss * 0.77)
    tray_y0 = int(ss * 0.76)
    tray_y1 = int(ss * 0.83)
    tray_r = (tray_y1 - tray_y0) // 2
    draw.rounded_rectangle([tray_x0, tray_y0, tray_x1, tray_y1], radius=tray_r, fill=(10, 37, 88, 190))
    fill_x1 = tray_x0 + int((tray_x1 - tray_x0) * 0.78)
    draw.rounded_rectangle([tray_x0, tray_y0, fill_x1, tray_y1], radius=tray_r, fill=(52, 211, 153, 255))

    return img.resize((size, size), Image.Resampling.LANCZOS)


master_512 = draw_novadm_icon(512)
master_512.save(os.path.join(BUILD_DIR, "icon.png"), "PNG")

ico_sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
master_256 = draw_novadm_icon(256)
master_256.save(os.path.join(BUILD_DIR, "icon.ico"), format="ICO", sizes=ico_sizes)

for s in (16, 32, 48, 128):
    draw_novadm_icon(s).save(os.path.join(EXT_ICON_DIR, f"icon{s}.png"), "PNG")

print("Generated icons successfully.")
