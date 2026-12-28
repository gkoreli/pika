---
title: "Finish a word while an agent edits the draft"
who: Lin
types: [text]
covers:
  - "apps/web/src/documents/modes/text/**"
  - "packages/docs-text/src/**"
  - "packages/documents/src/session.ts"
  - "packages/documents/src/authority.ts"
  - "workers/pika-docs/src/document-do.ts"
needs: [pinyin, agent]
minutes: 8
---

## Setup
Start each trial with `Meet on Friday.` and the second paragraph below in a fresh document. Read both as the agent. Prepare the indicated `replace_text` request in a private shell. Prefix it with `sleep 8 && date &&` and timestamp the response.

| Trial | Paragraph two | Put caret after | Agent changes | Expected paragraphs after sync |
| --- | --- | --- | --- | --- |
| Other paragraph | `Gate opens.` | `opens.` | `Friday` → `Monday` | `Meet on Monday.` / `Gate opens. 中国!` |
| Same paragraph | `Gate opens.` | `opens.` | `Gate` → `East gate` | `Meet on Friday.` / `East gate opens. 中国!` |
| Both neighbours | `Gate opens early.` | `opens` | `opens` → `closes` and `early` → `late` | `Meet on Friday.` / `Gate closes 中国! late.` |

In the last trial use two operations on the same block in one request. Leave the existing space before `early` in place.

## Steps
1. Start the delay, focus the indicated position and type one space in ABC, then `zhongguo` in Simplified Pinyin. Keep focus and leave the draft open through the request.
2. Capture the marked draft before the request and the same spot after the response. Choose 中国 with Space. Return to ABC and type `!`. Verify the request succeeded between the captures. Repeat a mistimed trial.
3. Wait for sync, reopen and read both paragraphs. Preview each history entry around the edit. Only if a preview contains draft syllables, save evidence, restore that entry on this disposable document and reread.

## Must hold
- On screen the active composition survives the request at its original insertion point. The remote edit may appear after commit.
- The reopened screen and agent read both match the table exactly.
- Available history previews and restored text contain no uncommitted syllables. A snapshot before commitment may omit the word.

## Evidence
Keep timestamps, both images, the committed result and readbacks. Score preview and restore separately. Mark missing snapshots untested and note when no preview called for restore. For a clean restore use [11](11-restore-version.md).
