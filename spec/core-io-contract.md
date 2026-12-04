# 核の入出力契約（S0-1 で作成。S0-2 までの実装に合わせて改訂。設計 §3.6 の実装範囲）

根拠：設計 §3.6・§3.5・§4・§5.3・§5.4（J15 で承認）。外部公開 API の安定化は S3。ここに書く関数名は実装の呼び出し口であり、安定を約束しない。
実装：`packages/core/src/`（TypeScript、実行時依存ゼロ、ブラウザ API・Node API を使わない）。
改訂履歴：modify・delete・編集セッションの追加、テンポ・拍子の値の編集、テンポ・拍子の追加・削除・移動、調号の値、ベロシティ、トラック作成の履歴、modifiedAt、支援設定、形式 0.2.0（2026-12-04）。

## 1. 呼び出し口

| 関数 | 入力 | 出力 | 前提・拒否 |
|---|---|---|---|
| `readSmf(bytes)` | バイト列 | `SmfRead`：分類・理由、ヘッダ、チャンク一覧（ID・位置・長さ・SHA-256）、余りバイト、トラックごとのイベント列（絶対 tick・順序・デルタと本体の生バイト・ランニングステータスの有無）、テンポマップ | 例外を投げない。入力配列を書き換えない |
| `importSource(bytes, {projectId,title,now,sourceName,assist?})` | 原本 | `{ok, classification, project, issues}`。改訂 0 のプロジェクト。`assist`（§2.3）を渡せば正規の形で持つ（不正なら持たない） | reject は `ok:false`・`project:null`・`E-INPUT-REJECTED`。preserve-only は `W-PRESERVE-ONLY` |
| `createManagedTrack(p, {name, channel=3, program=null, acceptChannelShare}, baseRevision, opId, now?)` | スナップショット | §3.6 の形＋`project`・`createdTrackId` | accept 以外は `E-INPUT-PRESERVE-ONLY`。共用は `W-CHANNEL-SHARED`＋明示選択なしなら `E-CHANNEL-CONFIRM`。ch10 は `W-CHANNEL-10`。`now` の形が不正なら `E-NOW`。履歴に積むのは `sessionCreateTrack`（§2.1） |
| `applyOperations(p, ops, baseRevision, {now?})` | 操作の束 | §3.6 の形＋`project` | 下記 §2。履歴に残らない（本番の画面は使わない） |
| `commitAssist(p, assist, baseRevision, opId?, now?)` | 支援設定 | `{ok, project, results}` | §2.3。履歴に積まない形は `sessionSetAssist` |
| `exportSong(p, hooks?)` | 出力対象スナップショット | `{ok, bytes, sha256, exportRevision, persistedRevision, selfCheck, issues}` | 自己検証に失敗すると `bytes:null`・`E-SELF-CHECK-FAILED` |
| `serializeBundle(p)` | スナップショット | `{ok, files:{project.json, song.mid, source/acc.mid}, revision, songSha256, selfCheck}` | song.mid は `exportSong` と同じ直列化。作った束を読み戻して同じ状態になることを確かめる（原本メタの編集は記録の形ではなく、編集を反映した原本のバイト列で比べる） |
| `loadBundle(files)` | 束 | `{ok, status, project, issues, bindings}`。status は `restored`／`midi-wins`／`needs-decision`／`rejected` | §4.3 の同期の規則（`spec/project-format.md`） |
| `markPersisted(p, revision)` | 呼び出し側が両ファイルの書き込みと読み戻しを確認した後 | `persistedRevision` を記録したスナップショット | 改訂が違えば例外。modifiedAt は変えない |
| `sourceBytes(p)` | — | 原本の写し | 内部の原本は外から変更できない |
| `editedSource(p)`・`editedSourceBytes(p)` | — | 原本にテンポ・拍子・調号の編集（§2.2）だけを反映した `SmfRead`・バイト列の写し。編集が無ければ `p.source`・原本の写しそのもの | 表示・時間軸・再生用。`p.source` は常に原本の読み取り |
| `sourceMetaEvents(p)` | — | テンポ（0x51）・拍子（0x58）・調号（0x59）イベントの一覧（削除したものを除き、追加したものを含む。現在の tick 順）：参照（原本 `m<トラック>.<順序>`、追加 `a<k>`）・現在と原本の tick・現在と原本の値・編集済み・追加・値の編集可否（`editable`）・削除・移動の可否（`structural`：テンポ・拍子だけ）と理由 | 調号は値（シャープ・フラットの数）だけ編集できる |

- スナップショット（`Project`）は凍結した不変オブジェクト。変更はすべて新しいスナップショットを返す。
- **時刻は呼び出し側が文字列で渡す（核は時計を読まない）**。`project.json` の `modifiedAt` の正本はスナップショットの `meta.modifiedAt`。成功した確定ごとに、呼び出し側が渡した日時（編集セッションの時計、§2.1）で核が更新する。形は ISO 8601 の日時（タイムゾーン付き）で、不正なら確定しない（`E-NOW`）。`now` を渡さない呼び出し（試験・移行用）は modifiedAt を変えない。

## 2. 操作の束（§3.6・§5.3）

```jsonc
{ "opId": "op1", "op": "add",    "trackId": "t1", "note": { "tick": 0, "dur": 480, "pitch": 74, "vel": 96 } }
{ "opId": "op2", "op": "modify", "target": "n1", "set": { "tick": 480, "dur": 240, "pitch": 76, "vel": 80 }, "trackId": "t1", "expect": { "pitch": 74 } }
{ "opId": "op3", "op": "delete", "target": "n1", "trackId": "t1", "expect": { "tick": 0 } }
```

- ノートの語彙は `add`・`delete`・`modify`（§5.3）。
  - `add`：管理トラック `trackId` にノートを1つ追加する。新しい ID は `ids.nextNoteSeq` から発行する（`add` だけが新しい ID を発行する）。
  - `modify`：`target`（ノート ID）の `set` に書いた属性だけを変える。変えられるのは `pitch`・`tick`・`dur`・`vel`（1項目以上、同時変更可）。**`vel`（ベロシティ）は 2026-12-04 から変更できる**（値域は `managed-track.md` §2 の 1〜127 の整数。核は独自の丸めをしない）。ID・`idBinding` は保たれる。`set` のその他の項目・空の `set` は `E-OP-SHAPE`。
  - `delete`：`target` のノートを除く。消した ID は欠番になり、再発行しない（`nextNoteSeq` は戻らない）。
  - `trackId` は `modify`・`delete` では**任意**。指定したときはそのトラックの中のノートであることを確かめ（違えば `E-TARGET-NOT-FOUND`）、省略したときはプロジェクト全体で一意の ID で対象を指す。
  - `expect`（任意）：`tick`・`dur`・`pitch`・`vel` のうち書いた項目が、適用直前の値と一致しなければ `E-EXPECT-MISMATCH`。未知の項目は `E-OP-SHAPE`。
- 原本メタイベントの語彙（§2.2）：`setTempo`・`setTimeSig`・`setKeySig`・`addTempo`・`addTimeSig`・`deleteMeta`・`moveMeta`。
- 対象は管理トラック。原本トラックは `source:<index>` で表し、原本トラック・原本のノートを対象にした操作は `E-PROTECTED`（class `protection`）。原本のテンポ・拍子・調号は §2.2 の語彙と例外の範囲でだけ編集できる。
- 基準改訂が現在の作業改訂と違えば全操作を `E-BASE-REVISION` で拒否。
- 検査の順（操作ごと）：形 → 保護 → 対象 → 値域（`modify` は変更後の値）→ `expect` → 重なり。値の検査は `spec/managed-track.md` §2。
- **束は先頭から順に作業状態へ当てて検査する**：同じ束の先行 `add` で作ったノートを、後続の `modify`・`delete` が（束の中で振られる）ID で指せる。重なりは既存ノートと束の中の先行操作の結果の両方に対して `E-OVERLAP`。束が拒否されればその仮の ID は確定しない。
- **束は全か無か（U7、G1 で確定）**：1件でも拒否があれば何も適用せず、拒否されなかった操作は `skipped`（`I-BATCH-NOT-APPLIED`）、`ok:false`、`resultRevision`＝`baseRevision`、`ids`・`metaSeq`・modifiedAt も変わらない。全件適用できたら改訂を1進める（人のコマンド1つ＝改訂1、§3.5）。
- **確定前の自己検証**：全件の検査を通った束でも、確定する前に ID の一意・新しい ID の範囲・重なり・値域・採番位置の単調・トラック ID の一意と既発行・原本メタの編集の記録（§2.2）を確かめ、問題があれば何も確定せず `E-COMMIT-CHECK` で全操作を拒否する。

### 2.1 編集セッション（取り消し・やり直し）

| 関数 | 入力 | 出力・挙動 |
|---|---|---|
| `createEditSession(p, {clock?})` | 核が作ったスナップショット、確定の日時の時計 | 履歴が空のセッション（不透明。外から履歴を作れない）。`clock` を渡すと、成功した確定（編集・取り消し・やり直し・トラック作成・支援設定）ごとに `clock()` の値で modifiedAt を更新する。本番の画面（`packages/app` の `Editor`）は端末の時刻を必ず渡す |
| `sessionApply(s, ops, baseRevision)` | 操作の束 | `applyOperations` と同じ確定関数を通す。成功したときだけ1単位を履歴に積み、やり直しの分岐を破棄する |
| `sessionUndo(s, baseRevision)` | — | 直前の1単位を、記録した変更から作った逆操作として逆順に**1回の確定**で適用する |
| `sessionRedo(s, baseRevision)` | — | 直前に取り消した1単位を元の順に1回の確定で適用する |
| `sessionCreateTrack(s, opts, baseRevision)` | `createManagedTrack` と同じ | **作成を1つの履歴単位として積む**（2026-12-04、K-6。旧：作成で履歴を空にする境界）。作成前の履歴は消えない。取り消しはノートの無い（作成直後の状態の）そのトラックを外し、やり直しは同じトラック ID・設定で同じ位置へ戻す。`ids.nextTrackSeq` は戻さない（再利用しない） |
| `sessionSetAssist(s, assist, baseRevision)` | 支援設定（§2.3） | 核で確定する（改訂 +1・modifiedAt 更新）。**履歴（取り消し・やり直しとも）は変えない**（Q-2） |
| `sessionMarkPersisted(s, revision)` | 保存を確認した改訂 | `markPersisted` と同じ。履歴は保つ。modifiedAt は変えない |
| `sessionProject(s)`・`sessionHistory(s)` | — | 現在のスナップショット、`{revision, canUndo, canRedo, undoDepth, redoDepth}` |

- 取り消し・やり直しにも基準改訂を渡す。成功は新しい確定として**改訂を1進める**（巻き戻さない）。modifiedAt もその確定の時刻に更新する（旧日時へ戻さない）。失敗したときは状態・履歴を変えない（渡したセッションをそのまま返す）。
- 取り消し・やり直しで ID の採番位置（`ids.nextNoteSeq`・`nextTrackSeq`）と追加メタの参照番号（`metaSeq`）は動かない。`add` のやり直しと `delete` の取り消しは、履歴に記録した**同じ論理ノート**を同じ ID・同じ値で戻す（U8。J-b で承認）。トラック作成のやり直しも同じトラック ID を戻す。この復元は履歴の内部からだけ行え、公開の語彙には無い（`restore`・`dropTrack`・`restoreTrack`・`setMetaState` は公開の束では `E-OP-UNKNOWN`）。
- 取り消した後に新しい編集・トラック作成を確定すると、やり直しの分岐を破棄する。破棄した分岐で発行された ID・参照は欠番のまま再発行しない。
- 取り消す・やり直すものが無ければ `E-HISTORY-EMPTY`（基準改訂が違うときは `E-BASE-REVISION` を優先）。
- 履歴はセッションの中（メモリ）にだけあり、保存しない。件数の上限は設けていない。
- 原本メタの編集（§2.2）もノート・トラック作成と同じ1本の履歴の1単位になる。値の変更の取り消しは記録した変更前の値への `setTempo`／`setTimeSig`／`setKeySig`（`expect`＝変更後の値）、追加・削除・移動の取り消しは記録した変更前の編集の記録への復元（`expect`＝変更後の記録）を、同じ確定関数に通す。参照は取り消し・やり直しの前後で同じ。
- 支援設定の変更（§2.3）は履歴の対象外。取り消し・やり直しで支援設定は巻き戻らない。

### 2.2 原本のテンポ・拍子・調号の編集（原本チャンク方式）

（2026-12-04：テンポ・拍子の値の変更、追加・削除・移動、調号の値の変更を追加。実装：`packages/core/src/meta.ts`・`project.ts`、試験：`test/meta.test.ts`・`test/finish.test.ts`）

```jsonc
{ "opId": "t1", "op": "setTempo",   "target": "m0.1", "usPerQuarter": 600000, "expect": { "usPerQuarter": 500000 } }
{ "opId": "s1", "op": "setTimeSig", "target": "m0.2", "numerator": 3, "denominator": 4, "expect": { "numerator": 4, "denominator": 4 } }
{ "opId": "k1", "op": "setKeySig",  "target": "m0.3", "sharpsFlats": -3, "expect": { "sharpsFlats": 2 } }
{ "opId": "a1", "op": "addTempo",   "tick": 1920, "usPerQuarter": 450000 }
{ "opId": "a2", "op": "addTimeSig", "tick": 1920, "numerator": 3, "denominator": 4 }
{ "opId": "m1", "op": "moveMeta",   "target": "m0.6", "tick": 960, "expect": { "tick": 1920 } }
{ "opId": "d1", "op": "deleteMeta", "target": "a1", "expect": { "tick": 1920 } }
```

- **参照**：原本のイベントは `m<トラック番号>.<トラック内の順序>`（原本の `SmfEvent.order`。移動・削除しても変わらない）。追加したイベントは `a<k>`（`k` はセッション内で単調に増える `metaSeq` から振る。再利用しない。保存はしない：束を読み込むと追加は tick・種別の順に `a1` から振り直す。読み込み直後は履歴が空なので古い参照は残らない）。
- **対象**：値の変更は `FF 51 03`（テンポ）、`FF 58 04`（拍子）、`FF 59 02`（調号）。追加・削除・移動はテンポ・拍子だけ（調号は値だけ。`E-NOT-IMPLEMENTED`）。同じ tick に同じ種別のイベントが他にある原本のイベントは `E-META-AMBIGUOUS`（対象を特定できない）、データ長が標準でないイベントは `E-TARGET-NOT-FOUND`。
- **値**：テンポの3バイト、拍子の `nn dd`（補助値 `cc bb` は既存の値を保つ）、調号の `sf`（シャープ正・フラット負、−7〜7。長調／短調の `mi` は保つ）。値域：`usPerQuarter` 1〜16,777,215、`numerator` 1〜255、`denominator` 1・2・4・8・16・32・64（K-3 で承認）。そのイベントの**原本の値と同じ値は値域外でも受け付ける**（編集なしへ戻すため）。丸め・補正はしない。
- **同じテンポ値への変更は拒否**（K-4、`E-META-NO-CHANGE`）：変更後の格納値（µs）が現在の格納値と同じなら確定しない（履歴・改訂・modifiedAt・保存に影響しない）。現在が原本と違うときの原本値への復帰は受け付ける。別の tick への追加は同値変更ではない。同じ位置への移動も `E-META-NO-CHANGE`。テンポ以外の値の同値は従来どおり受け付ける。
- **原本チャンク方式**：
  - 値の変更だけのチャンク：そのイベントのデータバイトの置き換えだけ。チャンク長・ファイル長・デルタ・全イベントの位置・tick・順序は変わらない。
  - 追加・削除・移動のあるチャンク（構造の編集）：そのチャンクだけを作り直す。移動・追加していない原本のイベントは**絶対 tick・相対順序・本体の生バイト（ランニングステータスの省略形を含む）**を保ち、デルタは値が変わらない限り**原本の生バイト（非最小表現を含む）**を使う。値が変わったデルタ（削除・移動・追加の前後）だけを最小の VLQ で符号化し、チャンク長を書き直す。
  - 置き場所（実装上の既定規則）：移動・追加したイベントは「tick がそれより大きい最初のイベント、またはトラック終端」の直前に置く。同じ位置に複数あれば (tick, 種別：テンポ→拍子) の順。追加は**最初の MTrk**（Type 1 のテンポマップの慣例。核は Type 0 を受け付けない）に置く。移動は元のトラックの中で行う。
  - 置けない位置（`E-META-POSITION`）：トラック終端の tick より後ろ（終端の tick を変えないため）、ランニングステータス（ステータス省略）のチャネルイベントの直前（メタイベントはランニングステータスを打ち切るので、後続の省略形を保てない。U6）。
  - 同じ tick・同じ種別のイベントを2つ以上にする追加・移動は `E-META-DUPLICATE`（既存の重複の拒否を広げない）。
  - 追加する拍子の補助値 `cc bb` は、その位置で有効な拍子（編集を反映した後の、その tick 以前で最後の拍子）の値を写し、無ければ 24・8（実装上の既定。`TIMESIG_AUX_DEFAULT`）。
  - 唯一のテンポ・拍子も削除できる（以後は SMF の既定 ♩=120・4/4 で扱う。既定値しかない曲と同じ扱い）。拍子の変更点が小節の途中でも、時間軸は既存の規則（その位置で小節を切る。`packages/app/src/timeline.ts`）で扱う。
  - **編集対象でないチャンク（非 MTrk を含む）・ヘッダはバイト単位で不変**。管理トラックの正規形（`managed-track.md`）にテンポ・拍子・調号は足さない（複製しない）。
- スナップショットの `sourceMetaEdits` に原本と異なるものだけを持つ：原本のイベントは現在のデータ（移動したら `tick`、削除したら `deleted`）、追加は `ref a<k>`・`order -1`・`tick`・データ。原本と同じ状態へ戻すと記録は消え、全部消えれば書き出しは**原本と全体バイト一致**。
- ノート操作と同じ束に混ぜられ、束は全か無か・改訂 +1・確定前の自己検証（参照・種別・長さ・値域・補助値と `mi` の不変・位置）も同じ。
- R01（J1：未編集トラックは L2）への**狭い例外**：制作者が編集したテンポ・拍子・調号イベントと、追加・削除・移動に伴って必然的に変わるデルタの VLQ と、そのチャンクの長さ欄に限って、そのイベントを含む原本チャンクの変更を許す。その他の原本チャンク・その他のイベントへの変更許可ではない。独立検証では編集の意図に基づく例外検査（`verify-report.md` §6）で確かめる。

### 2.3 支援設定（project.json の `assist`）

（2026-12-04、＝J-e、Q-1〜Q-3。実装：`packages/core/src/assist.ts`）

```jsonc
{ "scale": { "mode": "off|highlight|snap", "tonic": 0, "kind": "major|minor" },
  "grid": { "ticks": 120, "step": "grid|fine" },            // 位置・長さに共通の1つのグリッド（0＝オフ）、修正の±の刻み
  "stepLength": { "len": 240, "dotted": false, "triplet": false } }   // 入力長（長さ・付点・3連）
```

- グリッドは位置と長さのスナップに共通の1つの値（Q-1。旧版の別々の値からの移行は位置の値を採る：アプリの移行）。刻み（グリッド単位／1 tick）はグリッド側、ステップ長は入力長だけ（Q-3）。
- 検査（`E-ASSIST`）：上の3項目・各項目がそろう、未知の項目なし、`tonic` 0〜11 の整数、`ticks` 0 以上の整数、`len` 1 以上の整数、付点と3連は同時に真にしない。現在と同じ値は `E-ASSIST-NO-CHANGE`。
- 確定は核（`sessionSetAssist`）：改訂 +1・modifiedAt 更新・保存の対象。**取り消し・やり直しの履歴には積まない**（Q-2）。拒否時は状態・改訂・履歴・保存内容不変。MIDI には何も足さない。

## 3. 問題（issue）

`{ code, class: validity|protection|request|advice, severity: error|warning|info, target, message, expected, actual }`（§3.6）。

| code | class | 意味 |
|---|---|---|
| E-INPUT-REJECTED | protection | 拒否入力 |
| W-PRESERVE-ONLY | protection | 保全のみ可能 |
| E-INPUT-PRESERVE-ONLY | protection | 保全のみ可能な入力へのトラック追加・原本メタの編集 |
| E-BASE-REVISION | request | 基準改訂の不一致 |
| E-NOT-IMPLEMENTED / E-OP-UNKNOWN / E-OP-SHAPE | request | 対象外（調号の追加・削除・移動）・未知（履歴専用の語彙を公開の束で使った場合を含む）・形の不正な操作 |
| E-NOW | request | 確定の日時（`now`）の形が不正 |
| E-TARGET-NOT-FOUND | request | 対象の管理トラック・管理ノートが無い（`trackId` を指定したときは、そのトラックに無い）。原本メタでは、参照のイベントが無い・削除済み・種別が違う・データ長が標準でない |
| E-PROTECTED | protection | 原本トラック・原本のノートへの操作 |
| E-TICK / E-DUR / E-PITCH / E-VEL / E-TICK-RANGE / E-NOTE-SHAPE | validity | 値の制約違反（`E-TICK` は原本メタの追加・移動の位置にも使う） |
| E-OVERLAP | validity | 同一音高の重なり |
| E-EXPECT-MISMATCH | request | `expect` が適用直前の値と一致しない。ノートは target `{trackId, noteId}`、原本メタは target `{ref}`（移動・削除は `{tick}`） |
| E-TEMPO / E-TIMESIG / E-KEYSIG | validity | テンポ・拍子・調号の値が値域外（§2.2）。target `{ref}` または `{tick}` |
| E-META-AMBIGUOUS | protection | 同じ tick に同じ種別の原本イベントが複数あり、編集対象を安全に特定できない（統合・削除はしない） |
| E-META-NO-CHANGE | request | 同じテンポ値（格納値）への変更、同じ位置への移動（K-4） |
| E-META-POSITION | validity | トラック終端より後ろ・ランニングステータスのイベントの直前には置けない（§2.2） |
| E-META-DUPLICATE | validity | 同じ tick・同じ種別のイベントが2つ以上になる追加・移動 |
| E-ASSIST / E-ASSIST-NO-CHANGE | validity / request | 支援設定の形・値域の不正、現在と同じ値（§2.3） |
| E-HISTORY-EMPTY | request | 取り消し・やり直しの対象が無い。target `{history: 'undo'｜'redo'}`、expected null、actual 0 |
| E-COMMIT-CHECK | protection | 確定前の自己検証に失敗したため確定しない（target null、actual は問題の一覧）。または取り消し・やり直しの復元で、ID・トラック・参照が未発行・形が違う・既に存在する、ノートの残るトラックを作成の取り消しで外そうとした |
| E-NAME | request | S0-1 で扱えない名前（非 ASCII 等） |
| E-CHANNEL / E-PROGRAM / E-TRACK-COUNT-LIMIT | validity | 値域・トラック数の上限（16ビット） |
| W-CHANNEL-SHARED / W-CHANNEL-10 | advice | チャンネル共用（L5）・ch10 |
| E-CHANNEL-CONFIRM | request | 共用の明示選択が無い |
| E-SELF-CHECK-FAILED | protection | 書き出しの自己検証に失敗（出力を渡さない） |
| E-BUNDLE-ROUNDTRIP | protection | 束の読み戻しが一致しない |
| I-BATCH-NOT-APPLIED | request（info） | 同じ束に拒否された操作があるため適用していない（status `skipped`） |
| 読込の code | — | `project-format.md` §3 |

## 4. 書き出しの自己検証（D03、§3.3）

実際に渡すバイト列を核の読み手で読み直す。無編集：`SC-L1`（全体一致）、`SC-CLASS`（分類・理由が原本と同じ）。追加：`SC-CLASS`（accept）、`SC-HEADER`（形式・分解能・ヘッダ長・拡張部が同一、宣言数＝原本＋k）、`SC-PREFIX`（トラック数欄以外の原本全バイトが先頭に同一）、`SC-APPENDED`（末尾にちょうど k 個の MTrk、余りなし）、`SC-MANAGED-<trackId>`（読み戻したノート・名前・チャンネル・プログラムがモデルと一致、正規形からの逸脱なし）。

原本メタの編集（§2.2）があるとき：無編集の `SC-L1` の代わりに `SC-L1-EDITED`（原本に編集だけを反映した列と全体一致）、追加の `SC-PREFIX` は同じ列と比べる。さらに次の3つ（期待値は原本の読み取りと編集の記録から直接作り、作り直しの関数の結果を期待値に使わない）：
- `SC-SOURCE-CHUNKS`：編集対象でない原本チャンク（非 MTrk を含む）が、チャンクの順番で対応づけて**バイト同一**（前のチャンクの長さが変わっても位置ではなく順で比べる）。
- `SC-META-SCOPE`：ヘッダ（トラック数欄を除く）・チャンクの数と ID が原本どおり。値の変更だけのチャンクは長さが同じで、差が編集したデータバイトの内側だけ。
- `SC-META-EVENTS`：編集対象チャンクを読み直し、対象外のイベントは tick・相対順序・本体の生バイトが原本と同一、値の変更は編集値、削除は無い、移動・追加は指定の tick・本体で1回だけある、トラック終端は最後で tick が原本と同じ。値の変更だけのチャンクは位置・デルタも原本と同一。

1つでも不合格ならバイト列を返さない。**自己検証は独立検証（`tools/verify`）の代わりではない。**

## 5. 改訂・保存

- 作業改訂：スナップショットの `revision`。取り込み直後は 0。トラック作成・操作の束・取り消し・やり直し・支援設定の確定ごとに +1。
- 永続化済み改訂：呼び出し側が束の3ファイルを書いて読み戻せたときだけ `markPersisted`（`sessionMarkPersisted`）で記録する。端末の保存領域（IndexedDB）・保存状態の表示・1タブの排他・保存失敗時の書き出し（A10）は **S0-2 のアプリ（`packages/app`）で実装済み**（核は保存領域を持たない）。
- modifiedAt：成功した確定ごとに核が更新する（§1）。保存の確認・選択・未確定の入力・再生・拒否では変えない。
- 出力対象スナップショット：`exportSong` に渡した不変スナップショット。同じスナップショットからは常に同じバイト列になり、同じ改訂の束の `song.mid` と同一。
