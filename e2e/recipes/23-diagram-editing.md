---
title: "Correct a word on a shape and move a connected group"
who: Lin
types: [diagram, slides]
covers:
  - "apps/web/src/documents/canvas/**"
  - "apps/web/src/documents/modes/diagram/**"
  - "apps/web/src/documents/modes/slides/**"
  - "packages/docs-diagram/src/**"
  - "packages/docs-canvas/src/**"
  - "packages/docs-script/src/diagram.ts"
needs: [pinyin, agent]
minutes: 12
---

## Setup
Draw two boxes, Gateway and Log, with a line labelled `write` from Gateway to Log. Also make a two-slide deck with `Team assignments` as the second title. Save and read the shape, title and slide IDs.

## Steps
1. Single-click Gateway so the box has handles and no text caret. Run [01](01-pinyin.md) through the first Escape. Capture the first letter. If Escape deselects the box, single-click it again before the next step.
2. In Pinyin type `zhongguox` and press Backspace once to correct the x, even if no draft appeared. If the object disappears, restore ABC, reread by ID, try Command-Z in place, then toolbar Undo only if still missing. Otherwise finish 01.
3. Repeat just the correction from a fresh single click on the second slide’s title, then from a click on its thumbnail in the strip. Keep focus on that target through Backspace. Check both slide count and title after each trial.
4. Run 01 after double-clicking a box, on the line label, on a container title and in the page name. Watch the second line when text wraps. Inspect where a new container lands relative to the existing labels.
5. Restore the original box names. Start this delayed [script](README.md#play-the-agent) as in [04](04-agent-during-composition.md). Open Gateway and type `ceshi` at its end in Pinyin. Keep the draft marked through the layout change. Commit 测试 with Space, restore ABC, click away and reread.

```js
const p=doc.page()
const n=p.addNode({text:"Index"})
p.connect(p.node("Log"),n,{text:"record"})
p.layout({flow:"down"})
```

6. On a fresh page use the mouse to place Web → Gateway → Queue in Intake and Worker → Store → Report in Services. Use containers and drag between connection dots. Connect Queue → Worker. Move Services by its border. Reopen, export draw.io and import it as a copy.

## Must hold
- The first letter starts editing a selected shape. Backspace edits a draft without removing a shape, title or slide. Labels and caret remain readable. All opened fields meet 01.
- After layout the page retains Gateway测试, Log, Index and both connections. Only the three children of Services move with it. All five arrows keep their endpoints and directions on reopen and reimport.

## Evidence
Keep selection, marked text, Backspace, IDs and recovery method. Capture both layouts, the moved group and the imported copy.
