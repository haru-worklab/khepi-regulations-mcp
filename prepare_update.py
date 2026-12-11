#!/usr/bin/env python3
"""Prepare a private, single-document revision for import.mjs --update."""
import argparse
from datetime import date
import errno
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
# The digit bound keeps int() below Python's integer-string limit; no real
# document has a billion sections.
SECTION_PATH = re.compile(r"Contents/section(\d{1,9})\.xml")
OLE = bytes.fromhex("d0cf11e0a1b11ae1")
# Far above any real regulation. The declared size also bounds what zipfile
# inflates, so a compressed bomb stops here before anything is read.
MAX_XML_BYTES = 64 * 1024 * 1024
SPACES = {PARA + name for name in ("nbSpace", "fwSpace")}
# Page furniture and notes are not body text: spliced in, they would become
# the heading of the first passage or land in the middle of a quoted sentence.
OUTSIDE_BODY = {PARA + name for name in ("header", "footer", "footNote", "endNote", "hiddenComment")}
TRACKED = {PARA + name for name in ("insertBegin", "insertEnd", "deleteBegin", "deleteEnd")}


class Stop(Exception):
    """An expected failure: one Korean line that names the file, never a traceback."""

    def __init__(self, path, reason):
        super().__init__(f"{path}: {reason}" if path else reason)


def os_stop(path, err):
    if isinstance(err, FileNotFoundError):
        reason = "파일을 찾을 수 없습니다."
    elif isinstance(err, IsADirectoryError):
        reason = "파일이 아니라 폴더입니다."
    elif isinstance(err, PermissionError):
        reason = "읽거나 쓸 권한이 없습니다. 폴더를 지정하지 않았는지도 확인하세요."
    elif isinstance(err, (FileExistsError, NotADirectoryError)):
        reason = "폴더가 있어야 할 자리에 같은 이름의 파일이 있습니다."
    else:
        reason = f"읽거나 쓸 수 없습니다. (운영체제 오류 {errno.errorcode.get(err.errno, err.errno)})"
    return Stop(path, reason)


def read_bytes(path):
    try:
        return path.read_bytes()
    except OSError as err:
        raise os_stop(path, err) from None


def read_text(path):
    try:
        return read_bytes(path).decode("utf-8-sig")
    except UnicodeDecodeError:
        raise Stop(path, "UTF-8로 읽을 수 없습니다. 인코딩을 UTF-8로 지정해 다시 저장하세요.") from None


def read_json(path):
    try:
        return json.loads(read_text(path))
    except RecursionError:
        raise Stop(path, "JSON이 지나치게 깊게 중첩되어 있습니다.") from None
    except ValueError as err:
        where = f" ({err.lineno}행 {err.colno}열)" if isinstance(err, json.JSONDecodeError) else ""
        raise Stop(path, f"JSON 형식이 올바르지 않습니다.{where}") from None


def nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def paragraph_text(node):
    """Keep nested cell paragraphs in reading order without counting text twice."""
    tag = node.tag
    if tag in OUTSIDE_BODY:
        return ""
    if tag in SPACES:
        return " "
    if tag in (PARA + "lineBreak", PARA + "tab"):
        return "\n" if tag == PARA + "lineBreak" else "\t"
    if tag == PARA + "t":
        pieces = [node.text or ""]
        for child in node:
            pieces.extend([paragraph_text(child), child.tail or ""])
        return "".join(pieces)
    text = "".join(paragraph_text(child) for child in node)
    return text + "\n" if tag == PARA + "p" else text


def hwpx_sections(path, raw):
    unreadable = Stop(path, "HWPX 압축 구조를 읽을 수 없습니다. 암호·배포용 설정과 파일 손상 여부를 확인하세요.")
    sections = []
    # zipfile reports damaged, encrypted and unsupported entries with many
    # unrelated exception types (and more with each new compression method).
    try:
        archive = zipfile.ZipFile(io.BytesIO(raw))
    except Exception:
        raise unreadable from None
    with archive:
        members = [(int(m[1]), item) for item in archive.infolist()
                   if (m := SECTION_PATH.fullmatch(item.filename))]
        if not members or len({i for i, _ in members}) != len(members):
            raise Stop(path, "HWPX 본문 구역을 확인할 수 없습니다.")
        for number, item in sorted(members, key=lambda pair: pair[0]):
            if item.file_size > MAX_XML_BYTES:
                raise Stop(path, f"본문 구역 {item.filename}의 크기가 {MAX_XML_BYTES >> 20}MB를 넘어 처리하지 않습니다.")
            try:
                data = archive.read(item)
            except Exception:
                raise unreadable from None
            try:
                root = ET.fromstring(data)
            except (ET.ParseError, ValueError, LookupError):
                raise Stop(path, f"본문 구역 {item.filename}의 XML을 해석할 수 없습니다. "
                                 "암호가 걸린 문서인지, 파일이 손상되었는지 확인하세요.") from None
            if root.tag != SECTION:
                raise Stop(path, "HWPX 구역 XML 형식을 확인하세요.")
            # Which side of a tracked change is current is the author's call, not ours.
            if any(node.tag in TRACKED for node in root.iter()):
                raise Stop(path, "변경 내용 추적 표시가 남아 있습니다. 한컴오피스 한글에서 변경 내용을 "
                                 "모두 적용하거나 취소해 저장한 뒤 다시 실행하세요.")
            # Only the enclosing paragraphs start a block. Nested table cell
            # paragraphs are already included in their enclosing paragraph.
            try:
                for position, paragraph in enumerate(root.findall(PARA + "p"), 1):
                    value = paragraph_text(paragraph)
                    if value.strip():
                        sections.append((f"section{number}.xml · 문단 {position}", value))
            except RecursionError:
                raise Stop(path, "문서 구조가 지나치게 깊게 중첩되어 본문을 추출할 수 없습니다.") from None
    return sections


def reviewed_passages(path, digest):
    data = read_json(path)
    if isinstance(data, dict):
        if data.get("sha256") != digest:
            raise Stop(path, "검토한 근거 묶음의 원본 해시가 다릅니다.")
        data = data.get("passages")
    if not isinstance(data, list) or not data:
        raise Stop(path, "검토한 근거 배열이 필요합니다.")
    for item in data:
        if (not isinstance(item, dict) or
            not all(nonempty(item.get(k)) for k in ("heading", "section_type", "text")) or
            not isinstance(item.get("requires_original_review"), bool)):
            raise Stop(path, "근거마다 제목, 유형, 본문, 원본 확인 표시를 지정하세요.")
    return data


def already_exists(path):
    return Stop(path, "같은 이름의 파일이 이미 있어 덮어쓰지 않았습니다. "
                      "다른 출력 경로를 지정하거나 기존 파일을 옮긴 뒤 다시 실행하세요.")


def publish(path, encoded):
    """Publish only the complete file, without overwriting a prior review."""
    staged = None
    try:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    except OSError as err:
        raise os_stop(path.parent, err) from None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
            staged = handle.name
            handle.write(encoded)
            handle.flush()
            os.fsync(handle.fileno())
        try:
            os.link(staged, path)
        except FileExistsError:
            raise
        except OSError:
            # FAT/exFAT and some network drives have no hard links. An
            # exclusive create still refuses an existing name; the file is
            # removed again if it cannot be written completely.
            with open(path, "xb", opener=lambda name, flags: os.open(name, flags, 0o600)) as handle:
                try:
                    handle.write(encoded)
                    handle.flush()
                    os.fsync(handle.fileno())
                except BaseException:
                    try:
                        handle.close()
                    finally:
                        os.unlink(path)
                    raise
    except FileExistsError:
        raise already_exists(path) from None
    except OSError as err:
        raise os_stop(path, err) from None
    finally:
        if staged:
            os.unlink(staged)


def prepare(args):
    # Checked again atomically when publishing; this only spares the wasted run.
    if os.path.lexists(args.output):
        raise already_exists(args.output)
    metadata = read_json(args.metadata)
    if (not isinstance(metadata, dict) or
        not all(nonempty(metadata.get(k)) for k in ("id", "title", "received_on")) or
        metadata.get("document_type") not in ("규정", "규칙", "지침")):
        raise Stop(args.metadata, "규정 ID, 제목, 구분, 수신일을 입력하세요.")
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", metadata["received_on"]):
        raise Stop(args.metadata, "수신일 형식은 YYYY-MM-DD입니다.")
    try:
        date.fromisoformat(metadata["received_on"])
    except ValueError:
        raise Stop(args.metadata, "수신일이 달력에 없는 날짜입니다.") from None
    if not args.version.strip() or (not args.initial and (not args.base_version.strip() or args.base_version == args.version)):
        raise Stop(None, "기준 버전과 서로 다른 새 버전을 지정하세요.")
    if args.original.suffix.lower() not in (".hwp", ".hwpx"):
        raise Stop(args.original, "원문 파일명은 .hwp 또는 .hwpx 확장자여야 합니다.")
    raw = read_bytes(args.original)
    digest = sha256(raw).hexdigest()
    if metadata.get("sha256", digest) != digest:
        raise Stop(args.metadata, "메타데이터에 기록한 해시와 원본 해시가 다릅니다.")
    if raw.startswith(OLE) and b"HWP Document File" in raw:
        actual_format = "hwp"
        sections = []
        if not args.text and not args.passages:
            raise Stop(args.original, "HWP 5.x에는 원문과 대조한 UTF-8 TXT 또는 구조화한 근거 JSON이 필요합니다.")
    elif zipfile.is_zipfile(io.BytesIO(raw)):
        actual_format = "hwpx"
        sections = hwpx_sections(args.original, raw)
    else:
        raise Stop(args.original, "지원하는 HWPX 또는 HWP 5.x 형식이 아닙니다.")
    document = dict(metadata, corpus_id=CORPUS, sha256=digest,
                    original_name=args.original.name, original_format=actual_format)
    if args.passages:
        passages = reviewed_passages(args.passages, digest)
    else:
        if args.text:
            text = read_text(args.text)
            sections = [(f"대조 TXT · {i}행", line) for i, line in
                        enumerate(text.splitlines(keepends=True), 1) if line.strip()]
        if not sections:
            raise Stop(args.text or args.original, "본문이 비어 있습니다. 원문을 대조한 근거를 지정하세요.")
        document["structure_checked"] = False
        passages = [dict(heading=body.strip().splitlines()[0][:100], section_type="section",
                         article=None, text=body, source_locator=location, requires_original_review=True)
                    for location, body in sections]
    passages = [dict(p, id=p.get("id", f"{document['id']}-s{i}"),
                     document_id=document["id"], corpus_id=CORPUS) for i, p in enumerate(passages, 1)]
    if not all(nonempty(p["id"]) for p in passages) or len({p["id"] for p in passages}) != len(passages):
        raise Stop(args.passages, "근거 ID가 비어 있거나 중복되었습니다.")
    result = dict(corpus_id=CORPUS, version=args.version,
                  documents=[document], passages=passages)
    if not args.initial:
        result["base_version"] = args.base_version
    publish(args.output, (json.dumps(result, ensure_ascii=False, indent=2) + "\n").encode())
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
    except Stop as err:
        print(str(err), file=sys.stderr)
        return 1
    except OSError as err:
        print(str(os_stop(err.filename, err)), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
