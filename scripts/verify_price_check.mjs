// 価格判定機能（カードページ）の振る舞い検証ハーネス（ブラウザ無し・Node vm + 最小DOM）
// 使い方: node scripts/verify_price_check.mjs [distDir]（省略時は site-build/dist）
// 生成（node scripts/generate_site.mjs）の後に実行する回帰ガード。
// 検証内容:
//  1) 全カードページに価格入力欄＋判定ボタン（data-price-check）があること
//  2) 販売価格のあるカードで、入力価格の割安/割高判定と差額・%表示が
//     埋め込みデータから機械的に再計算した値と一致すること
//  3) 販売価格が無い（買取のみ）場合は「判定できません」＋買取との距離だけ出ること
//  4) 空入力・0円では判定せず入力を促すこと
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const DIST = process.argv[2] || path.join(
  path.dirname(path.dirname(fileURLToPath(import.meta.url))), "site-build", "dist");
let failures = 0;
const ok = (cond, label) => {
  console.log((cond ? "PASS" : "FAIL") + "  " + label);
  if (!cond) failures++;
};
const yen = (n) => "¥" + Math.round(n).toLocaleString("ja-JP");

// ---------- カードページ全件の埋め込み確認 ----------
const cardRoot = path.join(DIST, "card");
const cardDirs = fs.readdirSync(cardRoot).sort();
let withForm = 0, withSell = 0, buyOnly = 0;
let sample = null, buyOnlySample = null;
for (const d of cardDirs) {
  const html = fs.readFileSync(path.join(cardRoot, d, "index.html"), "utf8");
  const m = html.match(/<form class="price-check-form" data-price-check([^>]*)>/);
  if (m && html.includes("data-pc-input") && html.includes("判定する")) withForm++;
  const attrs = {};
  if (m) for (const a of m[1].matchAll(/(data-pc-[\w-]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
  if (attrs["data-pc-sell"] && attrs["data-pc-buy"] && attrs["data-pc-avg30"]) {
    withSell++;
    if (!sample) sample = { dir: d, attrs };
  }
  if (!attrs["data-pc-sell"] && !attrs["data-pc-furima"] && attrs["data-pc-buy"]) {
    buyOnly++;
    if (!buyOnlySample) buyOnlySample = { dir: d, attrs };
  }
}
ok(cardDirs.length > 0 && withForm === cardDirs.length,
  `全カードページ ${cardDirs.length} 件に価格入力欄＋判定ボタンがある（${withForm} 件）`);
ok(!!sample, `販売価格・買取・過去30日平均の揃ったカードがある（${withSell} 件、例 ${sample?.dir}）`);

// ---------- app.js を最小DOMで実行 ----------
const appJs = fs.readFileSync(path.join(DIST, "assets/app.js"), "utf8");
function runCheck(attrs, inputValue) {
  const listeners = {};
  const input = { value: inputValue };
  const result = { innerHTML: "" };
  const form = {
    getAttribute: (n) => (n in attrs ? attrs[n] : null),
    querySelector: (s) => (s === "[data-pc-input]" ? input : null),
    parentNode: { querySelector: (s) => (s === "[data-pc-result]" ? result : null) },
    addEventListener: (t, f) => { (listeners[t] = listeners[t] || []).push(f); },
  };
  const ctx = {
    console,
    localStorage: { getItem: () => null, setItem: () => {} },
    document: {
      querySelectorAll: (s) => (s === "[data-price-check]" ? [form] : []),
      getElementById: () => null,
      addEventListener: () => {},
      readyState: "complete",
    },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(appJs, ctx, { filename: "app.js" });
  (listeners.submit || []).forEach((f) => f({ preventDefault: () => {} }));
  return result.innerHTML;
}

if (sample) {
  const sell = Number(sample.attrs["data-pc-sell"]);
  const buy = Number(sample.attrs["data-pc-buy"]);
  const avg30 = Number(sample.attrs["data-pc-avg30"]);
  // 販売価格の半額 → かなり割安、差額・%は再計算と一致
  const cheap = Math.round(sell / 2);
  const pct = ((cheap - sell) / sell * 100).toFixed(1);
  const html = runCheck(sample.attrs, String(cheap));
  ok(html.includes("かなり割安") && html.includes(`${pct}%`),
    `半額入力（${yen(cheap)} / 販売 ${yen(sell)}）で「かなり割安」${pct}% と表示`);
  ok(html.includes("過去30日平均") && html.includes(yen(avg30)),
    `過去30日平均 ${yen(avg30)} との比較行が出る`);
  ok(html.includes(yen(buy)), `買取 ${yen(buy)} との距離の行が出る`);
  // 販売価格の2倍 → 割高
  const html2 = runCheck(sample.attrs, String(sell * 2));
  ok(html2.includes("割高") && html2.includes("+100.0%"),
    `2倍入力（${yen(sell * 2)}）で「割高」+100.0% と表示`);
  // 販売価格と同額 → 相場並み
  const html3 = runCheck(sample.attrs, String(sell));
  ok(html3.includes("相場並み"), `同額入力（${yen(sell)}）で「相場並み」と表示`);
  // 空・0円は判定しない
  ok(runCheck(sample.attrs, "").includes("1円以上の価格を入力してください"),
    "空入力では判定せず入力を促す");
  ok(runCheck(sample.attrs, "0").includes("1円以上の価格を入力してください"),
    "0円入力では判定せず入力を促す");
}

// 買取のみ（販売・フリマなし）: 実ページが無ければ合成属性で検証する
const buyOnlyAttrs = buyOnlySample?.attrs || {
  "data-pc-buy": "8000", "data-pc-buy-label": "買取価格", "data-pc-buy-date": "2026-12-10",
};
{
  const html = runCheck(buyOnlyAttrs, "10000");
  ok(html.includes("判定できません") && html.includes("買取との距離だけ"),
    `販売記録なし（${buyOnlySample ? buyOnlySample.dir : "合成属性"}、買取のみ ${buyOnly} 件）では判定不可＋買取との距離のみ表示`);
  ok(!html.includes("過去30日平均") && !html.includes("販売価格（カードラボ"),
    "データが無い項目（販売価格・過去30日平均）の行は出ない");
}

console.log(failures ? `\n== ${failures} FAIL ==` : "\n== ALL PASS ==");
process.exit(failures ? 1 : 0);
