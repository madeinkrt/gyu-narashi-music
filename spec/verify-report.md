# 独立検証の入出力：期待値ファイル・検証報告・終了コード（S0-1 版 1.0）

根拠：設計 §3.6（検査結果の形式）、§9.5（V1〜V7）、§4.4、§4.6、本指示書 §3.3。
独立検証器は `spec/input-classification.md`・`spec/managed-track.md`・本書・SMF 仕様・入力バイト・期待値ファイルだけを根拠に判定する。核（`packages/core`）のコード・出力した JSON・自己検証結果を読まない。

## 1. 呼び出し

```
python -I -B tools/verify/verify_smf.py --mode {add|no-edit|reject}
    --source <原本.mid> --expect <期待値.json> --output <出力.mid のパス>
    --report <報告.json> [--report-md <報告.md>]
    [--export-revision N] [--persisted-revision N] [--output-name NAME]
```

- `--mode add`：原本に管理トラックを追加した出力の検証。
- `--mode no-edit`：無編集の書き出し（L1）の検証。
- `--mode reject`：拒否の検証。`--output` は「出力があれば置かれたはずのパス」。そのファイルが**存在しないこと**を確かめる。
- 報告ファイルが既に存在すれば上書きせずに実行不能（終了コード 2）。
- 改訂番号が渡されなければ `null` とし、理由を `revisionNote` に書く（値を作らない）。

## 2. 期待値ファイル（`*.expect.json`）

核の実行前に、核と別の手段で作る（合成コーパスは生成スクリプトが手書きの表から、『蕨』は試験用ノート表から）。

```jsonc
{
  "kind": "verify-expect", "version": 1,
  "caseId": "enc-running-status",
  "inputClass": "accept",            // accept | preserve-only | reject
  "reasons": [],                     // 期待する理由コード（実際の理由の部分集合であること）
  "trailingHex": "",                 // 期待する余りバイト（16進小文字、無ければ ""）
  "add": {                           // accept のときだけ意味を持つ
    "tracks": [
      { "nameHex": "4d656c6f6479",   // トラック名の生バイト（16進）
        "channel": 3,                // 1〜16
        "program": null,             // null＝プログラムチェンジを書かない
        "acceptChannelShare": false, // 核へ渡す明示選択
        "expectChannelShare": false, // 原本とのチャンネル共用が起きる見込み
        "notes": [ { "tick": 0, "dur": 480, "pitch": 72, "vel": 100 } ] }
    ]
  }
}
```

## 3. 検査の定義

`k` = 期待する追加トラック数（`add` なら `len(add.tracks)`、それ以外は 0）。

| ID | 内容 | fail の条件 |
|---|---|---|
| V1 | 出力のヘッダ：`MThd`、ヘッダ長と拡張部が原本と同一、形式・分解能が原本と同一、宣言トラック数＝原本の宣言数＋k | いずれか不一致 |
| V2 | 原本の全チャンク（MTrk・非 MTrk）が、出力の同じ位置に同じ順で、ID・長さ・内容とも同一。チャンクごとに原本と出力の SHA-256 を記録 | 1バイトでも不一致、欠落、順序違い |
| V3 | 原本の各 MTrk と出力の対応する MTrk について、チャンネル集合、プログラム（tick・ch・番号の列）、調号・テンポ・拍子（tick・値の列、ファイル内順）、ノート数（vel>0 のノートオン数）を列挙して比較 | 不一致。原本の MTrk が読み切れない場合は na（理由を書く） |
| V4 | 出力で原本の長さ以降にある部分が、ちょうど k 個の MTrk チャンクだけで構成される。各トラックが §managed-track の正規形（名前・指定時だけのプログラム・8n kk 40／9n kk vv・同 tick はオフ→オンで音高昇順・ランニングステータスなし・最小のデルタ・最後のイベントと同 tick の終端・それ以外のイベントなし・全チャネルイベントが指定チャンネル）。原本とのチャンネル共用の有無を `warnings` に出す | 違反。共用は警告で、fail にしない |
| V5 | 追加トラックのノート（音高・開始 tick・長さ・オンのベロシティ）が期待表と全件一致。オン・オフが過不足なく対応 | 1件でも不一致・余分・欠落・対応しないオン／オフ |
| V6 | 検証器自身の読み手で原本と出力を読み、`spec/input-classification.md` に従って分類。原本の分類＝期待、期待の理由コード ⊆ 実際の理由、余りバイト＝期待。出力の分類：add では accept・余りなし、no-edit では原本と同じ分類・同じ余り。reject では出力ファイルが存在しない | 分類違い、想定外の読取エラー・余り、期待した余りとの不一致、reject で出力が存在 |
| V7 | add：原本のバイト列の宣言トラック数（10〜11バイト目）だけを原本＋k に書き換え、末尾に**検証器が期待表から正規形で組み立てた** k 個の MTrk を連結した期待バイト列と、出力を全バイト比較。no-edit：出力＝原本（L1） | 1バイトでも不一致。最初の不一致位置を記録 |

### モードごとの適用

| モード | 必須 pass | na（理由を書く） |
|---|---|---|
| add（原本は accept） | V1〜V7 すべて | なし |
| no-edit（accept） | V1・V2・V3・V6・V7 | V4・V5（追加なし） |
| no-edit（preserve-only） | V1・V2・V6・V7。V3 は原本の全 MTrk が読み切れるときは必須 | V4・V5（追加なし）。V3（読み切れない MTrk があるときだけ） |
| reject | V6 | V1〜V5・V7（出力なし） |

- 必須の検査が1つでも fail または na なら `verdict` は `fail`。
- 実行時の例外・入力ファイル不在等で判定できないときは `verdict` を `error` とし、合格にしない。

## 4. 検証報告（`*.verify.json`）

設計 §3.6 の形を保ち、追跡に要る項目を足す。

```jsonc
{ "kind": "verify-report", "toolVersion": "verify_smf 1.0.0", "at": "2026-12-03T18:00:00+09:00",
  "mode": "add",
  "source": { "name": "acc.mid", "sha256": "…", "size": 281, "inputClass": "accept",
              "reasons": [], "trailingHex": "" },
  "output": { "name": "out.mid", "exists": true, "sha256": "…", "size": 400,
              "exportRevision": 2, "persistedRevision": 2, "revisionNote": null },
  "expected": { "caseId": "…", "inputClass": "accept", "reasons": [], "addedTracks": 1 },
  "checks": [ { "id": "V1", "result": "pass", "reason": null, "details": { }, "errors": [] } ],
  "warnings": [ { "code": "W-CHANNEL-SHARED", "channel": 3, "sharedWithTracks": [1],
                  "message": "既存部分のイベントは同一。再生結果は追加トラックの影響を受け得る" } ],
  "summary": { "tracks": [ { "index": 0, "role": "source", "id": "MTrk", "offset": 14, "length": 30,
                             "sha256": "…", "parsed": true, "eventCount": 5, "noteCount": 0,
                             "channels": [], "programs": [], "tempos": [], "timeSignatures": [],
                             "keySignatures": [], "trackNamesHex": [], "endTick": 7680 } ] },
  "verdict": "pass" }
```

- 出力が無いとき：`"output": { "name": …, "exists": false, "sha256": null, "size": null, "exportRevision": null, "persistedRevision": null, "revisionNote": "出力なし（拒否）" }`。
- `summary.tracks` は出力（出力が無ければ原本）の全チャンクを並べ、`role` は `source`／`added`／`alien`（非 MTrk）。

## 5. 終了コード

| コード | 意味 |
|---|---|
| 0 | `verdict` = pass（期待どおり） |
| 1 | `verdict` = fail（期待と不一致） |
| 2 | 実行不能（引数不正、ファイル不在、報告の上書き拒否、内部例外）。合格ではない |

呼び出し側はパイプで終了コードを失わないこと。
