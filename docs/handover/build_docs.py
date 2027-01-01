#!/usr/bin/env python3
"""Build PDF and editable DOCX editions from the handover Markdown sources."""

from __future__ import annotations

import argparse
import html
from html.parser import HTMLParser
from pathlib import Path

import markdown
from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches, Pt, RGBColor
from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import (
    BaseDocTemplate,
    Frame,
    PageBreak,
    PageTemplate,
    Paragraph,
    Preformatted,
    Spacer,
    Table,
    TableStyle,
)


ROOT = Path(__file__).resolve().parent
SOURCES = ("USER_MANUAL", "PROJECT_HANDOVER", "QUICK_START")
GOLD = colors.HexColor("#B88A2D")
INK = colors.HexColor("#1F2937")
MUTED = colors.HexColor("#5B6472")


class MarkdownBlocks(HTMLParser):
    """Convert generated Markdown HTML into portable paragraph/table blocks."""

    INLINE_OPEN = {
        "strong": "<b>",
        "b": "<b>",
        "em": "<i>",
        "i": "<i>",
        "code": '<font name="Courier">',
    }
    INLINE_CLOSE = {
        "strong": "</b>",
        "b": "</b>",
        "em": "</i>",
        "i": "</i>",
        "code": "</font>",
    }

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.blocks = []
        self.kind = None
        self.buffer = []
        self.pre_text = []
        self.list_stack = []
        self.table_rows = None
        self.row = None
        self.cell = None

    def destination(self):
        if self.cell is not None:
            return self.cell
        if self.kind == "pre":
            return self.pre_text
        return self.buffer

    def handle_starttag(self, tag, attrs):
        if tag in ("ul", "ol"):
            self.list_stack.append({"type": tag, "count": 0})
        elif tag == "table":
            self.table_rows = []
        elif tag == "tr":
            self.row = []
        elif tag in ("td", "th"):
            self.cell = []
        elif tag in ("h1", "h2", "h3", "h4", "p", "li", "pre"):
            if self.cell is None and self.kind is None:
                self.kind = "heading" if tag.startswith("h") else tag
                self.level = int(tag[1]) if tag.startswith("h") else 0
                if tag == "li" and self.list_stack:
                    current_list = self.list_stack[-1]
                    current_list["count"] += 1
                    self.list_info = (
                        len(self.list_stack),
                        current_list["type"] == "ol",
                        current_list["count"],
                    )
                else:
                    self.list_info = None
        elif tag in self.INLINE_OPEN and self.kind != "pre":
            self.destination().append(self.INLINE_OPEN[tag])
        elif tag == "a":
            href = dict(attrs).get("href", "")
            safe_href = html.escape(href, quote=True)
            self.destination().append(f'<link href="{safe_href}" color="#8A641D">')
        elif tag == "br":
            self.destination().append("<br/>")
        elif tag == "hr":
            self.blocks.append(("rule", None))

    def handle_endtag(self, tag):
        if tag in self.INLINE_CLOSE and self.kind != "pre":
            self.destination().append(self.INLINE_CLOSE[tag])
        elif tag == "a":
            self.destination().append("</link>")
        elif tag in ("td", "th") and self.cell is not None:
            self.row.append("".join(self.cell))
            self.cell = None
        elif tag == "tr" and self.row is not None:
            self.table_rows.append(self.row)
            self.row = None
        elif tag == "table" and self.table_rows is not None:
            self.blocks.append(("table", self.table_rows))
            self.table_rows = None
        elif tag in ("h1", "h2", "h3", "h4", "p", "li", "pre"):
            if self.kind is None:
                return
            text = "".join(self.pre_text if self.kind == "pre" else self.buffer).strip()
            if text:
                if self.kind == "heading":
                    block = ("heading", self.level, text)
                elif self.kind == "li":
                    block = ("list", self.list_info, text)
                elif self.kind == "pre":
                    block = ("pre", text)
                else:
                    block = ("paragraph", text)
                self.blocks.append(block)
            self.kind = None
            self.buffer = []
            self.pre_text = []
            self.list_info = None
        elif tag in ("ul", "ol") and self.list_stack:
            self.list_stack.pop()

    def handle_data(self, data):
        if self.kind == "pre":
            self.pre_text.append(data)
        else:
            self.destination().append(html.escape(data))


def parse_source(path: Path):
    source = path.read_text(encoding="utf-8")
    rendered = markdown.markdown(
        source,
        extensions=["tables", "fenced_code", "sane_lists"],
        output_format="html",
    )
    parser = MarkdownBlocks()
    parser.feed(rendered)
    return parser.blocks


def title_for(stem: str) -> str:
    return {
        "USER_MANUAL": "ComboMaster Fitness User Manual",
        "PROJECT_HANDOVER": "ComboMaster Fitness Project Handover",
        "QUICK_START": "ComboMaster Fitness Quick Start",
    }[stem]


def register_pdf_fonts():
    candidates = [
        (
            Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
            Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),
            Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Oblique.ttf"),
        ),
    ]
    for regular, bold, italic in candidates:
        if regular.exists() and bold.exists() and italic.exists():
            pdfmetrics.registerFont(TTFont("Handover", str(regular)))
            pdfmetrics.registerFont(TTFont("Handover-Bold", str(bold)))
            pdfmetrics.registerFont(TTFont("Handover-Italic", str(italic)))
            pdfmetrics.registerFontFamily(
                "Handover",
                normal="Handover",
                bold="Handover-Bold",
                italic="Handover-Italic",
                boldItalic="Handover-Bold",
            )
            return "Handover"
    return "Helvetica"


def pdf_inline_markup(text: str) -> str:
    text = text.replace("<font name=\"Courier\">", '<font name="Courier">')
    return text


class HandoverPDF(BaseDocTemplate):
    def __init__(self, path: Path, title: str, font_name: str):
        super().__init__(
            str(path),
            pagesize=A4,
            leftMargin=19 * mm,
            rightMargin=19 * mm,
            topMargin=20 * mm,
            bottomMargin=18 * mm,
            title=title,
            author="ComboMaster Fitness",
        )
        frame = Frame(
            self.leftMargin,
            self.bottomMargin,
            self.width,
            self.height,
            id="normal",
            leftPadding=0,
            rightPadding=0,
            topPadding=0,
            bottomPadding=0,
        )
        self.addPageTemplates(
            [PageTemplate(id="main", frames=frame, onPage=self.draw_chrome)]
        )
        styles = getSampleStyleSheet()
        self.styles = {
            "body": ParagraphStyle(
                "HandoverBody",
                parent=styles["BodyText"],
                fontName=font_name,
                fontSize=9.2,
                leading=13.2,
                textColor=INK,
                spaceAfter=6,
                allowWidows=0,
                allowOrphans=0,
            ),
            "h1": ParagraphStyle(
                "HandoverH1",
                parent=styles["Heading1"],
                fontName=font_name + "-Bold" if font_name == "Handover" else "Helvetica-Bold",
                fontSize=22,
                leading=27,
                textColor=INK,
                spaceBefore=8,
                spaceAfter=12,
                keepWithNext=True,
            ),
            "h2": ParagraphStyle(
                "HandoverH2",
                parent=styles["Heading2"],
                fontName=font_name + "-Bold" if font_name == "Handover" else "Helvetica-Bold",
                fontSize=15,
                leading=19,
                textColor=GOLD,
                spaceBefore=13,
                spaceAfter=7,
                keepWithNext=True,
            ),
            "h3": ParagraphStyle(
                "HandoverH3",
                parent=styles["Heading3"],
                fontName=font_name + "-Bold" if font_name == "Handover" else "Helvetica-Bold",
                fontSize=11,
                leading=14,
                textColor=INK,
                spaceBefore=9,
                spaceAfter=5,
                keepWithNext=True,
            ),
            "small": ParagraphStyle(
                "HandoverSmall",
                parent=styles["BodyText"],
                fontName=font_name,
                fontSize=7.1,
                leading=9.2,
                textColor=INK,
            ),
            "cover": ParagraphStyle(
                "HandoverCover",
                parent=styles["Title"],
                fontName=font_name + "-Bold" if font_name == "Handover" else "Helvetica-Bold",
                fontSize=27,
                leading=34,
                alignment=TA_CENTER,
                textColor=INK,
                spaceAfter=18,
            ),
        }

    def draw_chrome(self, canvas, document):
        canvas.saveState()
        width, height = A4
        canvas.setStrokeColor(GOLD)
        canvas.setLineWidth(0.7)
        canvas.line(self.leftMargin, height - 13 * mm, width - self.rightMargin, height - 13 * mm)
        canvas.setFont("Helvetica", 7.5)
        canvas.setFillColor(MUTED)
        canvas.drawString(self.leftMargin, 10 * mm, "ComboMaster Fitness · Handover documentation")
        canvas.drawRightString(width - self.rightMargin, 10 * mm, f"Page {document.page}")
        canvas.restoreState()


def make_pdf(path: Path, title: str, blocks):
    font_name = register_pdf_fonts()
    doc = HandoverPDF(path, title, font_name)
    story = [
        Spacer(1, 42 * mm),
        Paragraph(html.escape(title), doc.styles["cover"]),
        Paragraph("ComboMaster Fitness", ParagraphStyle(
            "Brand", parent=doc.styles["body"], alignment=TA_CENTER,
            fontSize=13, textColor=GOLD, spaceAfter=8
        )),
        Paragraph("Prepared 1 January 2027 · Based on repository review", ParagraphStyle(
            "Date", parent=doc.styles["body"], alignment=TA_CENTER,
            textColor=MUTED
        )),
        PageBreak(),
    ]
    first_h1 = True
    for block in blocks:
        kind = block[0]
        if kind == "heading":
            _, level, text = block
            if level == 1 and first_h1:
                first_h1 = False
                continue
            style = doc.styles["h1"] if level == 1 else doc.styles["h2"] if level == 2 else doc.styles["h3"]
            story.append(Paragraph(pdf_inline_markup(text), style))
        elif kind == "paragraph":
            story.append(Paragraph(pdf_inline_markup(block[1]), doc.styles["body"]))
        elif kind == "list":
            _, info, text = block
            depth, ordered, number = info or (1, False, 1)
            bullet = f"{number}." if ordered else "•"
            style = ParagraphStyle(
                "ListItem",
                parent=doc.styles["body"],
                leftIndent=12 + max(0, depth - 1) * 12,
                firstLineIndent=-9,
                spaceAfter=3,
            )
            story.append(Paragraph(pdf_inline_markup(text), style, bulletText=bullet))
        elif kind == "pre":
            story.append(Preformatted(block[1], ParagraphStyle(
                "CodeBlock", fontName="Courier", fontSize=7.3, leading=9,
                backColor=colors.HexColor("#F2F4F7"), borderPadding=6,
                leftIndent=5, rightIndent=5, spaceBefore=3, spaceAfter=7
            )))
        elif kind == "table":
            rows = block[1]
            if not rows:
                continue
            columns = max(len(row) for row in rows)
            cells = [
                [Paragraph(pdf_inline_markup(cell), doc.styles["small"]) for cell in row]
                + [Paragraph("", doc.styles["small"])] * (columns - len(row))
                for row in rows
            ]
            col_width = doc.width / columns
            table = Table(cells, colWidths=[col_width] * columns, repeatRows=1, hAlign="LEFT")
            table.setStyle(TableStyle([
                ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#EEE7D7")),
                ("TEXTCOLOR", (0, 0), (-1, 0), INK),
                ("FONTNAME", (0, 0), (-1, -1), font_name),
                ("GRID", (0, 0), (-1, -1), 0.35, colors.HexColor("#D4D8DE")),
                ("VALIGN", (0, 0), (-1, -1), "TOP"),
                ("LEFTPADDING", (0, 0), (-1, -1), 5),
                ("RIGHTPADDING", (0, 0), (-1, -1), 5),
                ("TOPPADDING", (0, 0), (-1, -1), 4),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
            ]))
            story.extend([Spacer(1, 3), table, Spacer(1, 7)])
        elif kind == "rule":
            story.append(Spacer(1, 4))
    doc.build(story)


def add_hyperlink(paragraph, text, url):
    relationship_id = paragraph.part.relate_to(
        url,
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink",
        is_external=True,
    )
    hyperlink = OxmlElement("w:hyperlink")
    hyperlink.set(qn("r:id"), relationship_id)
    run = OxmlElement("w:r")
    properties = OxmlElement("w:rPr")
    color = OxmlElement("w:color")
    color.set(qn("w:val"), "8A641D")
    properties.append(color)
    run.append(properties)
    text_element = OxmlElement("w:t")
    text_element.text = text
    run.append(text_element)
    hyperlink.append(run)
    paragraph._p.append(hyperlink)


class InlineDocx(HTMLParser):
    def __init__(self, paragraph):
        super().__init__(convert_charrefs=True)
        self.paragraph = paragraph
        self.tags = []
        self.link = None

    def handle_starttag(self, tag, attrs):
        if tag in ("strong", "b", "em", "i", "code"):
            self.tags.append(tag)
        elif tag == "a":
            self.link = dict(attrs).get("href")
        elif tag == "br":
            self.paragraph.add_run().add_break()

    def handle_endtag(self, tag):
        if tag in ("strong", "b", "em", "i", "code") and tag in self.tags:
            self.tags.remove(tag)
        elif tag == "a":
            self.link = None

    def handle_data(self, data):
        if self.link:
            add_hyperlink(self.paragraph, data, self.link)
            return
        run = self.paragraph.add_run(data)
        run.bold = "strong" in self.tags or "b" in self.tags
        run.italic = "em" in self.tags or "i" in self.tags
        if "code" in self.tags:
            run.font.name = "Consolas"
            run.font.size = Pt(9)


def docx_paragraph(document, text, style=None, bullet=False, indent=0):
    paragraph = document.add_paragraph(style=style)
    if bullet:
        paragraph.style = "List Number" if bullet[0] else "List Bullet"
        paragraph.paragraph_format.left_indent = Inches(0.25 * max(1, indent))
    parser = InlineDocx(paragraph)
    parser.feed(text)
    return paragraph


def shade_cell(cell, fill):
    properties = cell._tc.get_or_add_tcPr()
    shading = OxmlElement("w:shd")
    shading.set(qn("w:fill"), fill)
    properties.append(shading)


def add_page_number(paragraph):
    paragraph.alignment = WD_ALIGN_PARAGRAPH.CENTER
    run = paragraph.add_run("Page ")
    field = OxmlElement("w:fldSimple")
    field.set(qn("w:instr"), "PAGE")
    run._r.addnext(field)


def make_docx(path: Path, title: str, blocks):
    document = Document()
    section = document.sections[0]
    section.top_margin = Inches(0.72)
    section.bottom_margin = Inches(0.72)
    section.left_margin = Inches(0.78)
    section.right_margin = Inches(0.78)
    document.core_properties.title = title
    document.core_properties.author = "ComboMaster Fitness"
    normal = document.styles["Normal"]
    normal.font.name = "Aptos"
    normal.font.size = Pt(10)
    normal.paragraph_format.space_after = Pt(6)
    for style_name, size, color in (
        ("Heading 1", 22, "1F2937"),
        ("Heading 2", 15, "B88A2D"),
        ("Heading 3", 11, "1F2937"),
    ):
        style = document.styles[style_name]
        style.font.name = "Aptos Display"
        style.font.size = Pt(size)
        style.font.bold = True
        style.font.color.rgb = RGBColor.from_string(color)

    cover = document.add_paragraph()
    cover.alignment = WD_ALIGN_PARAGRAPH.CENTER
    cover.paragraph_format.space_before = Inches(1.7)
    run = cover.add_run(title)
    run.bold = True
    run.font.size = Pt(28)
    run.font.color.rgb = RGBColor(31, 41, 55)
    brand = document.add_paragraph()
    brand.alignment = WD_ALIGN_PARAGRAPH.CENTER
    brand_run = brand.add_run("ComboMaster Fitness")
    brand_run.font.size = Pt(14)
    brand_run.font.color.rgb = RGBColor(184, 138, 45)
    date = document.add_paragraph("Prepared 1 January 2027 · Based on repository review")
    date.alignment = WD_ALIGN_PARAGRAPH.CENTER
    date.runs[0].font.color.rgb = RGBColor(91, 100, 114)
    document.add_page_break()

    first_h1 = True
    for block in blocks:
        kind = block[0]
        if kind == "heading":
            _, level, text = block
            if level == 1 and first_h1:
                first_h1 = False
                continue
            docx_paragraph(document, text, style=f"Heading {min(level, 3)}")
        elif kind == "paragraph":
            docx_paragraph(document, block[1])
        elif kind == "list":
            _, info, text = block
            depth, ordered, _number = info or (1, False, 1)
            docx_paragraph(document, text, bullet=(ordered,), indent=depth)
        elif kind == "pre":
            paragraph = document.add_paragraph()
            paragraph.paragraph_format.left_indent = Inches(0.15)
            paragraph.paragraph_format.right_indent = Inches(0.15)
            paragraph.paragraph_format.space_after = Pt(7)
            run = paragraph.add_run(block[1])
            run.font.name = "Consolas"
            run.font.size = Pt(8)
            for run in paragraph.runs:
                run.font.color.rgb = RGBColor(31, 41, 55)
        elif kind == "table":
            rows = block[1]
            if not rows:
                continue
            width = max(len(row) for row in rows)
            table = document.add_table(rows=len(rows), cols=width)
            table.style = "Light Shading Accent 1"
            for row_index, row in enumerate(rows):
                for col_index in range(width):
                    cell = table.cell(row_index, col_index)
                    cell.text = ""
                    if col_index < len(row):
                        paragraph = cell.paragraphs[0]
                        parser = InlineDocx(paragraph)
                        parser.feed(row[col_index])
                    if row_index == 0:
                        shade_cell(cell, "EEE7D7")
                        for paragraph in cell.paragraphs:
                            for run in paragraph.runs:
                                run.bold = True
            document.add_paragraph()
        elif kind == "rule":
            paragraph = document.add_paragraph()
            paragraph.paragraph_format.space_after = Pt(4)
    footer = section.footer.paragraphs[0]
    footer.text = "ComboMaster Fitness · Handover documentation  |  "
    add_page_number(footer)
    document.save(path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", choices=SOURCES, help="Build one document only")
    args = parser.parse_args()
    selected = (args.source,) if args.source else SOURCES
    for stem in selected:
        source = ROOT / f"{stem}.md"
        blocks = parse_source(source)
        title = title_for(stem)
        pdf_path = ROOT / f"{stem}.pdf"
        docx_path = ROOT / f"{stem}.docx"
        make_pdf(pdf_path, title, blocks)
        make_docx(docx_path, title, blocks)
        print(f"Built {pdf_path.name} and {docx_path.name}")


if __name__ == "__main__":
    main()
