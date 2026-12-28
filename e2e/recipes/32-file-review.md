---
title: "Review disk changes, switch editors and attach a remark"
who: Mira
types: [text]
covers:
  - "apps/web/src/documents/OpenFile.tsx"
  - "apps/web/src/documents/files/**"
  - "apps/web/src/documents/SelectionActions.tsx"
  - "apps/web/src/nodes/document-*.ts"
  - "apps/web/src/nodes/CodeEditor.tsx"
  - "apps/web/src/nodes/FilePanel.tsx"
  - "apps/web/src/nodes/workspace/fileAgents.ts"
  - "apps/web/src/nodes/workspace/WorkspaceView.tsx"
needs: [node, relay, pinyin]
minutes: 12
---

## Setup
Make Changes.md and Codes.md with the [shift paragraphs](README.md#repository-markdown). Use a fresh profile for the first switch to the code editor. Open only rendered Markdown files until then.

## Steps
1. With Changes.md open, make three separate external edits. Change Monday to Tuesday, two maps to five maps and sunset to dawn. Open **More → All changes**. Match each row to the words on disk.
2. Choose **Keep** on Tuesday, **Revert** on five maps, then **Keep all**. Immediately after each decision press Command-Z with focus still in the panel. Compare marks and bytes. If nothing happens, click the text and try once more before the next decision.
3. In Codes.md cut the relay. Append 中文 (`zhongwen`, Space) to the east gate sentence. While unsaved choose **More → Open as code** for the first time. Reconnect. If offered, press **Try again** before reloading. Return with **Open as document**.
4. With both editors already loaded, cut again. Commit 明天 (`mingtian`) after the maps sentence in the document, switch to code, commit 今天 (`jintian`) after the sunset sentence and return before reconnecting. Compare disk after save.
5. Online, switch both ways again, this time with `zhongwen` and `nihao` respectively still underlined at different insertion points. Click the switch before committing or changing input methods. Record what remains and restore ABC.
6. Select just Mira on line 5 and choose **Request change**. Start composing `xiugaimingzi`. While marked, have the script insert `Roster review.` and a blank line above North gate. Commit 修改名字. Choose **Add to chat** for **New thread**. Never send or start an agent.

## Must hold
- Keep and Keep all acknowledge marks without changing disk. Revert affects only five maps. One Undo restores five and its mark without a focus detour. Record whether either Keep can be undone.
- Both switches leave a usable editor or a clear way back to the draft. No prior words vanish. Each committed word and the text left visible on blur reach disk once.
- The unsent composer has the remark and a reference to Codes.md line 7, still on Mira. Only the script’s insertion changes the file during this step.

## Evidence
Keep panel focus, marks, disk reads, first and later switches, any error and retry, pre-switch spelling and the unsent file reference.
