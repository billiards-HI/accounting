# ビリヤード店 業務支援システム（Phase 1 MVP）

受付・プレイ中操作・最安値自動計算・会計・簡易売上サマリーまでを
サーバーレス（Cloudflare Worker + ブラウザローカル保存）で実現する
業務支援ツールです。詳細仕様は設計書（別途お渡し済みのMarkdown）を参照してください。

## 構成

```
.
├── src/                    アプリ本体（そのままCF Workerに配信される）
│   ├── index.html
│   ├── style.css
│   ├── feeCalculator.js    料金自動計算ロジック（Phase 0で単体テスト済み）
│   ├── db.js               IndexedDBラッパー（顧客/売上/設定/テーブル状態の保存）
│   └── app.js               UI・状態管理・受付/会計フロー
├── tests/                  Node.js上で動く検証コード
│   ├── feeCalculator.test.js  料金計算ロジックの単体テスト（16ケース）
│   └── smoketest.js           受付〜会計確定までの統合スモークテスト
├── build.py                distフォルダを生成するビルドスクリプト
├── wrangler.json           Cloudflare Worker設定（パターンB：Worker直接デプロイ）
├── package.json
└── .github/workflows/deploy.yml   GitHub Actions自動デプロイ
```

## 実装済みの範囲（Phase 1）

- テーブル(台)4台の状態管理（空き／プレイ中／一時離席）
- 受付（顧客名・会員区分の入力、一見様デフォルト、過去の顧客名オートコンプリート）
- 開始／一時離席／再開／終了 の操作と、離席時間を正しく除外した実プレイ時間の算出
- 通常料金／3時間パック（複数回）／フリータイムの自動最安値判定（設計書4章のロジック）
- ドリンク（250/200/150/100円）・フード（350円）の加算
- 会計確定（割り勘 2〜4人対応）と売上履歴（IndexedDB）への記録
- 簡易PINログインによる設定画面のガード
- 料金・フリータイム・ドリンク価格・PINの設定変更
- JSONバックアップ（ダウンロード）／復元（アップロード）

## 未実装（次フェーズ予定）

- 来店アラート・常連分析・「ご無沙汰リスト」（Phase 2）
- 売上ダッシュボードのグラフ表示（Phase 3）
- QRコードによる複数端末間の同期（Phase 4、設計書8章）
- お得な声掛けサジェスト・混雑予測などの付加価値機能（Phase 4）

## セットアップ・動作確認手順

### 1. ローカルでテストを実行する

```bash
npm install
npm test
```

`feeCalculator.test.js`（料金計算の単体テスト16件）と、
`smoketest.js`（受付〜ドリンク追加〜一時離席〜会計確定〜顧客記録までの統合テスト）が実行され、
すべて PASS することを確認できます。

### 2. ローカルでブラウザ確認する

`src/index.html` を直接ブラウザで開くだけで動作します（ビルド不要）。
`src` 内のファイルは変更したらそのままブラウザをリロードして確認できます。

### 3. distフォルダを生成する

```bash
python3 build.py
```

`src/` の中身がそのまま `dist/` にコピーされます（現時点ではバンドル・圧縮は行っていません）。

### 4. Cloudflareへデプロイする（パターンB）

1. `wrangler.json` の `"name"` を、実際に使うCloudflare Worker名に変更してください（現在は仮の `billiard-ops` になっています）
2. GitHubリポジトリの Settings → Secrets and variables → Actions に `CLOUDFLARE_API_TOKEN` を登録
3. `main` ブランチにpushすると、GitHub Actions (`.github/workflows/deploy.yml`) が自動的に
   `build.py` を実行して `dist/` を生成し、Cloudflare Workersへデプロイします
4. CFダッシュボードの「Workers & Pages」→ 該当Worker →「ドメイン」タブから、
   カスタムドメイン（devつきサブドメイン）を追加してください

## データの保存場所について

顧客データ・売上履歴・設定は、すべて**その端末のブラウザ内（IndexedDB）**に保存されます。
CF・GitHubの容量は一切消費しません。

複数端末での運用については、設計書8章の「QRコード同期（メイン端末＋サブ端末方式）」を
Phase 2以降で実装予定です。それまでは、設定画面の「JSONバックアップ/復元」機能で
端末間のデータ移行・バックアップを行ってください。
