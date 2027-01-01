# kaede

## 実行

以下のバージョンでしか動きません。`package.json`で指定しているので確認してください。

```
node.js : >= 22.13.0
pnpm : >= 10.0.0
```

```txt
pnpm install
pnpm run dev
```

## 組織承認後のGoogleログイン

`OIDC_ENABLED=true` の環境では、組織作成申請の承認時にGoogleプロバイダーを登録し、
OIDCを有効化して作成者の既存Google Identityをowner Membershipへ紐づけます。
作成者はGoogleで組織に再認証した後、その組織へアクセスできます。
Hosted Domain制限は自動継承せず、参加には引き続き招待または既存Membershipが必要です。
OIDCが環境で無効の場合、または作成者にGoogle Identityがない場合は従来の設定を維持します。

この修正より前に承認した組織は、対象DBとOIDC環境変数を設定して以下を実行します。
既定では確認のみです。認証Policyが初期値、プロバイダー未登録、申請者がactive ownerの
組織だけを対象とし、変更済みの設定は上書きしません。

```sh
pnpm initialize:organization-oidc second-org
pnpm initialize:organization-oidc second-org --execute
```

デプロイ済みkaedeコンテナ内では、同じ引数でコンパイル済みCLIを実行できます。

```sh
node dist/cli/initialize-approved-organization-oidc.js second-org
node dist/cli/initialize-approved-organization-oidc.js second-org --execute
```

処理全体は単一トランザクションで、監査イベントも保存します。適用後の再実行は変更せず
`auth_policy_already_configured` で終了します。別Userに属するGoogle Identityとの競合は
エラーにしてロールバックし、email一致によるUser統合は行いません。

## Legacy recordings の data-assets 移行

旧 `recordings.raw/<organization_id>/<recording_id>/` オブジェクトを、既存の raw オブジェクトを変更せずに `data_assets` と関連テーブルへ登録する one-shot 移行です。`acce` と `gyro` の CSV のみが対象で、欠損・不正なオブジェクトと catalog 非対応 target は JSON の `missing_items` / `items` に一覧化されます。

まず dry-run で確認します（既定値も dry-run です）。dry-run は DB/S3 の読み取りだけを行い、移行行・完了マーカーを書き込みません。

```txt
pnpm migrate:legacy-recordings --dry-run
```

内容を確認して実行する場合だけ `--execute` を明示します。

```txt
pnpm migrate:legacy-recordings --execute
```

実行は recording/data type ごとのトランザクションで行われます。既に `recording_data_assets` の関連がある項目は `already_migrated` となり、再実行しても追加 asset は作成されません。全項目が成功または既移行になった場合だけ `application_data_migrations` に完了マーカーが記録されます。失敗・欠損がある場合は exit code 1 なので、JSON の `missing_items` を確認して問題解消後に再実行してください。

Sentry を使う場合は `SENTRY_DSN` を設定してください。必要に応じて `SENTRY_TRACES_SAMPLE_RATE` と `SENTRY_SEND_DEFAULT_PII` も使えます。

## BLE再解析のビーコン配置

解析に使用するmetadataの`ble.configuration.beacons`がある場合、計測時の配置を
`resource.beacon_layout`へ変換して使用します。現在のフロア管理で移動・無効化・削除しても、
過去の計測の配置には反映しません。typed metadata assetと旧`raw/metadata.json`の両方に対応します。

- 計測時に`enabled=false`だったビーコンは除外します。現在のDBの有効・無効は参照しません。
- metadata自体や`ble.configuration`がない旧データだけ、従来どおり現在の配置を使います。
  この場合、計測当時の配置を再現できる保証はありません。
- 空・全台無効・不正・別フロア・重複IDの配置を、現在のDB設定で補完しません。
  配置が必要なBLE解析は`RESOURCE_NOT_AVAILABLE`となります。
- metadataが一意に選べない、無効、形式やschemaが未対応の場合も現在の配置へ戻しません。
  読み込み・照合障害は該当metadataを利用不可にし、他の計測の一覧取得を妨げません。
  固定先への保存だけが失敗した場合はBLE用配置を利用不可にし、非BLEは元metadataのキーと
  取得済み内容のチェックサムで続行できます。障害箇所はrecording IDとともにサーバーログへ記録します。

配置はbeacon_id順に正規化し、内容のSHA-256をobject keyとチェックサムに使用します。
解析runのinput manifestにそのobject keyとチェックサムを保存します。
配置の抽出に使ったmetadata自体もSHA-256付きの専用キーに保存し、解析に同じ内容を渡します。
typed metadataの既存チェックサムも読み取り時に照合します。元のmetadataが後から上書きされても、
そのrunのmetadataとビーコン配置が別の世代になることを防ぎます。
新規生成・再実行する解析が対象で、既存の軌跡・動画は変更しません。

この対応で固定するのはビーコン配置です。地図画像・縮尺・開始条件は既存の解決処理を使います。
軌跡全体の一致には、エンジンのコミット・解析パラメーター・PFの乱数seedもそろえる必要があります。
再実行時の地図・縮尺・開始条件が変わると、計測当時と同じビーコン配置でも結果は変わり得ます。

## Database

`kaede` の DB アクセスは `Kysely` を使い、型定義は実 DB スキーマから codegen する。

スキーマ変更時の基本手順:

```txt
make up ENV=local
make db-up ENV=local
pnpm run db:codegen
```

- migration の正本はリポジトリルートの `db/migrations/*.sql`
- `pnpm run db:codegen` は local PostgreSQL に接続して `src/services/db/generated.ts` を更新する
- migration 追加後や `db/schema.sql` 更新後は codegen もあわせて実行する

## Linter,Formatter

Linterの実行:`pnpm lint`
Linterの実行時にFixableな箇所を直す:`pnpm lint:fix`
Formatterを実行:`pnpm format`

## Git Hook

リポジトリルートで`lefthook`を使います。

`lefthook`をインストールしていない場合はインストールをしてください。

brewの場合:`brew install lefthook`

初回だけルートで`lefthook install`を実行してください。

コミット前の確認を手動で行う場合:

```txt
pnpm lint
pnpm exec prettier --check .
pnpm exec tsc --noEmit
```

## 放置された未転送の収録を整理する

Kaede のビルド済みコンテナで日次実行する。既定では候補を集計するだけで、
`counts` に組織 ID 別の件数、`cutoff` に基準日時、`errors` に失敗件数を出す。
照会エラーはその収録を保留し、終了コード 1 で通知する。

```sh
node dist/cli/cleanup-empty-recordings.js
```

例として、運用ホストの cron で毎日 03:20 に確認する場合は、環境に合わせて
Compose のプロジェクト名を指定する。該当する稼働中の Kaede が1台の構成を想定する。

```cron
20 3 * * * docker exec "$(docker ps -q --filter label=com.docker.compose.project=okarin-local --filter label=com.docker.compose.service=kaede)" node dist/cli/cleanup-empty-recordings.js
```

作成・最終更新からともに60日超（署名 URL の有効期間＋24時間の方が長ければそちら）で、
未削除の accepted に限定する。URL の再発行時に最終更新日時を更新する。
軌跡・解析・他収録からの参照がある場合、不明な資産構成、ストレージの収録プレフィックスに
1件でもキーがある場合は残す。ロック中のものは次回に回す。

保持期間と集計結果の確認後、**更新日時を記録する版を配備してから、旧版が発行した
URL の最長有効期間＋24時間以上経過した後に限り**、コマンド末尾に `--execute` を追加する。
対象の収録と専有の未転送資産を1収録ずつ DB から物理削除する。オブジェクトと端末上の記録は変更しない。
削除を停止するには `--execute` を外す。
