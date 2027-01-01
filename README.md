[![](/image/okarin.webp)](https://github.com/kajiLabTeam/okarin)

<p align="right">
© 2026 kanakanho
</p>

# 全体構成

- **okarin**
    - issueを管理するリポジトリ。issueと各リポジトリのPRを紐づけてアップデートを管理する
- [**kaede**](https://github.com/kajiLabTeam/kaede)
    - 今回のシステムの基幹リポジトリでモバイルからのデータを取得しPythonサーバーやDBとの接続などを行う
- [**nozomi**](https://github.com/kajiLabTeam/nozomi)
    - Pythonパッケージを用いてセンサデータを処理するためのサーバー
- [**rikka**](https://github.com/kajiLabTeam/rikka)
    - ロジックに全集中したパッケージリポジトリ

## ブランチ

`999/feat-add-something`
`イシュー番号/プレフィックス-ブランチ詳細`

## ローカル実行（最短）

### kaede

```sh
cd apps/kaede
pnpm install
pnpm run dev
```

### nozomi

```sh
cd apps/nozomi
uv sync --all-groups
uv run dev
```

`HOST` と `PORT` は環境変数で上書きできます。

```sh
HOST=0.0.0.0 PORT=8080 uv run start
```

## コミット前チェック

このリポジトリはルートで `lefthook` を使います。

```sh
lefthook install
```

`git commit` 時に、`kaede` と `nozomi` のチェックが両方実行されます。

`kaede` を手動で確認する場合:

```sh
cd apps/kaede
pnpm lint
pnpm exec prettier --check .
pnpm exec tsc --noEmit
pnpm build
```

`nozomi` を手動で確認する場合:

```sh
cd apps/nozomi
uv run ruff check .
uv run ruff format --check .
uv run mypy .
uv run pytest
```

## CI 対応

- `apps/kaede/**` を変更すると `Kaede CI` が実行されます（lint / format / typecheck / build / docker image build）。
- `apps/nozomi/**` を変更すると `Nozomi CI` が実行されます（lint / format / typecheck / pytest / docker image build）。

## Docker Compose 構成

- `docker/compose.yml`: 共通定義（`kaede` / `nozomi`）
- `docker/compose.local.yml`: ローカル用オーバーレイ（`postgres` / `seaweedfs` 追加、ローカルビルド）
- `docker/compose.test.yml`: test 用オーバーレイ（ローカルに近い構成で test 用 env を使用）
- `docker/compose.staging.yml`: staging 用オーバーレイ（環境変数ファイルを staging に切替）
- `docker/compose.production.yml`: production 用オーバーレイ（環境変数ファイルを production に切替）

### ローカル起動（app + postgresql + object storage）

初回はテンプレートから実ファイルを作成:

```sh
cp deploy/env/local.env.example deploy/env/local.env
cp deploy/apps/kaede.local.env.example deploy/apps/kaede.local.env
cp deploy/apps/storage-bootstrap.local.env.example deploy/apps/storage-bootstrap.local.env
cp deploy/seaweedfs/s3.local.conf.example deploy/seaweedfs/s3.local.conf
```

```sh
docker compose -p okarin-local -f docker/compose.yml -f docker/compose.local.yml up -d --build --remove-orphans
```

停止:

```sh
docker compose -p okarin-local -f docker/compose.yml -f docker/compose.local.yml down
```

ローカルの共通環境変数は `deploy/env/local.env` を使います。
`kaede` と `nozomi` で共有する Sentry 設定は `deploy/env/local.env`、`kaede` 用の S3 設定は `deploy/apps/kaede.local.env`、`storage-bootstrap` 用の認証情報は `deploy/apps/storage-bootstrap.local.env` を使います。
`FRONTEND_ORIGIN` は CORS 許可 origin として使います。通常は dashboard の origin を設定してください。

`deploy/seaweedfs/s3.local.conf` で S3 認証情報（`accessKey` / `secretKey`）を管理しています。
キーを変更する場合は `deploy/seaweedfs/s3.local.conf` と `deploy/apps/kaede.local.env` / `deploy/apps/storage-bootstrap.local.env` の対応する値を同じに更新してください。
これら実ファイルは `.gitignore` で除外されるため、GitHubには上がりません。

### センサー原本から1件を再現する（local 限定）

別のデータがない専用の Compose プロジェクトを使う。Bash、curl 7.82 以上、jq、Python 3 が必要。
上記のテンプレートを使い、`deploy/env/local.env` の `KAEDE_API_SHARED_TOKEN` に
この検証専用のランダムな値を設定する（例 `openssl rand -hex 32`）。
既存のローカル環境とポートが重ならないこと、Docker が手元のマシンに接続していることを確認する。

```bash
set -eo pipefail
export ENV=local PROJECT_NAME="okarin-seed-$(date +%s)"
echo "$PROJECT_NAME"  # 片付けまで控えておく
dc() { docker compose --env-file ./deploy/env/local.env -p "$PROJECT_NAME" -f docker/compose.yml -f docker/compose.local.yml "$@"; }
dc up -d --wait postgres seaweedfs
make db-up
make storage-init
dc up -d --build --wait kaede nozomi
ORG=$(dc exec -T postgres sh -c 'psql -XAtq -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
INSERT INTO organizations(name) VALUES ('Local seed') RETURNING id;
SQL
)
echo "$ORG"
make db-seed-local ORG_ID="$ORG"
```

seed は既存の組織に建物・1階・歩行者を各1件作る。失敗時は一括でロールバックする。
表示された ID とパスを控え、次の変数に転記する。地図は 4000 px 四方、0.05 m/px の白紙を使う。

```bash
FLOOR='floor_id の値'
PED='pedestrian_id の値'
MAP='image_object_path の値'
printf '%s' '<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="4000"><rect width="4000" height="4000" fill="white"/></svg>' |
  dc --profile tools run --rm -T storage-bootstrap sh -ec '
    export AWS_ACCESS_KEY_ID="$S3_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$S3_SECRET_ACCESS_KEY" AWS_DEFAULT_REGION="$S3_REGION"
    aws --endpoint-url "$S3_ENDPOINT" s3 cp - "s3://$S3_BUCKET/$1" --content-type image/svg+xml
  ' sh "$MAP"
```

付属の加速度・角速度 CSV からセンサー値と相対時刻のみを取り出し、架空の基準日時を使う。
別の原本を使う場合も `contracts/data-types/{acce,gyro}.v1.json` に合わせ、
同じ時間原点で単調非減少のナノ秒、正の Unix ミリ秒、3軸の数値を用意する。
端末情報や元のメタデータは送らない。

```bash
API=http://localhost:8080/api
TOKEN=$(sed -n 's/^KAEDE_API_SHARED_TOKEN=//p' deploy/env/local.env)
api() { curl -sS --fail-with-body -H "Authorization: Bearer $TOKEN" "$@"; }
tmp=$(mktemp -d)
python3 - "$tmp" <<'PY'
import csv,sys
from pathlib import Path
for sensor, name in [('Accelerometer','acce'),('Gyroscope','gyro')]:
    with open('sample-csv/input/90steps_turn_elevator/'+sensor+'.csv') as f, open(Path(sys.argv[1])/(name+'.csv'),'w') as out:
        rows=csv.reader(f)
        next(rows)
        print('timestamp_ns,wall_time_ms,x,y,z',file=out)
        for seconds,x,y,z in rows:
            t=1+float(seconds)
            print(round(t*1e9),1700000000000+round(t*1e3),x,y,z,sep=',',file=out)
PY
api --json "{
  \"floor_id\":\"$FLOOR\",\"pedestrian_id\":\"$PED\",
  \"assets\":[{\"data_type\":\"acce\",\"schema_version\":\"1\",\"format\":\"csv\"},
            {\"data_type\":\"gyro\",\"schema_version\":\"1\",\"format\":\"csv\"}],
  \"constraints\":[{\"seq\":0,\"point_type\":\"start\",\"x\":2000,\"y\":2000,\"direction\":90}]
}" "$API/recordings/init" > "$tmp/init.json"
RID=$(jq -er .recording_id "$tmp/init.json")
echo "$RID"
for type in acce gyro; do
  url=$(jq -er --arg t "$type" '.available_assets[] | select(.data_type==$t) | .object_upload_url' "$tmp/init.json")
  curl -fsS -H 'Content-Type: text/csv' -T "$tmp/$type.csv" "$url"
done
curl -fsS -X PUT --json '{"schema_version":1,"recording_start_wall_time_ms":1700000000000}' "$(jq -er .upload_urls.metadata "$tmp/init.json")"
api -X POST "$API/recordings/$RID/complete-upload"
api "$API/recordings/$RID" | jq .
```

`RID` を控え、詳細の `upload_status` が `ready`、両資産の `validation_status` が
`valid` であることを確認する。次に PDR を1回実行する。歩行データ一覧は利用者の
組織セッションが必要なため、ここではサービス用トークンで測位実行一覧と詳細を確認する。

```bash
runs="$API/organizations/$ORG/positioning-analysis-runs"
api -H "Idempotency-Key: local-$RID" --json "{\"recording_ids\":[\"$RID\"],\"pipeline_ids\":[\"pdr\"],\"parameters_by_pipeline\":{}}" "$runs" >"$tmp/run.json" || { cat "$tmp/run.json"; exit 1; }
RUN=$(jq -er .analysis_run_id "$tmp/run.json")
echo "$RUN"
api "$runs" | jq .
api "$runs/$RUN" | jq .
```

一覧に `RUN` があり、詳細の対象が `RID` と一致し、最終的に `result_trajectory_id` が
返ることを確認する。処理中なら数秒後に詳細の GET だけ繰り返す。
Mio で確認する場合はこのローカル組織の manager または owner として認証し、
歩行データ一覧で同じ収録 ID を確認する。seed の歩行者はログイン用アカウントではない。

終了時は `dc ps` と `echo "$PROJECT_NAME"` で今回新設した専用プロジェクトであること、
他のデータがないことを確認する。**以下の down は指定プロジェクトの全ボリュームを消す**。
普段の local や共有環境では実行しない。再現を繰り返すときは新しいプロジェクトで最初から開始する。

```bash
dc ps
echo "$PROJECT_NAME"
[[ "$PROJECT_NAME" =~ ^okarin-seed-[0-9]+$ ]] && dc down --volumes
rm -f "$tmp"/{acce.csv,gyro.csv,init.json,run.json}
rmdir "$tmp"
```

### test / staging / production の環境変数

- `deploy/env/test.env.example` をベースに test 用の共通 env 実ファイルを作成してください。
- `deploy/apps/kaede.test.env.example` をベースに test 用の `kaede` env を作成してください。
- `deploy/apps/storage-bootstrap.test.env.example` をベースに test 用の `storage-bootstrap` env を作成してください。
- `deploy/seaweedfs/s3.test.conf.example` をベースに test 用の SeaweedFS 実ファイルを作成してください。
- `deploy/env/staging.env.example` と `deploy/env/production.env.example` をベースに共通 env の実ファイルを作成してください。
- `deploy/apps/kaede.staging.env.example` と `deploy/apps/kaede.production.env.example` をベースに `kaede` 用 env を作成してください。
- `deploy/apps/storage-bootstrap.staging.env.example` と `deploy/apps/storage-bootstrap.production.env.example` をベースに `storage-bootstrap` 用 env を作成してください。
- `deploy/seaweedfs/s3.staging.conf.example` と `deploy/seaweedfs/s3.production.conf.example` をベースに SeaweedFS の実ファイルを作成してください。
- 各環境の compose override が対応する `env_file` を持ちます。必要なら `ENV_FILE` で上書きできます。

### kaede API shared token 認証

`kaede` には `KAEDE_API_SHARED_TOKEN` を使った認証 middleware があります。
この値が設定されている環境では、`/api/*` へのリクエストに以下の header が必要です。

```http
Authorization: Bearer <KAEDE_API_SHARED_TOKEN>
```

token は環境ごとに別の値を使ってください。
同じ token を test / staging / production で使い回すと、test 用に配った token で production API も叩けるためです。

生成例:

```sh
openssl rand -hex 32
```

`deploy/env/*.env.example` には `KAEDE_API_SHARED_TOKEN` の項目があります。
実際の `deploy/env/test.env` / `deploy/env/staging.env` / `deploy/env/production.env` では、placeholder ではなく生成した値に置き換えてください。

local では `KAEDE_API_SHARED_TOKEN=` のように空のままにすると middleware は無効になります。
スマホアプリから test 環境などを叩く場合は、API base URL と同じ環境の token を使ってください。

例:

```sh
curl -H "Authorization: Bearer ${KAEDE_API_SHARED_TOKEN}" \
  http://<kaede-host>:8080/api/pedestrians
```

`/api/trajectories/callback` は Nozomi からの callback 用 endpoint で、別途 callback token を検証するため shared token 認証の対象外です。
また、`GET /` の health check は shared token なしでアクセスできます。

### test 手動デプロイ

手動で `docker compose` を直接実行する場合は、runtime metadata 用ファイルを先に作成してください。

```sh
mkdir -p /var/tmp/okarin/runtime
touch /var/tmp/okarin/runtime/test.env
```

```sh
ENV_FILE=./deploy/env/test.env \
DEPLOY_META_FILE=/var/tmp/okarin/runtime/test.env \
docker compose -p okarin-test -f docker/compose.yml -f docker/compose.test.yml up -d --build --remove-orphans
```

停止:

```sh
ENV_FILE=./deploy/env/test.env \
DEPLOY_META_FILE=/var/tmp/okarin/runtime/test.env \
docker compose -p okarin-test -f docker/compose.yml -f docker/compose.test.yml down
```

### staging 手動デプロイ

```sh
mkdir -p /var/tmp/okarin/runtime
touch /var/tmp/okarin/runtime/staging.env
```

```sh
ENV_FILE=./deploy/env/staging.env \
DEPLOY_META_FILE=/var/tmp/okarin/runtime/staging.env \
docker compose -p okarin-staging -f docker/compose.yml -f docker/compose.staging.yml up -d --build --remove-orphans
```

### production 手動デプロイ

```sh
mkdir -p /var/tmp/okarin/runtime
touch /var/tmp/okarin/runtime/production.env
```

```sh
ENV_FILE=./deploy/env/production.env \
DEPLOY_META_FILE=/var/tmp/okarin/runtime/production.env \
docker compose -p okarin-production -f docker/compose.yml -f docker/compose.production.yml up -d --build --remove-orphans
```

停止:

```sh
ENV_FILE=./deploy/env/production.env \
DEPLOY_META_FILE=/var/tmp/okarin/runtime/production.env \
docker compose -p okarin-production -f docker/compose.yml -f docker/compose.production.yml down
```

### SSH 先で Makefile を使う

SSH でログインしたら、リポジトリのディレクトリで対象環境を `ENV=test|staging|production` から指定します。

```sh
make ps ENV=staging DOCKER_BIN='sudo docker'
make logs ENV=staging DOCKER_BIN='sudo docker'
make db-status ENV=staging DOCKER_BIN='sudo docker'
```

Compose を使うターゲットは、指定した環境の `deploy/env/<環境>.env` と Compose 設定を使います。SSH デプロイ済みの環境では、デプロイ時に用意したアプリ別の env ファイルと runtime metadata も使います。sudo が不要な場合は `DOCKER_BIN` の指定を省略できます。sudo 経由でファイルパスを上書きする場合は、ホストの sudo ポリシーで許可されていれば `DOCKER_COMPOSE_BIN='sudo --preserve-env=ENV_FILE,KAEDE_ENV_FILE,STORAGE_BOOTSTRAP_ENV_FILE,DEPLOY_META_FILE docker compose'` を指定してください。

PostgreSQL に接続する場合も同じように環境を指定します。

```sh
make db-in ENV=test
make db-in ENV=staging
make db-in ENV=production
```

`db-in` は指定した Compose プロジェクトの起動済み PostgreSQL コンテナに接続します。ホスト側の env ファイルは不要です。ローカルでは `make db-in`、Docker の実行に sudo が必要なホストでは `make db-in ENV=staging DOCKER_BIN='sudo docker'` を使います。デプロイ時に別のプロジェクト名を使った場合は、`PROJECT_NAME` も指定してください。

## SSH デプロイスクリプト

環境ごとにデプロイスクリプトを分ける想定です。

```sh
./deploy/scripts/deploy-test.sh [release_ref]
./deploy/scripts/deploy-staging.sh [release_ref]
./deploy/scripts/deploy-production.sh [release_ref]
```

- 各スクリプト内で対象環境を固定しています
- 各スクリプトは `docker compose` を直接実行します
- 既定では `sudo docker compose` を使います。不要な環境では `DOCKER_COMPOSE_BIN='docker compose'` で上書きしてください
- `docker inspect` も既定では `sudo /usr/bin/docker` を使います。不要な環境では `DOCKER_BIN='docker'` で上書きしてください
- `postgres` と `seaweedfs` だけを pull し、`kaede` と `nozomi` は `up --build` で更新します
- 各スクリプトは `postgres` / `seaweedfs` 起動後に `dbmate up` と `storage-bootstrap` を実行してからアプリを起動します
- deploy 成功時の revision は `/var/tmp/okarin/revisions/*.last_successful` に保存します
- deploy 成功時の runtime metadata は `/var/tmp/okarin/runtime/*.env` に保存します
- `deploy/scripts/*.sh` 経由のデプロイでは runtime metadata ファイルも自動で作成します
- 外部公開している `kaede` では `GET /` の応答に `deploy_ref` / `revision` / `deployed_at` が含まれるため、外から現在のデプロイ内容を確認できます

例:

```sh
curl http://<kaede-host>:8080/
```
- 引数が空なら `SSH_ORIGINAL_COMMAND` を使います
- それも空なら `main` を deploy 対象にします

### rollback 手順

直前に成功した revision は以下で確認できます。

```sh
cat /var/tmp/okarin/revisions/staging.last_successful
cat /var/tmp/okarin/revisions/production.last_successful
```

手動 rollback は、保存済みの `REVISION` をそのまま deploy スクリプトへ渡して実行します。deploy スクリプトは branch / tag / commit SHA のいずれも受け付けます。

```sh
REVISION=$(sed -n 's/^REVISION=//p' /var/tmp/okarin/revisions/staging.last_successful)
./deploy/scripts/deploy-staging.sh "$REVISION"
```

```sh
REVISION=$(sed -n 's/^REVISION=//p' /var/tmp/okarin/revisions/production.last_successful)
./deploy/scripts/deploy-production.sh "$REVISION"
```

注意:

- DB migration を含むため、rollback 対象 revision が現在の DB スキーマと互換かを確認してください
- deploy 失敗時は `docker compose ps` と各サービスログを確認してから rollback を判断してください
