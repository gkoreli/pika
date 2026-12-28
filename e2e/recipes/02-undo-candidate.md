---
title: "Undo one Chinese word without leaving a draft"
who: Lin
types: [text, slides, typst, web]
covers:
  - "apps/web/src/documents/modes/**"
  - "packages/docs-text/src/rich/**"
  - "packages/documents/src/session.ts"
needs: [pinyin, agent]
minutes: 4
---

## Setup
Repeat in a text paragraph, empty and filled cells, Markdown, a slide title, Typst source, HTML source and a directly edited web paragraph.
For direct editing choose **Select elements and text** in Web preview and double-click a plain paragraph.
Give each document a unique name. Use `East gate` except in the empty cell. Save and read the baseline, then reopen for a fresh undo history before each trial. Put the caret at the end.

## Steps
1. With real keys, switch to Simplified Pinyin, type `zhongwen` and press Space for 中文. Do not paste, click away or add punctuation.
2. Once 中文 replaces the underlined draft, capture it and immediately press Command-Z exactly once. Record the result before changing focus. Return to ABC.
3. In a direct web edit check the field, press Return to accept and check the page again. Wait for sync, reread as the agent and reopen. Export Markdown, Typst or HTML. For slides compare the visible title with the agent’s title line.
4. Repeat from the reopened baseline with `beijing` and Return to commit literal `beijing`. Wait at least three seconds before Undo.

## Must hold
- On screen the committed word appears exactly once, then one Undo returns to the original text or empty cell. Neither `zhong wen` nor `bei jing` appears.
- The reopened field, agent read and any source export match the baseline. Neither the candidate nor any part of its phonetic spelling has become document text.

## Evidence
Keep before, commit, Undo and reopened images plus the final read and available source. Record location, milliseconds from commit to Undo and exact unexpected characters.
