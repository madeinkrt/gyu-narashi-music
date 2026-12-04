# プロジェクト形式 0.2.0（S0-1 で 0.1.0 として作成。2026-12-04 に 0.2.0 へ改訂）

根拠：設計 §4.1〜§4.3・§4.7・§4.8（J15 で承認）。形式名 `midi-design-project` は設計 §4.8 の**仮称**を試験上使用しているもので、正式名ではない（§11-A6）。
サンプル（合成データ）：`spec/samples/project-0.1.0.json` と、同じ束の `project-0.1.0.song.mid`・`project-0.1.0.source.mid`（合成コーパス `add-program-channel` の正式実行の束の写し。**0.1.0 の版の見本として残す**。0.2.0 の核でも読める）。

改訂（2026-12-04）：形式番号 0.1.0 → **0.2.0**（K-1・B-1：「大.小.修」の小番号を上げる）。追加したもの：`assist`（支援設定、J-e）、`modifiedAt` の正本と更新の規則（J-d）、原本メタの構造の編集（テンポ・拍子の追加・削除・移動）と調号の値を `song.mid` から復元する読み込みの規則。

## 1. 束

| ファイル | 内容 | 正本 |
|---|---|---|
| `project.json` | 下記 §2 | MIDI に無い付加情報の正本 |
| `song.mid` | 確定状態を表す標準 MIDI（書き出すファイル）。原本＋管理トラック | 対象範囲の音楽イベントの正本 |
| `source/acc.mid` | 取り込んだ原本（不変、バイト同一） | 原本 |

zip での持ち出し・端末の保存領域は S0-2 以降。S0-1 はファイル名→バイト列の対応で扱う。

## 2. project.json

```jsonc
{
  "format": "midi-design-project",
  "formatVersion": "0.2.0",                 // 大.小.修（0.1.0 から小番号を上げた）
  "project": { "id", "title", "createdAt", "modifiedAt", "revision" },   // revision＝この束の改訂。modifiedAt＝最後に成功した確定の日時（核が更新）
  "midi":    { "file": "song.mid", "sha256", "smfFormat", "division" },
  "source":  { "file": "source/acc.mid", "sha256", "originalName", "trackCount", "chunkCount", "inputClass", "reasons" },
  "ids":     { "nextNoteSeq", "nextTrackSeq" },   // 割当状態（プロジェクト全体で1つ）
  "tracks": [
    { "index": 0, "role": "source", "chunkSha256" },
    { "index": 3, "role": "managed", "trackId": "t1", "name", "channel", "program",
      "noteIndex": [ { "id": "n1", "tick", "dur", "pitch", "vel" /* 推定対応なら "idBinding": "inferred" */ } ] }
  ],
  "assist": { "scale": { "mode", "tonic", "kind" }, "grid": { "ticks", "step" }, "stepLength": { "len", "dotted", "triplet" } },   // 0.2.0。支援設定（core-io-contract.md §2.3）
  "proposals": [], "decisions": []          // S2 の予約枠（S0 は空）
}
```

- `index` は MTrk の通し番号（0 起点）。非 MTrk は `tracks` に入れず、`source.chunkCount` に数える。
- ID はプロジェクト内の連番（ノート `n1`…、管理トラック `t1`…）。**再利用しない**。割当状態 `ids` を保存し、再読込後も過去の ID を出さない。複数の管理トラックがあっても ID は衝突しない。
  - 設計 §4.8 の例はトラックごとの `nextNoteSeq` を持つが、トラックごとの連番では管理トラック間で ID が衝突する。§4.7（プロジェクト内の連番）に合わせ、プロジェクト全体の `ids.nextNoteSeq` にした（§4.8 は説明用の例）。**机側の確認事項**。
- 時間は元の分解能の整数 tick。秒・小数拍は保存しない。
- `noteIndex` は照合用の写しで、値の正本は `song.mid`。
- テンポ・拍子・調号の編集（値の変更、追加・削除・移動、調号の値）は `song.mid` の原本部分にだけあり、`project.json` には項目を足さない（設計 §4.2「テンポ・拍子は MIDI が正本、JSON に値の正本を置かない」。支援設定の `assist` とは別）。`source/acc.mid` と `tracks[].chunkSha256`（role `source`）は原本のまま。
- `modifiedAt`（2026-12-04、J-d）：正本は核のスナップショットの `meta.modifiedAt`。成功した確定（ノート・トラック作成・原本メタ・支援設定・取り消し・やり直し）ごとに、呼び出し側の時計の値（ISO 8601、タイムゾーン付き）で核が更新し、束を作るときにそのまま書く。保存・選択・未確定の入力・拒否では変えない。取り込み時は `createdAt` と同じ値。保存層・画面は書き換えない。
- `assist`（0.2.0、J-e・Q-1〜Q-3）：スナップショットの `assist` を書く（`core-io-contract.md` §2.3 の形と値域）。旧データ（`assist` の無い束）を読み込んだスナップショットは `assist: null` で、そのまま保存しても `assist` を書かない（読み込んだ JSON に無い項目を勝手に作らない）。利用者が設定を変えたとき（核で確定）に全項目を書く。新規の読み込みではアプリが既定値を渡し、最初から書く。
- `origin`（来歴）・`edit`・`view` は書かない（UI・S2 の項目。読み込んだ値は下記の規則で保持する）。
- 書き出しの JSON は 2 空白インデント＋改行、UTF-8（BOM なし）。キー順は既存の順、新規は上の順で決定的。

## 3. 読み込み（§4.3 の同期の規則）

| 順 | 検査 | 結果 |
|---|---|---|
| 1 | 3ファイルがそろう、UTF-8 の JSON、`format` が一致、`formatVersion` が「大.小.修」 | 不備は `rejected`（E-BUNDLE-MISSING / E-JSON / E-FORMAT-NAME / E-FORMAT-VERSION / E-JSON-SHAPE） |
| 2 | 大番号が 0 | それ以外は `rejected`（E-FORMAT-MAJOR）。移行の境界 `migrateProjectJson` を通す（0.1.0 → 0.2.0 は項目の追加だけなので恒等。`assist` が無ければ `null`）。`assist` があれば形・値域を検査し、不正なら `rejected`（E-ASSIST） |
| 3 | `source/acc.mid` のハッシュ＝`source.sha256` | 違えば `needs-decision`（E-SOURCE-CHANGED）。自動で採用しない |
| 4 | `song.mid` の原本部分（原本と同じ数・順のチャンク。トラック数欄を除く）＝原本。ただし**編集可能なテンポ・拍子・調号イベント（`core-io-contract.md` §2.2）の差だけは許し**、原本メタの編集（`sourceMetaEdits`）として復元する：編集対象でないチャンク・ヘッダはバイト同一、編集対象の MTrk は「固定イベント（編集可能なテンポ・拍子・調号以外の全部）が同じ tick・同じ本体で同じ順」、同じ tick・同じ種別は同じイベント（値の変更）、残りは同じ種別・同じ前置きの順で移動、さらに残りは削除・追加（追加は最初の MTrk の標準形だけ）とみなし、**復元した記録で原本を作り直して原本部分とバイト一致することを確かめる**（一致しない・曖昧なら任意のイベントに割り当てず拒否）。値・位置は §2.2 の規則どおり（補助値・`mi` 不変、値域、重複なし）。同じ種類の「削除＋追加」は読み込み後は「移動」として復元される（バイト列・各イベントの tick・値は同じ）。追加部分が MTrk だけで本数が記録と同じ、各管理トラックを読み戻せる | 違えば `needs-decision`（E-SOURCE-TRACKS-CHANGED / E-SONG-STRUCTURE / E-MANAGED-COUNT / E-MANAGED-UNREADABLE） |
| 5a | `song.mid` のハッシュ＝`midi.sha256` | `restored`：noteIndex から ID を復元（確定対応）。値が MIDI と合わなければ `needs-decision`（E-NOTEINDEX-MISMATCH）。`persistedRevision`＝`revision` |
| 5b | ハッシュ不一致 | `midi-wins`：MIDI を正とし、管理トラックごとに「値の完全一致」→「tick・音高の一致」で旧 ID を引き継ぎ（どちらも `idBinding: "inferred"`）、残りは新 ID、消えた ID は欠番。`bindings` に内訳。改訂は記録＋1、`persistedRevision` は null（この状態はまだ保存されていない）。W-MIDI-WINS |

- 管理トラックの対応は**位置**（追加順）による。DAW 経由で順序・分解能が変わった入力では ID の継続を保証しない（§4.3-4）。確認 UI・汎用の再取込みは作っていない。
- 推定対応を指す来歴・提案の「要再確認」の扱いは、来歴・提案が S0-1 に無いため実装していない（印 `idBinding` までを残す）。

## 4. 未知項目と版

- 対応範囲（大番号 0）の未知項目は、トップレベル・`project` 等のオブジェクト内・トラック項目・noteIndex 項目のいずれでも捨てずに書き戻す（試験済み）。
- 読み込んだ `formatVersion` が同じ大番号でより新しい（例 0.2.5）なら、その値を保つ。0.1.0 の束を読んで保存すると 0.2.0 になる（暗黙に下げない）。
- **旧版の核（0.1.0 の核）で 0.2.0 の束を読んだとき**（2026-12-04 実測。`logs/old-core-compat.json`）：旧核は大番号 0 なら読むので、形式番号だけでは互換を保証しない。テンポ・拍子の値の変更だけの束は旧核でも `restored` で、再保存しても `formatVersion` 0.2.0 と `assist` を保つ（未知項目・新しい小番号の保持）。調号の値の変更・テンポ・拍子の追加・削除・移動を含む束は旧核では `needs-decision`（E-SOURCE-TRACKS-CHANGED）で開かない（データは失われない）。
