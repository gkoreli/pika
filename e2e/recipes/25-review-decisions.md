---
title: "Decide a proposal while the agent revises it"
who: Mira
types: [text, typst, web]
covers:
  - "apps/web/src/documents/OpenDocument.tsx"
  - "apps/web/src/documents/ReviewControls.tsx"
  - "apps/web/src/documents/ProposalCard.tsx"
  - "apps/web/src/documents/useReview.ts"
  - "apps/web/src/documents/useProposalQuestion.ts"
  - "apps/web/src/documents/HistoryPanel.tsx"
  - "apps/web/src/documents/modes/text/**"
  - "apps/web/src/documents/modes/source/**"
  - "apps/web/src/documents/modes/typst/index.tsx"
  - "apps/web/src/documents/modes/web/index.tsx"
  - "packages/documents/src/proposal*.ts"
  - "packages/documents/src/authority.ts"
  - "workers/pika-docs/src/router.ts"
needs: [agent, pinyin]
minutes: 12
---

## Setup
Write `Meet at East gate on Friday with twelve vests.` in Text, Typst or an HTML paragraph. Switch **Agent edits** from Direct to Review.
As the [local agent](README.md#play-the-agent) propose East → West, Friday → Tuesday and twelve → fourteen in separate turns. Reread between turns. Keep each ID and revision. The proposing agent sees its open suggestions in reads.

## Steps
1. Compare Current and Proposed. From Proposed export Word and Markdown for Text, main source for Typst or HTML for Web. Compare the export notice and file contents with both views.
2. Return to Current. In Text click just before struck Friday, just after proposed Tuesday, then at their join. At each spot type `zhongwen` in Pinyin, Space, inspect, Command-Z once and restore ABC before moving on. In Typst and HTML source try one side of Friday.
3. Accept fourteen. Click **Undo** in the acceptance notice. Reject West. Choose **Ask** on Tuesday, record the target or offline message and leave without sending.
4. Replace Friday yourself with Sunday. Inspect the Tuesday card. Reread as the agent. Start a [delayed edit](04-agent-during-composition.md) replacing Sunday with Monday, passing Tuesday’s ID in the top-level `proposal` field.
5. Hold down **Reject** on the old card. Release only after the update arrives. Repeat a mistimed trial. Compare the new card, Current, Proposed and [History](11-restore-version.md). Reopen and reread.
6. In a fresh Text document save `Present 120 attendees.` Name this version Roster in History. Switch to Review and propose 120 → 96. Export both formats from Proposed, accept 96 and export again. Preview Roster and export Word there.

## Must hold
- Export from Proposed clearly says it saves Current. Files contain East, Friday and twelve. The count is 120 before acceptance, 96 afterward and 120 from Roster.
- Each commit inserts 中文 once. Undo removes it without residual syllables or an accidental decision. Undoing acceptance restores twelve. Reject leaves East. Ask leaves the text alone.
- The old card identifies Sunday and the outdated suggestion. The old press cannot decide the new revision. Sunday stays current, Monday awaits review and unrelated decisions stand.

## Evidence
Keep both views, actual export text, warning, proposal IDs, revisions and timestamps for press, update and release. Distinguish owner text from the agent’s proposed view.
