---
title: "Get an agent’s answer on the right selection"
who: Mira
types: [text, slides, typst, web]
covers:
  - "apps/web/src/documents/CommentsPanel.tsx"
  - "apps/web/src/documents/SelectionActions.tsx"
  - "apps/web/src/documents/OpenDocument.tsx"
  - "apps/web/src/pages/workspace/useDocumentAgents.ts"
  - "packages/documents/src/authority.ts"
  - "workers/pika-docs/src/router.ts"
  - "packages/agent-modules/shared/document-tools.ts"
  - "packages/agent-modules/pika/documents/**"
needs: [agent]
minutes: 7
---

## Setup
Run for each type. Write `Join Friday` in a paragraph, slide shape, Typst sentence or web button. Add a separate line or slide titled `Draft`.
Use the disconnected local agent from the README. Let it replace `Draft` with `Plan` to associate it with this document.

## Steps
1. Select `Join Friday` in prose or Typst source, the shape on the slide or the button in web Select mode. Comment `Can we move to Tuesday?` and reply yourself with `Check the rota.`
2. Send the comments to the local agent. Inspect the delivery state. Try sending the stored batch again once.
3. Use the agent's comments request. Find the thread by quote or element, reply there with `Tuesday confirmed.` and separately replace `Friday` with `Tuesday` in that selection.
4. Reopen the document. Locate the original conversation and read the threads again as the agent.

## Must hold
- The screen identifies the correct selection and says delivery could not reach the disconnected agent. The stored comments remain available for retry.
- Before replying, the agent sees one thread on that selection with the two owner messages in order. Retrying has not duplicated either.
- The reopened screen and agent read show `Join Tuesday`. Both thread views show all three messages once in order, with the last attributed to the agent.
- Activating the thread locates the right content or explicitly reports a detached anchor. It never points silently to unrelated content.

## Evidence
Keep the selected target, delivery warning, redacted thread before and after, and reopened conversation. Distinguish manual agent requests from automatic delivery.
