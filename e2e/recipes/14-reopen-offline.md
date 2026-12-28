---
title: "Get back to an unfinished document while still offline"
who: Jo
types: [text, slides, typst, web]
covers:
  - "apps/web/src/documents/DocumentsList.tsx"
  - "apps/web/src/documents/DocumentsWorkspace.tsx"
  - "apps/web/src/documents/OpenDocument.tsx"
  - "apps/web/src/documents/held.ts"
  - "apps/web/src/documents/status.tsx"
  - "packages/documents/src/local.ts"
  - "packages/documents/src/documents-client.ts"
  - "apps/web/src/documents/modes/typst/**"
  - "apps/web/src/documents/modes/web/**"
  - "apps/web/public/doc-frame.html"
needs: [relay, agent]
minutes: 7
---

## Setup
Earlier failures — A new paper disappeared from the offline list, a renamed page appeared as Untitled and a reopened web preview stayed blank after reconnect.
Run twice per type with the README relay and a fresh profile. Start with an empty library. Create `Friday sheet`, rename to `Gate roster` and write `Shift Friday` in a paragraph, slide subtitle, Typst line or web paragraph.
In trial A stay in the document. In trial B first return to the online library, verify the renamed row and reopen. Check the title and body by agent read.

## Steps
1. Cut the relay and append ` first` to the line. Prove the server lacks that word. As the agent change `Friday` to `Tuesday`.
2. Continue offline for a minute, appending ` second` and then ` third`. Close to the library within the app. Do not reload or quit the browser.
3. Find the renamed document and reopen while still cut. Inspect the editor, status and available preview. If blocked, record what the list offers and try once more.
4. Confirm the agent still sees only `Shift Tuesday`. Restart the relay. Reopen if blocked, then inspect sync and preview before touching any recovery control. If needed, try the offered recovery separately.

## Must hold
- In both trials the offline library identifies the current document by its new title, warns of stale data and lets the writer return to it.
- The offline editor contains `Shift Friday first second third`. Previews show the local draft or explain why it is unavailable. No saved-to-server claim appears.
- After sync the editor, preview where applicable and agent read all show `Shift Tuesday first second third` exactly once. A working preview returns without a manual restart.

## Evidence
Record the trial, library before and during the cut, readbacks, messages and preview on first reconnect. Time any additional recovery and keep its result separate.
