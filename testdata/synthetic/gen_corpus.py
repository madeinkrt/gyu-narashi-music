"""S0-1 合成コーパスの生成（版 1.0.0）。

- SMF のバイト列を手で組み立てる。核（packages/core）の書き出し関数は使わない。
- 期待値（分類・理由・余りバイト・追加ノート表）はこのスクリプトに手で書いた表から作る。
  核の実行結果から逆算しない。
- 実楽曲を含めない（すべて合成）。
- 使い方: python -I -B testdata/synthetic/gen_corpus.py <出力ディレクトリ>
  出力ディレクトリは存在しない（または空の）ものを指定する。既存ファイルは上書きしない。
"""
import hashlib
import json
import os
import sys

GEN_VERSION = "1.0.0"

# ---------------------------------------------------------------- bytes helpers


def vlq(n):
    """最小表現の可変長数値。"""
    if n < 0 or n > 0x0FFFFFFF:
        raise ValueError(n)
    out = [n & 0x7F]
    n >>= 7
    while n:
        out.append(0x80 | (n & 0x7F))
        n >>= 7
    return bytes(reversed(out))


def be32(n):
    return n.to_bytes(4, "big")


def be16(n):
    return n.to_bytes(2, "big")


def chunk(cid, data, length=None):
    return cid + be32(len(data) if length is None else length) + data


def mthd(fmt, ntrks, div, ext=b"", hlen=None):
    body = be16(fmt) + be16(ntrks) + be16(div) + ext
    return chunk(b"MThd", body, hlen)


def meta(t, data, raw_len=None):
    return b"\xff" + bytes([t]) + (vlq(len(data)) if raw_len is None else raw_len) + data


EOT = b"\xff\x2f\x00"


def ev(delta, body):
    return vlq(delta) + body


def mtrk(*events):
    return chunk(b"MTrk", b"".join(events))


def on(ch, k, v):
    return bytes([0x90 | (ch - 1), k, v])


def off(ch, k, v=0x40):
    return bytes([0x80 | (ch - 1), k, v])


def tempo(bpm):
    return meta(0x51, (60000000 // bpm).to_bytes(3, "big"))


def timesig(num, denpow, cc=24, bb=8):
    return meta(0x58, bytes([num, denpow, cc, bb]))


def keysig(sf, mi):
    return meta(0x59, bytes([sf & 0xFF, mi]))


def name(s):
    return meta(0x03, s if isinstance(s, bytes) else s.encode("ascii"))


# ---------------------------------------------------------------- standard parts


def conductor(d, bars=4, num=4):
    end = bars * num * d
    return mtrk(ev(0, name("CONDUCTOR")), ev(0, tempo(120)), ev(0, timesig(4, 2)),
                ev(0, keysig(2, 0)), ev(end, EOT))


def simple_track(ch, d, label, pitches, bars=4):
    """1拍ごとの単純なノート列（明示ステータス、8n オフ）。"""
    evs = [ev(0, name(label))]
    t = 0
    last = 0
    for p in pitches:
        evs.append(ev(t - last, on(ch, p, 90)))
        last = t
        evs.append(ev(d, off(ch, p)))
        last = t + d
        t += d
    end = bars * 4 * d
    evs.append(ev(end - last, EOT))
    return mtrk(*evs)


def std_body(d):
    return [conductor(d),
            simple_track(1, d, "CHORDS", [62, 66, 69, 62, 66, 69, 62, 66]),
            simple_track(2, d, "BASS", [38, 45, 38, 45])]


def table(d):
    """追加メロディの期待ノート表（整数 tick。分解能 d に依存。d>=1）。"""
    return [
        dict(tick=0, dur=d, pitch=72, vel=100),
        dict(tick=d, dur=d, pitch=74, vel=90),            # 隣接（異なる音高）
        dict(tick=2 * d, dur=2 * d, pitch=76, vel=80),
        dict(tick=2 * d, dur=d, pitch=79, vel=70),        # 同時発音（異なる音高）
        dict(tick=4 * d, dur=1, pitch=72, vel=127),       # 1 tick 長
        dict(tick=4 * d + 1, dur=d, pitch=72, vel=1),     # 同音高の隣接（オフ→オン）
        dict(tick=7 * d, dur=d + 1, pitch=60, vel=64),    # 休符の後、グリッド外の長さ
        dict(tick=9 * d + 1, dur=d, pitch=0, vel=50),     # 値域の端
        dict(tick=9 * d + 1, dur=d, pitch=127, vel=50),
    ]


def add_spec(d, channel=3, program=None, share=False, name_s="Melody", notes=None):
    return {"nameHex": name_s.encode("ascii").hex(), "channel": channel, "program": program,
            "acceptChannelShare": share, "expectChannelShare": share,
            "notes": notes if notes is not None else table(d)}


# ---------------------------------------------------------------- cases

CASES = []


def case(cid, group, items, data, cls, reasons=(), trailing=b"", add=None, why=""):
    if cls == "accept" and add is None:
        raise ValueError("accept case needs add spec: " + cid)
    CASES.append(dict(id=cid, group=group, items=list(items), data=data, cls=cls,
                      reasons=list(reasons), trailing=trailing, add=add, why=why))


def build():
    D = 480
    # ---- 符号化
    rs = mtrk(ev(0, name("RS")), ev(0, bytes([0x90, 60, 100])), ev(0, bytes([64, 100])),
              ev(0, bytes([67, 100])), ev(D, bytes([60, 0])), ev(0, bytes([64, 0])),
              ev(0, bytes([67, 0])), ev(0, bytes([0xB0, 7, 100])), ev(0, bytes([10, 64])),
              ev(D, bytes([0x90, 62, 90])), ev(D, bytes([62, 0])), ev(7 * 4 * D // 4, EOT))
    case("enc-running-status", "符号化", ["ランニングステータス", "ノートオフ 9n vel0"],
         mthd(1, 2, D) + conductor(D) + rs, "accept", add=[add_spec(D)],
         why="ランニングステータスは SMF の正規の符号化（B8-c）。原本はそのまま保持")
    nf = mtrk(ev(0, name("NOTEOFF")), ev(0, on(1, 60, 100)), ev(D, off(1, 60, 0x00)),
              ev(0, on(1, 62, 100)), ev(D, off(1, 62, 0x7F)), ev(0, on(1, 64, 100)),
              ev(D, off(1, 64, 0x40)), ev(0, on(1, 65, 100)), ev(D, on(1, 65, 0)),
              ev(0, on(1, 67, 80)), ev(D, bytes([0x80, 67, 0x23])), ev(4 * D, EOT))
    case("enc-noteoff-forms", "符号化", ["ノートオフの両表現", "異なるリリースベロシティ"],
         mthd(1, 2, D) + conductor(D) + nf, "accept", add=[add_spec(D)],
         why="8n（リリース 0/0x7F/0x40/0x23）と 9n vel0 を混在。原本は変えない")
    nm = mtrk(b"\x80\x00" + meta(0x03, b"NONMIN", raw_len=b"\x80\x06"),
              b"\x80\x80\x00" + on(1, 60, 100), b"\x83\x60" + off(1, 60),
              b"\x81\x80\x00" + on(1, 61, 100), b"\x80\x83\x60" + off(1, 61),
              ev(0, EOT))
    case("enc-nonminimal-vlq", "符号化", ["非正規の可変長数値"],
         mthd(1, 2, D) + conductor(D) + nm, "accept", add=[add_spec(D)],
         why="デルタ・メタ長の非最小表現（80 00、81 80 00 等）は値が一意で読み切れる（spec 3）。バイトは保持")
    st = mtrk(ev(0, name("SAMETICK")), ev(0, on(1, 64, 90)), ev(0, on(1, 60, 90)),
              ev(0, bytes([0xB0, 64, 127])), ev(0, meta(0x01, b"t0")), ev(D, on(1, 67, 90)),
              ev(0, off(1, 64)), ev(0, off(1, 60)), ev(0, on(1, 60, 80)), ev(0, bytes([0xB0, 64, 0])),
              ev(D, off(1, 67)), ev(0, off(1, 60)), ev(0, on(1, 72, 70)), ev(0, off(1, 72)),
              ev(2 * D, EOT))
    case("enc-same-tick-multi", "符号化", ["同 tick 多重イベント"],
         mthd(1, 2, D) + conductor(D) + st, "accept", add=[add_spec(D)],
         why="同 tick でオン→オフ等の非正規順を含む。原本の順序を保持")

    # ---- 構造変化
    tc = mtrk(ev(0, name("TEMPO")), ev(0, tempo(120)), ev(0, timesig(4, 2)), ev(0, keysig(2, 0)),
              ev(4 * D, tempo(90)), ev(2 * D + 240, tempo(150)), ev(D + 240, meta(0x51, b"\x07\xa1\x20")),
              ev(8 * D, EOT))
    case("str-tempo-changes", "構造変化", ["テンポ変化"],
         mthd(1, 3, D) + tc + std_body(D)[1] + std_body(D)[2], "accept", add=[add_spec(D)],
         why="小節頭・拍の途中のテンポ変化。テンポマップを核で取得。追加トラックに複製しない")
    ts = mtrk(ev(0, name("TS")), ev(0, tempo(120)), ev(0, timesig(4, 2)), ev(4 * D, timesig(3, 2)),
              ev(3 * D, timesig(7, 3, 12, 8)), ev(7 * D // 2, timesig(6, 3)), ev(6 * D // 2, EOT))
    case("str-timesig-changes", "構造変化", ["拍子変化"],
         mthd(1, 3, D) + ts + std_body(D)[1] + std_body(D)[2], "accept", add=[add_spec(D)],
         why="4/4→3/4→7/8→6/8")
    ks = mtrk(ev(0, name("KEY")), ev(0, tempo(120)), ev(0, keysig(2, 0)), ev(4 * D, keysig(2, 1)),
              ev(4 * D, keysig(-3, 0)), ev(4 * D, keysig(0, 1)), ev(4 * D, keysig(-7, 1)), ev(0, EOT))
    case("str-keysig-minor", "構造変化", ["調号変化", "短調"],
         mthd(1, 3, D) + ks + std_body(D)[1] + std_body(D)[2], "accept", add=[add_spec(D)],
         why="D 長調→ロ短調→変ホ長調→イ短調→変イ短調（sf=-7）")

    # ---- イベント種別
    sx = mtrk(ev(0, name("SYSEX")), ev(0, b"\xf0" + vlq(5) + b"\x7e\x7f\x09\x01\xf7"),
              ev(0, b"\xf0" + vlq(3) + b"\x43\x12\x00"), ev(10, b"\xf7" + vlq(3) + b"\x43\x12\xf7"),
              ev(0, b"\xf7" + vlq(2) + b"\xf3\x01"), ev(0, on(1, 60, 100)), ev(D, off(1, 60)),
              ev(0, b"\xf0" + vlq(0)), ev(0, EOT))
    case("ev-sysex", "イベント種別", ["SysEx（完結・分割・F7 エスケープ・長さ0）"],
         mthd(1, 2, D) + conductor(D) + sx, "accept", add=[add_spec(D)],
         why="SysEx の各形。核は解釈せずバイト保持")
    mt = mtrk(ev(0, name("META")), ev(0, meta(0x00, b"\x00\x01")), ev(0, meta(0x01, b"text")),
              ev(0, meta(0x02, b"(c) synthetic")), ev(0, meta(0x04, b"Piano")), ev(0, meta(0x05, b"la")),
              ev(0, meta(0x06, b"Marker")), ev(0, meta(0x07, b"Cue")), ev(0, meta(0x20, b"\x00")),
              ev(0, meta(0x21, b"\x00")), ev(0, meta(0x54, b"\x60\x00\x03\x00\x00")),
              ev(0, meta(0x7F, b"\x00\x00\x41\x01")), ev(0, meta(0x60, b"unknown-type-60")),
              ev(0, meta(0x09, b"Device")), ev(D, meta(0x0F, b"")), ev(D, EOT))
    case("ev-meta-text-unknown", "イベント種別", ["未知メタ", "テキスト類", "シーケンサ固有メタ"],
         mthd(1, 2, D) + conductor(D) + mt, "accept", add=[add_spec(D)],
         why="未知メタ 0x60・0x0F、FF 7F 等を黙って捨てない")
    cc = mtrk(ev(0, name("CHMSG")), ev(0, bytes([0xC0, 5])), ev(0, bytes([0xB0, 7, 100])),
              ev(0, bytes([0xB0, 10, 30])), ev(0, bytes([0xB0, 1, 0])), ev(0, on(1, 60, 100)),
              ev(60, bytes([0xE0, 0x00, 0x50])), ev(60, bytes([0xA0, 60, 40])),
              ev(60, bytes([0xD0, 70])), ev(60, bytes([0xB0, 64, 127])), ev(D, off(1, 60)),
              ev(0, bytes([0xC0, 20])), ev(0, bytes([0xB0, 64, 0])), ev(0, bytes([0xE0, 0x00, 0x40])),
              ev(D, EOT))
    case("ev-channel-messages", "イベント種別", ["各種 CC", "ピッチベンド", "アフタータッチ（ポリ・チャンネル）", "プログラム変化（曲中）"],
         mthd(1, 2, D) + conductor(D) + cc, "accept", add=[add_spec(D)],
         why="§4.2 の関連チャネルイベント。ch1 のみ使用、追加は ch3（共用なし）")
    mc = [conductor(D)]
    for ch in range(1, 17):
        k = 36 if ch == 10 else 48 + ch
        mc.append(mtrk(ev(0, name("CH%02d" % ch)), ev(0, bytes([0xC0 | (ch - 1), ch])),
                       ev(ch * 10, on(ch, k, 100)), ev(D, off(ch, k)), ev(0, EOT)))
    case("ev-multichannel-drums", "イベント種別", ["打楽器を含む多チャンネル", "チャンネル共用警告"],
         mthd(1, 17, D) + b"".join(mc), "accept", add=[add_spec(D, channel=3, share=True)],
         why="16チャンネル（ch10 打楽器）を使用。追加 ch3 は共用になるため明示選択を渡し、警告を期待")

    # ---- 境界
    ov = mtrk(ev(0, name("OVERLAP")), ev(0, on(1, 60, 100)), ev(D // 2, on(1, 60, 90)),
              ev(D // 2, off(1, 60)), ev(D // 2, off(1, 60)), ev(0, EOT))
    case("bnd-overlap-same-pitch", "境界", ["原本での同音高の重なり"],
         mthd(1, 2, D) + conductor(D) + ov, "accept", add=[add_spec(D)],
         why="原本の重なりに管理トラックの制約を遡及しない")
    zl = mtrk(ev(0, name("ZERO")), ev(0, on(1, 60, 100)), ev(0, off(1, 60)), ev(D, on(1, 62, 100)),
              ev(0, on(1, 62, 0)), ev(D, EOT))
    case("bnd-zero-length", "境界", ["長さゼロ"],
         mthd(1, 2, D) + conductor(D) + zl, "accept", add=[add_spec(D)],
         why="長さ0のノート（8n・9n vel0 の両方）を保持")
    pd = mtrk(ev(0, name("PAD")), ev(0, on(1, 60, 100)), ev(D, off(1, 60)), ev(100 * D, EOT))
    case("bnd-eot-time-padding", "境界", ["終端後の余白（時間上）"],
         mthd(1, 2, D) + conductor(D) + pd, "accept", add=[add_spec(D)],
         why="最後のノートから 100 拍後の終端は正常（spec 3）")
    ae = chunk(b"MTrk", ev(0, name("AFTEREOT")) + ev(0, on(1, 60, 100)) + ev(D, off(1, 60))
               + ev(0, EOT) + b"\x00\x00\x00")
    case("bnd-bytes-after-eot", "境界", ["終端後の余白（トラック内のバイト）"],
         mthd(1, 2, D) + conductor(D) + ae, "preserve-only", ["mtrk-unparsable"],
         why="終端は最後のイベント（B8-h）。トラック内の終端後バイトは内部を読み切れない→保全のみ（安全側）")
    ne = chunk(b"MTrk", ev(0, name("NOEOT")) + ev(0, on(1, 60, 100)) + ev(D, off(1, 60)))
    case("bnd-missing-eot", "境界", ["終端なし"],
         mthd(1, 2, D) + conductor(D) + ne, "preserve-only", ["mtrk-unparsable"],
         why="終端は省略不可（B8-h）")

    # ---- ファイル構造
    alien = chunk(b"XFIH", b"\x01\x02\x03\x04synthetic-alien")
    b = std_body(D)
    case("fs-alien-between", "ファイル構造", ["MTrk 以外のチャンク（既存トラック間）"],
         mthd(1, 3, D) + b[0] + alien + b[1] + chunk(b"abcd", b"") + b[2], "accept", add=[add_spec(D)],
         why="非 MTrk は宣言数に数えない（B8-g）。位置・バイト不変")
    case("fs-alien-first", "ファイル構造", ["MTrk 以外のチャンク（ヘッダ直後）"],
         mthd(1, 3, D) + alien + b[0] + b[1] + b[2], "accept", add=[add_spec(D)],
         why="ヘッダ直後の非 MTrk")
    case("fs-alien-end", "ファイル構造", ["MTrk 以外のチャンク（末尾）"],
         mthd(1, 3, D) + b[0] + b[1] + b[2] + alien, "accept", add=[add_spec(D)],
         why="末尾の非 MTrk の後ろ（ファイル末尾）に追加トラックを付ける")
    case("fs-extended-header", "ファイル構造", ["拡張ヘッダ"],
         mthd(1, 3, D, ext=b"\xde\xad\xbe\xef") + b[0] + b[1] + b[2], "accept", add=[add_spec(D)],
         why="ヘッダ長 10。拡張部は逐語保持（B8-a）")
    case("fs-extended-header-alien", "ファイル構造", ["拡張ヘッダ", "MTrk 以外のチャンク（複数）"],
         mthd(1, 3, D, ext=b"\x00" * 7) + alien + b[0] + alien + b[1] + b[2] + chunk(b"ZZZZ", b"z"),
         "accept", add=[add_spec(D)], why="拡張ヘッダと非 MTrk の組合せ")
    case("fs-trailing-short", "ファイル構造", ["末尾の余りバイト（8バイト未満）"],
         mthd(1, 3, D) + b[0] + b[1] + b[2] + b"\x00\x0a\xff", "preserve-only", ["trailing-bytes"],
         trailing=b"\x00\x0a\xff", why="チャンクとして読めない余り（spec 2.2-1）")
    case("fs-trailing-long", "ファイル構造", ["末尾の余りバイト（8バイト以上、非印字 ID）"],
         mthd(1, 3, D) + b[0] + b[1] + b[2] + b"\x00" * 12, "preserve-only", ["trailing-bytes"],
         trailing=b"\x00" * 12, why="ID が印字可能でない→余り（spec 2.2-2）")
    case("fs-ntrks-more", "ファイル構造", ["宣言トラック数不一致（多い）"],
         mthd(1, 4, D) + b[0] + b[1] + b[2], "preserve-only", ["track-count-mismatch"],
         why="宣言4・実数3")
    case("fs-ntrks-less", "ファイル構造", ["宣言トラック数不一致（少ない）"],
         mthd(1, 2, D) + b[0] + b[1] + b[2], "preserve-only", ["track-count-mismatch"],
         why="宣言2・実数3")
    case("fs-ntrks-counts-alien", "ファイル構造", ["宣言トラック数不一致（非 MTrk を数えた宣言）"],
         mthd(1, 4, D) + b[0] + alien + b[1] + b[2], "preserve-only", ["track-count-mismatch"],
         why="宣言4＝MTrk3＋非MTrk1。ntrks は MTrk だけ数える（B8-g）")
    case("fs-mtrk-no-status", "ファイル構造", ["チャンク境界は読めるが MTrk 内部を解析不能（先頭にステータスなし）"],
         mthd(1, 2, D) + b[0] + chunk(b"MTrk", b"\x00\x3c\x64" + ev(D, EOT)), "preserve-only", ["mtrk-unparsable"],
         why="トラック先頭のデータバイト（B8-c）")
    case("fs-mtrk-meta-overflow", "ファイル構造", ["MTrk 内部を解析不能（メタ長がチャンクを超える）"],
         mthd(1, 2, D) + b[0] + chunk(b"MTrk", b"\x00\xff\x03\x20abc" + EOT), "preserve-only", ["mtrk-unparsable"],
         why="メタの長さがチャンク残りを超える")
    case("fs-mtrk-rs-after-meta", "ファイル構造", ["MTrk 内部を解析不能（メタ直後のランニングステータス）"],
         mthd(1, 2, D) + b[0] + chunk(b"MTrk", ev(0, on(1, 60, 100)) + ev(0, meta(0x01, b"x")) + b"\x00\x3c\x00" + ev(0, EOT)),
         "preserve-only", ["mtrk-unparsable"], why="メタはランニングステータスを打ち消す（B8-c）")
    case("fs-mtrk-system-common", "ファイル構造", ["MTrk 内部を解析不能（F2 システムコモン）"],
         mthd(1, 2, D) + b[0] + chunk(b"MTrk", ev(0, b"\xf2\x00\x00") + ev(0, EOT)), "preserve-only", ["mtrk-unparsable"],
         why="F1〜F6 はトラック内に置けない")
    case("fs-mtrk-vlq-too-long", "ファイル構造", ["MTrk 内部を解析不能（5バイトの可変長数値）"],
         mthd(1, 2, D) + b[0] + chunk(b"MTrk", b"\x81\x80\x80\x80\x00" + on(1, 60, 1) + ev(0, EOT)), "preserve-only", ["mtrk-unparsable"],
         why="可変長数値は4バイトまで")
    case("fs-multi-anomaly", "ファイル構造", ["複数異常（余り＋宣言数不一致＋内部解析不能）"],
         mthd(1, 5, D) + b[0] + ne + b"\x01\x02", "preserve-only", ["trailing-bytes", "track-count-mismatch", "mtrk-unparsable"],
         trailing=b"\x01\x02", why="拒否に当たらない異常は全理由を列挙（spec 5）")

    # ---- 環境差
    for dv, cid in ((96, "env-div-96"), (960, "env-div-960"), (1, "env-div-1"), (0x7FFF, "env-div-32767")):
        bb = std_body(dv)
        case(cid, "環境差", ["480 以外の分解能"], mthd(1, 3, dv) + bb[0] + bb[1] + bb[2], "accept",
             add=[add_spec(dv)], why="原分解能のまま。追加ノートは分解能に応じた整数 tick")
    sj = "メロディ".encode("shift_jis")
    sjt = mtrk(ev(0, name(sj)), ev(0, meta(0x01, "歌詞テスト".encode("shift_jis"))),
               ev(0, meta(0x04, b"\x82\xa0\xff\xfe")), ev(0, on(1, 60, 100)), ev(D, off(1, 60)), ev(0, EOT))
    case("env-sjis-name", "環境差", ["日本語（非 UTF-8）トラック名"],
         mthd(1, 2, D) + conductor(D) + sjt, "accept", add=[add_spec(D)],
         why="Shift_JIS と UTF-8 として不正なバイトを含む名前・テキスト。生バイトを再符号化しない")

    # ---- 追加の変種（受理可能）
    case("add-program-channel", "管理トラック", ["プログラム指定あり", "別チャンネル"],
         mthd(1, 3, D) + b[0] + b[1] + b[2], "accept", add=[add_spec(D, channel=5, program=40)],
         why="J6：指定時だけプログラムチェンジを書く。ch5")
    case("add-two-tracks", "管理トラック", ["追加2本の連結"],
         mthd(1, 3, D) + b[0] + b[1] + b[2], "accept",
         add=[add_spec(D, channel=3), add_spec(D, channel=4, name_s="Melody 2", notes=table(D)[:3])],
         why="宣言数＋2、末尾に2本。複数メロディの利用者向け機能ではなく保全・検証の処理")
    case("add-empty-track", "管理トラック", ["ノートなしの追加"],
         mthd(1, 3, D) + b[0] + b[1] + b[2], "accept", add=[add_spec(D, notes=[])],
         why="名前と終端だけの管理トラック")

    # ---- 規模
    seed = 12345

    def rnd():
        nonlocal seed
        seed = (seed * 1103515245 + 12345) & 0x7FFFFFFF
        return seed

    big = [conductor(D, bars=1000)]
    ntr, nnotes = 32, 4000
    for i in range(ntr):
        ch = (i % 16) + 1
        evs = [ev(0, name("BIG%02d" % i)), ev(0, bytes([0x90 | (ch - 1), 40 + i, 80]))]
        evs.append(ev(D // 4, bytes([40 + i, 0])))
        for n in range(1, nnotes):
            k = 30 + rnd() % 60
            evs.append(ev(D // 4, bytes([k, 1 + rnd() % 127])))
            evs.append(ev(D // 4, bytes([k, 0])))
        evs.append(ev(0, EOT))
        big.append(mtrk(*evs))
    case("big-32x4000", "規模・拒否", ["大きなファイル"],
         mthd(1, ntr + 1, D) + b"".join(big), "accept", add=[add_spec(D, channel=3, share=True)],
         why="33 トラック・128,000 音・ランニングステータス。ch3 は使用中のため共用の明示選択を渡す")

    # ---- 拒否
    case("rej-type0", "規模・拒否", ["Type 0"], mthd(0, 1, D) + b[1], "reject", ["format-0"],
         why="形式を変えないと追加できない（§4.6）。変換して受理しない")
    case("rej-type2", "規模・拒否", ["Type 2"], mthd(2, 3, D) + b[0] + b[1] + b[2], "reject", ["format-2"])
    case("rej-format-unknown", "規模・拒否", ["未知の形式種別（3）"], mthd(3, 3, D) + b[0] + b[1] + b[2],
         "reject", ["format-unknown"], why="設計に明記なし。安全側で拒否（spec 2.1-4）")
    case("rej-smpte", "規模・拒否", ["SMPTE 分解能"], mthd(1, 3, 0xE728) + b[0] + b[1] + b[2], "reject",
         ["smpte-division"], why="-25fps・40")
    case("rej-zero-division", "規模・拒否", ["分解能0"], mthd(1, 3, 0) + b[0] + b[1] + b[2], "reject",
         ["zero-division"], why="設計に明記なし。拍基準として無効。安全側で拒否")
    case("rej-no-header", "規模・拒否", ["ヘッダ欠落"], b[0] + b[1] + b[2], "reject", ["no-header"])
    case("rej-empty", "規模・拒否", ["ヘッダ欠落（空ファイル）"], b"", "reject", ["no-header"])
    case("rej-header-short-len", "規模・拒否", ["ヘッダ長が6未満"], mthd(1, 3, D, hlen=4)[:12] + b[0],
         "reject", ["header-too-short"], why="設計に明記なし。ヘッダの必須項目を欠く→安全側で拒否")
    case("rej-header-truncated", "規模・拒否", ["ヘッダのチャンク長がファイルを超える"], b"MThd" + be32(6) + b"\x00\x01",
         "reject", ["chunk-overflow"])
    trunc = mthd(1, 3, D) + b[0] + b[1] + b[2]
    case("rej-chunk-overflow", "規模・拒否", ["宣言チャンク長がファイルを超える（MTrk）"], trunc[:-10],
         "reject", ["chunk-overflow"], why="最後の MTrk が途中で切れている")
    case("rej-alien-overflow", "規模・拒否", ["宣言チャンク長がファイルを超える（非 MTrk）"],
         trunc + b"XFIH" + be32(1000) + b"short", "reject", ["chunk-overflow"],
         why="ID が印字可能なのでチャンクとして読み、長さ超過で拒否（spec 2.2-3）")
    case("rej-type0-trailing", "規模・拒否", ["複数異常（Type 0＋余り）"], mthd(0, 1, D) + b[1] + b"\x00",
         "reject", ["format-0"], why="拒否は保全のみより優先（spec 2・5）")


def main():
    if len(sys.argv) != 2:
        sys.exit("usage: gen_corpus.py <outdir>")
    out = sys.argv[1]
    os.makedirs(out, exist_ok=True)
    if os.listdir(out):
        sys.exit("refusing: output directory is not empty: " + out)
    build()
    ids = [c["id"] for c in CASES]
    assert len(ids) == len(set(ids))
    manifest = {"kind": "s0-1-synthetic-corpus", "generator": "gen_corpus.py", "version": GEN_VERSION,
                "cases": []}
    for c in CASES:
        mid = os.path.join(out, c["id"] + ".mid")
        exp = os.path.join(out, c["id"] + ".expect.json")
        with open(mid, "xb") as f:
            f.write(c["data"])
        e = {"kind": "verify-expect", "version": 1, "caseId": c["id"], "inputClass": c["cls"],
             "reasons": c["reasons"], "trailingHex": c["trailing"].hex(),
             "add": {"tracks": c["add"] or []}}
        eb = (json.dumps(e, ensure_ascii=False, indent=1) + "\n").encode("utf-8")
        with open(exp, "xb") as f:
            f.write(eb)
        paths = {"accept": ["no-edit", "add"], "preserve-only": ["no-edit", "add-rejected"],
                 "reject": ["load-rejected"]}[c["cls"]]
        manifest["cases"].append({
            "id": c["id"], "group": c["group"], "items": c["items"], "inputClass": c["cls"],
            "reasons": c["reasons"], "trailingHex": c["trailing"].hex(), "paths": paths,
            "addedTracks": len(c["add"] or []), "size": len(c["data"]),
            "midSha256": hashlib.sha256(c["data"]).hexdigest(),
            "expectSha256": hashlib.sha256(eb).hexdigest(), "rationale": c["why"]})
    mb = (json.dumps(manifest, ensure_ascii=False, indent=1) + "\n").encode("utf-8")
    with open(os.path.join(out, "manifest.json"), "xb") as f:
        f.write(mb)
    print("cases:", len(CASES), "manifest sha256:", hashlib.sha256(mb).hexdigest())


if __name__ == "__main__":
    main()
