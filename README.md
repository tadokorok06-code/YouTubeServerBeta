# 寿司tube (Sushi-Tool-App)

- **GitHub リポジトリ**: https://github.com/tadokorok06-code/sushi-tool-app
- **起動ポート**: `Port 3000` (`http://localhost:3000`)
- **製作者**: 寿司
- **概要**: 6ch民

---

## 主な機能

- **YouTube 統合プレイヤー (15サーバー構成 + 自動復旧)**
  - 高速プロキシ再生・結合MP4・HLS・正規 Edu再生 (`youtubeeducation.com`)
  - 外部 Invidious / Zernio / Piped 300+ ノードの生存監視・自動復旧
  - 全プラットフォーム対応のリアルタイム自動翻訳・Google Drive 経由保存
- **YAJU & AI (スタジオワークスペース)**
  - **APIなし**: `YAJU & AI 1.5 Pro` (Web検索 + Wikipedia RAG 統合)・`YAJU Deep Research` ほか無料推論モデル群
  - **APIあり**: サーバー側プロキシ保護された Gemini API モデル群
- **Pixiv (R-18対応) & 広告なし漫画リーダー (漫画Raw・モモンガッ・同人スマート・イタドウ)**
  - **6系統画像プロキシ切替**: 独自プロキシ / `wsrv.nl` / `i0.wp.com` / `images.weserv.nl` / `i2.wp.com` / `DDG画像`（エラー時は6系統を自動フォールバック）
- **ニコニコ動画 (5専用プロキシサーバー + 弾幕コメント)**
- **Scratch Explorer (大容量検索・TurboWarp再生)**
  - 検索・クリエイターページ・スタジオページ・投稿/コメント表示・もっと読み込む対応
- **全画面ステルス Web ブラウザ (5サーバー・DuckDuckGo 検索)**
- **全検索欄 リアルタイム予測検索**
  - YouTube / Pixiv / ニコニコ / 漫画 / Scratch / Web 検索のすべてでキー入力ごとの予測候補に対応

## セットアップ & Port 3000 起動方法

```bash
git clone https://github.com/tadokorok06-code/sushi-tool-app.git
cd sushi-tool-app
npm install
cp .env.example .env

# Port 3000 で開発サーバーを起動
npm run dev
```

本番ビルドおよび **Port 3000** での本番サーバー起動：

```bash
npm run build
PORT=3000 npm start
```

起動後、ブラウザで **`http://localhost:3000`** にアクセスしてください。

### クラウド環境へのデプロイ方法 (Render / Railway / VPS)

1. GitHub リポジトリ (`https://github.com/tadokorok06-code/sushi-tool-app`) を接続します。
2. **Build Command**: `npm install && npm run build`
3. **Start Command**: `npm start`
4. **環境変数**: `PORT=3000`（プラットフォームが自動設定する場合は不要）、Gemini API 利用時は `GEMINI_API_KEY` を設定してください。

## 環境変数

- `PORT` (デフォルト: `3000`): 待ち受けポート番号。
- `GEMINI_API_KEY`（任意）: サーバー側 Gemini API および翻訳で使用（未設定時は無料エンジンを使用）。
- `APP_URL`（任意）: 公開 URL。
