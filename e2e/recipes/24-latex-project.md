---
title: "Compose beside a LaTeX suggestion and return the source ZIP"
who: Lin
types: [latex]
covers:
  - "apps/web/src/documents/modes/latex/**"
  - "apps/web/src/documents/modes/source/**"
  - "apps/web/src/documents/transfer.ts"
  - "packages/docs-source/src/latex.ts"
  - "packages/docs-source/src/files.ts"
  - "packages/docs-source/src/source.ts"
needs: [pinyin, agent]
minutes: 15
---

## Setup
Use a disposable project ZIP with `main.tex` and a bibliography, preferably the supplied ACM sigconf project. Otherwise run these commands in an empty scratch directory.

```sh
printf '%s\n' '\documentclass{article}' '\begin{document}' 'East gate.' '\end{document}' > main.tex
printf '%s\n' '@misc{gate, title={East gate}}' '@misc{desk, title={Front desk}}' > refs.bib
zip project.zip main.tex refs.bib
```

## Steps
1. Import the ZIP. Compare its paths with the file tree and read `main.tex` by address. Record the preview message. Continue with source even without a machine that can compile.
2. At the top add a temporary line `%% East gate`. Run [01](01-pinyin.md) at its end. On a separate line type `\cite{` in ABC. Leave one closing brace after the caret. Wait for citation keys and repeat 01 inside the braces.
3. For [02](02-undo-candidate.md) reopen a saved clean line before each trial. Use `%% East gate` first, then `\cite{}` with the caret inside. For citations retype the opening brace in ABC if needed. Verify the brace pair and capture the list.
4. In each place type `zhongwen` in Pinyin, Space, then immediately Command-Z once. From the fresh baseline repeat with `beijing`, Return, wait at least three seconds, Command-Z once. Restore ABC each time. Reopen, reread and export the main file after each Undo.
5. Remove only the temporary lines. Select a line of the original source, post a local comment, reopen and follow it. Export **LaTeX sources (.zip)**. Compare uncompressed paths and bytes against the original, including bibliography, classes and figures.

## Must hold
- Both places meet 01. With suggestions open, Space selects 中文 and Return commits literal `beijing`. No citation is inserted and no line splits. Each 02 Undo restores the exact baseline, including both braces in a citation.
- The comment returns to the selected line. Source editing and ZIP export work independently of compilation. The final file set and contents match, including untouched binary files.

## Evidence
Keep the open list with marked text, key results, Undo delays, preview wording, line anchor, reads and both ZIPs. Record the first differing path. Score a missing suggestion list as untested for the collision.
