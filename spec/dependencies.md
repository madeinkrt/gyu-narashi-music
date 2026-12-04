# 依存台帳（S0-1、設計 §8.1・D13）

## 1. 実行時・開発時の依存（パッケージ）

| 対象 | 依存 | 備考 |
|---|---|---|
| `packages/core` | **なし**（`dependencies`・`devDependencies` とも空） | 自動試験「依存・ライセンス検査」で、package.json の依存が空であること、`src/` の import が相対パスだけであること、プラットフォーム API（DOM・fetch・IndexedDB・Web Audio・Node の process/crypto/TextEncoder 等）を使わないことを検査する |
| `tools/verify` | **なし**（Python 標準ライブラリのみ） | `verify_smf.py` の import は argparse・datetime・hashlib・json・os・sys・traceback・collections |
| `testdata/synthetic/gen_corpus.py` | **なし**（Python 標準ライブラリのみ） | hashlib・json・os・sys |
| `work/S0-1/runner` | なし（Node 組み込みモジュールのみ） | 試験ランナー。核の外側 |

npm・PyPI からの導入は行っていない。B5 の候補（TypeScript、Vite、midi-file、mido 等）は**使っていない**ので、ライセンス原文の確認対象にならない（B5 の「LICENSE 本文未読」を本便で代行していない）。

## 2. 実行環境（PC に既にあったもの。導入・更新していない）

| 名称 | 版 | 用途 | ライセンス | 根拠 |
|---|---|---|---|---|
| Node.js | v26.14.0（`C:\Program Files\nodejs\node.exe`） | 核の実行（型注釈の除去は Node 本体の機能）、`node --test`、試験ランナー | MIT（Node.js 本体。同梱物は個別） | ライセンス原文の所在：`C:\Program Files\nodejs\LICENSE`（**本便では本文を開いていない＝未確認**） |
| Python | 3.13.17（`C:\Users\<user>\AppData\Local\Programs\Python\Python313\python.exe`） | 独立検証器、コーパス生成 | PSF License | 原文の所在：同ディレクトリの `LICENSE.txt`（**本文未確認**） |

- 実行環境は製品に同梱しない。核を PWA に移すときは Vite 等のビルドで `.ts` を変換する（`packages/core/README.md` の移植の注意）。
- 型検査（tsc）は依存を増やさないため実施していない（限界）。
