---
title: "Edit a repository file without changing its other bytes"
who: Sam
types: [text]
covers:
  - "apps/web/src/nodes/FilePanel.tsx"
  - "apps/web/src/nodes/editor.ts"
  - "apps/web/src/nodes/document-*.ts"
  - "apps/web/src/documents/OpenFile.tsx"
  - "apps/web/src/documents/files/**"
  - "packages/docs-text/src/**"
  - "packages/pika-node/src/files.ts"
needs: [node, pinyin]
minutes: 3
---

## Setup
In the [private repository](README.md#repository-markdown) make these files once. Keep a byte copy of each target outside the repository in your run directory.

```sh
cd "${W:?}/repo" || exit 1
printf '# Gates\n\nMeet Jo.\n\nBring maps.\n' > README.md
printf '# Gates\r\n\r\nMeet Jo.\r\n\r\nBring maps.\r\n' > Windows.md
printf '\357\273\277' > Signature.md
cat README.md >> Signature.md
printf '# Gates\n\nMeet Jo.\n\nBring maps.' > NoEnd.md
ln -s README.md Link.md
```

## Steps
1. Find each regular file from Workspace → Code. Before typing, tell which machine, branch and file you are editing and where to look for its history. Compare the bytes after opening.
2. Immediately after `Jo` type `dongmen` in Pinyin, choose 东门 and restore ABC. Watch the save state and read the file directly. Close the tab, reopen and compare again.
3. Try Link.md last. Take a fresh baseline of README.md, append 南门 (`nanmen`) after 东门 through the link, close and reopen both names. Check `readlink "$W/repo/Link.md"`.

## Must hold
- The bar identifies the local file and shows when it is saved. Opening and closing alone write no changes.
- Only the chosen insertion differs. CRLF pairs, the leading UTF-8 BOM and the presence or absence of the last newline survive. Each reopened view agrees with disk.
- Link.md still points to `README.md`. Both names read `Meet Jo东门南门.` with no second copy.

## Evidence
Keep the file bar, original bytes, expected bytes with just the insertion, `cmp` results after each step and the link target. A rendered comparison alone cannot show a lost BOM.
