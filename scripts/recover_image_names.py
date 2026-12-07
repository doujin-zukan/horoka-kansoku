#!/usr/bin/env python3
"""小さい自前配信画像の「ファイル名復元」バックフィル（ワンオフ）。

背景（2026-12-07 画質対応）: 初期の selfhost 変換でカードラボの
110px サムネイルだけを保存したカードは、image_url が自前配信パスに
置き換わったため、元のカードラボファイル名（プロモ等は
product/hOCG_059.png のような連番名で型番から推測できない）が
DBから失われている。大きい版を取り直すにはファイル名が必要。

復元方法:
- カード: カードラボ販売のキーワード検索（型番）で一覧を取り、
  型番＋レアリティが一致する商品ブロックの data-src から
  ファイル名を復元する。型番単位で検索を共有する。
- BOX: code が店舗商品ID (box-<id>) なので、商品詳細ページ
  /product/<id> の画像URLからファイル名を復元する。

復元できたら collect.py の候補（買取600→販売600→原画→販売160→
買取240→販売110）から最大のものを取得し、現在の保存画像より
大きければ差し替える。対象は「自前配信で長辺400px未満」の
カード・BOX と、画像 NULL の公開カード。
"""
import os
import re
import sqlite3
import subprocess
import sys
import time

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(BASE, "scripts"))
import collect as C  # noqa: E402

DB_PATH = os.path.join(BASE, "data", "kansoku.db")
SEARCH_URL = "https://www.c-labo-online.jp/product-list?keyword=%s"
PRODUCT_URL = "https://www.c-labo-online.jp/product/%s"


def fetch_text(url):
    proc = subprocess.run(
        ["curl", "-s", "--max-time", "60", "-A", "Mozilla/5.0", url],
        capture_output=True)
    return proc.stdout.decode("utf-8", errors="ignore")


def candidates_for(name, is_card):
    kv = C.kaitori_variant_urls(name) if is_card else []
    cv = C.clabo_variant_urls(name)
    ordered = []
    if kv:
        ordered.append(kv[0])
    if cv:
        ordered.append(cv[0])
    d = C.direct_image_url(name)
    if d:
        ordered.append(d)
    if len(cv) > 1:
        ordered.append(cv[1])
    if len(kv) > 1:
        ordered.append(kv[1])
    if len(cv) > 2:
        ordered.append(cv[2])
    return ordered


def save_if_larger(conn, code, table, name, cur_long):
    url, data, size, _saw = C._fetch_largest(
        candidates_for(name, table == "cards"))
    if url is None:
        return False
    if cur_long and max(size) <= cur_long:
        return False
    try:
        new_path = C._save_selfhost(code, data)
    except Exception as e:
        print("save failed %s: %s" % (code, e), file=sys.stderr)
        return False
    conn.execute(
        "UPDATE %s SET image_url = ? WHERE code = ?" % table,
        (new_path, code))
    conn.commit()
    print("recovered %s -> %s (%s from %s)"
          % (code, size, name, url.split("/")[2]))
    return True


def main():
    conn = sqlite3.connect(DB_PATH)
    targets = C.public_card_codes(conn)
    small_cards = []
    for code, url in conn.execute(
            "SELECT code, image_url FROM cards").fetchall():
        if code not in targets:
            continue
        if url is None:
            small_cards.append((code, 0))
        elif url.startswith("/assets/"):
            size = C._selfhost_file_size(code)
            if size is not None and max(size) < 400:
                small_cards.append((code, max(size)))
    print("card targets: %d" % len(small_cards))

    by_model = {}
    for code, cur_long in small_cards:
        model = code.rsplit("-", 1)[0]
        by_model.setdefault(model, []).append((code, cur_long))

    done = 0
    for model, items in sorted(by_model.items()):
        html = fetch_text(SEARCH_URL % model)
        time.sleep(2)
        blocks = {}
        for block in re.split(r'<li class="list_item_cell', html)[1:]:
            text = C._block_text(block)
            img = C.extract_image_url(block)
            if not img:
                continue
            name = C.decoded_image_name(img)
            if name:
                blocks.setdefault(text, name)
        for code, cur_long in items:
            rarity = code.rsplit("-", 1)[1]
            name = None
            for text, cand_name in blocks.items():
                if model in text and ("【%s】" % rarity) in text:
                    name = cand_name
                    break
            if not name:
                print("not found on clabo search: %s" % code)
                continue
            if save_if_larger(conn, code, "cards", name, cur_long):
                done += 1
    print("cards recovered: %d" % done)

    box_done = 0
    for code, url in conn.execute(
            "SELECT code, image_url FROM boxes").fetchall():
        cur_long = 0
        if url and url.startswith("/assets/"):
            size = C._selfhost_file_size(code)
            if size is None or max(size) >= 400:
                continue
            cur_long = max(size)
        elif url is not None:
            continue
        pid = code.split("-", 1)[1] if "-" in code else ""
        if not pid.isdigit():
            continue
        html = fetch_text(PRODUCT_URL % pid)
        time.sleep(2)
        m = re.search(r'data-src="(https://www\.c-labo-online\.jp/'
                      r'data/c-labo/_/[^"]+)"', html)
        if not m:
            print("box image not found: %s" % code)
            continue
        name = C.decoded_image_name(m.group(1))
        if name and save_if_larger(conn, code, "boxes", name, cur_long):
            box_done += 1
    print("boxes recovered: %d" % box_done)
    conn.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
