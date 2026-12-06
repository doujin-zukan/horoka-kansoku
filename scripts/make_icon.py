#!/usr/bin/env python3
"""ホロカ買取＆販売価格観測所 サイトアイコンの生成スクリプト。

モチーフ: AI生成のさくらみこイラスト（社長承認済み、2026-12-06 差し替え）。
正方形・淡ピンク背景の生成画像をそのまま活かし、背景色は一切置換しない。

手順:
  1. 生成画像（1600x1600、丸角フレーム付き）から、角の白地が
     入らない範囲でクロップする。通常版は顔中心、
     maskable 版は少し引いた構図で顔がセーフゾーン（中央 80%）
     に収まるようにする。
  2. クロップ端に白ピクセルが残った場合は、素材自身の背景色
     （画像左端中央から実測した淡ピンク）で埋めて地を連続させる。
     これは背景の置換ではなく、素材の地の延長である。
  3. 角丸マスクは OS 側が付けるので、画像は正方形いっぱいに描く。

出力: assets/icon/ に base64 形式 (*.b64) で置く。
リポジトリはテキスト転送のみのため、バイナリは card-img と同じ
.b64 方式で同梱し、generate_site.mjs が dist ルートへ復元する。
生成画像の原本も icon-ai/miko-icon-source.webp.b64 として
.b64 形式で保管し、このスクリプト単体で再現できるようにする。
再生成: python3 scripts/make_icon.py
"""
import base64
import io
import os
from collections import deque

import numpy as np
from PIL import Image

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(BASE, "assets", "icon")
SRC_DIR = os.path.join(BASE, "icon-ai")
SRC_WEBP = os.path.join(
    SRC_DIR,
    "media-generation-horoka-miko-icon-v3-0-"
    "7a3060e4-972f-47f3-aacd-94dde0ce2159.webp")
SRC_B64 = os.path.join(SRC_DIR, "miko-icon-source.webp.b64")

# クロップ範囲（素材 1600x1600 座標）。顔中心はおよそ (800, 700)。
CROP_NORMAL = (300, 200, 1300, 1200)    # 1000x1000 顔中心
CROP_MASKABLE = (150, 60, 1450, 1360)   # 1300x1300 少し引いた構図

L = 1024  # 論理サイズ


def load_source():
    if os.path.exists(SRC_WEBP):
        return Image.open(SRC_WEBP).convert("RGB")
    with open(SRC_B64) as f:
        raw = base64.decodebytes(f.read().encode("ascii"))
    return Image.open(io.BytesIO(raw)).convert("RGB")


def sample_bg(im):
    """素材自身の背景色（淡ピンク）を左端中央から実測する。"""
    return im.getpixel((30, im.height // 2))


def extend_bg(im, bg):
    """クロップの端に接した近白ピクセルだけを、素材の背景色で埋める。

    丸角フレーム外の白地がクロップ角に残った場合に、地を連続させる
    ための処理。キャラ内部の白（衣装等）は端に接していないため
    フラッドフィルでは届かず保持される。
    """
    a = np.asarray(im).astype(int)
    near_white = (a[:, :, 0] > 248) & (a[:, :, 1] > 248) & (a[:, :, 2] > 248)
    h, w = near_white.shape
    mask = np.zeros((h, w), dtype=bool)
    dq = deque()
    for x in range(w):
        for y in (0, h - 1):
            if near_white[y, x] and not mask[y, x]:
                mask[y, x] = True
                dq.append((y, x))
    for y in range(h):
        for x in (0, w - 1):
            if near_white[y, x] and not mask[y, x]:
                mask[y, x] = True
                dq.append((y, x))
    while dq:
        y, x = dq.popleft()
        for ny, nx in ((y - 1, x), (y + 1, x), (y, x - 1), (y, x + 1)):
            if 0 <= ny < h and 0 <= nx < w and near_white[ny, nx] \
                    and not mask[ny, nx]:
                mask[ny, nx] = True
                dq.append((ny, nx))
    out = a.copy()
    out[mask] = bg
    return Image.fromarray(out.astype(np.uint8))


def render(src_im, crop, bg):
    return extend_bg(src_im.crop(crop), bg).resize((L, L), Image.LANCZOS)


def save_b64(img, name, size=None, fmt="PNG"):
    if size is not None:
        img = img.resize((size, size), Image.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, format=fmt)
    b64 = base64.encodebytes(buf.getvalue()).decode("ascii")
    with open(os.path.join(OUT_DIR, name + ".b64"), "w") as f:
        f.write(b64)
    return len(buf.getvalue())


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    src = load_source()
    bg = sample_bg(src)
    print(f"sampled background: {bg}")

    # 原本を .b64 でも保管（リポジトリ側で再現可能にするため）
    if os.path.exists(SRC_WEBP) and not os.path.exists(SRC_B64):
        with open(SRC_WEBP, "rb") as f:
            raw = f.read()
        with open(SRC_B64, "w") as f:
            f.write(base64.encodebytes(raw).decode("ascii"))
        print(f"source archived: {SRC_B64}")

    normal = render(src, CROP_NORMAL, bg)
    maskable = render(src, CROP_MASKABLE, bg)

    # プレビュー (リポジトリには入れない作業用)
    preview = "/tmp/horoka-icon-preview.png"
    normal.resize((512, 512), Image.LANCZOS).save(preview)
    normal.resize((48, 48), Image.LANCZOS).save("/tmp/horoka-icon-48.png")
    maskable.resize((512, 512), Image.LANCZOS).save(
        "/tmp/horoka-icon-maskable.png")
    maskable.resize((48, 48), Image.LANCZOS).save(
        "/tmp/horoka-icon-maskable-48.png")

    total = 0
    total += save_b64(normal, "favicon.png", 512)
    total += save_b64(normal, "apple-touch-icon.png", 180)
    total += save_b64(normal, "icon-192.png", 192)
    total += save_b64(normal, "icon-512.png", 512)
    total += save_b64(maskable, "icon-maskable-512.png", 512)

    # favicon.ico (16/32/48 マルチサイズ)
    ico_buf = io.BytesIO()
    normal.resize((256, 256), Image.LANCZOS).save(
        ico_buf, format="ICO", sizes=[(16, 16), (32, 32), (48, 48)])
    with open(os.path.join(OUT_DIR, "favicon.ico.b64"), "w") as f:
        f.write(base64.encodebytes(ico_buf.getvalue()).decode("ascii"))
    total += len(ico_buf.getvalue())

    print(f"icons written to {OUT_DIR} (raw total {total} bytes)")
    print(f"preview: {preview}")


if __name__ == "__main__":
    main()
