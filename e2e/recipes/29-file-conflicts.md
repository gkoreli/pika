---
title: "Choose between edits to the same words and recover a stale write"
who: Mira
types: [text]
covers:
  - "apps/web/src/nodes/DocumentDiskBar.tsx"
  - "apps/web/src/nodes/document-*.ts"
  - "apps/web/src/nodes/editor.ts"
  - "apps/web/src/documents/OpenFile.tsx"
  - "apps/web/src/documents/files/**"
  - "packages/docs-text/src/merge.ts"
needs: [node, pinyin]
minutes: 10
---

## Setup
Use the [shift paragraphs](README.md#repository-markdown) in Conflict.md, Stale.md and Transit.md. Take an independent byte snapshot of each before opening. Schedule the script without changing window focus.

## Steps
1. Select only Mira in Conflict.md. Type `zhongwen` in Pinyin. While marked, let `edit` replace Mira with DORA. Confirm DORA on disk before choosing 中文 with Space. Restore ABC.
2. Wait at least three seconds, read disk, open **Compare** and predict what each button will save. Choose **Use the file's**. Read again. Click the text, press Command-Z, then Shift-Command-Z, reading after each. Leave DORA saved.
3. Select DORA. Repeat with `mingtian` → 明天 and the script writing LYDIA over DORA. Choose **Use mine**. Wait for 明天 on disk. Undo, wait for disk, then Redo. Capture any renewed choice before answering.
4. In Stale.md append 中文 after the east gate sentence. Confirm it on disk. Have `write` replace the whole file from the opening snapshot with only `sunset` changed to `SIX`. Find the deletion in **Changes on disk** and revert just that deletion.
5. In Transit.md append 中文 again. Have `write` change sunset to SEVEN from the old snapshot, this time after Space but before 中文 reaches disk. Wait for save. Verify the order from the byte watch. Repeat with a fresh copy if autosave won.
6. Resolve any remaining choice explicitly, then close and reopen all three files. Compare each with disk.

## Must hold
- Compare identifies the two texts in plain language. The file stays at DORA or LYDIA until a choice. The chosen words appear once.
- Undo never silently overwrites the script’s words. Restoring a competing draft can ask again. Other lines survive Undo and Redo.
- The later whole-file write may remove saved 中文. The deletion must be visible and recoverable alongside SIX. The earlier write must preserve both 中文 and SEVEN after save.

## Evidence
Keep both comparisons, predictions, choices, Undo and Redo views, original snapshots and timed disk reads through recovery and reopen.
