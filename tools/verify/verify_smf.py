#!/usr/bin/env python3
"""verify_smf -- independent SMF verifier (S0-1; meta-edit exception added later).

Grounds: spec/verify-report.md, spec/input-classification.md,
spec/managed-track.md and the SMF 1.0 standard only.
This file shares no code, data or output with packages/core.

Python 3.13 standard library only.
Run as:  python -I -B tools/verify/verify_smf.py --mode ... (see spec/verify-report.md §1)
"""

import argparse
import datetime
import hashlib
import json
import os
import sys
import traceback
from collections import Counter

TOOL_VERSION = "verify_smf 1.1.0"
JST = datetime.timezone(datetime.timedelta(hours=9))
VLQ_MAX = 0x0FFFFFFF
SHARE_MESSAGE = "既存部分のイベントは同一。再生結果は追加トラックの影響を受け得る"
CHECK_IDS = ("V1", "V2", "V3", "V4", "V5", "V6", "V7")
MAX_LISTED_ERRORS = 50


class UsageError(Exception):
    """Cannot run (exit 2)."""


def sha256_hex(b):
    return hashlib.sha256(b).hexdigest()


def be16(buf, pos):
    return (buf[pos] << 8) | buf[pos + 1]


def be32(buf, pos):
    return (buf[pos] << 24) | (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3]


# ---------------------------------------------------------------------------
# Variable-length quantities
# ---------------------------------------------------------------------------

class TrackError(Exception):
    def __init__(self, code, offset, message):
        super().__init__(message)
        self.code = code
        self.offset = offset
        self.message = message


def read_vlq(data, pos, end, what):
    """Read a 1..4 byte VLQ from data[pos:end].

    Returns (value, new_pos, nbytes, minimal). Non-minimal encodings are
    accepted (input-classification §3) but reported via `minimal`.
    """
    value = 0
    start = pos
    for i in range(4):
        if pos >= end:
            raise TrackError("vlq-truncated", start, "%s: VLQ truncated at chunk end" % what)
        b = data[pos]
        pos += 1
        value = (value << 7) | (b & 0x7F)
        if not (b & 0x80):
            nbytes = i + 1
            minimal = not (nbytes > 1 and data[start] == 0x80)
            return value, pos, nbytes, minimal
    raise TrackError("vlq-too-long", start, "%s: VLQ longer than 4 bytes" % what)


def encode_vlq(n):
    if not isinstance(n, int) or n < 0 or n > VLQ_MAX:
        raise ValueError("VLQ value out of range: %r" % (n,))
    out = [n & 0x7F]
    n >>= 7
    while n:
        out.append((n & 0x7F) | 0x80)
        n >>= 7
    return bytes(reversed(out))


# ---------------------------------------------------------------------------
# MTrk reader (input-classification §3)
# ---------------------------------------------------------------------------

def parse_mtrk(data):
    """Parse MTrk chunk data. Never raises.

    Returns dict(events=[...], error=None|{code,offset,message}, complete=bool).
    Events parsed before an error are kept (partial).
    """
    events = []
    pos = 0
    end = len(data)
    tick = 0
    running = None
    try:
        while True:
            if pos >= end:
                raise TrackError("missing-eot", pos, "chunk ended without end-of-track meta (FF 2F 00)")
            start = pos
            delta, pos, dlen, dmin = read_vlq(data, pos, end, "delta-time")
            tick += delta
            if pos >= end:
                raise TrackError("truncated-event", pos, "chunk ended after delta-time")
            b = data[pos]
            ev = {"offset": start, "delta": delta, "deltaLen": dlen, "deltaMinimal": dmin,
                  "tick": tick}
            if b < 0x80:
                if running is None:
                    raise TrackError("data-without-status", pos,
                                     "data byte 0x%02x with no running status" % b)
                status = running
                ev["running"] = True
            elif b < 0xF0:
                status = b
                running = b
                ev["running"] = False
                pos += 1
            elif b == 0xFF:
                pos += 1
                if pos >= end:
                    raise TrackError("truncated-meta", pos, "chunk ended inside meta event")
                mtype = data[pos]
                pos += 1
                ln, pos, llen, lmin = read_vlq(data, pos, end, "meta length")
                if ln > end - pos:
                    raise TrackError("meta-overflow", start, "meta length exceeds chunk remainder")
                mdata = bytes(data[pos:pos + ln])
                pos += ln
                running = None
                ev.update({"kind": "meta", "status": 0xFF, "metaType": mtype, "data": mdata,
                           "lenMinimal": lmin, "running": False})
                events.append(ev)
                if mtype == 0x2F:
                    if ln != 0:
                        raise TrackError("eot-nonzero-length", start, "end-of-track meta has length %d" % ln)
                    if pos != end:
                        raise TrackError("bytes-after-eot", pos,
                                         "%d byte(s) after end-of-track inside the chunk" % (end - pos))
                    return {"events": events, "error": None, "complete": True}
                continue
            elif b == 0xF0 or b == 0xF7:
                pos += 1
                ln, pos, llen, lmin = read_vlq(data, pos, end, "sysex length")
                if ln > end - pos:
                    raise TrackError("sysex-overflow", start, "sysex length exceeds chunk remainder")
                sdata = bytes(data[pos:pos + ln])
                pos += ln
                running = None
                ev.update({"kind": "sysex", "status": b, "data": sdata, "lenMinimal": lmin,
                           "running": False})
                events.append(ev)
                continue
            else:
                raise TrackError("invalid-status", pos,
                                 "status 0x%02x is not allowed inside an SMF track" % b)
            # channel event
            n = 1 if 0xC0 <= status <= 0xDF else 2
            if end - pos < n:
                raise TrackError("truncated-channel-data", pos, "chunk ended inside channel event data")
            d = bytes(data[pos:pos + n])
            for x in d:
                if x >= 0x80:
                    raise TrackError("bad-data-byte", pos,
                                     "channel data byte 0x%02x has bit 7 set" % x)
            pos += n
            ev.update({"kind": "channel", "status": status, "data": d})
            events.append(ev)
    except TrackError as e:
        return {"events": events, "error": {"code": e.code, "offset": e.offset, "message": e.message},
                "complete": False}


# ---------------------------------------------------------------------------
# Classification (input-classification §2)
# ---------------------------------------------------------------------------

def classify(buf):
    """Classify a whole file. Never raises. Returns a dict."""
    L = len(buf)
    res = {"inputClass": None, "reasons": [], "trailingHex": "", "trailingOffset": None,
           "header": None, "chunks": [], "unparsableTracks": []}

    def reject(code):
        res["inputClass"] = "reject"
        res["reasons"] = [code]
        return res

    if L < 8 or bytes(buf[0:4]) != b"MThd":
        return reject("no-header")
    hlen = be32(buf, 4)
    if hlen < 6:
        return reject("header-too-short")
    if 8 + hlen > L:
        return reject("chunk-overflow")
    fmt = be16(buf, 8)
    ntrks = be16(buf, 10)
    division = be16(buf, 12)
    res["header"] = {"hlen": hlen, "format": fmt, "ntrks": ntrks, "division": division,
                     "extensionHex": bytes(buf[14:8 + hlen]).hex()}
    if fmt == 0:
        return reject("format-0")
    if fmt == 2:
        return reject("format-2")
    if fmt >= 3:
        return reject("format-unknown")
    if division & 0x8000:
        return reject("smpte-division")
    if division == 0:
        return reject("zero-division")

    p = 8 + hlen
    while p < L:
        if L - p < 8:
            res["trailingOffset"] = p
            break
        cid = bytes(buf[p:p + 4])
        if not all(0x20 <= c <= 0x7E for c in cid):
            res["trailingOffset"] = p
            break
        clen = be32(buf, p + 4)
        if p + 8 + clen > L:
            return reject("chunk-overflow")
        ch = {"index": len(res["chunks"]), "id": cid.decode("ascii"), "offset": p, "length": clen,
              "isMTrk": cid == b"MTrk"}
        if ch["isMTrk"]:
            ch["parse"] = parse_mtrk(bytes(buf[p + 8:p + 8 + clen]))
        res["chunks"].append(ch)
        p += 8 + clen

    reasons = []
    if res["trailingOffset"] is not None:
        res["trailingHex"] = bytes(buf[res["trailingOffset"]:]).hex()
        reasons.append("trailing-bytes")
    n_mtrk = sum(1 for c in res["chunks"] if c["isMTrk"])
    if ntrks != n_mtrk:
        reasons.append("track-count-mismatch")
    bad = [c["index"] for c in res["chunks"] if c["isMTrk"] and not c["parse"]["complete"]]
    res["unparsableTracks"] = bad
    if bad:
        reasons.append("mtrk-unparsable")
    res["reasons"] = reasons
    res["inputClass"] = "preserve-only" if reasons else "accept"
    return res


# ---------------------------------------------------------------------------
# Track summaries (V3 and summary.tracks)
# ---------------------------------------------------------------------------

def summarize_events(events):
    channels = set()
    programs, tempos, tsigs, ksigs, names = [], [], [], [], []
    notes = 0
    for ev in events:
        if ev["kind"] == "channel":
            st = ev["status"] & 0xF0
            ch = (ev["status"] & 0x0F) + 1
            channels.add(ch)
            if st == 0xC0:
                programs.append({"tick": ev["tick"], "channel": ch, "program": ev["data"][0]})
            elif st == 0x90 and ev["data"][1] > 0:
                notes += 1
        elif ev["kind"] == "meta":
            t, d = ev["metaType"], ev["data"]
            if t == 0x51:
                e = {"tick": ev["tick"], "dataHex": d.hex()}
                if len(d) == 3:
                    e["usPerQuarter"] = (d[0] << 16) | (d[1] << 8) | d[2]
                tempos.append(e)
            elif t == 0x58:
                e = {"tick": ev["tick"], "dataHex": d.hex()}
                if len(d) == 4:
                    e.update({"numerator": d[0], "denominatorPow2": d[1], "clocksPerClick": d[2],
                              "thirtySecondsPerQuarter": d[3]})
                tsigs.append(e)
            elif t == 0x59:
                e = {"tick": ev["tick"], "dataHex": d.hex()}
                if len(d) == 2:
                    sf = d[0] - 256 if d[0] >= 128 else d[0]
                    e.update({"sf": sf, "mi": d[1]})
                ksigs.append(e)
            elif t == 0x03:
                names.append(d.hex())
    return {"eventCount": len(events), "noteCount": notes, "channels": sorted(channels),
            "programs": programs, "tempos": tempos, "timeSignatures": tsigs,
            "keySignatures": ksigs, "trackNamesHex": names}


V3_KEYS = ("channels", "programs", "keySignatures", "tempos", "timeSignatures", "noteCount")


def chunk_bytes(buf, ch):
    return bytes(buf[ch["offset"]:ch["offset"] + 8 + ch["length"]])


def build_summary(buf, cls, source_len, mode):
    tracks = []
    for ch in cls["chunks"]:
        in_source_region = mode != "add" or ch["offset"] < source_len
        if not ch["isMTrk"]:
            role = "alien"
        else:
            role = "source" if in_source_region else "added"
        entry = {"index": ch["index"], "role": role, "id": ch["id"], "offset": ch["offset"],
                 "length": ch["length"], "sha256": sha256_hex(chunk_bytes(buf, ch))}
        if ch["isMTrk"]:
            pr = ch["parse"]
            s = summarize_events(pr["events"])
            entry["parsed"] = pr["complete"]
            entry.update(s)
            entry["endTick"] = pr["events"][-1]["tick"] if pr["complete"] else None
            if not pr["complete"]:
                entry["parseError"] = pr["error"]
        else:
            entry.update({"parsed": False, "eventCount": None, "noteCount": None, "channels": [],
                          "programs": [], "tempos": [], "timeSignatures": [], "keySignatures": [],
                          "trackNamesHex": [], "endTick": None})
        tracks.append(entry)
    return tracks


# ---------------------------------------------------------------------------
# Expect file
# ---------------------------------------------------------------------------

def _is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def _hex_bytes(s, what):
    if not isinstance(s, str) or len(s) % 2 != 0:
        raise UsageError("expect: %s must be an even-length hex string" % what)
    try:
        return bytes.fromhex(s)
    except ValueError:
        raise UsageError("expect: %s is not valid hex" % what)


def load_expect(path, mode):
    with open(path, "rb") as f:
        raw = f.read()
    try:
        ex = json.loads(raw.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as e:
        raise UsageError("expect file is not valid JSON: %s" % e)
    if not isinstance(ex, dict):
        raise UsageError("expect: top level must be an object")
    if ex.get("kind") != "verify-expect" or ex.get("version") != 1:
        raise UsageError("expect: kind must be 'verify-expect' and version 1")
    if ex.get("inputClass") not in ("accept", "preserve-only", "reject"):
        raise UsageError("expect: inputClass must be accept|preserve-only|reject")
    reasons = ex.get("reasons", [])
    if not isinstance(reasons, list) or not all(isinstance(r, str) for r in reasons):
        raise UsageError("expect: reasons must be a list of strings")
    th = ex.get("trailingHex", "")
    _hex_bytes(th, "trailingHex")
    tracks = []
    if mode == "add":
        add = ex.get("add")
        if not isinstance(add, dict) or not isinstance(add.get("tracks"), list):
            raise UsageError("expect: mode add requires add.tracks (list)")
        for ti, t in enumerate(add["tracks"]):
            if not isinstance(t, dict):
                raise UsageError("expect: add.tracks[%d] must be an object" % ti)
            name = _hex_bytes(t.get("nameHex"), "add.tracks[%d].nameHex" % ti)
            ch = t.get("channel")
            if not _is_int(ch) or not 1 <= ch <= 16:
                raise UsageError("expect: add.tracks[%d].channel must be int 1..16" % ti)
            prog = t.get("program")
            if prog is not None and (not _is_int(prog) or not 0 <= prog <= 127):
                raise UsageError("expect: add.tracks[%d].program must be null or int 0..127" % ti)
            notes = t.get("notes")
            if not isinstance(notes, list):
                raise UsageError("expect: add.tracks[%d].notes must be a list" % ti)
            nl = []
            for ni, n in enumerate(notes):
                if not isinstance(n, dict):
                    raise UsageError("expect: note %d/%d must be an object" % (ti, ni))
                tk, du, pi, ve = n.get("tick"), n.get("dur"), n.get("pitch"), n.get("vel")
                if not all(_is_int(x) for x in (tk, du, pi, ve)):
                    raise UsageError("expect: note %d/%d fields must be integers" % (ti, ni))
                if tk < 0 or du < 1 or tk + du > VLQ_MAX or not 0 <= pi <= 127 or not 1 <= ve <= 127:
                    raise UsageError("expect: note %d/%d out of range" % (ti, ni))
                nl.append((tk, pi, du, ve))
            # same-pitch overlap is not a valid expectation (managed-track §2)
            by_pitch = {}
            for tk, pi, du, ve in nl:
                by_pitch.setdefault(pi, []).append((tk, tk + du))
            for pi, iv in by_pitch.items():
                iv.sort()
                for a, b in zip(iv, iv[1:]):
                    if b[0] < a[1]:
                        raise UsageError("expect: add.tracks[%d] has overlapping notes on pitch %d" % (ti, pi))
            tracks.append({"name": name, "nameHex": name.hex(), "channel": ch, "program": prog,
                           "notes": sorted(nl),
                           "acceptChannelShare": t.get("acceptChannelShare"),
                           "expectChannelShare": t.get("expectChannelShare")})
    return {"caseId": ex.get("caseId"), "inputClass": ex["inputClass"], "reasons": list(reasons),
            "trailingHex": th.lower(), "tracks": tracks, "k": len(tracks) if mode == "add" else 0}


# ---------------------------------------------------------------------------
# Canonical managed track (managed-track §1), built from the expect table
# ---------------------------------------------------------------------------

def build_canonical_track(t):
    n = t["channel"] - 1
    body = bytearray()
    body += b"\x00\xff\x03" + encode_vlq(len(t["name"])) + t["name"]
    if t["program"] is not None:
        body += bytes([0x00, 0xC0 | n, t["program"]])
    evs = []
    for tick, pitch, dur, vel in t["notes"]:
        evs.append((tick + dur, 0, pitch, bytes([0x80 | n, pitch, 0x40])))
        evs.append((tick, 1, pitch, bytes([0x90 | n, pitch, vel])))
    evs.sort(key=lambda e: (e[0], e[1], e[2]))
    cur = 0
    for tick, _, _, b in evs:
        body += encode_vlq(tick - cur) + b
        cur = tick
    body += b"\x00\xff\x2f\x00"
    return b"MTrk" + len(body).to_bytes(4, "big") + bytes(body)


# ---------------------------------------------------------------------------
# Checks
# ---------------------------------------------------------------------------

def mk_check(cid, result, reason=None, details=None, errors=None):
    return {"id": cid, "result": result, "reason": reason, "details": details or {},
            "errors": list(errors or [])[:MAX_LISTED_ERRORS]
            + (["... %d more" % (len(errors) - MAX_LISTED_ERRORS)] if errors and len(errors) > MAX_LISTED_ERRORS else [])}


class Ctx:
    pass


def check_v1(c):
    if c.mode == "reject":
        return mk_check("V1", "na", "出力なし（拒否）")
    if c.out is None:
        return mk_check("V1", "fail", "出力が存在しない", errors=["output file does not exist"])
    s, o = c.src, c.out
    errs = []
    sh = c.src_cls["header"]
    det = {}
    if sh is None:
        return mk_check("V1", "fail", "原本のヘッダが読めない", errors=["source header unreadable"])
    det["source"] = {"hlen": sh["hlen"], "format": sh["format"], "ntrks": sh["ntrks"],
                     "division": sh["division"], "extensionHex": sh["extensionHex"]}
    if len(o) < 8 or o[0:4] != b"MThd":
        return mk_check("V1", "fail", "出力が MThd で始まらない", det, ["output does not start with MThd"])
    ohlen = be32(o, 4)
    if ohlen != sh["hlen"]:
        errs.append("header length differs: source %d, output %d" % (sh["hlen"], ohlen))
    if len(o) < 8 + max(ohlen, 6):
        errs.append("output header truncated")
        return mk_check("V1", "fail", "ヘッダ不一致", det, errs)
    oh = {"hlen": ohlen, "format": be16(o, 8), "ntrks": be16(o, 10), "division": be16(o, 12),
          "extensionHex": bytes(o[14:8 + ohlen]).hex()}
    det["output"] = oh
    if oh["extensionHex"] != sh["extensionHex"]:
        errs.append("header extension differs")
    if oh["format"] != sh["format"]:
        errs.append("format differs: source %d, output %d" % (sh["format"], oh["format"]))
    if oh["division"] != sh["division"]:
        errs.append("division differs: source %d, output %d" % (sh["division"], oh["division"]))
    want = sh["ntrks"] + c.k
    det["expectedNtrks"] = want
    if want > 0xFFFF:
        errs.append("source ntrks + k (%d) does not fit in 16 bits" % want)
    if oh["ntrks"] != want:
        errs.append("ntrks: expected %d (source %d + %d), output %d" % (want, sh["ntrks"], c.k, oh["ntrks"]))
    return mk_check("V1", "fail" if errs else "pass", "ヘッダ不一致" if errs else None, det, errs)


def check_v2(c):
    if c.mode == "reject":
        return mk_check("V2", "na", "出力なし（拒否）")
    if c.out is None:
        return mk_check("V2", "fail", "出力が存在しない", errors=["output file does not exist"])
    errs = []
    rows = []
    for ch in c.src_cls["chunks"]:
        sb = chunk_bytes(c.src, ch)
        end = ch["offset"] + len(sb)
        ob = bytes(c.out[ch["offset"]:end]) if end <= len(c.out) else None
        match = ob == sb
        rows.append({"index": ch["index"], "id": ch["id"], "offset": ch["offset"], "length": ch["length"],
                     "sourceSha256": sha256_hex(sb), "outputSha256": sha256_hex(ob) if ob is not None else None,
                     "match": match})
        if not match:
            if ob is None:
                errs.append("chunk %d (%s @%d): missing in output (output too short)" % (ch["index"], ch["id"], ch["offset"]))
            else:
                diff = next(i for i in range(len(sb)) if sb[i] != ob[i])
                errs.append("chunk %d (%s @%d): differs at file offset %d" % (ch["index"], ch["id"], ch["offset"], ch["offset"] + diff))
    det = {"chunks": rows, "sourceChunkCount": len(c.src_cls["chunks"])}
    return mk_check("V2", "fail" if errs else "pass", "既存チャンク不一致" if errs else None, det, errs)


def check_v3(c):
    if c.mode == "reject":
        return mk_check("V3", "na", "出力なし（拒否）")
    if c.out is None:
        return mk_check("V3", "fail", "出力が存在しない", errors=["output file does not exist"])
    src_mtrks = [ch for ch in c.src_cls["chunks"] if ch["isMTrk"]]
    bad = [ch["index"] for ch in src_mtrks if not ch["parse"]["complete"]]
    if bad:
        return mk_check("V3", "na", "原本の MTrk が読み切れない（チャンク %s）" % bad,
                        {"unparsableSourceChunks": bad})
    out_by_index = {ch["index"]: ch for ch in c.out_cls["chunks"]}
    errs, rows = [], []
    for ch in src_mtrks:
        ss = summarize_events(ch["parse"]["events"])
        sv = {k: ss[k] for k in V3_KEYS}
        oc = out_by_index.get(ch["index"])
        if oc is None or not oc["isMTrk"] or oc["offset"] != ch["offset"]:
            errs.append("chunk %d: no corresponding MTrk in output at offset %d" % (ch["index"], ch["offset"]))
            rows.append({"index": ch["index"], "source": sv, "output": None, "match": False})
            continue
        if not oc["parse"]["complete"]:
            errs.append("chunk %d: output MTrk unparsable (%s)" % (ch["index"], oc["parse"]["error"]["code"]))
            rows.append({"index": ch["index"], "source": sv, "output": None, "match": False})
            continue
        os_ = summarize_events(oc["parse"]["events"])
        ov = {k: os_[k] for k in V3_KEYS}
        diffs = [k for k in V3_KEYS if sv[k] != ov[k]]
        for k in diffs:
            errs.append("chunk %d: %s differs" % (ch["index"], k))
        rows.append({"index": ch["index"], "source": sv, "output": ov, "match": not diffs})
    return mk_check("V3", "fail" if errs else "pass", "構造の要約が不一致" if errs else None,
                    {"tracks": rows}, errs)


def scan_appended(c):
    """Scan output bytes after the source length. Returns (chunks, errors)."""
    o = c.out
    p = len(c.src)
    found, errs = [], []
    if len(o) < len(c.src):
        return found, ["output (%d bytes) is shorter than source (%d bytes)" % (len(o), len(c.src))]
    while p < len(o):
        if len(o) - p < 8:
            errs.append("trailing bytes in appended region at offset %d: %s" % (p, bytes(o[p:]).hex()))
            break
        cid = bytes(o[p:p + 4])
        if cid != b"MTrk":
            errs.append("non-MTrk data in appended region at offset %d (id bytes %s)" % (p, cid.hex()))
            break
        clen = be32(o, p + 4)
        if p + 8 + clen > len(o):
            errs.append("appended MTrk at offset %d overflows the file" % p)
            break
        found.append({"offset": p, "length": clen, "data": bytes(o[p + 8:p + 8 + clen])})
        p += 8 + clen
    return found, errs


def canonical_violations(data, t, base):
    """Check one appended MTrk against managed-track §1. Returns list of errors."""
    errs = []
    pr = parse_mtrk(data)
    if not pr["complete"]:
        e = pr["error"]
        msg = "unparsable: %s at chunk-data offset %d (%s)" % (e["code"], e["offset"], e["message"])
        if e["code"] == "bytes-after-eot":
            msg += "; end-of-track is not the last event"
        if e["code"] == "missing-eot":
            msg += "; end-of-track missing"
        errs.append(msg)
    evs = pr["events"]
    n = t["channel"] - 1
    i = 0
    body = evs
    if pr["complete"]:
        body = evs[:-1]
    # 1) track name
    if not body or not (body[0]["kind"] == "meta" and body[0]["metaType"] == 0x03):
        errs.append("first event is not a track name meta (FF 03)")
    else:
        ev = body[0]
        if ev["deltaLen"] != 1 or ev["delta"] != 0:
            errs.append("track name not at delta 00")
        if not ev["lenMinimal"]:
            errs.append("track name length is a non-minimal VLQ")
        if ev["data"] != t["name"]:
            errs.append("track name mismatch: expected %s, found %s" % (t["name"].hex(), ev["data"].hex()))
        i = 1
    # 2) program change
    if t["program"] is not None:
        if i < len(body) and body[i]["kind"] == "channel" and (body[i]["status"] & 0xF0) == 0xC0:
            ev = body[i]
            if ev["running"]:
                errs.append("program change uses running status")
            if ev["deltaLen"] != 1 or ev["delta"] != 0:
                errs.append("program change not at delta 00")
            if (ev["status"] & 0x0F) != n:
                errs.append("program change on wrong channel %d (expected %d)" % ((ev["status"] & 0x0F) + 1, t["channel"]))
            if ev["data"][0] != t["program"]:
                errs.append("program mismatch: expected %d, found %d" % (t["program"], ev["data"][0]))
            i += 1
        else:
            errs.append("program change expected (%d) but missing right after track name" % t["program"])
    # 3) notes
    prev = None
    for ev in body[i:]:
        where = "event @%d (tick %d)" % (base + 8 + ev["offset"], ev["tick"])
        if not ev["deltaMinimal"]:
            errs.append("%s: non-minimal delta-time" % where)
        if ev["kind"] == "meta":
            errs.append("%s: unexpected meta FF %02x" % (where, ev["metaType"]))
            continue
        if ev["kind"] == "sysex":
            errs.append("%s: unexpected sysex %02x" % (where, ev["status"]))
            continue
        if ev["running"]:
            errs.append("%s: running status used" % where)
        st, ch = ev["status"] & 0xF0, ev["status"] & 0x0F
        if ch != n:
            errs.append("%s: wrong channel %d (expected %d)" % (where, ch + 1, t["channel"]))
        if st == 0x80:
            if ev["data"][1] != 0x40:
                errs.append("%s: note-off release velocity 0x%02x (expected 0x40)" % (where, ev["data"][1]))
            key = (ev["tick"], 0, ev["data"][0])
        elif st == 0x90:
            if ev["data"][1] == 0:
                errs.append("%s: note-on velocity 0 used as note-off (canonical form is 8n kk 40)" % where)
            key = (ev["tick"], 1, ev["data"][0])
        else:
            if st == 0xC0:
                if t["program"] is None:
                    errs.append("%s: program change present when not expected" % where)
                else:
                    errs.append("%s: extra/misplaced program change" % where)
            else:
                errs.append("%s: unexpected channel event status 0x%02x" % (where, ev["status"]))
            continue
        if prev is not None and not key > prev:
            errs.append("%s: non-canonical order (tick, off-before-on, ascending pitch)" % where)
        prev = key
    # 4) end of track
    if pr["complete"]:
        eot = evs[-1]
        if eot["deltaLen"] != 1 or eot["delta"] != 0:
            errs.append("end-of-track not at the tick of the last event (delta %d, %d byte(s))"
                        % (eot["delta"], eot["deltaLen"]))
    return errs


def channel_share(c, channel):
    idx = []
    for ch in c.src_cls["chunks"]:
        if not ch["isMTrk"]:
            continue
        for ev in ch["parse"]["events"]:
            if ev["kind"] == "channel" and (ev["status"] & 0x0F) == channel - 1:
                idx.append(ch["index"])
                break
    return idx


def check_v4(c):
    if c.mode != "add":
        return mk_check("V4", "na", "追加なし" if c.mode == "no-edit" else "出力なし（拒否）")
    # channel sharing warnings (independent of the output)
    for ti, t in enumerate(c.expect["tracks"]):
        shared = channel_share(c, t["channel"])
        if shared:
            c.warnings.append({"code": "W-CHANNEL-SHARED", "channel": t["channel"],
                               "sharedWithTracks": shared, "addedTrack": ti, "message": SHARE_MESSAGE})
        es = t.get("expectChannelShare")
        if isinstance(es, bool) and es != bool(shared):
            c.warnings.append({"code": "W-CHANNEL-SHARE-EXPECTATION", "channel": t["channel"],
                               "addedTrack": ti, "expectChannelShare": es, "actualShared": bool(shared),
                               "message": "期待値ファイルの expectChannelShare と実際の共用の有無が異なる"})
    if c.out is None:
        return mk_check("V4", "fail", "出力が存在しない", errors=["output file does not exist"])
    found, errs = scan_appended(c)
    det = {"expectedTracks": c.k, "foundTracks": len(found),
           "appended": [{"offset": f["offset"], "length": f["length"]} for f in found]}
    if len(found) != c.k:
        errs.append("appended MTrk count %d, expected %d" % (len(found), c.k))
    for i, f in enumerate(found):
        if i >= c.k:
            errs.append("extra appended track #%d at offset %d" % (i, f["offset"]))
            continue
        for e in canonical_violations(f["data"], c.expect["tracks"][i], f["offset"]):
            errs.append("added track %d: %s" % (i, e))
    return mk_check("V4", "fail" if errs else "pass", "追加トラックが正規形でない" if errs else None, det, errs)


def pair_notes(events):
    """FIFO per (channel, pitch). Returns (notes[(tick,pitch,dur,vel,ch)], errors)."""
    pending = {}
    notes, errs = [], []
    for ev in events:
        if ev["kind"] != "channel":
            continue
        st, ch = ev["status"] & 0xF0, (ev["status"] & 0x0F) + 1
        if st == 0x90 and ev["data"][1] > 0:
            pending.setdefault((ch, ev["data"][0]), []).append((ev["tick"], ev["data"][1]))
        elif st == 0x80 or (st == 0x90 and ev["data"][1] == 0):
            q = pending.get((ch, ev["data"][0]))
            if not q:
                errs.append("unmatched note-off: ch %d pitch %d tick %d" % (ch, ev["data"][0], ev["tick"]))
                continue
            on_tick, vel = q.pop(0)
            notes.append((on_tick, ev["data"][0], ev["tick"] - on_tick, vel, ch))
    for (ch, pitch), q in sorted(pending.items()):
        for on_tick, vel in q:
            errs.append("unmatched note-on: ch %d pitch %d tick %d" % (ch, pitch, on_tick))
    return notes, errs


def check_v5(c):
    if c.mode != "add":
        return mk_check("V5", "na", "追加なし" if c.mode == "no-edit" else "出力なし（拒否）")
    if c.out is None:
        return mk_check("V5", "fail", "出力が存在しない", errors=["output file does not exist"])
    found, _ = scan_appended(c)
    errs, rows = [], []
    for i in range(max(c.k, len(found))):
        if i >= len(found):
            errs.append("added track %d missing (expected %d notes)" % (i, len(c.expect["tracks"][i]["notes"])))
            continue
        pr = parse_mtrk(found[i]["data"])
        if not pr["complete"]:
            errs.append("added track %d unparsable: %s" % (i, pr["error"]["code"]))
        notes, perrs = pair_notes(pr["events"])
        errs.extend("added track %d: %s" % (i, e) for e in perrs)
        if i >= c.k:
            errs.append("unexpected added track %d with %d note(s)" % (i, len(notes)))
            continue
        t = c.expect["tracks"][i]
        for n in notes:
            if n[4] != t["channel"]:
                errs.append("added track %d: note pitch %d tick %d on channel %d (expected %d)"
                            % (i, n[1], n[0], n[4], t["channel"]))
        actual = sorted((tk, pi, du, ve) for tk, pi, du, ve, _ in notes)
        expected = list(t["notes"])
        ca, ce = Counter(actual), Counter(expected)
        missing = sorted((ce - ca).elements())
        extra = sorted((ca - ce).elements())
        for m in missing:
            errs.append("added track %d: missing note tick=%d pitch=%d dur=%d vel=%d" % ((i,) + m))
        for m in extra:
            errs.append("added track %d: extra/mismatched note tick=%d pitch=%d dur=%d vel=%d" % ((i,) + m))
        rows.append({"track": i, "expectedNotes": len(expected), "actualNotes": len(actual),
                     "missing": len(missing), "extra": len(extra)})
    return mk_check("V5", "fail" if errs else "pass", "ノートが期待表と不一致" if errs else None,
                    {"tracks": rows}, errs)


def check_v6(c):
    errs = []
    sc = c.src_cls
    ex = c.expect
    det = {"source": {"inputClass": sc["inputClass"], "reasons": sc["reasons"], "trailingHex": sc["trailingHex"]},
           "expected": {"inputClass": ex["inputClass"], "reasons": ex["reasons"], "trailingHex": ex["trailingHex"]}}
    if sc["inputClass"] != ex["inputClass"]:
        errs.append("source class %s, expected %s" % (sc["inputClass"], ex["inputClass"]))
    miss = [r for r in ex["reasons"] if r not in sc["reasons"]]
    if miss:
        errs.append("expected reason code(s) not found in source: %s" % miss)
    if sc["trailingHex"] != ex["trailingHex"]:
        errs.append("source trailing bytes %r, expected %r" % (sc["trailingHex"], ex["trailingHex"]))
    if sc["unparsableTracks"]:
        det["source"]["parseErrors"] = [{"chunk": ch["index"], **ch["parse"]["error"]}
                                        for ch in sc["chunks"] if ch["isMTrk"] and not ch["parse"]["complete"]]
    det["outputExists"] = c.out_exists
    if c.mode == "reject":
        if c.out_exists:
            errs.append("output exists although rejection was expected")
    else:
        if c.out is None:
            errs.append("output file does not exist")
        else:
            oc = c.out_cls
            det["output"] = {"inputClass": oc["inputClass"], "reasons": oc["reasons"], "trailingHex": oc["trailingHex"]}
            if c.mode == "add":
                if sc["inputClass"] != "accept":
                    errs.append("add mode requires an accept source (source is %s)" % sc["inputClass"])
                if oc["inputClass"] != "accept":
                    errs.append("output class %s %s, expected accept" % (oc["inputClass"], oc["reasons"]))
                if oc["trailingHex"]:
                    errs.append("output has trailing bytes: %s" % oc["trailingHex"])
            else:
                if sc["inputClass"] == "reject":
                    errs.append("no-edit mode on a reject source")
                if oc["inputClass"] != sc["inputClass"]:
                    errs.append("output class %s, source class %s" % (oc["inputClass"], sc["inputClass"]))
                if oc["reasons"] != sc["reasons"]:
                    errs.append("output reasons %s, source reasons %s" % (oc["reasons"], sc["reasons"]))
                if oc["trailingHex"] != sc["trailingHex"]:
                    errs.append("output trailing bytes %r, source %r" % (oc["trailingHex"], sc["trailingHex"]))
    return mk_check("V6", "fail" if errs else "pass", "分類・余りバイトが期待と不一致" if errs else None, det, errs)


def check_v7(c):
    if c.mode == "reject":
        return mk_check("V7", "na", "出力なし（拒否）")
    if c.out is None:
        return mk_check("V7", "fail", "出力が存在しない", errors=["output file does not exist"])
    if c.mode == "no-edit":
        expected = c.src
    else:
        if len(c.src) < 12:
            return mk_check("V7", "fail", "原本が短すぎて宣言トラック数を書き換えられない",
                            errors=["source shorter than 12 bytes"])
        nt = be16(c.src, 10) + c.k
        if nt > 0xFFFF:
            return mk_check("V7", "fail", "宣言トラック数が 16 ビットを超える", errors=["ntrks overflow"])
        expected = (bytes(c.src[:10]) + nt.to_bytes(2, "big") + bytes(c.src[12:])
                    + b"".join(build_canonical_track(t) for t in c.expect["tracks"]))
    o = c.out
    first = None
    for i in range(min(len(o), len(expected))):
        if o[i] != expected[i]:
            first = i
            break
    if first is None and len(o) != len(expected):
        first = min(len(o), len(expected))
    det = {"expectedSize": len(expected), "outputSize": len(o), "expectedSha256": sha256_hex(expected),
           "outputSha256": sha256_hex(o), "firstMismatchOffset": first}
    if first is not None:
        det["expectedHexAtMismatch"] = bytes(expected[first:first + 16]).hex()
        det["outputHexAtMismatch"] = bytes(o[first:first + 16]).hex()
        return mk_check("V7", "fail", "期待バイト列と不一致", det,
                        ["first mismatch at byte offset %d" % first])
    return mk_check("V7", "pass", None, det)


def required_checks(c):
    if c.mode == "add":
        return set(CHECK_IDS)
    if c.mode == "reject":
        return {"V6"}
    req = {"V1", "V2", "V6", "V7"}
    if c.src_cls["inputClass"] == "accept" or not c.src_cls["unparsableTracks"]:
        req.add("V3")
    return req


# ---------------------------------------------------------------------------
# Meta-event edit exception (K-2; spec/verify-report.md §6)
#
# Only when an explicit edit intent (--meta-edits) is given. The intent lists, relative to the
# ORIGINAL source, what the user asked for: value changes of tempo (FF 51 03), time signature
# (FF 58 04: numerator/denominator only, cc bb kept) and key signature (FF 59 02: sf only, mi kept),
# and add / delete / move of tempo and time-signature events. The verifier builds its own
# reference "edited original" from the original bytes and the intent (it never takes the output
# or anything produced by packages/core as the expectation), then runs V1..V7 against that
# reference, and adds check VM which independently confirms that the output's source part differs
# from the original ONLY as the intent allows. The traditional V2/V3/V7 against the untouched
# original are also reported (they are expected to fail where edits exist).
# ---------------------------------------------------------------------------

META_LEN = {0x51: 3, 0x58: 4, 0x59: 2}
META_CANON = {0x51: b"\xff\x51\x03", 0x58: b"\xff\x58\x04", 0x59: b"\xff\x59\x02"}
TS_DENOMS = (1, 2, 4, 8, 16, 32, 64)
TS_AUX_DEFAULT = (24, 8)
ADD_TRACK = 0          # added events go to the first MTrk (tempo-map convention for format 1)
INTENT_OPS = ("setTempo", "setTimeSig", "setKeySig", "moveMeta", "deleteMeta", "addTempo", "addTimeSig")


def event_spans(data, events):
    """Raw (deltaBytes, bodyBytes) for each parsed event of an MTrk data block."""
    out = []
    for i, ev in enumerate(events):
        end = events[i + 1]["offset"] if i + 1 < len(events) else len(data)
        raw = bytes(data[ev["offset"]:end])
        out.append((raw[:ev["deltaLen"]], raw[ev["deltaLen"]:]))
    return out


def _int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def load_intent(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            doc = json.load(f)
    except (OSError, ValueError) as e:
        raise UsageError("meta-edit intent unreadable: %s" % e)
    if not isinstance(doc, dict) or doc.get("kind") != "meta-edit-intent" or doc.get("version") != 1 \
            or not isinstance(doc.get("edits"), list):
        raise UsageError("meta-edit intent: kind=meta-edit-intent, version=1, edits=[...] required")
    for i, e in enumerate(doc["edits"]):
        if not isinstance(e, dict) or e.get("op") not in INTENT_OPS:
            raise UsageError("meta-edit intent: edits[%d].op must be one of %s" % (i, ",".join(INTENT_OPS)))
    return doc["edits"]


def _orig_target(src_cls, e, i):
    """Locate the original event (track index = MTrk ordinal, order = event index) named by an intent entry."""
    if not (_int(e.get("track")) and _int(e.get("order")) and _int(e.get("tick"))):
        raise UsageError("meta-edit intent: edits[%d] needs integer track, order, tick (original position)" % i)
    mtrks = [ch for ch in src_cls["chunks"] if ch["isMTrk"]]
    if not (0 <= e["track"] < len(mtrks)):
        raise UsageError("meta-edit intent: edits[%d] track %d not in source" % (i, e["track"]))
    ch = mtrks[e["track"]]
    evs = ch["parse"]["events"]
    if not ch["parse"]["complete"] or not (0 <= e["order"] < len(evs)):
        raise UsageError("meta-edit intent: edits[%d] event %d.%d not in source" % (i, e["track"], e["order"]))
    ev = evs[e["order"]]
    if ev["tick"] != e["tick"]:
        raise UsageError("meta-edit intent: edits[%d] tick %d != source tick %d" % (i, e["tick"], ev["tick"]))
    return ch, ev


def _twin(src_cls, ch, ev):
    for c2 in src_cls["chunks"]:
        if not c2["isMTrk"]:
            continue
        for j, x in enumerate(c2["parse"]["events"]):
            if x["kind"] == "meta" and x["metaType"] == ev["metaType"] and x["tick"] == ev["tick"] \
                    and not (c2["index"] == ch["index"] and x is ev):
                return True
    return False


def build_reference(src, src_cls, intent):
    """Build the reference edited original from the original bytes and the intent (independent of the core).

    Returns (bytes, info). Raises UsageError if the intent does not fit the original (e.g. the named
    event is not an editable tempo/time-signature/key-signature event, or values are out of range).
    """
    if src_cls["inputClass"] != "accept":
        raise UsageError("meta-edit intent: source must be accept (got %s)" % src_cls["inputClass"])
    mtrks = [ch for ch in src_cls["chunks"] if ch["isMTrk"]]
    per = {}      # (track, order) -> {"data": bytes|None, "tick": int|None, "deleted": bool}
    adds = []     # (tick, metaType, data or None for timesig aux to fill)
    for i, e in enumerate(intent):
        op = e["op"]
        if op in ("addTempo", "addTimeSig"):
            if not (_int(e.get("toTick")) and e["toTick"] >= 0):
                raise UsageError("meta-edit intent: edits[%d] toTick must be a non-negative integer" % i)
            if op == "addTempo":
                us = e.get("usPerQuarter")
                if not (_int(us) and 1 <= us <= 0xFFFFFF):
                    raise UsageError("meta-edit intent: edits[%d] usPerQuarter out of range" % i)
                adds.append([e["toTick"], 0x51, us.to_bytes(3, "big")])
            else:
                n, d = e.get("numerator"), e.get("denominator")
                if not (_int(n) and 1 <= n <= 255 and d in TS_DENOMS):
                    raise UsageError("meta-edit intent: edits[%d] time signature out of range" % i)
                adds.append([e["toTick"], 0x58, (n, d.bit_length() - 1)])
            continue
        ch, ev = _orig_target(src_cls, e, i)
        mt = ev["metaType"] if ev["kind"] == "meta" else None
        want = {"setTempo": 0x51, "setTimeSig": 0x58, "setKeySig": 0x59}.get(op)
        if mt not in META_LEN or len(ev["data"]) != META_LEN[mt] or (want is not None and mt != want):
            raise UsageError("meta-edit intent: edits[%d] target is not an editable %s event" % (i, op))
        if op in ("moveMeta", "deleteMeta") and mt == 0x59:
            raise UsageError("meta-edit intent: edits[%d] key signatures can only change value" % i)
        if _twin(src_cls, ch, ev):
            raise UsageError("meta-edit intent: edits[%d] target has a same-tick twin (not editable)" % i)
        st = per.setdefault((e["track"], e["order"]), {"data": None, "tick": None, "deleted": False, "ev": ev, "ch": ch})
        cur = st["data"] if st["data"] is not None else bytes(ev["data"])
        if op == "setTempo":
            us = e.get("usPerQuarter")
            orig = int.from_bytes(ev["data"], "big")
            if not (_int(us) and (us == orig or 1 <= us <= 0xFFFFFF)):
                raise UsageError("meta-edit intent: edits[%d] usPerQuarter out of range" % i)
            st["data"] = us.to_bytes(3, "big")
        elif op == "setTimeSig":
            n, d = e.get("numerator"), e.get("denominator")
            same_as_orig = _int(n) and _int(d) and d > 0 and (d & (d - 1)) == 0 and n == ev["data"][0] and d.bit_length() - 1 == ev["data"][1]
            if not same_as_orig and not (_int(n) and 1 <= n <= 255 and d in TS_DENOMS):
                raise UsageError("meta-edit intent: edits[%d] time signature out of range" % i)
            st["data"] = bytes([n, d.bit_length() - 1, cur[2], cur[3]])
        elif op == "setKeySig":
            sf = e.get("sharpsFlats")
            osf = ev["data"][0] - 256 if ev["data"][0] >= 128 else ev["data"][0]
            if not (_int(sf) and (sf == osf or -7 <= sf <= 7)):
                raise UsageError("meta-edit intent: edits[%d] sharpsFlats out of range" % i)
            st["data"] = bytes([sf & 0xFF, cur[1]])
        elif op == "moveMeta":
            if not (_int(e.get("toTick")) and e["toTick"] >= 0):
                raise UsageError("meta-edit intent: edits[%d] toTick must be a non-negative integer" % i)
            st["tick"] = e["toTick"]
        else:
            st["deleted"] = True
    # time-signature aux bytes for added events: the time signature in effect at that tick in the
    # edited state (latest tick <= t, then track, then order); default 24, 8 (spec/core-io-contract §2.2)
    eff = []
    for ti, ch in enumerate(mtrks):
        for oi, ev in enumerate(ch["parse"]["events"]):
            if ev["kind"] == "meta" and ev["metaType"] == 0x58 and len(ev["data"]) == 4:
                st = per.get((ti, oi))
                if st and st["deleted"]:
                    continue
                tk = st["tick"] if st and st["tick"] is not None else ev["tick"]
                dd = st["data"] if st and st["data"] is not None else bytes(ev["data"])
                eff.append((tk, ti, oi, dd))
    for a in adds:
        if a[1] == 0x58:
            n, dp = a[2]
            prev = [x for x in eff if x[0] <= a[0]]
            cc, bb = (max(prev, key=lambda x: (x[0], x[1], x[2]))[3][2:4] if prev else TS_AUX_DEFAULT)
            a[2] = bytes([n, dp, cc, bb])
    # rebuild each affected MTrk
    struct_tracks = {t for (t, _o), st in per.items() if st["deleted"] or st["tick"] is not None}
    if adds:
        struct_tracks.add(ADD_TRACK)
    value_tracks = {t for (t, _o) in per.keys()}
    out = bytearray(src[:8 + src_cls["header"]["hlen"]])
    rebuilt = {}
    for chx in src_cls["chunks"]:
        raw = bytes(src[chx["offset"]:chx["offset"] + 8 + chx["length"]])
        if not chx["isMTrk"]:
            out += raw
            continue
        ti = mtrks.index(chx)
        if ti not in value_tracks and ti not in struct_tracks:
            out += raw
            continue
        data = raw[8:]
        evs = chx["parse"]["events"]
        spans = event_spans(data, evs)
        fixed, floating = [], []
        for oi, ev in enumerate(evs):
            st = per.get((ti, oi))
            dl, body = spans[oi]
            if st and st["deleted"]:
                continue
            if st and st["data"] is not None:
                body = body[:len(body) - len(ev["data"])] + st["data"]
            if st and st["tick"] is not None and st["tick"] != ev["tick"]:
                floating.append({"tick": st["tick"], "mt": ev["metaType"], "body": body, "ev": None, "dl": None})
            else:
                fixed.append({"tick": ev["tick"], "body": body, "ev": ev, "dl": dl})
        if ti == ADD_TRACK:
            for tk, mt, dd in adds:
                floating.append({"tick": tk, "mt": mt, "body": META_CANON[mt] + dd, "ev": None, "dl": None})
        floating.sort(key=lambda x: (x["tick"], x["mt"], x["body"]))
        eot = fixed[-1]
        if not (eot["ev"]["kind"] == "meta" and eot["ev"]["metaType"] == 0x2F):
            raise UsageError("meta-edit intent: track %d has no end-of-track" % ti)
        seq, fi = [], 0
        for f in fixed:
            while fi < len(floating) and (floating[fi]["tick"] < f["tick"] or f is eot):
                if floating[fi]["tick"] > eot["tick"]:
                    raise UsageError("meta-edit intent: an event would be placed after the end of track %d" % ti)
                seq.append(floating[fi])
                fi += 1
            seq.append(f)
        body = bytearray()
        prev = 0
        for k, x in enumerate(seq):
            if x["ev"] is None and k + 1 < len(seq) and seq[k + 1]["ev"] is not None and seq[k + 1]["ev"].get("running"):
                raise UsageError("meta-edit intent: an event would be placed before a running-status event in track %d" % ti)
            delta = x["tick"] - prev
            if x["ev"] is not None and x["ev"]["delta"] == delta:
                body += x["dl"]
            else:
                body += encode_vlq(delta)
            body += x["body"]
            prev = x["tick"]
        out += b"MTrk" + len(body).to_bytes(4, "big") + bytes(body)
        rebuilt[chx["index"]] = {"track": ti, "structural": ti in struct_tracks}
    if src_cls["trailingOffset"] is not None:
        out += bytes(src[src_cls["trailingOffset"]:])
    info = {"editedChunks": sorted(rebuilt), "structuralTracks": sorted(struct_tracks),
            "valueEdits": sum(1 for st in per.values() if st["data"] is not None and not st["deleted"]),
            "moves": sum(1 for st in per.values() if st["tick"] is not None and not st["deleted"]),
            "deletes": sum(1 for st in per.values() if st["deleted"]), "adds": len(adds),
            "per": per, "adds_list": adds}
    return bytes(out), info


def check_vm(c):
    """VM: the output's source part differs from the ORIGINAL only as the intent allows (independent of V1..V7)."""
    if c.out is None:
        return mk_check("VM", "fail", "出力が存在しない", errors=["output file does not exist"])
    errs, rows = [], []
    o_by = {ch["index"]: ch for ch in c.out_cls["chunks"]}
    hl = c.orig_cls["header"]["hlen"]
    for i in range(8 + hl):
        if i in (10, 11):
            continue
        if i >= len(c.out) or c.out[i] != c.orig[i]:
            errs.append("header byte %d differs from the original" % i)
            break
    mtrks = [ch for ch in c.orig_cls["chunks"] if ch["isMTrk"]]
    for ch in c.orig_cls["chunks"]:
        oc = o_by.get(ch["index"])
        sb = chunk_bytes(c.orig, ch)
        if oc is None or oc["id"] != ch["id"]:
            errs.append("chunk %d: missing or different id in output" % ch["index"])
            continue
        ob = chunk_bytes(c.out, oc)
        edited = ch["index"] in c.meta_info["editedChunks"]
        if not edited:
            if ob != sb:
                errs.append("chunk %d (%s): not an edit target but differs from the original" % (ch["index"], ch["id"]))
            rows.append({"index": ch["index"], "edited": False, "match": ob == sb})
            continue
        ti = mtrks.index(ch)
        structural = ti in c.meta_info["structuralTracks"]
        if not oc["parse"]["complete"]:
            errs.append("chunk %d: output MTrk unparsable" % ch["index"])
            continue
        se, oe = ch["parse"]["events"], oc["parse"]["events"]
        sspan, ospan = event_spans(sb[8:], se), event_spans(ob[8:], oe)
        per = {o: st for (t, o), st in c.meta_info["per"].items() if t == ti}
        # expected non-target events (tick, raw body) in original order; targets: value-changed stay in place
        fixed, floating = [], []
        for oi, ev in enumerate(se):
            st = per.get(oi)
            body = sspan[oi][1]
            if st and st["deleted"]:
                continue
            if st and st["data"] is not None:
                body = body[:len(body) - len(ev["data"])] + st["data"]
            if st and st["tick"] is not None and st["tick"] != ev["tick"]:
                floating.append([st["tick"], body, False])
            else:
                fixed.append((ev["tick"], body, oi))
        if ti == ADD_TRACK:
            for tk, mt, dd in c.meta_info["adds_list"]:
                floating.append([tk, META_CANON[mt] + dd, False])
        fi, unexpected = 0, []
        for k, ev in enumerate(oe):
            body = ospan[k][1]
            if fi < len(fixed) and fixed[fi][0] == ev["tick"] and fixed[fi][1] == body:
                sev = se[fixed[fi][2]]
                if not structural and (ev["offset"] != sev["offset"] or ospan[k][0] != sspan[fixed[fi][2]][0]):
                    errs.append("chunk %d: event %d position/delta changed in a value-only edit" % (ch["index"], fixed[fi][2]))
                if ev["delta"] == sev["delta"] and ospan[k][0] != sspan[fixed[fi][2]][0]:
                    errs.append("chunk %d: event %d delta re-encoded although its value did not change" % (ch["index"], fixed[fi][2]))
                if ev["delta"] != sev["delta"] and not ev["deltaMinimal"]:
                    errs.append("chunk %d: event %d delta changed but is not minimally encoded" % (ch["index"], fixed[fi][2]))
                fi += 1
                continue
            fl = next((x for x in floating if not x[2] and x[0] == ev["tick"] and x[1] == body), None)
            if fl is not None:
                fl[2] = True
                if not ev["deltaMinimal"]:
                    errs.append("chunk %d: re-encoded delta before a moved/added event is not minimal" % ch["index"])
                continue
            unexpected.append({"tick": ev["tick"], "bodyHex": body.hex()[:32]})
        if unexpected:
            errs.append("chunk %d: %d event(s) not allowed by the intent (first: tick %d %s)" % (ch["index"], len(unexpected), unexpected[0]["tick"], unexpected[0]["bodyHex"]))
        if fi != len(fixed):
            errs.append("chunk %d: non-target event(s) missing or reordered (%d/%d matched)" % (ch["index"], fi, len(fixed)))
        lost = [x for x in floating if not x[2]]
        if lost:
            errs.append("chunk %d: %d moved/added event(s) missing" % (ch["index"], len(lost)))
        if not oe or oe[-1].get("metaType") != 0x2F or oe[-1]["tick"] != se[-1]["tick"]:
            errs.append("chunk %d: end-of-track missing or its tick changed" % ch["index"])
        if not structural and len(ob) != len(sb):
            errs.append("chunk %d: length changed in a value-only edit" % ch["index"])
        rows.append({"index": ch["index"], "edited": True, "structural": structural, "sourceSha256": sha256_hex(sb),
                     "outputSha256": sha256_hex(ob), "sourceLength": ch["length"], "outputLength": oc["length"],
                     "sourceEvents": len(se), "outputEvents": len(oe)})
    det = {"chunks": rows, "intent": {k: c.meta_info[k] for k in ("valueEdits", "moves", "deletes", "adds")},
           "editedChunks": c.meta_info["editedChunks"], "structuralTracks": c.meta_info["structuralTracks"]}
    return mk_check("VM", "fail" if errs else "pass", "編集の意図で許されない差がある" if errs else None, det, errs)


# ---------------------------------------------------------------------------
# Reports
# ---------------------------------------------------------------------------

def now_iso():
    return datetime.datetime.now(JST).replace(microsecond=0).isoformat()


def write_new(path, text):
    with open(path, "x", encoding="utf-8", newline="\n") as f:
        f.write(text)


def render_md(rep):
    L = ["# 検証報告（%s）" % rep.get("toolVersion"), "",
         "- 日時: %s" % rep.get("at"), "- モード: %s" % rep.get("mode"),
         "- 判定: **%s**" % rep.get("verdict")]
    s = rep.get("source") or {}
    o = rep.get("output") or {}
    e = rep.get("expected") or {}
    L.append("- 原本: %s（%s バイト、sha256 %s、分類 %s %s、余り '%s'）" % (
        s.get("name"), s.get("size"), s.get("sha256"), s.get("inputClass"), s.get("reasons"), s.get("trailingHex")))
    L.append("- 出力: %s（存在 %s、%s バイト、sha256 %s、改訂 %s/%s、注記 %s）" % (
        o.get("name"), o.get("exists"), o.get("size"), o.get("sha256"), o.get("exportRevision"),
        o.get("persistedRevision"), o.get("revisionNote")))
    L.append("- 期待: case %s、分類 %s、理由 %s、追加 %s" % (
        e.get("caseId"), e.get("inputClass"), e.get("reasons"), e.get("addedTracks")))
    if rep.get("error"):
        L.append("- エラー: %s" % rep["error"].get("message"))
    L += ["", "| 検査 | 結果 | 理由 | 誤り（先頭） |", "|---|---|---|---|"]
    for ch in rep.get("checks", []):
        err = "; ".join(ch["errors"][:3]).replace("|", "/")
        L.append("| %s | %s | %s | %s |" % (ch["id"], ch["result"], ch["reason"] or "", err))
    if rep.get("warnings"):
        L += ["", "## 警告"]
        for w in rep["warnings"]:
            L.append("- %s ch %s: %s" % (w.get("code"), w.get("channel"), w.get("message")))
    L += ["", "## チャンク", "", "| # | 役割 | ID | 位置 | 長さ | 読了 | イベント | ノート | sha256 |",
          "|---|---|---|---|---|---|---|---|---|"]
    for t in (rep.get("summary") or {}).get("tracks", []):
        L.append("| %s | %s | %s | %s | %s | %s | %s | %s | %s |" % (
            t["index"], t["role"], t["id"], t["offset"], t["length"], t["parsed"], t["eventCount"],
            t["noteCount"], t["sha256"]))
    return "\n".join(L) + "\n"


def file_info(path):
    with open(path, "rb") as f:
        return f.read()


def parse_args(argv):
    ap = argparse.ArgumentParser(prog="verify_smf", description="Independent SMF verifier (S0-1)")
    ap.add_argument("--mode", required=True, choices=["add", "no-edit", "reject"])
    ap.add_argument("--source", required=True)
    ap.add_argument("--expect", required=True)
    ap.add_argument("--output", required=True)
    ap.add_argument("--report", required=True)
    ap.add_argument("--report-md")
    ap.add_argument("--export-revision", type=int)
    ap.add_argument("--persisted-revision", type=int)
    ap.add_argument("--output-name")
    ap.add_argument("--meta-edits", help="meta-edit intent JSON (spec/verify-report.md §6); enables the VM exception check")
    return ap.parse_args(argv)


def new_report(mode):
    return {"kind": "verify-report", "toolVersion": TOOL_VERSION, "at": now_iso(), "mode": mode,
            "source": None, "output": None, "expected": None, "checks": [], "warnings": [],
            "summary": {"tracks": []}, "verdict": "error"}


def run(args, rep):
    c = Ctx()
    c.mode = args.mode
    c.warnings = rep["warnings"]
    c.rep = rep
    out_name = args.output_name or os.path.basename(args.output)
    rep["output"] = {"name": out_name, "exists": None, "sha256": None, "size": None,
                     "exportRevision": args.export_revision, "persistedRevision": args.persisted_revision,
                     "revisionNote": None}
    if not os.path.isfile(args.source):
        raise UsageError("source file not found: %s" % args.source)
    c.src = file_info(args.source)
    c.src_cls = classify(c.src)
    rep["source"] = {"name": os.path.basename(args.source), "sha256": sha256_hex(c.src), "size": len(c.src),
                     "inputClass": c.src_cls["inputClass"], "reasons": c.src_cls["reasons"],
                     "trailingHex": c.src_cls["trailingHex"]}
    if not os.path.isfile(args.expect):
        raise UsageError("expect file not found: %s" % args.expect)
    c.meta = None
    if getattr(args, "meta_edits", None):
        if args.mode == "reject":
            raise UsageError("--meta-edits cannot be used with --mode reject")
        if not os.path.isfile(args.meta_edits):
            raise UsageError("meta-edit intent not found: %s" % args.meta_edits)
        intent = load_intent(args.meta_edits)
        c.orig, c.orig_cls = c.src, c.src_cls
        ref, c.meta_info = build_reference(c.orig, c.orig_cls, intent)
        c.src, c.src_cls = ref, classify(ref)
        c.meta = intent
        rep["metaEdit"] = {"intentFile": os.path.basename(args.meta_edits), "intentSha256": sha256_hex(file_info(args.meta_edits)),
                           "edits": len(intent), "referenceSha256": sha256_hex(ref), "referenceSize": len(ref),
                           "editedChunks": c.meta_info["editedChunks"], "structuralTracks": c.meta_info["structuralTracks"],
                           "counts": {k: c.meta_info[k] for k in ("valueEdits", "moves", "deletes", "adds")},
                           "exception": "V1〜V7 は検証器が原本と編集の意図から組み立てた参照列（編集後の原本）に対して判定。VM で原本との差が意図の範囲だけであることを別に確認",
                           "traditional": None}
    c.expect = load_expect(args.expect, args.mode)
    c.k = c.expect["k"]
    rep["expected"] = {"caseId": c.expect["caseId"], "inputClass": c.expect["inputClass"],
                       "reasons": c.expect["reasons"], "addedTracks": c.k}

    c.out_exists = os.path.lexists(args.output)
    c.out = None
    c.out_cls = None
    if c.out_exists and os.path.isfile(args.output):
        c.out = file_info(args.output)
        c.out_cls = classify(c.out)
    o = rep["output"]
    o["exists"] = bool(c.out_exists)
    if c.out is not None:
        o["sha256"] = sha256_hex(c.out)
        o["size"] = len(c.out)
        if args.export_revision is None or args.persisted_revision is None:
            o["revisionNote"] = "改訂番号が渡されなかった（--export-revision / --persisted-revision 未指定）。値は作らない"
    else:
        o["exportRevision"] = None
        o["persistedRevision"] = None
        if c.out_exists:
            o["revisionNote"] = "出力パスは存在するが通常のファイルではない"
        elif c.mode == "reject":
            o["revisionNote"] = "出力なし（拒否）"
        else:
            o["revisionNote"] = "出力なし"

    checks = [check_v1(c), check_v2(c), check_v3(c), check_v4(c), check_v5(c), check_v6(c), check_v7(c)]
    if c.meta is not None:
        checks.append(check_vm(c))
        # 従来条件（原本そのものに対する V2・V3・V7）も記録する（編集があれば fail になるのが正しい。判定には使わない）
        t = Ctx()
        t.__dict__.update(c.__dict__)
        t.src, t.src_cls = c.orig, c.orig_cls
        trad = {}
        for f in (check_v2, check_v3, check_v7):
            r = f(t)
            trad[r["id"]] = {"result": r["result"], "reason": r.get("reason"), "errors": (r.get("errors") or [])[:5]}
        rep["metaEdit"]["traditional"] = trad
    req = required_checks(c)
    if c.meta is not None:
        req.add("VM")
    for ch in checks:
        ch["required"] = ch["id"] in req
    rep["checks"] = checks

    if c.out is not None:
        rep["summary"]["tracks"] = build_summary(c.out, c.out_cls, len(c.src), c.mode)
        if c.out_cls["trailingHex"]:
            rep["summary"]["trailingHex"] = c.out_cls["trailingHex"]
    else:
        rep["summary"]["tracks"] = build_summary(c.src, c.src_cls, len(c.src), "source-only")
        if c.src_cls["trailingHex"]:
            rep["summary"]["trailingHex"] = c.src_cls["trailingHex"]
    rep["summary"]["of"] = "output" if c.out is not None else "source"

    ok = all(ch["result"] == "pass" for ch in checks if ch["id"] in req) and \
        not any(ch["result"] == "fail" for ch in checks)
    rep["verdict"] = "pass" if ok else "fail"
    return rep


def main(argv=None):
    try:
        args = parse_args(argv)
    except SystemExit as e:
        return 2 if e.code not in (0, None) else 0
    for p in (args.report, args.report_md):
        if p is not None and os.path.lexists(p):
            sys.stderr.write("verify_smf: report already exists, refusing to overwrite: %s\n" % p)
            return 2
    if args.report_md is not None and os.path.abspath(args.report_md) == os.path.abspath(args.report):
        sys.stderr.write("verify_smf: --report and --report-md must differ\n")
        return 2
    rep = new_report(args.mode)
    code = 2
    try:
        run(args, rep)
        code = 0 if rep["verdict"] == "pass" else 1
    except Exception as e:  # noqa: BLE001 -- any failure -> verdict error, exit 2
        rep["verdict"] = "error"
        rep["error"] = {"type": type(e).__name__, "message": str(e),
                        "traceback": None if isinstance(e, (UsageError, OSError)) else traceback.format_exc()}
        sys.stderr.write("verify_smf: error: %s\n" % e)
        code = 2
    try:
        write_new(args.report, json.dumps(rep, ensure_ascii=False, indent=2) + "\n")
        if args.report_md:
            write_new(args.report_md, render_md(rep))
    except Exception as e:  # noqa: BLE001
        sys.stderr.write("verify_smf: cannot write report: %s\n" % e)
        return 2
    sys.stderr.write("verify_smf: verdict %s\n" % rep["verdict"])
    return code


if __name__ == "__main__":
    sys.exit(main())
