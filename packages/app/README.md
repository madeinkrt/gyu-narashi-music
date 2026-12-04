# @midi-tool/app（S0-2 本番アプリ）

ピアノロール中心のキーエディタ＋ステップ入力、Web Audio の合成音による再生、端末内保存（IndexedDB）、束の持ち出し、MIDI 書き出し。核 `packages/core` を使う（S0-1 時点の核に、テンポ・拍子の値の編集、テンポ・拍子の追加・削除・移動、調号、ベロシティ、トラック作成の取り消し、modifiedAt、支援設定を追加したもの。アプリから核の内部を書き換えない）。

- 編集はすべて核の編集セッション（`createEditSession`・`sessionApply`・`sessionUndo`・`sessionRedo`・`sessionCreateTrack`・`sessionSetAssist`）を通す。セッションには端末の時計を渡し、modifiedAt は核が確定ごとに更新する（アプリ・保存層は書き換えない）。テンポ・拍子の値の編集（情報行の［テンポ・拍子］）も同じ履歴の1単位で、伴奏 MIDI の該当イベントのデータバイトだけを変える（原本チャンク方式）。`applyOperations` の直接呼び出し・試験専用 hook は本番コードで使わない。
- 全削除（［修正］タブの［全ノート削除…］）：編集対象トラックの確定済みノート全件を、トラック名と件数を示す確認のあと、delete の1束として `sessionApply` に渡す（1つの確定。↶1回で全件が同じ ID で戻り、↷1回で再び空）。確認時の内容（トラック・改訂・ノート ID）と確定時の内容が違えば削除しない。成功時は選択解除・カーソルを編集範囲の先頭へ・再生中なら既存の停止。0件は案内だけ。
- S0 仕上げ（2026-12-04）：ノートを選んだとき・前後の音へ移ったときに試聴する。位置と長さのスナップは共通の1つのグリッド（§2）。選択ノートの強さ（ベロシティ）を［修正］タブで変えられる（§4）。トラック作成も ↶ で取り消せる（§6）。スケール支援・グリッド・ステップ長は project.json の `assist`（§9、核で確定。取り消しの対象外）。起動時の入力方式はロール直接タップ（§12）。［テンポ・拍子］シートでテンポ・拍子の追加・削除・移動と調号の値を編集できる。
- 配信は Tailscale Serve の **HTTPS**（tailnet 内限定、Tailscale の証明書）。本番ビルドに manifest・アイコン・サービスワーカー（`sw.js`：ビルドごとのキャッシュへ全資産を事前キャッシュ、待機して［更新］で切替）を含め、オフライン起動とインストールに対応する。HTTP（安全なコンテキストでない）ではサービスワーカーを登録しない。保存データ（IndexedDB）は配信元のオリジンごとに別なので、旧 HTTP のデータは束の持ち出し→HTTPS での取り込みで引き継ぐ。
- 外部 CDN・外部 API・分析・外部フォント・外部音源・サンプル音源は使わない。通信は配信元からのアプリ資産の取得だけで、楽曲データは送らない。

## 構成

| パス | 内容 |
|---|---|
| `src/editor.ts` | コマンド層（ステップ入力・修正・取り消し・全削除 → 核の編集セッション） |
| `src/input.ts` | 入力方式3種（確定方式・即置き・ロール直接タップ）の解釈とスナップ規則（S0-P 試作の操作仕様。確定は editor.ts の同じ経路） |
| `src/playback.ts` | 再生エンジン（先読みスケジューラ、予約表、編集時の取消・再予約、H27 (B) の音色選択、ベロシティ→音量） |
| `src/webaudio.ts` | 発振器＋音量包絡の合成音（サンプル音源なし） |
| `src/timeline.ts` | テンポマップ（核の `tempoMap`）による tick⇔秒、拍子による小節.拍.tick。テンポ・拍子の編集を反映した核の `editedSource` から作る |
| `src/tempo.ts` | テンポ・拍子の編集シートの中身（行の作成、BPM・拍子の入力の検査、格納値 µs への決定的な変換 round(60,000,000÷BPM)） |
| `src/scale.ts` | スケール支援（なし／光らせる／吸着） |
| `src/model.ts` | スナップショットから表示・再生用の写し、未解釈イベント一覧、差分 |
| `src/storage.ts`・`src/saver.ts` | IndexedDB の保存（改訂単位・競合検出・1タブ排他）、自動保存、A10 の書き出し |
| `src/zip.ts` | 束（project.json・song.mid・source/acc.mid）の無圧縮 zip |
| `src/roll.ts` | ピアノロールの描画とタップ・ドラッグの判定（設計 §6.7） |
| `src/main.ts` | 画面の配線・ページの寿命（visibilitychange・pagehide・pointercancel） |
| `index.html`・`style.css` | 画面（縦持ち主、横向きは崩れない最低限） |
| `manifest.webmanifest` | B2 の実測用（`--b2-probe` のときだけビルドに入る）。本番の dist には入れない |
| `scripts/build.ts` | 型検査＋出力（tsc）→ `dist/` |
| `scripts/serve.ts`・`start-server.ps1`・`stop-server.ps1` | 127.0.0.1 だけで待ち受ける静的サーバと、PID・開始時刻・コマンドライン照合つきの起動・停止 |
| `test/` | 単体試験（`node --test`）。入力は `testdata/synthetic`（読み取り専用）と試験内で作る小さな SMF。`parity.test.ts` は S0-P 試作との操作パリティ、`deleteall.test.ts` は全削除 |

## 依存（版固定・lockfile あり）

| 名前 | 版 | ライセンス | 用途 | 代替 |
|---|---|---|---|---|
| typescript（`@typescript/typescript-win32-x64` を含む） | 7.0.2 | Apache-2.0 | 型検査と JS 出力（開発時のみ。実行時依存なし） | Node の型除去（実行のみ。型検査は不可） |

実行時依存はゼロ。Vite は使っていない（tsc の `rewriteRelativeImportExtensions` で `.ts` の import を `.js` に書き換えた ES モジュールをそのまま配信するため、追加の依存が要らない）。

## 手順（`packages/app` で、Node v26.14.0）

```
npm ci                         # 依存（typescript 7.0.2）を lockfile どおりに入れる
npm run typecheck              # アプリの型検査（strict）
npm run typecheck:core         # 核の型検査
npm test                       # 単体試験（node --test test/）
npm run build                  # dist/ を作る（dist/build-manifest.json にビルド ID と各ファイルの SHA-256）
```

## 配信（tailnet 内限定。HTTPS）

```
powershell -ExecutionPolicy Bypass -File scripts\start-server.ps1 -Dist <…\packages\app\dist> -Port 18625 -Log <access.log> -PidFile <server.pid.json>
tailscale serve --bg --https=8625 http://127.0.0.1:18625    # HTTPS（旧：--http=8625。既存 8624 は触らない）
# 取り下げ：tailscale serve --https=8625 off   （tailscale serve reset は使わない）
# 停止   ：powershell -ExecutionPolicy Bypass -File scripts\stop-server.ps1 -PidFile <server.pid.json>
```

Funnel（インターネット公開）は使わない。URL・起動・復旧の記録は `work/S0-2-resume/deployment-record.md`（HTTP 時代）と `work/S0-2-finish-2026-12-04-retry-01/deployment-record.md`（HTTPS 化）。

## 試験用の保存領域

URL に `?db=<名前>` を付けると別の IndexedDB を使う（既定 `midi-tool-s0`）。保存失敗の試験は試験用の領域・試験用プロジェクトだけで行う。`?home` を付けると前回のプロジェクトを自動で開かない。

## 診断

`window.__midiApp`（状態・操作記録の読み取り口）。メニュー「操作記録を書き出す」でコマンド数・取り消し数・所要時間・予約ログ・保存・書出ログを JSON で保存できる（端末内のみ）。
