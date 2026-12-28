---
title: "Type into a table, cancel a replacement and undo a paste"
who: Lin
types: [table]
covers:
  - "apps/web/src/documents/modes/table/**"
  - "apps/web/src/documents/modes/text/**"
  - "packages/docs-table/src/**"
  - "packages/documents/src/table-session.ts"
needs: [pinyin, agent]
minutes: 6
---

## Setup
Create a Table. Add one empty row. Leave Name at its original width so a long value wraps.
Use the real-key sequence in [01](01-pinyin.md), including the mixed sentence and one Undo. Record the actual second candidate.

## Steps
1. Single-click the empty Name cell. Without Return or a double-click, switch to Pinyin and type just `z`. Capture it. Continue with `hongwen` and the rest of 01. Inspect the last line and caret before Undo. Press Return in ABC to save.
2. Add a second row. Open its Name with Return and repeat 01, again checking the wrapped text before Undo. Save, wait for sync and read both rows.
3. Double-click the second Name, select its entire value inside the editor, type `zhongwen` in Pinyin and press Escape once while marked. Inspect before clicking away. Restore ABC, click another cell and reread.
4. As the agent run the following [script](README.md#play-the-agent). Reread and keep the setup change.

```js
doc.addColumn({name:"State",type:"select",options:["Open","Done"]})
doc.addColumn({name:"Owner",type:"text"})
doc.insert([{Name:"Doors",State:"Open",Owner:"Sam"}])
doc.addView({name:"Shifts",type:"board",groupBy:"State"})
```

5. Run 01 separately in an empty State picker, the Owner column name, a Name filter value, row search, the Doors card title in Shifts and its row page body. In search capture the committed prefix after `shanghai` → 2, then `ceshi` → Escape. Restore the column name and clear filters and search between trials.
6. Back in the grid copy a filled Name cell with Command-C. Single-click an empty Owner cell, paste with Command-V and read both cells. Press Command-Z once, reopen and reread.

## Must hold
- The first `z` starts the draft. The caret and wrapped line stay visible. Each field meets 01. Escape in row search removes only the marked letters.
- Cancelling over a value preserves every character on screen and in the saved row. Paste copies one whole value. Undo empties just its destination.

## Evidence
Capture the first key, both last lines, selection, Escape, paste and Undo. Keep row IDs, focused values and reads before and after.
