---
title: "Recover offline file edits from two windows and a stopped node"
who: Jo
types: [text]
covers:
  - "apps/web/src/nodes/kept-text.ts"
  - "apps/web/src/nodes/KeptTextBar.tsx"
  - "apps/web/src/nodes/DocumentDiskBar.tsx"
  - "apps/web/src/nodes/document-sync.ts"
  - "apps/web/src/nodes/editor*.ts"
  - "apps/web/src/nodes/workspace/WorkspaceView.tsx"
  - "apps/web/src/documents/OpenFile.tsx"
needs: [node, relay, pinyin]
minutes: 5
---

## Setup
Use the [node and relay](README.md#repository-markdown). Open a fresh copy of the shift paragraphs per trial. For paired trials use the README’s two aligned windows of one profile, both on the same path.
After disconnection, A’s edit is 明天 (`mingtian`) after the east gate sentence. B’s is 今天 (`jintian`) after the maps sentence. Check the caret, commit with Space and restore ABC in each.

## Steps
1. For each row load the indicated tabs, cut only the window relay and verify refusal. Make the edits above. Read the file directly, then have the script replace `sunset` with `NOON`.

| Trial | What to do during the cut |
| --- | --- |
| A open | Leave the tab open. |
| A closed | Close the file tab while unsaved. Record any warning. |
| A and B open | Check both views independently and leave both open. |
| A and B closed | Close A’s file tab, inspect B, then close B’s. |

2. Restart the relay. Follow every draft offer, noting any remaining count. Reopen closed tabs. Wait for save, compare disk and both views, then reload.
3. On a fresh copy leave the relay running. Stop just the foreground node, make A’s edit and close the tab. Change sunset to NOON on disk, restart **node** with the same home and reopen. If offered, choose **Take it out** and Undo in the text.
4. Repeat step 3 with a window reload in place of closing the tab. Keep any warning. Confirm a fresh page actually loaded before scoring reload.

## Must hold
- While cut, only the script changes disk. Unsaved words remain recoverable at their own path. The status never claims a completed save prematurely.
- After recovery disk and reopened text contain NOON and each intended word once in its paragraph. Taking out one draft affects only that draft. Undo restores it.

## Evidence
Keep cut and reconnect times, each window’s text, tab closure order, pending counts, warnings and disk reads. Mark a blocked reload untested.
