---
title: "Cancel Pinyin over selected text without losing it"
who: Lin
types: [text, slides, typst, web]
covers:
  - "apps/web/src/documents/DocumentsList.tsx"
  - "apps/web/src/documents/DocumentsWorkspace.tsx"
  - "apps/web/src/documents/modes/**"
  - "packages/docs-text/src/rich/**"
  - "packages/documents/src/session.ts"
needs: [pinyin, agent]
minutes: 4
---

## Setup
Use `Meet at 东门 today.` in each place. Type `dongmen` with real Pinyin keys and choose 东门. Save the baseline and read it by ID before each trial.
- Text paragraph, filled table cell (select text inside the cell), Markdown source, Typst source, HTML paragraph in source and slide title at 100%.
- Direct web field — in **Select elements and text**, double-click a plain paragraph in Preview.
- Search — give one document that exact title and a second one `Meet at West Gate today.` as a contrast. Type the full first title in library search and wait for one match.

## Steps
1. Select just 东门, with both spaces outside the highlight. Capture the selection.
2. In Simplified Pinyin type `dongdamen` with real keys. While the replacement is underlined press Escape once. Inspect the field before changing focus. Do not Undo or retype anything. Restore ABC.
3. In the direct web field press Return to accept. For documents wait for sync, close, reopen and reread as the agent. For search check the query and results, then reread both saved titles by ID.
4. Run an extra Web trial with `<h1>East gate<br>东门</h1>`. Save a baseline export. In Preview double-click 东门 in selection mode. Capture any automatic source selection and repeat steps 2–3 with `zhongwen` over that entire selection. Export HTML again and compare.

## Must hold
- Immediately after Escape the complete original text is visible once, including the selected words and their neighbours. No draft or replacement remains in the field.
- The reopened document and agent read match the original, including the cell contents and any markup. In the heading trial both languages and the line break survive in source and export.
- Search keeps focus, the full query and its single result. Neither saved title changes. The agent can verify titles only, so check the query on screen.

## Evidence
Keep selected, marked, cancelled and reopened views, before and after reads and the heading export. If double-click selects nothing, record that path as untested and try selecting `East gate<br>东门` manually in source as a separate control.
