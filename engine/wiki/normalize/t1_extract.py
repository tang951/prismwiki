from __future__ import annotations
"""
T1 material extractors: PDF / Word / Excel → Markdown text.
All extractors gracefully degrade if the optional library is absent.
"""
from pathlib import Path


def extract_pdf(fp: Path) -> str:
    try:
        import fitz
        doc = fitz.open(str(fp))
        pages = [
            f"## 第 {i+1} 页\n\n{page.get_text('text').strip()}"
            for i, page in enumerate(doc)
            if page.get_text("text").strip()
        ]
        return f"# {fp.stem}\n\n" + "\n\n".join(pages)
    except ImportError:
        return f"# {fp.stem}\n\n[需要 PyMuPDF：pip install pymupdf]"
    except Exception as e:
        return f"# {fp.stem}\n\n[PDF 读取失败：{e}]"


def extract_word(fp: Path) -> str:
    try:
        import docx
        doc   = docx.Document(str(fp))
        lines = []
        for p in doc.paragraphs:
            t = p.text.strip()
            if not t:
                continue
            s = p.style.name
            if s.startswith("Heading 1"):    lines.append(f"# {t}")
            elif s.startswith("Heading 2"):  lines.append(f"## {t}")
            elif s.startswith("Heading 3"):  lines.append(f"### {t}")
            else:                            lines.append(t)
        return "\n\n".join(lines) if lines else f"# {fp.stem}\n\n（文档为空）"
    except ImportError:
        return f"# {fp.stem}\n\n[需要 python-docx：pip install python-docx]"
    except Exception as e:
        return f"# {fp.stem}\n\n[Word 读取失败：{e}]"


def extract_excel(fp: Path) -> str:
    try:
        import openpyxl
        wb    = openpyxl.load_workbook(str(fp), read_only=True, data_only=True)
        parts = [f"# {fp.stem}\n"]
        for name in wb.sheetnames:
            ws   = wb[name]
            rows = list(ws.iter_rows(values_only=True))
            if not rows:
                continue
            parts.append(f"## {name}\n")
            hdrs = [str(h or "") for h in rows[0]]
            parts.append("| " + " | ".join(hdrs) + " |")
            parts.append("| " + " | ".join(["---"] * len(hdrs)) + " |")
            for row in rows[1:30]:
                parts.append("| " + " | ".join(str(c or "") for c in row) + " |")
            if len(rows) > 31:
                parts.append(f"\n*（共 {len(rows)-1} 行，仅显示前 30 行）*")
        return "\n".join(parts)
    except ImportError:
        return f"# {fp.stem}\n\n[需要 openpyxl：pip install openpyxl]"
    except Exception as e:
        return f"# {fp.stem}\n\n[Excel 读取失败：{e}]"


def extract_pptx(fp: Path) -> str:
    if fp.suffix.lower() == ".ppt":
        return f"# {fp.stem}\n\n[旧版 .ppt 格式暂不支持，请另存为 .pptx 后重新上传]"
    try:
        from pptx import Presentation
        prs   = Presentation(str(fp))
        parts = [f"# {fp.stem}\n"]
        for i, slide in enumerate(prs.slides, 1):
            lines = []
            for shape in slide.shapes:
                if shape.has_text_frame:
                    for para in shape.text_frame.paragraphs:
                        t = " ".join(r.text for r in para.runs if r.text.strip())
                        if t.strip():
                            lines.append(t)
            if lines:
                parts.append(f"## 第 {i} 页\n\n" + "\n\n".join(lines))
        return "\n\n".join(parts) if len(parts) > 1 else f"# {fp.stem}\n\n（演示文稿为空）"
    except ImportError:
        return f"# {fp.stem}\n\n[PPT 处理需要 python-pptx：pip install python-pptx]"
    except Exception as e:
        return f"# {fp.stem}\n\n[PPT 读取失败：{e}]"


def extract_csv(fp: Path) -> str:
    raw_bytes = fp.read_bytes()
    detected_enc = "utf-8"
    try:
        import chardet as _chardet
        det = _chardet.detect(raw_bytes[:4096])
        if det and det.get("confidence", 0) > 0.7:
            detected_enc = det["encoding"] or "utf-8"
    except ImportError:
        pass
    csv_text = None
    for enc in ("utf-8-sig", "utf-8", detected_enc, "gb18030", "latin-1"):
        try:
            csv_text = raw_bytes.decode(enc)
            break
        except (UnicodeDecodeError, LookupError):
            continue
    if csv_text is None:
        csv_text = raw_bytes.decode("latin-1")
    import csv as _csv, io as _io
    try:
        reader = list(_csv.reader(_io.StringIO(csv_text)))
        if not reader:
            return f"# {fp.stem}\n\n（CSV 文件为空）"
        parts = [f"# {fp.stem}\n"]
        headers = [str(h).strip() for h in reader[0]]
        parts.append("| " + " | ".join(headers) + " |")
        parts.append("| " + " | ".join(["---"] * len(headers)) + " |")
        for row in reader[1:50]:
            padded = (list(row) + [""] * len(headers))[:len(headers)]
            parts.append("| " + " | ".join(str(c).strip().replace("|", "｜") for c in padded) + " |")
        if len(reader) > 51:
            parts.append(f"\n*（共 {len(reader)-1} 行，仅显示前 50 行）*")
        return "\n".join(parts)
    except Exception:
        return f"# {fp.stem}\n\n{csv_text}"


def extract_epub(fp: Path) -> str:
    try:
        import zipfile
        import xml.etree.ElementTree as _ET
        from html.parser import HTMLParser as _HP

        class _EpubStripper(_HP):
            def __init__(self):
                super().__init__()
                self._parts: list[str] = []
                self._skip = False
            def handle_starttag(self, tag, attrs):
                if tag in ("script", "style"): self._skip = True
            def handle_endtag(self, tag):
                if tag in ("script", "style"): self._skip = False
                if tag in ("p", "div", "br", "li", "h1", "h2", "h3",
                           "h4", "h5", "h6", "tr", "td", "th"):
                    self._parts.append("\n")
            def handle_data(self, data):
                if not self._skip and data.strip():
                    self._parts.append(data)

        if not zipfile.is_zipfile(str(fp)):
            return f"# {fp.stem}\n\n[EPUB 文件损坏或格式不正确]"

        with zipfile.ZipFile(str(fp)) as zf:
            names = zf.namelist()
            opf_path = None
            if "META-INF/container.xml" in names:
                container_xml = zf.read("META-INF/container.xml").decode("utf-8", errors="replace")
                root = _ET.fromstring(container_xml)
                for elem in root.iter():
                    if elem.tag.endswith("rootfile"):
                        opf_path = elem.get("full-path")
                        break
            spine_items: list[str] = []
            if opf_path and opf_path in names:
                opf_base = opf_path.rsplit("/", 1)[0] + "/" if "/" in opf_path else ""
                opf_xml  = zf.read(opf_path).decode("utf-8", errors="replace")
                opf_root = _ET.fromstring(opf_xml)
                id_to_href: dict[str, str] = {}
                for item in opf_root.iter():
                    if item.tag.endswith("}item") or item.tag == "item":
                        media = item.get("media-type", "")
                        if "html" in media or "xhtml" in media:
                            id_to_href[item.get("id", "")] = opf_base + item.get("href", "")
                for itemref in opf_root.iter():
                    if itemref.tag.endswith("}itemref") or itemref.tag == "itemref":
                        idref = itemref.get("idref", "")
                        if idref in id_to_href:
                            spine_items.append(id_to_href[idref])
            if not spine_items:
                spine_items = sorted(
                    n for n in names
                    if n.lower().endswith((".html", ".xhtml", ".htm"))
                )
            chapters: list[str] = []
            for href in spine_items[:80]:
                if href not in names:
                    continue
                raw = zf.read(href).decode("utf-8", errors="replace")
                parser = _EpubStripper()
                parser.feed(raw)
                text = " ".join("".join(parser._parts).split()).strip()
                if text:
                    chapters.append(text)
        if not chapters:
            return f"# {fp.stem}\n\n（EPUB 无可读文本内容）"
        return f"# {fp.stem}\n\n" + "\n\n---\n\n".join(chapters)
    except Exception as e:
        return f"# {fp.stem}\n\n[EPUB 读取失败：{e}]"


def extract_html(fp: Path) -> str:
    try:
        from html.parser import HTMLParser

        class _StripTags(HTMLParser):
            def __init__(self):
                super().__init__()
                self._parts: list[str] = []
                self._skip = False

            def handle_starttag(self, tag, attrs):
                if tag in ("script", "style"):
                    self._skip = True

            def handle_endtag(self, tag):
                if tag in ("script", "style"):
                    self._skip = False
                if tag in ("p", "div", "br", "li", "h1", "h2", "h3",
                           "h4", "h5", "h6", "tr", "td", "th"):
                    self._parts.append("\n")

            def handle_data(self, data):
                if not self._skip and data.strip():
                    self._parts.append(data)

        raw = fp.read_text(encoding="utf-8", errors="replace")
        parser = _StripTags()
        parser.feed(raw)
        text = " ".join("".join(parser._parts).split())
        return f"# {fp.stem}\n\n{text}" if text else f"# {fp.stem}\n\n（HTML 无可读文本）"
    except Exception as e:
        return f"# {fp.stem}\n\n[HTML 读取失败：{e}]"


def extract(fp: Path) -> str:
    ext = fp.suffix.lower()
    if ext == ".pdf":                    return extract_pdf(fp)
    if ext == ".doc":
        return f"# {fp.stem}\n\n[旧版 .doc 格式暂不支持，请另存为 .docx 后重新上传]"
    if ext == ".docx":                   return extract_word(fp)
    if ext in (".xlsx", ".xls"):         return extract_excel(fp)
    if ext in (".pptx", ".ppt"):         return extract_pptx(fp)
    if ext in (".csv",):                 return extract_csv(fp)
    if ext == ".epub":                   return extract_epub(fp)
    if ext in (".html", ".htm"):         return extract_html(fp)
    if ext in (".tiff", ".tif"):
        return f"# {fp.stem}\n\n[TIFF 图片文件：{fp.name}]\n\n> 配置多模态 LLM 即可自动 OCR]"
    try:
        return fp.read_text(encoding="utf-8", errors="replace")
    except Exception:
        return f"# {fp.stem}\n\n[无法读取文件：{fp.suffix}]"
