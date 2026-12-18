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
  - furima: Yahoo!フリマ (paypayfleamarket.yahoo.co.jp) の出品中
           価格の統計（平均・中央値・出品数）。対象は公開カードの
           うち現在価格10,000円以上のもの。ラブカ観測所と同方式
           （検索ページ埋め込みJSONの抽出）。既存収集とは独立した
           ステップで、失敗しても他ソースの収集・生成は止まらない。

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

公開セット（生成器の公開フィルタ: 出典をまたいで一度でも価格が
付いたカード全て。2026-12-07 の金額しきい値廃止に合わせた）に
該当するカードと BOX・デッキは、画像を自前配信に切り替える
（selfhost ステップ、ラブカ観測所と同方式）：
動作する画像（公式、カードラボ販売・買取のスタンプ無し最大
バリアント、原画ファイルのうち最大のもの）を取得して JPG 化し
assets/card-img/<slug>.jpg.b64 に保存、image_url を
'/assets/card-img/<slug>.jpg' に差し替える。
非公開カードは価格収集のみ従来どおりで、画像はリモートのまま。

画質（2026-12-07 社長指摘）: カードラボ販売の一覧サムネイル
（160px）や売り切れ時の詳細サムネイル（110px）しか保存されて
おらず、カードページで拡大表示されて潰れていた。供給元が実際に
配信する最大版は、販売の 600px バリアント（在庫時のみ・売り切れ
はスタンプ版しか無い）、買取サイトの 600px バリアント（スタンプ
無し）、公式 PNG（400×558）、原画ファイル直リンク。selfhost は
候補を全部試して最大のものを保存し、既存の自前配信・リモートが
小さい場合も大きい版が取れれば差し替える。
"""
import argparse
import binascii
import datetime
import html as html_mod
import os
import re
import sqlite3
import statistics
import sys
import time
import unicodedata
import urllib.request
import urllib.error
import urllib.parse

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.path.join(BASE, "data", "kansoku.db")
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

PRICEBASE_URL = "https://price-base.com/useful/hololive-kaitorilist2"
CLABO_BASE = "https://www.c-labo-online.jp/product-list/%d/0/normal"
KAITORI_BASE = "https://www.c-labo-kaitori.jp/product-list/%d"
FURIMA_SEARCH = "https://paypayfleamarket.yahoo.co.jp/search/"

# フリマ検索のリクエスト間隔（秒）。取得時間は別にかかるため実効は
# 約10秒/件。4秒間隔だと終盤に429が出た教訓（アイカツ観測所）から
# 6秒以上とし、429時はバックオフして自動リトライする（ラブカと同値）。
FURIMA_INTERVAL = 6.0
FURIMA_BACKOFFS = (60, 180, 420)
# フリマ対象の下限（現在価格）。ラブカ観測所と同基準。
FURIMA_MIN_PRICE = 10000
# 1回の収集で新規クエリを開始する時間予算（秒）。価格降順に処理
# するため、超過時は低価格側から欠ける（日次ジョブ60分枠の安全弁）。
FURIMA_BUDGET_SEC = 2400
# 生成器 (generate_site.mjs) の PUBLIC_RARITIES と一致させること
PUBLIC_RARITIES = {"SEC", "OUR", "UR", "HR", "SR", "OSR"}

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

# 型番パースに失敗して捨てた行の記録（PDCA 2026-12-13、ラブカ
# LL! 表記欠落の横展開）。捨てた行は main() で stderr 警告＋
# runs(source='unparsed') に残し、無言で落とさない。
UNPARSED_CODES = []


def _record_unparsed(item):
    item = str(item).strip()
    if item and item not in UNPARSED_CODES:
        UNPARSED_CODES.append(item)


def _flush_unparsed(conn, today):
    if not UNPARSED_CODES:
        return
    note = "unparsed dropped: " + ",".join(UNPARSED_CODES[:50])
    print("WARNING " + note, file=sys.stderr)
    try:
        conn.execute(
            """INSERT OR REPLACE INTO runs
               (date, source, fetched, stored, note)
               VALUES (?, 'unparsed', ?, 0, ?)""",
            (today, len(UNPARSED_CODES), note))
        conn.commit()
    except Exception:
        pass


def _canonical_prefix(prefix):
    # 表記ゆれ正規化: hsD01 / HBP01 等を hSD01 / hBP01 へ寄せる
    # （2026-12-13 実測: hsD01-012-P が別キーでDBに入っていた）。
    # EXP001 等 h で始まらない接頭辞は大文字化のみ。
    if len(prefix) > 1 and prefix[0] in "hH" and prefix[1].isalpha():
        return "h" + prefix[1:].upper()
    return prefix.upper()



def parse_model(raw):
    """型番 → (正規型番, 接頭辞小文字, 接頭辞原表記)。失敗時 None。"""
    s = unicodedata.normalize("NFKC", raw).strip().replace(" ", "")
    # PRICE BASE のエール表記 hOCG_hY03-009SY（接頭辞＋末尾
    # レアリティ連結）を通常型番 hY03-009 へ寄せる
    # （2026-12-13 実測で SY 6件がこの形式で脱落していた）。
    s = re.sub(r"^hOCG_", "", s, flags=re.I)
    m = MODEL_RE.match(s)
    if not m:
        m2 = re.match(r"^([A-Za-z]+\d+)-(\d+)([A-Za-z]+)$", s)
        if m2 and m2.group(3).upper() in RARITIES:
            prefix, serial = m2.group(1), m2.group(2)
        else:
            return None
    else:
        prefix, serial = m.group(1), m.group(2)
    prefix = _canonical_prefix(prefix)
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
    rarity = (rarity_label or "").strip().upper()
    if not parsed or rarity not in RARITIES:
        _record_unparsed("code=%s rarity=%s" % (raw_code, rarity_label))
        return None
    model, product, prefix = parsed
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
                _record_unparsed(
                    "pricebase no-title/meta pack=%s li=%s"
                    % (pack, re.sub(r"<[^>]+>", " ", li)[:160]))
                continue
            name = html_mod.unescape(
                re.sub(r"<[^>]+>", "", title_m.group(1))).strip()
            meta = html_mod.unescape(
                re.sub(r"<[^>]+>", "", meta_m.group(1))).strip()
            parts = meta.split()
            if len(parts) < 2:
                # 型番なし行（2026-12-13 実測: hBP07節で27件。
                # カード自体はカードラボ側で収録済みでも、買取
                # 価格は落ちるため無言で捨てない）
                _record_unparsed(
                    "pricebase no-code pack=%s name=%s meta=%s"
                    % (pack, name, meta))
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
            _record_unparsed("clabo line: " + line.strip()[:160])
            continue
        m = r.pop("_stock_m")
        r["stock"] = int(m.group(6)) if m.group(6) else 0
        # 在庫0は販売価格として収集しない（PDCA 2026-12-07、社長
        # 指示でダミー値マッチから在庫ベースのルールへ変更）:
        # カードラボは在庫なし商品にダミー価格を付けるが、値自体
        # は変わり得るため値ではなく在庫で判定する。在庫0 のとき
        # は価格なし（None）とし、store 側で「販売なし」への状態
        # 変化として NULL 行を記録する。
        if r["stock"] == 0:
            r["price"] = None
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
            _record_unparsed("kaitori line: " + line.strip()[:160])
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
    """商品画像URLの正規化。現在は何もしない（恒等）。

    かつては売り切れ商品のURLから SOLD OUT スタンプ指定（hex）を
    取り除いていたが、ホロカの画像サーバではスタンプを除いた
    バリアントが実在せず 404 になることを実測で確認した
    （2026-12-06 監査：カードラボURLの約半数がこの理由で死んでいた。
    スタンプ付きの生URL自体は 200 で生きている）。
    そのため生URLをそのまま保持する。自前配信（selfhost）は
    スタンプ付き画像を使わず、ファイル名からスタンプ無し
    バリアントを組み立てて取得する。
    """
    if not url:
        return url
    return url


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
    # 画像はブロック（＝商品）単位でその行にだけ付ける。同一型番に
    # メンバー違い等の別商品がある場合、コード単位で画像を共有すると
    # 別バリアントの画像が混線するため（2026-12-10 凸待ち障害）。
    rows = []
    for block in re.split(r'<li class="list_item_cell', page_html)[1:]:
        text = _block_text(block)
        if "【ホロカ】" not in text:
            continue
        img = extract_image_url(block)
        for r in parse_clabo_text(text):
            # 商品ブロック固有の画像は常に保持する。同一型番・同一
            # レアリティのバリアントでは公式パターン画像が全バリアント
            # 共通になって混線するため、store() がこちらを優先する。
            if img:
                r["_product_image_url"] = img
            if img and not r.get("image_url"):
                r["image_url"] = img
            rows.append(r)
    return rows


def parse_kaitori_html(page_html):
    # 買取側も販売側と同じEC基盤で、ブロック構造は同一。
    # 買取側の画像は cards.image_url に載せない（価格のみ取り込む。
    # ラブカで買取画像が販売画像を上書きして固定されるバグがあった）。
    rows = []
    for block in re.split(r'<li class="list_item_cell', page_html)[1:]:
        text = _block_text(block)
        if "【ホロカ】" not in text:
            continue
        img = extract_image_url(block)
        for r in parse_kaitori_text(text):
            # 通常は画像に使わない。バリアント分離時のみ、商品ブロック
            # 固有画像として store() が使う（公式共通画像の混線回避）。
            if img:
                r["_product_image_url"] = img
            rows.append(r)
    return rows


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
    売り切れ等で価格が「会員販売価格」となり公開価格が表示されない
    商品は、価格 None（未公表）のまま商品自体を登録する（2026-12-06
    監査で判明: 第1弾・第2弾・第5弾・サマー・ホログラムの4BOXが
    この形式のため未登録になっていた。価格が付いたら通常どおり
    価格行が記録される）。価格表示も会員販売価格表示も無い商品は
    記録しない。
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
            _record_unparsed("box no-product-id: " + raw_name[:120])
            continue
        text = re.sub(r"<[^>]+>", " ", block)
        text = re.sub(r"\s+", " ", html_mod.unescape(text)).strip()
        price_m = re.search(r"([\d,]+)\s?円\s*\(税込\)", text)
        if price_m:
            price = int(price_m.group(1).replace(",", ""))
        elif "会員販売価格" in text:
            price = None  # 公開価格なし（会員限定表示）。商品は登録する
        else:
            _record_unparsed("box no-price: " + raw_name[:120])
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
            "price": price,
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
CREATE TABLE IF NOT EXISTS furima_stats (
  code TEXT NOT NULL,
  date TEXT NOT NULL,
  mean INTEGER,
  median INTEGER,
  count INTEGER NOT NULL,
  PRIMARY KEY (code, date)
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
    """既存DBへの image_url 列追加＋型番大小ゆれキーの正規化。"""
    for table in ("cards", "boxes"):
        cols = [r[1] for r in conn.execute(
            "PRAGMA table_info(%s)" % table)]
        if cols and "image_url" not in cols:
            conn.execute(
                "ALTER TABLE %s ADD COLUMN image_url TEXT" % table)
    # バリアント接尾辞 _P2 等（大文字）で入った行を _p2 へ統合する
    # （2026-12-18 重複表示バグ: 下の大小ゆれ正規化が parts[2] 全体を
    # upper() して _p2→_P2 に変え、store() が既存と認識できず _p2 を
    # 再登録し、同一URLの重複が296組できた。価格・フリマ統計は
    # _p 側へ寄せてから _P 側カードを消す）。
    try:
        upper_rows = conn.execute(
            "SELECT code FROM cards WHERE code GLOB '*_P[0-9]*'").fetchall()
    except Exception:
        upper_rows = []
    for (code,) in upper_rows:
        m = re.search(r"_P(\d+)$", code)
        if not m:
            continue
        lower_code = code[:m.start()] + "_p" + m.group(1)
        for table in ("prices", "furima_stats"):
            try:
                conn.execute(
                    "UPDATE OR IGNORE %s SET code = ? WHERE code = ?"
                    % table, (lower_code, code))
                conn.execute(
                    "DELETE FROM %s WHERE code = ?" % table, (code,))
            except Exception:
                pass
        exists_lower = conn.execute(
            "SELECT 1 FROM cards WHERE code = ?",
            (lower_code,)).fetchone()
        if exists_lower:
            # first_seen は古い方、last_seen は新しい方、画像は
            # _p 側が無ければ _P 側のものを残す。
            conn.execute(
                """UPDATE cards SET
                     first_seen = MIN(first_seen,
                       (SELECT first_seen FROM cards WHERE code = ?)),
                     last_seen = MAX(last_seen,
                       (SELECT last_seen FROM cards WHERE code = ?)),
                     image_url = CASE
                       WHEN image_url LIKE '/assets/%' THEN image_url
                       WHEN (SELECT image_url FROM cards WHERE code = ?)
                            LIKE '/assets/%'
                         THEN (SELECT image_url FROM cards WHERE code = ?)
                       ELSE COALESCE(image_url,
                         (SELECT image_url FROM cards WHERE code = ?))
                       END
                   WHERE code = ?""",
                (code, code, code, code, code, lower_code))
            conn.execute("DELETE FROM cards WHERE code = ?", (code,))
        else:
            conn.execute(
                "UPDATE cards SET code = ? WHERE code = ?",
                (lower_code, code))
        print("migrate: merged variant suffix %s -> %s"
              % (code, lower_code), file=sys.stderr)
    conn.commit()
    # hsD01-012-P のような大小ゆれで入った既存行を正規キーへ
    # 寄せる（正規キーが既にある場合は衝突回避で触らない）。
    # バリアント接尾辞 _p2 等は小文字のまま保持する（upper() すると
    # _P2 になり上記の重複バグを再発させる）。
    try:
        rows = conn.execute(
            "SELECT code, series FROM cards").fetchall()
    except Exception:
        rows = []
    existing = {r[0] for r in rows}
    for code, series in rows:
        parts = code.rsplit("-", 2)
        if len(parts) != 3:
            continue
        parsed = parse_model(parts[0] + "-" + parts[1])
        if not parsed:
            continue
        model, _product, prefix = parsed
        suffix_m = re.search(r"(_[pP]\d+)$", parts[2])
        rarity_part = parts[2][:suffix_m.start()] if suffix_m else parts[2]
        suffix = ("_p" + suffix_m.group(1)[2:]) if suffix_m else ""
        new_code = model + "-" + rarity_part.upper() + suffix
        if new_code == code or new_code in existing:
            continue
        for table in ("cards", "prices", "furima_stats"):
            try:
                conn.execute(
                    "UPDATE OR IGNORE %s SET code = ? WHERE code = ?"
                    % table, (new_code, code))
            except Exception:
                pass
        conn.execute(
            "UPDATE cards SET series = ? WHERE code = ?",
            (prefix, new_code))
        existing.discard(code)
        existing.add(new_code)
        print("migrate: canonicalized %s -> %s" % (code, new_code),
              file=sys.stderr)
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


def _variant_key(name):
    """バリアント名の表記ゆれ吸収キー（店舗間で イラスト：/illust: 等が
    違うだけの同一バリアントを同一視するため、比較専用）。"""
    s = (name or "").lower().replace("イラスト", "illust")
    s = s.replace("〔", "(").replace("〕", ")").replace("（", "(").replace("）", ")")
    for ch in "：: 　":
        s = s.replace(ch, "")
    return s


def _base_code(code):
    """バリアント接尾辞 _p2 等を除いた型番+レアリティ。"""
    return re.sub(r"_[pP]\d+$", "", code or "")


def _is_plain_name(name):
    return not any(ch in (name or "") for ch in "〔(（")


def store(conn, rows, source, today):
    # 同一型番・同一レアリティにイラスト違い等の別商品（バリアント）が
    # ある場合、型番+レアリティだけで潰すと名前・価格・画像・収録弾が
    # 混線し、片方のバリアントが消える（2026-12-17 博衣こより
    # hBP04-012-SR: 北田藻/ももこ(EB)/Hellarts(PR) の3種が1件に潰れ、
    # EB一覧からももこ版が消えた）。バリアント（商品名）ごとに分け、
    # 2件目以降は code に _p2/_p3… の仕様マーカーを付けて別カード
    # として持つ。衝突は無言で上書きせず、stderr警告＋runs.noteに残す。
    variants = {}
    for r in rows:
        key = (_base_code(r["code"]), _variant_key(r["name"]))
        cur = variants.get(key)
        if cur is None:
            variants[key] = dict(r)
        else:
            def score(x):
                return (x["price"] is not None, (x["stock"] or 0) > 0)
            if score(r) > score(cur):
                keep = {k: cur[k] for k in
                        ("image_url", "_product_image_url") if cur.get(k)}
                variants[key] = dict(r, **{k: v for k, v in keep.items()
                                           if not r.get(k)})
            else:
                for k in ("image_url", "_product_image_url"):
                    if not cur.get(k) and r.get(k):
                        cur[k] = r[k]
    by_base = {}
    for (base, _vk), r in variants.items():
        by_base.setdefault(base, []).append(r)
    by_code = {}
    collisions = []
    for base, vs in sorted(by_base.items()):
        existing = [(c, n) for c, n in conn.execute(
            "SELECT code, name FROM cards WHERE code = ? "
            "OR code LIKE ? ESCAPE '\\'",
            (base, base + r"\_p%")).fetchall()
            if _base_code(c) == base]
        existing_by_key = {_variant_key(n): (c, n) for c, n in existing}
        used = {c for c, _n in existing}
        suffixes = [int(m.group(1)) for c, _n in existing
                    for m in [re.search(r"_[pP](\d+)$", c)] if m]
        next_suffix = max(suffixes + [1]) + 1
        multi = len(vs) > 1 or len(existing) > 1
        if len(vs) > 1:
            collisions.append("%s:%s" % (
                base, "|".join(sorted(v["name"] for v in vs))))
        for v in sorted(vs, key=lambda x: _variant_key(x["name"])):
            vk = _variant_key(v["name"])
            keep_identity = False
            if vk in existing_by_key:
                assigned = existing_by_key[vk][0]
            elif (source == "pricebase" and _is_plain_name(v["name"])
                    and existing):
                # PRICE BASEはイラスト表記なしの名前だけのため、既存
                # バリアントのどれか特定できない。代表（接尾辞なし）
                # へ価格だけ記録し、名前・収録弾・画像は上書きしない。
                assigned = base if base in used else sorted(used)[0]
                keep_identity = True
                if len(existing) > 1 or len(vs) > 1:
                    collisions.append("%s:ambiguous-plain:%s"
                                      % (base, v["name"]))
            elif not existing and base not in used:
                assigned = base
            else:
                assigned = "%s_p%d" % (base, next_suffix)
                next_suffix += 1
                if existing and len(vs) == 1:
                    collisions.append("%s:existing=%s|incoming=%s" % (
                        base, "|".join(n for _c, n in existing),
                        v["name"]))
            used.add(assigned)
            r = dict(v)
            r["code"] = assigned
            if keep_identity:
                ex_name = dict(existing).get(assigned, r["name"])
                r["name"] = ex_name
                r["pack"] = ""
                r["image_url"] = None
            elif multi or assigned != base:
                # 公式パターン画像は全バリアント共通で混線するため使わず、
                # 商品ブロック固有画像だけを使う。無ければ画像なしに倒す
                # （他バリアントの画像で埋めない）。
                r["image_url"] = r.get("_product_image_url")
            by_code[assigned] = r
    for c in collisions:
        print("WARNING: %s variant collision %s" % (source, c),
              file=sys.stderr)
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
                   WHEN cards.image_url LIKE '%hololive-official-cardgame%'
                     AND excluded.image_url LIKE '%c-labo%'
                     THEN excluded.image_url
                   ELSE COALESCE(cards.image_url, excluded.image_url)
                 END""",
            (r["code"], r["name"], r["rarity"], r["series"], r["product"],
             r["pack"], today, today, r.get("image_url")))
        if r["price"] is None and source != "clabo":
            continue
        # clabo は価格 None（在庫0＝販売なし）も状態変化として記録
        # する。前回と (価格, 在庫) が同一なら下の比較でスキップ。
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
         runs_note(conn, source, today, len(rows), len(by_code))
         + ((" variant_collisions=%d %s" % (
             len(collisions), ";".join(collisions)[:800]))
            if collisions else "")))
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


# ---------- 画像の自前配信 (selfhost) ----------
# ラブカ観測所と同方式：公開ページに載るカード・BOXの画像は
# リポジトリ同梱 (assets/card-img/<slug>.jpg.b64) に切り替え、
# 生成器が dist/assets/card-img/ へ復元して自前配信する。
# image_url が '/assets/%' のものは store() 側でも絶対に上書きしない。

CARD_IMG_DIR = os.path.join(BASE, "assets", "card-img")


def image_slug(code):
    return re.sub(r"[^a-z0-9-]", "_", code.lower())


def public_card_codes(conn):
    """生成器の公開フィルタを DB から再現し、公開カードの code
    集合を返す。生成器 (generate_site.mjs) の現行ルールは
    「出典 (clabo/pricebase/kaitori) をまたいで一度でも価格が
    付いたカードは全て公開」（2026-12-07 金額しきい値廃止）。"""
    out = set()
    for (code,) in conn.execute(
            "SELECT DISTINCT code FROM prices WHERE price IS NOT NULL"):
        out.add(code)
    return out


def official_candidate_url(series, model, rarity):
    """公式カードリスト画像の候補URL。official_image_url() と違い
    HR/P や接頭辞の制限を外して組み立てる（実在は取得時の 200 で
    判定する）。"""
    if not series or not model or not rarity:
        return None
    return ("https://hololive-official-cardgame.com/wp-content/images/"
            "cardlist/%s/%s_%s.png" % (series, model, rarity))


def clabo_variant_urls(name):
    """カードラボ画像のファイル名（hex先頭要素 "product/..."）から、
    SOLD OUT スタンプ無しバリアント候補を組み立てる。

    画像サーバは店舗が実際に描画したバリアントしか返さないため、
    実在確認済みの3形式を大きい順に試す：
      600px/fit_height（商品詳細ページの主画像・在庫時のみ）
      160px/f（一覧の data-src 形式・在庫時のみ）
      110px/fit_height（商品詳細ページのサムネイル・売り切れでも有）
    スタンプ付きバリアントは表示に使わないので候補に入れない。
    """
    if not name:
        return []

    def build(size, fit):
        raw = "%s\x00%s\x00\x00t\x00%s" % (name, size, fit)
        return ("https://www.c-labo-online.jp/data/c-labo/_/"
                + binascii.hexlify(raw.encode()).decode() + ".jpg")

    return [build("600", "fit_height"), build("160", "f"),
            build("110", "fit_height")]


def kaitori_variant_urls(name):
    """カードラボ買取サイト (c-labo-kaitori.jp) の同一ファイル名に
    対するスタンプ無しバリアント候補。買取側は「募集中」のため
    SOLD OUT スタンプが無く、売り切れで販売側のクリーン 600px が
    存在しないカードでも 600px が取得できる（2026-12-07 実測:
    hOCG_059.png = 418×600。販売側は同名のクリーン版が 110px のみ）。
    画像サーバのパスは販売側と違い /data/c-labo-kaitori/_/ 。
    """
    if not name:
        return []

    def build(size, fit):
        raw = "%s\x00%s\x00\x00t\x00%s" % (name, size, fit)
        return ("https://www.c-labo-kaitori.jp/data/c-labo-kaitori/_/"
                + binascii.hexlify(raw.encode()).decode() + ".jpg")

    return [build("600", "fit_height"), build("240", "fit_height")]


def direct_image_url(name):
    """カードラボ販売の原画ファイル直リンク。アップロードされた
    原画そのもの（例: 400×559 PNG）。ファイルによっては買取側の
    600px レンダリングより小さいこともあるため、候補の1つとして
    実サイズで比較する。"""
    if not name:
        return None
    return "https://www.c-labo-online.jp/data/c-labo/" + name


def fetch_bytes(url):
    """curl でバイナリ取得し (HTTPステータス, バイト列) を返す。
    通信自体の失敗は (0, b"")。"""
    import subprocess
    try:
        proc = subprocess.run(
            ["curl", "-s", "--max-time", "60", "-A", "Mozilla/5.0",
             "-w", "\n%{http_code}", url],
            capture_output=True, timeout=90)
    except Exception:
        return 0, b""
    body, _, code = proc.stdout.rpartition(b"\n")
    try:
        status = int(code.strip())
    except ValueError:
        return 0, b""
    return status, body


# GitHub連携の1ファイル上限（実測 116,911 bytes）。b64 がこれを
# 超える画像は品質・サイズを落として収める（push 不能になるため）。
B64_LIMIT = 87000


def _encode_jpg_b64(im, quality):
    import base64
    import io
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=quality)
    return base64.encodebytes(buf.getvalue())


def _save_selfhost(code, data):
    """画像バイト列を JPG 化して assets/card-img/<slug>.jpg.b64 に
    保存し、自前配信パスを返す。Pillow が無い環境では None。"""
    import io
    from PIL import Image
    im = Image.open(io.BytesIO(data))
    im.load()
    if im.width < 50 or im.height < 50:
        raise ValueError("image too small: %sx%s" % (im.width, im.height))
    if im.mode != "RGB":
        im = im.convert("RGB")
    # 供給元の最大版でも長辺 1000px を上限とする（現行の供給元は
    # 最大でも 600px のため通常は発動しない安全弁）。
    if max(im.size) > 1000:
        r = 1000 / max(im.size)
        im = im.resize((int(im.width * r), int(im.height * r)),
                       Image.LANCZOS)
    b64 = _encode_jpg_b64(im, 85)
    if len(b64) > B64_LIMIT:
        for q in (80, 74, 68, 62):
            b64 = _encode_jpg_b64(im, q)
            if len(b64) <= B64_LIMIT:
                break
    if len(b64) > B64_LIMIT:
        w, h = im.size
        for scale in (0.9, 0.8, 0.7, 0.6, 0.5):
            small = im.resize((int(w * scale), int(h * scale)),
                              Image.LANCZOS)
            b64 = _encode_jpg_b64(small, 66)
            if len(b64) <= B64_LIMIT:
                break
    os.makedirs(CARD_IMG_DIR, exist_ok=True)
    path = os.path.join(CARD_IMG_DIR, image_slug(code) + ".jpg.b64")
    with open(path, "wb") as f:
        f.write(b64)
    return "/assets/card-img/%s.jpg" % image_slug(code)


def _selfhost_file_size(code):
    """保存済みの自前配信画像の (幅, 高さ)。読めなければ None。
    格上げ判定（現在の表示サイズとの比較）に使う。"""
    import base64
    import io
    from PIL import Image
    path = os.path.join(CARD_IMG_DIR, image_slug(code) + ".jpg.b64")
    try:
        with open(path, "rb") as f:
            data = base64.b64decode(f.read())
        im = Image.open(io.BytesIO(data))
        return im.size
    except Exception:
        return None


def _fetch_working(candidates):
    """候補URLを順に取得し、最初に 200 で画像として開けたものの
    (URL, バイト列) を返す。全滅時は (None, saw_status) 。
    saw_status は「1件でもHTTP応答があったか」（通信全滅と
    実在しないケースを区別し、前者では NULL 化しないため）。"""
    saw_status = False
    for url in candidates:
        if not url:
            continue
        status, data = fetch_bytes(url)
        if status:
            saw_status = True
        if status != 200 or not data:
            continue
        try:
            import io
            from PIL import Image
            im = Image.open(io.BytesIO(data))
            im.load()
            if im.width < 50 or im.height < 50:
                continue
        except Exception:
            continue
        return url, data, saw_status
    return None, None, saw_status


def _fetch_largest(candidates):
    """候補URLを順に取得し、最も大きい（ピクセル数が最大の）画像の
    (URL, バイト列, (幅, 高さ)) を返す。長辺 600px（供給元の最大
    レンダリング）に達したら即終了する。全滅時は (None, None, None)
    と、HTTP応答が1件でもあったかを saw_status で返す。
    画像CDNへの配慮として各取得の間に短い間隔を空ける。"""
    best = (None, None, None)
    best_px = 0
    saw_status = False
    for url in candidates:
        if not url:
            continue
        status, data = fetch_bytes(url)
        if status:
            saw_status = True
        if status != 200 or not data:
            time.sleep(0.3)
            continue
        try:
            import io
            from PIL import Image
            im = Image.open(io.BytesIO(data))
            im.load()
            size = im.size
        except Exception:
            time.sleep(0.3)
            continue
        if size[0] < 50 or size[1] < 50:
            time.sleep(0.3)
            continue
        if size[0] * size[1] > best_px:
            best = (url, data, size)
            best_px = size[0] * size[1]
            if max(size) >= 600:
                break
        time.sleep(0.3)
    return best[0], best[1], best[2], saw_status


def _url_status(url):
    """URL の HTTP ステータスを返す。接続自体に失敗したら None
    （一時的な障害とみなし、そのカードには触らない判断に使う）。"""
    import subprocess
    out = subprocess.run(
        ["curl", "-sI", "-A", "Mozilla/5.0", "--max-time", "25",
         "-o", "/dev/null", "-w", "%{http_code}", url],
        capture_output=True, text=True).stdout.strip()
    return int(out) if out.isdigit() and out != "000" else None


def selfhost_images(conn, today):
    """公開カードと全BOXの画像を自前配信へ切り替える。

    対象は公開カード（生成器の現行ルール＝一度でも価格が付いた
    カード）と全BOX。公式リモートが生きているカードは供給元の
    最大版（400×558）なので触らない。それ以外は候補（公式 →
    カードラボ買取600 → 販売600 → 原画直リンク → 販売160 →
    買取240 → 販売110）を全部試し、最大のものを保存する。

    2026-12-07 の画質修正で「格上げ」を追加した: 既に自前配信でも
    長辺400px未満のものと、カードラボの一覧サムネイル（160px）を
    表示しているものは、より大きい版が取得できれば差し替える
    （差し替え先が無い場合は現状維持で、NULL化はしない）。
    画像が NULL のものとリモートが死んでいるものは従来どおりで、
    どの供給元からも取得できなければ NULL にして NO IMAGE
    プレースホルダ表示に倒す（壊れた画像や他店の SOLD OUT
    スタンプ画像を表示しないため）。
    Pillow が無い環境（GitHub Actions 等）では何もせずスキップする。
    """
    try:
        from PIL import Image  # noqa: F401
    except ImportError:
        print("selfhost: Pillow not available, skipped", file=sys.stderr)
        return 0, 0
    targets = public_card_codes(conn)
    stats = {"official": 0, "clabo": 0, "null": 0, "kept": 0,
             "alive": 0, "error": 0, "upgraded": 0}
    done = 0

    def remote_alive(cur_url):
        """リモートURLが正常なら True（触らない）、死んでいれば
        False、判定不能（接続失敗）なら None を返す。"""
        if not cur_url or not cur_url.startswith("http"):
            return False
        st = _url_status(cur_url)
        if st is None:
            return None
        return st == 200

    def best_image(code, rarity, series, cur_url, table):
        """候補を全部試し、最大の画像の (URL, バイト列, (幅, 高さ),
        HTTP応答を見たか) を返す。"""
        model = code.rsplit("-", 1)[0] if table == "cards" else None
        name = None
        if cur_url and "c-labo" in cur_url:
            name = decoded_image_name(cur_url)
        if not name and table == "cards" and model and rarity:
            name = "product/%s_%s.png" % (model, rarity)
        candidates = []
        if cur_url and "hololive-official" in cur_url:
            candidates.append(cur_url)
        official = official_candidate_url(series, model, rarity) \
            if table == "cards" else None
        if official and official not in candidates:
            candidates.append(official)
        if table == "cards" and rarity == "P" and model:
            # Pレアリティの公式画像は cardlist/hPR/ フォルダにもある
            # （2026-12-09 発見。従来は <弾> フォルダしか見ておらず、
            # hBP01-004-P 等で「公式に無い」と誤判定していた）。
            hpr = ("https://hololive-official-cardgame.com/wp-content/"
                   "images/cardlist/hPR/%s_P.png" % model)
            if hpr not in candidates:
                candidates.append(hpr)
        kv = kaitori_variant_urls(name) if table == "cards" else []
        cv = clabo_variant_urls(name)
        ordered = []
        if kv:
            ordered.append(kv[0])           # 買取 600（スタンプ無し）
        if cv:
            ordered.append(cv[0])           # 販売 600（在庫時のみ）
        d = direct_image_url(name)
        if d:
            ordered.append(d)               # 原画直リンク
        if len(cv) > 1:
            ordered.append(cv[1])           # 販売 160（一覧）
        if len(kv) > 1:
            ordered.append(kv[1])           # 買取 240
        if len(cv) > 2:
            ordered.append(cv[2])           # 販売 110（売り切れ時）
        candidates += [u for u in ordered if u not in candidates]
        return _fetch_largest(candidates)

    def save(code, url, data, table):
        try:
            new_path = _save_selfhost(code, data)
        except Exception as e:
            print("selfhost: save failed %s (%s)" % (code, e),
                  file=sys.stderr)
            stats["error"] += 1
            return False
        conn.execute(
            "UPDATE %s SET image_url = ? WHERE code = ?" % table,
            (new_path, code))
        stats["official" if "hololive-official" in url
              else "clabo"] += 1
        return True

    def process_dead(code, rarity, series, cur_url, table):
        """画像が無い／死んでいるものの付け替え。全滅なら NULL化。"""
        url, data, size, saw = best_image(
            code, rarity, series, cur_url, table)
        if url is not None:
            save(code, url, data, table)
        elif saw:
            conn.execute(
                "UPDATE %s SET image_url = NULL WHERE code = ?" % table,
                (code,))
            stats["null"] += 1
        else:
            stats["error"] += 1

    def process_upgrade(code, rarity, series, cur_url, table, cur_long):
        """小さい画像の格上げ。大きい版が無ければ現状維持。"""
        url, data, size, saw = best_image(
            code, rarity, series, cur_url, table)
        if url is not None and max(size) > cur_long:
            if save(code, url, data, table):
                stats["upgraded"] += 1
        else:
            stats["kept"] += 1

    rows = conn.execute(
        "SELECT code, rarity, series, image_url FROM cards").fetchall()
    for code, rarity, series, url in rows:
        if code not in targets:
            continue
        if url and url.startswith("/assets/"):
            size = _selfhost_file_size(code)
            if size is not None:
                if max(size) >= 400:
                    stats["kept"] += 1
                    continue
                process_upgrade(code, rarity, series, url, "cards",
                                max(size))
                done += 1
                if done % 25 == 0:
                    conn.commit()
                continue
        if url and "c-labo" in url:
            # 一覧サムネイル（/_/=160px）を表示中なら格上げを試す。
            # 原画直リンクは供給元最大なので触らない。
            if "/_/" in url:
                process_upgrade(code, rarity, series, url, "cards", 160)
                done += 1
                if done % 25 == 0:
                    conn.commit()
            else:
                stats["kept"] += 1
            continue
        alive = remote_alive(url)
        if alive:
            stats["alive"] += 1
            continue
        if alive is None:
            stats["error"] += 1
            continue
        process_dead(code, rarity, series, url, "cards")
        done += 1
        if done % 25 == 0:
            conn.commit()
    for code, url in conn.execute(
            "SELECT code, image_url FROM boxes").fetchall():
        if url and url.startswith("/assets/"):
            size = _selfhost_file_size(code)
            if size is not None:
                if max(size) >= 400:
                    stats["kept"] += 1
                    continue
                process_upgrade(code, None, None, url, "boxes",
                                max(size))
                done += 1
                continue
        if url and "c-labo" in url and "/_/" in url:
            process_upgrade(code, None, None, url, "boxes", 160)
            done += 1
            continue
        alive = remote_alive(url)
        if alive:
            stats["alive"] += 1
            continue
        if alive is None:
            stats["error"] += 1
            continue
        process_dead(code, None, None, url, "boxes")
        done += 1
    conn.commit()
    converted = stats["official"] + stats["clabo"]
    conn.execute(
        """INSERT INTO runs (date, source, fetched, stored, note)
           VALUES (?, 'selfhost', ?, ?, ?)
           ON CONFLICT(date, source) DO UPDATE SET
             fetched = excluded.fetched,
             stored = excluded.stored, note = excluded.note""",
        (today, done, converted,
         "official=%d clabo=%d null=%d kept=%d upgraded=%d error=%d"
         % (stats["official"], stats["clabo"], stats["null"],
            stats["kept"], stats["upgraded"], stats["error"])))
    conn.commit()
    print("selfhost: targets=%d official=%d clabo=%d null=%d kept=%d "
          "upgraded=%d error=%d" % (done, stats["official"],
                                    stats["clabo"], stats["null"],
                                    stats["kept"], stats["upgraded"],
                                    stats["error"]))
    return done, converted


# ---------- Yahoo!フリマ ----------
def furima_search(keyword, state):
    """検索1ページ目（最大100件）の出品 [(id, title, price)]。

    検索結果ページのHTMLに検索APIレスポンスJSONが埋め込まれて
    いるため、それを抽出する（アイカツ観測所で実証済みの方式）。
    ヒット0件は HTTP 404 で返るため、出品なしとして [] を返す。
    429 はバックオフ (60→180→420秒) で最大3回リトライし、
    それでも駄目なら例外を送出する（呼び出し側でそのクエリを
    失敗として記録し、収集自体は継続する）。
    """
    url = FURIMA_SEARCH + urllib.parse.quote(keyword)
    attempt = 0
    while True:
        req = urllib.request.Request(url, headers={
            "User-Agent": UA, "Accept-Language": "ja"})
        try:
            with urllib.request.urlopen(req, timeout=40) as r:
                h = r.read().decode("utf-8", errors="ignore")
            break
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return []
            if e.code == 429 and attempt < len(FURIMA_BACKOFFS):
                wait = FURIMA_BACKOFFS[attempt]
                attempt += 1
                state["rate_limited"] += 1
                print("furima: 429 for %r, backoff %ds (retry %d/%d)"
                      % (keyword, wait, attempt, len(FURIMA_BACKOFFS)),
                      file=sys.stderr, flush=True)
                time.sleep(wait)
                continue
            raise
    items = {}
    for im in re.finditer(
            r'\{"id":"(z\d+)","title":"((?:[^"\\]|\\.)*)","price":(\d+)', h):
        title = im.group(2)
        if "\\u" in title:
            title = title.encode().decode("unicode_escape", errors="ignore")
        items[im.group(1)] = (title, int(im.group(3)))
    return [(i, t, p) for i, (t, p) in items.items()]


def furima_search_name(name):
    """フリマ検索・照合用のカード名。末尾の注記（〔…〕／（…）／
    (...)）と空白を除く:
    「兎田ぺこら(イラスト違いOUR仕様)」→「兎田ぺこら」、
    「白銀ノエル〔SR仕様〕」→「白銀ノエル」。
    """
    name = re.sub(r"[〔（(][^〕）)]*[〕）)]\s*$", "", name)
    return re.sub(r"\s+", "", name)


def furima_query(card):
    """検索クエリは「カード名 型番」（例: 風真いろは hbp06-003）。

    型番は「弾-番号」まで（レアリティ違いは同定側で分離する）。
    """
    parts = card["code"].split("-")
    frag = (parts[0] + "-" + parts[1]).lower() if len(parts) >= 2 else ""
    return (furima_search_name(card["name"]) + " " + frag).strip()


def _furima_norm(s):
    """型番照合用の正規化: NFKC＋大文字化し、空白・ハイフンを除く。
    日本語文字は区切りとして残る。"""
    s = unicodedata.normalize("NFKC", s or "").upper()
    return re.sub(r"[\s\-‐]+", "", s)


_ALNUM_PLUS = set("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+")


def _furima_contains(text_norm, pat_norm):
    """正規化済みタイトルに正規化済み型番パターンが含まれ、直後が
    英数字・「+」でないこと（SEC と OSR のようなレアリティの
    前方一致を別カードと誤認しないため）。"""
    i = text_norm.find(pat_norm)
    while i != -1:
        after = text_norm[i + len(pat_norm): i + len(pat_norm) + 1]
        if after not in _ALNUM_PLUS:
            return True
        i = text_norm.find(pat_norm, i + 1)
    return False


FURIMA_SET_WORDS = ("セット", "一式", "コンプリート", "まとめ売り", "まとめ")


def furima_stats_for(items, card):
    """検索結果から対象カードの出品を同定し、統計を返す。

    ホロカの型番は「hBP06-003-SEC」（弾-番号-レアリティ）。
    同定は2段:
    - 強: タイトルに型番フル表記（「h」込み。大文字小文字・記号は
      正規化で吸収）が含まれる
    - 弱: タイトルに「h」を除いた型番＋レアリティとカード名が
      含まれる（出品者が接頭辞「h」を省略する表記向け）
    セット売りと PSA 等の鑑定品は相場が別物なので除外する。
    戻り値: (mean, median, count) / 出品なしは None。
    """
    full = _furima_norm(card["code"])
    parts = card["code"].split("-")
    weak = None
    if card["rarity"] and len(parts) >= 3:
        series = re.sub(r"^h", "", parts[0], flags=re.IGNORECASE)
        weak = _furima_norm(series + parts[1] + card["rarity"])
    name_norm = _furima_norm(furima_search_name(card["name"]))
    sel = []
    for _id, title, price in items:
        t = unicodedata.normalize("NFKC", title)
        if any(w in t for w in FURIMA_SET_WORDS):
            continue
        if "PSA" in t.upper():
            continue
        tn = _furima_norm(title)
        if _furima_contains(tn, full):
            sel.append(price)
        elif weak and _furima_contains(tn, weak) and name_norm in tn:
            sel.append(price)
    if not sel:
        return None
    return (round(statistics.mean(sel)), int(statistics.median(sel)),
            len(sel))


def store_furima_stat(conn, code, today, mean, median, count):
    """フリマ統計を「変わった日だけ記録」。記録したら True。"""
    prev = conn.execute(
        """SELECT mean, median, count FROM furima_stats
           WHERE code = ? ORDER BY date DESC LIMIT 1""",
        (code,)).fetchone()
    if prev and tuple(prev) == (mean, median, count):
        return False
    conn.execute(
        """INSERT OR REPLACE INTO furima_stats
           (code, date, mean, median, count) VALUES (?, ?, ?, ?, ?)""",
        (code, today, mean, median, count))
    return True


def furima_targets(conn):
    """フリマ収集の対象カードを現在価格の降順で返す。

    対象は生成器の公開対象（PUBLIC_RARITIES ∪ 現在価格5,000円
    以上）のうち、現在価格（販売価格優先、無ければ買取目安）が
    FURIMA_MIN_PRICE 以上のもの。ラブカ観測所と同基準。
    """
    latest = {}
    for code, source, price in conn.execute(
            "SELECT code, source, price FROM prices "
            "ORDER BY code, source, date"):
        latest[(code, source)] = price
    cur = conn.execute("SELECT * FROM cards")
    cols = [d[0] for d in cur.description]
    out = []
    for row in cur.fetchall():
        c = dict(zip(cols, row))
        price = latest.get((c["code"], "clabo"))
        if price is None:
            price = latest.get((c["code"], "pricebase"))
        price = price or 0
        if (c["rarity"] in PUBLIC_RARITIES or price >= 5000) \
                and price >= FURIMA_MIN_PRICE:
            c["_cur"] = price
            out.append(c)
    out.sort(key=lambda c: -c["_cur"])
    return out


def collect_furima(today, conn, limit=None, interval=FURIMA_INTERVAL,
                   budget=FURIMA_BUDGET_SEC):
    """対象カードについて Yahoo!フリマを検索し相場統計を記録する。

    同一クエリ（同名・同型番でレアリティ違い）は1リクエストに
    まとめ、レアリティは照合側で分離する。クエリ失敗時はその
    カードの統計を更新しない（前回値を保持。「出品なし」の誤記録
    を防ぐ）。budget 秒を超えたら新規クエリを開始しない。
    """
    targets = furima_targets(conn)
    groups = {}
    for c in targets:
        groups.setdefault(furima_query(c), []).append(c)
    queries = sorted(groups, key=lambda q: -groups[q][0]["_cur"])
    if limit:
        queries = queries[:limit]
    # 同日再実行時のレジューム: 今日ぶんの統計が全カードそろって
    # いるクエリは再検索しない（クエリ単位でコミットしているため、
    # 途中終了しても続きから再開できる）。
    done_today = {r[0] for r in conn.execute(
        "SELECT code FROM furima_stats WHERE date = ?", (today,))}
    resumed = 0
    if done_today:
        kept = []
        for q in queries:
            if all(c["code"] in done_today for c in groups[q]):
                resumed += 1
            else:
                kept.append(q)
        queries = kept
    print("furima: %d cards -> %d unique queries (interval %.1fs, "
          "budget %ds, resumed %d)"
          % (len(targets), len(queries) + resumed, interval, budget,
             resumed), flush=True)
    state = {"rate_limited": 0}
    stored = 0
    with_price = 0
    errors = 0
    done = 0
    started = time.time()
    for i, q in enumerate(queries):
        if i > 0 and time.time() - started > budget:
            print("furima: budget %ds exceeded, stop at %d/%d queries"
                  % (budget, i, len(queries)), flush=True)
            break
        try:
            items = furima_search(q, state)
        except Exception as e:
            print("furima: query %r FAILED %s" % (q, e), file=sys.stderr,
                  flush=True)
            errors += 1
            items = None
        if items is not None:
            for c in groups[q]:
                st = furima_stats_for(items, c)
                if st is None:
                    mean = median = None
                    count = 0
                else:
                    mean, median, count = st
                    with_price += 1
                if store_furima_stat(conn, c["code"], today,
                                     mean, median, count):
                    stored += 1
            conn.commit()
        done = i + 1
        if done % 25 == 0:
            print("furima: %d/%d queries done (with_price=%d stored=%d "
                  "errors=%d 429s=%d)"
                  % (done, len(queries), with_price, stored, errors,
                     state["rate_limited"]), flush=True)
        if i + 1 < len(queries):
            time.sleep(interval)
    note = ("cards=%d with_price=%d errors=%d rate_limited=%d "
            "interval=%.1fs done=%d/%d resumed=%d"
            % (len(targets), with_price, errors, state["rate_limited"],
               interval, done, len(queries), resumed))
    conn.execute(
        """INSERT INTO runs (date, source, fetched, stored, note)
           VALUES (?, 'furima', ?, ?, ?)
           ON CONFLICT(date, source) DO UPDATE SET
             fetched = excluded.fetched,
             stored = MAX(runs.stored, excluded.stored),
             note = excluded.note""",
        (today, done, stored, note))
    conn.commit()
    print("furima: done %s" % note, flush=True)
    return with_price



# ---------- 画像の全件自前配信 (selfhost_all, 2026-12-12 社長指示) ----------
# リモート画像を全件、自前サーバー配信へ切り替える。
# - 同定は複合キー: code 自体が型番+レアリティ(+パラレル/バリアント/
#   シリーズ)を含み、保存ファイル名は code の slug。型番単独では扱わない。
# - 取得元URLは収集時に商品ブロック/買取表の行(商品名+型番+レアリティ)
#   と紐付けてDBへ保存されたものだけを使う。同一URLを別名義
#   (名前・レアリティ違い)の複数カードが共有する場合は混線の疑いとして
#   載せず未取得に倒す。汎用画像・プレースホルダ・SOLD OUTスタンプも除外。
# - 解像度は落とさない。WebP quality=88 で圧縮のみ行う
#   (原画がWebPでそれより小さい場合は原画バイト列をそのまま使う)。
# - 保存は assets/card-img/<slug>.webp (バイナリ)。生成器が dist へ複写。
#   既存の <slug>.jpg.b64 自前画像はそのまま維持する。
# - 取得できないものは image_url を変えず未取得として件数・コードを記録する
#   (壊れたURLや他カード画像で埋めない。ランキングからは外さない)。
# - GitHub Actions では保存した画像をその場で commit/push する
#   (ワークフローの git add 対象外リポジトリでも翌日消えないため。
#   失敗しても収集・生成・デプロイは止めない)。

SELFHOST_KIND = "horoka"
_CARD_IMG_DIR_ALL = os.path.join(BASE, "assets", "card-img")
_GENERIC_MARKERS = ("coming-soon", "coming_soon", "noimage", "no-image",
                    "no_image", "placeholder", "llocg0000")


def _slug_all(code):
    return re.sub(r"[^a-z0-9-]", "_", str(code).lower())


def _ensure_pillow():
    try:
        from PIL import Image  # noqa: F401
        return True
    except ImportError:
        pass
    # GitHub Actions (ラブカ) には Pillow が無いため、その場で入れる。
    import subprocess
    try:
        subprocess.run([sys.executable, "-m", "pip", "install", "--quiet",
                        "pillow"], timeout=300, check=True)
        from PIL import Image  # noqa: F401
        return True
    except Exception as e:
        print("selfhost_all: Pillow unavailable (%s), skipped" % e,
              file=sys.stderr)
        return False


def _selfhost_candidates(row):
    """row=(code,name,rarity,series,image_url,table) の候補URL列。"""
    code, name, rarity, series, url, table = row
    cands = []
    if SELFHOST_KIND == "horoka" and table == "cards":
        model = re.sub(r"_p\d+$", "", code).rsplit("-", 1)[0]
        # バリアント(_p2等)は公式パターン画像が全バリアント共通で
        # 混線するため、商品固有URLだけを使う。
        if not re.search(r"_[pP]\d+$", code):
            off = official_candidate_url(series, model, rarity)
            if off:
                cands.append(off)
        if rarity == "P":
            cands.append("https://hololive-official-cardgame.com/"
                         "wp-content/images/cardlist/hPR/%s_P.png" % model)
        if url:
            cands.append(url)
        # 公式に無い分はカードラボ買取/販売のスタンプ無し版を試す
        nm = decoded_image_name(url) if url and "c-labo" in url else None
        if not nm and model and rarity:
            nm = "product/%s_%s.png" % (model, rarity)
        if nm:
            cands += kaitori_variant_urls(nm)[:1]
            cands += clabo_variant_urls(nm)[:1]
            d = direct_image_url(nm)
            if d:
                cands.append(d)
    elif SELFHOST_KIND == "aikatsu":
        if url:
            cands.append(url)
        # 画像なし/プレースホルダ時の公式候補 (旧シリーズ型番 NN-NN)
        parts = str(code).split("|")
        cc = parts[1] if len(parts) > 1 else ""
        if re.fullmatch(r"\d{2}-\d+", cc or ""):
            cands.append("https://card.aikatsu.net/cardlist/images/"
                         "cardlist/cardimg/%s.png" % cc)
    else:  # rabuka
        if url and "/_/" in url:
            nm = decoded_image_name(url)
            if nm:
                cands.append("https://www.c-labo-online.jp/data/c-labo/"
                             + nm)
        if url:
            cands.append(url)
    out = []
    for u in cands:
        if not u or u in out:
            continue
        low = u.lower()
        if any(m in low for m in _GENERIC_MARKERS):
            continue
        if "534f4c44204f5554" in low:  # SOLD OUT スタンプ入り
            continue
        out.append(u)
    return out


def _fetch_encode(task):
    """1件取得+圧縮。(row, status, payload) を返す。
    status: ok / unresolved / error。payload は ok 時 dict。"""
    row, cands = task
    code, name, rarity, series, url, table = row
    import hashlib
    import io
    last_status = None
    for cand in cands:
        try:
            req = urllib.request.Request(
                urllib.parse.quote(cand, safe=":/?&=%#"),
                headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=45) as resp:
                data = resp.read()
                last_status = resp.status
        except Exception as e:
            last_status = getattr(e, "code", None) or str(e)[:60]
            continue
        try:
            from PIL import Image
            im = Image.open(io.BytesIO(data))
            im.load()
        except Exception:
            last_status = "not-image"
            continue
        w, h = im.size
        if w < 150 or h < 150 or not (0.45 <= w / h <= 2.2):
            last_status = "bad-size %dx%d" % (w, h)
            continue
        digest = hashlib.sha256(data).hexdigest()
        if im.format == "WEBP" and len(data) <= 130000:
            return row, "ok", {"ext": "webp", "data": data, "w": w, "h": h,
                               "src": cand, "sha": digest,
                               "orig_bytes": len(data)}
        rgb = im.convert("RGB")
        if max(rgb.size) > 1200:
            # 巨大原画 (2756px等) のみ表示速度のため長辺1200pxへ。
            # 通常カード (〜640px) の解像度は落とさない。
            r = 1200 / max(rgb.size)
            rgb = rgb.resize((int(rgb.width * r), int(rgb.height * r)),
                             Image.LANCZOS)
        buf = io.BytesIO()
        rgb.save(buf, "WEBP", quality=88, method=4)
        enc = buf.getvalue()
        return row, "ok", {"ext": "webp", "data": enc, "w": w, "h": h,
                           "src": cand, "sha": digest,
                           "orig_bytes": len(data)}
    return row, "unresolved", {"last": last_status, "cands": cands}


def _git_commit_assets():
    """Actions 上で assets/card-img の新規画像を commit/push する。"""
    if os.environ.get("GITHUB_ACTIONS") != "true":
        return
    if os.environ.get("SELFHOST_NO_GIT_COMMIT"):
        return
    import subprocess

    def run(*a):
        return subprocess.run(a, cwd=BASE, capture_output=True,
                              text=True, timeout=1800)
    try:
        run("git", "config", "user.name", "github-actions[bot]")
        run("git", "config", "user.email",
            "41898282+github-actions[bot]@users.noreply.github.com")
        run("git", "add", "assets/card-img")
        if run("git", "diff", "--cached", "--quiet").returncode == 0:
            return
        r = run("git", "commit", "-m",
                "selfhost card images (auto)")
        if r.returncode != 0:
            print("selfhost_all: git commit failed: %s"
                  % (r.stdout + r.stderr)[-500:], file=sys.stderr)
            return
        run("git", "pull", "--rebase", "origin", "main")
        r = run("git", "push", "origin", "HEAD:main")
        print("selfhost_all: git push assets rc=%d" % r.returncode,
              flush=True)
        if r.returncode != 0:
            print((r.stdout + r.stderr)[-500:], file=sys.stderr)
    except Exception as e:
        print("selfhost_all: git commit/push failed (%s)" % e,
              file=sys.stderr)


def selfhost_all(conn, today):
    if not _ensure_pillow():
        return 0
    limit = int(os.environ.get("SELFHOST_LIMIT") or 0)
    if not limit and os.environ.get("GITHUB_ACTIONS") == "true":
        # 初回一括で日次ジョブをタイムアウトさせないための上限。
        # 残りは翌日以降の実行で続きから取得する (取得済みは kept)。
        limit = 1600
    workers = int(os.environ.get("SELFHOST_WORKERS") or 6)
    rows = []
    for code, name, rarity, series, url in conn.execute(
            "SELECT code, name, rarity, %s, image_url FROM cards "
            "ORDER BY (SELECT MAX(price) FROM prices "
            "WHERE prices.code = cards.code) DESC"
            % ("series" if SELFHOST_KIND != "aikatsu" else "series")):
        rows.append((code, name, rarity, series, url, "cards"))
    if SELFHOST_KIND != "aikatsu":
        for code, name, url in conn.execute(
                "SELECT code, name, image_url FROM boxes"):
            rows.append((code, name, None, None, url, "boxes"))
    # 同一URLを別名義で共有するものは混線疑いとして除外
    by_url = {}
    for r in rows:
        if r[4] and r[4].startswith("http"):
            by_url.setdefault(r[4], set()).add((r[1], r[2]))
    shared_bad = {u for u, s in by_url.items() if len(s) > 1}
    tasks = []
    kept = 0
    for r in rows:
        code, name, rarity, series, url, table = r
        slug = _slug_all(code)
        if url and url.startswith("/assets/"):
            # 既存自前画像: ファイル実在を確認できれば維持。
            # 実在しなければ再取得対象に回す (候補は公式等から再構成)。
            fn = os.path.join(_CARD_IMG_DIR_ALL,
                              url.rsplit("/", 1)[-1])
            if os.path.exists(fn) or os.path.exists(fn + ".b64"):
                kept += 1
                continue
            r = (code, name, rarity, series, None, table)
        elif url in shared_bad:
            print("selfhost_all: shared-url skipped %s %s %s"
                  % (code, name, url), file=sys.stderr)
            continue
        cands = _selfhost_candidates(r)
        if SELFHOST_KIND == "aikatsu" and not cands:
            continue
        tasks.append((r, cands))
    if limit:
        tasks = tasks[:limit]
    print("selfhost_all: targets=%d kept=%d shared_bad=%d"
          % (len(tasks), kept, len(shared_bad)), flush=True)
    os.makedirs(_CARD_IMG_DIR_ALL, exist_ok=True)
    saved = unresolved = dup_hash = 0
    seen_hash = {}
    unresolved_list = []
    from concurrent.futures import ThreadPoolExecutor, as_completed
    done = 0
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = [ex.submit(_fetch_encode, t) for t in tasks]
        for fut in as_completed(futs):
            row, status, payload = fut.result()
            code, name, rarity, series, url, table = row
            done += 1
            if status != "ok":
                unresolved += 1
                unresolved_list.append((code, name, rarity,
                                        payload.get("last")))
                continue
            prev = seen_hash.get(payload["sha"])
            if prev and prev != (name, rarity):
                dup_hash += 1
                unresolved += 1
                unresolved_list.append((code, name, rarity,
                                        "dup-hash with %s" % (prev,)))
                continue
            seen_hash[payload["sha"]] = (name, rarity)
            slug = _slug_all(code)
            path = os.path.join(_CARD_IMG_DIR_ALL,
                                slug + "." + payload["ext"])
            with open(path, "wb") as f:
                f.write(payload["data"])
            conn.execute(
                "UPDATE %s SET image_url = ? WHERE code = ?" % table,
                ("/assets/card-img/%s.%s" % (slug, payload["ext"]), code))
            saved += 1
            if saved % 100 == 0:
                conn.commit()
            if done % 500 == 0:
                print("selfhost_all: progress %d/%d saved=%d unresolved=%d"
                      % (done, len(tasks), saved, unresolved), flush=True)
    conn.commit()
    for code, name, rarity, why in unresolved_list[:50]:
        print("selfhost_all: unresolved %s %s %s (%s)"
              % (code, name, rarity, why), file=sys.stderr)
    note = ("saved=%d kept=%d unresolved=%d dup_hash=%d shared_bad=%d"
            % (saved, kept, unresolved, dup_hash, len(shared_bad)))
    try:
        conn.execute(
            """INSERT INTO runs (date, source, fetched, stored, note)
               VALUES (?, 'selfhost_all', ?, ?, ?)
               ON CONFLICT(date, source) DO UPDATE SET
                 fetched = excluded.fetched,
                 stored = excluded.stored, note = excluded.note""",
            (today, len(tasks), saved, note))
        conn.commit()
    except Exception:
        pass
    print("selfhost_all: " + note, flush=True)
    if saved:
        _git_commit_assets()
    return saved


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("source",
                    choices=["pricebase", "kaitori", "clabo", "furima",
                             "all", "selfhost"])
    ap.add_argument("--furima-limit", type=int, default=None,
                    help="フリマ検索クエリ数の上限（テスト用）")
    ap.add_argument("--furima-interval", type=float,
                    default=FURIMA_INTERVAL)
    ap.add_argument("--furima-budget", type=int,
                    default=FURIMA_BUDGET_SEC,
                    help="フリマ収集の時間予算（秒）")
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
    if args.source in ("selfhost", "all"):
        # 公開セット入りしたカード・BOXの画像を自前配信へ切り替える。
        # 価格収集の成否にかかわらず実行する（失敗しても全体は止めない）。
        try:
            selfhost_all(conn, today)
        except Exception as e:
            print("selfhost: FAILED %s" % e, file=sys.stderr)
            if args.source == "selfhost":
                failed.append("selfhost")
    if args.source in ("furima", "all"):
        # フリマは独立ステップ。失敗しても既存収集・生成は止めない
        try:
            collect_furima(today, conn, limit=args.furima_limit,
                           interval=args.furima_interval,
                           budget=args.furima_budget)
        except Exception as e:
            print("furima: FAILED %s" % e, file=sys.stderr)
            failed.append("furima")
    _flush_unparsed(conn, today)
    conn.close()
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
