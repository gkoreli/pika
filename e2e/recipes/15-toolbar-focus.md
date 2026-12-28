---
title: "Keep typing after applying a paragraph style or inserting a table"
who: Sam
types: [text]
covers:
  - "apps/web/src/documents/modes/text/Toolbar.tsx"
  - "apps/web/src/documents/modes/text/RichView.tsx"
  - "apps/web/src/documents/modes/text/commands.ts"
  - "apps/web/src/documents/modes/text/Overlays.tsx"
  - "packages/docs-text/src/rich/**"
needs: []
minutes: 4
---

## Setup
Earlier failure — Return reopened the paragraph menu and changed the heading back to body text. Inserting a table also left focus on the toolbar.
Start a blank rich text document. Use real pointer clicks and individual key events throughout. Do not paste, tab back or refocus the editor between a command and its first keystroke.

## Steps
1. Type `Friday shift` and leave the caret at the end. Use the mouse to apply Heading 1 from the paragraph style menu.
2. Immediately press Return once and type `Meet at eight.`. Inspect the insertion point and both lines.
3. Start a fresh paragraph, insert a table with at least two columns using the mouse, then immediately type `Time`, press Tab and type `Lead`.
4. Inspect Markdown and reopen the document. If focus was lost, repeat with a deliberate click in the intended destination as a control.

## Must hold
- On screen Return starts a body paragraph under the retained heading. No menu reopens and the first character of the sentence goes into the document.
- The first two table cells receive `Time` and `Lead` respectively. No stray characters appear outside the table or trigger another command.
- The Markdown and reopened editor retain the heading, body paragraph and two separate cells in order.

## Evidence
Capture focus and caret immediately after each menu closes and after the first key. Include persisted text and any difference after deliberately refocusing.
