#!/usr/bin/env python3
"""
Ekstraktor otomatis daftar Kanji JLPT (N5, N4, N3, N2, N1) dari raw_data/Kanji_JLPT.pdf
ke src/data/kanji.json sesuai skema KanjiItem pada src/types/learning.ts.
"""

from __future__ import annotations

import json
import re
import subprocess
import unicodedata
from collections import Counter
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
PDF_PATH = ROOT_DIR / "raw_data" / "Kanji_JLPT.pdf"
OUTPUT_PATH = ROOT_DIR / "src" / "data" / "kanji.json"

# Beberapa kanji di PDF tersimpan sebagai CJK Radicals Supplement (U+2E80..U+2EFF)
RADICAL_FIX = {
    "⺠": "民",
    "⻄": "西",
    "⻑": "長",
    "⻘": "青",
    "⻭": "歯",
}

# Mapping Bab Minna no Nihongo 1 (Bab 1 & Bab 2) agar halaman Path tetap lengkap
MINNA_CHAPTER_MAP = {
    "私": 1,
    "人": 1,
    "日": 1,
    "先": 1,
    "生": 1,
    "学": 1,
    "本": 2,
    "語": 2,
    "何": 2,
    "時": 2,
    "新": 2,
    "車": 2,
}

JP_CHAR_RE = re.compile(r"[\u3040-\u30ff\u4e00-\u9fff]")
KANJI_CHAR_RE = re.compile(r"[\u4e00-\u9fff]")
EXAMPLE_RE = re.compile(
    r"^([^\s()]+(?:\s+[^\s()]+)?)\s*\(([^)]+)\)\s*(?:[-–—=])\s*(.+)$"
)
NO_READING_EXAMPLE_RE = re.compile(r"^([\u3040-\u30ff\u4e00-\u9fffー・]+)\s*=\s*(.+)$")
MULTI_EXAMPLE_SPLIT_RE = re.compile(
    r"(?<=\S)\s+(?=[\u3040-\u30ff\u4e00-\u9fff]+[^\s()]*\s*\([^)]+\)\s*[-–—=])"
)
BASE_PRESERVED_LEVELS = ("N5", "N4", "N3")
ALL_LEVELS = ("N5", "N4", "N3", "N2", "N1")


def normalize_text(text: str) -> str:
    s = unicodedata.normalize("NFKC", text)
    for src, dst in RADICAL_FIX.items():
        s = s.replace(src, dst)
    # Rapikan spasi sebelum tanda hubung kata ulang Indonesia, mis. "berturut -turut"
    s = re.sub(r"([A-Za-z0-9])\s+-([A-Za-z0-9])", r"\1-\2", s)
    return s.strip()


def join_visual_lines(ws: list[dict[str, Any]]) -> list[str]:
    if not ws:
        return []
    ordered = sorted(ws, key=lambda z: (z["top"], z["left"]))
    lines: list[list[dict[str, Any]]] = []
    current = [ordered[0]]
    for w in ordered[1:]:
        if abs(w["top"] - current[0]["top"]) <= 4.5:
            current.append(w)
        else:
            lines.append(current)
            current = [w]
    lines.append(current)

    output: list[str] = []
    for line_words in lines:
        line_words.sort(key=lambda z: z["left"])
        joined = " ".join(w["text"] for w in line_words)
        joined = re.sub(r"([A-Za-z0-9])\s+-([A-Za-z0-9])", r"\1-\2", joined)
        joined = re.sub(r"\s{2,}", " ", joined).strip()
        if joined:
            output.append(joined)
    return output


def join_wrapped_text(lines: list[str]) -> str:
    if not lines:
        return ""
    result = lines[0].strip()
    for raw in lines[1:]:
        part = raw.strip()
        if not part:
            continue
        if result.endswith("/"):
            result += part
        else:
            result += " " + part
    return result


def parse_reading_list(segment: str) -> list[str]:
    segment = segment.strip()
    if not segment or segment == "-":
        return []

    results: list[str] = []
    for raw_part in segment.split(","):
        part = raw_part.strip()
        if not part or part == "-":
            continue
        # Hapus romaji di dalam tanda kurung ASCII, pertahankan okurigana kana seperti ひと(つ)
        cleaned = re.sub(r"\s*\([A-Za-z0-9\s'\-,./]+\)", "", part).strip()
        # Hapus tanda kurung yang membungkus seluruh kata jika bukan okurigana
        if cleaned.startswith("(") and cleaned.endswith(")"):
            cleaned = cleaned[1:-1].strip()
        if cleaned and cleaned != "-" and cleaned not in results:
            results.append(cleaned)
    return results


def parse_cara_baca(lines: list[str]) -> tuple[list[str], list[str]]:
    full = " ".join(lines)
    on_match = re.search(r"On:\s*(.*?)(?=Kun:|$)", full)
    kun_match = re.search(r"Kun:\s*(.*)$", full)

    onyomi = parse_reading_list(on_match.group(1)) if on_match else []
    kunyomi = parse_reading_list(kun_match.group(1)) if kun_match else []
    return onyomi, kunyomi


def merge_wrapped_example_lines(lines: list[str]) -> list[str]:
    merged: list[str] = []
    new_example_start = re.compile(
        r"^(?:[\u3040-\u30ff\u4e00-\u9fff][^\n()]*\([^)]*\)|[\u3040-\u30ff\u4e00-\u9fffー・]+\s*=\s*\S)"
    )

    for raw in lines:
        line = raw.strip()
        if not line:
            continue

        if not merged:
            merged.append(line)
            continue

        prev = merged[-1]
        unclosed_paren = prev.count("(") > prev.count(")")
        ends_with_sep = prev.endswith(("-", "–", "—", "=", "gunakan:", "/"))

        if unclosed_paren:
            if JP_CHAR_RE.search(prev[-1]) and JP_CHAR_RE.search(line[0]):
                merged[-1] = prev + line
            else:
                merged[-1] = prev + " " + line
        elif ends_with_sep or not new_example_start.match(line):
            if prev.endswith("/"):
                merged[-1] = prev + line
            else:
                merged[-1] = prev + " " + line
        else:
            merged.append(line)

    return merged


def clean_reading_inside_parens(raw_reading: str) -> str:
    # Format umumnya "ひとり, hitori" -> ambil bagian kana sebelum koma romaji
    parts = [p.strip() for p in raw_reading.split(",") if p.strip()]
    jp_parts = [p for p in parts if JP_CHAR_RE.search(p)]
    if jp_parts:
        return jp_parts[0]
    return parts[0] if parts else raw_reading.strip()


def parse_examples(lines: list[str]) -> list[dict[str, str]]:
    merged_lines = merge_wrapped_example_lines(lines)

    expanded_lines: list[str] = []
    for line in merged_lines:
        # Tangani catatan koreksi editorial seperti "... gunakan: 感情 (かんじょう, kanjou) - emosi"
        if "gunakan:" in line:
            line = line.split("gunakan:", 1)[1].strip()
        if "ditulis " in line and "(" in line:
            # Mis. "アメリカ (amerika) - ditulis 米国 (べいこく, beikoku) - Amerika Serikat"
            idx = line.find("ditulis ")
            line = line[idx + len("ditulis ") :].strip()

        for sub in MULTI_EXAMPLE_SPLIT_RE.split(line):
            sub = sub.strip()
            if sub:
                expanded_lines.append(sub)

    examples: list[dict[str, str]] = []
    seen_pairs: set[tuple[str, str]] = set()

    for item in expanded_lines:
        # Tangani kasus langka dua contoh dalam satu baris dipisah koma (mis. No 44)
        if ", " in item and "=" in item:
            sub_chunks = [c.strip() for c in item.split(",") if "=" in c or " - " in c]
            if len(sub_chunks) > 1 and all(
                EXAMPLE_RE.match(c) or NO_READING_EXAMPLE_RE.match(c) for c in sub_chunks
            ):
                pass  # Ditangani lewat rekursi kecil di bawah
        m = EXAMPLE_RE.match(item)
        if m:
            word = m.group(1).strip()
            reading = clean_reading_inside_parens(m.group(2))
            if not KANJI_CHAR_RE.search(word) and not JP_CHAR_RE.search(reading):
                reading = word
            meaning = m.group(3).strip().rstrip(".")
            # Jika di bagian meaning masih menempel contoh lain dengan `=`, pisahkan bersih
            extra_match = re.match(
                r"^([^,]+),\s*([\u3040-\u30ff\u4e00-\u9fff]+)\s*=\s*(.+)$",
                meaning,
            )
            if extra_match:
                meaning = extra_match.group(1).strip()
                extra_word = extra_match.group(2).strip()
                extra_meaning = extra_match.group(3).strip().rstrip(".")
                if (word, reading) not in seen_pairs:
                    examples.append(
                        {"word": word, "reading": reading, "meaning": meaning}
                    )
                    seen_pairs.add((word, reading))
                if (extra_word, extra_word) not in seen_pairs:
                    examples.append(
                        {
                            "word": extra_word,
                            "reading": extra_word,
                            "meaning": extra_meaning,
                        }
                    )
                    seen_pairs.add((extra_word, extra_word))
                continue

            if word and meaning and (word, reading) not in seen_pairs:
                examples.append(
                    {"word": word, "reading": reading, "meaning": meaning}
                )
                seen_pairs.add((word, reading))
            continue

        m_no_read = NO_READING_EXAMPLE_RE.match(item)
        if m_no_read:
            word = m_no_read.group(1).strip()
            meaning = m_no_read.group(2).strip().rstrip(".")
            if word and meaning and (word, word) not in seen_pairs:
                examples.append(
                    {"word": word, "reading": word, "meaning": meaning}
                )
                seen_pairs.add((word, word))

    return examples


def load_existing_base_kanji() -> list[dict[str, Any]]:
    """Muat entri N5-N3 yang sudah ada agar ID, chapter, dan isinya tetap utuh 100%."""
    if not OUTPUT_PATH.exists():
        return []
    with OUTPUT_PATH.open("r", encoding="utf-8") as fh:
        existing = json.load(fh)
    if not isinstance(existing, list):
        return []
    return [
        item
        for item in existing
        if isinstance(item, dict) and item.get("level") in BASE_PRESERVED_LEVELS
    ]


def extract_kanji() -> tuple[list[dict[str, Any]], int]:
    if not PDF_PATH.exists():
        raise FileNotFoundError(f"File PDF tidak ditemukan: {PDF_PATH}")

    tsv = subprocess.check_output(
        ["pdftotext", "-tsv", str(PDF_PATH), "-"],
        text=True,
    )

    words: list[dict[str, Any]] = []
    for line in tsv.splitlines()[1:]:
        parts = line.split("\t")
        if len(parts) < 12 or parts[0] != "5":
            continue
        text = normalize_text(parts[11])
        if not text:
            continue
        words.append(
            {
                "page": int(parts[1]),
                "left": float(parts[6]),
                "top": float(parts[7]),
                "width": float(parts[8]),
                "height": float(parts[9]),
                "text": text,
            }
        )

    by_page: dict[int, list[dict[str, Any]]] = {}
    for w in words:
        by_page.setdefault(w["page"], []).append(w)

    # Tentukan posisi pembatas level N5 / N4 / N3 / N2 / N1
    level_markers: list[tuple[int, float, str]] = []
    for w in words:
        if w["text"] in ALL_LEVELS and w["height"] > 12 and w["left"] > 380:
            level_markers.append((w["page"], w["top"], w["text"]))
    level_markers.sort()

    def get_level(page: int, top: float) -> str:
        lvl = "N5"
        for mp, mt, ml in level_markers:
            if (page > mp) or (page == mp and top >= mt):
                lvl = ml
        return lvl

    extracted: list[dict[str, Any]] = load_existing_base_kanji()
    has_base_n5_n3 = len(extracted) > 0
    seen_chars: set[str] = {str(item["character"]) for item in extracted}
    used_ids: set[str] = {str(item["id"]) for item in extracted}
    level_counters: Counter[str] = Counter(str(item["level"]) for item in extracted)
    skipped_duplicates = 0

    for page in sorted(by_page):
        pw = by_page[page]
        header_ys = [
            w["top"]
            for w in pw
            if w["text"] == "Kosakata"
            and w["height"] > 11.0
            and abs(w["left"] - 435.5) < 5
        ]
        title_ys = [
            w["top"]
            for w in pw
            if w["text"] == "JLPT"
            and w["height"] > 13.0
            and abs(w["left"] - 414.8) < 5
        ]
        skip_ys = header_ys + title_ys

        kanji_anchors = sorted(
            [w for w in pw if w["height"] > 18 and 65 <= w["left"] < 100],
            key=lambda x: x["top"],
        )
        no_tokens = sorted(
            [w for w in pw if w["left"] < 65 and re.fullmatch(r"\d+", w["text"])],
            key=lambda x: x["top"],
        )

        # Hitung batas atas (y_start) tiap baris terlebih dulu agar tidak tumpang tindih
        row_starts: list[float] = []
        anchor_tops: list[float] = []
        if len(kanji_anchors) == len(no_tokens):
            for nt, ka in zip(no_tokens, kanji_anchors):
                top_anchor = min(nt["top"], ka["top"])
                row_starts.append(top_anchor - 2.0)
                anchor_tops.append(top_anchor)
        else:
            for kw in kanji_anchors:
                nearby_no = [
                    nw for nw in no_tokens if -8 <= (kw["top"] - nw["top"]) <= 12
                ]
                top_anchor = min([kw["top"], *[nw["top"] for nw in nearby_no]])
                row_starts.append(top_anchor - 2.0)
                anchor_tops.append(top_anchor)

        for idx, kw in enumerate(kanji_anchors):
            y_start = row_starts[idx]
            y_end = row_starts[idx + 1] if idx + 1 < len(row_starts) else 9999.0

            for sy in skip_ys:
                if y_start < sy < y_end:
                    y_end = min(y_end, sy - 4.0)

            level = get_level(page, anchor_tops[idx])
            if has_base_n5_n3 and level in BASE_PRESERVED_LEVELS:
                continue

            row_words = [
                w
                for w in pw
                if y_start <= w["top"] < y_end
                and not any(abs(w["top"] - sy) < 4.5 for sy in skip_ys)
            ]

            char = kw["text"].strip()
            if not char or len(char) != 1:
                continue
            if char in seen_chars:
                skipped_duplicates += 1
                continue

            arti_words = [w for w in row_words if 100 <= w["left"] < 190]
            baca_words = [w for w in row_words if 190 <= w["left"] < 362]
            contoh_words = [w for w in row_words if 362 <= w["left"] < 574]
            ingat_words = [w for w in row_words if w["left"] >= 574]

            meaning = join_wrapped_text(join_visual_lines(arti_words))
            meaning = re.sub(r"\s+,", ",", meaning).strip()
            onyomi, kunyomi = parse_cara_baca(join_visual_lines(baca_words))
            examples = parse_examples(join_visual_lines(contoh_words))
            mnemonic = join_wrapped_text(join_visual_lines(ingat_words)).strip()

            if not meaning:
                raise ValueError(
                    f"Baris tidak lengkap untuk kanji {char} (halaman {page}): "
                    f"meaning={meaning!r}"
                )

            while True:
                level_counters[level] += 1
                new_id = f"k-{level.lower()}-{level_counters[level]:03d}"
                if new_id not in used_ids:
                    break
            used_ids.add(new_id)
            seen_chars.add(char)

            item: dict[str, Any] = {
                "id": new_id,
                "character": char,
                "level": level,
                "meaning": meaning,
                "onyomi": onyomi,
                "kunyomi": kunyomi,
                "examples": examples,
            }
            if char in MINNA_CHAPTER_MAP:
                item["chapter"] = MINNA_CHAPTER_MAP[char]
            if mnemonic:
                item["mnemonic"] = mnemonic

            extracted.append(item)

    return extracted, skipped_duplicates


def main() -> None:
    items, skipped_duplicates = extract_kanji()
    OUTPUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    with OUTPUT_PATH.open("w", encoding="utf-8") as f:
        json.dump(items, f, ensure_ascii=False, indent=2)
        f.write("\n")

    counts = Counter(item["level"] for item in items)
    print(f"Ekstraksi selesai -> {OUTPUT_PATH}")
    print(f"Total Kanji: {len(items)} (duplikat dilewati: {skipped_duplicates})")
    for lvl in ALL_LEVELS:
        print(f"  - {lvl}: {counts[lvl]}")

    samples = []
    for lvl in ALL_LEVELS:
        found = next((x for x in items if x["level"] == lvl), None)
        if found:
            samples.append(found)

    print("\nContoh Hasil Ekstraksi per Level:")
    for sample in samples:
        print(json.dumps(sample, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
