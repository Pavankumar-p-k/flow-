"""Build the Agent Notch IEEE-style PDF (single-column, 11 pages).

Word and LibreOffice are absent on this host, so the PDF is rendered
directly with reportlab instead of being exported from the DOCX. Every
content string is imported from build_docx.py and figures come from the
shared FIGURES dict, so the two artefacts cannot drift: one source, two
renderers.

Layout mirrors build_docx.py exactly -- A4, 25 mm side margins, Times,
10.5 pt justified body with an 18 pt first-line indent, centred bold caps
section headings, bold "A." subheadings, IEEE booktabs tables with the
caption block above, hanging-indent references, and a centred page number.
Figures are embedded at their native 300 DPI; nothing is downsampled.
"""
import os
import re
from xml.sax.saxutils import escape

from PIL import Image as PILImage
from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER, TA_JUSTIFY, TA_LEFT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.platypus import (BaseDocTemplate, Frame, Image, KeepTogether,
                                PageTemplate, Paragraph, Spacer, Table,
                                TableStyle)

import build_docx as src

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(os.path.dirname(HERE), "Agent_Notch_IEEE.pdf")

BODY_PT = src.BODY_PT                      # 10.5
FONT_R = "Times-Roman"
FONT_B = "Times-Bold"
FONT_I = "Times-Italic"
FONT_M = "Courier"

PAGE_W, PAGE_H = A4
MARGIN = 25 * mm
CONTENT_W = PAGE_W - 2 * MARGIN            # 453.5 pt == 6.30 in
LEADING = BODY_PT * 1.10


# ------------------------------------------------------------------ styles
def _style(name, **kw):
    base = dict(fontName=FONT_R, fontSize=BODY_PT, leading=LEADING,
                spaceBefore=0, spaceAfter=5, alignment=TA_JUSTIFY)
    base.update(kw)
    return ParagraphStyle(name, **base)


S_BODY = _style("body", firstLineIndent=18)
S_BODY_NI = _style("body_ni")              # no first-line indent
S_ABS = _style("abs", fontSize=10, leading=11.4, firstLineIndent=0,
               spaceAfter=6)
S_HEADING = _style("heading", fontName=FONT_B, fontSize=BODY_PT + 1.5,
                   leading=14.5, alignment=TA_CENTER, spaceBefore=11,
                   spaceAfter=5, firstLineIndent=0, keepWithNext=1)
S_SUB = _style("sub", fontName=FONT_B, leading=13, alignment=TA_LEFT,
               spaceBefore=8, spaceAfter=3, firstLineIndent=0,
               keepWithNext=1)
S_CAP = _style("cap", fontName=FONT_I, fontSize=9.5, leading=11.4,
               alignment=TA_CENTER, spaceAfter=8, firstLineIndent=0)
S_TBL_CAP = _style("tblcap", fontName=FONT_B, fontSize=9.5, leading=11.5,
                   alignment=TA_LEFT, firstLineIndent=0)
S_TBL_CAP1 = ParagraphStyle("tblcap1", parent=S_TBL_CAP, spaceBefore=9,
                            spaceAfter=1, keepWithNext=1)
S_TBL_CAP2 = ParagraphStyle("tblcap2", parent=S_TBL_CAP, spaceAfter=3,
                            keepWithNext=1)
S_TH = _style("th", fontSize=9.5, leading=11.5, alignment=TA_JUSTIFY,
              spaceBefore=2, spaceAfter=2, firstLineIndent=0)
S_TD = _style("td", fontSize=9.5, leading=11.5, alignment=TA_JUSTIFY,
              spaceBefore=1.5, spaceAfter=1.5, firstLineIndent=0)
S_REF = _style("ref", fontSize=10, leading=12, spaceAfter=3,
               leftIndent=20, firstLineIndent=-20)


# --------------------------------------------------------------- rendering
def rich(text):
    """Mini-markup identical to build_docx.rich(): **bold**, *italic*, `mono`.

    Returns reportlab inline markup; plain runs are XML-escaped first so
    text containing & or < survives the trip through Paragraph.
    """
    out = []
    for part in re.split(r"(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)", text):
        if not part:
            continue
        if part.startswith("**") and part.endswith("**"):
            out.append("<b>%s</b>" % escape(part[2:-2]))
        elif part.startswith("*") and part.endswith("*") and len(part) > 2:
            out.append("<i>%s</i>" % escape(part[1:-1]))
        elif part.startswith("`") and part.endswith("`"):
            out.append('<font face="%s">%s</font>' % (FONT_M,
                                                     escape(part[1:-1])))
        else:
            out.append(escape(part))
    return "".join(out)


def para(text, style=S_BODY):
    return Paragraph(rich(text), style)


def figure(key):
    """One figure at native 300 DPI, captioned, kept on a single page."""
    spec = src.FIGURES[key]
    path = src.fig_path(key)
    with PILImage.open(path) as im:
        w_px, h_px = im.size
    w_pt = spec["w"] * 72
    h_pt = w_pt * h_px / w_px
    return KeepTogether([
        Spacer(1, 6),
        Image(path, width=w_pt, height=h_pt),
        Spacer(1, 2),
        Paragraph(rich(spec["cap"]), S_CAP),
        Spacer(1, 8),
    ])


def table(spec):
    """IEEE booktabs table: caption block above, rules only where wanted."""
    label, title, headers, rows, widths_in = spec

    # Scale the declared widths to the exact usable column width.
    total = sum(widths_in)
    col_w = [w / total * CONTENT_W for w in widths_in]

    data = [[Paragraph(rich(h), S_TH) for h in headers]]
    for row in rows:
        data.append([Paragraph(rich(str(c)), S_TD) for c in row])

    t = Table(data, colWidths=col_w, repeatRows=1)
    t.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("TOPPADDING", (0, 0), (-1, -1), 2),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 2),
        ("LEFTPADDING", (0, 0), (-1, -1), 0),
        ("RIGHTPADDING", (0, 0), (-1, -1), 6),
        ("LINEABOVE", (0, 0), (-1, 0), 1.0, colors.black),
        ("LINEBELOW", (0, 0), (-1, 0), 0.5, colors.black),
        ("LINEBELOW", (0, -1), (-1, -1), 1.0, colors.black),
    ]))

    return KeepTogether([
        Paragraph(rich(label), S_TBL_CAP1),
        Paragraph(rich(title), S_TBL_CAP2),
        t,
        Spacer(1, 4),
    ])


def heading(num, text):
    label = f"{num}. {text}" if num else text
    return Paragraph(rich(label.upper()), S_HEADING)


def subheading(letter, text):
    return Paragraph(rich(f"{letter}. {text}"), S_SUB)


def _footer(canvas, doc):
    canvas.saveState()
    canvas.setFont(FONT_R, 9)
    canvas.drawCentredString(PAGE_W / 2.0, 25 * mm * 0.55,
                             str(canvas.getPageNumber()))
    canvas.restoreState()


# ------------------------------------------------------------------ story
def story():
    s = []

    # --- Title block ----------------------------------------------------
    s.append(Paragraph(rich(src.TITLE), _style(
        "title", fontName=FONT_B, fontSize=15, leading=18, alignment=TA_CENTER,
        spaceAfter=6, firstLineIndent=0)))
    s.append(Paragraph(rich("Project Documentation"), _style(
        "sub1", fontName=FONT_B, fontSize=11.5, leading=14,
        alignment=TA_CENTER, spaceAfter=2, firstLineIndent=0)))
    s.append(Paragraph(rich("Personal AI Systems Research"), _style(
        "sub2", fontName=FONT_I, fontSize=11, leading=14, alignment=TA_CENTER,
        spaceAfter=14, firstLineIndent=0)))

    # --- Abstract -------------------------------------------------------
    s.append(Paragraph("<b>Abstract&nbsp;&nbsp;\u2014&nbsp;&nbsp;</b>"
                       + rich(src.ABSTRACT), S_ABS))
    s.append(Paragraph("<b>Keywords&nbsp;&nbsp;</b><i>"
                       + escape(src.KEYWORDS) + "</i>", S_ABS))

    # --- I. INTRODUCTION ------------------------------------------------
    s.append(heading("I", "Introduction"))
    s.append(subheading("A", "Background and Motivation"))
    s.extend(para(p) for p in src.I_A)
    s.append(subheading("B", "Problem Statement and Requirements"))
    s.extend(para(p) for p in src.I_B)
    s.append(subheading("C", "Contributions"))
    for i, p in enumerate(src.I_C):
        s.append(para(p, S_BODY if i > 0 else S_BODY_NI))

    # --- II. MATERIAL AND METHODS ---------------------------------------
    s.append(heading("II", "Material and Methods"))
    s.append(para(src.II_INTRO))
    s.append(figure("phases"))
    s.append(subheading("A", "Dataset"))
    s.extend(para(p) for p in src.II_A)
    s.append(subheading("B", "Image Analysis"))
    for p in src.II_B:
        s.append(para(p))
        if p.startswith("**Pipeline overview.**"):
            s.append(figure("flow"))
        if p.startswith("**Provider-agnostic inference chain.**"):
            s.append(figure("chain"))
        if p.startswith("**Language-model inference, explained.**"):
            s.append(figure("llm"))

    # --- III. RESULTS ---------------------------------------------------
    s.append(heading("III", "Results"))
    s.append(para(src.III_INTRO))
    s.append(subheading("A", "Test Suite Results"))
    s.extend(para(p) for p in src.III_A)
    s.append(subheading("B", "Failure Injection Results"))
    for p in src.III_B:
        s.append(para(p, S_BODY if not p.startswith("(1)") else S_BODY_NI))
    s.append(subheading("C", "Operational Reliability"))
    s.extend(para(p) for p in src.III_C)
    s.append(subheading("D", "Measured Inference Latency"))
    s.append(para(src.III_D[0]))
    s.append(para(src.III_D[1]))
    s.append(table(src.III_D_T1))
    s.append(para(src.III_D[2]))
    s.append(table(src.III_D_T2))
    s.append(para(src.III_D[3]))

    # --- IV. DISCUSSION -------------------------------------------------
    s.append(heading("IV", "Discussion"))
    s.append(subheading("A", "Interpretation of Findings"))
    s.extend(para(p) for p in src.IV_A)
    s.append(subheading("B", "Comparison with Existing Approaches"))
    s.extend(para(p) for p in src.IV_B)
    s.append(subheading("C", "Limitations"))
    s.extend(para(p) for p in src.IV_C)

    # --- V. CONCLUSION --------------------------------------------------
    s.append(heading("V", "Conclusion"))
    s.append(subheading("A", "Summary"))
    s.extend(para(p) for p in src.V_A)
    s.append(subheading("B", "Future Work"))
    s.extend(para(p) for p in src.V_B)
    s.append(figure("future"))

    # --- REFERENCES -----------------------------------------------------
    s.append(heading("", "References"))
    for i, ref in enumerate(src.REFERENCES, 1):
        s.append(Paragraph(rich(f"[{i}] ") + rich(ref), S_REF))

    return s


def main():
    frame = Frame(MARGIN, MARGIN, CONTENT_W, PAGE_H - 2 * MARGIN,
                  leftPadding=0, rightPadding=0, topPadding=0,
                  bottomPadding=0, id="body")
    doc = BaseDocTemplate(
        OUT, pagesize=A4, leftMargin=MARGIN, rightMargin=MARGIN,
        topMargin=MARGIN, bottomMargin=MARGIN,
        title=src.TITLE, author="Personal AI Systems Research",
        creator="reportlab", subject="Agent Notch project documentation",
    )
    doc.addPageTemplates([PageTemplate(id="all", frames=[frame],
                                       onPage=_footer)])
    doc.build(story())
    print("saved", OUT)


if __name__ == "__main__":
    main()
