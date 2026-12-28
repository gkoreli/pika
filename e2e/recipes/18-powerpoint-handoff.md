---
title: "Give a presenter an editable PowerPoint deck"
who: Mira
types: [slides]
covers:
  - "apps/web/src/documents/modes/slides/export.ts"
  - "apps/web/src/documents/modes/slides/index.tsx"
  - "packages/docs-slides/src/pptx/**"
  - "packages/docs-slides/src/layout/**"
  - "packages/docs-slides/src/render/**"
  - "packages/docs-slides/src/model/**"
needs: [powerpoint]
minutes: 35
---

## Setup
Earlier failures — Rotated shape labels broke within words, scatter plots gained extra values, and some line breaks and axis limits differed from Pika.
Use a deck and matching Pika slide images from the same build, or assemble these slides in Pika and capture each presented slide before exporting PPTX.
- A title with notes, a wrapping bullet and an italic Courier New paragraph. A table, local picture, grouped shapes and a connector attached to two shapes.
- Upright and rotated parallelograms and chevrons with enough room for `parallelogram`, `chevron` and `Plan, then ship`.
- Bar, line, area and pie charts for 80, 96 and 88. Two scatter plots of those values against 1, 2, 3, one with values shown, the other without.

Use additional slides to avoid crowding. Work only on a local copy in installed Microsoft PowerPoint.

## Steps
1. Open the copy and compare every slide with its Pika reference. Check notes and run the slide show.
2. Append `[edit]` to a title, bullet, table cell and rotated label. Move and resize the picture and group. Move one connected shape and adjust the connector.
3. Select each chart and change its colour. Inspect data editing. If unavailable, try inserting a native chart in a new disposable PowerPoint deck and record what happens.
4. Save the edited deck under a new local PPTX name, close it and reopen it.

## Must hold
- PowerPoint opens, saves and reopens without repair or conversion prompts. The slide show runs and speaker notes remain attached to the right slides.
- All objects appear. Line breaks match the reference, including intact shape labels. No new clipping or overlaps appear.
- Values, axis steps and bounds match the reference. Only the labelled scatter plot shows value labels. Small native legend, axis-title and area-label shifts may differ.
- Each tested object is selectable and editable in its own format. The attached connector follows the moved shape. The reopened deck retains all deliberate edits.

## Evidence
Keep app version, slide-by-slide comparisons, prompt text, chart labels and limits, notes and reopened edits. If native chart creation requires unavailable Excel, mark data editing untested and record the control result.
