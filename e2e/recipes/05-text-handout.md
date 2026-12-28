---
title: "Share a readable shift handout"
who: Sam
types: [text]
covers:
  - "apps/web/src/documents/DocumentsList.tsx"
  - "apps/web/src/documents/OpenDocument.tsx"
  - "apps/web/src/documents/modes/text/**"
  - "packages/docs-text/src/**"
  - "apps/web/src/documents/transfer.ts"
needs: [agent]
minutes: 10
---

## Setup
Start a new text document for volunteers staffing a morning count. Use a local Markdown file as the handoff.

## Steps
1. Give the page the heading `Friday count`. Write `Meet at East gate by 07:45.` and make only `East gate` bold.
2. List two tasks, `Count bicycles` and `Record rain`. Quote `One rider, one tally.`
3. Make a two-column table with `Time` and `Lead` above `08:00 | Jo` and `09:00 | Lin`. Add `Return sheets to Sam.` after the table.
4. Inspect the Markdown and preview. In source change `07:45` to `07:40`, then return to rich editing and rename the document `Friday shift sheet`.
5. Reopen it from the library. Export Markdown, open the saved file locally as text and read the document as the agent.

## Must hold
- In the library the new title opens the same handout. On screen there is one heading, one bold phrase, two list items, a quote and three table rows including headers.
- In both views the closing instruction is outside the table. Each person still occupies the correct time slot.
- The file and agent read contain the ordered content once, with `07:40` and no `07:45`. The file represents the emphasis, quote, list and table in Markdown.

## Evidence
Save the reopened layout, source and export. Note any action that required switching views to finish.
