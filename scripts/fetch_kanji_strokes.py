#!/usr/bin/env python3
"""
Unduh data path SVG urutan goresan resmi dari repositori KanjiVG
untuk seluruh karakter kanji di src/data/kanji.json, lalu simpan dalam
format JSON ringkas `{ [kanjiChar]: string[] }` di src/data/kanjiStrokes.json.

Atribusi KanjiVG:
Data urutan goresan berasal dari proyek KanjiVG oleh Ulrich Apel
(http://kanjivg.tagaini.net), berlisensi Creative Commons
Attribution-Share Alike 3.0 (CC BY-SA 3.0).
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import random
import re
import sys
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
KANJI_JSON_PATH = ROOT_DIR / "src" / "data" / "kanji.json"
OUTPUT_JSON_PATH = ROOT_DIR / "src" / "data" / "kanjiStrokes.json"

KANJIVG_BASE_URL = "https://raw.githubusercontent.com/KanjiVG/kanjivg/master/kanji"
MAX_WORKERS = 6
REQUEST_TIMEOUT_SEC = 20
MAX_RETRIES = 5
MIN_DELAY_SEC = 0.04
USER_AGENT = "HaruSensei-KanjiVGFetcher/1.0 (+https://github.com/KanjiVG/kanjivg)"

STROKE_ID_SUFFIX_RE = re.compile(r"-s(\d+)$")


def parse_kanjivg_strokes(svg_text: str) -> list[str]:
    """Ekstrak daftar atribut `d` path SVG sesuai urutan goresan KanjiVG."""
    root = ET.fromstring(svg_text)

    # Prioritaskan grup StrokePaths resmi KanjiVG agar elemen lain (jika ada) terabaikan.
    stroke_container: ET.Element | None = None
    for elem in root.iter():
        elem_id = elem.attrib.get("id", "")
        if elem.tag.endswith("g") and elem_id.startswith("kvg:StrokePaths_"):
            stroke_container = elem
            break

    search_root = stroke_container if stroke_container is not None else root

    raw_paths: list[tuple[int, str, str]] = []
    for idx, elem in enumerate(search_root.iter()):
        if not elem.tag.endswith("path"):
            continue
        d_val = (elem.attrib.get("d") or "").strip()
        if not d_val:
            continue
        path_id = elem.attrib.get("id", "")
        raw_paths.append((idx, path_id, d_val))

    if not raw_paths:
        raise ValueError("Tidak ditemukan elemen <path> dengan atribut d yang valid")

    parsed_indices: list[tuple[int, str]] = []
    all_have_suffix = True
    for _, path_id, d_val in raw_paths:
        match = STROKE_ID_SUFFIX_RE.search(path_id)
        if match:
            parsed_indices.append((int(match.group(1)), d_val))
        else:
            all_have_suffix = False
            break

    if all_have_suffix and parsed_indices:
        parsed_indices.sort(key=lambda item: item[0])
        return [d_val for _, d_val in parsed_indices]

    return [d_val for _, _, d_val in raw_paths]


def fetch_kanji_strokes(char: str) -> tuple[str, list[str] | None, str | None]:
    """Unduh dan parse file SVG KanjiVG untuk satu karakter kanji."""
    hex5 = f"{ord(char):05x}"
    url = f"{KANJIVG_BASE_URL}/{hex5}.svg"
    headers = {"User-Agent": USER_AGENT}

    last_error: str | None = None
    for attempt in range(MAX_RETRIES):
        time.sleep(random.uniform(MIN_DELAY_SEC, MIN_DELAY_SEC * 2))
        req = urllib.request.Request(url, headers=headers)
        retry_delay: float | None = None
        try:
            with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT_SEC) as resp:
                svg_bytes = resp.read()
            svg_text = svg_bytes.decode("utf-8")
            strokes = parse_kanjivg_strokes(svg_text)
            if not strokes:
                raise ValueError("Daftar goresan kosong")
            return char, strokes, None
        except urllib.error.HTTPError as exc:
            last_error = f"HTTP {exc.code} ({url})"
            if exc.code == 404:
                break
            if exc.code == 429 or 500 <= exc.code < 600:
                retry_after = exc.headers.get("Retry-After") if exc.headers else None
                if retry_after and retry_after.strip().isdigit():
                    retry_delay = min(60.0, float(retry_after.strip()))
            elif 400 <= exc.code < 500 and exc.code != 403:
                break
        except (urllib.error.URLError, TimeoutError, ET.ParseError, ValueError) as exc:
            last_error = f"{type(exc).__name__}: {exc}"

        if attempt < MAX_RETRIES - 1:
            if retry_delay is None:
                retry_delay = min(
                    30.0, 1.5 * (2**attempt) + random.uniform(0.2, 0.8)
                )
            time.sleep(retry_delay)

    return char, None, last_error


def load_existing_strokes() -> dict[str, list[str]]:
    """Muat cache kanjiStrokes.json yang sudah ada untuk mode inkremental."""
    if not OUTPUT_JSON_PATH.exists():
        return {}
    try:
        with OUTPUT_JSON_PATH.open("r", encoding="utf-8") as fh:
            raw = json.load(fh)
    except (OSError, json.JSONDecodeError):
        return {}
    if not isinstance(raw, dict):
        return {}

    valid: dict[str, list[str]] = {}
    for ch, paths in raw.items():
        if (
            isinstance(ch, str)
            and ch
            and isinstance(paths, list)
            and len(paths) > 0
            and all(isinstance(p, str) and p.strip() for p in paths)
        ):
            valid[ch] = [p.strip() for p in paths]
    return valid


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Unduh data urutan goresan KanjiVG secara inkremental."
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Unduh ulang seluruh kanji dan abaikan cache kanjiStrokes.json.",
    )
    return parser.parse_args(argv)


def main() -> int:
    args = parse_args()

    if not KANJI_JSON_PATH.exists():
        print(f"Error: berkas sumber tidak ditemukan: {KANJI_JSON_PATH}", file=sys.stderr)
        return 1

    with KANJI_JSON_PATH.open("r", encoding="utf-8") as fh:
        kanji_entries = json.load(fh)

    ordered_chars: list[str] = []
    seen: set[str] = set()
    for entry in kanji_entries:
        ch = entry.get("character", "")
        if ch and ch not in seen:
            seen.add(ch)
            ordered_chars.append(ch)

    total = len(ordered_chars)
    existing_map: dict[str, list[str]] = {} if args.force else load_existing_strokes()
    to_fetch = [ch for ch in ordered_chars if ch not in existing_map]
    skipped_count = total - len(to_fetch)

    print(f"Membaca {total} karakter kanji dari {KANJI_JSON_PATH.relative_to(ROOT_DIR)}...")
    if args.force:
        print(f"Mode --force aktif: mengunduh ulang {len(to_fetch)} kanji.")
    else:
        print(
            f"Mode inkremental: {skipped_count} kanji sudah ada di cache (dilewati), "
            f"{len(to_fetch)} kanji akan diunduh."
        )

    fetched_map: dict[str, list[str]] = {}
    failures: list[tuple[str, str]] = []

    if to_fetch:
        print(
            f"Mengunduh {len(to_fetch)} SVG KanjiVG "
            f"({MAX_WORKERS} worker, maks {MAX_RETRIES} percobaan)..."
        )
        processed = 0
        with concurrent.futures.ThreadPoolExecutor(max_workers=MAX_WORKERS) as executor:
            future_to_char = {
                executor.submit(fetch_kanji_strokes, ch): ch for ch in to_fetch
            }
            for future in concurrent.futures.as_completed(future_to_char):
                char, strokes, err = future.result()
                processed += 1
                if strokes is not None:
                    fetched_map[char] = strokes
                else:
                    failures.append((char, err or "Kesalahan tidak diketahui"))
                if processed % 100 == 0 or processed == len(to_fetch):
                    print(
                        f"  Progres unduhan: {processed}/{len(to_fetch)} "
                        f"(berhasil: {len(fetched_map)}, gagal: {len(failures)})"
                    )

    combined_map = {**existing_map, **fetched_map}
    ordered_result = {
        char: combined_map[char] for char in ordered_chars if char in combined_map
    }

    OUTPUT_JSON_PATH.parent.mkdir(parents=True, exist_ok=True)
    with OUTPUT_JSON_PATH.open("w", encoding="utf-8") as fh:
        json.dump(ordered_result, fh, ensure_ascii=False, separators=(",", ":"))

    success_count = len(ordered_result)
    success_pct = (success_count / total * 100.0) if total else 0.0
    total_strokes = sum(len(paths) for paths in ordered_result.values())
    file_size_bytes = OUTPUT_JSON_PATH.stat().st_size
    file_size_kb = file_size_bytes / 1024.0
    file_size_mib = file_size_bytes / (1024.0 * 1024.0)

    print("\n=== LAPORAN KANJIVG ===")
    print(f"Total kanji sumber : {total}")
    print(f"Sudah ada (cache)  : {skipped_count}")
    print(f"Baru diunduh       : {len(fetched_map)}/{len(to_fetch)}")
    print(f"Total tersedia     : {success_count}/{total} ({success_pct:.1f}%)")
    print(f"Total goresan SVG  : {total_strokes}")
    print(
        f"File output        : {OUTPUT_JSON_PATH.relative_to(ROOT_DIR)} "
        f"({file_size_bytes:,} bytes / {file_size_kb:.2f} KB / {file_size_mib:.2f} MiB)"
    )

    if failures:
        failures.sort(key=lambda item: ordered_chars.index(item[0]))
        print(f"Gagal/tidak ada    : {len(failures)} kanji")
        for ch, reason in failures:
            print(f"  - {ch} (U+{ord(ch):04X}): {reason}")
    else:
        print("Gagal/tidak ada    : 0 kanji")

    return 0 if success_count > 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
