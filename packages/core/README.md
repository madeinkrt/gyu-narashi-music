# @midi-tool/core（S0-1 の核に、編集操作と取り消し、テンポ・拍子の値の編集、構造の編集・調号・ベロシティ・トラック作成の履歴・modifiedAt・支援設定・形式 0.2.0 を追加）

SMF の無損失コーデック、原本保全、管理トラック、プロジェクト形式、書き出しの自己検証。UI・再生・保存領域を持たない。

- 契約：`spec/core-io-contract.md`、`spec/project-format.md`、`spec/managed-track.md`、`spec/input-classification.md`
- 依存：なし（`spec/dependencies.md`）
- 試験：`node --test test/`（このディレクトリで。Node v26.14.0 で確認）。`test/core.test.ts`（S0-1 の契約試験）と `test/edit.test.ts`（modify・delete・束の全か無か・ID・改訂・取り消し／やり直し）、`test/meta.test.ts`（テンポ・拍子の値の編集）

## S0-2 へ渡す境界

| 使えるもの | 内容 |
|---|---|
| `readSmf` の結果 | 分類と理由、チャンク一覧、トラックごとのイベント列（絶対 tick・順序・チャンネル・データ・生バイト・ランニングステータスの有無）、テンポマップ（`tempoMap`）、余りバイト |
| 読み切れないトラック | `TrackParse.ok=false` と `error.code`・位置。読めた所までのイベント。表示・再生では「解析不能」と明示する（preserve-only） |
| 警告 | `issues` の W-* （共用・ch10・保全のみ・MIDI が勝つ） |
| 管理トラック | `createManagedTrack`・`applyOperations`（add・modify・delete）・`exportSong`・束 |
| 取り消し・やり直し | 編集セッション：`createEditSession`・`sessionApply`・`sessionUndo`・`sessionRedo`・`sessionCreateTrack`・`sessionMarkPersisted`・`sessionProject`・`sessionHistory` |

## 編集操作と取り消し

- `modify`：`{opId, op:'modify', target:'n<k>', set:{tick?,dur?,pitch?,vel?}, trackId?, expect?}`。ID は変わらない。`set.vel`（ベロシティ 1〜127）は変更できる（旧：`E-NOT-IMPLEMENTED`）。
- `delete`：`{opId, op:'delete', target:'n<k>', trackId?, expect?}`。消した ID は欠番になり、再発行しない。
- 原本（`source:`）を指す操作は `E-PROTECTED`。束は先頭から順に作業状態へ当てて検査し、全か無か（U7）。全件適用で改訂 +1。
- 編集セッションは履歴をセッション内にだけ持つ（保存しない）。取り消し・やり直しは記録した変更から作った逆操作・再操作を同じ確定関数に通す新しい確定で、改訂は +1 進み、ID の採番位置は動かない。add のやり直し・delete の取り消しは同じ ID・同じ値のノートを戻す。取り消し後の新しい編集でやり直しの分岐は破棄する。トラック作成（`sessionCreateTrack`）は1つの履歴単位（旧：取り消しの対象外で履歴を空にする）。
- 追加した issue code：`E-EXPECT-MISMATCH`、`E-HISTORY-EMPTY`、`E-COMMIT-CHECK`（確定前の自己検証）。
- `spec/core-io-contract.md` §2 の「S0-1 が実装するのは add だけ」は S0-1 時点の記述で、本便では spec を変更していない。

核に無いもの：保存領域・自動保存・保存状態表示・排他・保存失敗時の扱い（A10）、zip、再生、UI（いずれも S0-2 のアプリ `packages/app` が実装）。再生が解釈する範囲（H27 の決定：チャンネルごとの合成音色、ベロシティ反映）は再生側の責務で、核は全イベントを保全するだけ。

## テンポ・拍子の値の編集（原本チャンク方式）

- `setTempo`：`{opId, op:'setTempo', target:'m<トラック>.<順序>', usPerQuarter, expect?:{usPerQuarter}}`、`setTimeSig`：`{opId, op:'setTimeSig', target, numerator, denominator, expect?:{numerator, denominator}}`。原本の `FF 51 03`・`FF 58 04` の既存イベントの値だけを変える（追加・削除・移動はしない）。
- 書き出しは、そのイベントのデータバイトだけを置き換えた原本＋（あれば）管理トラック。他のチャンク・他のイベントはバイト単位で不変。値を原本へ戻すと記録が消え、原本と全体バイト一致になる。
- 状態は `Project.sourceMetaEdits`。表示・再生には `editedSource(p)`（`p.source` は常に原本の読み取り）。一覧は `sourceMetaEvents(p)`。
- 同じ確定関数・同じ履歴（取り消し・やり直し）・全か無か。追加した issue code：`E-TEMPO`、`E-TIMESIG`、`E-META-AMBIGUOUS`。契約は `spec/core-io-contract.md` §2.2。

## S0 仕上げの追加（契約は `spec/core-io-contract.md` §1・§2.1〜§2.3、`spec/project-format.md`）

- `setKeySig`（調号のシャープ・フラットの数）、`addTempo`・`addTimeSig`・`deleteMeta`・`moveMeta`（テンポ・拍子の追加・削除・移動。原本チャンク方式で対象チャンクだけを作り直す）。同じテンポ値への変更は `E-META-NO-CHANGE`。
- `createEditSession(p, {clock})`：確定ごとに modifiedAt を更新。`sessionSetAssist`：支援設定（project.json の `assist`）を履歴に積まずに確定。
- 形式番号 `FORMAT_VERSION` は 0.2.0。試験：`test/finish.test.ts`。

## PWA への移植の注意

- ソースは型注釈の除去だけで動く構文に限っている（enum・namespace・引数プロパティなし）。import は `.ts` 拡張子付きの相対パス（Vite では `allowImportingTsExtensions` 相当の設定が要る）。
- 核は時計・乱数・ファイル・DOM・音声・暗号 API を使わない。SHA-256 と UTF-8 は自前実装。時刻は呼び出し側が渡す。
- 型検査（tsc）は未実施。S0-2 でビルド環境を入れるときに型検査を加えること。
