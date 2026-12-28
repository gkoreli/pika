---
title: "Keep one agent correction and reject another"
who: Mira
types: [text, slides, typst, web]
covers:
  - "apps/web/src/documents/ChangesPanel.tsx"
  - "apps/web/src/documents/OpenDocument.tsx"
  - "packages/documents/src/revert.ts"
  - "packages/documents/src/authority.ts"
  - "packages/docs-text/src/module.ts"
  - "packages/docs-slides/src/module.ts"
  - "packages/docs-source/src/*.ts"
needs: [agent]
minutes: 6
---

## Setup
For each type make three separate paragraphs, slide text boxes, Typst paragraphs or HTML paragraphs containing `Meet Friday`, `Bring 16 vests` and `Lead Jo`. Wait for an agent read to show all three.

## Steps
1. As the local agent change `Friday` to `Tuesday`. Read again and change `16 vests` to `26 vests` in a second request with a distinct turn ID.
2. As the owner change `Jo` to `Lin` while both agent decisions are pending.
3. Inspect the two changes and their targets. Keep the weekday change. Read the document again before reverting the quantity change.
4. Revert only the quantity change. Return to the library, reopen and reread as the agent.

## Must hold
- The screen offers two separate decisions tied to the correct edits. The owner's edit is absent from that queue.
- Immediately after Keep, the agent reads `Meet Tuesday`, `Bring 26 vests` and `Lead Lin`. Only the quantity decision remains pending on screen.
- After Revert, the reopened screen and server both show `Meet Tuesday`, `Bring 16 vests` and `Lead Lin` once each. Neither decision reappears.

## Evidence
Capture both review items, the one remaining item, each readback and the reopened result. Include the two turn IDs.
