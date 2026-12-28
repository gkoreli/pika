---
title: "Keep unsaved words on the right branch and path"
who: Jo
types: [text]
covers:
  - "apps/web/src/nodes/document-*.ts"
  - "apps/web/src/nodes/DocumentDiskBar.tsx"
  - "apps/web/src/nodes/editor.ts"
  - "apps/web/src/documents/files/**"
  - "packages/pika-node/src/checkouts.ts"
  - "packages/pika-node/src/repository.ts"
  - "packages/pika-node/src/files.ts"
needs: [node, git, pinyin]
minutes: 12
---

## Setup
Run Git only in the [private repository](README.md#repository-markdown). Start on main. Make Routes.md and Restore.md with the shift paragraphs. Add `- Meet Jo` as a separate list in Routes.md. Commit the fixtures with a disposable identity.
Create branch south, change only `North gate` to `South gate` in Routes.md there, commit and return to main. Keep both committed versions. Schedule timed Git operations from a separate shell in the same test repository.

## Steps
1. Open Routes.md. Run `git checkout south`. Compare the branch, text and disk without reopening.
2. After Jo in the list type `mingtian` in Pinyin and choose 明天. Check out main immediately after Space, before autosave. Restore ABC. Confirm main on disk and inspect **Compare**. Repeat if the word was already saved or Git refused the switch.
3. Choose **Use the file's**. Check main, append 中文 (`zhongwen`) to the list and wait for save. Run `git stash push -- Routes.md`, inspect, then `git stash pop`. Commit Routes.md. Check disk and the tab after each operation.
4. Open Restore.md. Delete it on disk, wait for the warning and check that it stays absent. Run `git restore -- Restore.md`. Wait for the warning to clear.
5. Append 明天 after the east gate sentence. Before autosave run `git mv Restore.md Moved.md`. Wait for the warning. Change `sunset` to `9 PM` in Moved.md, then `git mv Moved.md Restore.md`. Check both paths and reopen.

## Must hold
- Clean checkout follows south. With unsaved words the bar names both branches and holds 明天 for a decision. Nothing writes those words to main without consent.
- Stashing removes 中文 from disk and the visible text. Popping brings it back once. Committing leaves both unchanged.
- A missing path is never silently recreated. The draft stays available. After the return, Restore.md holds both 明天 and 9 PM once, with no stray Moved.md.

## Evidence
Record branch names, commit IDs, `git status --short`, byte reads, warning and choice at each transition. Verify checkout and rename both beat the save.
