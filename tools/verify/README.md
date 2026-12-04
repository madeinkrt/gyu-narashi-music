# verify_smf（独立検証器、S0-1）

## 目的

核（`packages/core`）が書き出した SMF を、核と別の実装で検査する。検査は `spec/verify-report.md` の V1〜V7、入力の分類は `spec/input-classification.md`、追加トラックの正規形は `spec/managed-track.md` に従う。

## 独立性（核と共有しないもの）

- 核のコード・型定義・テストデータ（`testdata/`）・核の出力 JSON・自己検証結果は読まない。参照も import もしない。
- SMF の読み手（チャンク走査・MTrk 解析・可変長数値）、分類、正規形トラックの組み立て、ノートの対応付けは、すべてこのファイル内で独自に実装した。
- 根拠は上記3つの spec と SMF 1.0 の規格だけ。
- Python 3.13 の標準ライブラリだけを使う（外部パッケージ・ネットワークなし）。

## 使い方

```
python -I -B tools\verify\verify_smf.py --mode {add|no-edit|reject} ^
    --source <原本.mid> --expect <期待値.json> --output <出力.mid> ^
    --report <報告.json> [--report-md <報告.md>] ^
    [--export-revision N] [--persisted-revision N] [--output-name NAME] ^
    [--meta-edits <編集の意図.json>]
```

- `--meta-edits`（1.1）：原本のテンポ・拍子・調号を編集した出力を、明示した編集の意図に基づいて検査する（検証器が原本と意図から参照列を自前で組み立てて V1〜V7 を判定し、追加の VM で原本との差が意図の範囲だけであることを確かめる。従来条件の V2・V3・V7 も報告の `metaEdit.traditional` に残す）。仕様は `spec/verify-report.md` §6。

- 報告（JSON・md）が既にあれば上書きせず終了コード 2。
- 報告の `at` は +09:00 固定の時刻。`toolVersion` は `verify_smf 1.1.0`（2026-12-04、メタ編集の例外検査 `--meta-edits`・VM を追加。`spec/verify-report.md` §6）。

## 終了コード

| コード | 意味 |
|---|---|
| 0 | verdict = pass |
| 1 | verdict = fail |
| 2 | 実行不能（引数不正、原本・期待値ファイルの不在や不正、報告の上書き拒否、内部例外）。可能なら verdict = error の報告を書く |

呼び出し側はパイプで終了コードを失わないこと。

## テスト

リポジトリのルートで：

```
python -I -B -m unittest discover -s tools\verify -p "test_*.py"
```

テストは SMF のバイト列をテストファイル内の手書きの補助関数で作り、`tempfile` の一時ディレクトリで実行し、終わったらその一時ディレクトリだけを消す。

## 仕様の解釈

1. `--mode add|no-edit` で出力ファイルが無いときは「実行不能（2）」ではなく、検査対象の欠如として各検査を fail、verdict = fail（終了コード 1）とした。原本・期待値の不在は 2。
2. `--mode reject` は「原本の分類＝期待の分類」と「出力が無いこと」を見る。原本が reject であることまでは要求しない（preserve-only の入力に対する追加の拒否 `E-INPUT-PRESERVE-ONLY` もこのモードで検証できるようにするため）。
3. `--mode add` の V6 は、原本が accept であることも要求する（「add（原本は accept）」）。
4. no-edit の V6 は、分類・余りに加えて、出力の理由コード列が原本と同一であることも要求する（バイト同一なら必ず成り立つ）。
5. no-edit の V3 の必須性は、検証器が読んだ原本の実際の分類で決める（accept、または全 MTrk が読み切れる preserve-only なら必須）。
6. V2 はチャンクごとに、原本のチャンク位置と同じ出力のバイト位置を直接比べる。記録する SHA-256 はチャンク全体（ID・長さ・内容の 8+len バイト）のもの。`summary.tracks[].sha256` も同じ。
7. V3 の「対応する MTrk」は、同じチャンク番号・同じ位置にある出力の MTrk。テンポ・拍子・調号は (tick, データの16進) で比べ、長さが正しいときだけ解釈値も載せる。
8. V4 の追加トラックの判定は、ノートオフの `8n kk 40` 以外の表現（`9n kk 00`、リリースベロシティ≠0x40）、メタの長さの非最小表現、同一キー（同 tick・同種・同音高）の重複も違反とした。名前とプログラムの値の不一致も V4 で違反とする。
9. V5 の対応付けは (チャンネル, 音高) ごとの FIFO。指定外チャンネルのノートは V5 でも誤りとして記録する。
10. `W-CHANNEL-SHARED` の `sharedWithTracks` は `summary.tracks[].index` と同じチャンク番号（非 MTrk を含めた 0 起点）。原本の MTrk が読み切れない場合は読めた範囲のイベントで判定する。`W-CHANNEL-10` は報告の仕様に無いので出さない。
11. 期待値の `expectChannelShare` と実際の共用が食い違うときは、fail ではなく警告 `W-CHANNEL-SHARE-EXPECTATION` を出す（spec は共用を fail にしないため）。
12. 期待値ファイルの検証：`kind`/`version`/`inputClass` の不正、add での `add.tracks` 欠落、ノート値が `spec/managed-track.md` §2 の範囲外、同一音高の重なりは「実行不能（2）」とした。名前の ASCII・長さ制約は検証器では強制しない（16進として読めればよい）。
13. 改訂番号が片方でも渡されないときは `revisionNote` に理由を書き、渡された値はそのまま載せる。出力が無いときは両方 null。
14. 必須でない検査が fail した場合も verdict は fail とする。
15. `--report` と `--report-md` の同一パス指定は 2。報告の親ディレクトリは作らない（無ければ 2）。

## 既知の制約

- SMF の内容の音楽的な妥当性（原本のノートの重なり等）は検査しない（spec どおり）。
- 誤りの列挙は検査ごとに先頭 50 件まで。
- 改訂番号は引数で渡された値を記録するだけで、検証器は値の真偽を確かめない。
- 標準出力への表示は端末の文字コードによって化けることがある（報告ファイルは UTF-8）。
