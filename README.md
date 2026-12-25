# samechan-crawler

💭 Twitter アカウント「[SameGauu](https://twitter.com/SameGauu)」のツイートを取得し、Discord に投稿するクローラーです。

## 機能

- 指定した Twitter アカウントのツイートを定期的に取得
- 新しいツイートを Discord に通知
- 既に通知したツイートの重複通知を防止

## 必要要件

- Node.js （`.node-version` 参照）
- pnpm

## インストール

```bash
# リポジトリのクローン
git clone https://github.com/tomacheese/samechan-crawler.git
cd samechan-crawler

# 依存関係のインストール
pnpm install
```

## 設定

`data/config.json` を作成し、必要な設定を行います。

```json
{
  "twitter": {
    "username": "your-twitter-username",
    "password": "your-twitter-password",
    "otpSecret": "your-otp-secret",
    "emailAddress": "your-email-address"
  },
  "discord": {
    "webhookUrl": "https://discord.com/api/webhooks/..."
  }
}
```

`twitter.otpSecret` と `twitter.emailAddress` は省略できます。`discord` には `webhookUrl`、または `token` と `channelId` の組のどちらかが必須です。Bot Token を使用する場合:

```json
{
  "twitter": {
    "username": "your-twitter-username",
    "password": "your-twitter-password"
  },
  "discord": {
    "token": "your-bot-token",
    "channelId": "channel-id"
  }
}
```

### 環境変数

すべて省略できます。

| 変数                               | 説明                                                               | 既定値                        |
| ---------------------------------- | ------------------------------------------------------------------ | ----------------------------- |
| `TARGET_TWITTER_USERNAME`          | 取得対象の Twitter ユーザー名                                      | `SameGauu`                    |
| `CONFIG_PATH`                      | 設定ファイルのパス                                                 | `./data/config.json`          |
| `NOTIFIED_PATH`                    | 通知済みツイート ID の保存先                                       | `./data/notified.json`        |
| `COOKIE_CACHE_PATH`                | ログイン Cookie のキャッシュ先 (有効期限 7 日)                     | `./data/twitter-cookies.json` |
| `LOG_DIR`                          | ログの出力先                                                       | `logs`                        |
| `PROXY_SERVER`                     | プロキシのホスト、または URL (`host:port` / `http(s)://host:port`) | なし                          |
| `PROXY_USERNAME`, `PROXY_PASSWORD` | プロキシの認証情報 (両方指定時のみ有効)                            | なし                          |

Cookie キャッシュの保存時には、保存先ディレクトリの権限を `0700`、ファイルの権限を `0600` に設定します。既存のディレクトリやファイルにも適用されます。

`PROXY_SERVER` を設定すると、ログインとログイン後の Twitter API 取得の両方がそのプロキシを経由します。

初回実行時は、取得したツイートを通知せずに通知済みとして保存します。

## 使用方法

```bash
# ビルド（TypeScript を dist/ にコンパイル）
pnpm build

# 実行（ビルド済みの dist/main.js を node で実行）
pnpm start

# 開発モード（tsx で TypeScript を直接実行し、ファイル変更を監視）
pnpm dev
```

1 回の実行でツイートを取得して通知し、終了します。

## テスト

```bash
# vitest でテストを実行し、カバレッジを計測
pnpm test
```

テストは実際のネットワークや認証情報を使いません。

## Docker での実行

```bash
docker compose up -d
```

イメージはビルドステージで TypeScript をコンパイルし、実行ステージでは本番依存と `dist/` のみを持って `node dist/main.js` を実行します。Dockerfile の pnpm の版は `package.json` の `packageManager` と同じ版に揃えます。

`./data` がコンテナの `/data` にマウントされます。`entrypoint.sh` が実行後 10 分待機して再実行を繰り返すため、定期実行されます。

## ライセンス

このプロジェクトは MIT ライセンスの下で公開されています。
