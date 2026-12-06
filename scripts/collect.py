#!/usr/bin/env python3
"""ホロカ買取＆販売価格観測所 収集器（ラブカ観測所 collect.py の改修版）。

データ源:
  - pricebase: PRICE BASE ホロカ買取目安表 (1ページ) を直接取得
  - kaitori: カードラボ買取 (c-labo-kaitori.jp) のホロカ 弾別カテゴリ
           一覧を直接取得。買取価格と募集数（募集数N枚／募集中）を記録。
           カテゴリIDは買取トップ→/page/67 のリンクから特定済み。
  - clabo: カードラボ販売価格。ホロカは弾ごとにサブカテゴリが分かれて
           いるため、弾別カテゴリを巡回収集する。シングルに加え、
           未開封BOX・デッキも別枠 (boxes) で抽出する。
           取得条件はラブカで実証済みのもの（素のUA "Mozilla/5.0"・
           ページ間隔7秒。Chrome完全UAや urllib は403になる）。

ホロカのカード同定は「型番＋レアリティ」の複合キー
（例: hBP01-007 の SEC／OUR／OSR は別カード）。DB の code は
"hBP01-007-SEC" の形で保持する。

価格記録は「変化した日だけ記録」方式。同一 (code, source) で
(price, stock) が前回記録と同一なら新規行を作らない。
cards/boxes の last_seen は毎回更新する。

商品画像は公式カードリストのURLパターン
  https://hololive-official-cardgame.com/wp-content/images/cardlist/
    <型番接頭辞>/<型番>_<レアリティ>.png
で組み立てる（表面のみ）。パターンで組み立てられない型番
（プロモ等）はカードラボ販売の商品画像URLにフォールバックする。
"""
import argparse
import binascii
import datetime
import html as html_mod
import os
import re
import sqlite3
import sys
import time
import unicodedata
import urllib.request
import urllib.error

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.path.join(BASE, "data", "kansoku.db")
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

PRICEBASE_URL = "https://price-base.com/useful/hololive-kaitorilist2"
CLABO_BASE = "https://www.c-labo-online.jp/product-list/%d/0/normal"
KAITORI_BASE = "https://www.c-labo-kaitori.jp/product-list/%d"

# カードラボ販売のホロカ 弾別サブカテゴリID（調査レポート§1）
CLABO_CATEGORIES = [
    2869, 2945, 3022, 3092, 3173, 3266, 3328, 3414, 3495, 3634,  # hBP01-10
    3479,                                                        # hEB01
    2870, 2946, 2947, 2948, 3027, 3028, 3029, 3166, 3167,        # hSD01-09
    3234, 3235, 3315, 3316, 3365, 3554, 3555,                    # hSD10-21
    2871,                                                        # hYS01
    2983,                                                        # プロモ
    2868,  # 新作予約・関連サプライ（BOX・デッキ抽出用。サプライは除外）
]
# カードラボ買取のホロカ 弾別カテゴリID（/page/67 から特定）
KAITORI_CATEGORIES = [
    814, 840, 874, 905, 964, 1004, 1039, 1076, 1103,  # hBP01-09
    1093,                                             # hEB01
    815,                                              # hSD
    847,                                              # プロモ
]

RARITIES = {
    "SEC", "OUR", "UR", "HR", "SR", "S", "SY", "OSR",
    "RR", "R", "U", "C", "OC", "P",
}

MODEL_RE = re.compile(r"^([A-Za-z]+\d+)-(\d+)$")
# 公式画像URLを組み立てられる型番接頭辞（ブースター/EB/SD/エール）
OFFICIAL_PREFIX_RE = re.compile(r"^h(BP|EB|SD|YS)\d+$")


def parse_model(raw):
    """型番 → (正規型番, 接頭辞小文字, 接頭辞原表記)。失敗時 None。"""
    s = unicodedata.normalize("NFKC", raw).strip().replace(" ", "")
    m = MODEL_RE.match(s)
    if not m:
        return None
    prefix, serial = m.group(1), m.group(2)
    model = prefix + "-" + serial
    return model, prefix.lower(), prefix


def parse_code(raw_code, rarity_label):
    """(型番, レアリティ) → 複合キー code 等。失敗時 None。

    戻り値: (code, series, product, rarity)
      code    = "hBP01-007-SEC"（DB主キー）
      series  = 型番接頭辞の原表記 "hBP01"
      product = 接頭辞小文字 "hbp01"（弾キーの素）
    """
    parsed = parse_model(raw_code)
    if not parsed:
        return None
    model, product, prefix = parsed
    rarity = (rarity_label or "").strip().upper()
    if rarity not in RARITIES:
        return None
    return model + "-" + rarity, prefix, product, rarity


def official_image_url(model, prefix, rarity):
    """公式カードリストの画像URLを組み立てる。対象外の型番は None。

    HR と P は公式フォルダに同名ファイルが無く 403 になることを
    実測確認したため（2026-12-06、HR 4件・P 4件すべて403、
    SEC/OUR/UR/SR/OSR/S/OC は200）、組み立て対象から外し、
    カードラボ画像にフォールバックさせる。
    """
    if rarity in ("HR", "P"):
        return None
    if not OFFICIAL_PREFIX_RE.match(prefix):
        return None
    return ("https://hololive-official-cardgame.com/wp-content/images/"
            "cardlist/%s/%s_%s.png" % (prefix, model, rarity))


def fetch(url):
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Accept": "text/html,application/xhtml+xml",
        "Accept-Language": "ja,en;q=0.9",
    })
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read().decode("utf-8", errors="ignore")


def fetch_curl(url):
    """curl経由の取得。カードラボは素のUA "Mozilla/5.0" のみ・
    追加ヘッダなし・ページ間隔7秒で全ページ200を確認済み
    (ラブカ 2026-12-05)。Chrome完全UA+Accept系ヘッダや urllib は403。"""
    import subprocess
    proc = subprocess.run(
        ["curl", "-s", "--max-time", "60",
         "-A", "Mozilla/5.0",
         "-w", "\n%{http_code}", url],
        capture_output=True, text=True)
    body, _, code = proc.stdout.rpartition("\n")
    code = int(code) if code.strip().isdigit() else 0
    if code != 200:
        raise urllib.error.HTTPError(url, code or 0,
                                     "curl http_code=%d" % code,
                                     None, None)
    return body


def parse_pricebase(page_html):
    rows = []
    sections = re.split(
        r'<div[^>]*class="pack-section"[^>]*data-pack="([^"]*)"[^>]*>',
        page_html)
    for i in range(1, len(sections) - 1, 2):
        pack = html_mod.unescape(sections[i]).strip()
        body = sections[i + 1]
        for li in re.findall(r"<li>(.*?)</li>", body, re.S):
            title_m = re.search(
                r'class="price-list-title"[^>]*>(.*?)</p>', li, re.S)
            meta_m = re.search(
                r'class="price-list-meta"[^>]*>(.*?)</p>', li, re.S)
            price_m = re.search(
                r'class="price-list-price"[^>]*>(.*?)</p>', li, re.S)
            if not (title_m and meta_m):
                continue
            name = html_mod.unescape(
                re.sub(r"<[^>]+>", "", title_m.group(1))).strip()
            meta = html_mod.unescape(
                re.sub(r"<[^>]+>", "", meta_m.group(1))).strip()
            parts = meta.split()
            if len(parts) < 2:
                continue
            rarity_label, raw_code = parts[0], parts[-1]
            parsed = parse_code(raw_code, rarity_label)
            if not parsed:
                continue
            code, series, product, rarity = parsed
            price = None
            if price_m:
                ptxt = re.sub(r"<[^>]+>", "", price_m.group(1))
                pm = re.search(r"[\d,]+", ptxt)
                if pm:
                    price = int(pm.group(0).replace(",", ""))
            model = raw_code.strip()
            rows.append({
                "code": code, "name": name,
                "rarity": rarity,
                "series": series, "product": product,
                "pack": pack, "price": price, "stock": None,
                "image_url": official_image_url(model, series, rarity),
            })
    return rows


# 状態違い出品の除去キーワード（行全体で判定する。《開封済み》は
# 【ホロカ】マーカーの前に付くため、名前だけ見ると取りこぼす）
EXCLUDE_KEYWORDS = ("プレイ用特価品", "開封済み")


def _parse_clabo_line(line, stock_re):
    m = re.search(
        r"【ホロカ】(.+?)【([^】]+)】\s*([A-Za-z0-9!\-]+)\s+"
        r"([\d,]+)円\s*\(税込\)\s*" + stock_re,
        line)
    if not m:
        return None
    name = m.group(1)
    rarity_label = m.group(2)
    raw_code = m.group(3)
    price_s = m.group(4)
    parsed = parse_code(raw_code, rarity_label)
    if not parsed:
        return None
    code, series, product, rarity = parsed
    pack_m = re.search(
        r"収録弾[:：]\s*(.+?)(?:\s+ご注文|\s+商品状態|$)", line)
    pack = pack_m.group(1).strip() if pack_m else ""
    pack = re.sub(r"^【[^】]+】", "", pack).strip()
    return {
        "code": code, "name": name.strip(),
        "rarity": rarity,
        "series": series, "product": product,
        "pack": pack, "price": int(price_s.replace(",", "")),
        "model": raw_code.strip(),
        "_stock_m": m,
    }


def parse_clabo_text(text):
    rows = []
    for line in text.splitlines():
        if "【ホロカ】" not in line:
            continue
        if any(k in line for k in EXCLUDE_KEYWORDS):
            continue
        r = _parse_clabo_line(line, r"(在庫数(\d+)枚?|在庫なし)")
        if not r:
            continue
        m = r.pop("_stock_m")
        r["stock"] = int(m.group(6)) if m.group(6) else 0
        r["image_url"] = official_image_url(
            r.pop("model"), r["series"], r["rarity"])
        rows.append(r)
    return rows


def parse_kaitori_text(text):
    """カードラボ買取の一覧テキストを行に分解する。

    形式は販売側と同型：【ホロカ】名前【レアリティ】型番 価格円 (税込)
    の後ろのステータスが「募集数N枚」(残り募集数) または「募集中」
    (数指定なし)。stock は募集数N枚→N、募集中→None とする。
    """
    rows = []
    for line in text.splitlines():
        if "【ホロカ】" not in line:
            continue
        if any(k in line for k in EXCLUDE_KEYWORDS):
            continue
        r = _parse_clabo_line(line, r"(?:募集数(\d+)枚?|募集中)")
        if not r:
            continue
        m = r.pop("_stock_m")
        r["stock"] = int(m.group(5)) if m.group(5) else None
        r["image_url"] = official_image_url(
            r.pop("model"), r["series"], r["rarity"])
        rows.append(r)
    return rows


IMG_RE = re.compile(r'class="global_photo[^"]*"[^>]*data-src="([^"]+)"')

SOLD_OUT_HEX = "534f4c44204f5554"  # "SOLD OUT" を hex 化したもの


def normalize_image_url(url):
    """売り切れ商品の画像URLから SOLD OUT スタンプ指定を取り除く
    （ラブカ版と同じ仕組み）。"""
    if not url:
        return url
    return url.replace(SOLD_OUT_HEX, "")


def decoded_image_name(url):
    """カードラボ系URLの hex 部先頭要素（実ファイル名）を返す。"""
    if not url:
        return None
    m = re.search(r"/_/([0-9a-f]+)\.jpg", url)
    if not m:
        return None
    try:
        raw = binascii.unhexlify(m.group(1)).decode("utf-8", "replace")
    except Exception:
        return None
    return raw.split("\x00")[0]


def extract_image_url(block):
    """商品ブロック内の商品画像URL（遅延読込用 data-src）を返す。

    ファイル名が空（NO IMAGE プレースホルダ）のURLは捨てる。
    """
    m = IMG_RE.search(block)
    if not m:
        return None
    url = normalize_image_url(html_mod.unescape(m.group(1)))
    if decoded_image_name(url) == "":
        return None
    return url


def _block_text(block):
    text = re.sub(r"<(script|style)[^>]*>.*?</\1>", "", block, flags=re.S)
    text = re.sub(r"<[^>]+>", " ", text)
    text = html_mod.unescape(text)
    text = re.sub(r"\s+", " ", text).strip()
    return text.replace(" 円", "円")


def parse_clabo_html(page_html):
    # 商品ごとに <li class="list_item_cell ..."> ブロックへ分割し、
    # ブロック内を1行化してテキスト解析器へ渡す（実HTML検証済み）。
    # 公式パターンで画像を組み立てられない型番（プロモ等）は、
    # ブロック内のカードラボ商品画像URLをフォールバックに使う。
    lines = []
    images = {}
    for block in re.split(r'<li class="list_item_cell', page_html)[1:]:
        text = _block_text(block)
        if "【ホロカ】" in text:
            lines.append(text)
            img = extract_image_url(block)
            if img:
                for r in parse_clabo_text(text):
                    if not r.get("image_url"):
                        images.setdefault(r["code"], img)
    rows = parse_clabo_text("\n".join(lines))
    for r in rows:
        if not r.get("image_url") and r["code"] in images:
            r["image_url"] = images[r["code"]]
    return rows


def parse_kaitori_html(page_html):
    # 買取側も販売側と同じEC基盤で、ブロック構造は同一。
    # 買取側の画像は cards.image_url に載せない（価格のみ取り込む。
    # ラブカで買取画像が販売画像を上書きして固定されるバグがあった）。
    lines = []
    for block in re.split(r'<li class="list_item_cell', page_html)[1:]:
        text = _block_text(block)
        if "【ホロカ】" in text:
            lines.append(text)
    return parse_kaitori_text("\n".join(lines))


def clean_box_name(raw):
    """BOX・デッキ商品名を表示用に整える。"""
    s = raw.strip()
    s = re.sub(r"^【予約】", "", s)
    s = re.sub(r"^\[(新品ボックス|新品)\]", "", s)
    s = s.replace("ホロライブ hololive OFFICIAL CARD GAME ", "")
    s = s.replace("ホロライブ OFFICIAL CARD GAME ", "")
    s = re.sub(r"\[特典あり\]", "", s)
    s = re.sub(r"\[\d{4}/\d{2}\]\s*$", "", s)      # [2602/28] 発売日
    s = re.sub(r"\[\d{1,2}/\d{1,2}\]\s*$", "", s)  # [11/22] [6/20]
    s = re.sub(r"\s+", " ", s).strip()
    return s


def parse_clabo_boxes_html(page_html):
    """未開封BOX・スタートデッキ等を抽出する。

    対象: 商品名に [新品ボックス] を含むもの、および [新品] の
    スタートデッキ／スタートエールセット。スリーブ・ケース等の
    サプライ（【スリーブ】【デッキケース】等）は除外。
    キーは店舗商品ID (box-<id>)。在庫は「在庫数N」「在庫なし」
    「受付中」(予約・在庫数不明 → None) の3形。
    売り切れBOXは一覧に価格自体が表示されないため、価格が
    取れない商品は記録しない。
    """
    rows = []
    for block in re.split(r'<li class="list_item_cell', page_html)[1:]:
        name_m = re.search(r'goods_name">(.*?)</span>', block, re.S)
        if not name_m:
            continue
        raw_name = html_mod.unescape(
            re.sub(r"<[^>]+>", "", name_m.group(1))).strip()
        if "【ホロカ】" in raw_name:
            continue
        if "[新品ボックス]" in raw_name:
            kind = "BOX"
        elif ("スタートデッキ" in raw_name
              or "スタートエールセット" in raw_name) \
                and "[新品]" in raw_name:
            kind = "デッキ"
        else:
            continue
        pid_m = re.search(r"/product/(\d+)", block)
        if not pid_m:
            continue
        text = re.sub(r"<[^>]+>", " ", block)
        text = re.sub(r"\s+", " ", html_mod.unescape(text)).strip()
        price_m = re.search(r"([\d,]+)\s?円\s*\(税込\)", text)
        if not price_m:
            continue
        stock_m = re.search(r"在庫数(\d+)", text)
        if stock_m:
            stock = int(stock_m.group(1))
        elif "在庫なし" in text:
            stock = 0
        else:
            stock = None  # 受付中など
        rows.append({
            "code": "box-" + pid_m.group(1),
            "name": clean_box_name(raw_name),
            "kind": kind,
            "price": int(price_m.group(1).replace(",", "")),
            "stock": stock,
            "image_url": extract_image_url(block),
        })
    return rows


class ClaboBlocked(Exception):
    def __init__(self, page, code, reason, rows, box_rows):
        super().__init__("HTTP %d at page %d" % (code, page))
        self.page = page
        self.code = code
        self.reason = reason
        self.rows = rows
        self.box_rows = box_rows


def _clabo_page_key(page_html):
    rows = parse_clabo_html(page_html)
    if rows:
        return rows[0]["code"]
    boxes = parse_clabo_boxes_html(page_html)
    return boxes[0]["code"] if boxes else None


def _kaitori_page_key(page_html):
    rows = parse_kaitori_html(page_html)
    return rows[0]["code"] if rows else None


def iter_list_pages(url_base, raw_dir, has_content=None, page_key=None):
    """一覧の全ページを (ページ番号, HTML) で順に yield する。

    ページ数は総件数表示に依存しない（ラブカ 2026-12-06 の事故対策：
    総件数パースが表示件数セレクタに誤マッチし1ページだけ取得した）。
    1ページ目のページネーションリンク (page=N) の最大値を上限とし、
    リンクが無い場合は「1ページ目と同一内容（巻き戻し）」または
    has_content が False を返すページで止める。
    取得したHTMLは raw_dir に page-NN.html として保存する。
    HTTPエラー時は ClaboBlocked(行なし) を送出する。
    """
    os.makedirs(raw_dir, exist_ok=True)
    try:
        first = fetch_curl(url_base + "?num=120&page=1")
    except urllib.error.HTTPError as e:
        raise ClaboBlocked(1, e.code, e.reason, [], [])
    with open(os.path.join(raw_dir, "page-01.html"), "w",
              encoding="utf-8") as f:
        f.write(first)
    yield 1, first
    # ページャの href は & が &amp; にエスケープされるため [?&;] で受ける
    page_nums = [int(x) for x in
                 re.findall(r'href="[^"]*[?&;]page=(\d+)', first)]
    max_page = max(page_nums) if page_nums else None
    first_key = page_key(first) if page_key is not None else None
    p = 2
    while p <= 80:  # ハードキャップ（巻き戻し検出が効かない場合の保険）
        if max_page is not None and p > max_page:
            break
        time.sleep(7)  # 実証済みの間隔。詰めると403になる
        try:
            page_html = fetch_curl(url_base + "?num=120&page=" + str(p))
        except urllib.error.HTTPError as e:
            raise ClaboBlocked(p, e.code, e.reason, [], [])
        if page_html == first:
            break  # 範囲外ページは1ページ目に巻き戻る
        if first_key is not None and page_key(page_html) == first_key:
            break  # 埋め込み時刻だけが違う巻き戻しページも先頭コードで検出
        if has_content is not None and not has_content(page_html):
            break  # 商品が無いページに到達
        with open(os.path.join(raw_dir, "page-%02d.html" % p), "w",
                  encoding="utf-8") as f:
            f.write(page_html)
        yield p, page_html
        p += 1


def collect_clabo_direct(today):
    """販売：弾別サブカテゴリを巡回する。"""
    rows, box_rows = [], []
    cats_done = 0
    for cat in CLABO_CATEGORIES:
        raw_dir = os.path.join(BASE, "data", "raw", "clabo", today, str(cat))
        try:
            for p, page_html in iter_list_pages(
                    CLABO_BASE % cat, raw_dir,
                    has_content=lambda h: bool(
                        parse_clabo_html(h) or parse_clabo_boxes_html(h)),
                    page_key=_clabo_page_key):
                page_rows = parse_clabo_html(page_html)
                page_boxes = parse_clabo_boxes_html(page_html)
                rows += page_rows
                box_rows += page_boxes
                print("clabo cat=%d: page %d rows=+%d cum=%d boxes=%d"
                      % (cat, p, len(page_rows), len(rows), len(box_rows)),
                      flush=True)
            cats_done += 1
        except ClaboBlocked as e:
            raise ClaboBlocked(e.page, e.code, e.reason, rows, box_rows)
    return rows, box_rows, cats_done


def collect_kaitori_direct(today):
    """買取：弾別カテゴリを巡回する。"""
    rows = []
    for cat in KAITORI_CATEGORIES:
        raw_dir = os.path.join(BASE, "data", "raw", "kaitori", today, str(cat))
        try:
            for p, page_html in iter_list_pages(
                    KAITORI_BASE % cat, raw_dir,
                    has_content=lambda h: bool(parse_kaitori_html(h)),
                    page_key=_kaitori_page_key):
                page_rows = parse_kaitori_html(page_html)
                rows += page_rows
                print("kaitori cat=%d: page %d rows=+%d cum=%d"
                      % (cat, p, len(page_rows), len(rows)), flush=True)
        except ClaboBlocked as e:
            raise ClaboBlocked(e.page, e.code, e.reason, rows, [])
    return rows


def collect_clabo_from_dir(d):
    rows, box_rows = [], []
    for fn in sorted(os.listdir(d)):
        path = os.path.join(d, fn)
        if not os.path.isfile(path):
            continue
        with open(path, encoding="utf-8", errors="ignore") as f:
            content = f.read()
        if fn.endswith(".html"):
            rows += parse_clabo_html(content)
            box_rows += parse_clabo_boxes_html(content)
        elif fn.endswith(".txt"):
            rows += parse_clabo_text(content)
    return rows, box_rows


SCHEMA = """
CREATE TABLE IF NOT EXISTS cards (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  rarity TEXT,
  series TEXT,
  product TEXT,
  pack TEXT,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  image_url TEXT
);
CREATE TABLE IF NOT EXISTS prices (
  code TEXT NOT NULL,
  source TEXT NOT NULL,
  date TEXT NOT NULL,
  price INTEGER,
  stock INTEGER,
  PRIMARY KEY (code, source, date)
);
CREATE TABLE IF NOT EXISTS boxes (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  image_url TEXT
);
CREATE TABLE IF NOT EXISTS runs (
  date TEXT NOT NULL,
  source TEXT NOT NULL,
  fetched INTEGER NOT NULL,
  stored INTEGER NOT NULL,
  note TEXT,
  PRIMARY KEY (date, source)
);
"""


def migrate(conn):
    """既存DBへの image_url 列追加。"""
    for table in ("cards", "boxes"):
        cols = [r[1] for r in conn.execute(
            "PRAGMA table_info(%s)" % table)]
        if cols and "image_url" not in cols:
            conn.execute(
                "ALTER TABLE %s ADD COLUMN image_url TEXT" % table)
    conn.commit()


def runs_note(conn, source, today, fetched, unique):
    """runs.note を組み立てる。fetched が前回 (前日まで) の半分未満に
    激減していたら警告を残す（ラブカの1ページだけ取得事故の再発検知）。"""
    note = "unique=" + str(unique)
    prev = conn.execute(
        "SELECT fetched FROM runs WHERE source = ? AND date < ? "
        "ORDER BY date DESC LIMIT 1", (source, today)).fetchone()
    if prev and prev[0] and fetched < prev[0] * 0.5:
        note += " WARN_FETCHED_DROP prev=%d" % prev[0]
        print("WARNING: %s fetched dropped sharply: prev=%d now=%d"
              % (source, prev[0], fetched), file=sys.stderr)
    return note


def drop_shared_images(by_code, source):
    """同一ラン内で3件以上の別カードが同じ画像URLを使っていたら、
    汎用画像（裏面写真の使い回し等）とみなして落とす（ラブカの対策）。
    公式パターンURLはカードごとに一意なので誤爆しない。"""
    counts = {}
    for r in by_code.values():
        if r.get("image_url"):
            counts[r["image_url"]] = counts.get(r["image_url"], 0) + 1
    for url, n in counts.items():
        if n >= 3:
            print("WARNING: %s image shared by %d cards, dropped: %s"
                  % (source, n, url), file=sys.stderr)
            for r in by_code.values():
                if r.get("image_url") == url:
                    r["image_url"] = None


def store(conn, rows, source, today):
    by_code = {}
    for r in rows:
        cur = by_code.get(r["code"])
        if cur is None:
            by_code[r["code"]] = r
        else:
            def score(x):
                return (x["price"] is not None, (x["stock"] or 0) > 0)
            if score(r) > score(cur):
                if not r.get("image_url") and cur.get("image_url"):
                    r = dict(r, image_url=cur["image_url"])
                by_code[r["code"]] = r
            elif not cur.get("image_url") and r.get("image_url"):
                cur["image_url"] = r["image_url"]
    drop_shared_images(by_code, source)
    stored = 0
    for r in by_code.values():
        # image_url が '/assets/%' のものは自前配信画像で収集側では
        # 絶対に上書きしない。既存画像が買取サイト (c-labo-kaitori)
        # のURLの場合は買取以外のソースで差し替える（ラブカの
        # 買取画像固定バグ対策。買取収集は画像を持ってこない）。
        conn.execute(
            """INSERT INTO cards (code, name, rarity, series, product, pack,
                                  first_seen, last_seen, image_url)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(code) DO UPDATE SET
                 name = excluded.name,
                 rarity = COALESCE(excluded.rarity, cards.rarity),
                 pack = CASE WHEN excluded.pack != '' THEN excluded.pack
                             ELSE cards.pack END,
                 last_seen = excluded.last_seen,
                 image_url = CASE
                   WHEN cards.image_url LIKE '/assets/%'
                     THEN cards.image_url
                   WHEN cards.image_url LIKE '%c-labo-kaitori%'
                     AND excluded.image_url IS NOT NULL
                     AND excluded.image_url NOT LIKE '%c-labo-kaitori%'
                     THEN excluded.image_url
                   ELSE COALESCE(cards.image_url, excluded.image_url)
                 END""",
            (r["code"], r["name"], r["rarity"], r["series"], r["product"],
             r["pack"], today, today, r.get("image_url")))
        if r["price"] is None:
            continue
        prev = conn.execute(
            """SELECT price, stock FROM prices
               WHERE code = ? AND source = ? ORDER BY date DESC LIMIT 1""",
            (r["code"], source)).fetchone()
        if prev and prev[0] == r["price"] and prev[1] == r["stock"]:
            continue
        conn.execute(
            """INSERT OR REPLACE INTO prices (code, source, date, price, stock)
               VALUES (?, ?, ?, ?, ?)""",
            (r["code"], source, today, r["price"], r["stock"]))
        stored += 1
    conn.execute(
        """INSERT INTO runs (date, source, fetched, stored, note)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(date, source) DO UPDATE SET
             fetched = excluded.fetched,
             stored = MAX(runs.stored, excluded.stored),
             note = excluded.note""",
        (today, source, len(rows), stored,
         runs_note(conn, source, today, len(rows), len(by_code))))
    conn.commit()
    return len(by_code), stored


def store_boxes(conn, rows, today):
    """未開封BOX・デッキを boxes テーブル＋prices(source=clabo-box) へ。"""
    by_code = {}
    for r in rows:
        cur = by_code.get(r["code"])
        if cur and not r.get("image_url") and cur.get("image_url"):
            r = dict(r, image_url=cur["image_url"])
        by_code[r["code"]] = r
    drop_shared_images(by_code, "clabo-box")
    stored = 0
    for r in by_code.values():
        conn.execute(
            """INSERT INTO boxes (code, name, kind, first_seen, last_seen,
                                  image_url)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(code) DO UPDATE SET
                 name = excluded.name, kind = excluded.kind,
                 last_seen = excluded.last_seen,
                 image_url = CASE
                   WHEN boxes.image_url LIKE '/assets/%'
                     THEN boxes.image_url
                   ELSE COALESCE(boxes.image_url, excluded.image_url)
                 END""",
            (r["code"], r["name"], r["kind"], today, today,
             r.get("image_url")))
        prev = conn.execute(
            """SELECT price, stock FROM prices
               WHERE code = ? AND source = 'clabo-box'
               ORDER BY date DESC LIMIT 1""",
            (r["code"],)).fetchone()
        if prev and prev[0] == r["price"] and prev[1] == r["stock"]:
            continue
        conn.execute(
            """INSERT OR REPLACE INTO prices (code, source, date, price, stock)
               VALUES (?, 'clabo-box', ?, ?, ?)""",
            (r["code"], today, r["price"], r["stock"]))
        stored += 1
    conn.execute(
        """INSERT INTO runs (date, source, fetched, stored, note)
           VALUES (?, 'clabo-box', ?, ?, ?)
           ON CONFLICT(date, source) DO UPDATE SET
             fetched = excluded.fetched,
             stored = MAX(runs.stored, excluded.stored),
             note = excluded.note""",
        (today, len(rows), stored,
         runs_note(conn, "clabo-box", today, len(rows), len(by_code))))
    conn.commit()
    return len(by_code), stored


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("source",
                    choices=["pricebase", "kaitori", "clabo", "all"])
    ap.add_argument("--clabo-from-dir", default=None)
    ap.add_argument("--date", default=None)
    args = ap.parse_args()
    today = args.date or datetime.datetime.now(
        datetime.timezone(datetime.timedelta(hours=9))).strftime("%Y-%m-%d")

    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.executescript(SCHEMA)
    migrate(conn)

    failed = []
    if args.source in ("pricebase", "all"):
        try:
            rows = parse_pricebase(fetch(PRICEBASE_URL))
            uniq, stored = store(conn, rows, "pricebase", today)
            print("pricebase: fetched=%d unique=%d stored=%d"
                  % (len(rows), uniq, stored))
        except Exception as e:
            print("pricebase: FAILED %s" % e, file=sys.stderr)
            failed.append("pricebase")
    if args.source in ("kaitori", "all"):
        try:
            rows = collect_kaitori_direct(today)
            uniq, stored = store(conn, rows, "kaitori", today)
            print("kaitori: fetched=%d unique=%d stored=%d"
                  % (len(rows), uniq, stored))
        except ClaboBlocked as e:
            uniq, stored = (0, 0)
            if e.rows:
                uniq, stored = store(conn, e.rows, "kaitori", today)
            conn.execute(
                """INSERT OR REPLACE INTO runs
                   (date, source, fetched, stored, note)
                   VALUES (?, 'kaitori', ?, ?, ?)""",
                (today, len(e.rows), stored,
                 "BLOCKED HTTP %d %s at page %d unique=%d"
                 % (e.code, e.reason, e.page, uniq)))
            conn.commit()
            print("kaitori: BLOCKED HTTP %d %s at page %d "
                  "(fetched=%d unique=%d stored=%d)"
                  % (e.code, e.reason, e.page, len(e.rows), uniq, stored),
                  file=sys.stderr)
            failed.append("kaitori")
        except Exception as e:
            print("kaitori: FAILED %s" % e, file=sys.stderr)
            failed.append("kaitori")
    if args.source in ("clabo", "all"):
        try:
            if args.clabo_from_dir:
                rows, box_rows = collect_clabo_from_dir(args.clabo_from_dir)
                note = "from-dir " + args.clabo_from_dir
            else:
                rows, box_rows, cats = collect_clabo_direct(today)
                note = "direct categories=%d" % cats
            uniq, stored = store(conn, rows, "clabo", today)
            print("clabo: fetched=%d unique=%d stored=%d (%s)"
                  % (len(rows), uniq, stored, note))
            b_uniq, b_stored = store_boxes(conn, box_rows, today)
            print("clabo-box: fetched=%d unique=%d stored=%d"
                  % (len(box_rows), b_uniq, b_stored))
        except ClaboBlocked as e:
            # 403等で途中停止。取得済み分だけ保存し、叩き続けない
            uniq, stored = (0, 0)
            if e.rows:
                uniq, stored = store(conn, e.rows, "clabo", today)
            if e.box_rows:
                store_boxes(conn, e.box_rows, today)
            conn.execute(
                """INSERT OR REPLACE INTO runs
                   (date, source, fetched, stored, note)
                   VALUES (?, 'clabo', ?, ?, ?)""",
                (today, len(e.rows), stored,
                 "BLOCKED HTTP %d %s at page %d unique=%d"
                 % (e.code, e.reason, e.page, uniq)))
            conn.commit()
            print("clabo: BLOCKED HTTP %d %s at page %d "
                  "(fetched=%d unique=%d stored=%d)"
                  % (e.code, e.reason, e.page, len(e.rows), uniq, stored),
                  file=sys.stderr)
            failed.append("clabo")
        except Exception as e:
            print("clabo: FAILED %s" % e, file=sys.stderr)
            failed.append("clabo")
    conn.close()
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
