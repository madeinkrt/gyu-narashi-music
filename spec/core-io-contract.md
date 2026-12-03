# 核の入出力契約（S0-1 版。設計 §3.6 の実装範囲）

根拠：設計 §3.6・§3.5・§4・§5.3・§5.4（J15 で承認）。外部公開 API の安定化は S3。ここに書く関数名は S0-1 の実装の呼び出し口であり、安定を約束しない。
実装：`packages/core/src/`（TypeScript、実行時依存ゼロ、ブラウザ API・Node API を使わない）。

## 1. 呼び出し口

| 関数 | 入力 | 出力 | 前提・拒否 |
|---|---|---|---|
| `readSmf(bytes)` | バイト列 | `SmfRead`：分類・理由、ヘッダ、チャンク一覧（ID・位置・長さ・SHA-256）、余りバイト、トラックごとのイベント列（絶対 tick・順序・デルタと本体の生バイト・ランニングステータスの有無）、テンポマップ | 例外を投げない。入力配列を書き換えない |
| `importSource(bytes, {projectId,title,now,sourceName})` | 原本 | `{ok, classification, project, issues}`。改訂 0 のプロジェクト | reject は `ok:false`・`project:null`・`E-INPUT-REJECTED`。preserve-only は `W-PRESERVE-ONLY` |
| `createManagedTrack(p, {name, channel=3, program=null, acceptChannelShare}, baseRevision, opId)` | スナップショット | §3.6 の形＋`project`・`createdTrackId` | accept 以外は `E-INPUT-PRESERVE-ONLY`。共用は `W-CHANNEL-SHARED`＋明示選択なしなら `E-CHANNEL-CONFIRM`。ch10 は `W-CHANNEL-10` |
| `applyOperations(p, ops, baseRevision)` | 操作の束 | §3.6 の形＋`project` | 下記 §2 |
| `exportSong(p, hooks?)` | 出力対象スナップショット | `{ok, bytes, sha256, exportRevision, persistedRevision, selfCheck, issues}` | 自己検証に失敗すると `bytes:null`・`E-SELF-CHECK-FAILED` |
| `serializeBundle(p)` | スナップショット | `{ok, files:{project.json, song.mid, source/acc.mid}, revision, songSha256, selfCheck}` | song.mid は `exportSong` と同じ直列化。作った束を読み戻して同じ状態になることを確かめる |
| `loadBundle(files)` | 束 | `{ok, status, project, issues, bindings}`。status は `restored`／`midi-wins`／`needs-decision`／`rejected` | §4.3 の同期の規則（`spec/project-format.md`） |
| `markPersisted(p, revision)` | 呼び出し側が両ファイルの書き込みと読み戻しを確認した後 | `persistedRevision` を記録したスナップショット | 改訂が違えば例外 |
| `sourceBytes(p)` | — | 原本の写し | 内部の原本は外から変更できない |

- スナップショット（`Project`）は凍結した不変オブジェクト。変更はすべて新しいスナップショットを返す。
- 時刻は呼び出し側が文字列で渡す（核は時計を読まない）。

## 2. 操作の束（§3.6・§5.3）

```jsonc
{ "opId": "op1", "op": "add", "trackId": "t1", "note": { "tick": 0, "dur": 480, "pitch": 74, "vel": 96 } }
```

- 語彙は `add`・`delete`・`modify`（§5.3）。**S0-1 が実装するのは `add` だけ**。`delete`・`modify` は `E-NOT-IMPLEMENTED`（class `request`）で拒否し、黙って成功させない。
- 対象は管理トラックの `trackId`。原本トラックは `source:<index>` で表し、これを対象にした操作は `E-PROTECTED`（class `protection`）。
- 基準改訂が現在の作業改訂と違えば全操作を `E-BASE-REVISION` で拒否。
- 値の検査は `spec/managed-track.md` §2。重なりは既存ノートと束の中の先行操作の両方に対して `E-OVERLAP`。
- **束は全か無か（S0-1 の暫定の扱い）**：1件でも拒否があれば何も適用せず、拒否されなかった操作は `skipped`（`I-BATCH-NOT-APPLIED`）、`ok:false`、`resultRevision`＝`baseRevision`。全件適用できたら改訂を1進める（人のコマンド1つ＝改訂1、§3.5）。
  - 設計 §3.6 の例は `ok:false` のまま op1 を `applied`、改訂は進まない形で書かれており、部分適用か否かが読み取れない。本便は「拒否した操作を適用済みと表示しない」ことを優先して全か無かにした。**不可逆な契約として確定していない**（`open-boundaries.md`）。

## 3. 問題（issue）

`{ code, class: validity|protection|request|advice, severity: error|warning|info, target, message, expected, actual }`（§3.6）。

| code | class | 意味 |
|---|---|---|
| E-INPUT-REJECTED | protection | 拒否入力 |
| W-PRESERVE-ONLY | protection | 保全のみ可能 |
| E-INPUT-PRESERVE-ONLY | protection | 保全のみ可能な入力への追加 |
| E-BASE-REVISION | request | 基準改訂の不一致 |
| E-NOT-IMPLEMENTED / E-OP-UNKNOWN / E-OP-SHAPE | request | 未実装・未知・形の不正な操作 |
| E-TARGET-NOT-FOUND | request | 対象の管理トラックが無い |
| E-PROTECTED | protection | 原本トラックへの操作 |
| E-TICK / E-DUR / E-PITCH / E-VEL / E-TICK-RANGE / E-NOTE-SHAPE | validity | 値の制約違反 |
| E-OVERLAP | validity | 同一音高の重なり |
| E-NAME | request | S0-1 で扱えない名前（非 ASCII 等） |
| E-CHANNEL / E-PROGRAM / E-TRACK-COUNT-LIMIT | validity | 値域・トラック数の上限（16ビット） |
| W-CHANNEL-SHARED / W-CHANNEL-10 | advice | チャンネル共用（L5）・ch10 |
| E-CHANNEL-CONFIRM | request | 共用の明示選択が無い |
| E-SELF-CHECK-FAILED | protection | 書き出しの自己検証に失敗（出力を渡さない） |
| E-BUNDLE-ROUNDTRIP | protection | 束の読み戻しが一致しない |
| 読込の code | — | `project-format.md` §3 |

## 4. 書き出しの自己検証（D03、§3.3）

実際に渡すバイト列を核の読み手で読み直す。無編集：`SC-L1`（全体一致）、`SC-CLASS`（分類・理由が原本と同じ）。追加：`SC-CLASS`（accept）、`SC-HEADER`（形式・分解能・ヘッダ長・拡張部が同一、宣言数＝原本＋k）、`SC-PREFIX`（トラック数欄以外の原本全バイトが先頭に同一）、`SC-APPENDED`（末尾にちょうど k 個の MTrk、余りなし）、`SC-MANAGED-<trackId>`（読み戻したノート・名前・チャンネル・プログラムがモデルと一致、正規形からの逸脱なし）。1つでも不合格ならバイト列を返さない。**自己検証は独立検証（`tools/verify`）の代わりではない。**

## 5. 改訂

- 作業改訂：スナップショットの `revision`。取り込み直後は 0。トラック作成・操作の束の適用ごとに +1。
- 永続化済み改訂：呼び出し側が束の両ファイルを書いて読み戻せたときだけ `markPersisted` で記録する。S0-1 では PC の試験上の記録であり、端末の保存領域・保存状態表示・排他・保存失敗時の書き出し（A10）は**実装していない**。
- 出力対象スナップショット：`exportSong` に渡した不変スナップショット。同じスナップショットからは常に同じバイト列になり、同じ改訂の束の `song.mid` と同一。
