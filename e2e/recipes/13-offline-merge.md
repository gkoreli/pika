---
title: "Keep writing through a connection loss and a same-paragraph edit"
who: Jo
types: [text, slides, typst, web]
covers:
  - "apps/web/src/documents/status.tsx"
  - "apps/web/src/documents/client.ts"
  - "packages/documents/src/session.ts"
  - "packages/documents/src/local.ts"
  - "packages/documents/src/remote.ts"
  - "packages/documents/src/authority.ts"
  - "workers/pika-docs/src/document-do.ts"
  - "apps/web/src/documents/modes/**"
needs: [relay, agent]
minutes: 6
---

## Setup
Use the README relay. For each type write `Meet on Friday.` in one paragraph, slide subtitle, Typst line or HTML paragraph. Add `Spare vests` separately, in notes for slides. Confirm both on the server.
For Text with Pinyin, also run the committed-word check below. Keep the unfinished-word trial separate in [20](20-leave-composition.md).

## Steps
1. Stop the relay with the document open. Confirm the window port refuses a connection. Append ` A1` immediately after the period, inside the same element or source line.
2. Read directly as the agent before making any server edit. If the read includes A1, the cut is invalid. Correct the setup and repeat with fresh markers.
3. With the relay down, replace only `Friday` with `Tuesday` as the agent. Around 30 seconds after the cut, append ` B2` locally to the first line.
4. For Text with Pinyin, start a third paragraph after `Spare vests`. Type `zhongwen` with real keys and choose 中文 with Space. Restore ABC and return to the end of the first paragraph.
5. Around 60 seconds after the cut, append ` C3` after `B2`. Finish the edit. Compare window and server before restarting the relay. Watch the document status through reconnection. Wait for sync, reread, close to the library and reopen.

## Must hold
- The first direct read shows `Meet on Friday.` without A1. Just before reconnect the same line reads `Meet on Tuesday.` on the server and `Meet on Friday. A1 B2 C3` on screen.
- The document reports disconnection or pending work during the cut. It never says a local edit reached the server while the direct read lacks it.
- After sync the editor, reopened view and server all have exactly `Meet on Tuesday. A1 B2 C3` in that location. No marker is missing, doubled or reordered. `Spare vests` remains intact.
- In the Pinyin trial only the local view has 中文 before reconnect. After sync the third paragraph reads exactly `中文` in all three views.

## Evidence
Save a timestamped timeline of cut, refused connection, edits, every direct read, status text, reconnect and reopen. Distinguish workspace connectivity from document sync.
