# @midi-tool/core（S0-1）

SMF の無損失コーデック、原本保全、管理トラック、プロジェクト形式、書き出しの自己検証。UI・再生・保存領域を持たない。

- 契約：`spec/core-io-contract.md`、`spec/project-format.md`、`spec/managed-track.md`、`spec/input-classification.md`
- 依存：なし（`spec/dependencies.md`）
- 試験：`node --test test/`（このディレクトリで。Node v26.14.0 で確認）

## S0-2 へ渡す境界

| 使えるもの | 内容 |
|---|---|
| `readSmf` の結果 | 分類と理由、チャンク一覧、トラックごとのイベント列（絶対 tick・順序・チャンネル・データ・生バイト・ランニングステータスの有無）、テンポマップ（`tempoMap`）、余りバイト |
| 読み切れないトラック | `TrackParse.ok=false` と `error.code`・位置。読めた所までのイベント。表示・再生では「解析不能」と明示する（preserve-only） |
| 警告 | `issues` の W-* （共用・ch10・保全のみ・MIDI が勝つ） |
| 管理トラック | `createManagedTrack`・`applyOperations`（add）・`exportSong`・束 |

未実装（S0-2 以降）：delete・modify 操作、取り消し、保存領域・自動保存・保存状態表示・排他・保存失敗時の扱い（A10 未承認）、zip、再生、UI。再生が解釈する範囲（H27 の決定：チャンネルごとの合成音色、ベロシティ反映）は再生側の責務で、核は全イベントを保全するだけ。

## PWA への移植の注意

- ソースは型注釈の除去だけで動く構文に限っている（enum・namespace・引数プロパティなし）。import は `.ts` 拡張子付きの相対パス（Vite では `allowImportingTsExtensions` 相当の設定が要る）。
- 核は時計・乱数・ファイル・DOM・音声・暗号 API を使わない。SHA-256 と UTF-8 は自前実装。時刻は呼び出し側が渡す。
- 型検査（tsc）は未実施。S0-2 でビルド環境を入れるときに型検査を加えること。
