from __future__ import annotations
"""
Material tier classifier (T0–T3) for PrismWiki.

PDF 由 pdf_extractor.classify_pdf() 进行精细二次分级（T1/T1+/T2/T3），
此处仅做扩展名级别的初始分级。
"""
from pathlib import Path

_T0 = frozenset({".txt", ".md"})
_T1 = frozenset({".pdf", ".docx", ".doc", ".xlsx", ".xls", ".csv", ".pptx", ".ppt", ".epub"})
_T2 = frozenset({".html", ".htm"})
_T3 = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tiff", ".tif"})

_LABELS = {
    "T0":      "纯文本",
    "T1":      "文字型文档",
    "T1+":     "混合型文档",
    "T2":      "图密型 PDF",
    "T3":      "扫描件/图片",
    "unknown": "未知格式",
}


def classify(path: str | Path) -> str:
    """扩展名级别初始分级；PDF 建议再调用 pdf_extractor.classify_pdf() 精细分级。"""
    ext = Path(path).suffix.lower()
    if ext in _T0:      return "T0"
    if ext in _T1:      return "T1"
    if ext in _T2:      return "T2"
    if ext in _T3:      return "T3"
    return "unknown"


def classify_pdf_deep(path: str | Path) -> str:
    """
    对 PDF 文件进行精细分级（需要 PyMuPDF）。
    返回 'T1' / 'T1+' / 'T2' / 'T3'。
    """
    try:
        from .pdf_extractor import classify_pdf
        profile = classify_pdf(fp=Path(path))
        return profile.tier
    except Exception:
        return "T1"


def label(tier: str) -> str:
    return _LABELS.get(tier, "未知格式")


def supported_extensions() -> list[str]:
    return sorted(_T0 | _T1 | _T2 | _T3)
