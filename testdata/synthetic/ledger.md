# 合成コーパスのケース台帳（生成 gen_corpus.py 1.0.0、核の実装前に固定）

経路：accept は「無編集（L1）」と「追加（V1〜V7）」、preserve-only は「無編集（L1）」と「追加の拒否」、reject は「読み込みの拒否（出力なし・原本不変）」。
適用する検査は spec/verify-report.md §3 の表に従う。

| # | ケース | 群 | 網羅項目 | 期待分類 | 期待理由 | 余り | 経路 | 追加本数 | 大きさ(B) | 根拠 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `enc-running-status` | 符号化 | ランニングステータス、ノートオフ 9n vel0 | accept | — | — | no-edit / add | 1 | 116 | ランニングステータスは SMF の正規の符号化（B8-c）。原本はそのまま保持 |
| 2 | `enc-noteoff-forms` | 符号化 | ノートオフの両表現、異なるリリースベロシティ | accept | — | — | no-edit / add | 1 | 130 | 8n（リリース 0/0x7F/0x40/0x23）と 9n vel0 を混在。原本は変えない |
| 3 | `enc-nonminimal-vlq` | 符号化 | 非正規の可変長数値 | accept | — | — | no-edit / add | 1 | 108 | デルタ・メタ長の非最小表現（80 00、81 80 00 等）は値が一意で読み切れる（spec 3）。バイトは保持 |
| 4 | `enc-same-tick-multi` | 符号化 | 同 tick 多重イベント | accept | — | — | no-edit / add | 1 | 142 | 同 tick でオン→オフ等の非正規順を含む。原本の順序を保持 |
| 5 | `str-tempo-changes` | 構造変化 | テンポ変化 | accept | — | — | no-edit / add | 1 | 233 | 小節頭・拍の途中のテンポ変化。テンポマップを核で取得。追加トラックに複製しない |
| 6 | `str-timesig-changes` | 構造変化 | 拍子変化 | accept | — | — | no-edit / add | 1 | 227 | 4/4→3/4→7/8→6/8 |
| 7 | `str-keysig-minor` | 構造変化 | 調号変化、短調 | accept | — | — | no-edit / add | 1 | 226 | D 長調→ロ短調→変ホ長調→イ短調→変イ短調（sf=-7） |
| 8 | `ev-sysex` | イベント種別 | SysEx（完結・分割・F7 エスケープ・長さ0） | accept | — | — | no-edit / add | 1 | 119 | SysEx の各形。核は解釈せずバイト保持 |
| 9 | `ev-meta-text-unknown` | イベント種別 | 未知メタ、テキスト類、シーケンサ固有メタ | accept | — | — | no-edit / add | 1 | 206 | 未知メタ 0x60・0x0F、FF 7F 等を黙って捨てない |
| 10 | `ev-channel-messages` | イベント種別 | 各種 CC、ピッチベンド、アフタータッチ（ポリ・チャンネル）、プログラム変化（曲中） | accept | — | — | no-edit / add | 1 | 133 | §4.2 の関連チャネルイベント。ch1 のみ使用、追加は ch3（共用なし） |
| 11 | `ev-multichannel-drums` | イベント種別 | 打楽器を含む多チャンネル、チャンネル共用警告 | accept | — | — | no-edit / add | 1 | 577 | 16チャンネル（ch10 打楽器）を使用。追加 ch3 は共用になるため明示選択を渡し、警告を期待 |
| 12 | `bnd-overlap-same-pitch` | 境界 | 原本での同音高の重なり | accept | — | — | no-edit / add | 1 | 103 | 原本の重なりに管理トラックの制約を遡及しない |
| 13 | `bnd-zero-length` | 境界 | 長さゼロ | accept | — | — | no-edit / add | 1 | 99 | 長さ0のノート（8n・9n vel0 の両方）を保持 |
| 14 | `bnd-eot-time-padding` | 境界 | 終端後の余白（時間上） | accept | — | — | no-edit / add | 1 | 91 | 最後のノートから 100 拍後の終端は正常（spec 3） |
| 15 | `bnd-bytes-after-eot` | 境界 | 終端後の余白（トラック内のバイト） | preserve-only | mtrk-unparsable | — | no-edit / add-rejected | 0 | 97 | 終端は最後のイベント（B8-h）。トラック内の終端後バイトは内部を読み切れない→保全のみ（安全側） |
| 16 | `bnd-missing-eot` | 境界 | 終端なし | preserve-only | mtrk-unparsable | — | no-edit / add-rejected | 0 | 87 | 終端は省略不可（B8-h） |
| 17 | `fs-alien-between` | ファイル構造 | MTrk 以外のチャンク（既存トラック間） | accept | — | — | no-edit / add | 1 | 248 | 非 MTrk は宣言数に数えない（B8-g）。位置・バイト不変 |
| 18 | `fs-alien-first` | ファイル構造 | MTrk 以外のチャンク（ヘッダ直後） | accept | — | — | no-edit / add | 1 | 240 | ヘッダ直後の非 MTrk |
| 19 | `fs-alien-end` | ファイル構造 | MTrk 以外のチャンク（末尾） | accept | — | — | no-edit / add | 1 | 240 | 末尾の非 MTrk の後ろ（ファイル末尾）に追加トラックを付ける |
| 20 | `fs-extended-header` | ファイル構造 | 拡張ヘッダ | accept | — | — | no-edit / add | 1 | 217 | ヘッダ長 10。拡張部は逐語保持（B8-a） |
| 21 | `fs-extended-header-alien` | ファイル構造 | 拡張ヘッダ、MTrk 以外のチャンク（複数） | accept | — | — | no-edit / add | 1 | 283 | 拡張ヘッダと非 MTrk の組合せ |
| 22 | `fs-trailing-short` | ファイル構造 | 末尾の余りバイト（8バイト未満） | preserve-only | trailing-bytes | 000aff | no-edit / add-rejected | 0 | 216 | チャンクとして読めない余り（spec 2.2-1） |
| 23 | `fs-trailing-long` | ファイル構造 | 末尾の余りバイト（8バイト以上、非印字 ID） | preserve-only | trailing-bytes | 000000000000000000000000 | no-edit / add-rejected | 0 | 225 | ID が印字可能でない→余り（spec 2.2-2） |
| 24 | `fs-ntrks-more` | ファイル構造 | 宣言トラック数不一致（多い） | preserve-only | track-count-mismatch | — | no-edit / add-rejected | 0 | 213 | 宣言4・実数3 |
| 25 | `fs-ntrks-less` | ファイル構造 | 宣言トラック数不一致（少ない） | preserve-only | track-count-mismatch | — | no-edit / add-rejected | 0 | 213 | 宣言2・実数3 |
| 26 | `fs-ntrks-counts-alien` | ファイル構造 | 宣言トラック数不一致（非 MTrk を数えた宣言） | preserve-only | track-count-mismatch | — | no-edit / add-rejected | 0 | 240 | 宣言4＝MTrk3＋非MTrk1。ntrks は MTrk だけ数える（B8-g） |
| 27 | `fs-mtrk-no-status` | ファイル構造 | チャンク境界は読めるが MTrk 内部を解析不能（先頭にステータスなし） | preserve-only | mtrk-unparsable | — | no-edit / add-rejected | 0 | 77 | トラック先頭のデータバイト（B8-c） |
| 28 | `fs-mtrk-meta-overflow` | ファイル構造 | MTrk 内部を解析不能（メタ長がチャンクを超える） | preserve-only | mtrk-unparsable | — | no-edit / add-rejected | 0 | 79 | メタの長さがチャンク残りを超える |
| 29 | `fs-mtrk-rs-after-meta` | ファイル構造 | MTrk 内部を解析不能（メタ直後のランニングステータス） | preserve-only | mtrk-unparsable | — | no-edit / add-rejected | 0 | 85 | メタはランニングステータスを打ち消す（B8-c） |
| 30 | `fs-mtrk-system-common` | ファイル構造 | MTrk 内部を解析不能（F2 システムコモン） | preserve-only | mtrk-unparsable | — | no-edit / add-rejected | 0 | 77 | F1〜F6 はトラック内に置けない |
| 31 | `fs-mtrk-vlq-too-long` | ファイル構造 | MTrk 内部を解析不能（5バイトの可変長数値） | preserve-only | mtrk-unparsable | — | no-edit / add-rejected | 0 | 81 | 可変長数値は4バイトまで |
| 32 | `fs-multi-anomaly` | ファイル構造 | 複数異常（余り＋宣言数不一致＋内部解析不能） | preserve-only | trailing-bytes, track-count-mismatch, mtrk-unparsable | 0102 | no-edit / add-rejected | 0 | 89 | 拒否に当たらない異常は全理由を列挙（spec 5） |
| 33 | `env-div-96` | 環境差 | 480 以外の分解能 | accept | — | — | no-edit / add | 1 | 201 | 原分解能のまま。追加ノートは分解能に応じた整数 tick |
| 34 | `env-div-960` | 環境差 | 480 以外の分解能 | accept | — | — | no-edit / add | 1 | 213 | 原分解能のまま。追加ノートは分解能に応じた整数 tick |
| 35 | `env-div-1` | 環境差 | 480 以外の分解能 | accept | — | — | no-edit / add | 1 | 198 | 原分解能のまま。追加ノートは分解能に応じた整数 tick |
| 36 | `env-div-32767` | 環境差 | 480 以外の分解能 | accept | — | — | no-edit / add | 1 | 228 | 原分解能のまま。追加ノートは分解能に応じた整数 tick |
| 37 | `env-sjis-name` | 環境差 | 日本語（非 UTF-8）トラック名 | accept | — | — | no-edit / add | 1 | 116 | Shift_JIS と UTF-8 として不正なバイトを含む名前・テキスト。生バイトを再符号化しない |
| 38 | `add-program-channel` | 管理トラック | プログラム指定あり、別チャンネル | accept | — | — | no-edit / add | 1 | 213 | J6：指定時だけプログラムチェンジを書く。ch5 |
| 39 | `add-two-tracks` | 管理トラック | 追加2本の連結 | accept | — | — | no-edit / add | 2 | 213 | 宣言数＋2、末尾に2本。複数メロディの利用者向け機能ではなく保全・検証の処理 |
| 40 | `add-empty-track` | 管理トラック | ノートなしの追加 | accept | — | — | no-edit / add | 1 | 213 | 名前と終端だけの管理トラック |
| 41 | `big-32x4000` | 規模・拒否 | 大きなファイル | accept | — | — | no-edit / add | 1 | 768766 | 33 トラック・128,000 音・ランニングステータス。ch3 は使用中のため共用の明示選択を渡す |
| 42 | `rej-type0` | 規模・拒否 | Type 0 | reject | format-0 | — | load-rejected | 0 | 109 | 形式を変えないと追加できない（§4.6）。変換して受理しない |
| 43 | `rej-type2` | 規模・拒否 | Type 2 | reject | format-2 | — | load-rejected | 0 | 213 | — |
| 44 | `rej-format-unknown` | 規模・拒否 | 未知の形式種別（3） | reject | format-unknown | — | load-rejected | 0 | 213 | 設計に明記なし。安全側で拒否（spec 2.1-4） |
| 45 | `rej-smpte` | 規模・拒否 | SMPTE 分解能 | reject | smpte-division | — | load-rejected | 0 | 213 | -25fps・40 |
| 46 | `rej-zero-division` | 規模・拒否 | 分解能0 | reject | zero-division | — | load-rejected | 0 | 213 | 設計に明記なし。拍基準として無効。安全側で拒否 |
| 47 | `rej-no-header` | 規模・拒否 | ヘッダ欠落 | reject | no-header | — | load-rejected | 0 | 199 | — |
| 48 | `rej-empty` | 規模・拒否 | ヘッダ欠落（空ファイル） | reject | no-header | — | load-rejected | 0 | 0 | — |
| 49 | `rej-header-short-len` | 規模・拒否 | ヘッダ長が6未満 | reject | header-too-short | — | load-rejected | 0 | 59 | 設計に明記なし。ヘッダの必須項目を欠く→安全側で拒否 |
| 50 | `rej-header-truncated` | 規模・拒否 | ヘッダのチャンク長がファイルを超える | reject | chunk-overflow | — | load-rejected | 0 | 10 | — |
| 51 | `rej-chunk-overflow` | 規模・拒否 | 宣言チャンク長がファイルを超える（MTrk） | reject | chunk-overflow | — | load-rejected | 0 | 203 | 最後の MTrk が途中で切れている |
| 52 | `rej-alien-overflow` | 規模・拒否 | 宣言チャンク長がファイルを超える（非 MTrk） | reject | chunk-overflow | — | load-rejected | 0 | 226 | ID が印字可能なのでチャンクとして読み、長さ超過で拒否（spec 2.2-3） |
| 53 | `rej-type0-trailing` | 規模・拒否 | 複数異常（Type 0＋余り） | reject | format-0 | — | load-rejected | 0 | 110 | 拒否は保全のみより優先（spec 2・5） |
