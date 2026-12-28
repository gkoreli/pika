export const HELP = `A diagram: shapes, containers, and lines between them, on one or more pages. You describe what there is and how it is connected; Pika places the shapes and leads the lines around them. Do not work out coordinates.

READ: address is a page id (p_...) or an element id (e_...). options {"outline":true} lists the pages; {"check":true} adds problems. Every element has a rev. Replacing or deleting needs it as "base"; if the same part changed meanwhile, nothing is applied and you get what is there now.

TEXT: **bold** *italic* \`mono\` <c accent>..</c> <size 9>..</size>, "- item", \\n for a new line, $x_i^2 \\\\le \\\\frac{a}{b}$ for maths (letters, scripts, \\\\frac, \\\\sqrt, Greek and common signs; in JSON write each backslash twice).
COLOURS: bg text muted surface line accent accent2 accent3 accent4 accent5 onAccent, or "#rrggbb". Prefer the names: they follow the theme.

OPERATIONS (a list; all or none). "as":"$name" names what is made, for later use in the same list. "page" is the first page if you leave it out.
{"op":"add","flow":"right","nodes":[{"as":"$c","container":true,"text":"Server"},{"as":"$a","in":"$c","text":"**API**\\nRust"},{"as":"$d","in":"$c","shape":"cylinder","text":"Database"}],"edges":[{"from":"$a","to":"$d","text":"SQL"}],"hints":[{"left_of":["$a","$d"]}]}
  The first add on a page lays out all of it, down or right. Later ones place only what is new, near what it is connected to.
  shapes: rect roundRect ellipse diamond parallelogram hexagon cylinder cloud document note actor bracket text image icon
  node: text in container shape fill stroke("none" for none) strokeWidth dash(solid|dash|dot) size(points) font(heading|body|mono) color bold italic align vAlign rot opacity asset(id from document_upload) icon alt. {"shape":"icon","icon":"database","text":"Orders"} draws an icon with its name below; color sets its colour, and a wrong name answers with the right ones (server user cloud lock file brain …, logos as logo-docker). A shape takes the size of its text; "w" and "h" together set another one.
  edge: text route(elbow|straight|curve) startHead endHead(none|arrow|open|triangle|diamond|diamondOpen|dot) stroke strokeWidth dash labelAt(0 to 1) labelOff. "from":"e_1.right" fixes a side (top right bottom left).
  hints: left_of above same_row same_column, each with two or more ids. They stay with the page and hold in every later layout.
{"op":"update","id":"e_1","base":"rev","set":{"text":"New","fill":"accent"}}  the same fields; null returns one to its default. "fit":true gives the size of the text. An edge also takes from, to, and "bends":null, which lets it find its way anew.
{"op":"replace_text","id":"e_1","find":"old words","replace":"new words"}
{"op":"delete","ids":["e_1"],"base":{"e_1":"rev"}}  with what is inside, and the lines attached to it
{"op":"move_into","ids":["e_1"],"into":"e_2","base":{"e_1":"rev"}}  "into":null takes out
{"op":"group","ids":["e_1","e_2"]} {"op":"ungroup","id":"e_3"}  ungroup also takes a container away and keeps what is in it
{"op":"hint","same_row":["e_1","e_2"]} {"op":"delete_hint","id":"h_1"}
{"op":"layout","flow":"down","kind":"layered"}  lays out again; kind layered or tree; "ids" for a part. What was placed by hand (pinned) stays, unless "pinned":true.
{"op":"add_page","name":"Detail"} {"op":"rename_page","page":"p_1","name":"Overview"} {"op":"delete_page","page":"p_1","base":"rev"}
{"op":"theme","id":"paper"}  graphite; paper: black and white, thin lines, serif; paper-sans

The answer lists new ids, new revs, and problems: overlaps, text that does not fit, lines through shapes or labels, crossings. Fix them with a hint, a layout, or shorter text, not with coordinates.`;
