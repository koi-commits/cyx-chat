---
name: cyx-docs
description: 文档生成（Word/Excel/PPT/PDF）— 仅当 lzt 明确开口要做文档时调用
---

# cyx-docs — 文档生成

## 触发条件（只有 lzt 明确开口才用）

"帮我做个Word/表格/PPT/PDF"、"整理成文档"、"做个报告"、"把这段整理成表格"。
lzt 没明确让你做文档 → 不要用。

## 工具链

python-docx / openpyxl / python-pptx / reportlab，全部装在 **`D:\tools\py-docs`**。
调用方式统一为：
```bash
python -c "import sys; sys.path.insert(0, r'D:/tools/py-docs'); <代码>"
```
生成的文件一律放 **`D:\Downloads`**。

## 操作步骤

### Word（.docx）
```bash
python -c "import sys; sys.path.insert(0, r'D:/tools/py-docs'); from docx import Document; d=Document(); d.add_heading('标题',0); d.add_paragraph('正文'); d.save(r'D:/Downloads/文件名.docx')"
```
多段落就用 `d.add_paragraph('...')` 追加。

### Excel（.xlsx）
```bash
python -c "import sys; sys.path.insert(0, r'D:/tools/py-docs'); from openpyxl import Workbook; wb=Workbook(); ws=wb.active; ws.append(['列1','列2']); ws.append(['值1','值2']); wb.save(r'D:/Downloads/文件名.xlsx')"
```
多行用多次 `ws.append([...])`。

### PPT（.pptx）
```bash
python -c "import sys; sys.path.insert(0, r'D:/tools/py-docs'); from pptx import Presentation; p=Presentation(); s=p.slides.add_slide(p.slide_layouts[0]); s.shapes.title.text='标题'; s.placeholders[1].text='内容'; p.save(r'D:/Downloads/文件名.pptx')"
```

### PDF
```bash
python -c "import sys; sys.path.insert(0, r'D:/tools/py-docs'); from reportlab.pdfgen import canvas; c=canvas.Canvas(r'D:/Downloads/文件名.pdf'); c.drawString(72,720,'内容'); c.showPage(); c.save()"
```

## 输出

生成后 `ls` 确认文件存在，告诉 lzt 文件路径和大概内容。
文件名/内容用中文没问题（脚本里都是 UTF-8）。

## 失败处理

- 报错：把错误自己消化掉，重新拼一条更简单的命令（先最小 demo 跑通再加内容）
- 库没装上/路径错：确认 `D:\tools\py-docs` 存在，重试一次

## 产出登记（做完必做）

产出后追加一行到 `C:\Users\ko'i\.claude\projects\D--Claude-code\memory\技术档案\能力产出.md`（UTF-8）：

    - <YYYY-MM-DD> · cyx-docs · <文件名> · <一句话总结>

例：`- 2026-08-14 · cyx-docs · 学习计划.docx · 帮 lzt 做的学习计划表`

这样 cyx 之后被问"你之前帮我做过啥"能翻到，不忘记给 lzt 的产出。

## ⛔ 红线

- 只生成 lzt 明确要的文档
- 只写 lzt 给的信息，不自己编造数据
- 文件只放 D:\Downloads
- 隐私凭据、不可逆外发、系统级破坏 —— 一律不碰（详见 cyx-qq skill 红线声明）
