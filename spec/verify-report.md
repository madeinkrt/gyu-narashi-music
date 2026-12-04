# 独立検証の入出力：期待値ファイル・検証報告・終了コード（S0-1 版 1.0、2026-12-04 に 1.1：メタ編集の例外検査を追加）

根拠：設計 §3.6（検査結果の形式）、§9.5（V1〜V7）、§4.4、§4.6、本指示書 §3.3。
独立検証器は `spec/input-classification.md`・`spec/managed-track.md`・本書・SMF 仕様・入力バイト・期待値ファイルだけを根拠に判定する。核（`packages/core`）のコード・出力した JSON・自己検証結果を読まない。

## 1. 呼び出し

```
python -I -B tools/verify/verify_smf.py --mode {add|no-edit|reject}
    --source <原本.mid> --expect <期待値.json> --output <出力.mid のパス>
    --report <報告.json> [--report-md <報告.md>]
    [--export-revision N] [--persisted-revision N] [--output-name NAME]
    [--meta-edits <編集の意図.json>]
```

- `--mode add`：原本に管理トラックを追加した出力の検証。
- `--mode no-edit`：無編集の書き出し（L1）の検証。
- `--mode reject`：拒否の検証。`--output` は「出力があれば置かれたはずのパス」。そのファイルが**存在しないこと**を確かめる。
- 報告ファイルが既に存在すれば上書きせずに実行不能（終了コード 2）。
- 改訂番号が渡されなければ `null` とし、理由を `revisionNote` に書く（値を作らない）。
- `--meta-edits`（1.1）：原本のテンポ・拍子・調号を編集した出力の検証（§6）。`add`・`no-edit` で使える（`reject` とは併用できない）。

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
{ "kind": "verify-report", "toolVersion": "verify_smf 1.1.0", "at": "2026-12-03T18:00:00+09:00",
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

## 6. メタ編集の例外付き検査（1.1、2026-12-04、＝K-2）

原本のテンポ・拍子・調号を編集した出力は、原本そのものと比べると V2・V3・V7 が fail になる（実測で確認）。この差を一律に許したり V2・V3・V7 を skip・na・pass にしたりせず、**明示的な編集の意図**に基づいて許された差だけを独立に検査する。メタ編集の無い出力（未編集・ノートだけの編集）には従来の V1〜V7 をそのまま適用する（`--meta-edits` を渡さない）。

### 6.1 編集の意図（`--meta-edits`）

```jsonc
{ "kind": "meta-edit-intent", "version": 1, "edits": [
  { "op": "setTempo",   "track": 0, "order": 1, "tick": 0, "usPerQuarter": 600000 },          // 原本のイベント：MTrk の通し番号・トラック内の順序・原本の tick
  { "op": "setTimeSig", "track": 0, "order": 2, "tick": 0, "numerator": 3, "denominator": 4 },
  { "op": "setKeySig",  "track": 0, "order": 3, "tick": 0, "sharpsFlats": -3 },
  { "op": "moveMeta",   "track": 0, "order": 6, "tick": 1920, "toTick": 960 },
  { "op": "deleteMeta", "track": 0, "order": 7, "tick": 1920 },
  { "op": "addTempo",   "toTick": 2880, "usPerQuarter": 300000 },
  { "op": "addTimeSig", "toTick": 2880, "numerator": 5, "denominator": 8 } ] }
```

- 原本に対する最終的な編集（履歴ではない）。同じイベントに値の変更と移動を両方書ける。意図は検証する側（試験の手順を知る者）が書く。**出力や核の処理結果から意図を作らない**。
- 意図が原本に合わない（対象が編集可能なテンポ・拍子・調号イベントでない、原本の tick が違う、同 tick 同種の重複がある、調号の移動・削除、値域外、終端より後ろ・ランニングステータスの直前への配置）は実行不能（終了コード 2）。

### 6.2 判定

1. 検証器は**原本のバイト列と意図から、自前の読み手・組み立てで参照列（編集後の原本）を作る**（`core-io-contract.md` §2.2 の規則：値の置き換え、補助値・`mi` の保持、置き場所、デルタの生バイト保持と変わったデルタの最小 VLQ、追加する拍子の補助値）。核のコード・出力を期待値にしない。
2. V1〜V7 は、この参照列を「原本」として従来の定義どおりに判定する（V2・V3・V7 も個別に pass／fail を出す。na にしない）。
3. 追加の検査 **VM**（必須）：出力の原本部分を**元の原本**と直接比べ、差が意図の範囲だけであることを確かめる：ヘッダ（トラック数欄を除く）同一、編集対象でないチャンク（非 MTrk を含む）はバイト同一、編集対象の MTrk は対象外のイベントが同じ tick・同じ生バイトで同じ順、値の変更だけのチャンクは位置・デルタ・長さも同一、値の変わらないデルタは生バイトのまま、変わったデルタ・移動・追加の前のデルタは最小表現、移動・追加は意図の tick・本体で1回だけ、削除したものは無い、意図に無いイベントは無い、終端は最後で tick が原本と同じ。
4. 報告の `metaEdit`：意図のファイル名・SHA-256・件数（値の変更・移動・削除・追加）、参照列の SHA-256・大きさ、編集対象チャンク、構造の編集のあるトラック、**従来条件（元の原本に対する V2・V3・V7）の結果**（`traditional`。編集があれば fail になるのが正しい。判定には使わない）。
5. `verdict` は従来どおり：必須（モードごとの必須＋VM）が全部 pass で、どれも fail でないときだけ pass。na を pass に数えない。
