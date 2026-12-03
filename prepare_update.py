#!/usr/bin/env python3
"""Prepare a private, single-document revision for import.mjs --update."""
import argparse
from datetime import date
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import xml.etree.ElementTree as ET
import zipfile

CORPUS = "internal_regulations"
PARA = "{http://www.hancom.co.kr/hwpml/2011/paragraph}"
SECTION = "{http://www.hancom.co.kr/hwpml/2011/section}sec"
SECTION_PATH = re.compile(r"Contents/section(\d+)\.xml")
OLE = bytes.fromhex("d0cf11e0a1b11ae1")


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def paragraph_text(node):
    """Keep nested cell paragraphs in reading order without counting text twice."""
    if node.tag == PARA + "t":
        pieces = [node.text or ""]
        for child in node:
            pieces.extend([paragraph_text(child), child.tail or ""])
        return "".join(pieces)
    if node.tag in (PARA + "lineBreak", PARA + "tab"):
        return "\n" if node.tag == PARA + "lineBreak" else "\t"
    text = "".join(paragraph_text(child) for child in node)
    return text + "\n" if node.tag == PARA + "p" else text


def hwpx_sections(raw):
    sections = []
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        members = [(int(m[1]), item) for item in archive.infolist()
                   if (m := SECTION_PATH.fullmatch(item.filename))]
        if not members or len({i for i, _ in members}) != len(members):
            raise ValueError("HWPX 본문 구역을 확인할 수 없습니다.")
        for number, item in sorted(members, key=lambda pair: pair[0]):
            root = ET.fromstring(archive.read(item))
            if root.tag != SECTION:
                raise ValueError("HWPX 구역 XML 형식을 확인하세요.")
            # Only the enclosing paragraphs start a block. Nested table cell
            # paragraphs are already included in their enclosing paragraph.
            for position, paragraph in enumerate(root.findall(PARA + "p"), 1):
                value = paragraph_text(paragraph)
                if value.strip():
                    sections.append((f"section{number}.xml · 문단 {position}", value))
    return sections


def reviewed_passages(path, digest):
    data = read_json(path)
    if isinstance(data, dict):
        if data.get("sha256") != digest:
            raise ValueError("검토한 근거 묶음의 원본 해시가 다릅니다.")
        data = data.get("passages")
    if not isinstance(data, list) or not data:
        raise ValueError("검토한 근거 배열이 필요합니다.")
    for item in data:
        if (not isinstance(item, dict) or
            not all(nonempty(item.get(k)) for k in ("heading", "section_type", "text")) or
            not isinstance(item.get("requires_original_review"), bool)):
            raise ValueError("근거마다 제목, 유형, 본문, 원본 확인 표시를 지정하세요.")
    return data


def prepare(args):
    metadata = read_json(args.metadata)
    if (not isinstance(metadata, dict) or
        not all(nonempty(metadata.get(k)) for k in ("id", "title", "received_on")) or
        metadata.get("document_type") not in ("규정", "규칙", "지침")):
        raise ValueError("규정 ID, 제목, 구분, 수신일을 입력하세요.")
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", metadata["received_on"]):
        raise ValueError("수신일 형식은 YYYY-MM-DD입니다.")
    date.fromisoformat(metadata["received_on"])
    if not args.version.strip() or (not args.initial and (not args.base_version.strip() or args.base_version == args.version)):
        raise ValueError("기준 버전과 서로 다른 새 버전을 지정하세요.")
    if args.original.suffix.lower() not in (".hwp", ".hwpx"):
        raise ValueError("원문 파일명은 .hwp 또는 .hwpx 확장자여야 합니다.")
    raw = args.original.read_bytes()
    digest = sha256(raw).hexdigest()
    if metadata.get("sha256", digest) != digest:
        raise ValueError("메타데이터에 기록한 해시와 원본 해시가 다릅니다.")
    if raw.startswith(OLE) and b"HWP Document File" in raw:
        actual_format = "hwp"
        sections = []
        if not args.text and not args.passages:
            raise ValueError("HWP 5.x에는 원문과 대조한 UTF-8 TXT 또는 구조화한 근거 JSON이 필요합니다.")
    elif zipfile.is_zipfile(io.BytesIO(raw)):
        actual_format = "hwpx"
        sections = hwpx_sections(raw)
    else:
        raise ValueError("지원하는 HWPX 또는 HWP 5.x 형식이 아닙니다.")
    document = dict(metadata, corpus_id=CORPUS, sha256=digest,
                    original_name=args.original.name, original_format=actual_format)
    if args.passages:
        passages = reviewed_passages(args.passages, digest)
    else:
        if args.text:
            text = args.text.read_bytes().decode("utf-8-sig")
            sections = [(f"대조 TXT · {i}행", line) for i, line in
                        enumerate(text.splitlines(keepends=True), 1) if line.strip()]
        if not sections:
            raise ValueError("본문이 비어 있습니다. 원문을 대조한 근거를 지정하세요.")
        document["structure_checked"] = False
        passages = [dict(heading=body.strip().splitlines()[0][:100], section_type="section",
                         article=None, text=body, source_locator=location, requires_original_review=True)
                    for location, body in sections]
    passages = [dict(p, id=p.get("id", f"{document['id']}-s{i}"),
                     document_id=document["id"], corpus_id=CORPUS) for i, p in enumerate(passages, 1)]
    if not all(nonempty(p["id"]) for p in passages) or len({p["id"] for p in passages}) != len(passages):
        raise ValueError("근거 ID가 비어 있거나 중복되었습니다.")
    result = dict(corpus_id=CORPUS, version=args.version,
                  documents=[document], passages=passages)
    if not args.initial:
        result["base_version"] = args.base_version
    encoded = (json.dumps(result, ensure_ascii=False, indent=2) + "\n").encode()
    args.output.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    # Publish only the complete file, without overwriting a prior review.
    with tempfile.NamedTemporaryFile(dir=args.output.parent, delete=False) as staged:
        staged.write(encoded)
        staged.flush()
        os.fsync(staged.fileno())
    try:
        os.link(staged.name, args.output)
    finally:
        os.unlink(staged.name)
    print(f"작성 완료 · 원문 {actual_format.upper()} · 검토용 근거 {len(passages)}건")


def main():
    if os.name == "nt":
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description="기관 규정 1건의 개정 색인 초안 작성")
    for name in ("original", "metadata", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--version", required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--base-version")
    mode.add_argument("--initial", action="store_true", help="첫 등록용 전체 색인 생성")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--text", type=Path, help="원본과 대조한 UTF-8 TXT")
    group.add_argument("--passages", type=Path, help="검토한 근거 배열 또는 sha256과 passages를 담은 JSON")
    try:
        prepare(parser.parse_args())
    except (OSError, ValueError, ET.ParseError, zipfile.BadZipFile) as err:
        print(str(err), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
