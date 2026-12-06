# ホロカ買取＆販売価格観測所 構築STATUS

サイト名：「ホロカ買取＆販売価格観測所」
置き場所：未定（サブドメイン追加・FTP設定・デプロイは親側で並行対応。本書では仮に horoka.kurousagi-investor.com を ORIGIN として生成）
調査レポート：~/workspace/rabuka-kansoku/research-horoka-20261206.md

## フェーズ1（2026-12-06）

- [x] 収集器 collect.py（ラブカ版を流用・ホロカ改修）
  - パーサー単体検証OK（プローブHTML：hBP01販売115件／プロモ116件／2868からBOX・デッキ9件／買取hBP01 25件／PRICE BASE 378件）
  - 買取カテゴリID特定済み（814〜1103ほか12カテゴリ）
- [x] 初回収集（販売・買取・BOX）… 2026-12-06 完了
  - 販売（カードラボ）: fetched 3,211 → unique 2,806種
  - 買取価格（カードラボ買取）: fetched 1,171 → unique 1,121種
  - 買取目安（PRICE BASE）: fetched 378 → unique 365種（価格記録293件）
  - BOX・デッキ: 14種（BOX 6／ライブスタートデッキ 6／スタートデッキ 2）
  - DB: cards 2,811種／prices 4,234行。data/kansoku.sql にダンプ済み
- [x] box_list_prices.json（定価静的データ）
  - 14種全てに定価付与（BOX ¥5,280／ライブスタートデッキ ¥990／スタートデッキ ¥1,980、分類不能ゼロ）
- [x] 生成器 generate_site.mjs（ホロカ改修）
  - サイト名・ORIGIN（仮: horoka.kurousagi-investor.com）・弾名マップ・レアリティ体系（SEC/OUR/UR/HR/SR/S/SY/OSR/RR/R/U/C/OC/P）・公開フィルタ（{SEC,OUR,UR,HR,SR,OSR} ∪ 現在価格5,000円以上）・ホロカ指数・横スライド・フッター出典（PRICE BASEホロカ表URL）まで改修済み。node --check OK
  - アイコンはラブカの assets/icon を仮コピー済み。楽天関連商品は items 空（セクションは items がある時だけ表示する条件分岐を追加）
  - ローカル生成確認済み：866ページ（公開カード801種／BOX 14／弾31／レアリティ8／指数構成100銘柄）。内部リンク切れ0。トップに横スライド2節・ホロカ指数・BOX定価表示・お問い合わせ mailto を確認。カード個別ページに3価格（販売／買取目安／買取価格）併記を確認
- [x] GitHub リポジトリ doujin-zukan/horoka-kansoku … **作成済み・初回 push 完了（2026-12-06）**
  - 当初は連携の create_repository が `403 Resource not accessible by integration` で作成不可だったが、リポジトリが用意されたため push を実施した
  - 初回 push コミット：`a2e66fe0f1b6e2f74e1c660934cdc889ef567518`（main）
  - push 済みファイル（14点）：.gitignore／scripts/box_list_prices.json／scripts/collect.py／scripts/db_io.py／scripts/deploy_ftp.py／scripts/generate_site.mjs／scripts/rakuten_goods.json／data/kansoku.sql／assets/icon/apple-touch-icon.png.b64／assets/icon/favicon.ico.b64／assets/icon/favicon.png.b64／assets/icon/icon-192.png.b64／assets/icon/icon-512.png.b64／assets/icon/icon-maskable-512.png.b64
  - 読み戻し照合済み：scripts/generate_site.mjs（1e279116…）／scripts/collect.py（b0302f06…）／data/kansoku.sql（ebd270c6…）の blob SHA がローカルと一致
  - push していないもの：site-build/dist（生成物）／data/raw／data/kansoku.db／scripts/__pycache__（.gitignore で除外、ラブカと同じ扱い）。adsense-code.html はラブカのリポジトリにも含まれていないため push 対象外とした
  - 空リポジトリ初期化の際にプロバイダが生成した README.md がリポジトリに残っている（未編集）

## 実地確認メモ（2026-12-06、収集器実装前のプローブ）

- カードラボ販売の商品形式はラブカと同型：
`名前hBP01-007 価格 円 (税込) 在庫数N枚／在庫なし`
収録弾表記は `収録弾：ブースターパック「ブルーミングレディアンス」`。
- 除去対象：`※プレイ用特価品※`（同一型番・同一レアリティで別出品）、`《開封済み》`（の前に付く場合あり → 行全体で判定する）。
- 販売カテゴリID（c-labo-online.jp/product-list/<id>/0/normal）：
hBP01=2869／hBP02=2945／hBP03=3022／hBP04=3092／hBP05=3173／hBP06=3266／hBP07=3328／hBP08=3414／hBP09=3495／hBP10=3634／hEB01=3479／
hSD01=2870／hSD02=2946／hSD03=2947／hSD04=2948／hSD05=3027／hSD06=3028／hSD07=3029／hSD08=3166／hSD09=3167／hSD10=3234／hSD11=3235／hSD12=3315／hSD13=3316／hSD14-19=3365／hSD20=3554／hSD21=3555／
hYS01=2871／プロモ=2983／新作予約・関連サプライ=2868（BOX・デッキ抽出用に巡回）
- カードラボ買取のホロカカテゴリIDを特定済み（買取トップ→/page/67 のリンクから）：
hBP01=814／hBP02=840／hBP03=874／hBP04=905／hBP05=964／hBP06=1004／hBP07=1039／hBP08=1076／hBP09=1103／hEB01=1093／hSD=815／プロモ=847。
形式も同型：`名前型番 価格円 (税込) 募集数N枚／募集中`。
- PRICE BASE：https://price-base.com/useful/hololive-kaitorilist2（pack-section 10弾分、形式はラブカ版パーサーと同型。metaは「レアリティ 型番」の順）。
- 公式画像URLパターン（実在確認済み・200）：
`https://hololive-official-cardgame.com/wp-content/images/cardlist/<型番接頭辞>/<型番>_<レアリティ>.png`
例：hBP01/hBP01-007_SEC.png、hSD21/hSD21-001_OSR.png、hEB01/hEB01-002_SEC.png。
- BOX：ブースター各弾カテゴリ内に `[新品ボックス]` が混在。売り切れBOXは一覧に価格自体が出ない（価格のあるものだけ記録する）。デッキ製品は 2868 に `[新品]…スタートデッキ…` 形式で並ぶ（サプライ等は除外）。
- カード同定キーは「型番＋レアリティ」の複合キー（DBの code は `hBP01-007-SEC` 形式で保持）。
- レアリティ体系：SEC／OUR／UR／HR／SR／S／SY／OSR／RR／R／U／C／OC／P。
- 定価：ブースターBOX・EB BOX とも ¥5,280／通常スタートデッキ ¥1,980／ライブスタートデッキ ¥990／スタートエールセット ¥990（いずれも税込、調査レポート§4）。
- アイコンは当初ラブカのものを仮流用 → 2026-12-06 にAI生成さくらみこへ差し替え済み（下記「アイコン差し替え」参照）。

## フェーズ1 完了時点の残件・申し送り

- デプロイ未実施：サブドメイン追加・FTPアカウント・GitHub Actions 日次ワークフロー（daily.yml）は親側／リポジトリ作成後に対応。ORIGIN は仮で horoka.kurousagi-investor.com。
- **GitHub push 後の残件（2026-12-06）**：
  1. `.github/workflows/daily.yml` の Web UI での作成待ち：完成形はローカルの `.github/workflows/daily.yml` に用意済み（連携の制約で push 不可のため Web UI で同内容を作成する）。ラブカ版からの変更点は cron を `45 19 * * *`（毎日04:45 JST、ラブカの04:30と分散）とし、timeout-minutes は 60。FTP_USER は Secrets 側の値（horoka@kurousagi-investor.com）で切り替える設計
  2. FTPアカウント（horoka@kurousagi-investor.com）の作成（エックスサーバー側）
  3. GitHub Secrets の登録：FTP_HOST（sv17044.xserver.jp）／FTP_USER（horoka@kurousagi-investor.com）／FTP_PASSWORD
  4. 初回デプロイ（daily.yml 作成と Secrets 登録の後に workflow_dispatch で実施）
  5. リポジトリの README.md はプロバイダ生成の初期文面のまま（必要なら後日ホロカ用に差し替え）
- ~~アイコンはラブカのものを仮流用中~~ → 差し替え完了（2026-12-06、下記参照）。
- AdSense はラブカと同じ発行者・仮ユニットのまま（専用ユニットは未作成）。
- 楽天関連商品（ホロカ関連商品欄）は未選定（items 空。欄自体は items が入れば自動表示）。
- 公式画像URLの検証はサンプル検証のみ（SEC/OUR/UR/SR/OSR/S/OC は200を確認）。HR と P は公式フォルダに同名ファイルが無く403になるため、公式URLを組み立てずカードラボ画像にフォールバックするよう collect.py を修正済み（DB内の該当387件もカードラボ画像へ差し替え済み）。全件検証は未実施。
- 売り切れBOXはカードラボ一覧に価格が出ないため未収録（価格が付いた時点で自動で入る）。現状BOXは価格のある14種のみ。
- hBP10（グローリー・エコー）は予約受付中のためシングルは今後増える。

## アイコン差し替え（2026-12-06）

- ラブカ仮流用アイコンを、AI生成のさくらみこイラスト（社長承認済み v3・笑顔版）へ差し替え
  - 素材: icon-ai/media-generation-horoka-miko-icon-v3-0-7a3060e4-972f-47f3-aacd-94dde0ce2159.webp（1600x1600、淡ピンク背景はそのまま保持）
  - 生成スクリプト: scripts/make_icon.py（ラブカ版を流用・ホロカ改修）。通常版クロップ (300,200)-(1300,1200)、maskable 版 (150,60)-(1450,1360)、背景色は素材左端中央から実測 (251,235,238)
  - 原本の .b64 保管: icon-ai/miko-icon-source.webp.b64（スクリプト単体で再現可能）
  - 出力6点（assets/icon/*.b64）: favicon.png／apple-touch-icon.png／icon-192.png／icon-512.png／icon-maskable-512.png／favicon.ico
- ローカル検証: サイト再生成（866ページ）で dist へ復元されることを確認。dist/icon-512.png は新アイコンのプレビューとバイト一致し、ラブカ（彼方）アイコンとは別物であることを照合済み。assets/icon/ 内に旧アイコンの残存なし（6点全て差し替え）
- push 完了: commit `cb04bd2762fbca040ad1b87c38d5e5090993fa8f`（main、対象8ファイル＝アイコン6点＋scripts/make_icon.py＋icon-ai/miko-icon-source.webp.b64）。全ファイルの blob SHA がローカルと一致することを読み戻し確認済み
- 公開サイトへの反映は次回デプロイ（日次ワークフロー 04:45 JST または手動 dispatch）時

## カード画像の自前配信化（2026-12-06、画像404障害の修正）

- 社長指摘：トップの高額ランキング等でカード画像が大量に壊れていた（alt表示）。
- 全件監査（カード画像URL 2,808件を HEAD で実測）：
  - カードラボ販売URL 547件中 **341件が404（62%）**
  - 公式URL 2,261件中 68件が403（SR 57件・OC 4件ほか。SRは公式フォルダに実在しない）
  - BOX画像 14件中 3件が404
- **根本原因**：collect.py の `normalize_image_url` が売り切れ商品のURLから SOLD OUT スタンプ指定（hex）を除去していたが、この画像サーバは店舗が実際に描画したバリアントしか返さないため、スタンプ無し版が存在しない商品では軒並み404になっていた（スタンプ付き生URLは200）。ラブカ版の仕組みをそのまま持ち込んだのが誤り。
- 対策（ラブカ方式の自前配信に移行。ただし対象は社長指示で「表示されるのに画像が死んでいるものだけ」に限定）：
  1. `normalize_image_url` は恒等に戻した（生URLを保持し、ファイル名を自前化の手がかりに使う。スタンプ付き画像自体は表示に使わない）
  2. collect.py に **selfhost ステップ** を追加（`collect.py selfhost` 単体実行可、`all` の最後にも自動実行）：公開セット（生成器と同じフィルタ）のカードと全BOXのうち、**image_url が NULL のものと、リモートURLが非200を返すものだけ**を対象に、公式画像→カードラボのスタンプ無しバリアント（600px/fit_height → 160px/f → 110px/fit_height の順に実在確認）の順で取得し、JPG化して `assets/card-img/<slug>.jpg.b64` に保存、image_url を `/assets/card-img/<slug>.jpg` に差し替える。リモートURLが正常（200）なカードには一切触らない。どの供給元からも取れないカードは NULL のまま（NO IMAGE表示）。Pillow が無い環境では安全にスキップする
  3. 一括修復の結果（公開ページ掲載分を実サイトから全件再取得し HEAD で再判定）：**対象は136件**（公開カード133種＋BOX 3件）。うち **89件を自前化**（カード86種＋BOX 3件）、残り47種は現在カードラボ一覧にも載っておらず画像の供給元が無いため NULL（プレースホルダ表示）。正常だった668種＋BOX 11件はリモートURLのまま無変更
  4. 自前化した89件中75件は売り切れ商品の詳細サムネイル（110px）しか取得できず小さめ（残り14件は400px以上）
  5. 生成全866ページの img 2,612件を再監査：自前ファイル欠落0・非200のリモート参照0
- リポジトリ追加量：assets/card-img/*.jpg.b64 **89ファイル・約1.7MB**（GitHub連携の転送上限に収めるため、各ファイル 87,000 bytes 以下に品質/サイズを調整。collect.py の保存処理にも同上限のガードを実装済み）
- **47種の回収（2026-12-06追加作業）**：供給元が無いとして NULL にした47種をウェブ検索で回収。45種はトレコロの商品画像（型番規則 `HL-<型番><レアリティ>.jpg`）、残り2種（白エール hY01-010・赤エール hY03-010）はカードキングダム／カードラボの商品画像から取得。全47種とも画像内のカード名とフッターの型番表記を目視で照合してから採用し、自前化した。これで公開カードの NULL は **0件** になった（自前化は合計136ファイル：カード133種＋BOX 3件）
- **削除作業の中止（2026-12-06 社長指示）**：範囲縮小に伴う余分な .b64 の削除を1件ずつ GitHub API で発行したところ、削除ごとに社長のスマホへ承認カードが飛ぶ事態になったため即時中止。削除が完了したのは29ファイルのみで、残り約650ファイルはリポジトリに残置する（DBから参照されないため実害なし。今後も削除は行わない）
- **残存する制限（ワークフローファイルは未編集）**：
  - 日次ワークフローのコミット対象は `data/kansoku.sql` と `data/deploy-manifest.json` のみで、`assets/card-img/` が含まれていない。ワークフロー実行中に selfhost が新規作成した .b64 はその回の生成・デプロイには乗って表示されるが、コミットされないため翌日の生成では dist に復元されず、FTP差分同期の削除対象になってサーバーからも消える（実質1日限り）。恒常化には daily.yml の git add への `assets/card-img/` 追加と、Pillow 導入（pip install pillow）の2点が別途必要
  - GitHub Actions 環境には Pillow が無いため、現状 selfhost は Actions 上ではスキップされる（ローカル実行時は動作する）

## アイコンURLのバージョン付け（2026-12-06）

- 端末側（Chrome/WebAPK）が旧アイコン（ラブカ仮流用）を再インストール後もキャッシュし続けるため、生成器が出すアイコン／マニフェストURLにバージョンクエリ `?v=20261206-2` を付与（実ファイル名は不変、URLのみ変更）
  - 対象: 全ページ head の favicon.ico／favicon.png／apple-touch-icon／site.webmanifest リンク、検索リダイレクトページの favicon.ico／apple-touch-icon、site.webmanifest 内 icons の src（icon-192／icon-512／icon-maskable-512）
  - 変更は scripts/generate_site.mjs のみ（日次生成でも維持される）
- ローカル検証: 再生成（866ページ）で dist/index.html head と dist/site.webmanifest にバージョン付きURLを確認。アイコン実ファイル6点の MD5 は変更前と完全一致（中身は不変）

## サイト名シグナル追加（2026-12-06）

- Google検索結果でサイト名が本家ブログ名「黒うさぎの秘密のアトリエ」と表示される問題への対策。サブドメインごとにサイト名の手がかりが無かったため。
- 生成器 `scripts/generate_site.mjs` の layout() の head に `<meta property="og:site_name" content="ホロカ買取＆販売価格観測所">` と WebSite JSON-LD（name=同名、url=https://horoka.kurousagi-investor.com/）を追加。全ページに反映（/search/ リダイレクトスタブ除く）。
- ローカル再生成（866ページ）でトップページに両タグを確認済み。反映は次回デプロイ時。

## メニュー集約とトップページ整理（2026-12-06）

- 社長指示「サイドバーにお問い合わせとかPR表記とかは入れて、トップページには出すな。見づらい」を反映。
- 生成器 `scripts/generate_site.mjs` のメインメニューに プライバシーポリシー / お問い合わせ / PR表記 を追加（従来はフッターのみだったユーティリティ系をメニューへ集約）。
- 新規ページ `/pr/`（PR表記：Google AdSense広告と楽天アフィリエイトの開示、関連商品の価格注記、広告・アフィリエイトが価格データに影響しない旨）を追加。サイトマップにも収録。
- トップページのみ、フッターのプライバシーポリシー・お問い合わせリンクと連絡先メール（a84@muse.ai）の表示を削除。関連商品セクションのPR注記文も生成器から外し、開示は /pr/ に集約した（商品リストが空のため現状トップには未表示だったもの）。他ページのフッターは変更なし。
- ローカル再生成（867ページ）で検証済み：トップのフッターに該当リンク・メールなし／メニューに PR表記→/pr/ あり／/pr/ 生成とサイトマップ収録を確認。反映は次回の日次自動更新（デプロイ）時。

## 関連商品（楽天アフィリエイト）選定（2026-12-06）

- 社長指示でラブカに続きホロカにも関連商品セクションを実装。生成器側の仕組み（`scripts/rakuten_goods.json` 読み込み・`aflLink`・`goodsHtml`・トップの「ホロカ関連商品」セクション）は既にあったが items が空だったため、楽天市場の実在商品8点を選定して投入した。
- 選定8点（すべて hololive OFFICIAL CARD GAME 公式サプライ）：オフィシャルホロカスリーブ（WFS／白上フブキ他）、オフィシャルホロカ デッキケース（WFS／さくらみこ他）、スリーブ Vol.25 ブランドロゴ(Yellow)（あみあみ）、スリーブ Vol.49 ときのそら（フルアヘッド）、スリーブ Vol.45 一伊那尓栖（赤い熊さん）、スリーブ Vol.13 大空スバル（カードショップ MINT）、ホロカケース vol.14 尾丸ポルカ（あみあみ）、ホロカケース vol.30 音乃瀬奏（フルアヘッド）。価格・送料・ショップ名は 2026-12-06 時点の楽天市場表示どおり（checked_date=2026-12-06）。
- ローカル再生成（867ページ）でトップページに「ホロカ関連商品」8件の表示とアフィリエイトリンク（hb.afl.rakuten.co.jp/ichiba/1696dd15.38bce535.1696dd16.74604d9c/、rel="sponsored nofollow noopener"）を確認。/pr/ の価格注記にも checked_date が反映される。反映は次回の日次自動更新（デプロイ）時。
