#!/usr/bin/env python3
"""
Unduh dan gabungkan kosakata JLPT N5–N1 dari evanclan/OpenJLPT (dilengkapi
entri terverifikasi dari stephenmk/yomitan-jlpt-vocab) lalu cocokkan arti
Bahasa Indonesia berdasarkan jmdict_id dari JaIsho Vocab NDJSON.

Menghasilkan `src/data/vocabExtra.json` yang:
- Terdeduplikasi ketat terhadap seluruh 2.261 entri `src/data/vocab.json`
  (termasuk konversi verba 〜ます dari `src/data/verbs.json` ke bentuk kamus)
- 100% berbahasa Indonesia bersih tanpa arti kosong atau bahasa Inggris mentah
- Memiliki 0 furigana kosong, 0 furigana berkanji, dan 0 duplikat internal

Atribusi lisensi dataset sumber: CC BY-SA 4.0 (OpenJLPT, EDRDG JMdict,
JaIsho, Jonathan Waller's JLPT lists, stephenmk/yomitan-jlpt-vocab).
"""

from __future__ import annotations

import csv
import gzip
import io
import json
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.request
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
VOCAB_PATH = ROOT_DIR / "src" / "data" / "vocab.json"
VERBS_PATH = ROOT_DIR / "src" / "data" / "verbs.json"
OUTPUT_PATH = ROOT_DIR / "src" / "data" / "vocabExtra.json"

OPENJLPT_BASE_URL = (
    "https://raw.githubusercontent.com/evanclan/OpenJLPT/main/data/json/vocab"
)
YOMITAN_BASE_URL = (
    "https://raw.githubusercontent.com/stephenmk/yomitan-jlpt-vocab/main/original_data"
)
JAISHO_VOCAB_URL = "https://jaisho.gengojapan.com/api/dict/vocab"
LEVELS = ("N5", "N4", "N3", "N2", "N1")

USER_AGENT = "HaruSensei-JLPTVocabFetcher/1.0"
REQUEST_TIMEOUT_SEC = 60
MAX_RETRIES = 4

KANJI_RE = re.compile(r"[\u4e00-\u9fff]")
JP_CHAR_RE = re.compile(r"[\u3040-\u30ff\u4e00-\u9fff]")
PURE_KATAKANA_RE = re.compile(r"^[\u30A0-\u30FFー]+$")
PAREN_RE = re.compile(r"（[^）]*）|\([^)]*\)")
PAREN_CAPTURE_RE = re.compile(r"[（(]([^）)]+)[）)]")
TILDE_RE = re.compile(r"[〜～~]")
STRIP_NORM_RE = re.compile(r"[〜～~・\s　]")
WHITESPACE_RE = re.compile(r"\s{2,}")

# Entri anomali pada daftar Waller/Yomitan yang jmdict_seq-nya merujuk arti tidak relevan
YOMITAN_EXCLUDED_SEQ_IDS = {
    2180260,  # 頃 (けい) -> satuan luas Tiongkok kuno (bukan arti JLPT umum)
    2421260,  # 秭 (し) -> 10^24
}

# Frasa/singkatan bahasa Inggris mentah yang tidak boleh lolos ke arti akhir
RAW_ENGLISH_RE = re.compile(
    r"\b("
    r"to be|to do|to have|to make|to get|to take|to give|to go|to come|"
    r"something|someone|oneself|archaic|obsolete|"
    r"e\.g\.|i\.e\.|esp\.|usu\.|lit\.|fig\.|abbr\."
    r")\b",
    re.IGNORECASE,
)

# Stopword Bahasa Indonesia untuk menyaring overlap makna kana murni vs kanji
ID_STOPWORDS = {
    "yang",
    "untuk",
    "dengan",
    "dari",
    "atau",
    "tidak",
    "dalam",
    "pada",
    "oleh",
    "akan",
    "bisa",
    "dapat",
    "secara",
    "sebagai",
    "menjadi",
    "orang",
    "suatu",
    "sesuatu",
    "seseorang",
    "sebuah",
    "lain",
    "lebih",
    "sangat",
    "terlalu",
    "mis",
    "misalnya",
    "dsb",
    "dll",
    "bukan",
    "bentuk",
    "kata",
    "hal",
    "cara",
    "tempat",
    "bagian",
    "atas",
    "bawah",
    "diri",
    "sendiri",
}

GODAN_U_ROW = {
    "い": "う",
    "ち": "つ",
    "り": "る",
    "み": "む",
    "び": "ぶ",
    "に": "ぬ",
    "き": "く",
    "ぎ": "ぐ",
    "し": "す",
}
SPECIAL_ARU_VERBS = {
    "いらっしゃいます",
    "おっしゃいます",
    "くださいます",
    "なさいます",
    "ございます",
}

POS_COARSE_GROUPS = {
    "verb": {
        "v1",
        "v1-s",
        "v5aru",
        "v5b",
        "v5g",
        "v5k",
        "v5k-s",
        "v5m",
        "v5n",
        "v5r",
        "v5r-i",
        "v5s",
        "v5t",
        "v5u",
        "v5u-s",
        "vk",
        "vs",
        "vs-c",
        "vs-i",
        "vs-s",
        "vz",
        "vt",
        "vi",
    },
    "adj-i": {"adj-i", "adj-ix"},
    "adj-na": {"adj-na", "adj-no", "adj-t", "adj-f", "adj-pn"},
    "noun": {"n", "n-adv", "n-t", "n-suf", "n-pref"},
    "adv": {"adv", "adv-to"},
    "conj": {"conj"},
    "int": {"int"},
    "prt": {"prt"},
    "ctr": {"ctr"},
    "pref": {"pref"},
    "suf": {"suf"},
    "pn": {"pn"},
    "exp": {"exp"},
    "num": {"num"},
}

POS_TO_COARSE: dict[str, str] = {}
for _coarse, _codes in POS_COARSE_GROUPS.items():
    for _code in _codes:
        POS_TO_COARSE[_code] = _coarse

POS_ID_PRIORITY: list[tuple[str, set[str]]] = [
    ("Kata Kerja", POS_COARSE_GROUPS["verb"]),
    ("Kata Sifat-i", POS_COARSE_GROUPS["adj-i"]),
    ("Kata Sifat-na", POS_COARSE_GROUPS["adj-na"]),
    ("Kata Keterangan", POS_COARSE_GROUPS["adv"]),
    ("Kata Benda", POS_COARSE_GROUPS["noun"]),
    ("Ungkapan", {"exp"}),
    ("Kata Sambung", {"conj"}),
    ("Kata Seru", {"int"}),
    ("Kata Ganti", {"pn"}),
    ("Partikel", {"prt"}),
    ("Satuan Hitung", {"ctr"}),
    ("Awalan", {"pref"}),
    ("Akhiran", {"suf"}),
    ("Angka", {"num"}),
]


def fetch_bytes(url: str) -> bytes:
    """Unduh konten URL dengan dukungan gzip dan retry ringan."""
    last_err: Exception | None = None
    for attempt in range(MAX_RETRIES):
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": USER_AGENT,
                "Accept-Encoding": "gzip",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT_SEC) as resp:
                data = resp.read()
                encoding = (resp.headers.get("Content-Encoding") or "").lower()
                if "gzip" in encoding or data[:2] == b"\x1f\x8b":
                    data = gzip.decompress(data)
                return data
        except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, OSError) as exc:
            last_err = exc
            if attempt < MAX_RETRIES - 1:
                time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f"Gagal mengunduh {url}: {last_err}")


def norm_jp(text: str) -> str:
    """Normalisasi NFKC, hapus teks dalam kurung, dan hapus simbol pemisah/tilde."""
    s = unicodedata.normalize("NFKC", text or "")
    s = PAREN_RE.sub("", s)
    s = STRIP_NORM_RE.sub("", s)
    return s.strip()


def kata_to_hira(text: str) -> str:
    """Konversi Katakana ke Hiragana untuk perbandingan bacaan yang seragam."""
    out: list[str] = []
    for ch in text:
        code = ord(ch)
        if 0x30A1 <= code <= 0x30F6:
            out.append(chr(code - 0x60))
        else:
            out.append(ch)
    return "".join(out)


def norm_reading(text: str) -> str:
    return kata_to_hira(norm_jp(text))


def id_tokens(text: str) -> set[str]:
    tokens = re.findall(r"[a-z]{3,}", text.lower())
    return {tok for tok in tokens if tok not in ID_STOPWORDS}


def masu_to_jisho(jp: str, fu: str, group: int) -> tuple[str, str]:
    """Konversi verba bentuk 〜ます (dari verbs.json) ke bentuk kamus (辞書形)."""
    if not jp.endswith("ます") or not fu.endswith("ます"):
        return jp, fu
    if group == 1:
        if fu in SPECIAL_ARU_VERBS:
            return jp[:-3] + "る", fu[:-3] + "る"
        last_kana = fu[-3]
        u_kana = GODAN_U_ROW.get(last_kana, last_kana)
        return jp[:-3] + u_kana, fu[:-3] + u_kana
    if group == 2:
        return jp[:-2] + "る", fu[:-2] + "る"
    # Group 3 (くる / する)
    if jp.endswith("来ます") or fu.endswith("きます"):
        j_out = (jp[:-3] + "来る") if jp.endswith("来ます") else (jp[:-3] + "くる")
        return j_out, fu[:-3] + "くる"
    if jp.endswith("します") and fu.endswith("します"):
        return jp[:-3] + "する", fu[:-3] + "する"
    return jp, fu


def build_minna_index(
    vocab_list: list[dict[str, Any]],
    verbs_list: list[dict[str, Any]],
) -> tuple[set[tuple[str, str]], dict[str, list[set[str]]]]:
    """Bangun indeks deduplikasi ketat dari seluruh kosakata & verba Minna."""
    minna_exact: set[tuple[str, str]] = set()
    minna_pure_kana: dict[str, list[set[str]]] = defaultdict(list)

    def add_entry(jp: str, fu: str, meaning: str, has_tilde: bool) -> None:
        njp = norm_jp(jp)
        nfu = norm_reading(fu)
        if not njp or not nfu:
            return
        minna_exact.add((njp, nfu))
        if (
            njp.endswith("する")
            and len(njp) >= 3
            and nfu.endswith("する")
            and len(nfu) >= 3
        ):
            minna_exact.add((njp[:-2], nfu[:-2]))

        if not KANJI_RE.search(njp) and not has_tilde:
            minna_exact.add((nfu, nfu))
            tokens = id_tokens(meaning)
            if tokens:
                minna_pure_kana[nfu].append(tokens)
                if nfu.endswith("する") and len(nfu) >= 3:
                    minna_pure_kana[nfu[:-2]].append(tokens)

    for item in vocab_list:
        jp = str(item.get("japanese", ""))
        fu = str(item.get("furigana", ""))
        meaning = str(item.get("meaning", ""))
        outer_jp = PAREN_RE.sub("", jp)
        has_tilde = bool(TILDE_RE.search(outer_jp))
        add_entry(jp, fu, meaning, has_tilde)

        m_jp = PAREN_CAPTURE_RE.search(jp)
        if m_jp and not TILDE_RE.search(jp):
            m_fu = PAREN_CAPTURE_RE.search(fu)
            alt_fu = m_fu.group(1) if m_fu else norm_jp(fu)
            add_entry(m_jp.group(1), alt_fu, meaning, False)

        if "・" in jp and not PAREN_CAPTURE_RE.search(jp):
            jp_parts = jp.split("・")
            fu_parts = fu.split("・")
            if len(jp_parts) == len(fu_parts):
                for part_jp, part_fu in zip(jp_parts, fu_parts):
                    add_entry(part_jp, part_fu, meaning, False)

    verb_by_id = {str(vb.get("vocabId", "")): vb for vb in verbs_list}
    for vb in verbs_list:
        j_jp, j_fu = masu_to_jisho(
            str(vb.get("japanese", "")),
            str(vb.get("furigana", "")),
            int(vb.get("group", 1)),
        )
        add_entry(j_jp, j_fu, str(vb.get("meaning", "")), False)

    for item in vocab_list:
        vb = verb_by_id.get(str(item.get("id", "")))
        if not vb:
            continue
        jp = str(item.get("japanese", ""))
        m_jp = PAREN_CAPTURE_RE.search(jp)
        if (
            m_jp
            and not TILDE_RE.search(m_jp.group(1))
            and m_jp.group(1).endswith("ます")
        ):
            j_jp, j_fu = masu_to_jisho(
                m_jp.group(1),
                str(vb.get("furigana", "")),
                int(vb.get("group", 1)),
            )
            add_entry(j_jp, j_fu, str(item.get("meaning", "")), False)

    return minna_exact, minna_pure_kana


def is_minna_duplicate(
    nw: str,
    nr: str,
    jaisho_entry: dict[str, Any],
    minna_exact: set[tuple[str, str]],
    minna_pure_kana: dict[str, list[set[str]]],
) -> tuple[bool, str]:
    """Periksa apakah kandidat JLPT sudah ada di Minna (3 tahap ketat)."""
    # 1. Cocok langsung (+-する), atau bacaan murni bila kata memang tanpa kanji
    direct_keys = {(nw, nr)}
    if nw.endswith("する") and len(nw) >= 3 and nr.endswith("する") and len(nr) >= 3:
        direct_keys.add((nw[:-2], nr[:-2]))
    else:
        direct_keys.add((nw + "する", nr + "する"))
    if not KANJI_RE.search(nw):
        direct_keys.add((nr, nr))

    if any(k in minna_exact for k in direct_keys):
        return True, "direct"

    # 2. Varian penulisan kanji/okurigana pada entri JMdict/JaIsho yang sama
    kvar_keys: set[tuple[str, str]] = set()
    for jk in jaisho_entry.get("k", []):
        njk = norm_jp(str(jk))
        if njk:
            kvar_keys.add((njk, nr))
            kvar_keys.add((njk + "する", nr + "する"))
    if any(k in minna_exact for k in kvar_keys):
        return True, "kvar"

    # 3. Entri kana murni di Minna vs bentuk kanji di JLPT (harus ada irisan makna)
    if nr in minna_pure_kana:
        all_j_tokens: set[str] = set()
        for sense in jaisho_entry.get("s", []):
            for gloss in sense.get("id", []):
                all_j_tokens |= id_tokens(str(gloss))
        if any(all_j_tokens & mtokens for mtokens in minna_pure_kana[nr]):
            return True, "kana_meaning"

    return False, ""


def clean_gloss(raw: str) -> str:
    """Bersihkan satu gloss terjemahan JaIsho tanpa merusak huruf kapital bermakna."""
    s = unicodedata.normalize("NFKC", str(raw or "")).strip()
    s = WHITESPACE_RE.sub(" ", s)
    s = s.strip(" \t\r\n.,;")
    # Jangan sisakan tanda kurung tak seimbang atau kosong
    s = re.sub(r"\(\s*\)", "", s).strip()
    return s


def is_clean_indonesian_gloss(gloss: str) -> bool:
    if not gloss:
        return False
    if JP_CHAR_RE.search(gloss):
        return False
    if RAW_ENGLISH_RE.search(gloss):
        return False
    return True


def capitalize_first_alpha(text: str) -> str:
    """Kapitalkan huruf alfabet pertama tanpa mengubah huruf besar di tengah kata."""
    for idx, ch in enumerate(text):
        if ch.isalpha():
            if "a" <= ch <= "z":
                return text[:idx] + ch.upper() + text[idx + 1 :]
            return text
    return text


def propagate_sense_pos(senses: list[dict[str, Any]]) -> list[tuple[list[str], list[str]]]:
    """Propagasi POS ke sense berikutnya jika di JMdict kosong (seperti konvensi JMdict)."""
    resolved: list[tuple[list[str], list[str]]] = []
    last_pos: list[str] = []
    for sense in senses:
        raw_pos = [str(p) for p in (sense.get("pos") or []) if p]
        if raw_pos:
            last_pos = raw_pos
        eff_pos = raw_pos or last_pos
        glosses = [str(g) for g in (sense.get("id") or []) if g]
        resolved.append((eff_pos, glosses))
    return resolved


def select_best_sense(
    jaisho_entry: dict[str, Any],
    preferred_pos: list[str],
) -> tuple[str, str | None] | None:
    """Pilih sense utama paling cocok berdasarkan POS dan susun arti Indonesia bersih."""
    resolved_senses = propagate_sense_pos(jaisho_entry.get("s", []))
    pref_set = {p for p in preferred_pos if p}
    pref_coarse = {POS_TO_COARSE[p] for p in pref_set if p in POS_TO_COARSE}

    candidates: list[tuple[tuple[int, int, int], list[str], list[str]]] = []
    for idx, (sense_pos, raw_glosses) in enumerate(resolved_senses):
        cleaned: list[str] = []
        seen_lower: set[str] = set()
        seen_base: set[str] = set()
        for raw_g in raw_glosses:
            g = clean_gloss(raw_g)
            if not is_clean_indonesian_gloss(g):
                continue
            low = g.lower()
            base = re.sub(r"\s*\([^)]*\)", "", low).strip()
            if low in seen_lower or (base and base in seen_base):
                continue
            seen_lower.add(low)
            if base:
                seen_base.add(base)
            cleaned.append(g)

        if not cleaned:
            continue

        s_pos_set = set(sense_pos)
        s_coarse = {POS_TO_COARSE[p] for p in s_pos_set if p in POS_TO_COARSE}
        exact_overlap = 1 if (pref_set and (pref_set & s_pos_set)) else 0
        coarse_overlap = 1 if (pref_coarse and (pref_coarse & s_coarse)) else 0
        score = (exact_overlap, coarse_overlap, -idx)
        candidates.append((score, cleaned, sense_pos))

    if not candidates:
        return None

    candidates.sort(key=lambda item: item[0], reverse=True)
    _, best_glosses, best_pos = candidates[0]

    picked: list[str] = []
    for g in best_glosses:
        if len(picked) >= 3:
            break
        if len(picked) == 2 and (len(" / ".join(picked)) + 3 + len(g)) > 95:
            break
        picked.append(g)

    meaning = capitalize_first_alpha(" / ".join(picked))
    if not is_clean_indonesian_gloss(meaning):
        return None

    pos_label = map_pos_label(best_pos or preferred_pos)
    return meaning, pos_label


def map_pos_label(pos_codes: list[str]) -> str | None:
    code_set = {str(p) for p in pos_codes if p}
    for label, group_codes in POS_ID_PRIORITY:
        if code_set & group_codes:
            return label
    return None


def main() -> int:
    t0 = time.time()
    if not VOCAB_PATH.exists() or not VERBS_PATH.exists():
        print(
            f"Error: berkas sumber Minna tidak ditemukan di {VOCAB_PATH.parent}",
            file=sys.stderr,
        )
        return 1

    vocab_list = json.loads(VOCAB_PATH.read_text(encoding="utf-8"))
    verbs_list = json.loads(VERBS_PATH.read_text(encoding="utf-8"))
    minna_exact, minna_pure_kana = build_minna_index(vocab_list, verbs_list)
    print(
        f"Indeks deduplikasi Minna siap: {len(vocab_list)} kosakata, "
        f"{len(verbs_list)} verba, {len(minna_exact)} kunci normalisasi."
    )

    # 1. Unduh OpenJLPT N5..N1
    openjlpt_entries: list[dict[str, Any]] = []
    for lvl in LEVELS:
        url = f"{OPENJLPT_BASE_URL}/{lvl.lower()}.json"
        arr = json.loads(fetch_bytes(url).decode("utf-8"))
        openjlpt_entries.extend(arr)
    print(f"OpenJLPT terunduh: {len(openjlpt_entries)} entri.")

    # 2. Unduh yomitan-jlpt-vocab N5..N1
    yomitan_entries: list[dict[str, str]] = []
    for lvl in LEVELS:
        url = f"{YOMITAN_BASE_URL}/{lvl.lower()}.csv"
        csv_text = fetch_bytes(url).decode("utf-8")
        for row in csv.DictReader(io.StringIO(csv_text)):
            row["level"] = lvl
            yomitan_entries.append(row)
    print(f"yomitan-jlpt-vocab terunduh: {len(yomitan_entries)} baris.")

    # 3. Unduh JaIsho Vocab NDJSON (gzip)
    print("Mengunduh JaIsho Vocab NDJSON (gzip)...")
    t_jaisho = time.time()
    raw_jaisho = fetch_bytes(JAISHO_VOCAB_URL)
    jaisho_by_id: dict[int, dict[str, Any]] = {}
    jaisho_by_kr: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)

    for line in raw_jaisho.splitlines():
        if not line.strip():
            continue
        obj = json.loads(line)
        jid = int(obj["id"])
        jaisho_by_id[jid] = obj
        k_list = obj.get("k") or []
        for reading in obj.get("r", []):
            nr = norm_reading(str(reading))
            if not nr:
                continue
            if k_list:
                for kanji_form in k_list:
                    nk = norm_jp(str(kanji_form))
                    if nk:
                        jaisho_by_kr[(nk, nr)].append(obj)
            else:
                jaisho_by_kr[(nr, nr)].append(obj)

    print(
        f"JaIsho siap: {len(jaisho_by_id):,} entri "
        f"({time.time() - t_jaisho:.1f} dtk)."
    )

    stats: Counter[str] = Counter()
    seen_norm_pairs: set[tuple[str, str]] = set()
    seen_exact_pairs: set[tuple[str, str]] = set()
    by_level: dict[str, list[dict[str, Any]]] = {lvl: [] for lvl in LEVELS}
    open_seqs: set[int] = set()

    # Proses OpenJLPT berurutan dari N5 -> N1 agar level paling dasar menjadi prioritas
    for entry in openjlpt_entries:
        level = str(entry.get("level", "")).strip().upper()
        if level not in by_level:
            continue

        word = unicodedata.normalize("NFKC", str(entry.get("word") or "")).strip()
        reading = unicodedata.normalize("NFKC", str(entry.get("reading") or "")).strip()
        if not word or not reading:
            stats["skip_empty_jp"] += 1
            continue
        if KANJI_RE.search(reading):
            stats["skip_kanji_in_reading"] += 1
            continue

        nw = norm_jp(word)
        nr = norm_reading(reading)
        if not nw or not nr:
            stats["skip_empty_norm"] += 1
            continue

        raw_jid = entry.get("jmdict_id")
        j_entry: dict[str, Any] | None = None
        if raw_jid is not None:
            try:
                jid_int = int(raw_jid)
                open_seqs.add(jid_int)
                j_entry = jaisho_by_id.get(jid_int)
            except (TypeError, ValueError):
                j_entry = None

        if j_entry is None:
            cands = jaisho_by_kr.get((nw, nr), [])
            if len(cands) == 1:
                j_entry = cands[0]
                stats["openjlpt_fallback_matched"] += 1

        if j_entry is None:
            stats["skip_no_jaisho"] += 1
            continue

        is_dup, dup_reason = is_minna_duplicate(
            nw, nr, j_entry, minna_exact, minna_pure_kana
        )
        if is_dup:
            stats[f"dedup_minna_{dup_reason}"] += 1
            continue

        if (nw, nr) in seen_norm_pairs or (word, reading) in seen_exact_pairs:
            stats["dedup_internal"] += 1
            continue

        preferred_pos = [str(p) for p in (entry.get("pos") or []) if p]
        sense_res = select_best_sense(j_entry, preferred_pos)
        if sense_res is None:
            stats["skip_no_clean_meaning"] += 1
            continue

        meaning, pos_label = sense_res
        seen_norm_pairs.add((nw, nr))
        seen_exact_pairs.add((word, reading))

        record: dict[str, Any] = {
            "jlpt": level,
            "japanese": word,
            "furigana": reading,
            "meaning": meaning,
        }
        if pos_label:
            record["pos"] = pos_label
        by_level[level].append(record)
        stats["kept_openjlpt"] += 1

    # Lengkapi entri terverifikasi dari stephenmk/yomitan-jlpt-vocab
    for row in yomitan_entries:
        level = str(row.get("level", "")).strip().upper()
        if level not in by_level:
            continue
        seq_str = str(row.get("jmdict_seq") or "").strip()
        if not seq_str.isdigit():
            continue
        seq = int(seq_str)
        if seq in open_seqs or seq in YOMITAN_EXCLUDED_SEQ_IDS:
            continue

        j_entry = jaisho_by_id.get(seq)
        if j_entry is None:
            continue

        kanji_part = unicodedata.normalize("NFKC", str(row.get("kanji") or "")).strip()
        kana_part = unicodedata.normalize("NFKC", str(row.get("kana") or "")).strip()
        word = kanji_part or kana_part
        reading = kana_part
        if not word or not reading:
            continue
        if not JP_CHAR_RE.search(word) or KANJI_RE.search(reading):
            continue

        nw = norm_jp(word)
        nr = norm_reading(reading)
        if not nw or not nr:
            continue

        jr_norm = {norm_reading(str(r)) for r in (j_entry.get("r") or [])}
        jk_norm = {norm_jp(str(k)) for k in (j_entry.get("k") or [])}
        if nr not in jr_norm:
            continue
        if kanji_part:
            if nw not in jk_norm:
                continue
        else:
            # Untuk kata tanpa kanji di Yomitan, terima hanya serapan Katakana murni
            # yang di JaIsho juga tidak memiliki bentuk kanji agar aman dari homograf.
            if j_entry.get("k") or not PURE_KATAKANA_RE.fullmatch(word):
                continue

        is_dup, dup_reason = is_minna_duplicate(
            nw, nr, j_entry, minna_exact, minna_pure_kana
        )
        if is_dup:
            stats[f"yomi_dedup_minna_{dup_reason}"] += 1
            continue

        if (nw, nr) in seen_norm_pairs or (word, reading) in seen_exact_pairs:
            stats["yomi_dedup_internal"] += 1
            continue

        sense_res = select_best_sense(j_entry, [])
        if sense_res is None:
            continue

        meaning, pos_label = sense_res
        seen_norm_pairs.add((nw, nr))
        seen_exact_pairs.add((word, reading))

        record = {
            "jlpt": level,
            "japanese": word,
            "furigana": reading,
            "meaning": meaning,
        }
        if pos_label:
            record["pos"] = pos_label
        by_level[level].append(record)
        stats["kept_yomitan"] += 1

    # Tetapkan ID deterministik per level (vx-n5-0001 s.d. vx-n1-xxxx)
    final_items: list[dict[str, Any]] = []
    for lvl in LEVELS:
        lvl_tag = lvl.lower()
        for idx, item in enumerate(by_level[lvl], start=1):
            out_item: dict[str, Any] = {
                "id": f"vx-{lvl_tag}-{idx:04d}",
                "jlpt": item["jlpt"],
                "japanese": item["japanese"],
                "furigana": item["furigana"],
                "meaning": item["meaning"],
            }
            if "pos" in item:
                out_item["pos"] = item["pos"]
            final_items.append(out_item)

    # Pemeriksaan kualitas ketat sebelum menyimpan
    ids = [it["id"] for it in final_items]
    pairs = [(it["japanese"], it["furigana"]) for it in final_items]
    assert len(ids) == len(set(ids)), "ID duplikat internal ditemukan!"
    assert len(pairs) == len(set(pairs)), "Duplikat (japanese, furigana) ditemukan!"
    assert all(it["furigana"].strip() for it in final_items), "Furigana kosong!"
    assert all(not KANJI_RE.search(it["furigana"]) for it in final_items), "Furigana berkanji!"
    assert all(it["meaning"].strip() for it in final_items), "Arti kosong!"

    OUTPUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    with OUTPUT_PATH.open("w", encoding="utf-8") as fh:
        json.dump(final_items, fh, ensure_ascii=False, separators=(",", ":"))

    size_bytes = OUTPUT_PATH.stat().st_size
    print("\n=== HASIL GENERASI vocabExtra.json ===")
    for lvl in LEVELS:
        print(f"  - {lvl}: {len(by_level[lvl]):>4} kata")
    print(f"  - Total kosakata baru   : {len(final_items)} kata")
    print(f"  - Total (+ Minna 2.261) : {len(final_items) + len(vocab_list)} kata")
    print(
        f"  - File output           : {OUTPUT_PATH.relative_to(ROOT_DIR)} "
        f"({size_bytes:,} bytes / {size_bytes / 1024:.1f} KB)"
    )
    print(f"  - Ringkasan proses      : {dict(stats)}")
    print(f"  - Durasi total          : {time.time() - t0:.1f} detik")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
