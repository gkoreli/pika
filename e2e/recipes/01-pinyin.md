---
title: "Write in Chinese at every insertion point"
who: Lin
types: [text, slides, typst, web]
covers:
  - "apps/web/src/documents/modes/**"
  - "apps/web/src/documents/*.tsx"
  - "apps/web/src/nodes/chrome/InlineRename.tsx"
  - "apps/web/src/nodes/workspace/ComposerDock.tsx"
  - "apps/web/src/components/messenger/Composer.tsx"
needs: [pinyin]
minutes: 4
---

## Setup
Run once per place with a fresh draft and the caret between identifiable words where possible. For selection replacement use [19](19-cancel-selection.md) separately.
- Text (9) — paragraph, heading, list item, middle and end of bold, filled and empty table cells, after typing `/` with the menu open, Markdown source.
- Slides (13) — title, bullet, table cell and shape label each at 50%, 100% and 200%, then speaker notes at fit.
- Source and preview (3) — Typst source, HTML source and a plain paragraph in Web preview. In **Select elements and text**, double-click the paragraph to edit it.
- Shared (5) — document title, library search, new comment, reply to an existing comment, docked agent draft. Only the last needs a provided connected test session. Never send the draft.

## Steps
Use real key events throughout, never paste or simulate composition. Start in ABC, then switch to Simplified Pinyin.
1. Type `zhongwen`. Inspect the underlined draft and candidate list, then choose 中文 with Space. If the order differs, record how you chose the intended word.
2. Type `shanghai`, press 2 and record the actual text it inserts. Type `ceshi` and press Escape once.
3. Type `zhongguox`, delete the x with Backspace and choose 中国 with Space. Type `beijing` and press Return.
4. Commit `jintian` with Space, use ABC for ` Pika `, then commit `ceshi` and `chenggong` in Pinyin with a comma between them and a period at the end. Capture the sentence, press Command-Z once and record exactly what disappeared. Restore ABC.

## Must hold
- On screen, each choice appears once at the caret. Escape removes just `ceshi`. Backspace edits the draft. Return commits `beijing` without submitting, splitting a line or invoking a shortcut.
- The mixed sentence reads `今天 Pika 测试，成功。` before Undo. Undo may remove punctuation alone or a longer suffix of that sentence. No phonetic draft appears. Surrounding text stays intact.
- The candidate list opens beside the insertion point, including after zooming. The caret and typed text stay visible together.

## Evidence
Record each key outcome per place. Score field contents, caret visibility, panel visibility and panel distance separately. If controls cover text, keep the screen and focused field value. Capture the panel especially in a paragraph, filled cell, 200% title and Typst. Mark unseen panel checks untested if the capture omits it.
