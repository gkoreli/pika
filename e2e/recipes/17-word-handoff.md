---
title: "Hand off a long document that a colleague can edit in Word"
who: Mira
types: [text]
covers:
  - "apps/web/src/documents/modes/text/exportDocx.ts"
  - "apps/web/src/documents/modes/text/index.tsx"
  - "packages/docs-text/src/docx.ts"
  - "packages/docs-text/src/parse.ts"
  - "packages/docs-text/src/rich/**"
needs: [word]
minutes: 30
---

## Setup
Earlier failures — Word showed Compatibility Mode and a format warning, relative links lost their targets and short words split inside table cells.
Use installed Microsoft Word. Import a private copy of `docs/rfcs/RFC-010.md` as Markdown and export DOCX. For a second DOCX enter `[Go to shifts](#shifts)`, a paragraph, then `## Shifts` in Markdown source with blank lines between blocks.
Keep the source and Pika views as references. Open only copies of the two exports.

## Steps
1. Note any prompt and compatibility indicator on opening. Inspect the long document page by page and compare its navigation headings and section order with the source.
2. Inspect nested ordered and unordered lists, code, quotations and every table. In the route table under 4.1.4 inspect Stage, Methods, POST, DELETE and HEAD.
3. Inspect the hyperlink addresses of RFC-001, RFC-003 and RFC-006 in Word without following them. Follow only the internal Shifts link in the short document.
4. In the long copy append `[body]` to a paragraph, `[item]` to a list item and `[cell]` inside a table cell. Insert a row containing `New shift`.
5. Save under a new local DOCX name. Close that document and reopen the edited copy in Word.

## Must hold
- Word opens, saves and reopens without a repair, format conversion or compatibility warning. The title bar shows no Compatibility Mode.
- Navigation levels, section order, list nesting, numbering, quotes and code match the rendered source. Tables stay within each page. The five short words are intact. Long paths may wrap.
- The three relative targets identify the corresponding Markdown files. The internal link jumps to the Shifts heading.
- After reopen all four edits are present in native structures. The list still numbers correctly and the new row belongs to the table. TeX and Mermaid may remain source text.

## Evidence
Keep prompt wording, app version, page numbers, affected source and rendered excerpts, link destinations, navigation view and reopened edits. Identify any pages skipped.
