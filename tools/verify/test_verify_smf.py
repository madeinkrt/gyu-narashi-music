"""Tests for verify_smf. SMF bytes are built by hand here (no shared code with the core).

Run from the project root:
    python -I -B -m unittest discover -s tools\\verify -p "test_*.py"
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

import verify_smf as V

HERE = os.path.dirname(os.path.abspath(__file__))


# ---------------------------------------------------------------- hand-made SMF helpers

def vlq(n):
    out = [n & 0x7F]
    n >>= 7
    while n:
        out.append((n & 0x7F) | 0x80)
        n >>= 7
    return bytes(reversed(out))


def chunk(cid, data):
    return cid + len(data).to_bytes(4, "big") + data


def mthd(fmt=1, ntrks=2, division=480, ext=b"", hlen=None):
    if hlen is None:
        hlen = 6 + len(ext)
    return b"MThd" + hlen.to_bytes(4, "big") + fmt.to_bytes(2, "big") + ntrks.to_bytes(2, "big") \
        + division.to_bytes(2, "big") + ext


EOT = b"\x00\xff\x2f\x00"


def mtrk(body, eot=True):
    return chunk(b"MTrk", body + (EOT if eot else b""))


# conductor: tempo 500000, 4/4, key C major
CONDUCTOR = mtrk(b"\x00\xff\x51\x03\x07\xa1\x20" + b"\x00\xff\x58\x04\x04\x02\x18\x08"
                 + b"\x00\xff\x59\x02\x00\x00")
# piano on channel 1, with running status
PIANO = mtrk(b"\x00\xc0\x05" + b"\x00\x90\x3c\x64" + b"\x00\x40\x50" + b"\x83\x60\x3c\x00"
             + b"\x00\x80\x40\x40")
ALIEN = chunk(b"XFIH", b"\x01\x02\x03")


def source_bytes(ext=b"", alien=False):
    tracks = CONDUCTOR + (ALIEN if alien else b"") + PIANO
    return mthd(ntrks=2, ext=ext) + tracks


MELODY = b"Melody"
NOTES = [{"tick": 0, "dur": 480, "pitch": 72, "vel": 100},
         {"tick": 480, "dur": 240, "pitch": 74, "vel": 90},
         {"tick": 480, "dur": 240, "pitch": 76, "vel": 80}]


def added_body(ch=2, prog=None, name=MELODY):
    """Canonical added track written out by hand (channel index ch = channel-1)."""
    b = b"\x00\xff\x03" + bytes([len(name)]) + name
    if prog is not None:
        b += bytes([0x00, 0xC0 | ch, prog])
    b += bytes([0x00, 0x90 | ch, 72, 100])
    b += b"\x83\x60" + bytes([0x80 | ch, 72, 0x40])
    b += bytes([0x00, 0x90 | ch, 74, 90])
    b += bytes([0x00, 0x90 | ch, 76, 80])
    b += b"\x81\x70" + bytes([0x80 | ch, 74, 0x40])
    b += bytes([0x00, 0x80 | ch, 76, 0x40])
    return b


def with_ntrks(b, n):
    return b[:10] + n.to_bytes(2, "big") + b[12:]


def expect(cls="accept", reasons=(), trailing="", tracks=None, case="t"):
    e = {"kind": "verify-expect", "version": 1, "caseId": case, "inputClass": cls,
         "reasons": list(reasons), "trailingHex": trailing}
    if tracks is not None:
        e["add"] = {"tracks": tracks}
    return e


def track_spec(channel=3, program=None, notes=NOTES, name=MELODY, share=False):
    return {"nameHex": name.hex(), "channel": channel, "program": program,
            "acceptChannelShare": share, "expectChannelShare": share, "notes": notes}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="verify_smf_test_")
        self.n = 0

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_v(self, mode, src, exp, out=None, extra=()):
        self.n += 1
        d = os.path.join(self.tmp, "c%d" % self.n)
        os.mkdir(d)
        sp, ep, op, rp = (os.path.join(d, x) for x in ("src.mid", "e.json", "out.mid", "r.json"))
        with open(sp, "wb") as f:
            f.write(src)
        with open(ep, "w", encoding="utf-8") as f:
            json.dump(exp, f)
        if out is not None:
            with open(op, "wb") as f:
                f.write(out)
        code = V.main(["--mode", mode, "--source", sp, "--expect", ep, "--output", op,
                       "--report", rp, "--report-md", os.path.join(d, "r.md")] + list(extra))
        with open(rp, encoding="utf-8") as f:
            rep = json.load(f)
        return code, rep

    def result(self, rep, cid):
        return next(c for c in rep["checks"] if c["id"] == cid)["result"]

    def assertPass(self, code, rep):
        msg = json.dumps([c for c in rep["checks"] if c["result"] != "pass"], ensure_ascii=False)[:3000]
        self.assertEqual(rep["verdict"], "pass", msg)
        self.assertEqual(code, 0)

    def assertFail(self, code, rep, *failing):
        self.assertEqual(rep["verdict"], "fail")
        self.assertEqual(code, 1)
        for cid in failing:
            self.assertEqual(self.result(rep, cid), "fail", cid)


# ---------------------------------------------------------------- classification

class TestClassification(unittest.TestCase):
    def cls(self, b):
        r = V.classify(b)
        return r["inputClass"], r["reasons"], r["trailingHex"]

    def test_accept(self):
        self.assertEqual(self.cls(source_bytes()), ("accept", [], ""))

    def test_accept_ext_header_and_alien(self):
        self.assertEqual(self.cls(source_bytes(ext=b"\x12\x34", alien=True)), ("accept", [], ""))

    def test_no_header(self):
        self.assertEqual(self.cls(b"")[0:2], ("reject", ["no-header"]))
        self.assertEqual(self.cls(b"MThd\x00\x00")[0:2], ("reject", ["no-header"]))
        self.assertEqual(self.cls(b"RIFF" + source_bytes()[4:])[0:2], ("reject", ["no-header"]))

    def test_header_too_short(self):
        self.assertEqual(self.cls(b"MThd\x00\x00\x00\x05\x00\x01\x00\x01\x01")[0:2], ("reject", ["header-too-short"]))

    def test_header_overflow(self):
        self.assertEqual(self.cls(b"MThd\x00\x00\x00\x06\x00\x01\x00")[0:2], ("reject", ["chunk-overflow"]))

    def test_chunk_overflow(self):
        b = mthd(ntrks=1) + b"MTrk\x00\x00\x01\x00" + EOT
        self.assertEqual(self.cls(b)[0:2], ("reject", ["chunk-overflow"]))

    def test_formats(self):
        self.assertEqual(self.cls(mthd(fmt=0, ntrks=1) + PIANO)[0:2], ("reject", ["format-0"]))
        self.assertEqual(self.cls(mthd(fmt=2, ntrks=1) + PIANO)[0:2], ("reject", ["format-2"]))
        self.assertEqual(self.cls(mthd(fmt=3, ntrks=1) + PIANO)[0:2], ("reject", ["format-unknown"]))

    def test_division(self):
        self.assertEqual(self.cls(mthd(division=0xE728) + CONDUCTOR + PIANO)[0:2], ("reject", ["smpte-division"]))
        self.assertEqual(self.cls(mthd(division=0) + CONDUCTOR + PIANO)[0:2], ("reject", ["zero-division"]))

    def test_trailing_short(self):
        self.assertEqual(self.cls(source_bytes() + b"\x00\x01"), ("preserve-only", ["trailing-bytes"], "0001"))

    def test_trailing_bad_id(self):
        tail = b"\x00\x00\x00\x00\x00\x00\x00\x00\x00"
        self.assertEqual(self.cls(source_bytes() + tail), ("preserve-only", ["trailing-bytes"], tail.hex()))

    def test_track_count_mismatch(self):
        self.assertEqual(self.cls(with_ntrks(source_bytes(), 3)), ("preserve-only", ["track-count-mismatch"], ""))
        # non-MTrk chunks are not counted
        self.assertEqual(self.cls(with_ntrks(source_bytes(alien=True), 3))[1], ["track-count-mismatch"])

    def test_multiple_preserve_reasons(self):
        b = mthd(ntrks=3) + CONDUCTOR + mtrk(b"\x00\x90\x3c\x64", eot=False) + b"\xff"
        self.assertEqual(self.cls(b), ("preserve-only",
                                       ["trailing-bytes", "track-count-mismatch", "mtrk-unparsable"], "ff"))

    def test_mtrk_rules(self):
        ok = lambda body: self.assertTrue(V.parse_mtrk(body)["complete"], body.hex())
        bad = lambda body, code: self.assertEqual(V.parse_mtrk(body)["error"]["code"], code, body.hex())
        ok(EOT)
        ok(b"\x00\x90\x3c\x64\x00\x3e\x64" + EOT)                      # running status
        ok(b"\x80\x00\x90\x3c\x64" + b"\x81\x80\x00\x80\x3c\x40" + EOT)  # non-minimal VLQs
        ok(b"\x00\xf0\x03\x7e\x01\xf7" + EOT)                          # sysex F0
        ok(b"\x00\xf0\x02\x43\x12\x00\xf7\x02\x00\xf7" + EOT)          # split sysex + F7 packet
        ok(b"\x00\x90\x3c\x64\x87\xff\xff\x7f\x80\x3c\x40" + EOT)        # 4-byte VLQ
        ok(b"\x00\x90\x3c\x64\x60\xff\x2f\x00")                        # EOT with temporal gap
        bad(b"", "missing-eot")
        bad(b"\x00\x90\x3c\x64", "missing-eot")
        bad(b"\x00\x3c\x64" + EOT, "data-without-status")
        bad(b"\x00\x90\x3c\x64\x00\xff\x01\x00\x00\x3e\x64" + EOT, "data-without-status")  # meta cancels RS
        bad(b"\x00\x90\x3c\x64\x00\xf0\x01\xf7\x00\x3e\x64" + EOT, "data-without-status")  # F0 cancels RS
        bad(b"\x00\x90\x3c\x64\x00\xf7\x01\x00\x00\x3e\x64" + EOT, "data-without-status")  # F7 cancels RS
        for st in (0xF1, 0xF2, 0xF3, 0xF6, 0xF8, 0xFA, 0xFE):
            bad(bytes([0x00, st]) + EOT, "invalid-status")
        bad(b"\x00\x90\x3c\x94" + EOT, "bad-data-byte")
        bad(b"\x00\x90\x3c", "truncated-channel-data")
        bad(b"\xff\xff\xff\xff\x00" + EOT, "vlq-too-long")
        bad(b"\x00\x90\x3c\x64\x81", "vlq-truncated")
        bad(b"\x00\xff\x01\x10ab" + EOT, "meta-overflow")
        bad(b"\x00\xf0\x10\x01", "sysex-overflow")
        bad(b"\x00\xff\x2f\x01\x00", "eot-nonzero-length")
        bad(EOT + b"\x00", "bytes-after-eot")

    def test_mtrk_unparsable_reason(self):
        b = mthd(ntrks=2) + CONDUCTOR + mtrk(b"\x00\xf1\x00")
        self.assertEqual(self.cls(b)[0:2], ("preserve-only", ["mtrk-unparsable"]))

    def test_never_crashes_on_random_input(self):
        import random
        rnd = random.Random(1234)
        base = source_bytes(alien=True)
        for _ in range(3000):
            b = bytearray(base)
            for _ in range(rnd.randint(1, 6)):
                op = rnd.random()
                if op < 0.5 and b:
                    b[rnd.randrange(len(b))] = rnd.randrange(256)
                elif op < 0.75 and b:
                    del b[rnd.randrange(len(b)):]
                else:
                    b.insert(rnd.randrange(len(b) + 1), rnd.randrange(256))
            r = V.classify(bytes(b))
            self.assertIn(r["inputClass"], ("accept", "preserve-only", "reject"))


# ---------------------------------------------------------------- add mode

class TestAdd(Base):
    def setUp(self):
        super().setUp()
        self.src = source_bytes()
        self.exp = expect(tracks=[track_spec()])
        self.good = with_ntrks(self.src, 3) + mtrk(added_body())

    def test_correct_add_passes(self):
        code, rep = self.run_v("add", self.src, self.exp, self.good, ["--export-revision", "2",
                                                                       "--persisted-revision", "2"])
        self.assertPass(code, rep)
        for cid in V.CHECK_IDS:
            self.assertEqual(self.result(rep, cid), "pass", cid)
        self.assertEqual(rep["warnings"], [])
        self.assertEqual([t["role"] for t in rep["summary"]["tracks"]], ["source", "source", "added"])
        self.assertEqual(rep["output"]["exportRevision"], 2)
        self.assertIsNone(rep["output"]["revisionNote"])
        self.assertTrue(rep["at"].endswith("+09:00"))
        self.assertEqual(rep["toolVersion"], "verify_smf 1.1.0") # （F13）：メタ編集の例外検査を加えて 1.1.0（旧期待値 1.0.0）

    def test_canonical_builder_matches_hand_bytes(self):
        spec = {"name": MELODY, "channel": 3, "program": None,
                "notes": sorted((n["tick"], n["pitch"], n["dur"], n["vel"]) for n in NOTES)}
        self.assertEqual(V.build_canonical_track(spec), mtrk(added_body()))

    def test_no_notes_track(self):
        exp = expect(tracks=[track_spec(notes=[], program=7)])
        out = with_ntrks(self.src, 3) + mtrk(b"\x00\xff\x03\x06Melody\x00\xc2\x07")
        self.assertPass(*self.run_v("add", self.src, exp, out))

    def test_program_expected_present(self):
        exp = expect(tracks=[track_spec(program=24)])
        self.assertPass(*self.run_v("add", self.src, exp, with_ntrks(self.src, 3) + mtrk(added_body(prog=24))))

    def test_program_expected_missing(self):
        exp = expect(tracks=[track_spec(program=24)])
        self.assertFail(*self.run_v("add", self.src, exp, self.good), "V4", "V7")

    def test_program_present_when_not_expected(self):
        out = with_ntrks(self.src, 3) + mtrk(added_body(prog=24))
        code, rep = self.run_v("add", self.src, self.exp, out)
        self.assertFail(code, rep, "V4", "V7")
        self.assertTrue(any("program change present" in e for e in
                            next(c for c in rep["checks"] if c["id"] == "V4")["errors"]))

    def test_two_tracks(self):
        exp = expect(tracks=[track_spec(), track_spec(channel=4, name=b"Bass", notes=[])])
        out = with_ntrks(self.src, 4) + mtrk(added_body()) + mtrk(b"\x00\xff\x03\x04Bass")
        self.assertPass(*self.run_v("add", self.src, exp, out))
        # wrong count of appended tracks
        self.assertFail(*self.run_v("add", self.src, exp, with_ntrks(self.src, 4) + mtrk(added_body())),
                        "V4", "V5", "V7")

    def test_ext_header_and_alien_pass(self):
        src = source_bytes(ext=b"\x12\x34", alien=True)
        self.assertPass(*self.run_v("add", src, self.exp, with_ntrks(src, 3) + mtrk(added_body())))

    def test_channel_shared_warning(self):
        exp = expect(tracks=[track_spec(channel=1, share=True)])
        out = with_ntrks(self.src, 3) + mtrk(added_body(ch=0))
        code, rep = self.run_v("add", self.src, exp, out)
        self.assertPass(code, rep)
        w = [x for x in rep["warnings"] if x["code"] == "W-CHANNEL-SHARED"]
        self.assertEqual(len(w), 1)
        self.assertEqual(w[0]["channel"], 1)
        self.assertEqual(w[0]["sharedWithTracks"], [1])
        self.assertEqual(w[0]["message"], V.SHARE_MESSAGE)

    # ---- negative cases
    def test_format_change(self):
        out = self.good[:8] + b"\x00\x00" + self.good[10:]
        self.assertFail(*self.run_v("add", self.src, self.exp, out), "V1", "V6", "V7")

    def test_division_change(self):
        out = self.good[:12] + b"\x03\xc0" + self.good[14:]
        self.assertFail(*self.run_v("add", self.src, self.exp, out), "V1", "V7")

    def test_ntrks_not_updated(self):
        out = self.src + mtrk(added_body())
        self.assertFail(*self.run_v("add", self.src, self.exp, out), "V1", "V6", "V7")

    def test_one_byte_change_in_existing_track(self):
        out = bytearray(self.good)
        i = self.good.index(b"\x07\xa1\x20")
        out[i + 2] = 0x21
        self.assertFail(*self.run_v("add", self.src, self.exp, bytes(out)), "V2", "V3", "V7")

    def test_swapped_track_order(self):
        out = with_ntrks(mthd(), 3) + PIANO + CONDUCTOR + mtrk(added_body())
        self.assertFail(*self.run_v("add", self.src, self.exp, out), "V2", "V3", "V7")

    def test_dropped_ext_header(self):
        src = source_bytes(ext=b"\x12\x34")
        out = with_ntrks(source_bytes(), 3) + mtrk(added_body())
        self.assertFail(*self.run_v("add", src, self.exp, out), "V1", "V2", "V7")

    def test_moved_ext_header(self):
        src = source_bytes(ext=b"\x12\x34")
        out = with_ntrks(source_bytes(), 3) + mtrk(added_body()) + b"\x12\x34"
        self.assertFail(*self.run_v("add", src, self.exp, out), "V1", "V2", "V7")

    def test_dropped_alien_chunk(self):
        src = source_bytes(alien=True)
        out = with_ntrks(source_bytes(), 3) + mtrk(added_body())
        self.assertFail(*self.run_v("add", src, self.exp, out), "V2", "V7")

    def test_moved_alien_chunk(self):
        src = source_bytes(alien=True)
        out = with_ntrks(source_bytes(), 3) + mtrk(added_body()) + ALIEN
        self.assertFail(*self.run_v("add", src, self.exp, out), "V2", "V4", "V7")

    def test_track_inserted_not_at_end(self):
        out = with_ntrks(mthd(), 3) + mtrk(added_body()) + CONDUCTOR + PIANO
        self.assertFail(*self.run_v("add", self.src, self.exp, out), "V2", "V7")

    def test_wrong_channel(self):
        out = with_ntrks(self.src, 3) + mtrk(added_body(ch=3))
        self.assertFail(*self.run_v("add", self.src, self.exp, out), "V4", "V5", "V7")

    def test_missing_eot(self):
        out = with_ntrks(self.src, 3) + mtrk(added_body(), eot=False)
        self.assertFail(*self.run_v("add", self.src, self.exp, out), "V4", "V6", "V7")

    def test_eot_not_at_last_tick(self):
        out = with_ntrks(self.src, 3) + chunk(b"MTrk", added_body() + b"\x60\xff\x2f\x00")
        self.assertFail(*self.run_v("add", self.src, self.exp, out), "V4", "V7")

    def test_extra_event_in_added_track(self):
        body = added_body()
        body = body[:10] + b"\x00\xb2\x07\x64" + body[10:]   # CC after name
        self.assertFail(*self.run_v("add", self.src, self.exp, with_ntrks(self.src, 3) + mtrk(body)), "V4", "V7")

    def test_extra_meta_in_added_track(self):
        body = added_body() + b"\x00\xff\x51\x03\x07\xa1\x20"
        self.assertFail(*self.run_v("add", self.src, self.exp, with_ntrks(self.src, 3) + mtrk(body)), "V4", "V7")

    def test_wrong_note_value(self):
        body = added_body().replace(bytes([0x92, 72, 100]), bytes([0x92, 72, 101]))
        self.assertFail(*self.run_v("add", self.src, self.exp, with_ntrks(self.src, 3) + mtrk(body)), "V5", "V7")

    def test_extra_note(self):
        body = added_body() + bytes([0x00, 0x92, 80, 64, 0x10, 0x82, 80, 0x40])
        self.assertFail(*self.run_v("add", self.src, self.exp, with_ntrks(self.src, 3) + mtrk(body)), "V5", "V7")

    def test_missing_note(self):
        exp = expect(tracks=[track_spec(notes=NOTES + [{"tick": 960, "dur": 10, "pitch": 60, "vel": 1}])])
        self.assertFail(*self.run_v("add", self.src, exp, self.good), "V5", "V7")

    def test_unmatched_on(self):
        body = added_body() + bytes([0x00, 0x92, 80, 64])
        self.assertFail(*self.run_v("add", self.src, self.exp, with_ntrks(self.src, 3) + mtrk(body)), "V5", "V7")

    def test_trailing_bytes_appended(self):
        self.assertFail(*self.run_v("add", self.src, self.exp, self.good + b"\x00\x00"), "V4", "V6", "V7")

    def test_running_status_in_added_track(self):
        body = added_body().replace(bytes([0x00, 0x92, 76, 80]), bytes([0x00, 76, 80]))
        self.assertFail(*self.run_v("add", self.src, self.exp, with_ntrks(self.src, 3) + mtrk(body)), "V4", "V7")

    def test_non_canonical_order(self):
        body = added_body().replace(bytes([0x00, 0x92, 74, 90, 0x00, 0x92, 76, 80]),
                                    bytes([0x00, 0x92, 76, 80, 0x00, 0x92, 74, 90]))
        code, rep = self.run_v("add", self.src, self.exp, with_ntrks(self.src, 3) + mtrk(body))
        self.assertFail(code, rep, "V4", "V7")
        self.assertEqual(self.result(rep, "V5"), "pass")

    def test_on_before_off_same_tick(self):
        exp = expect(tracks=[track_spec(notes=[{"tick": 0, "dur": 10, "pitch": 60, "vel": 1},
                                               {"tick": 10, "dur": 10, "pitch": 60, "vel": 2}])])
        canon = b"\x00\xff\x03\x06Melody\x00\x92\x3c\x01\x0a\x82\x3c\x40\x00\x92\x3c\x02\x0a\x82\x3c\x40"
        self.assertPass(*self.run_v("add", self.src, exp, with_ntrks(self.src, 3) + mtrk(canon)))
        swapped = b"\x00\xff\x03\x06Melody\x00\x92\x3c\x01\x0a\x92\x3c\x02\x00\x82\x3c\x40\x0a\x82\x3c\x40"
        self.assertFail(*self.run_v("add", self.src, exp, with_ntrks(self.src, 3) + mtrk(swapped)), "V4", "V7")

    def test_non_minimal_delta(self):
        body = added_body().replace(b"\x81\x70", b"\x80\x81\x70")
        self.assertFail(*self.run_v("add", self.src, self.exp, with_ntrks(self.src, 3) + mtrk(body)), "V4", "V7")

    def test_note_off_as_vel0(self):
        body = added_body().replace(bytes([0x82, 72, 0x40]), bytes([0x92, 72, 0x00]))
        code, rep = self.run_v("add", self.src, self.exp, with_ntrks(self.src, 3) + mtrk(body))
        self.assertFail(code, rep, "V4", "V7")
        self.assertEqual(self.result(rep, "V5"), "pass")

    def test_name_mismatch(self):
        body = added_body(name=b"Melodx")
        self.assertFail(*self.run_v("add", self.src, self.exp, with_ntrks(self.src, 3) + mtrk(body)), "V4", "V7")

    def test_output_missing(self):
        self.assertFail(*self.run_v("add", self.src, self.exp, None), "V1", "V6", "V7")


# ---------------------------------------------------------------- no-edit / reject / CLI

class TestOtherModes(Base):
    def test_no_edit_accept(self):
        src = source_bytes(ext=b"\x01", alien=True)
        code, rep = self.run_v("no-edit", src, expect(), src)
        self.assertPass(code, rep)
        self.assertEqual(self.result(rep, "V4"), "na")
        self.assertIsNotNone(rep["output"]["revisionNote"])

    def test_no_edit_preserve_only_trailing(self):
        src = source_bytes() + b"\xde\xad"
        exp = expect("preserve-only", ["trailing-bytes"], "dead")
        self.assertPass(*self.run_v("no-edit", src, exp, src))
        self.assertFail(*self.run_v("no-edit", src, exp, source_bytes()), "V6", "V7")

    def test_no_edit_preserve_only_unparsable(self):
        src = mthd() + CONDUCTOR + mtrk(b"\x00\xf4")
        exp = expect("preserve-only", ["mtrk-unparsable"])
        code, rep = self.run_v("no-edit", src, exp, src)
        self.assertPass(code, rep)
        self.assertEqual(self.result(rep, "V3"), "na")

    def test_no_edit_one_byte_change(self):
        src = source_bytes()
        out = src[:-5] + b"\x01" + src[-4:]
        self.assertFail(*self.run_v("no-edit", src, expect(), out), "V7")

    def test_reject_pass(self):
        src = mthd(fmt=0, ntrks=1) + PIANO
        code, rep = self.run_v("reject", src, expect("reject", ["format-0"]), None)
        self.assertPass(code, rep)
        self.assertEqual(rep["output"]["revisionNote"], "出力なし（拒否）")
        self.assertFalse(rep["output"]["exists"])
        self.assertEqual(self.result(rep, "V1"), "na")

    def test_reject_with_output_present_fails(self):
        src = mthd(fmt=0, ntrks=1) + PIANO
        self.assertFail(*self.run_v("reject", src, expect("reject", ["format-0"]), src), "V6")

    def test_reject_wrong_reason(self):
        src = mthd(fmt=2, ntrks=1) + PIANO
        self.assertFail(*self.run_v("reject", src, expect("reject", ["format-0"]), None), "V6")

    def test_preserve_only_add_refused(self):
        src = source_bytes() + b"\x00"
        code, rep = self.run_v("reject", src, expect("preserve-only", ["trailing-bytes"], "00"), None)
        self.assertPass(code, rep)

    def test_refuse_overwrite_report(self):
        d = tempfile.mkdtemp(dir=self.tmp)
        rp = os.path.join(d, "r.json")
        with open(rp, "w") as f:
            f.write("keep")
        code = V.main(["--mode", "reject", "--source", "x", "--expect", "y", "--output", "z", "--report", rp])
        self.assertEqual(code, 2)
        with open(rp) as f:
            self.assertEqual(f.read(), "keep")

    def test_missing_source_is_error(self):
        d = tempfile.mkdtemp(dir=self.tmp)
        rp = os.path.join(d, "r.json")
        code = V.main(["--mode", "reject", "--source", os.path.join(d, "nope.mid"), "--expect", "y",
                       "--output", "z", "--report", rp])
        self.assertEqual(code, 2)
        with open(rp, encoding="utf-8") as f:
            self.assertEqual(json.load(f)["verdict"], "error")

    def test_bad_expect_is_error(self):
        d = tempfile.mkdtemp(dir=self.tmp)
        sp, ep, rp = (os.path.join(d, x) for x in ("s.mid", "e.json", "r.json"))
        with open(sp, "wb") as f:
            f.write(source_bytes())
        with open(ep, "w") as f:
            f.write('{"kind": "verify-expect", "version": 1, "inputClass": "accept"}')
        code = V.main(["--mode", "add", "--source", sp, "--expect", ep, "--output", sp + ".o", "--report", rp])
        self.assertEqual(code, 2)
        with open(rp, encoding="utf-8") as f:
            self.assertEqual(json.load(f)["verdict"], "error")

    def test_bad_args(self):
        self.assertEqual(V.main(["--mode", "bogus"]), 2)

    def test_cli_subprocess(self):
        d = tempfile.mkdtemp(dir=self.tmp)
        src = source_bytes()
        sp, ep, op, rp = (os.path.join(d, x) for x in ("s.mid", "e.json", "o.mid", "r.json"))
        with open(sp, "wb") as f:
            f.write(src)
        with open(op, "wb") as f:
            f.write(with_ntrks(src, 3) + mtrk(added_body()))
        with open(ep, "w", encoding="utf-8") as f:
            json.dump(expect(tracks=[track_spec()]), f)
        p = subprocess.run([sys.executable, "-I", "-B", os.path.join(HERE, "verify_smf.py"), "--mode", "add",
                            "--source", sp, "--expect", ep, "--output", op, "--report", rp],
                           capture_output=True)
        self.assertEqual(p.returncode, 0, p.stderr)
        with open(rp, encoding="utf-8") as f:
            self.assertEqual(json.load(f)["verdict"], "pass")


if __name__ == "__main__":
    unittest.main()


# ---------------------------------------------------------------- meta-edit exception (VM, --meta-edits)

# conductor with a text event (non-minimal delta), a mid-song tempo and time signature
#   0 tempo@0 500000, 1 ts@0 4/4 (24,8), 2 key@0 D major, 3 text@480 (delta 80 83 60), 4 tempo@1920 400000, 5 ts@1920 3/4 (36,8), 6 EOT@3840
def cond2(t0=b"\x07\xa1\x20", ts0=b"\x04\x02\x18\x08", key=b"\x02\x00", mid=None, tail=None):
    head = (b"\x00\xff\x51\x03" + t0 + b"\x00\xff\x58\x04" + ts0 + b"\x00\xff\x59\x02" + key
            + b"\x80\x83\x60\xff\x01\x02hi")
    if mid is None:
        mid = b"\x8b\x20\xff\x51\x03\x06\x1a\x80" + b"\x00\xff\x58\x04\x03\x02\x24\x08"
    if tail is None:
        tail = b"\x8f\x00\xff\x2f\x00"
    return chunk(b"MTrk", head + mid + tail)


def src2(c=None):
    return mthd(ntrks=2) + (c if c is not None else cond2()) + ALIEN + PIANO


class TestMetaEditException(Base):
    def run_m(self, mode, src, out, intent, exp=None, extra=()):
        ip = os.path.join(self.tmp, "intent%d.json" % (self.n + 1))
        with open(ip, "w", encoding="utf-8") as f:
            json.dump({"kind": "meta-edit-intent", "version": 1, "edits": intent}, f)
        return self.run_v(mode, src, exp or expect(), out, extra=("--meta-edits", ip) + tuple(extra))

    def test_value_edit_pass_and_traditional_fail(self):
        out = src2(cond2(t0=b"\x09\x27\xc0"))     # 600000
        code, rep = self.run_m("no-edit", src2(), out, [{"op": "setTempo", "track": 0, "order": 0, "tick": 0, "usPerQuarter": 600000}])
        self.assertPass(code, rep)
        self.assertEqual(self.result(rep, "VM"), "pass")
        self.assertEqual(rep["metaEdit"]["traditional"]["V7"]["result"], "fail")
        self.assertEqual(rep["metaEdit"]["traditional"]["V2"]["result"], "fail")
        # without the intent, the traditional strict check fails (V2/V7)
        code2, rep2 = self.run_v("no-edit", src2(), expect(), out)
        self.assertFail(code2, rep2, "V2", "V7")

    def test_wrong_value_or_extra_change_fails(self):
        out = src2(cond2(t0=b"\x09\x27\xc1"))     # 600001 != intent
        code, rep = self.run_m("no-edit", src2(), out, [{"op": "setTempo", "track": 0, "order": 0, "tick": 0, "usPerQuarter": 600000}])
        self.assertFail(code, rep, "VM", "V7")
        out2 = mthd(ntrks=2) + cond2(t0=b"\x09\x27\xc0") + chunk(b"XFIH", b"\x01\x02\x04") + PIANO   # non-target chunk changed
        code, rep = self.run_m("no-edit", src2(), out2, [{"op": "setTempo", "track": 0, "order": 0, "tick": 0, "usPerQuarter": 600000}])
        self.assertFail(code, rep, "VM", "V2")
        out3 = src2(cond2(t0=b"\x09\x27\xc0", ts0=b"\x04\x02\x18\x09"))   # aux byte changed too
        code, rep = self.run_m("no-edit", src2(), out3, [{"op": "setTempo", "track": 0, "order": 0, "tick": 0, "usPerQuarter": 600000}])
        self.assertFail(code, rep, "VM")

    def test_move_add_delete_pass(self):
        # move tempo@1920 → 960; add tempo 300000 @2880 and 5/8 @2880 (aux from 3/4: 36,8); keysig D→E♭ (sf -3)
        mid = (b"\x83\x60\xff\x51\x03\x06\x1a\x80" + b"\x87\x40\xff\x58\x04\x03\x02\x24\x08"
               + b"\x87\x40\xff\x51\x03\x04\x93\xe0" + b"\x00\xff\x58\x04\x05\x03\x24\x08")
        out = src2(cond2(key=b"\xfd\x00", mid=mid, tail=b"\x87\x40\xff\x2f\x00"))
        intent = [{"op": "moveMeta", "track": 0, "order": 4, "tick": 1920, "toTick": 960},
                  {"op": "addTempo", "toTick": 2880, "usPerQuarter": 300000},
                  {"op": "addTimeSig", "toTick": 2880, "numerator": 5, "denominator": 8},
                  {"op": "setKeySig", "track": 0, "order": 2, "tick": 0, "sharpsFlats": -3}]
        code, rep = self.run_m("no-edit", src2(), out, intent)
        self.assertPass(code, rep)
        self.assertEqual(rep["metaEdit"]["counts"], {"valueEdits": 1, "moves": 1, "deletes": 0, "adds": 2})
        self.assertEqual(rep["metaEdit"]["traditional"]["V3"]["result"], "fail")
        # delete ts@1920: its delta merges into the EOT (1920 stays the raw 8f 00)
        out_d = src2(cond2(mid=b"\x8b\x20\xff\x51\x03\x06\x1a\x80"))
        code, rep = self.run_m("no-edit", src2(), out_d, [{"op": "deleteMeta", "track": 0, "order": 5, "tick": 1920}])
        self.assertPass(code, rep)

    def test_structural_negatives(self):
        intent = [{"op": "moveMeta", "track": 0, "order": 4, "tick": 1920, "toTick": 960}]
        good_mid = b"\x83\x60\xff\x51\x03\x06\x1a\x80" + b"\x87\x40\xff\x58\x04\x03\x02\x24\x08"
        # wrong destination tick (961)
        bad = src2(cond2(mid=b"\x83\x61\xff\x51\x03\x06\x1a\x80" + b"\x87\x3f\xff\x58\x04\x03\x02\x24\x08"))
        code, rep = self.run_m("no-edit", src2(), bad, intent)
        self.assertFail(code, rep, "VM", "V7")
        # non-minimal re-encoded delta (80 83 60 for 480 before the moved event)
        bad2 = src2(cond2(mid=b"\x80\x83\x60\xff\x51\x03\x06\x1a\x80" + b"\x87\x40\xff\x58\x04\x03\x02\x24\x08"))
        code, rep = self.run_m("no-edit", src2(), bad2, intent)
        self.assertFail(code, rep, "VM")
        # chunk length field inconsistent → output unreadable as SMF
        good = src2(cond2(mid=good_mid))
        broken = bytearray(good)
        broken[14 + 7] += 1
        code, rep = self.run_m("no-edit", src2(), bytes(broken), intent)
        self.assertEqual(rep["verdict"], "fail")
        # intent mismatch: output moved but the intent says delete
        code, rep = self.run_m("no-edit", src2(), good, [{"op": "deleteMeta", "track": 0, "order": 4, "tick": 1920}])
        self.assertFail(code, rep, "VM")
        # unintended extra event (a second tempo) besides the intended move
        extra = src2(cond2(mid=good_mid + b"\x00\xff\x51\x03\x07\xa1\x20"[0:0] + b"", tail=b"\x87\x40\xff\x51\x03\x07\xa1\x20\x00\xff\x2f\x00"))
        code, rep = self.run_m("no-edit", src2(), extra, intent)
        self.assertFail(code, rep, "VM")
        # the original returned unchanged with an (empty) intent passes; with a stale intent it fails
        code, rep = self.run_m("no-edit", src2(), src2(), [])
        self.assertPass(code, rep)
        code, rep = self.run_m("no-edit", src2(), src2(), intent)
        self.assertFail(code, rep, "VM", "V7")

    def test_intent_validation_is_usage_error(self):
        for bad in ([{"op": "setTempo", "track": 0, "order": 3, "tick": 480, "usPerQuarter": 1}],     # text, not tempo
                    [{"op": "moveMeta", "track": 0, "order": 2, "tick": 0, "toTick": 10}],            # key sig cannot move
                    [{"op": "setTempo", "track": 0, "order": 0, "tick": 5, "usPerQuarter": 1}],       # wrong original tick
                    [{"op": "addTempo", "toTick": 99999, "usPerQuarter": 500000}],                    # after EOT
                    [{"op": "setKeySig", "track": 0, "order": 2, "tick": 0, "sharpsFlats": 8}]):      # out of range
            code, rep = self.run_m("no-edit", src2(), src2(), bad)
            self.assertEqual((code, rep["verdict"]), (2, "error"), json.dumps(bad))

    def test_add_mode_with_meta_edit_and_melody(self):
        src = src2()
        out_src = src2(cond2(t0=b"\x09\x27\xc0"))
        out = with_ntrks(out_src, 3) + chunk(b"MTrk", added_body() + EOT)
        code, rep = self.run_m("add", src, out, [{"op": "setTempo", "track": 0, "order": 0, "tick": 0, "usPerQuarter": 600000}],
                               exp=expect(tracks=[track_spec()]))
        self.assertPass(code, rep)
        self.assertEqual([c["id"] for c in rep["checks"]], ["V1", "V2", "V3", "V4", "V5", "V6", "V7", "VM"])
        self.assertTrue(all(c["required"] for c in rep["checks"] if c["id"] in ("V2", "V3", "V7", "VM")))
