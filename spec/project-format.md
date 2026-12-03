# プロジェクト形式 0.1.0（S0-1 の核側の最小実装）

根拠：設計 §4.1〜§4.3・§4.7・§4.8（J15 で承認）。形式名 `midi-design-project` は設計 §4.8 の**仮称**を試験上使用しているもので、正式名ではない（§11-A6）。
サンプル（合成データ）：`spec/samples/project-0.1.0.json` と、同じ束の `project-0.1.0.song.mid`・`project-0.1.0.source.mid`（合成コーパス `add-program-channel` の正式実行の束の写し）。

## 1. 束

| ファイル | 内容 | 正本 |
|---|---|---|
| `project.json` | 下記 §2 | MIDI に無い付加情報の正本 |
| `song.mid` | 確定状態を表す標準 MIDI（＝書き出すファイル）。原本＋管理トラック | 対象範囲の音楽イベントの正本 |
| `source/acc.mid` | 取り込んだ原本（不変、バイト同一） | 原本 |

zip での持ち出し・端末の保存領域は S0-2 以降。S0-1 はファイル名→バイト列の対応で扱う。

## 2. project.json

```jsonc
{
  "format": "midi-design-project",
  "formatVersion": "0.1.0",                 // 大.小.修
  "project": { "id", "title", "createdAt", "modifiedAt", "revision" },   // revision＝この束の改訂
  "midi":    { "file": "song.mid", "sha256", "smfFormat", "division" },
  "source":  { "file": "source/acc.mid", "sha256", "originalName", "trackCount", "chunkCount", "inputClass", "reasons" },
  "ids":     { "nextNoteSeq", "nextTrackSeq" },   // 割当状態（プロジェクト全体で1つ）
  "tracks": [
    { "index": 0, "role": "source", "chunkSha256" },
    { "index": 3, "role": "managed", "trackId": "t1", "name", "channel", "program",
      "noteIndex": [ { "id": "n1", "tick", "dur", "pitch", "vel" /* 推定対応なら "idBinding": "inferred" */ } ] }
  ],
  "proposals": [], "decisions": []          // S2 の予約枠（S0 は空）
}
```

- `index` は MTrk の通し番号（0 起点）。非 MTrk は `tracks` に入れず、`source.chunkCount` に数える。
- ID はプロジェクト内の連番（ノート `n1`…、管理トラック `t1`…）。**再利用しない**。割当状態 `ids` を保存し、再読込後も過去の ID を出さない。複数の管理トラックがあっても ID は衝突しない。
  - 設計 §4.8 の例はトラックごとの `nextNoteSeq` を持つが、トラックごとの連番では管理トラック間で ID が衝突する。§4.7（プロジェクト内の連番）に合わせ、プロジェクト全体の `ids.nextNoteSeq` にした（§4.8 は説明用の例）。**机側の確認事項**。
- 時間は元の分解能の整数 tick。秒・小数拍は保存しない。
- `noteIndex` は照合用の写しで、値の正本は `song.mid`。
- `origin`（来歴）・`assist`・`edit`・`view` は S0-1 では**書かない**（UI・S2 の項目。読み込んだ値は下記の規則で保持する）。
- 書き出しの JSON は 2 空白インデント＋改行、UTF-8（BOM なし）。キー順は既存の順、新規は上の順で決定的。

## 3. 読み込み（§4.3 の同期の規則）

| 順 | 検査 | 結果 |
|---|---|---|
| 1 | 3ファイルがそろう、UTF-8 の JSON、`format` が一致、`formatVersion` が「大.小.修」 | 不備は `rejected`（E-BUNDLE-MISSING / E-JSON / E-FORMAT-NAME / E-FORMAT-VERSION / E-JSON-SHAPE） |
| 2 | 大番号が 0 | それ以外は `rejected`（E-FORMAT-MAJOR）。移行の境界 `migrateProjectJson` を通す（現存の版は 0.1.0 のみで恒等） |
| 3 | `source/acc.mid` のハッシュ＝`source.sha256` | 違えば `needs-decision`（E-SOURCE-CHANGED）。自動で採用しない |
| 4 | `song.mid` の原本部分（トラック数欄を除く）＝原本、追加部分が MTrk だけで本数が記録と同じ、各管理トラックを読み戻せる | 違えば `needs-decision`（E-SOURCE-TRACKS-CHANGED / E-SONG-STRUCTURE / E-MANAGED-COUNT / E-MANAGED-UNREADABLE） |
| 5a | `song.mid` のハッシュ＝`midi.sha256` | `restored`：noteIndex から ID を復元（確定対応）。値が MIDI と合わなければ `needs-decision`（E-NOTEINDEX-MISMATCH）。`persistedRevision`＝`revision` |
| 5b | ハッシュ不一致 | `midi-wins`：MIDI を正とし、管理トラックごとに「値の完全一致」→「tick・音高の一致」で旧 ID を引き継ぎ（どちらも `idBinding: "inferred"`）、残りは新 ID、消えた ID は欠番。`bindings` に内訳。改訂は記録＋1、`persistedRevision` は null（この状態はまだ保存されていない）。W-MIDI-WINS |

- 管理トラックの対応は**位置**（追加順）による。DAW 経由で順序・分解能が変わった入力では ID の継続を保証しない（§4.3-4）。確認 UI・汎用の再取込みは作っていない。
- 推定対応を指す来歴・提案の「要再確認」の扱いは、来歴・提案が S0-1 に無いため実装していない（印 `idBinding` までを残す）。

## 4. 未知項目と版

- 対応範囲（大番号 0）の未知項目は、トップレベル・`project` 等のオブジェクト内・トラック項目・noteIndex 項目のいずれでも捨てずに書き戻す（試験済み）。
- 読み込んだ `formatVersion` が同じ大番号でより新しい（例 0.2.5）なら、その値を保つ。
