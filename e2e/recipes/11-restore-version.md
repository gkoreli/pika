---
title: "Return to an earlier plan without losing the later draft"
who: Mira
types: [text, slides, typst, web]
covers:
  - "apps/web/src/documents/HistoryPanel.tsx"
  - "apps/web/src/documents/OpenDocument.tsx"
  - "packages/documents/src/restore.ts"
  - "packages/documents/src/authority.ts"
  - "packages/documents/src/session.ts"
  - "workers/pika-docs/src/document-do.ts"
needs: [agent]
minutes: 7
---

## Setup
For each type write `East gate at 08:00` in a paragraph, slide title, Typst heading or web heading. Include `Bring a vest` in a separate element. Wait for the agent to see both.

## Steps
1. Save a named version `Original rota`. Change the first line to `West gate at 09:30` and name that version `Later rota`.
2. Add `Call Jo` to the second element, wait for sync and record the current content without naming another version.
3. Preview Original rota. Read the live document as the agent while previewing it. Leave the preview without restoring and inspect the editor.
4. Restore Original rota, confirm and reopen. Inspect the current document, Later rota and the snapshot from immediately before restoration. Reread the current document as the agent.

## Must hold
- The original preview shows East and 08:00. During preview the agent still reads West, 09:30 and `Call Jo`. Exiting preview leaves those edits in the editor.
- After restoration both the reopened screen and the agent show East, 08:00 and `Bring a vest` with no West, 09:30 or `Call Jo`.
- History still shows the named later version with West and no `Call Jo`. The pre-restore snapshot also includes `Call Jo`. Previewing either leaves the restored document unchanged.

## Evidence
Record version names and times, preview and live text at the same moment, restored readback and the two distinct later snapshots.
