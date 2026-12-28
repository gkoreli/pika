export const HELP = `A deck of slides. A 16:9 slide is 1280 x 720 units, a 4:3 slide 960 x 720. x and y are the top left corner. Font sizes are points (title 34, body 20, not below 12).

READ: address is a slide id (s_...) or an element id (e_...). options {"outline":true} lists the slides only; {"check":true} adds overflow, overlap, off-slide and contrast problems. Every slide and element has a rev, and the first line has that of the theme. Operations shown with "base" need the rev you read last, except for what the same list made; if that part changed meanwhile, nothing is applied and you get what is there now. A group's rev covers what is in it.

TEXT: one line is one paragraph. "- item", "1. item", two spaces of indent per level. **bold** *italic* \`mono\` <u>..</u> <s>..</s> [text](https://..) <c accent>..</c> <size 24>..</size> <regular>not bold</regular> <upright>not italic</upright> (in a title or header row), <center> or <right> at the start of a line. A backslash makes the next character plain.
COLOURS: bg text muted surface line accent accent2 accent3 accent4 accent5 onAccent, or "#rrggbb". Prefer the names: they follow the theme.

OPERATIONS (a list; all or none). "as":"$name" names what an operation makes, for later operations of the same list.
Prefer add_slide with a layout: it needs no coordinates. Placeholders you leave out are not made.
{"op":"add_slide","layout":"content","after":"s_1","content":{"title":"Why","body":"- One\\n- Two"},"notes":"Say this","elements":[]}
  layouts and their placeholders: title(title,subtitle) section(title,subtitle) content(title,body) two(title,left,right) image(title,body,image) statement(body,caption) heading(title) blank(). "after":null puts it first, no "after" last. An image placeholder takes an asset id. "bg" sets a background colour.
{"op":"update_slide","slide":"s_1","base":"rev","layout":"two","notes":"..","bg":"surface"}
{"op":"move_slide","slide":"s_1","after":"s_2"} {"op":"duplicate_slide","slide":"s_1"} {"op":"delete_slide","slide":"s_1","base":"rev"}
{"op":"add","slide":"s_1","as":"$a","element":{"type":"shape","shape":"roundRect","x":80,"y":200,"w":240,"h":90,"fill":"accent","text":"Server"}}
  type text or shape: text fill stroke strokeWidth dash font(heading|body|mono) size color bold italic align vAlign lineHeight gap list inset; shape also shape(rect roundRect ellipse triangle diamond parallelogram hexagon chevron rightArrow) radius
  type line: "from":"$a.right","to":"e_2.left" (they follow the elements) or "p1":[x,y],"p2":[x,y]; route(straight|elbow) startArrow endArrow stroke strokeWidth dash
  type image: asset (id from document_upload; PNG, JPEG or GIF if the deck goes to PowerPoint) fit(cover|contain) radius alt
  type table: "cells":[["Name","Value"],["a","1"]] headerRow banded size "colWidths":[2,1] "cellFills":[["accent",null],["none","#fde68a"]], in update also {"r_1:c_1":"accent"}
  type chart: chart(bar|line|area|pie|scatter) "data":{"categories":["Q1","Q2"],"series":[{"name":"Users","values":[3,5]}]} stacked horizontal legend labels yTitle size. Pie uses the first series. Scatter takes the categories as x values. Bars and areas start at zero; a line can show small differences.
  all but line: x y w h rot opacity
{"op":"update","id":"e_1","base":"rev","set":{"text":"New","x":100}}  set takes the same fields; null returns a field to its default
{"op":"replace_text","id":"e_1","find":"old words","replace":"new words"}  keeps the formatting; in a table add "cell":"r_1:c_1"
{"op":"delete","ids":["e_1","e_2"],"base":{"e_1":"rev","e_2":"rev"}}
{"op":"duplicate","ids":["e_1"],"slide":"s_2","dx":20,"dy":20}
{"op":"arrange","ids":["e_1","e_2"],"how":"row","gap":24,"base":{"e_1":"rev","e_2":"rev"}}  how: left center right top middle bottom row column same-width same-height
{"op":"stack","ids":["e_1"],"to":"front"}  front back forward backward
{"op":"group","ids":["e_1","e_2"]} {"op":"ungroup","id":"e_3"}
{"op":"add_row","id":"e_t","after":"r_1","cells":["a","b"]} {"op":"delete_row","id":"e_t","row":"r_1","base":"rev"} {"op":"add_col","id":"e_t","cells":["h","1"]} {"op":"delete_col","id":"e_t","col":"c_1","base":"rev"}
{"op":"theme","base":"rev","id":"ink","colors":{"accent":"#0055aa"},"fonts":{"heading":"georgia"}}  themes: graphite ink paper plain; fonts: arial georgia courier-new

The answer lists new ids, new revs, and the problems on the slides you changed. Fix them before you stop.`;
