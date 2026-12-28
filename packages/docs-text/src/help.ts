export const HELP = `A text document is Markdown: CommonMark with GFM tables, task lists, strikethrough (~~x~~), and footnotes, math as $x$ or $$ blocks, and Mermaid in \`\`\`mermaid fences.
Images are ![alt](asset:ID) for files stored with the document, or a normal URL.

read returns each block after a line "@ADDRESS ~REVISION":

@b1f.0-1f.9 ~k3v9x2
# Heading

@b1f.c-1f.2s ~p04mzz
A paragraph.

An address keeps naming its block while the text in and around it changes. Read a list by its address to get an address for every item; an item can be read, replaced, inserted, moved, and deleted like a block. Read "outline" to get only the headings.

Every op that changes or deletes text needs "expected", the block exactly as read returned it, or "base", its REVISION. If the block changed since, nothing is applied and the answer holds the present text.

Ops:
{"op":"replace_text","address":"b1f.c-1f.2s","expected":"a word","content":"another word"}
  Changes one phrase. "expected" must occur exactly once in the block. Prefer this for small edits: comments on the rest stay in place.
{"op":"replace","address":"b1f.c-1f.2s","base":"p04mzz","content":"New text of the block.\\n\\nIt may become several blocks."}
{"op":"insert","after":"b1f.c-1f.2s","content":"## Next\\n\\nText"}
  "after" or "before" takes an address; {"op":"insert","at":"start"} and {"op":"insert","at":"end"} need none. To add a list item, name an item and write the item with its marker: "- text".
{"op":"delete","address":"b1f.c-1f.2s","base":"p04mzz"}
{"op":"move","address":"b1f.c-1f.2s","base":"p04mzz","after":"b1f.4k-1f.7a"}
  Comments move along.
{"op":"replace_document","base":"REVISION","content":"..."}
  Rewrites everything; the base is on the first line of a full read. Text you keep is not touched.

content is Markdown for whole blocks, without the indentation of a surrounding list. Close every fence. Blocks you do not name stay as they are, byte for byte.`;
