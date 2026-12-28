---
title: "Leave a cell while an agent changes the same row"
who: Jo
types: [table, text, diagram, slides]
covers:
  - "apps/web/src/documents/modes/table/**"
  - "apps/web/src/documents/modes/text/**"
  - "apps/web/src/documents/canvas/TextField.tsx"
  - "apps/web/src/documents/modes/slides/text-session.ts"
  - "packages/docs-table/src/**"
  - "packages/documents/src/table-session.ts"
  - "packages/docs-script/src/**"
needs: [agent, pinyin]
minutes: 5
---

## Setup
Use a fresh Table per trial. Add Owner (text) and Rank (number). Enter three rows named Vests, East gate and Doors with ranks 1, 2, 3. Give East gate to Lin. Sort Rank ascending.
Read the middle row. Use its ID without the `row:` prefix in a delayed [script](README.md#play-the-agent). For example, `const r=doc.get("row_…"); if(r.get("Name")!=="East gate") throw Error("changed"); r.set("Name","South gate")`. Adapt the field and values below.

## Steps
1. Schedule the write followed by a direct read as in [04](04-agent-during-composition.md). Double-click the middle Name and put the caret at its end. Except in Untouched, type `zhongwen` in Pinyin before the write. Keep focus and leave the draft marked until the read confirms the agent’s value.

| Trial | Agent writes | Then do this in order |
| --- | --- | --- |
| Untouched | Name → South gate | Type nothing. Click another cell without pressing Return or Escape. |
| Cancel draft | Name → South gate | Escape once while marked. Inspect the still-open editor. Click another cell. |
| Cancel cell | Name → South gate | Space for 中文, then Escape to leave the editor. |
| Save cell | Name → South gate | Space for 中文, then Return. Capture any choice before answering. |
| Neighbour | Owner → Mira | Space, then Return. |
| Sort key | Rank → 4 | Watch the row before Space, after Space and after Return. |

2. Restore ABC. Wait for sync and reread by ID. Record any conflict and both values. Try one Undo on a saved overwrite. Reopen and reread.
3. Repeat Untouched in a Text table cell, a diagram label and a slide title. Open `East gate` for editing, wait for the agent to replace it with `South gate`, click outside without typing and reread.

## Must hold
- Untouched and cancelled edits leave South gate intact. Saving a competing edit must reveal the agent’s value and preserve the owner’s words. No silent overwrite.
- The active row stays put until editing ends. The last two trials save `East gate中文` with Mira or rank 4 respectively. Rank 4 then sorts last. No draft syllables persist.

## Evidence
Keep timestamps, row or element IDs, the focused editor, remote read before leaving, conflict wording and settled reads. Repeat a write that missed the editing interval.
