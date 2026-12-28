---
title: "Reach a review card and return to an unfinished comment"
who: Mira
types: [text, slides]
covers:
  - "apps/web/src/documents/Notes.tsx"
  - "apps/web/src/documents/noteStacks.ts"
  - "apps/web/src/documents/ChangeNote.tsx"
  - "apps/web/src/documents/ThreadNote.tsx"
  - "apps/web/src/documents/SelectionActions.tsx"
  - "apps/web/src/documents/OpenDocument.tsx"
  - "apps/web/src/documents/DocumentsWorkspace.tsx"
  - "apps/web/src/nodes/chrome/InlineRename.tsx"
  - "apps/web/src/documents/modes/text/**"
  - "apps/web/src/documents/modes/slides/**"
needs: [agent, pinyin]
minutes: 12
---

## Setup
Use Direct mode at 1512 points wide (or widest available), then 1180. Leave each [local agent](README.md#play-the-agent) change pending. Use separate turns.
- Text — write `Doors open at six. Meet at East gate. Bring twelve vests.`, then `Check the radio with Mira.` and `Tell the desk we counted 92.` in separate paragraphs. Comment on desk. Change six → seven, East → West, twelve → fourteen, radio → charger and Mira → Jo.
- Slides — comment on the title. Add Desk, Vests, Signs, Maps and Radio along the bottom of slide 1. Use five scripts like `doc.slide(1).addShape({shape:"roundRect",text:"Desk",x:95,y:540,w:190,h:80})`, increasing x by 221. Rename Desk → Front desk, Signs → Posters and Maps → Routes.

## Steps
1. Select 92 or a slide shape, choose **Comment** and type `Check the 18:00 cutoff with Lin before printing.` Go straight to **Documents** without posting or cancelling. Reopen, reselect the target and open Comment again.
2. Type `Reply with Jo before noon.` in the original thread without posting. Click away, return and check the draft. Switch cards and back. Leave via Documents, reopen and check the same reply. Record any warning.
3. Point to changed words or a marker. On slides first scroll to the title comment, then point to Routes. If needed click the marker. Move straight to Keep, watching which card stays in front. Keep one change and revert another.
4. Page both ways through a stack or visit each separate marker. Repeat navigation and a decision by keyboard using Tab, Shift-Tab, Return and Escape. Try Option-Down and Option-Up from a change.
5. In Text repeat [19](19-cancel-selection.md) in Rename, a new comment and a reply. In `Meet at 东门 today.` select only 东门, type `dongdamen` in Pinyin and press Escape once while marked. Inspect before switching to ABC. Click away from Rename or post the local comment or reply. Reopen each target.
6. Get a manual reply from the disconnected agent as in [09](09-comment-and-reply.md). Resolve, reopen and find the thread under **Comments → Resolved comments**.

## Must hold
- Unposted words return to the right target or the owner gets a chance to keep them before leaving. No draft posts itself. Escape preserves both selected characters and spaces immediately and after saving.
- The intended actions come into view without scrolling or another card taking over. Compact markers target the right card. Keyboard and pointer reach the same decisions. A resolved thread retains its messages and is identified as resolved.

## Evidence
Keep widths, targets, first hover and click separately, focus, stack position, both drafts before leaving and after return, saved title and posted texts. Record inaccessible controls and any second click needed.
