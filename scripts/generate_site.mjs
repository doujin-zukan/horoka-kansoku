// ホロカ買取＆販売価格観測所 静的生成器
// 構成は価格観測サイトの定番形（ホーム/カード一覧/指数/ポートフォリオ、
// 通常・BOXの2モード）に寄せた自前実装。文言・デザインは自作。
// 入力: data/kansoku.db / 出力: site-build/dist/
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const BASE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIST = path.join(BASE, "site-build", "dist");
const SITE = "ホロカ買取＆販売価格観測所";
const ORIGIN = "https://horoka.kurousagi-investor.com";
const INDEXNOW_KEY = "3b29b6360cbf1f4aeb0c7f5ff15ad124"; // IndexNow（Bing系への即時通知）用キー。<key>.txt として公開配信する前提の値で秘密情報ではない。

// AdSense差し込み口: 既定値は仮でホロカ観測所のユニットを流用。
// 環境変数 ADSENSE_CODE（head内）/ ADSENSE_SLOT_HTML（main冒頭）/
// "none" を指定すると無効化できる。
const DEFAULT_ADSENSE_CODE =
  `<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-9549524315892885" crossorigin="anonymous"></script>`;
const DEFAULT_ADSENSE_SLOT_HTML =
  `<!-- rabuka-top -->\n<ins class="adsbygoogle" style="display:block" data-ad-client="ca-pub-9549524315892885" data-ad-slot="9533069498" data-ad-format="auto" data-full-width-responsive="true"></ins>\n<script>(adsbygoogle = window.adsbygoogle || []).push({});</script>`;
function adsenseEnv(name, fallback) {
  const v = process.env[name];
  if (v === "none") return "";
  return v || fallback;
}
const ADSENSE_CODE = adsenseEnv("ADSENSE_CODE", DEFAULT_ADSENSE_CODE);
const ADSENSE_SLOT_HTML =
  adsenseEnv("ADSENSE_SLOT_HTML", DEFAULT_ADSENSE_SLOT_HTML);

// 手動広告は1ページ4枠（2026-12-17 社長指示）: top＋mid1/mid2＋bottom。自動広告は維持。
function adSlotDiv(pos) {
  if (!ADSENSE_SLOT_HTML) return "";
  const html = ADSENSE_SLOT_HTML.replace(/<!--[^>]*-->/, `<!-- observatory-${pos} -->`);
  return `<div class="ad-slot ad-slot-${pos}">${html}</div>\n`;
}

// 手動広告4枠（2026-12-17 社長指示「観測所も本家並みに」）:
// main冒頭(top)＋本文中盤2枠(mid1/mid2)＋main末尾(bottom)。
// 中盤はscript外のセクション/表/リストの閉じタグ直後に入れる
// （script内文字列の見出しに当てない。2026-12-13比較ページバグの教訓）。
function withMidAds(body) {
  if (!ADSENSE_SLOT_HTML || body.length < 1800) return body;
  const scriptRanges = [];
  for (const m of body.matchAll(/<script[\s>][\s\S]*?<\/script>/g))
    scriptRanges.push([m.index, m.index + m[0].length]);
  const inScript = (i) => scriptRanges.some(([a, b]) => i >= a && i < b);
  const bounds = [];
  for (const m of body.matchAll(/<\/(?:section|table|ul|details)>|<h2[\s>]|<details[\s>]/g)) {
    const pos = m[0].startsWith("</") ? m.index + m[0].length : m.index;
    if (!inScript(m.index) && pos > body.length * 0.15 &&
        pos < body.length * 0.9) bounds.push(pos);
  }
  if (!bounds.length) return body;
  const pick = (frac) => bounds.reduce((best, b) =>
    Math.abs(b - body.length * frac) < Math.abs(best - body.length * frac)
      ? b : best, bounds[0]);
  const spots = [...new Set([pick(0.38), pick(0.68)])]
    .filter((s) => s > 0).sort((a, b) => b - a);
  let out = body;
  spots.forEach((s, i) => {
    out = out.slice(0, s) + "\n" +
      adSlotDiv(spots.length === 2 && i === 0 ? "mid2" : "mid1") + out.slice(s);
  });
  return out;
}


const PACK_NAMES = {
  hbp01: "第1弾 ブルーミングレディアンス",
  hbp02: "第2弾 クインテットスペクトラム",
  hbp03: "第3弾 エリートスパーク",
  hbp04: "第4弾 キュリアスユニバース",
  hbp05: "第5弾 エンチャントレガリア",
  hbp06: "第6弾 アヤカシヴァーミリオン",
  hbp07: "第7弾 ディーヴァフィーバー",
  hbp08: "第8弾 バウンサーバウンド",
  hbp09: "第9弾 ボリュームヴォルテックス",
  hbp10: "第10弾 グローリー・エコー",
  heb01: "エクストラブースター サマー・ホログラム",
};
const SERIES_NAMES = {};
const RARITY_ORDER = ["SEC", "OUR", "UR", "HR", "SR", "S", "SY", "OSR",
  "RR", "R", "U", "C", "OC", "P"];
// 公開レアリティ表は廃止（2026-12-07）: 公開判定は価格シグナルの有無のみ。
const INDEX_SIZE = 100; // ホロカ指数の構成銘柄数（販売価格上位）

const db = new DatabaseSync(path.join(BASE, "data", "kansoku.db"),
  { readOnly: true });
const cards = db.prepare("SELECT * FROM cards").all();
const boxRows = db.prepare("SELECT * FROM boxes").all();
const priceRows = db.prepare(
  "SELECT * FROM prices ORDER BY code, source, date").all();
const runs = db.prepare("SELECT * FROM runs ORDER BY date").all();
// フリマ統計は後から追加したテーブルのため、旧DB（テーブル追加前）
// でも生成が通るよう、無ければ空として扱う
let furimaRows = [];
try {
  furimaRows = db.prepare(
    "SELECT * FROM furima_stats ORDER BY code, date").all();
} catch { furimaRows = []; }

const today = new Date(Date.now() + 9 * 3600 * 1000)
  .toISOString().slice(0, 10);
const firstDate = runs.length ? runs[0].date : today;

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;",
              "'": "&#39;" }[c]));
}
function yen(n) {
  return n == null ? "—" : "¥" + n.toLocaleString("ja-JP");
}
function slug(code) {
  return code.toLowerCase().replace(/!/g, "_").replace(/\+/g, "plus");
}
// 収録弾名（pack）が既知ブースターの場合はそちらを弾キーにする。
// 再録カードは型番接頭辞が旧弾のまま（例：エクストラブースター収録の
// 猫又おかゆ SR は hSD03-007-SR）で、product 由来キーだと収録弾の
// 絞り込み・弾ページに出てこない（2026-12-16 社長指摘）。
const PACK_NAME_TO_KEY = {
  "ブルーミングレディアンス": "hbp01",
  "クインテットスペクトラム": "hbp02",
  "エリートスパーク": "hbp03",
  "キュリアスユニバース": "hbp04",
  "エンチャントレガリア": "hbp05",
  "アヤカシヴァーミリオン": "hbp06",
  "ディーヴァフィーバー": "hbp07",
  "バウンサーバウンド": "hbp08",
  "ボリュームヴォルテックス": "hbp09",
  "グローリー・エコー": "hbp10",
  "サマー・ホログラム": "heb01",
};
function packKey(card) {
  const pack = card.pack || "";
  for (const [name, key] of Object.entries(PACK_NAME_TO_KEY)) {
    if (pack.includes(name)) return key;
  }
  return card.product;
}
function daysBetween(a, b) {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}
function addDays(date, n) {
  const d = new Date(Date.parse(date) + n * 86400000);
  return d.toISOString().slice(0, 10);
}
function dateRange(a, b) {
  const out = [];
  for (let d = a; d <= b; d = addDays(d, 1)) out.push(d);
  return out;
}

// ---------- 価格履歴の束ねと派生値 ----------
const byCode = new Map();
for (const c of cards) {
  byCode.set(c.code, { ...c, hist: { clabo: [], pricebase: [], kaitori: [] },
    fstats: [] });
}
for (const f of furimaRows) {
  const c = byCode.get(f.code);
  if (c) c.fstats.push(f);
}
const boxesByCode = new Map();
for (const b of boxRows) boxesByCode.set(b.code, { ...b, hist: [] });
for (const p of priceRows) {
  if (p.source === "clabo-box") {
    const b = boxesByCode.get(p.code);
    if (b) b.hist.push(p);
  } else {
    const c = byCode.get(p.code);
    // 価格 NULL の行は「その日付で価格なし（売り切れ等）」への状態
    // 変化の記録として履歴に含める。数値計算側は NULL を「現在価格
    // なし」として扱う（judge/changePct/weightedAvg のガード参照）。
    if (c && c.hist[p.source]) c.hist[p.source].push(p);
  }
}

function latest(hist) {
  return hist.length ? hist[hist.length - 1] : null;
}
// 最後に「価格が付いていた」記録の価格。販売価格は在庫0の日に NULL の
// 状態変化マーカーが記録されるため、最新行だけ見ると価格実績のある
// カードが「価格なし」に化ける。公開判定はこちらを使う（下記参照）。
function lastKnownPrice(hist) {
  for (let i = hist.length - 1; i >= 0; i--) {
    if (hist[i].price != null) return hist[i].price;
  }
  return null;
}
// 最後に「価格が付いていた」記録そのもの（価格・記録日・在庫つき）。
// 販売価格の表示フォールバック専用（2026-12-07 社長指示：在庫0で最新行が
// NULL でも「—」にせず、在庫があった時点の最直近の収集価格を記録日つき
// で表示する）。指数・判定・順位などの計算には使わない。
function lastKnownRow(hist) {
  for (let i = hist.length - 1; i >= 0; i--) {
    if (hist[i].price != null) return hist[i];
  }
  return null;
}
// 変化記録方式のため、任意日の価格は「その日以前の最終記録」で引く
function valueAt(hist, date) {
  let v = null;
  for (const h of hist) {
    if (h.date <= date) v = h.price;
    else break;
  }
  return v;
}
function changePct(hist, days) {
  if (!hist.length) return null;
  const cur = latest(hist).price;
  if (cur == null) return null; // 価格未公表（会員販売価格）の期間は変動なし
  const past = valueAt(hist, addDays(today, -days));
  if (past == null || past === 0) return null;
  if (hist[0].date > addDays(today, -days)) return null; // 観測期間不足
  return (cur - past) / past * 100;
}

// トレンド補充専用の変動率（2026-12-10 PDCA）: changePct は観測期間が
// days に満たないと常に null を返すため、週間補充（chg7）は観測開始から
// 7日間一度も効かず、その間は価格変化の記録があってもトレンド欄が
// 「記録され次第表示」のプレースホルダに戻り続けた（社長指摘）。
// 期間不足のときだけ、最初の記録価格（観測開始時点）を基準にした
// 変動率で補う。通常の chg7（カードページの7日変動バッジ等）は
// 従来どおり changePct のまま変えない。
function changePctFill(hist, days) {
  if (!hist.length) return null;
  if (hist[0].date <= addDays(today, -days)) return changePct(hist, days);
  const cur = latest(hist).price;
  if (cur == null) return null; // 現在価格なし（売り切れ等）
  const first = hist.find((h) => h.price != null);
  if (!first || !first.price) return null;
  if (first.date >= latest(hist).date) return null; // 比較できる2時点が無い
  return (cur - first.price) / first.price * 100;
}
function weightedAvg(hist) {
  const rows = hist.filter((h) => h.price != null && h.price > 0); // 価格未公表の行は除外
  if (!rows.length) return null;
  let sum = 0, days = 0;
  for (let i = 0; i < rows.length; i++) {
    const end = i + 1 < rows.length ? rows[i + 1].date : today;
    const d = Math.max(1, daysBetween(rows[i].date, end) +
      (i + 1 === rows.length ? 1 : 0));
    sum += rows[i].price * d;
    days += d;
  }
  return Math.round(sum / days);
}
function judge(card) {
  const src = card.hist.clabo.length ? "clabo" : "pricebase";
  const hist = card.hist[src];
  if (!hist.length) return { key: "none", label: "価格未取得", src };
  const days = daysBetween(card.first_seen, today) + 1;
  const cur = latest(hist).price;
  // 現在価格が NULL（売り切れ等で価格なし）のときは判定しない
  if (cur == null) return { key: "none", label: "価格未取得", src };
  const min = Math.min(...hist.filter((h) => h.price != null && h.price > 0)
    .map((h) => h.price));
  if (days < 14) {
    return { key: "pending", label: "観測中", src, days, cur, min,
      reason: `観測${days}日目。買い時判定は観測14日経過後から表示します。` };
  }
  const dist = min > 0 ? (cur - min) / min * 100 : 0;
  let key, label;
  if (dist <= 5) { key = "buy"; label = "買い時（最安圏）"; }
  else if (dist <= 15) { key = "fair"; label = "まずまず"; }
  else if (dist <= 30) { key = "wait"; label = "様子見"; }
  else { key = "high"; label = "高値圏"; }
  return { key, label, src, days, cur, min, dist,
    reason: `史上最安${yen(min)}との距離は+${dist.toFixed(1)}%です。` };
}
// 判定・変動の基準履歴（販売価格優先、無ければ買取目安）
function baseHist(card) {
  return card.hist.clabo.length ? card.hist.clabo : card.hist.pricebase;
}

// 市況解説文（2026-12-11 社長承認）: 価格データからテンプレートで
// 自動生成する。文章量を増やして自動広告のページ内ディスプレイを
// 差し込まれやすくし、検索インデックスの材料も増やすのが目的。
// 実データがある項目だけで文を組み立て、無い項目の文は出さない。
// 派生数値（増減率・差額・比率）はここで機械的に計算する。
function marketCommentary(c, sellDisp) {
  const sents = [];
  if (c.pack_name && c.rarity) {
    sents.push(`${esc(c.name)}（${esc(c.code)}）は${esc(c.pack_name)}収録、レアリティ${esc(c.rarity)}のカードです。`);
  }
  const sellRow = c.sell?.price != null ? c.sell : c.sellKnown;
  if (sellDisp != null && sellRow) {
    if (c.sell?.price != null) {
      sents.push(`販売価格は${sellRow.date}記録で${yen(sellDisp)}です。`);
    } else {
      sents.push(`在庫があった${sellRow.date}時点の販売価格は${yen(sellDisp)}で、現在は在庫がありません。`);
    }
  }
  // 価格推移（販売価格の記録が2時点以上ある場合のみ）
  const priced = c.hist.clabo.filter((h) => h.price != null);
  if (priced.length >= 2) {
    const cur = priced[priced.length - 1];
    let past = null, period = "";
    for (const days of [30, 7]) {
      const target = addDays(cur.date, -days);
      if (c.hist.clabo[0].date <= target) {
        const v = valueAt(c.hist.clabo, target);
        if (v != null && v > 0) { past = v; period = `直近${days}日`; break; }
      }
    }
    if (past == null && priced[0].date < cur.date && priced[0].price > 0) {
      past = priced[0].price;
      period = `観測開始（${priced[0].date}）から現在まで`;
    }
    if (past != null) {
      const pct = (cur.price - past) / past * 100;
      const pctAbs = Math.abs(pct).toFixed(1);
      if (pct >= 5) {
        sents.push(`${period}では${yen(past)}から${yen(cur.price)}へ約${pctAbs}%上昇しており、相場は強含みです。`);
      } else if (pct > 0.5) {
        sents.push(`${period}では${yen(past)}から${yen(cur.price)}へ約${pctAbs}%の小幅な上昇となっています。`);
      } else if (pct <= -5) {
        sents.push(`${period}では${yen(past)}から${yen(cur.price)}へ約${pctAbs}%下落しており、相場は弱含みです。`);
      } else if (pct < -0.5) {
        sents.push(`${period}では${yen(past)}から${yen(cur.price)}へ約${pctAbs}%の小幅な下落となっています。`);
      } else {
        sents.push(`${period}の価格は${yen(past)}から${yen(cur.price)}で、大きな変動はなく横ばいです。`);
      }
    }
  }
  // 買取との比較（販売価格が無いカードは買取価格だけを述べる）
  if (sellDisp == null && c.buyDisp?.price != null) {
    sents.push(`${c.buyDispLabel}は${c.buyDisp.date}記録で${yen(c.buyDisp.price)}です。`);
  }
  if (sellDisp != null && c.buyDisp?.price != null) {
    const buy = c.buyDisp.price;
    if (buy < sellDisp) {
      const ratio = Math.round(buy / sellDisp * 100);
      sents.push(`${c.buyDispLabel}は${yen(buy)}で、販売価格との差は${yen(sellDisp - buy)}（買取は販売価格の約${ratio}%）です。`);
    } else if (buy > sellDisp) {
      sents.push(`${c.buyDispLabel}は${yen(buy)}で、販売価格を上回っています。`);
    } else {
      sents.push(`${c.buyDispLabel}は${yen(buy)}で、販売価格と同額です。`);
    }
  }
  // フリマ相場（枠が余る場合のみ）
  if (sents.length < 4 && c.furima && c.furima.count > 0 && c.furima.median != null) {
    sents.push(`Yahoo!フリマでは出品${c.furima.count}件、出品価格の中央値は${yen(c.furima.median)}です。`);
  }
  if (sents.length < 2) return "";
  return `<h2>市況解説</h2>\n<p>${sents.slice(0, 4).join("")}</p>\n`;
}

// 価格判定（2026-12-12 社長指示）: カードページで入力価格を記録と
// 比べて割高・割安を判定する。判定ロジックは共通 app.js 側に置き、
// ここではカードごとの実データ（販売価格・過去30日平均・記録上の
// 最安値・買取・フリマ中央値）だけを生成時に data 属性へ埋め込む。
// データが無い項目は属性自体を出さず、JS 側もその行を出さない。
// 過去30日平均は「その日の販売価格（変化記録のため直近の記録値）」を
// 日単位で均したもの。価格が付いていた日が2日未満なら出さない
// （1日分だけの平均は販売価格そのものと重複し、誤解を招くため）。
function avgLastDays(hist, days) {
  const priced = hist.filter((h) => h.price != null && h.price > 0);
  if (!priced.length) return null;
  const start = priced[0].date > addDays(today, -(days - 1))
    ? priced[0].date : addDays(today, -(days - 1));
  const vals = [];
  let lastDay = null;
  for (let d = start; d <= today; d = addDays(d, 1)) {
    const v = valueAt(hist, d);
    if (v != null) { vals.push(v); lastDay = d; }
  }
  if (vals.length < 2) return null;
  return { avg: Math.round(vals.reduce((a, b) => a + b, 0) / vals.length),
    days: vals.length, from: start, to: lastDay };
}
function priceCheckHtml(c, sellDisp) {
  const attrs = [];
  const sellRow = c.sell?.price != null ? c.sell : c.sellKnown;
  if (sellDisp != null && sellRow) {
    attrs.push(`data-pc-sell="${sellDisp}" data-pc-sell-date="${sellRow.date}"`);
    if (c.sell?.price == null) attrs.push(`data-pc-sell-stale="1"`);
  }
  const avg30 = avgLastDays(c.hist.clabo, 30);
  if (avg30) {
    attrs.push(`data-pc-avg30="${avg30.avg}" data-pc-avg30-days="${avg30.days}"` +
      ` data-pc-avg30-from="${avg30.from}" data-pc-avg30-to="${avg30.to}"`);
  }
  const priced = c.hist.clabo.filter((h) => h.price != null);
  if (priced.length) {
    const minRow = priced.reduce((a, b) => (b.price < a.price ? b : a));
    attrs.push(`data-pc-min="${minRow.price}" data-pc-min-date="${minRow.date}"`);
  }
  if (c.buyDisp?.price != null) {
    attrs.push(`data-pc-buy="${c.buyDisp.price}"` +
      ` data-pc-buy-label="${esc(c.buyDispLabel)}" data-pc-buy-date="${c.buyDisp.date}"`);
  }
  if (c.furima && c.furima.count > 0 && c.furima.median != null) {
    attrs.push(`data-pc-furima="${c.furima.median}"` +
      ` data-pc-furima-count="${c.furima.count}" data-pc-furima-date="${c.furima.date}"`);
  }
  return `<h2>この価格は割高？割安？</h2>
<div class="panel price-check">
<p class="muted small" style="margin-top:0">店頭やフリマで見かけた価格を入力すると、当サイトの価格記録と比べて割高・割安を判定します。</p>
<form class="price-check-form" data-price-check ${attrs.join(" ")}>
<label class="price-check-label">価格（円）<input data-pc-input type="number" inputmode="numeric" min="1" step="1" placeholder="例：10000"></label>
<button class="btn" type="submit">判定する</button>
</form>
<div class="price-check-result" data-pc-result aria-live="polite"></div>
<p class="muted small" style="margin-bottom:0">判定は当サイトの記録（各項目の記録日時点）との比較です。送料・手数料やカードの状態（傷・プレイ用など）は含みません。</p>
</div>
`;
}

for (const c of byCode.values()) {
  c.sell = latest(c.hist.clabo);
  c.sellKnown = lastKnownRow(c.hist.clabo); // 表示専用フォールバック
  c.buy = latest(c.hist.pricebase);
  c.buyKaitori = latest(c.hist.kaitori);
  // 表示用の買取値（2026-12-08 社長指示で優先順位を逆転）：基本は
  // カードラボ買取（kaitori）の実価格を「買取価格」として表示し、無い
  // 場合だけ PRICE BASE の「買取目安」に落とす。販売価格（カードラボ）
  // と同店同士で比較できる形が自然なため。これは表示専用の派生値で、
  // 買い時判定・変動率・指数などの内部計算（c.buy / baseHist ベース）
  // は従来どおり変えていない（判定が目安ベースのままのカードでは、
  // 表示する買取値と判定の基準が異なる）。
  c.buyDisp = [c.buyKaitori, c.buy]
    .find((r) => r && r.price != null) ?? null;
  c.buyDispLabel = c.buyDisp && c.buyDisp !== c.buy ? "買取価格" : "買取目安";
  c.furima = latest(c.fstats);
  c.judge = judge(c);
  const bh = baseHist(c);
  c.chg1 = changePct(bh, 1);
  c.chg7 = changePct(bh, 7);
  c.chg7f = changePctFill(bh, 7); // トレンド補充専用（期間不足時は開始時点比）
  c.chg30 = changePct(bh, 30);
  // 公開判定（2026-12-07 社長決定：金額しきい値を廃止）: 出典をまたいで
  // 「一度でも価格が付いた」カードは金額にかかわらず全て公開し、価格
  // データが一度も無いカードだけを非公開にする。旧ルール（高レアリティ
  // or 最後に確認できた価格が ¥5,000 以上）は、在庫0ルールで販売価格に
  // NULL マーカーが記録された途端、販売実績（例 ¥39,800）と買取価格
  // （例 ¥700,000）のある P カード63種が非公開化し、ページが差分同期で
  // 削除されて 403 になる事故を起こしたため廃止した。表示価格は従来
  // どおり最新行ベースで、変えるのは公開判定だけ。（その後 2026-12-07
  // 夜の社長指示で、販売価格の表示だけは在庫0時に最直近の収集価格へ
  // フォールバックするよう変更。計算は最新行ベースのまま。）
  const priceSignals = [lastKnownPrice(c.hist.clabo),
    lastKnownPrice(c.hist.pricebase), lastKnownPrice(c.hist.kaitori)]
    .filter((p) => p != null);
  c.pubPrice = priceSignals.length ? Math.max(...priceSignals) : 0;
  c.isPublic = priceSignals.length > 0;
  c.pack_key = packKey(c);
}
// バリアント公開判定（2026-12-17 社長指摘・星街すいせいSR欠落のPDCA）:
// 同一型番・同一レアリティのバリアント分離（_p2…）で生まれたカードは、
// 店舗掲載が在庫0のみ（販売価格NULLマーカーだけ）で買取・目安も無いと
// 価格シグナルが無く非公開になり、収録弾一覧から消える（実測66件、
// うちEB収録9件。例：hBP01-081-SR_p2 illust:ZETTO はEB収録なのに
// /pack/heb01/ に無く、カードページも404だった）。分離自体が店舗掲載
// による実在証明なので、同じ型番・レアリティの兄弟バリアントが公開
// されている分離バリアントは、価格が無くても公開する。価格表示は
// 「—」のままで、他バリアントの価格は流用しない。
{
  const baseOf = (code) => String(code).replace(/_p\d+$/, "");
  const groupSize = new Map();
  for (const c of byCode.values()) {
    groupSize.set(baseOf(c.code), (groupSize.get(baseOf(c.code)) || 0) + 1);
  }
  for (const c of byCode.values()) {
    if (!c.isPublic && groupSize.get(baseOf(c.code)) > 1) {
      c.isPublic = true;
      c.publicViaVariant = true;
    }
  }
}
const pubs = [...byCode.values()].filter((c) => c.isPublic);

// ---------- 品質ガード（PDCA 2026-12-07、全観測所共通） ----------
// 社長指摘の欠陥の再発防止:
// (1) 画像なし公開カードがトップのトレンド欄に「画像なし」で載った
//     → ここで検出し、トップのランキング/トレンド/新着欄から除外する
//        （カードページ自体はプレースホルダのまま残す）。
// (2) 売り切れダミー価格（¥99,999 等のセンチネル価格）が販売価格に
//     混入し、買取価格より安い「販売価格」がランキングに載った
//     → センチネル価格と「販売 < 買取」の異常を検出して警告する。
// 警告はビルドログと GitHub Actions の実行サマリーに残し、再発を
// 社長の目視でなく当日中に気づけるようにする。
// プレースホルダ画像（PRICE BASE の coming-soon.jpg 等）は「画像
// あり」と扱わない（PDCA 2026-12-09、アイカツ観測所からの横展開）。
// プレースホルダURLは HTTP 200 で返るため、URL の有無だけでは
// 誤判定する。主対応は実画像の用意であり、ここの除外は最後の
// 安全弁としてのみ働く。
const PLACEHOLDER_IMG_RE = /coming[-_]?soon|no[-_]?image|placeholder/i;
for (const c of pubs) {
  if (c.image_url && PLACEHOLDER_IMG_RE.test(c.image_url)) {
    c.image_url = null;
  }
  c.hasImage = !!(c.image_url && String(c.image_url).trim());
}
const imagelessPubs = pubs.filter((c) => !c.hasImage);
const SELL_SOURCES = ["clabo"];
const BUY_SOURCES = ["pricebase", "kaitori"];
const isSentinelPrice = (p) => p != null && /^9{5,}$/.test(String(p));
// 価格異常の表示は2段構えにする。「販売 < 買取」全件（買取目安の
// 見積もりが実売価格を上回る通常ケースを含む）を毎日目立つ警告に
// 出すと埋もれて再発に気づけなくなるため、::warning:: は欠陥の
// signature（センチネル価格／買取が販売の2倍以上の大幅逆転）に
// 絞り、全件は件数と一覧を実行サマリーに残す。
const sentinelHits = [];
const inversionHits = [];
for (const c of pubs) {
  const lat = {};
  for (const [src, h] of Object.entries(c.hist)) {
    const p = latest(h)?.price;
    if (p != null) lat[src] = p;
  }
  for (const [src, p] of Object.entries(lat)) {
    if (isSentinelPrice(p)) {
      sentinelHits.push(`${c.code} [${src}] センチネル価格 ¥${p.toLocaleString()}`);
    }
  }
  const sellP = SELL_SOURCES.map((s) => lat[s]).find((p) => p != null);
  if (sellP != null) {
    for (const s of BUY_SOURCES) {
      if (lat[s] != null && lat[s] > sellP) {
        inversionHits.push(
          `${c.code} 販売価格 ¥${sellP.toLocaleString()} < 買取[${s}] ¥${lat[s].toLocaleString()}` +
          (lat[s] >= sellP * 2 ? "（大幅逆転）" : ""));
      }
    }
  }
}
const severeHits = [...sentinelHits,
  ...inversionHits.filter((l) => l.includes("（大幅逆転）"))];
console.log(`[品質ガード] 画像なし公開カード: ${imagelessPubs.length} 件 / センチネル価格: ${sentinelHits.length} 件 / 販売<買取: ${inversionHits.length} 件（うち大幅逆転 ${severeHits.length - sentinelHits.length} 件）`);
if (imagelessPubs.length || severeHits.length || inversionHits.length) {
  const guardLines = [];
  if (imagelessPubs.length) {
    guardLines.push(`画像なし公開カード ${imagelessPubs.length} 件（トップ欄から除外）: ` +
      imagelessPubs.map((c) => c.code).join(", "));
  }
  for (const l of severeHits) guardLines.push(`価格異常（要対応）: ${l}`);
  if (inversionHits.length) {
    guardLines.push(`販売<買取 ${inversionHits.length} 件: ` + inversionHits.join(" / "));
  }
  for (const l of guardLines) {
    // 目立つ警告は画像なしと価格異常（要対応）だけに絞る
    if (!l.startsWith("販売<買取")) console.log(`::warning::[品質ガード] ${l}`);
    console.warn(`⚠⚠⚠ [品質ガード] ${l}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `\n### ⚠ 品質ガード警告\n` +
        guardLines.map((l) => `- ${l}`).join("\n") + "\n");
    } catch { /* サマリー書き込み失敗はビルドを止めない */ }
  }
}

// 自前配信画像の実在チェック（PDCA 2026-12-07）: /assets/ を指す
// のにソース（.b64）がリポジトリに無い画像は、生成物に含まれず
// 永遠に配信されない（ホロカ box-375298 のソース欠落で判明）。
// 参照されているのに実在しないものをビルド時に警告する。
const missingAssets = [];
for (const row of [...cards, ...boxRows]) {
  const u = row.image_url;
  if (u && u.startsWith("/assets/")) {
    const rel = u.slice(1);
    if (!fs.existsSync(path.join(BASE, rel)) &&
        !fs.existsSync(path.join(BASE, rel + ".b64"))) {
      missingAssets.push(`${row.code}: ${u}`);
    }
  }
}
console.log(`[品質ガード] 自前配信画像のソース欠落: ${missingAssets.length} 件`);
if (missingAssets.length) {
  const l = `自前配信画像のソース欠落 ${missingAssets.length} 件: ` +
    missingAssets.join(", ");
  console.log(`::warning::[品質ガード] ${l}`);
  console.warn(`⚠⚠⚠ [品質ガード] ${l}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `\n### ⚠ 品質ガード警告\n- ${l}\n`);
    } catch { /* サマリー書き込み失敗はビルドを止めない */ }
  }
}

// 自前配信画像の画質ガード（PDCA 2026-12-08）: 小さいサムネイル
// （110px 等）しか取得できなかった画像が自前配信に残ると、カード
// ページで大きく表示されてボヤける（社長指摘「画質低いの直って
// ない」）。ソース（.b64）をデコードして JPEG の実寸を測り、
// 横幅 300px 未満のものを警告する。供給元の最大版が小さい場合は
// 差し替えようがないため、件数と一覧を残して気づけるようにする。
function jpegSize(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let off = 2;
  while (off + 9 < buf.length) {
    if (buf[off] !== 0xff) { off++; continue; }
    const marker = buf[off + 1];
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      off += 2;
      continue;
    }
    const len = buf.readUInt16BE(off + 2);
    if (marker >= 0xc0 && marker <= 0xcf &&
        marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { w: buf.readUInt16BE(off + 7),
               h: buf.readUInt16BE(off + 5) };
    }
    if (len < 2) return null;
    off += 2 + len;
  }
  return null;
}
const smallAssets = [];
for (const row of [...cards, ...boxRows]) {
  const u = row.image_url;
  if (!u || !u.startsWith("/assets/")) continue;
  const src = path.join(BASE, u.slice(1) + ".b64");
  if (!fs.existsSync(src)) continue; // 欠落は実在チェック側で警告済み
  try {
    const buf = Buffer.from(
      fs.readFileSync(src, "utf8").replace(/\s+/g, ""), "base64");
    const size = jpegSize(buf);
    if (size && size.w < 300) {
      smallAssets.push(`${row.code}: ${size.w}x${size.h}px`);
    }
  } catch { /* 読めない画像は対象外（生成時に別途問題になる） */ }
}
console.log(`[品質ガード] 自前配信画像の低解像度（横幅300px未満）: ${smallAssets.length} 件`);
if (smallAssets.length) {
  const l = `自前配信画像の低解像度 ${smallAssets.length} 件（横幅300px未満・大きい版が無いか要確認）: ` +
    smallAssets.join(", ");
  console.log(`::warning::[品質ガード] ${l}`);
  console.warn(`⚠⚠⚠ [品質ガード] ${l}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `\n### ⚠ 品質ガード警告\n- ${l}\n`);
    } catch { /* サマリー書き込み失敗はビルドを止めない */ }
  }
}

// 価格があるのに非公開のカードの検出（PDCA 2026-12-07）: 公開判定の
// 価格定義が壊れると、価格実績のあるカードのページが生成されなくなり、
// 差分同期でライブから削除されてリンク切れ（403）になる（同日63件の
// Pカードで発生）。一度でも価格シグナルがある（＝現行ルールでは公開の
// はず）なのに非公開のカードがいたら警告する。検出条件は公開判定と同一
// のため構造的に 0 件のはずで、将来の判定変更への回帰ガードとして置く。
const pricedUnpublished = [...byCode.values()].filter((c) => {
  if (c.isPublic) return false;
  const sig = [lastKnownPrice(c.hist.clabo),
    lastKnownPrice(c.hist.pricebase), lastKnownPrice(c.hist.kaitori)]
    .filter((p) => p != null);
  return sig.length > 0;
});
console.log(`[品質ガード] 価格があるのに非公開のカード: ${pricedUnpublished.length} 件`);
if (pricedUnpublished.length) {
  const l = `価格があるのに非公開のカード ${pricedUnpublished.length} 件（ページ未生成＝リンク切れの恐れ）: ` +
    pricedUnpublished.map((c) => c.code).join(", ");
  console.log(`::warning::[品質ガード] ${l}`);
  console.warn(`⚠⚠⚠ [品質ガード] ${l}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `\n### ⚠ 品質ガード警告\n- ${l}\n`);
    } catch { /* サマリー書き込み失敗はビルドを止めない */ }
  }
}

// バリアント混線ガード（PDCA 2026-12-17 博衣こよりSR欠落）:
// 同一型番・同一レアリティのイラスト違いは _p2/_p3… で分離する。
// (1) 同じバリアント名が複数コードに重複、(2) 別バリアントが同じ
// 画像URLを共有、(3) 収録弾名と弾キーの不一致、(4) 収集器が記録した
// variant_collisions を検出して警告する。分離済みバリアント自体は
// 正常なので件数だけ出す。
const baseCodeOf = (code) => String(code).replace(/_[pP]\d+$/, "");
// 同一URL重複ガード（PDCA 2026-12-18 重複表示バグ）:
// _P2 と _p2 の大小違いコードは slug 小文字化で同一URLに潰れ、
// 一覧で同じカードが2行出て件数が水増しされる。baseCodeOf が
// _P2 を剥がせず同一バリアント名重複ガードを素通りしたのが原因。
// slug 単位で重複を直接検出する。
{
  const slugSeen = new Map();
  const slugDupHits = [];
  for (const c of cards) {
    const s = slug(c.code);
    if (slugSeen.has(s)) {
      slugDupHits.push(
        `/card/${s}/ 同一URL重複: ${slugSeen.get(s)} / ${c.code} ${c.name}`);
    } else {
      slugSeen.set(s, c.code);
    }
  }
  console.log(`[品質ガード] 同一URL重複: ${slugDupHits.length} 件`);
  for (const l of slugDupHits.slice(0, 20)) {
    console.log(`::warning::[品質ガード] ${l}`);
    console.warn(`⚠⚠⚠ [品質ガード] ${l}`);
  }
  if (slugDupHits.length && process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `\n### ⚠ 品質ガード警告\n` +
        slugDupHits.slice(0, 20).map((l) => `- 同一URL重複: ${l}`).join("\n") + "\n");
    } catch { /* サマリー書き込み失敗はビルドを止めない */ }
  }
}
const variantNameKey = (name) => String(name || "").toLowerCase()
  .replace(/イラスト/g, "illust").replace(/[〔（]/g, "(")
  .replace(/[〕）]/g, ")").replace(/[：: 　]/g, "");
const variantGroups = new Map();
for (const c of cards) {
  const k = baseCodeOf(c.code);
  if (!variantGroups.has(k)) variantGroups.set(k, []);
  variantGroups.get(k).push(c);
}
const separatedVariants = [...variantGroups.values()]
  .filter((g) => g.length > 1);
const variantGuardHits = [];
for (const [base, g] of variantGroups) {
  const seen = new Map();
  for (const c of g) {
    const nk = variantNameKey(c.name);
    if (seen.has(nk)) {
      variantGuardHits.push(
        `${base} 同一バリアント名が重複: ${seen.get(nk)} / ${c.code} ${c.name}`);
    }
    seen.set(nk, c.code);
  }
  const imgSeen = new Map();
  for (const c of g) {
    if (!c.image_url) continue;
    if (imgSeen.has(c.image_url)) {
      variantGuardHits.push(
        `${base} 別バリアントが同一画像を共有: ${imgSeen.get(c.image_url)} / ${c.code} ${c.image_url}`);
    }
    imgSeen.set(c.image_url, c.code);
  }
}
for (const c of pubs) {
  if ((c.pack || "").includes("サマー・ホログラム") &&
      c.pack_key !== "heb01") {
    variantGuardHits.push(
      `${c.code} ${c.name} 収録弾「${c.pack}」なのに弾キー=${c.pack_key}（EB一覧に入らない）`);
  }
}
// 非公開バリアント検出（2026-12-17 星街すいせいSR欠落の再発防止）:
// 収録弾が判明しているのに非公開のカードは、収録一覧から消える欠陥
// そのもの。価格シグナル無しの分離バリアントは公開判定側で救済済み
// なので、ここに残るのは救済漏れとして警告する。価格データが一度も
// 無い既知の非公開カード（センチネル由来等）は収録弾がPR/通常弾でも
// 対象になるため、件数と一覧を毎回出して新規増加に気づけるようにする。
const nonPublicWithPack = [...byCode.values()]
  .filter((c) => !c.isPublic && (c.pack || "").trim());
if (nonPublicWithPack.length) {
  variantGuardHits.push(
    `収録弾があるのに非公開: ${nonPublicWithPack.length}件 ` +
    nonPublicWithPack.map((c) => `${c.code} ${c.name}（${c.pack}）`)
      .join(" / ").slice(0, 500));
}
const publicViaVariantCount = pubs.filter((c) => c.publicViaVariant).length;
console.log(`[品質ガード] 価格なし分離バリアント公開: ` +
  `${publicViaVariantCount} 件 / 収録弾あり非公開: ` +
  `${nonPublicWithPack.length} 件`);
const collisionRuns = runs.filter((r) =>
  (r.note || "").includes("variant_collisions="));
const latestCollision = collisionRuns.length
  ? collisionRuns[collisionRuns.length - 1] : null;
console.log(`[品質ガード] バリアント分離済み: ${separatedVariants.length} 型番 / ` +
  `混線疑い: ${variantGuardHits.length} 件` +
  (latestCollision
    ? ` / 直近収集の衝突記録: ${latestCollision.date} ${latestCollision.source}` : ""));
if (variantGuardHits.length || latestCollision) {
  const lines = variantGuardHits.map((l) => `バリアント混線疑い: ${l}`);
  if (latestCollision) {
    const m = latestCollision.note.match(/variant_collisions=(\d+)\s*(.*)/);
    lines.push(`収集器バリアント衝突 ${m ? m[1] : "?"} 件` +
      `（${latestCollision.date} ${latestCollision.source}）: ` +
      `${m ? m[2].slice(0, 500) : ""}`);
  }
  for (const l of lines) {
    console.log(`::warning::[品質ガード] ${l}`);
    console.warn(`⚠⚠⚠ [品質ガード] ${l}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `\n### ⚠ 品質ガード警告\n` +
        lines.map((l) => `- ${l}`).join("\n") + "\n");
    } catch { /* サマリー書き込み失敗はビルドを止めない */ }
  }
}

// BOX・デッキの定価（メーカー希望小売価格・税込）は静的データで持つ。
// 収集（collect.py）の対象外なので日次収集で消えることはない。
// 出典・確認日は box_list_prices.json 内に記録。未確認の商品は載せない。
const BOX_LIST_PRICES = (() => {
  try {
    const j = JSON.parse(fs.readFileSync(
      path.join(BASE, "scripts", "box_list_prices.json"), "utf8"));
    return j.prices || {};
  } catch { return {}; }
})();

// ホロカ関連商品（楽天アフィリエイト）の静的厳選リスト。
// 日次収集には組み込まない。価格は調査時点の楽天市場の表示価格。
const RAKUTEN_GOODS = (() => {
  try {
    return JSON.parse(fs.readFileSync(
      path.join(BASE, "scripts", "rakuten_goods.json"), "utf8"));
  } catch { return { items: [] }; }
})();
const aflLink = (itemUrl) => {
  const id4 = RAKUTEN_GOODS.affiliate?.id4;
  if (!id4) return itemUrl;
  return "https://hb.afl.rakuten.co.jp/ichiba/" + id4 +
    "/?pc=" + encodeURIComponent(itemUrl) + "&link_type=hybrid_url";
};
const goodsHtml = (g) => `<div class="card goods"><a href="${aflLink(g.url)}" target="_blank" rel="sponsored nofollow noopener"><img class="goods-img" src="${esc(g.img)}" alt="${esc(g.name)}" width="150" height="150" loading="lazy" decoding="async"><div class="name">${esc(g.name)}</div><div class="price-row"><span class="price">${yen(g.price)}</span></div><div class="muted">${esc(g.shop)}</div></a></div>`;

const boxes = [...boxesByCode.values()].map((b) => ({
  ...b,
  listPrice: BOX_LIST_PRICES[b.code] ?? null,
  cur: latest(b.hist),
  chg1: changePct(b.hist, 1),
  chg7: changePct(b.hist, 7),
  chg30: changePct(b.hist, 30),
})).sort((a, b) => (b.cur?.price ?? 0) - (a.cur?.price ?? 0));

// 弾の表示名（bp系は固定マップ、それ以外は出典pack名の最頻値）
const packGroups = new Map();
for (const c of pubs) {
  if (!packGroups.has(c.pack_key)) packGroups.set(c.pack_key, []);
  packGroups.get(c.pack_key).push(c);
}
function packName(key, members) {
  if (PACK_NAMES[key]) return PACK_NAMES[key];
  const freq = new Map();
  for (const m of members || []) {
    if (m.pack) freq.set(m.pack, (freq.get(m.pack) || 0) + 1);
  }
  const top = [...freq.entries()].sort((a, b) => b[1] - a[1])[0];
  return top ? top[0] : key.toUpperCase();
}
for (const c of pubs) c.pack_name = packName(c.pack_key, packGroups.get(c.pack_key));
const packList = [...packGroups.entries()].map(([key, members]) => ({
  key, members, name: packName(key, members),
})).sort((a, b) => a.key.localeCompare(b.key));

// カード一覧の「弾」プルダウン用に、表示名が同一の弾を1つの選択肢へ
// まとめる（例：「ライブスタートデッキ…」がデッキ別キーで複数回出る
// 重複の除去。2026-12-16 社長スクショ指摘、ラブカ方式の横展開）。
// value は対象キーのカンマ列挙で、絞り込み側はいずれか一致で判定。
const packOptionGroups = [];
{
  const byName = new Map();
  for (const p of packList) {
    if (!byName.has(p.name)) {
      const g = { name: p.name, keys: [] };
      byName.set(p.name, g);
      packOptionGroups.push(g);
    }
    byName.get(p.name).keys.push(p.key);
  }
}

const rarityGroups = new Map();
for (const c of pubs) {
  if (!rarityGroups.has(c.rarity)) rarityGroups.set(c.rarity, []);
  rarityGroups.get(c.rarity).push(c);
}
const rarityList = [...rarityGroups.entries()]
  .sort((a, b) => RARITY_ORDER.indexOf(a[0]) - RARITY_ORDER.indexOf(b[0]));

const recordDays = daysBetween(firstDate, today) + 1;
const todayStored = runs.filter((r) => r.date === today)
  .reduce((s, r) => s + r.stored, 0);

// ---------- 指数 ----------
// ホロカ指数: 基準日（観測開始日）の販売価格上位100種を固定バスケットとし、
// 各銘柄の価格比（当日価格/組み入れ日価格）の単純平均×100。基準日=100。
function buildIndex(members) {
  // members: [{code, hist, basePrice}]
  const dates = dateRange(firstDate, today);
  const series = dates.map((date) => {
    let sum = 0, n = 0;
    for (const m of members) {
      const v = valueAt(m.hist, date);
      if (v != null && m.basePrice > 0) { sum += v / m.basePrice; n++; }
    }
    return { date, value: n ? Math.round(sum / n * 10000) / 100 : null, n };
  });
  return series;
}

// 価格指数（2026-12-20 社長決定）: 除数は基準日の100枚の総額で固定し、
// 銘柄（組み入れ）は毎週月曜にその時点の高額カード上位INDEX_SIZE種へ
// 入れ替える。指数値は毎日更新し、
// 「現在の組み入れ100枚の総額 ÷ 基準日の100枚の総額 × 100」で計算する。
// 入れ替えで総額が2倍になれば指数は200になる（除数調整はしない）。
// 在庫切れで当日価格が取れない銘柄も、直近価格（その日以前の最後の
// 実価格）で組み入れ判定と総額計算に入れる（2026-12-20 社長指摘：
// 在庫がないから外れるのはおかしい）。価格が一度も取れていない銘柄だけ除外する。
function buildWeeklyTotalIndex(candidates) {
  // 直近価格: その日以前の最後の実価格。在庫切れ（null/0以下）の日は
  // 前の実価格を引き継ぐ。価格が一度も無ければ null。
  const lastKnownAt = (hist, date) => {
    let v = null;
    for (const h of hist) {
      if (h.date > date) break;
      if (h.price != null && h.price > 0) v = h.price;
    }
    return v;
  };
  const select = (date) => candidates
    .map((c) => ({ ...c, basePrice: lastKnownAt(c.hist, date) }))
    .filter((m) => m.basePrice != null && m.basePrice > 0)
    .sort((a, b) => b.basePrice - a.basePrice)
    .slice(0, INDEX_SIZE);
  const baseMembers = select(firstDate);
  const divisor = baseMembers.reduce((sum, m) => sum + m.basePrice, 0);
  const starts = new Set([firstDate]);
  for (const date of dateRange(firstDate, today)) {
    if (date > firstDate && new Date(Date.parse(date)).getUTCDay() === 1) starts.add(date);
  }
  let members = [];
  let segmentStart = firstDate;
  const segments = [];
  const series = dateRange(firstDate, today).map((date) => {
    if (starts.has(date)) {
      members = select(date);
      segmentStart = date;
      segments.push({ start: date, members });
    }
    let total = 0, n = 0;
    for (const m of members) {
      const v = lastKnownAt(m.hist, date);
      if (v != null && v > 0) { total += v; n++; }
    }
    return { date, value: divisor > 0 && n ? Math.round(total / divisor * 10000) / 100 : null, n, total };
  });
  return { series, members, segmentStart, segments, divisor, baseMembers };
}
const weeklyIndex = buildWeeklyTotalIndex([...byCode.values()].map((c) => ({ card: c, hist: c.hist.clabo })));
const indexMembers = weeklyIndex.members; // 最新区間の組み入れ銘柄
const indexSegmentStart = weeklyIndex.segmentStart;
const indexSegments = weeklyIndex.segments;
const indexDivisor = weeklyIndex.divisor; // 基準日の100枚の総額（固定）
const indexSeries = weeklyIndex.series;
const indexNow = latest(indexSeries.filter((s) => s.value != null));
const indexPrev = indexSeries.length > 1
  ? indexSeries[indexSeries.length - 2] : null;

const boxIndexMembers = boxes
  .map((b) => ({ box: b, hist: b.hist,
                 // 基準日に価格未公表だった商品は、最初の公表価格を基準にする
                 basePrice: valueAt(b.hist, firstDate)
                   ?? (b.hist.find((h) => h.price != null)?.price ?? null) }))
  .filter((m) => m.basePrice != null);
const boxIndexSeries = buildIndex(boxIndexMembers);
const boxIndexNow = latest(boxIndexSeries.filter((s) => s.value != null));
const boxIndexPrev = boxIndexSeries.length > 1
  ? boxIndexSeries[boxIndexSeries.length - 2] : null;

// ---------- レイアウト ----------
const CSS = `
.ad-slot{margin:18px 0;text-align:center;overflow:hidden;max-width:100%}\n.ad-slot ins.adsbygoogle{max-width:100%}\n*{box-sizing:border-box}
body{margin:0;font-family:"Hiragino Kaku Gothic ProN","Hiragino Sans",Meiryo,sans-serif;color:#26221c;background:#f7f5f0;line-height:1.65}
a{color:#b45309;text-decoration:none}
a:hover{text-decoration:underline}
header{background:#fff;border-bottom:1px solid #ece5d8}
.header-inner{max-width:1080px;margin:0 auto;padding:10px 16px;display:flex;align-items:center;gap:18px;flex-wrap:wrap}
.site-title{font-size:19px;font-weight:800;color:#26221c;white-space:nowrap}
.site-title a{color:#26221c}
.site-title .accent{color:#d97706}
.hero{max-width:1600px;margin:0 auto;line-height:0}
.hero img{width:100%;height:auto;display:block}
.site-title{display:none}
nav.main{display:flex;gap:4px;flex-wrap:wrap}
nav.main a{color:#44403c;font-size:14px;font-weight:600;padding:6px 12px;border-radius:999px}
nav.main a:hover{background:#fef3c7;text-decoration:none}
nav.main a.active{background:#f59e0b;color:#fff}
nav.main .nav-sep{flex-basis:100%;border-top:1px solid #ece5d8;margin:6px 0 2px}
nav.main .nav-subhead{flex-basis:100%;font-size:11px;font-weight:700;color:#a8a29e;letter-spacing:.1em;padding:2px 12px 0}
nav.main a.nav-text{border-radius:10px}
.menu-btn{display:none;margin-left:auto;background:#fff;border:1px solid #ece5d8;border-radius:10px;color:#44403c;font-size:18px;line-height:1;padding:8px 13px;cursor:pointer;font-family:inherit}
.mode-toggle{margin-left:auto;display:flex;background:#f1ead9;border-radius:999px;padding:3px}
.mode-toggle a{font-size:13px;font-weight:700;color:#78716c;padding:4px 16px;border-radius:999px}
.mode-toggle a.active{background:#fff;color:#b45309;box-shadow:0 1px 3px rgba(0,0,0,.12)}
main{max-width:1080px;margin:0 auto;padding:20px 16px 48px}
h1{font-size:24px;margin:6px 0 12px;line-height:1.4}
h2{font-size:18px;margin:30px 0 12px;display:flex;align-items:center;gap:8px}
h2::before{content:"";width:5px;height:20px;background:#f59e0b;border-radius:3px}
.hero-panel{background:linear-gradient(135deg,#fffbeb,#fff7ed);border:1px solid #fde68a;border-radius:16px;padding:26px 24px;margin-bottom:8px}
.hero-panel h1{font-size:28px;margin:0 0 8px}
.hero-panel p{margin:0;color:#57534e;max-width:720px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-top:20px}
.stat{background:#fff;border:1px solid #f3e8cf;border-radius:12px;padding:12px 16px}
.stat .num{font-size:24px;font-weight:800;color:#b45309;line-height:1.2}
.stat .label{font-size:12px;color:#78716c}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(248px,1fr));gap:12px}
.hscroll{display:flex;gap:12px;overflow-x:auto;scroll-snap-type:x mandatory;scroll-padding:0 16px;margin:0 -16px;padding:2px 16px 10px;scrollbar-width:none;-webkit-overflow-scrolling:touch}
.hscroll::-webkit-scrollbar{display:none}
.hscroll>.card{flex:none;scroll-snap-align:start}
.hscroll-cards>.card{width:min(232px,60vw)}
.hscroll-packs>.card{width:min(190px,52vw)}
.hscroll-goods>.card{width:min(168px,44vw)}
.goods a{text-decoration:none;color:inherit}
.goods-img{width:100%;height:auto;aspect-ratio:1;object-fit:contain;border-radius:6px;background:#fff}
.goods .name{font-size:.82rem;line-height:1.35;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.more-link{margin-left:auto;font-size:13px;font-weight:600;white-space:nowrap}
.card{background:#fff;border:1px solid #ece5d8;border-radius:12px;padding:14px 16px;box-shadow:0 1px 3px rgba(60,45,10,.05)}
.card .name{font-weight:700;font-size:15px;line-height:1.45}
.card .code{font-size:11px;color:#a8a29e;font-family:monospace}
.card-top{display:flex;gap:10px;align-items:flex-start}
.card-main{min-width:0;flex:1}
.thumb{width:54px;height:76px;object-fit:cover;border-radius:6px;background:#f3eee2;border:1px solid #f1ead9;flex:none}
.thumb-l{width:80px;height:113px;object-fit:cover;border-radius:8px;background:#f3eee2;border:1px solid #f1ead9;flex:none}
.thumb-s{width:32px;height:45px;object-fit:cover;border-radius:4px;background:#f3eee2;border:1px solid #f1ead9;vertical-align:middle;margin-right:8px}
.thumb-xs{width:20px;height:28px;object-fit:cover;border-radius:3px;vertical-align:middle;margin-right:5px}
.ph{display:inline-flex;align-items:center;justify-content:center;color:#b8ab8d;font-size:10px;text-align:center;line-height:1.3}
.card-photo{width:190px;max-width:62vw;height:auto;border-radius:10px;border:1px solid #ece5d8;background:#f3eee2}
span.card-photo.ph{height:268px;font-size:12px;vertical-align:top}
.chip{display:inline-block;background:#fef3c7;color:#92400e;border-radius:999px;padding:1px 9px;font-size:11px;margin:5px 4px 0 0}
.chip.rarity{background:#f59e0b;color:#fff;font-weight:700}
.chip.series{background:#e7e5e4;color:#44403c}
.price-row{display:flex;justify-content:space-between;align-items:baseline;margin-top:7px;font-size:13px;color:#57534e}
.price-row b{font-size:17px;color:#26221c}
.chg{font-size:12px;font-weight:700;border-radius:6px;padding:1px 7px;white-space:nowrap}
.chg.up{background:#fee2e2;color:#b91c1c}
.chg.down{background:#dbeafe;color:#1d4ed8}
.chg.flat{background:#f5f5f4;color:#78716c}
.ptag{display:inline-block;background:#ede9fe;color:#5b21b6;border-radius:6px;padding:1px 6px;font-size:11px;font-weight:700;white-space:nowrap}
.badge{display:inline-block;border-radius:6px;padding:1px 8px;font-size:12px;font-weight:700;background:#e7e5e4;color:#44403c}
.badge.buy{background:#dcfce7;color:#166534}
.badge.fair{background:#fef9c3;color:#854d0e}
.badge.wait{background:#ffedd5;color:#9a3412}
.badge.high{background:#fee2e2;color:#991b1b}
.rank-badge{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;border-radius:50%;background:#e7e5e4;color:#44403c;font-weight:800;font-size:13px;margin-right:8px;vertical-align:middle}
.rank-badge.r1{background:#f59e0b;color:#fff}
.rank-badge.r2{background:#d6d3d1;color:#44403c}
.rank-badge.r3{background:#fbbf24;color:#78350f}
table{border-collapse:collapse;width:100%;background:#fff;font-size:14px;border-radius:12px;overflow:hidden}
@media(max-width:720px){table{display:block;overflow-x:auto;-webkit-overflow-scrolling:touch}} /* 2026-12-10 文字バグ点検: スマホ幅で表が画面外へはみ出し文字が切れるのを防ぐ */
th,td{border-bottom:1px solid #f1ead9;padding:8px 10px;text-align:left;vertical-align:middle}
th{background:#fffbeb;font-size:12px;color:#78716c}
.muted{color:#78716c;font-size:13px}
.small{font-size:12px}
.panel{background:#fff;border:1px solid #ece5d8;border-radius:12px;padding:16px}
.controls{display:flex;gap:10px;flex-wrap:wrap;margin:14px 0}
.controls input[type=search]{flex:1 1 240px;padding:10px 12px;font-size:16px;border:1px solid #ddd6c4;border-radius:10px;background:#fff}
.controls select{padding:10px;font-size:14px;border:1px solid #ddd6c4;border-radius:10px;background:#fff}
.btn{display:inline-block;background:#f59e0b;color:#fff;font-weight:700;border:none;border-radius:10px;padding:9px 18px;font-size:14px;cursor:pointer}
.btn:hover{background:#d97706;text-decoration:none}
.btn.ghost{background:#fff;color:#b45309;border:1px solid #f59e0b}
.btn.mylist-on{background:#b45309;color:#fff}
.price-check-form{display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end}
.price-check-label{display:flex;flex-direction:column;gap:4px;font-size:13px;font-weight:700;color:#57534e;flex:1 1 180px;min-width:0}
.price-check-label input{padding:10px 12px;font-size:16px;border:1px solid #ddd6c4;border-radius:10px;background:#fff;width:100%}
.price-check-result .price-row{flex-wrap:wrap;gap:2px 12px}
.price-check-verdict{margin:14px 0 4px;font-size:15px}
.big-price{font-size:30px;font-weight:800;line-height:1.2}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}
footer{background:#fff;border-top:1px solid #ece5d8;padding:20px 16px 84px;font-size:12px;color:#78716c}
footer .inner{max-width:1080px;margin:0 auto}
footer nav{display:flex;gap:16px;flex-wrap:wrap;margin-bottom:10px;font-size:13px}
.bottom-nav{display:none}
.spark{display:block;margin-top:8px}
.legend{display:flex;gap:16px;flex-wrap:wrap;font-size:12px;color:#57534e;margin:6px 0}
.legend .sw{display:inline-block;width:14px;height:4px;border-radius:2px;vertical-align:middle;margin-right:5px}
@media(max-width:720px){
  .site-title{font-size:16px}
  .hero-panel h1{font-size:22px}
  nav.main{display:none}
  .menu-btn{display:inline-block}
  nav.main.open{display:flex;flex-basis:100%;flex-direction:column;align-items:stretch;gap:2px;padding-top:8px}
  nav.main.open .nav-sep,nav.main.open .nav-subhead{flex-basis:auto}
  nav.main.open a{border-radius:10px;padding:9px 12px}
  .mode-toggle{margin-left:auto}
  footer{padding-bottom:96px}
  .bottom-nav{display:flex;position:fixed;left:0;right:0;bottom:0;background:#fff;border-top:1px solid #ece5d8;z-index:60;padding:6px 4px calc(6px + env(safe-area-inset-bottom))}
  .bottom-nav a{flex:1;text-align:center;font-size:11px;font-weight:700;color:#78716c;padding:6px 2px;border-radius:8px}
  .bottom-nav a.active{color:#b45309;background:#fef3c7}
  .bottom-nav a .ico{display:block;font-size:17px;line-height:1.2}
}
`;

const APP_JS = `
// マイリスト（localStorage）共通処理
(function(){
  var KEY = 'horoka-mylist';
  function load(){ try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch(e){ return []; } }
  function save(list){ try { localStorage.setItem(KEY, JSON.stringify(list)); } catch(e){} }
  window.HorokaMylist = {
    list: load,
    has: function(code){ return load().indexOf(code) >= 0; },
    toggle: function(code){
      var list = load(); var i = list.indexOf(code);
      if (i >= 0) list.splice(i,1); else list.push(code);
      save(list); return i < 0;
    }
  };
  function paint(btn){
    var on = window.HorokaMylist.has(btn.getAttribute('data-mylist'));
    btn.textContent = on ? '★ ポートフォリオ登録済み' : '☆ ポートフォリオに追加';
    btn.classList.toggle('mylist-on', on);
  }
  document.querySelectorAll('[data-mylist]').forEach(function(btn){
    paint(btn);
    btn.addEventListener('click', function(){
      window.HorokaMylist.toggle(btn.getAttribute('data-mylist'));
      paint(btn);
    });
  });
})();
// 価格判定（カードページ）: 生成時に埋め込まれた data-pc-* の実データと
// 入力価格を比べる。データが無い項目の行は出さない。総合判定の基準は
// 販売価格（無ければフリマ中央値）。どちらも無い場合は判定できない旨を
// 表示し、買取との距離だけを示す（買取は下限の目安で、割高・割安の
// 基準にはしない）。
(function(){
  function yen(n){ return '¥' + Math.round(n).toLocaleString('ja-JP'); }
  function diffText(input, ref){
    var d = input - ref;
    var pct = ref > 0 ? d / ref * 100 : 0;
    var sign = d > 0 ? '+' : d < 0 ? '-' : '±';
    return sign + yen(Math.abs(d)) + '（' + (pct > 0 ? '+' : '') + pct.toFixed(1) + '%）';
  }
  document.querySelectorAll('[data-price-check]').forEach(function(form){
    var input = form.querySelector('[data-pc-input]');
    var result = form.parentNode.querySelector('[data-pc-result]');
    if (!input || !result) return;
    function num(name){
      var v = form.getAttribute(name);
      return v == null || v === '' ? null : Number(v);
    }
    form.addEventListener('submit', function(ev){
      ev.preventDefault();
      var raw = String(input.value || '')
        .replace(/[０-９]/g, function(ch){ return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0); })
        .replace(/[,，円\\s]/g, '');
      var price = Math.round(Number(raw));
      if (!raw || !isFinite(price) || price < 1) {
        result.innerHTML = '<p class="muted">1円以上の価格を入力してください。</p>';
        return;
      }
      var rows = [];
      var sell = num('data-pc-sell');
      if (sell != null) {
        rows.push('<div class="price-row"><span>販売価格（カードラボ・' +
          form.getAttribute('data-pc-sell-date') + '記録' +
          (form.getAttribute('data-pc-sell-stale') ? '／現在は在庫なし' : '') +
          '） ' + yen(sell) + '</span><b>' + diffText(price, sell) + '</b></div>');
      }
      var avg30 = num('data-pc-avg30');
      if (avg30 != null) {
        rows.push('<div class="price-row"><span>過去30日平均（' +
          form.getAttribute('data-pc-avg30-from') + '〜' +
          form.getAttribute('data-pc-avg30-to') + '・' +
          form.getAttribute('data-pc-avg30-days') + '日分） ' + yen(avg30) +
          '</span><b>' + diffText(price, avg30) + '</b></div>');
      }
      var min = num('data-pc-min');
      if (min != null) {
        rows.push('<div class="price-row"><span>販売記録の最安値（' +
          form.getAttribute('data-pc-min-date') + '記録） ' + yen(min) +
          '</span><b>' + diffText(price, min) + '</b></div>');
      }
      var furima = num('data-pc-furima');
      if (furima != null) {
        rows.push('<div class="price-row"><span>フリマ相場の中央値（出品' +
          form.getAttribute('data-pc-furima-count') + '件・' +
          form.getAttribute('data-pc-furima-date') + '記録） ' + yen(furima) +
          '</span><b>' + diffText(price, furima) + '</b></div>');
      }
      var buy = num('data-pc-buy');
      if (buy != null) {
        var buyLabel = form.getAttribute('data-pc-buy-label') || '買取価格';
        var buyText = price <= buy
          ? buyLabel + '以下です（' + diffText(price, buy) + '）'
          : buyLabel + 'より ' + diffText(price, buy);
        rows.push('<div class="price-row"><span>' + buyLabel + '（' +
          form.getAttribute('data-pc-buy-date') + '記録） ' + yen(buy) +
          '</span><b>' + buyText + '</b></div>');
      }
      var basis = sell != null ? sell : furima;
      var basisLabel = sell != null ? '販売価格' : 'フリマ相場の中央値';
      var verdict;
      if (basis == null) {
        verdict = '<p class="price-check-verdict"><span class="badge">判定できません</span> ' +
          '<b>' + yen(price) + ' の割高・割安は判定できません。</b></p>' +
          '<p class="muted small">' + (buy != null
            ? '販売価格の記録がないため、買取との距離だけを表示しています。'
            : '比較できる価格記録がありません。') + '</p>';
      } else {
        var pct = (price - basis) / basis * 100;
        var label, cls, phrase;
        if (pct <= -15) { label = 'かなり割安'; cls = 'buy'; phrase = 'かなり安い水準です'; }
        else if (pct <= -5) { label = '割安'; cls = 'buy'; phrase = '安い水準です'; }
        else if (pct < 5) { label = '相場並み'; cls = 'fair'; phrase = 'ほぼ同水準です'; }
        else if (pct < 15) { label = 'やや割高'; cls = 'wait'; phrase = 'やや高い水準です'; }
        else { label = '割高'; cls = 'high'; phrase = '高い水準です'; }
        verdict = '<p class="price-check-verdict"><span class="badge ' + cls + '">' + label + '</span> ' +
          '<b>' + yen(price) + ' は' + basisLabel + '（' + yen(basis) + '）と比べて' +
          (pct > 0 ? '+' : '') + pct.toFixed(1) + '%で、' + phrase + '。</b></p>';
      }
      result.innerHTML = verdict + rows.join('');
    });
  });
})();
// モバイル用メニュー開閉（720px以下でのみボタンが表示される）
(function(){
  var btn = document.getElementById('menu-btn');
  var nav = document.getElementById('main-nav');
  if (!btn || !nav) return;
  btn.addEventListener('click', function(){
    var open = nav.classList.toggle('open');
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.setAttribute('aria-label', open ? 'メニューを閉じる' : 'メニューを開く');
    btn.textContent = open ? '✕' : '☰';
  });
})();
`;

function navHtml(active, mode) {
  const items = [
    ["home", "/", "ホーム"],
    ["all", "/all-card/", "カード一覧"],
    ["index", "/chart-index/", "指数"],
    ["mylist", "/mylist/", "ポートフォリオ"],
  ];
  // ユーティリティ/法務系はメニュー（サイドバー相当）に集約し、
  // トップページ本体には出さない（2026-12-06 社長指示）。
  // 2026-12-08 追加（社長指示）：姉妹サイトと案内もメニューへ集約する。
  // 既存メニュー項目の配置は変えず、追加分はポケカ相場方式のグループ
  // （区切り線＋小見出し＋テキスト行）で足す。姉妹サイトは今後増えて
  // いく前提で、1サイト1リンクの行を足すだけの形にする。
  const sisterGroup = `<div class="nav-sep"></div><div class="nav-subhead">姉妹サイト</div>`
    + SISTER_SITES.filter((s) => s.key !== "horoka")
        .map((s) => `<a class="nav-text" href="${s.url}">${s.name}</a>`).join("");
  const infoItems = [
    ["/about/", "このサイトについて"],
    ["/chart-index/about/", "指数の説明"],
    ["/pr/", "PR表記"],
    ["/privacy/", "プライバシーポリシー"],
    ["/contact/", "お問い合わせ"],
  ];
  const infoGroup = `<div class="nav-sep"></div>`
    + infoItems.map(([href, label]) =>
        `<a class="nav-text" href="${href}">${label}</a>`).join("");
  const main = items.map(([k, href, label]) =>
    `<a href="${href}"${k === active ? ' class="active"' : ""}>${label}</a>`
  ).join("") + sisterGroup + infoGroup;
  const icons = { home: "⌂", all: "▦", index: "↗", mylist: "★" };
  const bottom = items.map(([k, href, label]) =>
    `<a href="${href}"${k === active ? ' class="active"' : ""}><span class="ico">${icons[k]}</span>${label}</a>`
  ).join("");
  return { main, bottom,
    toggle: `<div class="mode-toggle"><a href="/"${mode === "card" ? ' class="active"' : ""}>通常</a><a href="/box/"${mode === "box" ? ' class="active"' : ""}>BOX</a></div>` };
}

// ---------- アセット版数（キャッシュバスター） ----------
// 版数は「ビルド日＋内容の SHA-256 先頭8桁」で機械生成する。
// 手書き版数（?v=20261206-2 等）は、修正時に上げ忘れると端末キャッシュの
// 古い app.js が残り続け、直したはずの不具合が「直っていない」ように
// 見える事故になる（2026-12-07 マイリスト★: CSS の版数だけ上げて
// app.js を上げ忘れた）。内容が変われば URL が必ず変わり、日次ビルド
// でもビルド日成分で毎日 URL が更新される。
const assetVer = (s) =>
  createHash("sha256").update(s).digest("hex").slice(0, 8);
const CSS_V = assetVer(CSS);
const APP_V = assetVer(APP_JS);
const ICON_DIR_V = path.join(BASE, "assets", "icon");
const ICON_SRC_TEXT = fs.existsSync(ICON_DIR_V)
  ? fs.readdirSync(ICON_DIR_V).filter((f) => f.endsWith(".b64")).sort()
      .map((f) => fs.readFileSync(path.join(ICON_DIR_V, f), "utf8")).join("")
  : "";
const ICON_V = assetVer(ICON_SRC_TEXT);
// ヘッダー画像も内容ハッシュで版数を付ける（2026-12-21）。
// 同一URLのまま画像を差し替えると、max-age=604800（7日）の
// ブラウザキャッシュが旧画像を持ち続け、差し替えが端末に届かない
// （ホロカ新ヘッダーが2日経っても社長スマホで旧版表示だった）。
const HEADER_SRC_TEXT = ["header.webp.b64", "header-800.webp.b64",
  "header-1200.webp.b64", "header-1600.webp.b64"]
  .map((f) => { const fp = path.join(BASE, "assets", f);
    return fs.existsSync(fp) ? fs.readFileSync(fp, "utf8") : ""; }).join("");
const HEADER_V = assetVer(HEADER_SRC_TEXT);

function layout({ title, desc, path: p, body, active = "", mode = "card",
                  extraHead = "", topPage = false }) {
  const fullTitle = title ? `${title} | ${SITE}` : SITE;
  const nav = navHtml(active, mode);
  // フッターには案内リンク・出典/免責文を置かない（2026-12-08 社長指示）。
  // 案内リンクはメニュー（navHtml）へ移設し、出典・免責の文章は
  // /about/ ページに集約した。フッター要素自体は下部ナビとの
  // クリアランス（padding）のため残す。
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(fullTitle)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${ORIGIN}${p}">
<meta property="og:title" content="${esc(fullTitle)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="${SITE}">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite","name":"${SITE}","url":"${ORIGIN}/"}</script>
<link rel="preconnect" href="https://pagead2.googlesyndication.com" crossorigin>
<link rel="preload" as="image" href="/assets/header.webp?v=${HEADER_V}" imagesrcset="/assets/header-800.webp?v=${HEADER_V} 800w, /assets/header-1200.webp?v=${HEADER_V} 1200w, /assets/header-1600.webp?v=${HEADER_V} 1600w, /assets/header.webp?v=${HEADER_V} 2240w" imagesizes="(max-width: 1600px) 100vw, 1600px" fetchpriority="high">
<link rel="stylesheet" href="/style.css?v=${CSS_V}">
<link rel="icon" href="/favicon.ico?v=${ICON_V}" sizes="any">
<link rel="icon" type="image/png" href="/favicon.png?v=${ICON_V}">
<link rel="apple-touch-icon" href="/apple-touch-icon.png?v=${ICON_V}">
<link rel="manifest" href="/site.webmanifest?v=${ICON_V}">
<meta name="theme-color" content="#f59e0b">
${extraHead}${ADSENSE_CODE ? ADSENSE_CODE + "\n" : ""}</head>
<body>
<header><div class="hero"><a href="/"><img src="/assets/header.webp?v=${HEADER_V}" srcset="/assets/header-800.webp?v=${HEADER_V} 800w, /assets/header-1200.webp?v=${HEADER_V} 1200w, /assets/header-1600.webp?v=${HEADER_V} 1600w, /assets/header.webp?v=${HEADER_V} 2240w" sizes="(max-width: 1600px) 100vw, 1600px" width="2240" height="1120" alt="${SITE}" fetchpriority="high" decoding="async"></a></div><div class="header-inner">
<div class="site-title"><a href="/">ホロカ<span class="accent">買取＆販売価格</span>観測所</a></div>
<button class="menu-btn" id="menu-btn" type="button" aria-label="メニューを開く" aria-expanded="false" aria-controls="main-nav">☰</button>
<nav class="main" id="main-nav">${nav.main}</nav>
${nav.toggle}
</div></header>
<main>
${adSlotDiv("top")}${withMidAds(body)}${adSlotDiv("bottom")}
</main>
<footer><div class="inner">
${p === "/" ? `<section style="margin:8px 0 4px;text-align:left"><h2 style="font-size:22px;font-weight:700;color:#1c1917;margin:0 0 10px">運営者のブログ</h2><p style="margin:0 0 8px"><a href="https://kurousagi-investor.com/" style="font-size:20px;color:#1a73e8;text-decoration:none">黒うさぎの秘密のアトリエ</a></p><p style="font-size:16px;color:#6b7280;line-height:1.6;margin:0">31歳で資産6,000万円を突破したとある投資家のブログ。海外旅行、トレカ投資、子育てなどセミリタイア生活のリアルを記録しています</p></section>` : ""}
</div></footer>
<nav class="bottom-nav">${nav.bottom}</nav>
<script src="/assets/app.js?v=${APP_V}"></script>
</body>
</html>`;
}

// ---------- 表示ヘルパー ----------
function chgBadge(pct, label = "") {
  if (pct == null) return "";
  const cls = pct > 0.05 ? "up" : pct < -0.05 ? "down" : "flat";
  const arrow = pct > 0.05 ? "▲" : pct < -0.05 ? "▼" : "―";
  const sign = pct > 0 ? "+" : "";
  return `<span class="chg ${cls}">${label}${arrow}${sign}${pct.toFixed(1)}%</span>`;
}
function sparkline(hist, w = 200, h = 40, color = "#f59e0b") {
  if (!hist.length) return "";
  const dates = dateRange(hist[0].date, today);
  const vals = dates.map((d) => valueAt(hist, d)).filter((v) => v != null);
  if (vals.length < 2) {
    return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><line x1="2" y1="${h / 2}" x2="${w - 2}" y2="${h / 2}" stroke="#e7e5e4" stroke-width="2" stroke-dasharray="4 4"/></svg>`;
  }
  const min = Math.min(...vals), max = Math.max(...vals);
  const span = max - min || 1;
  const pts = vals.map((v, i) =>
    `${(2 + i / (vals.length - 1) * (w - 4)).toFixed(1)},${(h - 3 - (v - min) / span * (h - 6)).toFixed(1)}`);
  const up = vals[vals.length - 1] >= vals[0];
  const stroke = color || (up ? "#dc2626" : "#2563eb");
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><polyline points="${pts.join(" ")}" fill="none" stroke="${stroke}" stroke-width="2"/></svg>`;
}
// サムネイルの表示サイズ（クラス→[幅, 高さ] px）。一覧内では全カード
// 同一サイズに固定する。CSS の .thumb* 規則と同じ値を、width/height
// 属性＋インライン style でも img に直接持たせる: 端末側に古い
// style.css がキャッシュされていると外部CSSだけでは効かず、自然
// サイズ（自前配信 452×630 等）がそのまま出て画面幅いっぱいに
// 広がる事故が起きたため（2026-12-06 社長実機指摘）。基準サイズは
// トップ高額ランキングの .thumb-l = 80×113（2位表示が正解と社長指定）。
const THUMB_SIZE = {
  thumb: [54, 76], "thumb-l": [80, 113],
  "thumb-s": [32, 45], "thumb-xs": [20, 28],
};
function thumbHtml(item, cls = "thumb") {
  const s = THUMB_SIZE[cls];
  const isMain = cls === "card-photo";
  const sizeAttr = s
    ? ` width="${s[0]}" height="${s[1]}" style="width:${s[0]}px;height:${s[1]}px;object-fit:cover"`
    : isMain ? ` width="190" height="268"` : "";
  const phStyle = s
    ? ` style="width:${s[0]}px;height:${s[1]}px;display:inline-flex;align-items:center;justify-content:center"`
    : "";
  if (item.image_url) {
    return `<img class="${cls}" src="${esc(item.image_url)}" alt="${esc([item.name, item.code, item.rarity].filter(Boolean).join(" ") + " カード画像")}" ${isMain ? `fetchpriority="high"` : `loading="lazy"`} decoding="async"${sizeAttr}>`;
  }
  return `<span class="${cls} ph"${phStyle}>画像なし</span>`;
}
// 判定バッジの描画。key="none"（価格未取得）は描画しない（2026-12-08
// 社長指示：在庫が無いだけなのに当サイトのエラーのように見えるため）。
// 判定そのもの（judge() の key/label の計算）は従来どおりで、変えるのは
// 描画だけ。
function judgeBadge(j, extra = "") {
  return j.key === "none" ? ""
    : `<span class="badge ${j.key}"${extra}>${esc(j.label)}</span>`;
}
// 品質ガード（PDCA 2026-12-13、全観測所共通）: 変動率バッジは
// カード行に表示する価格（表示価格）の横に出る。表示価格が無い
// （「—」）のに、別系列（買取等）の変動率だけが出ると「価格が
// 無いのに高騰」表示になる（アイカツ E1-79 社長指摘。原因は
// baseHist のフォールバック系列で chg を計算し、表示価格の有無を
// 選定・描画のどちらでも見ていなかったこと）。
// 対策は二重: (1) トレンド選定は表示価格があるカードだけ、
// (2) バッジ描画も表示価格が無ければ出さない。
function hasDispPrice(c) { return (c.sell?.price ?? c.sellKnown?.price ?? 0) > 0; }
function cardHtml(c, rank = null, thumbCls = "thumb", trend = null) {
  const bh = baseHist(c);
  // トレンド欄から呼ばれた場合のバッジ: 選定に使った期間（前日比 or
  // 週間比）の変動率を表示し、週間比のカードには「週間」タグを付ける。
  // 通常表示は従来どおり前日比（chg1）。
  const trendBadge = !hasDispPrice(c) ? "" : trend
    ? chgBadge(trend.pct) + (trend.weekly ? ` <span class="ptag">週間</span>` : "")
    : (hasDispPrice(c) ? chgBadge(c.chg1) : "");
  return `<div class="card">
<div class="card-top">${thumbHtml(c, thumbCls)}<div class="card-main">
<div class="name">${rank != null ? `<span class="rank-badge${rank <= 3 ? " r" + rank : ""}">${rank}</span>` : ""}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a></div>
<div class="code">${esc(c.code)}</div>
<span class="chip rarity">${esc(c.rarity)}</span><span class="chip">${esc(c.pack_name)}</span>
</div></div>
<div class="price-row"><span>販売価格</span><span><b>${yen(c.sell?.price ?? c.sellKnown?.price ?? null)}</b> ${trendBadge}</span></div>
<div class="price-row"><span>${c.buyDispLabel}</span><b>${yen(c.buyDisp?.price ?? null)}</b></div>
${sparkline(bh)}
${c.judge.key === "none" ? "" : `<div style="margin-top:8px">${judgeBadge(c.judge)}</div>`}
</div>`;
}
function boxHtml(b, rank = null) {
  return `<div class="card">
<div class="card-top">${thumbHtml(b)}<div class="card-main">
<div class="name">${rank != null ? `<span class="rank-badge${rank <= 3 ? " r" + rank : ""}">${rank}</span>` : ""}<a href="/box/${b.code}/">${esc(b.name)}</a></div>
<div class="code">${esc(b.code)}</div>
<span class="chip rarity">${esc(b.kind)}</span>
</div></div>
<div class="price-row"><span>販売価格</span><span><b>${b.cur ? yen(b.cur.price) : "—"}</b> ${chgBadge(b.chg1)}</span></div>
${b.listPrice ? `<div class="price-row"><span>定価</span><b>${yen(b.listPrice)}</b></div>` : ""}
<div class="price-row"><span>在庫</span><b>${b.cur?.stock == null ? "受付中" : b.cur.stock + "個"}</b></div>
${sparkline(b.hist)}
</div>`;
}
// 価格チャート（軸ラベル付き）。series: [{label,color,hist}]
function priceChart(series, { height = 220 } = {}) {
  const all = series.flatMap((s) => s.hist);
  if (!all.length) return "";
  const W = 880, H = height, PL = 74, PR = 12, PT = 12, PB = 26;
  const t0 = Date.parse(firstDate);
  // 記録が当日分しかない系列でも繰り越しの線が引けるよう、その
  // 場合のみ右端を1日分広げる（2026-12-07 アイプリで発生）。
  const needsPad = series.some((s) => {
    const r = s.hist.filter((h) => h.price != null && h.price > 0);
    return r.length && r[0].date >= today;
  });
  const t1 = Math.max(Date.parse(today), t0 + 86400000) + (needsPad ? 86400000 : 0);
  const prices = all.map((h) => h.price).filter((p) => p != null && p > 0);
  if (!prices.length) return ""; // 価格未公表のみの商品はグラフなし
  let min = Math.min(...prices), max = Math.max(...prices);
  if (min === max) { min = Math.floor(min * 0.9); max = Math.ceil(max * 1.1) || 1; }
  const pad = (max - min) * 0.08;
  min = Math.max(0, min - pad); max = max + pad;
  const x = (d) => PL + (Date.parse(d) - t0) / (t1 - t0) * (W - PL - PR);
  const y = (p) => PT + (1 - (p - min) / (max - min)) * (H - PT - PB);
  const grid = [0, 0.5, 1].map((f) => {
    const v = min + (max - min) * f;
    return `<line x1="${PL}" y1="${y(v)}" x2="${W - PR}" y2="${y(v)}" stroke="#f1ead9"/><text x="${PL - 6}" y="${y(v) + 4}" font-size="11" fill="#a8a29e" text-anchor="end">${yen(Math.round(v))}</text>`;
  }).join("");
  // 描画は「最後に価格が付いた記録を当日まで繰り越し」で行う。
  // 変化日だけ記録する方式では記録1件の系列が1点ポリラインになり
  // 線が見えなくなる事故があった（2026-12-07 社長指摘・比較ページ）。
  // NULL 行は価格なしへの状態変化マーカーで価格の「記録」ではない
  // ため読み飛ばし、実記録点にはドットを打って判読可能にする。
  const lines = series.map((s) => {
    const recs = s.hist.filter((h) => h.price != null && h.price > 0);
    if (!recs.length) return "";
    const chartVal = (d) => {
      let v = null;
      for (const h of s.hist) {
        if (h.date > d) break;
        if (h.price != null) v = h.price;
      }
      return v;
    };
    const dates = dateRange(recs[0].date, recs[0].date >= today ? addDays(today, 1) : today);
    const pts = dates.map((d) => `${x(d).toFixed(1)},${y(chartVal(d)).toFixed(1)}`);
    const dots = recs.map((h) =>
      `<circle cx="${x(h.date).toFixed(1)}" cy="${y(h.price).toFixed(1)}" r="4" fill="${s.color}" stroke="#fff" stroke-width="1.5"/>`);
    return `<polyline points="${pts.join(" ")}" fill="none" stroke="${s.color}" stroke-width="2.5"/>${dots.join("")}`;
  }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;background:#fff" role="img" aria-label="価格推移グラフ">
${grid}${lines}
<text x="${PL}" y="${H - 6}" font-size="11" fill="#a8a29e">${firstDate}</text>
<text x="${x(today)}" y="${H - 6}" font-size="11" fill="#a8a29e" text-anchor="end">${today}</text>
</svg>
<div class="legend">${series.filter((s) => s.hist.length).map((s) =>
  `<span><span class="sw" style="background:${s.color}"></span>${esc(s.label)}</span>`).join("")}</div>`;
}
// 指数チャート。series: [{date, value}]
function indexChart(series, color = "#d97706") {
  const pts0 = series.filter((s) => s.value != null);
  if (!pts0.length) return "";
  const W = 880, H = 240, PL = 56, PR = 12, PT = 12, PB = 26;
  const t0 = Date.parse(firstDate);
  const t1 = Math.max(Date.parse(today), t0 + 86400000);
  let min = Math.min(...pts0.map((s) => s.value));
  let max = Math.max(...pts0.map((s) => s.value));
  if (min === max) { min -= 1; max += 1; }
  const pad = (max - min) * 0.15;
  min -= pad; max += pad;
  const x = (d) => PL + (Date.parse(d) - t0) / (t1 - t0) * (W - PL - PR);
  const y = (v) => PT + (1 - (v - min) / (max - min)) * (H - PT - PB);
  const grid = [0, 0.5, 1].map((f) => {
    const v = min + (max - min) * f;
    return `<line x1="${PL}" y1="${y(v)}" x2="${W - PR}" y2="${y(v)}" stroke="#f1ead9"/><text x="${PL - 6}" y="${y(v) + 4}" font-size="11" fill="#a8a29e" text-anchor="end">${v.toFixed(1)}</text>`;
  }).join("");
  const pts = pts0.map((s) => `${x(s.date).toFixed(1)},${y(s.value).toFixed(1)}`);
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;background:#fff" role="img" aria-label="指数推移グラフ">
${grid}
<line x1="${PL}" y1="${y(100)}" x2="${W - PR}" y2="${y(100)}" stroke="#d6d3d1" stroke-dasharray="4 4"/>
<polyline points="${pts.join(" ")}" fill="none" stroke="${color}" stroke-width="2.5"/>
${pts0.map((s) => `<circle cx="${x(s.date).toFixed(1)}" cy="${y(s.value).toFixed(1)}" r="4" fill="${color}" stroke="#fff" stroke-width="1.5"/>`).join("")}
<text x="${PL}" y="${H - 6}" font-size="11" fill="#a8a29e">${firstDate}</text>
<text x="${W - PR}" y="${H - 6}" font-size="11" fill="#a8a29e" text-anchor="end">${today}</text>
</svg>`;
}

function writePage(relPath, html) {
  const full = path.join(DIST, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, html);
}
const sitemapUrls = [];
function page(relPath, urlPath, title, desc, body, opts = {}) {
  writePage(relPath, layout({ title, desc, path: urlPath, body, ...opts }));
  sitemapUrls.push(urlPath);
}

// ---------- トップ ----------
// 並び順のキーは表示する販売価格（sell ?? sellKnown）と必ず一致させる。
// 在庫0で最新価格が NULL のとき別ソース（買取目安）で代用すると、表示価格と
// 順位が矛盾する（2026-12-08 ラブカで社長発見：2位¥69,800／3位¥118,000 の逆転）。
const sellKey = (c) => c.sell?.price ?? c.sellKnown?.price ?? 0;
const bySellDesc = [...pubs].sort((a, b) => sellKey(b) - sellKey(a));
const byBuyDesc = [...pubs].sort((a, b) =>
  (b.buy?.price ?? 0) - (a.buy?.price ?? 0));
const byBuyKaitoriDesc = [...pubs].sort((a, b) =>
  (b.buyKaitori?.price ?? 0) - (a.buyKaitori?.price ?? 0));
const movers = pubs.filter((c) => c.hasImage && hasDispPrice(c) && c.chg1 != null && Math.abs(c.chg1) > 0.05);
// 高騰/下落は符号で分けてから並べる。混在プールの両端を切ると、片方向の
// 該当が8件未満（0件の日は特に）の日に反対向きのカードが混入する
// （2026-12-08 ラブカで社長発見：下落トレンド1位に +20.0% の上昇カード）。
// バッジ（chg1 の符号）と欄の向きが常に一致するよう、選定時点で分離する。
// 週間比での補充（2026-12-08 社長決定）: 前日比だけでは片方向が 0 件に
// なる日があり欄が空くため、前日比で 8 件に足りない分は週間比（chg7）
// から同符号のカードを変動幅順に補充する。chg7 は changePct(hist, 7) で
// 「7日前以前で最も新しい記録価格」と最新価格の比較（履歴が7日に満た
// ないカードは null で対象外）。前日比で載ったカードは重複させない。
// 補充カードはバッジ％を週間比に合わせ、「週間」タグで区別する
// （cardHtml の trend 引数）。選定結果は {c, pct, weekly} の配列。
const TREND_MAX = 8;
function trendPicks(sign) {
  const inSign = (v) => v != null && (sign > 0 ? v > 0.05 : v < -0.05);
  const picks = movers.filter((c) => inSign(c.chg1))
    .sort((a, b) => Math.abs(b.chg1) - Math.abs(a.chg1))
    .slice(0, TREND_MAX)
    .map((c) => ({ c, pct: c.chg1, weekly: false }));
  if (picks.length < TREND_MAX) {
    const used = new Set(picks.map((p) => p.c.code));
    const fill = pubs.filter((c) =>
      c.hasImage && hasDispPrice(c) && !used.has(c.code) && inSign(c.chg7f))
      .sort((a, b) => Math.abs(b.chg7f) - Math.abs(a.chg7f));
    for (const c of fill) {
      if (picks.length >= TREND_MAX) break;
      picks.push({ c, pct: c.chg7f, weekly: true });
    }
  }
  return picks;
}
const risers = trendPicks(1);
const fallers = trendPicks(-1);
// 再発防止ガード: 表示価格の無いカードがトレンドに混入したら警告
// （hasDispPrice フィルタが外れた場合に当日気づくため）。
for (const p of [...risers, ...fallers]) {
  if (!hasDispPrice(p.c)) {
    console.warn(`⚠⚠⚠ [品質ガード] 表示価格なしカードがトレンドに混入: ${p.c.code} ${p.c.name}`);
  }
}
// 空欄パネルの出し分け: 前日比・週間比のどちらかで変動が記録されて
// いれば「ありませんでした」、どちらの変動も無い観測初期だけ案内文。
const anyTrendMove = pubs.some((c) => c.hasImage &&
  ((c.chg1 != null && Math.abs(c.chg1) > 0.05) ||
   (c.chg7f != null && Math.abs(c.chg7f) > 0.05)));
// 価格変化が一度でも記録されたか（プレースホルダ文の出し分け用）。
// 変化の記録があるのに「記録され次第表示します」と出すのは誤り
// （2026-12-10 社長指摘）。anyTrendMove が false でも、記録自体は
// 存在するケース（変動が相殺されて現在値が開始時点と同水準等）を
// 拾うため、履歴そのものを見る。
const anyRecordedChange = pubs.some((c) => {
  const prices = baseHist(c).filter((h) => h.price != null)
    .map((h) => h.price);
  return prices.length > 1 &&
    Math.min(...prices) !== Math.max(...prices);
});
// 再発防止ガード: 履歴が2日以上あり価格変化の記録も存在するのに、
// トレンドが両方向とも空なら生成ロジック側の異常として警告する。
if (recordDays >= 2 && anyRecordedChange &&
    risers.length === 0 && fallers.length === 0) {
  console.warn("⚠⚠⚠ [品質ガード] 価格変化の記録があるのに高騰・下落トレンドが両方とも空です（トレンド生成ロジックの異常の可能性）");
}

const newest = [...pubs].filter((c) => c.hasImage).sort((a, b) =>
  b.first_seen.localeCompare(a.first_seen) ||
  (b.sell?.price ?? 0) - (a.sell?.price ?? 0)).slice(0, 8);
const indexChg = indexNow && indexPrev?.value
  ? (indexNow.value - indexPrev.value) / indexPrev.value * 100 : null;

// ---------- 姉妹サイト相互リンク（2026-12-07 社長承認、2026-12-08 拡張） ----------
// リンクはメニュー（navHtml）にのみ置く（2026-12-08 社長指示で本文の
// カード枠は廃止。姉妹サイトが今後増えていくため）。
// 2026-12-08 社長指示で相互リンク網を拡張：アイプリ観測所（2026-12-07公開済み）と
// 本家ブログ「黒うさぎの秘密のアトリエ」・「ポイ活ラボ」を追加。AIブログは対象外。
const SISTER_SITES = [
  { key: "rabuka", name: "ラブカ買取＆販売価格観測所", url: "https://rabuka.kurousagi-investor.com/", desc: "ラブライブ！カードゲーム（ラブカ）の販売価格・買取目安を毎日記録" },
  { key: "horoka", name: "ホロカ買取＆販売価格観測所", url: "https://horoka.kurousagi-investor.com/", desc: "ホロライブ オフィシャルカードゲーム（ホロカ）の販売価格・買取目安を毎日記録" },
  { key: "aikatsu", name: "アイカツカード買取＆相場観測所", url: "https://aikatsu.kurousagi-investor.com/", desc: "アイカツカードのフリマ相場・買取価格を毎日記録" },
  { key: "aipri", name: "アイプリカード買取＆相場観測所", url: "https://aipri.kurousagi-investor.com/", desc: "アイプリカードの買取価格・フリマ相場を毎日記録" },
  { key: "honke", name: "黒うさぎの秘密のアトリエ", url: "https://kurousagi-investor.com/", desc: "運営者の本家ブログ。資産運用とセミリタイアの記録" },
  { key: "poikatsu", name: "ポイ活ラボ", url: "https://poikatsu-lab.blog/", desc: "ポイ活のお得な紹介プログラムを横断比較するサイト" },
];
// ---------- クライアント用データ ----------
const clientData = {
  generated: today,
  cards: pubs.map((c) => ({
    code: c.code, name: c.name, rarity: c.rarity,
    img: c.image_url ?? null,
    pack: c.pack_name, packKey: c.pack_key,
    sell: c.sell?.price ?? null,
    sellDisp: c.sell?.price ?? c.sellKnown?.price ?? null,
    buy: c.buy?.price ?? null,
    buyK: c.buyKaitori?.price ?? null,
    buyDisp: c.buyDisp?.price ?? null,
    buyDispLabel: c.buyDispLabel,
    stock: c.sell?.stock ?? null,
    chg1: c.chg1, chg7: c.chg7, chg30: c.chg30,
    judgeKey: c.judge.key,
    // key="none"（価格未取得）のラベルはクライアントへも渡さない
    judgeLabel: c.judge.key === "none" ? "" : c.judge.label,
    url: `/card/${slug(c.code)}/`,
    hist: baseHist(c).map((h) => [h.date, h.price]),
  })),
  boxes: boxes.map((b) => ({
    code: b.code, name: b.name, kind: b.kind,
    img: b.image_url ?? null,
    price: b.cur?.price ?? null, stock: b.cur?.stock ?? null,
    chg1: b.chg1, chg7: b.chg7,
    url: `/box/${b.code}/`,
    hist: b.hist.map((h) => [h.date, h.price]),
  })),
};
const CARDS_DATA_JS =
  "window.HOROKA_DATA = " + JSON.stringify(clientData) + ";\n";
const DATA_V = assetVer(CARDS_DATA_JS);

page("index.html", "/", "",
  `ホロカ（ホロライブ オフィシャルカードゲーム）の販売価格・買取目安を毎日記録。収録${pubs.length}種、価格指数・高騰下落ランキング・買い時判定。`,
  `<div class="hero-panel">
<h1>最新のホロカ相場を、ひと目でチェック</h1>
<p>ホロライブ オフィシャルカードゲーム（ホロカ）の販売価格と買取目安を毎日記録し、価格の推移・高騰下落トレンド・買い時をカード別に確認できます。記録は${firstDate}開始、現在${recordDays}日分です。</p>
<div class="stats">
<div class="stat"><div class="num">${pubs.length.toLocaleString()}</div><div class="label">収録カード（種）</div></div>
<div class="stat"><div class="num">${todayStored.toLocaleString()}</div><div class="label">本日の変動記録（件）</div></div>
<div class="stat"><div class="num">${indexNow ? indexNow.value.toFixed(2) : "—"}</div><div class="label">ホロカ指数 ${chgBadge(indexChg)}</div></div>
<div class="stat"><div class="num">${recordDays}日</div><div class="label">観測日数（更新中）</div></div>
</div>
</div>

<h2>高額ランキング（販売価格）</h2>
<div class="cards">${bySellDesc.filter((c) => c.hasImage).slice(0, 12).map((c, i) => cardHtml(c, i + 1, "thumb-l")).join("")}</div>
<p><a href="/ranking/">高額ランキングをもっと見る →</a>　<a href="/all-card/">カード一覧で探す →</a></p>

<h2>高騰トレンド（${risers.some((p) => p.weekly) ? "前日比＋週間" : "前日比"}）</h2>
${risers.length
    ? `<div class="cards">${risers.map((p, i) => cardHtml(p.c, i + 1, "thumb", p)).join("")}</div>`
    : `<div class="panel muted">${anyTrendMove || anyRecordedChange ? "前日比で価格が上昇したカードはありませんでした。" : `観測${recordDays}日目のため、変動ランキングは価格の変化が記録され次第表示します（高騰・下落は履歴2日目以降に有効化）。`}</div>`}

<h2>下落トレンド（${fallers.some((p) => p.weekly) ? "前日比＋週間" : "前日比"}）</h2>
${fallers.length
    ? `<div class="cards">${fallers.map((p, i) => cardHtml(p.c, i + 1, "thumb", p)).join("")}</div>`
    : `<div class="panel muted">${anyTrendMove || anyRecordedChange ? "前日比で価格が下落したカードはありませんでした。" : `観測${recordDays}日目のため、変動ランキングは価格の変化が記録され次第表示します。`}</div>`}

<h2>新着収録カード<a class="more-link" href="/all-card/">もっと見る</a></h2>
<div class="hscroll hscroll-cards">${newest.map((c) => cardHtml(c)).join("")}</div>

<h2>弾から探す<a class="more-link" href="/pack/">もっと見る</a></h2>
<div class="hscroll hscroll-packs">${packList.map((p) =>
  `<div class="card"><div class="name"><a href="/pack/${p.key}/">${esc(p.name)}</a></div><div class="muted">${p.members.length}種収録</div></div>`).join("")}</div>

<h2>レアリティから探す<a class="more-link" href="/rarity/">もっと見る</a></h2>
<p>${rarityList.map(([r, ms]) =>
  `<a class="chip rarity" href="/rarity/${slug(r)}/">${esc(r)}（${ms.length}）</a>`).join(" ")}</p>

${(RAKUTEN_GOODS.items || []).length ? `<h2>ホロカ関連商品</h2>
<div class="hscroll hscroll-goods">${(RAKUTEN_GOODS.items || []).map((g) => goodsHtml(g)).join("")}</div>` : ""}`,
  { active: "home", topPage: true });

// ---------- カード一覧 ----------
page("all-card/index.html", "/all-card/", "ホロカ一覧｜カードの値段・買取価格・相場",
  `ホロカ収録${pubs.length}種の販売価格・買取目安一覧。検索・弾/レアリティ絞り込み・価格/変動率ソート。`,
  `<h1>カード一覧</h1>
<p class="muted">上位レアリティ中心に${pubs.length}種を収録。価格は${today}時点の記録です。</p>
<div class="controls">
<input type="search" id="q" placeholder="カード名・型番で検索（例：星街すいせい / SEC / hbp01）" aria-label="カード検索">
<select id="pack" aria-label="弾で絞り込み"><option value="">すべての弾</option>${packOptionGroups.map((g) =>
  `<option value="${esc(g.keys.join(","))}">${esc(g.name)}</option>`).join("")}</select>
<select id="rarity" aria-label="レアリティで絞り込み"><option value="">すべてのレアリティ</option>${rarityList.map(([r]) =>
  `<option value="${esc(r)}">${esc(r)}</option>`).join("")}</select>
<select id="sort" aria-label="並び替え">
<option value="sell-desc">販売価格が高い順</option>
<option value="sell-asc">販売価格が安い順</option>
<option value="buy-desc">買取価格が高い順</option>
<option value="chg-desc">変動率（前日比）が高い順</option>
<option value="chg-asc">変動率（前日比）が低い順</option>
<option value="name">名前順</option>
</select>
</div>
<p class="muted" id="count"></p>
<div class="cards" id="results"></div>
<p style="text-align:center;margin-top:18px"><button class="btn ghost" id="more" type="button">もっと見る</button></p>
<details style="margin-top:24px"><summary>収録カード全${pubs.length}種のリンク一覧</summary>
<ul>${[...pubs].sort((a, b) => a.name.localeCompare(b.name, "ja")).map((c) =>
  `<li><a href="/card/${slug(c.code)}/">${esc(c.name)}（${esc(c.code)}）の値段・販売価格・買取価格</a></li>`).join("")}</ul>
</details>
<script src="/assets/cards-data.js?v=${DATA_V}"></script>
<script>
(function(){
  var DATA = window.HOROKA_DATA.cards;
  var q = document.getElementById('q'), pack = document.getElementById('pack'),
      rarity = document.getElementById('rarity'), sort = document.getElementById('sort'),
      results = document.getElementById('results'), count = document.getElementById('count'),
      more = document.getElementById('more');
  var shown = 60, current = DATA;
  function yen(n){ return n==null ? '—' : '¥' + n.toLocaleString('ja-JP'); }
  function buyRow(c){
    return '<div class="price-row"><span>'+c.buyDispLabel+'</span><b>'+yen(c.buyDisp)+'</b></div>';
  }
  function chg(p){
    if (p==null) return '';
    var cls = p>0.05?'up':p<-0.05?'down':'flat';
    var arrow = p>0.05?'▲':p<-0.05?'▼':'―';
    return '<span class="chg '+cls+'">'+arrow+(p>0?'+':'')+p.toFixed(1)+'%</span>';
  }
  function spark(hist){
    if (!hist || hist.length<2) return '<svg class="spark" width="200" height="40" viewBox="0 0 200 40"><line x1="2" y1="20" x2="198" y2="20" stroke="#e7e5e4" stroke-width="2" stroke-dasharray="4 4"/></svg>';
    var vals = hist.map(function(h){return h[1];});
    var min = Math.min.apply(null,vals), max = Math.max.apply(null,vals), span = (max-min)||1;
    var pts = vals.map(function(v,i){ return (2+i/(vals.length-1)*196).toFixed(1)+','+(37-(v-min)/span*34).toFixed(1); }).join(' ');
    return '<svg class="spark" width="200" height="40" viewBox="0 0 200 40"><polyline points="'+pts+'" fill="none" stroke="#f59e0b" stroke-width="2"/></svg>';
  }
  function thumb(c){
    return c.img ? '<img class="thumb" width="54" height="76" style="width:54px;height:76px;object-fit:cover" src="'+c.img+'" alt="'+String((c.name||'')+' '+(c.code||'')+' '+(c.rarity||'')+' カード画像').replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;')+'" loading="lazy" decoding="async">'
                 : '<span class="thumb ph" style="width:54px;height:76px;display:inline-flex;align-items:center;justify-content:center">画像なし</span>';
  }
  function render(){
    count.textContent = current.length + '件';
    results.innerHTML = current.slice(0, shown).map(function(c){
      return '<div class="card"><div class="card-top">' + thumb(c) + '<div class="card-main">' +
      '<div class="name"><a href="'+c.url+'">'+c.name+'</a></div>' +
      '<div class="code">'+c.code+'</div>' +
      '<span class="chip rarity">'+c.rarity+'</span><span class="chip">'+c.pack+'</span></div></div>' +
      '<div class="price-row"><span>販売価格</span><span><b>'+yen(c.sellDisp)+'</b> '+(c.sellDisp==null?'':chg(c.chg1))+'</span></div>' +
      buyRow(c) +
      spark(c.hist) +
      (c.judgeKey==='none' ? '' : '<div style="margin-top:8px"><span class="badge '+c.judgeKey+'">'+c.judgeLabel+'</span></div>')+'</div>';
    }).join('');
    more.style.display = current.length > shown ? '' : 'none';
  }
  function apply(){
    function norm(v){ return String(v||'').toLowerCase().replace(/[\\s\u3000]+/g,''); }
    var s = norm(q.value);
    current = DATA.filter(function(c){
      if (pack.value && pack.value.split(',').indexOf(c.packKey) < 0) return false;
      if (rarity.value && c.rarity !== rarity.value) return false;
      if (s && norm(c.name).indexOf(s)<0 && norm(c.code).indexOf(s)<0 &&
          norm(c.rarity)!==s && norm(c.pack).indexOf(s)<0) return false;
      return true;
    });
    var key = sort.value;
    current.sort(function(a,b){
      if (key==='sell-desc') return (b.sellDisp??-1)-(a.sellDisp??-1);
      if (key==='sell-asc') return (a.sellDisp??1e12)-(b.sellDisp??1e12);
      if (key==='buy-desc') return (b.buyDisp??-1)-(a.buyDisp??-1);
      if (key==='chg-desc') return (b.chg1??-1e9)-(a.chg1??-1e9);
      if (key==='chg-asc') return (a.chg1??1e9)-(b.chg1??1e9);
      return a.name.localeCompare(b.name,'ja');
    });
    shown = 60;
    render();
  }
  [q,pack,rarity,sort].forEach(function(el){ el.addEventListener('input', apply); el.addEventListener('change', apply); });
  more.addEventListener('click', function(){ shown += 60; render(); });
  apply();
})();
</script>`,
  { active: "all" });

// ---------- 指数 ----------

// 入れ替え履歴・市況解説（データから自動生成）:
// 組み入れ日ごとに指数値・変化・1位交代・新規組み入れ上位・除外を出す。
function indexHistoryHtml(priceLabel) {
  const fmtChg = (cur, past) => {
    if (cur == null || past == null || past === 0) return "—";
    const pt = cur - past;
    const pct = pt / past * 100;
    const sign = pt > 0 ? "+" : "";
    return `${sign}${pt.toFixed(2)}（${sign}${pct.toFixed(1)}%）`;
  };
  const cardLink = (m) => `<a href="/card/${slug(m.card.code)}/">${esc(m.card.name)}</a>（${yen(m.basePrice)}）`;
  const entries = indexSegments.map((seg, i) => {
    const prev = i > 0 ? indexSegments[i - 1] : null;
    const total = seg.members.reduce((sum, m) => sum + m.basePrice, 0);
    const value = indexDivisor > 0 ? Math.round(total / indexDivisor * 10000) / 100 : null;
    const seriesIdx = indexSeries.findIndex((s) => s.date === seg.start);
    const prevDayValue = seriesIdx > 0 ? indexSeries[seriesIdx - 1].value : null;
    const prevTotal = prev ? prev.members.reduce((sum, m) => sum + m.basePrice, 0) : null;
    const prevValue = prev && indexDivisor > 0 ? Math.round(prevTotal / indexDivisor * 10000) / 100 : null;
    const top = seg.members[0] || null;
    const prevTop = prev ? (prev.members[0] || null) : null;
    const prevCodes = new Set(prev ? prev.members.map((m) => m.card.code) : []);
    const codes = new Set(seg.members.map((m) => m.card.code));
    const entrants = prev ? seg.members.filter((m) => !prevCodes.has(m.card.code)) : seg.members.slice();
    const excluded = prev ? prev.members.filter((m) => !codes.has(m.card.code)) : [];
    let commentary;
    if (!prev) {
      commentary = `初回組み入れ。基準日の上位${seg.members.length}枚の総額${yen(total)}を除数として固定した。1位は${top ? esc(top.card.name) : "—"}（${top ? yen(top.basePrice) : "—"}）。`;
    } else {
      const parts = [];
      if (top && prevTop && top.card.code !== prevTop.card.code) {
        let tenure = 0;
        for (let j = i - 1; j >= 0; j--) {
          const t = indexSegments[j].members[0];
          if (t && t.card.code === prevTop.card.code) tenure++;
          else break;
        }
        parts.push(tenure >= 2
          ? `今回は長らく1位だった${esc(prevTop.card.name)}を${esc(top.card.name)}が超えた。`
          : `今回は前回1位だった${esc(prevTop.card.name)}を${esc(top.card.name)}が超えた。`);
      } else if (top) {
        parts.push(`1位は${esc(top.card.name)}が維持した。`);
      }
      if (prevDayValue != null && value != null) {
        parts.push(`入れ替え前日の指数${prevDayValue.toFixed(2)}から${value.toFixed(2)}へ${fmtChg(value, prevDayValue)}動いた。組み入れ総額は${yen(total)}で、除数は基準日の総額${yen(indexDivisor)}のまま固定しているため、総額の増減がそのまま指数に表れる。`);
      }
      parts.push(`新規組み入れ${entrants.length}種、除外${excluded.length}種。`);
      commentary = parts.join("");
    }
    return { seg, prev, total, value, prevDayValue, prevValue, entrants, excluded, commentary };
  });
  const rows = entries.slice().reverse().map((e) => `<div class="panel" style="margin-top:12px">
<h3>${e.seg.start}組み入れ</h3>
<p>指数値 <b>${e.value != null ? e.value.toFixed(2) : "—"}</b>（入れ替え前日比 ${fmtChg(e.value, e.prevDayValue)}／前回組み入れ時比 ${fmtChg(e.value, e.prevValue)}）</p>
<p>${e.commentary}</p>
<p><b>新規組み入れ上位：</b>${e.entrants.length ? e.entrants.slice(0, 5).map(cardLink).join("、") : "なし"}</p>
<p><b>除外されたカード：</b>${e.excluded.length ? e.excluded.slice(0, 5).map(cardLink).join("、") : "なし"}</p>
</div>`).join("\n");
  return `<h2>入れ替え履歴・市況解説</h2>
<p class="muted">組み入れのたびに、指数が跳ねた理由が分かるよう、組み入れ日・指数値・前回からの変化・1位の交代・新規組み入れ上位・除外されたカードを価格データから自動生成しています（${priceLabel}基準）。</p>
${rows}`;
}

function indexStats(series) {
  const vals = series.filter((s) => s.value != null);
  if (!vals.length) return "";
  const cur = vals[vals.length - 1].value;
  const chg = (days) => {
    const past = vals.filter((s) => s.date <= addDays(today, -days)).pop();
    if (!past || vals[0].date > addDays(today, -days)) return null;
    return (cur - past.value) / past.value * 100;
  };
  return `<div class="stats">
<div class="stat"><div class="num">${cur.toFixed(2)}</div><div class="label">現在値（${today}）</div></div>
<div class="stat"><div class="num">${chgBadge(chg(1)) || "—"}</div><div class="label">前日比</div></div>
<div class="stat"><div class="num">${chgBadge(chg(7)) || "—"}</div><div class="label">7日変動</div></div>
<div class="stat"><div class="num">${chgBadge(chg(30)) || "—"}</div><div class="label">30日変動</div></div>
</div>`;
}

page("chart-index/index.html", "/chart-index/", "ホロカ指数｜カード価格指数・相場の動き",
  `ホロカ販売価格上位${INDEX_SIZE}種の価格指数。組み入れは毎週月曜、指数は毎日更新。除数は基準日の総額で固定。基準日${firstDate}=100。`,
  `<h1>ホロカ指数</h1>
<p class="muted">除数は基準日の総額で固定、組み入れは毎週更新、指数は毎日更新します。在庫切れで当日価格が取れないカードも、直近価格で組み入れ判定と総額計算に入れます（価格が一度も取れていないカードだけ除外）。組み入れ（構成銘柄の入れ替え）は毎週月曜にその時点の販売価格上位${indexMembers.length}種へ更新し、指数値は「現在の組み入れ${indexMembers.length}枚の総額 ÷ 基準日（${firstDate}）の上位${INDEX_SIZE}枚の総額 × 100」で計算します。基準日＝100、除数（基準日の総額）は${yen(indexDivisor)}で固定し、現在は${indexSegmentStart}組み入れ分です。<a href="/chart-index/about/">指数の定義・計算方法 →</a></p>
${indexStats(indexSeries)}
<div class="panel" style="margin-top:16px">${indexChart(indexSeries)}</div>
${indexHistoryHtml("販売価格")}
<h2>構成銘柄（${indexSegmentStart}組み入れ・販売価格上位${indexMembers.length}種）</h2>
<table><tr><th>カード</th><th>レアリティ</th><th>組み入れ日価格</th><th>現在価格</th><th>価格比</th></tr>
${indexMembers.map((m) => {
    const cur = valueAt(m.hist, today);
    const ratio = cur != null && cur > 0 ? cur / m.basePrice : null;
    return `<tr><td><a href="/card/${slug(m.card.code)}/">${esc(m.card.name)}</a><div class="code small muted">${esc(m.card.code)}</div></td><td>${esc(m.card.rarity)}</td><td>${yen(m.basePrice)}</td><td>${yen(cur)}</td><td>${ratio != null ? (ratio * 100).toFixed(1) : "—"}</td></tr>`;
  }).join("")}
</table>`,
  { active: "index" });

page("chart-index/about/index.html", "/chart-index/about/", "指数の説明",
  "ホロカ指数とBOX指数の定義・計算方法・構成銘柄の選定基準。",
  `<h1>指数の説明</h1>
<h2>ホロカ指数とは</h2>
<p>ホロカ指数は、ホロライブ オフィシャルカードゲームの高額カード全体の相場の動きをひとつの数字で表すための価格指数です。基準日（観測開始日の${firstDate}）を100とし、その後の価格変動を表します。</p>
<h2>計算方法</h2>
<ul>
<li><b>構成銘柄</b>：毎週月曜に、その時点で販売価格（カードラボ）が記録されたカードのうち、価格上位${INDEX_SIZE}種へ入れ替えます。組み入れ日に価格が無いカードは構成に入れません。</li>
<li><b>指数値</b>：現在の組み入れ${INDEX_SIZE}枚の総額 ÷ 基準日の上位${INDEX_SIZE}枚の総額 × 100 です。除数は基準日の総額で固定、組み入れは毎週更新、指数は毎日更新します。在庫切れで当日価格が取れないカードも、直近価格で組み入れ判定と総額計算に入れます（価格が一度も取れていないカードだけ除外）。基準日（${firstDate}）の総額${yen(indexDivisor)}を除数として固定し、銘柄入れ替えの際も除数は調整しません。そのため、入れ替えで組み入れ銘柄の総額が基準日の2倍になれば、指数は200になります。</li>
<li><b>価格の扱い</b>：価格は変化した日だけ記録するため、記録の無い日は前回記録の価格をその日の価格として扱います。在庫切れでも店舗に価格が残っている場合はその価格を使います。</li>
<li><b>更新</b>：組み入れは毎週月曜、指数値は毎日更新します（1日1回、価格記録と同時に再計算）。除数は基準日の総額で固定です。在庫切れでも直近価格で計算します。</li>
</ul>
<h2>BOX指数とは</h2>
<p>BOX指数は、未開封BOX・デッキ全${boxes.length}種を構成銘柄とする同様の指数です。基準日＝100、各銘柄の価格比の単純平均で計算します。未開封品は定価近辺で価格が動きにくいため、指数も緩やかな動きになります。</p>
<h2>注意</h2>
<p>指数は相場の方向感をつかむための目安です。個別カードの売買判断は、各カードページの価格推移と買い時判定をあわせてご覧ください。価格データの出典は<a href="/about/">このサイトについて</a>をご覧ください。</p>`,
  { active: "index" });

// ---------- BOX ----------
page("box/index.html", "/box/", "未開封BOX・デッキ相場",
  `ホロカ未開封BOX・スタートデッキ全${boxes.length}種の販売価格一覧と価格推移。`,
  `<h1>未開封BOX・デッキ相場</h1>
<p class="muted">カードラボの販売価格を毎日記録しています。収録${boxes.length}種、記録は${firstDate}開始・現在${recordDays}日分。</p>
<div class="stats">
<div class="stat"><div class="num">${boxes.length}</div><div class="label">収録BOX・デッキ（種）</div></div>
<div class="stat"><div class="num">${boxIndexNow ? boxIndexNow.value.toFixed(2) : "—"}</div><div class="label">BOX指数</div></div>
<div class="stat"><div class="num">${recordDays}日</div><div class="label">観測日数（更新中）</div></div>
</div>
<p style="margin-top:14px"><a class="btn ghost" href="/box/chart-index/">BOX指数を見る →</a></p>
<h2>BOX・デッキ一覧（価格の高い順）</h2>
<div class="cards">${boxes.map((b, i) => boxHtml(b, i + 1)).join("")}</div>`,
  { mode: "box" });

page("box/chart-index/index.html", "/box/chart-index/", "BOX指数",
  `ホロカ未開封BOX・デッキ全${boxes.length}種の価格指数。基準日${firstDate}=100。`,
  `<h1>BOX指数</h1>
<p class="muted">未開封BOX・デッキ全${boxIndexMembers.length}種を構成銘柄とし、各商品の価格比の平均を指数化したものです。基準日（${firstDate}）＝100。<a href="/chart-index/about/">指数の定義・計算方法 →</a></p>
${indexStats(boxIndexSeries)}
<div class="panel" style="margin-top:16px">${indexChart(boxIndexSeries, "#2563eb")}</div>
<h2>構成銘柄</h2>
<table><tr><th>商品</th><th>種別</th><th>組み入れ日価格</th><th>現在価格</th><th>価格比</th></tr>
${boxIndexMembers.map((m) => {
    const cur = valueAt(m.hist, today);
    const ratio = cur != null ? cur / m.basePrice : null;
    return `<tr><td><a href="/box/${m.box.code}/">${esc(m.box.name)}</a></td><td>${esc(m.box.kind)}</td><td>${yen(m.basePrice)}</td><td>${yen(cur)}</td><td>${ratio != null ? (ratio * 100).toFixed(1) : "—"}</td></tr>`;
  }).join("")}
</table>`,
  { mode: "box" });

for (const b of boxes) {
  const hist = b.hist;
  const prices = hist.map((h) => h.price).filter((p) => p != null && p > 0); // ¥0/価格なし記録を統計に入れない
  page(`box/${b.code}/index.html`, `/box/${b.code}/`,
    `${b.name} の価格`,
    `${b.name}（未開封${b.kind}）の販売価格と価格推移。`,
    `<h1>${esc(b.name)}</h1>
<p><span class="chip rarity">${esc(b.kind)}</span><span class="chip">未開封</span></p>
<p>${thumbHtml(b, "card-photo")}</p>
<div class="grid2">
<div class="card"><div class="muted">販売価格（カードラボ）</div>
<div class="big-price">${b.cur ? yen(b.cur.price) : "—"}</div>
<div class="muted small">${b.cur ? `在庫 ${b.cur.stock == null ? "受付中" : b.cur.stock + "個"}／${b.cur.date}記録` : ""} ${chgBadge(b.chg1, "前日比 ")}</div></div>
<div class="card"><div class="muted">統計</div>
<div class="price-row"><span>最安</span><b>${prices.length ? yen(Math.min(...prices)) : "—"}</b></div>
<div class="price-row"><span>最高</span><b>${prices.length ? yen(Math.max(...prices)) : "—"}</b></div>
<div class="price-row"><span>日数加重平均</span><b>${yen(weightedAvg(hist))}</b></div>
<div class="price-row"><span>7日変動</span><span>${chgBadge(b.chg7) || "—"}</span></div>
<div class="price-row"><span>30日変動</span><span>${chgBadge(b.chg30) || "—"}</span></div>${b.listPrice ? `
<div class="price-row"><span>定価（メーカー希望小売価格）</span><b>${yen(b.listPrice)}（税込）</b></div>
<div class="price-row"><span>定価比</span><span>${chgBadge(b.cur && b.cur.price != null ? (b.cur.price / b.listPrice - 1) * 100 : null) || "—"}</span></div>` : ""}</div>
</div>
<p style="margin-top:14px"><button class="btn ghost" type="button" data-mylist="${esc(b.code)}">☆ ポートフォリオに追加</button>
<a class="btn ghost" href="/box/">BOX一覧へ</a></p>
<h2>販売価格の推移</h2>
<div class="panel">${priceChart([{ label: "販売価格（カードラボ）", color: "#2563eb", hist }])}</div>
<table><tr><th>記録日</th><th>価格</th><th>在庫</th></tr>
${[...hist].reverse().map((h) =>
  `<tr><td>${h.date}</td><td>${yen(h.price)}</td><td>${h.stock == null ? "受付中" : h.stock + "個"}</td></tr>`).join("")}
</table>
<p class="muted small">価格は変化した日だけ記録しています。記録の無い日は前回記録と同価格です。観測開始 ${b.first_seen}／最終確認 ${b.last_seen}。出典：<a href="https://www.c-labo-online.jp/" rel="nofollow">カードラボ</a>。</p>`,
    { mode: "box" });
}

// ---------- ポートフォリオ（旧マイリスト。URL /mylist/ と保存キーは互換維持） ----------
page("mylist/index.html", "/mylist/", "ポートフォリオ",
"気になるホロカカード・BOXを登録して価格と合計をまとめてチェック。",
`<h1>ポートフォリオ</h1>
<p class="muted">カード・BOXページの「ポートフォリオに追加」で登録した商品をここでまとめて確認できます。登録内容はこの端末のブラウザ内にだけ保存されます。</p>
<div id="totals" class="panel" style="display:none"></div>
<div id="undo" class="panel" style="display:none"></div>
<div id="empty" class="panel muted" style="display:none">まだ登録がありません。<a href="/all-card/">カード一覧</a>や<a href="/box/">BOX一覧</a>から気になる商品を追加してください。</div>
<div id="sortbar" style="display:none;margin:14px 0 10px;align-items:center;gap:8px;flex-wrap:wrap">
<label for="sort-select"><b>並び替え</b></label>
<select id="sort-select" style="padding:8px 10px;font-size:16px;border:1px solid #ddd6c4;border-radius:10px;background:#fff">
<option value="registered">登録順</option>
<option value="sell-desc">販売価格が高い順</option>
<option value="sell-asc">販売価格が低い順</option>
<option value="buy-desc">買取価格が高い順</option>
<option value="buy-asc">買取価格が低い順</option>
</select>
</div>
<div class="cards" id="results"></div>
<div class="panel" style="margin-top:14px">
<p style="margin:0 0 6px"><b>共有・引き継ぎ用URL</b></p>
<p class="muted small" style="margin:0 0 8px">登録リストはこの端末のブラウザ内に保存されます。下のURLをブックマークやメモに残しておくと、ブラウザや端末を変えても、そのURLを開くだけで今のリストを復元できます。</p>
<input type="text" id="share-url" readonly value="" style="width:100%;box-sizing:border-box;padding:8px">
</div>
<script src="/assets/cards-data.js?v=${DATA_V}"></script>
<script>
(function(){
var cards = {}; window.HOROKA_DATA.cards.forEach(function(c){ cards[c.code]=c;});
var boxes = {}; window.HOROKA_DATA.boxes.forEach(function(b){ boxes[b.code]=b;});
// 引き継ぎURL（?c=コード列）で開かれたら、そのリストを現在のブラウザへ
// 復元する（2026-12-22 社長指示でラブカから横展開。ラブカは2026-12-10実装）。
// 保存キーは app.js の KEY（horoka-mylist）と一致させること。
// 復元後はパラメータを消し、再読み込みで再適用されないようにする。
try {
  if (typeof location !== 'undefined' && location.search) {
    var cm = /[?&]c=([^&]*)/.exec(location.search);
    if (cm) {
      var restored = decodeURIComponent(cm[1]).split(',').filter(function(x){ return cards[x] || boxes[x]; });
      try { localStorage.setItem('horoka-mylist', JSON.stringify(restored)); } catch(e) {}
      if (typeof history !== 'undefined' && history.replaceState) history.replaceState(null, '', location.pathname);
    }
  }
} catch(e) {}
var lastRemoved = null;
var results = document.getElementById('results'), empty = document.getElementById('empty');
// 並び替え（2026-12-20 社長指摘でラブカから横展開。ラブカは2026-12-13実装）：
// 登録順（従来）を残し、販売価格・買取価格の高額順／低額順を選べる。
// 選択は端末内に保存する。価格が無いものは方向によらず最後に置き、
// 同額は登録順を保つ。
var SORT_KEY = 'horoka-mylist-sort';
var sortMode = 'registered';
try { sortMode = localStorage.getItem(SORT_KEY) || 'registered'; } catch(e) {}
if (['registered','sell-desc','sell-asc','buy-desc','buy-asc'].indexOf(sortMode) < 0) sortMode = 'registered';
var sortSelect = document.getElementById('sort-select');
if (sortSelect) {
sortSelect.value = sortMode;
sortSelect.addEventListener('change', function(){
sortMode = sortSelect.value;
try { localStorage.setItem(SORT_KEY, sortMode); } catch(e) {}
render();
});
}
function priceOf(code, kind){
if (cards[code]) return kind === 'buy' ? cards[code].buyDisp : cards[code].sellDisp;
if (boxes[code]) return kind === 'buy' ? null : boxes[code].price;
return null;
}
function sortedList(list){
if (sortMode === 'registered') return list;
var kind = sortMode.indexOf('buy') === 0 ? 'buy' : 'sell';
var dir = sortMode.slice(-4) === 'desc' ? -1 : 1;
return list.map(function(code, i){ return { code: code, i: i, p: priceOf(code, kind) }; })
.sort(function(a, b){
if (a.p == null && b.p == null) return a.i - b.i;
if (a.p == null) return 1;
if (b.p == null) return -1;
return a.p !== b.p ? (a.p - b.p) * dir : a.i - b.i;
}).map(function(x){ return x.code; });
}
function yen(n){ return n==null? '—': '¥' + n.toLocaleString('ja-JP');}
function buyRow(c){
return '<div class="price-row"><span>'+c.buyDispLabel+'</span><b>'+yen(c.buyDisp)+'</b></div>';
}
function chg(p){
if (p==null) return '';
var cls = p>0.05?'up':p<-0.05?'down':'flat';
var arrow = p>0.05?'▲':p<-0.05?'▼':'―';
return '<span class="chg '+cls+'">'+arrow+(p>0?'+':'')+p.toFixed(1)+'%</span>';
}
function thumb(x){
return x.img ? '<img class="thumb" width="54" height="76" style="width:54px;height:76px;object-fit:cover" src="'+x.img+'" alt="'+String((x.name||'')+' '+(x.code||'')+' '+(x.rarity||'')+' カード画像').replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;')+'" loading="lazy" decoding="async">'
             : '<span class="thumb ph" style="width:54px;height:76px;display:inline-flex;align-items:center;justify-content:center">画像なし</span>';
}
function render(){
var list = window.HorokaMylist.list();
empty.style.display = list.length? 'none': '';
// 合計表示（2026-12-08 社長指示）：販売価格は表示用 sellDisp（在庫0時は
// 最直近の在庫あり価格。BOXは販売価格）、買取価格は表示用 buyDisp
// （実買取優先・無ければ買取目安）。価格が無いものは合計に含めず、
// 対象外の件数を注記する。BOXは買取価格の取り扱い自体が無いため
// 買取合計の対象外（件数にも数えない）。
var totals = document.getElementById('totals');
if (totals) {
var sellSum = 0, buySum = 0, sellMiss = 0, buyMiss = 0, hasBox = false;
list.forEach(function(code){
if (cards[code]) {
var c = cards[code];
if (c.sellDisp != null) sellSum += c.sellDisp; else sellMiss++;
if (c.buyDisp != null) buySum += c.buyDisp; else buyMiss++;
} else if (boxes[code]) {
hasBox = true;
if (boxes[code].price != null) sellSum += boxes[code].price; else sellMiss++;
}
});
totals.style.display = list.length? '': 'none';
var note = '登録 ' + list.length + ' 件の合計です。';
var miss = [];
if (sellMiss) miss.push('販売価格なし ' + sellMiss + ' 件');
if (buyMiss) miss.push('買取価格なし ' + buyMiss + ' 件');
if (miss.length) note += '（' + miss.join('・') + ' は合計に含めていません）';
if (hasBox) note += ' BOXは買取価格の取り扱いがないため、買取価格の合計には含めていません。';
totals.innerHTML = '<div class="price-row"><span>販売価格の合計</span><b>' + yen(sellSum) + '</b></div>' +
'<div class="price-row"><span>買取価格の合計</span><b>' + yen(buySum) + '</b></div>' +
'<p class="muted small" style="margin:6px 0 0">' + note + '</p>';
}
// 引き継ぎURLは現在のリスト内容で常に更新する
var shareInput = document.getElementById('share-url');
if (shareInput && typeof location !== 'undefined') {
shareInput.value = location.origin + '/mylist/?c=' + list.map(function(x){ return encodeURIComponent(x); }).join(',');
}
// 「外す」の誤操作対策：削除直後は「元に戻す」を出す（確認ダイアログで
// 作業を止めない形。2026-12-22 社長指示でラブカから横展開）
var undo = document.getElementById('undo');
if (undo) {
if (lastRemoved && list.indexOf(lastRemoved) < 0) {
var removedName = (cards[lastRemoved] && cards[lastRemoved].name) || (boxes[lastRemoved] && boxes[lastRemoved].name) || lastRemoved;
undo.style.display = '';
undo.innerHTML = '「' + removedName + '」を外しました。<button class="btn ghost" type="button" data-undo="1" style="padding:4px 12px;font-size:12px;margin-left:8px">元に戻す</button>';
var undoBtns = undo.querySelectorAll('[data-undo]');
if (undoBtns.length) undoBtns[0].addEventListener('click', function(){
window.HorokaMylist.toggle(lastRemoved);
lastRemoved = null;
render();
});
} else {
undo.style.display = 'none';
undo.innerHTML = '';
}
}
var sortbar = document.getElementById('sortbar');
if (sortbar) sortbar.style.display = list.length > 1 ? 'flex' : 'none';
results.innerHTML = sortedList(list).map(function(code){
if (cards[code]) {
var c = cards[code];
return '<div class="card"><div class="card-top">' + thumb(c) + '<div class="card-main">' +
'<div class="name"><a href="'+c.url+'">'+c.name+'</a></div>' +
'<div class="code">'+c.code+'</div>' +
'<span class="chip rarity">'+c.rarity+'</span><span class="chip">'+c.pack+'</span></div></div>' +
'<div class="price-row"><span>販売価格</span><span><b>'+yen(c.sellDisp)+'</b> '+(c.sellDisp==null?'':chg(c.chg1))+'</span></div>' +
buyRow(c) +
'<div style="margin-top:8px">'+(c.judgeKey==='none'?'':'<span class="badge '+c.judgeKey+'">'+c.judgeLabel+'</span> ') +
'<button class="btn ghost" type="button" data-remove="'+code+'" style="padding:4px 12px;font-size:12px">外す</button></div></div>';
}
if (boxes[code]) {
var b = boxes[code];
return '<div class="card"><div class="card-top">' + thumb(b) + '<div class="card-main">' +
'<div class="name"><a href="'+b.url+'">'+b.name+'</a></div>' +
'<span class="chip rarity">'+b.kind+'</span></div></div>' +
'<div class="price-row"><span>販売価格</span><span><b>'+yen(b.price)+'</b> '+chg(b.chg1)+'</span></div>' +
'<div style="margin-top:8px"><button class="btn ghost" type="button" data-remove="'+code+'" style="padding:4px 12px;font-size:12px">外す</button></div></div>';
}
return '';
}).join('');
results.querySelectorAll('[data-remove]').forEach(function(btn){
btn.addEventListener('click', function(){
lastRemoved = btn.getAttribute('data-remove');
window.HorokaMylist.toggle(lastRemoved);
render();
});
});
}
// app.js（HorokaMylist の定義）はレイアウト末尾で読み込まれるため、
// 初回描画は DOMContentLoaded まで遅延させる（実行順バグ修正 2026-12-07）。
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
else render();
})();
</script>`,
{ active: "mylist"});

// 関連カード内部リンク（2026-12-12 社長指示）: カード詳細ページから
// 同じキャラクター名・同じカード名のカード、同じ型番系（パラレル等の
// 仕様違い）、名前包含（例: グレイモン⊂メタルグレイモン）、同じ弾・
// 同じレアリティのカードへ内部リンクを張り、クロールとインデックスを
// 助ける。リンク先は公開カード（pubs）のみで、実在するページだけを指す。
// 同弾・同レアリティ枠は型番順の近傍を選ぶことで、人気カードへの集中
// ではなく全カードページへ被リンクが分散する形にする。
let relatedIndex = null;
function relatedCardsHtml(c) {
  const coreName = (name) => String(name ?? "").normalize("NFKC")
    .replace(/[（(][^）)]*[）)]/g, "").replace(/【[^】]*】/g, "")
    .replace(/\s+/g, "").trim();
  const PAREN_STOP = new Set(["サイン", "パラレル", "EX", "通常", "特典"]);
  const parenName = (name) => {
    const m = String(name ?? "").normalize("NFKC").match(/[（(]([^）)]+)[）)]/);
    const v = m ? m[1].replace(/\s+/g, "") : "";
    return PAREN_STOP.has(v) ? "" : v;
  };
  const setKey = (x) => x.pack_key ?? x.series ?? x.set_code ?? x.product ?? "";
  const variantKey = (x) => x.base_code ?? x.card_code ?? "";
  if (!relatedIndex) {
    const byCore = new Map(), byParen = new Map(), byVariant = new Map(),
      bySetRarity = new Map(), bySet = new Map(), coreSet = new Set();
    const push = (map, key, x) => {
      if (!key) return;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(x);
    };
    for (const x of pubs) {
      x._core = coreName(x.name);
      x._paren = parenName(x.name);
      push(byCore, x._core, x);
      push(byParen, x._paren, x);
      push(byVariant, variantKey(x), x);
      push(bySetRarity, `${setKey(x)}|${x.rarity ?? ""}`, x);
      push(bySet, setKey(x), x);
      if (x._core.length >= 3) coreSet.add(x._core);
    }
    const byCodeSort = (a, b) => String(a.code).localeCompare(String(b.code));
    for (const map of [byCore, byParen, byVariant, bySetRarity, bySet])
      for (const list of map.values()) list.sort(byCodeSort);
    const contains = new Map();
    const coreList = [...coreSet];
    for (const core of coreList) {
      const hits = coreList
        .filter((o) => o !== core && (o.includes(core) || core.includes(o)))
        .sort((a, b) => Math.abs(a.length - core.length) -
          Math.abs(b.length - core.length));
      if (hits.length) contains.set(core, hits.slice(0, 12));
    }
    relatedIndex = { byCore, byParen, byVariant, bySetRarity, bySet, contains };
  }
  const idx = relatedIndex;
  const picked = [], seen = new Set([c.code]);
  const takeNeighbors = (list, max) => {
    if (!list || list.length < 2) return;
    const pos = list.findIndex((x) => x.code === c.code);
    const order = [];
    if (pos < 0) order.push(...list);
    else for (let d = 1; d < list.length; d++) {
      order.push(list[(pos + d) % list.length]);
      if (d < list.length - d)
        order.push(list[(pos - d + list.length) % list.length]);
    }
    let added = 0;
    for (const x of order) {
      if (added >= max || picked.length >= 8) break;
      if (seen.has(x.code)) continue;
      seen.add(x.code);
      picked.push(x);
      added++;
    }
  };
  takeNeighbors(idx.byVariant.get(variantKey(c)), 4);
  takeNeighbors(idx.byCore.get(c._core), 6);
  if (c._paren && c._paren.length >= 2)
    takeNeighbors(idx.byParen.get(c._paren), 4);
  for (const other of idx.contains.get(c._core) ?? []) {
    if (picked.length >= 8) break;
    takeNeighbors(idx.byCore.get(other), 2);
  }
  takeNeighbors(idx.bySetRarity.get(`${setKey(c)}|${c.rarity ?? ""}`), 8);
  takeNeighbors(idx.bySet.get(setKey(c)), 8);
  if (!picked.length) return "";
  const sameName = c._core && (idx.byCore.get(c._core)?.length ?? 0) > 1;
  const label = sameName ? `${esc(c._core)}の関連カード` : "関連カード";
  return `<h2>${label}</h2>\n<div class="cards">${picked.map((x) =>
    cardHtml(x)).join("")}</div>\n`;
}

// ---------- カード個別 ----------
for (const c of pubs) {
const j = c.judge;
const srcLabel = j.src === "clabo"? "販売価格（カードラボ）": "買取目安（PRICE BASE）";
const bh = baseHist(c);
const prices = bh.map((h) => h.price).filter((p) => p != null && p > 0); // ¥0/価格なし記録を統計に入れない
// 販売価格タイルの表示値：在庫0で最新行が NULL のときは、在庫があった
// 時点の最直近の収集価格を、その記録日と現在の在庫0とあわせて表示する
// （2026-12-07 社長指示）。価格が一度も付いたことのないカードは従来
// どおり「—」。判定・変動率などの計算は従来どおり最新行ベース。
const sellDisp = c.sell?.price ?? c.sellKnown?.price ?? null;
const sellSub = c.sell?.price != null
  ? `在庫 ${c.sell.stock?? "—"}枚／${c.sell.date}記録`
  : c.sellKnown
    ? `${c.sellKnown.date}記録の価格／現在 在庫${c.sell?.stock ?? 0}枚`
    : c.sell? `在庫 ${c.sell.stock?? "—"}枚／${c.sell.date}記録`: "";
const metaParts = [];
if (sellDisp != null && sellDisp > 0) metaParts.push(`販売価格は${yen(sellDisp)}（${(c.sell?.price > 0 ? c.sell : c.sellKnown)?.date ?? ""}記録）`);
if (c.buyDisp?.price > 0) metaParts.push(`${c.buyDispLabel}は${yen(c.buyDisp.price)}（${c.buyDisp.date}記録）`);
const metaDesc = metaParts.length
  ? `${c.name}（${c.code}）の値段・相場。${metaParts.join("、")}。価格推移と買い時判定、関連カードも掲載。`
  : `${c.name}（${c.code}）の販売価格・買取目安と価格推移、買い時判定。`;
page(`card/${slug(c.code)}/index.html`, `/card/${slug(c.code)}/`,
`${c.name} ${c.code} の買取価格・販売価格・相場`,
metaDesc,
`<h1>${esc(c.name)}</h1>
<p><span class="chip rarity">${esc(c.rarity)}</span>
<span class="chip">${esc(c.pack_name)}</span>
${SERIES_NAMES[c.series]? `<span class="chip series">${esc(SERIES_NAMES[c.series])}</span>`: ""}
<span class="chip">${esc(c.code)}</span></p>
<p>${thumbHtml(c, "card-photo")}</p>
<div class="grid2">
<div class="card"><div class="muted">販売価格（カードラボ）</div>
<div class="big-price">${yen(sellDisp)}</div>
<div class="muted small">${sellSub} ${chgBadge(changePct(c.hist.clabo, 1), "前日比 ")}</div></div>
<div class="card"><div class="muted">買取目安（PRICE BASE）</div>
<div class="big-price">${c.buy? yen(c.buy.price): "—"}</div>
<div class="muted small">${c.buy? `${c.buy.date}記録`: ""} ${chgBadge(changePct(c.hist.pricebase, 1), "前日比 ")}</div></div>
<div class="card"><div class="muted">買取価格（カードラボ買取）</div>
<div class="big-price">${c.buyKaitori? yen(c.buyKaitori.price): "—"}</div>
<div class="muted small">${c.buyKaitori? `${c.buyKaitori.date}記録／募集 ${c.buyKaitori.stock == null? "受付中": c.buyKaitori.stock + "枚まで"}`: ""} ${chgBadge(changePct(c.hist.kaitori, 1), "前日比 ")}</div></div>
${c.fstats.length? `<div class="card"><div class="muted">フリマ相場（Yahoo!フリマ）</div>
<div class="big-price">${c.furima && c.furima.count > 0? yen(c.furima.median): "—"}</div>
<div class="muted small">${c.furima && c.furima.count > 0? `中央値／平均 ${yen(c.furima.mean)}／出品 ${c.furima.count}件／${c.furima.date}記録`: `出品なし（${c.furima? c.furima.date: ""}確認）`}</div></div>`: ""}
<div class="card"><div class="muted">買い時判定（${srcLabel}ベース）</div>
${j.key === "none" ? "" : `<div style="margin:8px 0">${judgeBadge(j, ' style="font-size:16px;padding:3px 14px"')}</div>`}
<div class="muted small">${esc(j.reason || "")}</div></div>
<div class="card"><div class="muted">統計（${srcLabel}）</div>
<div class="price-row"><span>最安</span><b>${prices.length? yen(Math.min(...prices)): "—"}</b></div>
<div class="price-row"><span>最高</span><b>${prices.length? yen(Math.max(...prices)): "—"}</b></div>
<div class="price-row"><span>日数加重平均</span><b>${yen(weightedAvg(bh))}</b></div>
<div class="price-row"><span>7日変動</span><span>${chgBadge(c.chg7) || "—"}</span></div>
<div class="price-row"><span>30日変動</span><span>${chgBadge(c.chg30) || "—"}</span></div></div>
</div>
${(c.buy || c.buyKaitori)? `<p class="muted small" style="margin-top:10px">買取は出典ごとに併記しています。買取目安（PRICE BASE）は相場の目安、買取価格（カードラボ買取）はカードラボの買取店舗の公表価格です。販売価格（カードラボ）とは出典・性質が異なるため、買取側の価格が販売価格を上回る場合があります。</p>`: ""}
<p style="margin-top:14px"><button class="btn ghost" type="button" data-mylist="${esc(c.code)}">☆ ポートフォリオに追加</button></p>
${priceCheckHtml(c, sellDisp)}${marketCommentary(c, sellDisp)}${relatedCardsHtml(c)}<h2>価格推移</h2>
<div class="panel">${priceChart([
{ label: "販売価格（カードラボ）", color: "#d97706", hist: c.hist.clabo},
{ label: "買取目安（PRICE BASE）", color: "#2563eb", hist: c.hist.pricebase},
{ label: "買取価格（カードラボ買取）", color: "#059669", hist: c.hist.kaitori},
])}</div>
${c.hist.clabo.length? `<h2>販売価格の記録</h2>
<table><tr><th>記録日</th><th>価格</th><th>在庫</th></tr>
${[...c.hist.clabo].reverse().map((h) =>
`<tr><td>${h.date}</td><td>${yen(h.price)}</td><td>${h.stock == null? "—": h.stock + "枚"}</td></tr>`).join("")}
</table>`: ""}
${c.hist.pricebase.length? `<h2>買取目安の記録（PRICE BASE）</h2>
<table><tr><th>記録日</th><th>価格</th></tr>
${[...c.hist.pricebase].reverse().map((h) =>
`<tr><td>${h.date}</td><td>${yen(h.price)}</td></tr>`).join("")}
</table>`: ""}
${c.hist.kaitori.length? `<h2>買取価格の記録（カードラボ買取）</h2>
<table><tr><th>記録日</th><th>価格</th><th>募集</th></tr>
${[...c.hist.kaitori].reverse().map((h) =>
`<tr><td>${h.date}</td><td>${yen(h.price)}</td><td>${h.stock == null? "受付中": h.stock + "枚まで"}</td></tr>`).join("")}
</table>`: ""}
${c.fstats.length? `<h2>フリマ相場の記録（Yahoo!フリマ）</h2>
<table><tr><th>記録日</th><th>平均</th><th>中央値</th><th>出品数</th></tr>
${[...c.fstats].reverse().map((h) =>
`<tr><td>${h.date}</td><td>${h.count > 0? yen(h.mean): "—"}</td><td>${h.count > 0? yen(h.median): "—"}</td><td>${h.count}件</td></tr>`).join("")}
</table>`: ""}
<p class="muted small">価格は変化した日だけ記録しています。記録の無い日は前回記録と同価格です。観測開始 ${c.first_seen}／最終確認 ${c.last_seen}。出典：<a href="https://www.c-labo-online.jp/" rel="nofollow">カードラボ</a>（販売価格）、<a href="https://price-base.com/useful/hololive-kaitorilist2" rel="nofollow">PRICE BASE</a>（買取目安）、<a href="https://www.c-labo-kaitori.jp/" rel="nofollow">カードラボ買取</a>（買取価格）${c.fstats.length? `、<a href="https://paypayfleamarket.yahoo.co.jp/" rel="nofollow">Yahoo!フリマ</a>（フリマ相場）`: ""}。</p>`);
}

// ---------- ランキング ----------
// 検索意図FAQ（2026-12-16）: 「一番高いカード」「買取価格」等の検索に、
// 実データで答える。最高額カードはランキング表の1位と同一カード・同一
// 出典系列の価格・記録日から取り、表示ラベルと出典を一致させる。
const topSellCard = bySellDesc.find((c) => c.sell && sellKey(c) > 0);
const topSellRow = topSellCard
  ? (topSellCard.sell.price > 0 ? topSellCard.sell : topSellCard.sellKnown) : null;
const topBuyCard = byBuyKaitoriDesc.find((c) => c.buyKaitori?.price > 0);
const rankingFaqs = [];
if (topSellCard && topSellRow) rankingFaqs.push({
  q: "ホロカで一番高いカードは？",
  a: `当サイトの記録では、販売価格（カードラボ）が最も高いのは「${topSellCard.name}」（${topSellCard.code}／${topSellCard.rarity}）で、${yen(topSellRow.price)}（${topSellRow.date}記録）です。最新の順位はこのページの販売価格ランキングで確認できます。`,
  aHtml: `当サイトの記録では、販売価格（カードラボ）が最も高いのは「<a href="/card/${slug(topSellCard.code)}/">${esc(topSellCard.name)}</a>」（${esc(topSellCard.code)}／${esc(topSellCard.rarity)}）で、<b>${yen(topSellRow.price)}</b>（${topSellRow.date}記録）です。最新の順位はこのページの販売価格ランキングで確認できます。`,
});
if (topBuyCard) rankingFaqs.push({
  q: "ホロカの買取価格はどこで確認できますか？",
  a: `このページの「買取価格（カードラボ買取）」ランキングと、各カードページで確認できます。買取価格が最も高いのは「${topBuyCard.name}」（${topBuyCard.code}／${topBuyCard.rarity}）の${yen(topBuyCard.buyKaitori.price)}（${topBuyCard.buyKaitori.date}記録）です。PRICE BASEの「買取目安」も併記していますが、出典が異なるため金額は一致しません。`,
  aHtml: `このページの「買取価格（カードラボ買取）」ランキングと、各カードページで確認できます。買取価格が最も高いのは「<a href="/card/${slug(topBuyCard.code)}/">${esc(topBuyCard.name)}</a>」（${esc(topBuyCard.code)}／${esc(topBuyCard.rarity)}）の<b>${yen(topBuyCard.buyKaitori.price)}</b>（${topBuyCard.buyKaitori.date}記録）です。PRICE BASEの「買取目安」も併記していますが、出典が異なるため金額は一致しません。`,
});
rankingFaqs.push({
  q: "ランキングの価格はいつ更新されますか？",
  a: `価格は1日1回記録し、変化した日だけを履歴に残しています。表示価格は各記録日時点のもので、現在の価格・在庫を保証するものではありません。購入・売却の際は各店舗の最新価格をご確認ください。収録は${pubs.length}種です。`,
});

const rankingFaqHtml = rankingFaqs.length ? `<h2>よくある質問</h2>
<div class="panel">${rankingFaqs.map((f) =>
`<h3 style="font-size:15px;margin:14px 0 6px">${esc(f.q)}</h3>
<p style="margin:0">${f.aHtml ?? esc(f.a)}</p>`).join("\n")}</div>` : "";
const rankingFaqLd = rankingFaqs.length ? `<script type="application/ld+json">${JSON.stringify({
  "@context": "https://schema.org", "@type": "FAQPage",
  mainEntity: rankingFaqs.map((f) => ({ "@type": "Question", name: f.q,
    acceptedAnswer: { "@type": "Answer", text: f.a } })),
}).replace(/</g, "\\u003c")}</script>
` : "";
page("ranking/index.html", "/ranking/", "ホロカで一番高いカード｜高額ランキング・買取価格・相場",
"ホロカで一番高いカードは？販売価格・買取目安の高額ランキング。値段の高い順に毎日記録。",
`<h1>高額ランキング</h1>
<h2>販売価格（カードラボ）</h2>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>販売価格</th><th>前日比</th><th>判定</th></tr>
${bySellDesc.filter((c) => c.sell).slice(0, 100).map((c, i) =>
`<tr><td><span class="rank-badge${i < 3? " r" + (i + 1): ""}">${i + 1}</span></td><td>${thumbHtml(c, "thumb-s")}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a><div class="code small muted">${esc(c.code)}</div></td><td>${esc(c.rarity)}</td><td><b>${yen(c.sell.price ?? c.sellKnown?.price ?? null)}</b></td><td>${chgBadge(c.chg1) || "—"}</td><td>${judgeBadge(c.judge)}</td></tr>`).join("")}
</table>
<h2>買取目安（PRICE BASE）</h2>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>買取目安</th><th>判定</th></tr>
${byBuyDesc.filter((c) => c.buy).slice(0, 100).map((c, i) =>
`<tr><td><span class="rank-badge${i < 3? " r" + (i + 1): ""}">${i + 1}</span></td><td>${thumbHtml(c, "thumb-s")}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a><div class="code small muted">${esc(c.code)}</div></td><td>${esc(c.rarity)}</td><td><b>${yen(c.buy.price)}</b></td><td>${judgeBadge(c.judge)}</td></tr>`).join("")}
</table>
<h2>買取価格（カードラボ買取）</h2>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>買取価格</th><th>判定</th></tr>
${byBuyKaitoriDesc.filter((c) => c.buyKaitori).slice(0, 100).map((c, i) =>
`<tr><td><span class="rank-badge${i < 3? " r" + (i + 1): ""}">${i + 1}</span></td><td>${thumbHtml(c, "thumb-s")}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a><div class="code small muted">${esc(c.code)}</div></td><td>${esc(c.rarity)}</td><td><b>${yen(c.buyKaitori.price)}</b></td><td>${judgeBadge(c.judge)}</td></tr>`).join("")}
</table>
${rankingFaqHtml}`, { extraHead: rankingFaqLd });

// ---------- 弾・レアリティの一覧ハブ ----------
// /pack/ と /rarity/ に index が無いとサーバが403を返し、ハブURLが死ぬため一覧ページを置く（2026-12-07 SEO診断）。
page("pack/index.html", "/pack/", "弾（パック）一覧",
`ホロカの収録弾（パック）一覧。全${packList.length}弾、各弾の収録カードの販売価格・買取目安を観測中。`,
`<h1>弾（パック）一覧</h1>
<p class="muted">収録カードを弾ごとに見る。</p>
<div class="cards">${packList.map((p) =>
  `<div class="card"><div class="name"><a href="/pack/${p.key}/">${esc(p.name)}</a></div><div class="muted">${p.members.length}種収録</div></div>`).join("")}</div>`);
page("rarity/index.html", "/rarity/", "ホロカ レアリティ別一覧｜買取価格・相場",
`ホロカのレアリティ一覧。全${rarityList.length}種、各レアリティの収録カードの販売価格・買取目安を観測中。`,
`<h1>レアリティ一覧</h1>
<p class="muted">収録カードをレアリティごとに見る。</p>
<p>${rarityList.map(([r, ms]) =>
  `<a class="chip rarity" href="/rarity/${slug(r)}/">${esc(r)}（${ms.length}）</a>`).join(" ")}</p>`);

// ---------- 弾別・レアリティ別 ----------
for (const p of packList) {
const members = [...p.members].sort((a, b) =>
sellKey(b) - sellKey(a));
page(`pack/${p.key}/index.html`, `/pack/${p.key}/`, `${p.name}｜ホロカカードの値段・買取価格一覧`,
`${p.name}収録カード${members.length}種の値段一覧。販売価格・買取目安を高い順に毎日記録。一番高いカードと価格推移も掲載。`,
`<h1>${esc(p.name)}</h1>
<p class="muted">${members.length}種収録（上位レアリティ中心）。価格の高い順。</p>
<div class="cards">${members.map((c, i) => cardHtml(c, i + 1)).join("")}</div>`);
}
for (const [r, members0] of rarityList) {
const members = [...members0].sort((a, b) =>
sellKey(b) - sellKey(a));
page(`rarity/${slug(r)}/index.html`, `/rarity/${slug(r)}/`,
`ホロカ ${r} レアリティ｜カードの値段・買取価格一覧`,
`ホロカのレアリティ${r}全${members.length}種の値段一覧。販売価格・買取目安を高い順に毎日記録。一番高い${r}カードも掲載。`,
`<h1>レアリティ ${esc(r)}</h1>
<p class="muted">${members.length}種収録。価格の高い順。</p>
<div class="cards">${members.map((c, i) => cardHtml(c, i + 1)).join("")}</div>`);
}

// ---------- 旧検索URLはカード一覧へ ----------
writePage("search/index.html", `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8">
<title>カード一覧 | ${SITE}</title>
<link rel="canonical" href="${ORIGIN}/all-card/">
<link rel="icon" href="/favicon.ico?v=${ICON_V}" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon.png?v=${ICON_V}">
<meta http-equiv="refresh" content="0; url=/all-card/">
</head><body><p><a href="/all-card/">カード一覧へ移動します</a></p></body></html>`);

// ---------- about / privacy / contact ----------
page("about/index.html", "/about/", "このサイトについて",
  `${SITE}の観測方法、価格データの出典、買い時判定の仕組み。`,
  `<h1>このサイトについて</h1>
<h2>${SITE}とは</h2>
<p>${SITE}は、ホロライブ オフィシャルカードゲーム（ホロカ）のカード価格を毎日記録し、価格の推移・高騰下落トレンド・買い時を判定する個人運営の非公式観測サイトです。記録は${firstDate}に開始し、現在${recordDays}日分、収録は上位レアリティ中心に${pubs.length}種＋未開封BOX・デッキ${boxes.length}種です。</p>
<h2>できること</h2>
<ul>
<li><a href="/all-card/">カード一覧</a>：検索・弾/レアリティ絞り込み・価格/変動率ソート</li>
<li><a href="/chart-index/">ホロカ指数</a>：高額カード全体の相場の動きを指数で表示（<a href="/chart-index/about/">定義</a>）</li>
<li><a href="/box/">BOX相場</a>：未開封BOX・デッキの価格と<a href="/box/chart-index/">BOX指数</a></li>
<li><a href="/mylist/">ポートフォリオ</a>：気になるカード・BOXを登録して、価格と合計をまとめて確認（端末内保存）</li>
</ul>
<h2>価格データの出典</h2>
<ul>
<li><b>販売価格</b>：<a href="https://www.c-labo-online.jp/" rel="nofollow">カードラボ</a>のオンラインショップ公開価格</li>
<li><b>カード画像</b>：公式カードリスト（ホロライブ オフィシャルカードゲーム公式サイト）の画像を参照表示しています（一部のカードはカードラボの商品画像）</li>
<li><b>買取目安</b>：<a href="https://price-base.com/useful/hololive-kaitorilist2" rel="nofollow">PRICE BASE</a>の高額買取目安表。実店舗の買取価格ではなく、相場の目安として表示しています。販売価格とは出典が異なるため、カードによっては買取目安が販売価格を上回る場合があります（公表値をそのまま記録しています）</li>
<li><b>買取価格</b>：<a href="https://www.c-labo-kaitori.jp/" rel="nofollow">カードラボ買取</a>の買取価格表。カードラボの買取店舗が公表する実際の買取価格です。買取目安（PRICE BASE）とあわせて、カードページに出典付きで併記しています</li>
<li><b>フリマ相場</b>：<a href="https://paypayfleamarket.yahoo.co.jp/" rel="nofollow">Yahoo!フリマ</a>の出品中価格の統計（平均・中央値・出品数）。現在価格10,000円以上の公開カードを対象に、タイトルに型番が明記された出品だけを同定して集計しています（セット売り・鑑定品は除く）</li>
</ul>
<p>価格は1日1回記録し、変化した日だけを履歴に残します。表示価格は記録時点のもので、現在の価格・在庫を保証するものではありません。購入・売却の際は各店舗の最新価格をご確認ください。</p>
<h2>収録範囲</h2>
<p>上位レアリティ（SEC/OUR/UR/HR/SR/OSRなど）を中心に収録しています。通常レアリティのカードは価格がほとんど動かないため、個別ページは作っていません。未開封BOX・スタートデッキは<a href="/box/">BOX相場</a>で別枠に記録しています。</p>
<h2>買い時判定</h2>
<ul>
<li>観測14日未満のカードは「観測中」と表示し、判定は出しません。記録の短いカードは常に最安値になってしまうためです。</li>
<li>判定は史上最安値との距離で決めます：最安から5%以内＝<b>買い時（最安圏）</b>／6〜15%＝<b>まずまず</b>／16〜30%＝<b>様子見</b>／31%以上＝<b>高値圏</b>。</li>
<li>判定のベースは販売価格を優先し、販売価格が無いカードは買取目安で判定します（カードページに明記）。</li>
</ul>
<h2>免責</h2>
<p>当サイトの情報は価格観測を目的としたもので、投資・売買の助言ではありません。カード画像は出典元（カードラボ）の商品画像を参照表示しています。ホロライブおよびカードゲームの権利者とは関係のない非公式サイトです。</p>`);

page("privacy/index.html", "/privacy/", "プライバシーポリシー",
  `${SITE}のプライバシーポリシー。`,
  `<h1>プライバシーポリシー</h1>
<h2>取得する情報</h2>
<p>当サイトは、氏名・住所・メールアドレスなどの個人情報を取得するフォームを設置していません。ポートフォリオの登録内容は、お使いのブラウザのローカルストレージにのみ保存され、当サイトのサーバーへ送信されることはありません。</p>
<h2>Cookie・広告について</h2>
<p>当サイトでは、将来的に第三者配信の広告サービス（Google AdSense等）を利用する場合があります。その際、広告配信事業者はユーザーの興味に応じた広告を表示するためにCookieを使用することがあります。Cookieを無効にする方法や広告設定については、Googleの広告設定ページをご確認ください。</p>
<h2>アクセス解析について</h2>
<p>現在、アクセス解析ツールは導入していません。導入する場合は本ページを更新します。</p>
<h2>免責事項</h2>
<p>当サイトに掲載する価格情報は、出典元の公開価格を記録したもので、正確性・最新性を保証するものではありません。当サイトの情報を利用して生じた損害について、運営者は責任を負いかねます。</p>
<h2>著作権について</h2>
<p>当サイトは非公式サイトであり、ホロライブおよびカードゲームの権利者とは関係ありません。カード名・商品名などの権利は各権利者に帰属します。カード画像は出典元の商品画像を参照表示しており、画像の権利も各権利者に帰属します。</p>`);

page("contact/index.html", "/contact/", "お問い合わせ",
  `${SITE}へのお問い合わせ。`,
  `<h1>お問い合わせ</h1>
<p>お問い合わせ：<a href="mailto:a84@muse.ai">a84@muse.ai</a></p>
<p>価格データの誤り・掲載内容に関するご指摘は、出典元の価格と照合のうえ、次回以降の記録で修正します。価格は1日1回の記録のため、店舗の現在価格と異なる場合があります。あらかじめご了承ください。</p>
<p>権利者様からの掲載に関するご連絡がありましたら、内容を確認のうえ速やかに対応いたします。</p>
<p><a href="/about/">このサイトについて</a>／<a href="/">トップへ戻る</a></p>`);

page("pr/index.html", "/pr/", "PR表記",
  `${SITE}の広告・アフィリエイトプログラムに関する表記。`,
  `<h1>PR表記</h1>
<h2>広告について</h2>
<p>当サイトでは、第三者配信の広告サービス（Google AdSense）を利用しています。広告配信事業者は、ユーザーの興味に応じた広告を表示するためにCookieを使用することがあります。Cookieを無効にする方法や広告設定については、Googleの広告設定ページをご確認ください。</p>
<h2>アフィリエイトプログラムについて</h2>
<p>当サイトの「関連商品」などの一部リンクには、楽天アフィリエイトのアフィリエイトリンクが含まれています。リンク先の商品価格・在庫状況は変動しますので、最新の情報は各販売ページでご確認ください。関連商品の価格は${RAKUTEN_GOODS.checked_date || ""}時点の表示価格です。</p>
<h2>価格データとの関係</h2>
<p>広告の掲載やアフィリエイトによる収益・手数料の有無が、当サイトが記録する価格データ・指数・買い時判定に影響することはありません。価格は出典元の公開価格をそのまま記録しています。</p>`);


// ---------- その他ファイル ----------
// 自前配信のカード画像を dist へ配置する。
// 出典元に表面画像が無いカード向けに、公式カードリストの画像を
// 自前サーバーから配信するためのもの（image_url が '/assets/%')。
// リポジトリには GitHub のテキスト転送制約のため base64 形式
// (assets/card-img/<slug>.jpg.b64) で同梱し、ここで .jpg に戻す。
// 素の .jpg が置かれている場合はそのまま複写する。
const CARD_IMG_SRC = path.join(BASE, "assets", "card-img");
if (fs.existsSync(CARD_IMG_SRC)) {
  const dst = path.join(DIST, "assets", "card-img");
  fs.mkdirSync(dst, { recursive: true });
  for (const fn of fs.readdirSync(CARD_IMG_SRC)) {
    if (fn.endsWith(".b64")) {
      const b64 = fs.readFileSync(path.join(CARD_IMG_SRC, fn), "utf8");
      fs.writeFileSync(path.join(dst, fn.slice(0, -4)),
        Buffer.from(b64.replace(/\s+/g, ""), "base64"));
    } else if (/\.(jpg|webp|png)$/.test(fn)) {
      fs.copyFileSync(path.join(CARD_IMG_SRC, fn), path.join(dst, fn));
    }
  }
  // カード/BOX画像のブラウザキャッシュ再検証（2026-12-09）:
  // Xserver のブラウザキャッシュ設定が画像に max-age=31536000（1年）を
  // 付けるため、差し替えた画像が訪問者のブラウザに届かない事故が起きた
  // （ホロカ hBP01-004-P）。画像URLは変えず（SEO配慮）、このディレクトリ
  // だけ .htaccess で再検証ありに上書きする（Xserver 公式仕様で
  // .htaccess の Cache-Control/Expires がパネル設定より優先される）。
  // 未変更時は Last-Modified の再検証で 304 になり転送は安い。
  fs.writeFileSync(path.join(dst, ".htaccess"),
    "<IfModule mod_headers.c>\n" +
    "  Header set Cache-Control \"no-cache\"\n" +
    "</IfModule>\n" +
    "<IfModule mod_expires.c>\n" +
    "  ExpiresActive On\n" +
    "  ExpiresDefault \"access plus 0 seconds\"\n" +
    "</IfModule>\n");
}
// サイトアイコンを dist ルートへ配置する。
// アイコンは当面ラブカ観測所のものを仮流用（assets/icon/*.b64）。後でホロカ用に差し替える。
// リポジトリには card-img と同じ base64 形式 (assets/icon/<name>.b64)
// で同梱し、ここで元のファイル名に戻す。
// ヘッダーバナー（やらおん式のキャラ絵ヘッダー、2026-12-09 社長指示）を
// dist/assets/header.webp へ配置する。
const HEADER_B64 = path.join(BASE, "assets", "header.webp.b64");
if (fs.existsSync(HEADER_B64)) {
  const dst = path.join(DIST, "assets");
  fs.mkdirSync(dst, { recursive: true });
  fs.writeFileSync(path.join(dst, "header.webp"),
    Buffer.from(fs.readFileSync(HEADER_B64, "utf8").replace(/\s+/g, ""), "base64"));
  for (const w of [800, 1200, 1600]) {
    const vf = path.join(BASE, "assets", `header-${w}.webp.b64`);
    if (fs.existsSync(vf)) fs.writeFileSync(path.join(dst, `header-${w}.webp`),
      Buffer.from(fs.readFileSync(vf, "utf8").replace(/\s+/g, ""), "base64"));
  }
}
const ICON_SRC = path.join(BASE, "assets", "icon");
if (fs.existsSync(ICON_SRC)) {
  for (const fn of fs.readdirSync(ICON_SRC)) {
    if (fn.endsWith(".b64")) {
      const b64 = fs.readFileSync(path.join(ICON_SRC, fn), "utf8");
      fs.writeFileSync(path.join(DIST, fn.slice(0, -4)),
        Buffer.from(b64.replace(/\s+/g, ""), "base64"));
    }
  }
}
// IndexNow キーファイルを dist ルートへ配置する（Bing系検索エンジンへの即時通知用）。
writePage(`${INDEXNOW_KEY}.txt`, INDEXNOW_KEY);
writePage("site.webmanifest", JSON.stringify({
  name: SITE,
  short_name: "ホロカ観測所",
  start_url: "/",
  display: "standalone",
  background_color: "#f1ead9",
  theme_color: "#f59e0b",
  icons: [
    { src: `/icon-192.png?v=${ICON_V}`, sizes: "192x192", type: "image/png" },
    { src: `/icon-512.png?v=${ICON_V}`, sizes: "512x512", type: "image/png" },
    { src: `/icon-maskable-512.png?v=${ICON_V}`, sizes: "512x512", type: "image/png",
      purpose: "maskable" },
  ],
}, null, 2) + "\n");
writePage("style.css", CSS);
writePage("assets/app.js", APP_JS);
writePage("assets/cards-data.js", CARDS_DATA_JS);
writePage("404.html", layout({
  title: "ページが見つかりません", desc: "お探しのページは見つかりませんでした。",
  path: "/404.html",
  body: `<h1>ページが見つかりません</h1><p><a href="/">トップへ戻る</a>／<a href="/all-card/">カード一覧</a></p>`,
}));
writePage("robots.txt",
  `User-agent: *\nAllow: /\nSitemap: ${ORIGIN}/sitemap.xml\n`);
writePage("ads.txt",
  "google.com, pub-9549524315892885, DIRECT, f08c47fec0942fa0\n");
// 存在しないURLが500になる問題の修正（2026-12-11品質チェックで発見、全サイト共通）。
// ルートに ErrorDocument が無いと Xserver 側で 500 になるため、生成した
// 404.html を明示的に紐付ける。
// PDCA 2026-12-14 GSC通知対応：親ディレクトリ（/card/等）にindexが無く403になっていた。
// .htaccessの301が本線、index.htmlは301が効かない環境向けフォールバック（サイトマップには入れない）。
for (const [dir, target, label] of [["card","/all-card/","カード一覧"], ["search","/all-card/","カード一覧"]]) {
  writePage(`${dir}/index.html`, `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8">
<title>${label} | ${SITE}</title>
<link rel="canonical" href="${ORIGIN}${target}">
<meta http-equiv="refresh" content="0; url=${target}">
</head><body><p><a href="${target}">${label}へ移動します</a></p></body></html>`);
}
writePage(".htaccess", "RewriteEngine Off\n" +
  "ErrorDocument 404 /404.html\n" +
  "RedirectMatch 301 ^/card/?$ /all-card/\n" +
  "RedirectMatch 301 ^/search/?$ /all-card/\n" +
  "<IfModule mod_headers.c>\n" +
  "  <FilesMatch \"\\.webp$\">\n" +
  "    Header set Cache-Control \"public, max-age=604800\"\n" +
  "  </FilesMatch>\n" +
  "</IfModule>\n");
writePage("sitemap.xml",
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
  sitemapUrls.map((u) => `<url><loc>${ORIGIN}${u}</loc><lastmod>${today}</lastmod></url>`).join("\n") +
  `\n</urlset>\n`);

// ---------- ランキング整合ガード（PDCA 2026-12-08） ----------
// 高額ランキングは「表示する販売価格」の降順でなければならない。
// 並びキーと表示値が食い違うと順位と金額が矛盾して見える（2026-12-08
// 社長発見：在庫0で最新価格NULLのカードの並びキーに買取目安が代入され、
// 2位¥69,800／3位¥118,000 の逆転が発生）。bySellDesc の表示価格が
// 全件を通して降順になっていることを生成のたびに総点検する。
{
  const dispSell = (c) => c.sell?.price ?? c.sellKnown?.price ?? null;
  let prev = Infinity;
  const badOrder = [];
  for (const c of bySellDesc) {
    const v = dispSell(c);
    if (v == null) continue;
    if (v > prev) badOrder.push(`${c.code} ¥${v}`);
    else prev = v;
  }
  console.log(`[品質ガード] 高額ランキング表示価格の降順違反: ${badOrder.length} 件`);
  if (badOrder.length) {
    const l = `高額ランキング表示価格の降順違反 ${badOrder.length} 件: ` + badOrder.join(", ");
    console.log(`::warning::[品質ガード] ${l}`);
    console.warn(`⚠⚠⚠ [品質ガード] ${l}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      try {
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
          `\n### ⚠ 品質ガード警告\n- ${l}\n`);
      } catch { /* サマリー書き込み失敗はビルドを止めない */ }
    }
  }
}

console.log(`generated: ${sitemapUrls.length} pages (cards=${pubs.length}, boxes=${boxes.length}, packs=${packList.length}, rarities=${rarityList.length}, indexMembers=${indexMembers.length}) -> ${DIST}`);

// ---------- リンク整合性ガード（PDCA 2026-12-07、全観測所共通） ----------
// 生成した全 HTML の内部リンク（href="/..."）が、生成物ファイルとして
// 実在するかを生成直後に総点検する。ハブページ欠落（/pack/・/rarity/ の
// 403）や、非公開化で消えたカードページへのリンク残りは、社長の実機
// タップで初めて発覚してきたため、ビルド時に機械検出する。
{
  const htmlFiles = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".html")) htmlFiles.push(p);
    }
  };
  walk(DIST);
  const resolveInternal = (raw) => {
    const p = raw.split("#")[0].split("?")[0];
    if (!p) return true;
    if (p === "/") return fs.existsSync(path.join(DIST, "index.html"));
    const rel = p.replace(/^\//, "");
    if (p.endsWith("/")) return fs.existsSync(path.join(DIST, rel, "index.html"));
    if (rel.split("/").pop().includes("."))
      return fs.existsSync(path.join(DIST, rel));
    return fs.existsSync(path.join(DIST, rel, "index.html")) ||
      fs.existsSync(path.join(DIST, rel));
  };
  const deadLinks = new Map(); // href -> 参照元ページ数
  for (const f of htmlFiles) {
    const html = fs.readFileSync(f, "utf8");
    for (const m of html.matchAll(/href="(\/[^"]*)"/g)) {
      const href = m[1];
      if (href.startsWith("//")) continue;
      if (!resolveInternal(href)) {
        deadLinks.set(href, (deadLinks.get(href) || 0) + 1);
      }
    }
  }
  // ヒーロークラスガード（2026-12-10 文字重なりPDCA）: バナー専用
  // .hero（line-height:0）をテキスト要素が流用すると文字行が潰れて
  // 重なる。全ページで .hero はバナーの1件だけが正常（トップ限定の
  // 検査では詳細ページの価格ボックス流用を見逃したため全ページ検査）。
  let heroBad = 0;
  for (const f of htmlFiles) {
    const html = fs.readFileSync(f, "utf8");
    const uses = (html.match(/class="hero"/g) || []).length;
    if (uses > 1) { // 0件はリダイレクト専用ページ等で正常
      heroBad++;
      const l = `${path.relative(DIST, f)}: .hero 使用 ${uses} 件（バナーの1件が正常。テキストは .hero-panel 等の別クラスを使うこと）`;
      console.log(`::warning::[ヒーローガード] ${l}`);
      console.warn(`⚠⚠⚠ [ヒーローガード] ${l}`);
    }
  }
  console.log(`[ヒーローガード] 全${htmlFiles.length}ページ検査 / 異常 ${heroBad} ページ`);
  console.log(`[リンクガード] 内部リンク総点検: 対象 ${htmlFiles.length} ページ / リンク切れ ${deadLinks.size} 件`);
  if (deadLinks.size) {
    const list = [...deadLinks.entries()]
      .map(([h, n]) => `${h}（${n}ページから参照）`).join(", ");
    const l = `内部リンク切れ ${deadLinks.size} 件: ${list}`;
    console.log(`::warning::[リンクガード] ${l}`);
    console.warn(`⚠⚠⚠ [リンクガード] ${l}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      try {
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
          `\n### ⚠ リンクガード警告\n- ${l}\n`);
      } catch { /* サマリー書き込み失敗はビルドを止めない */ }
    }
  }
}

// ---------- 本番ランキング404ガード（PDCA 2026-12-20） ----------
// アイプリランキング6〜8位のカードリンク3件が本番404だった欠陥の再発防止。
// 生成物内のリンク整合性（上記リンクガード）は正常でも、デプロイ同期漏れや
// slug変更（variant同定キーの変化でハッシュが変わる）で本番だけ404になる。
// 生成後に本番ランキングページのカードリンク上位30件を実測し、404があれば
// 警告する。デプロイ前は旧ランキングを見るため、404検出は「次回デプロイで
// 直るか」を確認する手がかりになる。ネットワーク失敗時は警告のみで止めない。
{
  try {
    const res = await fetch(`${ORIGIN}/ranking/`, { redirect: "follow" });
    if (res.ok) {
      const html = await res.text();
      const hrefs = [...new Set([...html.matchAll(/href="(\/card\/[^"]+)"/g)]
        .map((m) => m[1]))].slice(0, 30);
      const dead = [];
      for (const href of hrefs) {
        try {
          const r = await fetch(`${ORIGIN}${href}`,
            { method: "HEAD", redirect: "manual" });
          if (r.status === 404) dead.push(href);
        } catch { /* 個別失敗は無視 */ }
      }
      console.log(`[本番404ガード] ランキング上位${hrefs.length}件実測 / 404 ${dead.length} 件`);
      if (dead.length) {
        const l = `本番ランキングのカードリンク404 ${dead.length} 件: ${dead.join(", ")}（デプロイ同期漏れかslug変更の疑い。daily-update再実行で直るか確認）`;
        console.log(`::warning::[本番404ガード] ${l}`);
        console.warn(`⚠⚠⚠ [本番404ガード] ${l}`);
        if (process.env.GITHUB_STEP_SUMMARY) {
          try {
            fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
              `\n### ⚠ 本番404ガード警告\n- ${l}\n`);
          } catch { /* サマリー書き込み失敗はビルドを止めない */ }
        }
      }
    }
  } catch { /* 本番到達不可はビルドを止めない */ }
}
