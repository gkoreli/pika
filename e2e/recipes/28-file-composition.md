---
title: "Keep the caret while another writer replaces the file"
who: Lin
types: [text]
covers:
  - "apps/web/src/nodes/document-*.ts"
  - "apps/web/src/documents/OpenFile.tsx"
  - "apps/web/src/documents/files/**"
  - "apps/web/src/documents/modes/text/**"
  - "packages/docs-text/src/rich/**"
  - "packages/docs-text/src/merge.ts"
  - "packages/pika-node/src/files.ts"
needs: [node, pinyin]
minutes: 7
---

## Setup
Open a fresh Race.md with the [shift paragraphs](README.md#repository-markdown). Keep all three trials in that file. Start a timestamped byte watch before typing.
Arrange each `edit` on a delay so it runs without taking focus. Read the file at its original path after replacement, with the word still underlined. Repeat any write outside that interval.

## Steps
1. Click immediately after the period in `Meet Mira at noon near the east gate.` Type `zhongwen` in Pinyin. Hold the composition open ten seconds while the script changes `sunset` to `dusk` under Supplies.
2. Watch the caret and the surrounding lines. Choose 中文 with Space, restore ABC, wait for save and read the file.
3. At the same sentence’s new end compose `mingtian`. While marked, have the script change `Mira` to `Dana` in that paragraph. Commit 明天 and check again.
4. Append `huijia` there. While marked, have the script insert a paragraph `Start at dawn.` before North gate and `Finish by noon.` after Bring two maps, in two separate edits. Commit 回家, check and reopen.
5. Repeat the last insertion in a fresh copy with Escape instead of Space. For a replacement of the selected words themselves use [29](29-file-conflicts.md).

## Must hold
- Until each commit the file contains only the previous saved text and the script’s edits. No draft letters or candidate spaces reach disk.
- The caret stays beside the intended words as lines move. No jump to a different paragraph, lost first key or doubled insertion.
- After step 4 the sentence is `Meet Dana at noon near the east gate.中文明天回家`. Both new paragraphs and dusk survive. In the cancelled trial both new paragraphs survive without 回家.

## Evidence
Keep the marked views, caret neighbours, edit and commit times, disk samples throughout the hold and the reopened file. Score each placement separately.
