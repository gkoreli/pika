---
title: "Cancel a Chinese syllable without losing the search"
who: Lin
types: [text, slides, typst, web]
covers:
  - "apps/web/src/documents/DocumentsList.tsx"
  - "apps/web/src/documents/DocumentsWorkspace.tsx"
needs: [pinyin, agent]
minutes: 3
---

## Setup
Create `Baseline 中文`, `Baseline English` and `Archive`. Record their IDs and confirm the saved titles by agent read. Wait for all three in the unfiltered library. Record any stale row before revisiting the list.

## Steps
1. Use real keys for the whole search, without pasting. Type `Baseline ` in ABC, then `zhongwen` in Simplified Pinyin and press Space for 中文.
2. Wait for filtering to settle. Capture the query and results. Without selecting text, append `ceshi` and press Escape once while it is underlined.
3. Wait for results to settle. Without refocusing, type `ceshi` again, commit 测试 with Space, then restore ABC. Reread the titles by ID.

## Must hold
- After committing 中文 and before typing `ceshi`, the field shows `Baseline 中文` and only that document matches.
- After Escape, the candidate panel closes. The field still contains `Baseline 中文`, retains focus and shows the original result set.
- The next commit gives `Baseline 中文测试`. No document opens and no saved title changes.

## Evidence
Capture the query, focus and results before, during and after cancellation, then the next commit and title reads. Score panel closure separately, untested if unseen. Repeat over selected text in [19](19-cancel-selection.md).
