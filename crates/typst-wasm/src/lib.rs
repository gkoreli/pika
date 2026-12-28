//! The Typst compiler behind Pika's document preview.
//!
//! One [`Engine`] holds the document's files and fonts and the last good layout. JavaScript drives it in a web
//! worker through a small C ABI ([`abi`]) with JSON answers, so the module has no imports and needs no
//! wasm-bindgen. Offsets that cross the boundary are UTF-16 code units, the unit of Monaco and Yjs.

use std::collections::{BTreeMap, HashMap};
use std::num::NonZeroUsize;

use serde::Serialize;
use typst::diag::{FileError, FileResult, PackageError, Severity, SourceDiagnostic};
use typst::foundations::{Bytes, Datetime, Duration, Smart};
use typst::introspection::PagedPosition;
use typst::layout::{Abs, Frame, FrameItem, Point, Transform};
use typst::syntax::{FileId, RootedPath, Source, Span, SyntaxKind, SyntaxNode, VirtualPath, VirtualRoot};
use typst::text::{Font, FontBook};
use typst::utils::LazyHash;
use typst::{Library, LibraryExt, World, WorldExt};
use typst_ide::{IdeWorld, Jump, jump_from_click};
use typst_layout::PagedDocument;
use typst_pdf::{PdfOptions, Timestamp};
use typst_svg::SvgOptions;

mod abi;

struct DocumentWorld {
    library: LazyHash<Library>,
    book: LazyHash<FontBook>,
    fonts: Vec<Font>,
    main: FileId,
    sources: HashMap<FileId, Source>,
    files: HashMap<FileId, Bytes>,
    now: Option<Datetime>,
}

fn file_id(path: &str) -> Result<FileId, String> {
    let path = VirtualPath::new(path).map_err(|error| format!("invalid path {path:?}: {error:?}"))?;
    Ok(RootedPath::new(VirtualRoot::Project, path).intern())
}

fn path_of(id: FileId) -> String {
    let path = id.vpath().get_without_slash();
    match id.root() {
        VirtualRoot::Package(package) => format!("{package}/{path}"),
        VirtualRoot::Project => path.to_owned(),
    }
}

impl DocumentWorld {
    fn missing(id: FileId) -> FileError {
        match id.root() {
            VirtualRoot::Package(package) => FileError::Package(PackageError::NotFound(package.clone())),
            VirtualRoot::Project => FileError::NotFound(id.vpath().get_without_slash().into()),
        }
    }
}

impl World for DocumentWorld {
    fn library(&self) -> &LazyHash<Library> {
        &self.library
    }

    fn book(&self) -> &LazyHash<FontBook> {
        &self.book
    }

    fn main(&self) -> FileId {
        self.main
    }

    fn source(&self, id: FileId) -> FileResult<Source> {
        if let Some(source) = self.sources.get(&id) {
            return Ok(source.clone());
        }
        if self.files.contains_key(&id) {
            return Err(FileError::NotSource);
        }
        Err(Self::missing(id))
    }

    fn file(&self, id: FileId) -> FileResult<Bytes> {
        if let Some(bytes) = self.files.get(&id) {
            return Ok(bytes.clone());
        }
        match self.sources.get(&id) {
            Some(source) => Ok(Bytes::from_string(source.clone())),
            None => Err(Self::missing(id)),
        }
    }

    fn font(&self, index: usize) -> Option<Font> {
        self.fonts.get(index).cloned()
    }

    fn today(&self, _offset: Option<Duration>) -> Option<Datetime> {
        self.now
    }
}

impl IdeWorld for DocumentWorld {
    fn upcast(&self) -> &dyn World {
        self
    }

    fn files(&self) -> Vec<FileId> {
        self.sources.keys().chain(self.files.keys()).copied().collect()
    }
}

/// A range of one file, in UTF-16 code units.
#[derive(Debug, Serialize, PartialEq)]
pub struct Place {
    pub path: String,
    pub start: usize,
    pub end: usize,
}

#[derive(Debug, Serialize)]
pub struct Diagnostic {
    pub severity: &'static str,
    pub message: String,
    pub hints: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub place: Option<Place>,
}

#[derive(Debug, Serialize)]
pub struct PageInfo {
    /// Page size in points.
    pub width: f64,
    pub height: f64,
    /// Changes exactly when the page's rendering may change.
    pub hash: String,
}

#[derive(Debug, Serialize)]
pub struct Compiled {
    /// Whether this source compiled. On false, `pages` is empty and the engine keeps the last good layout.
    pub ok: bool,
    pub pages: Vec<PageInfo>,
    pub diagnostics: Vec<Diagnostic>,
}

/// A rectangle on a page (`page` counts from 0), in points.
#[derive(Debug, Serialize, Clone, PartialEq)]
pub struct Rect {
    pub page: usize,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Hit {
    Source { place: Place },
    Page { page: usize, x: f64, y: f64 },
    Url { url: String },
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Heading {
    pub level: usize,
    pub title: String,
    pub start: usize,
    pub end: usize,
}

pub struct Engine {
    world: DocumentWorld,
    document: Option<PagedDocument>,
}

impl Default for Engine {
    fn default() -> Self {
        Self::new()
    }
}

impl Engine {
    pub fn new() -> Self {
        Self {
            world: DocumentWorld {
                library: LazyHash::new(Library::default()),
                book: LazyHash::new(FontBook::new()),
                fonts: Vec::new(),
                main: file_id("main.typ").expect("a constant path is valid"),
                sources: HashMap::new(),
                files: HashMap::new(),
                now: None,
            },
            document: None,
        }
    }

    /// Adds every face of a font file; returns their family names.
    pub fn add_font(&mut self, data: Vec<u8>) -> Result<Vec<String>, String> {
        let fonts: Vec<Font> = Font::iter(Bytes::new(data)).collect();
        if fonts.is_empty() {
            return Err("not a font file".into());
        }
        let families = fonts.iter().map(|font| font.info().family.as_str().to_owned()).collect();
        self.world.fonts.extend(fonts);
        self.world.book = LazyHash::new(FontBook::from_fonts(&self.world.fonts));
        Ok(families)
    }

    /// Creates or changes a source file. An existing one is edited in place, so Typst reparses only what changed.
    pub fn set_source(&mut self, path: &str, text: String) -> Result<(), String> {
        let id = file_id(path)?;
        self.world.files.remove(&id);
        match self.world.sources.get_mut(&id) {
            Some(source) => {
                source.replace(&text);
            }
            None => {
                self.world.sources.insert(id, Source::new(id, text));
            }
        }
        Ok(())
    }

    /// Creates or changes a binary file, such as an image.
    pub fn set_file(&mut self, path: &str, data: Vec<u8>) -> Result<(), String> {
        let id = file_id(path)?;
        self.world.sources.remove(&id);
        self.world.files.insert(id, Bytes::new(data));
        Ok(())
    }

    pub fn remove_file(&mut self, path: &str) -> Result<(), String> {
        let id = file_id(path)?;
        self.world.sources.remove(&id);
        self.world.files.remove(&id);
        Ok(())
    }

    /// Compiles `main`. `today` is the owner's local date.
    pub fn compile(&mut self, main: &str, today: Option<(i32, u8, u8)>) -> Result<Compiled, String> {
        self.world.main = file_id(main)?;
        self.world.now = today.and_then(|(year, month, day)| Datetime::from_ymd(year, month, day));
        let result = typst::compile::<PagedDocument>(&self.world);
        comemo::evict(10);
        let mut diagnostics: Vec<Diagnostic> = result.warnings.iter().map(|item| self.diagnostic(item)).collect();
        match result.output {
            Ok(document) => {
                let pages = document
                    .pages()
                    .iter()
                    .map(|page| PageInfo {
                        width: page.frame.width().to_pt(),
                        height: page.frame.height().to_pt(),
                        hash: format!("{:032x}", typst::utils::hash128(page)),
                    })
                    .collect();
                self.document = Some(document);
                Ok(Compiled { ok: true, pages, diagnostics })
            }
            Err(errors) => {
                diagnostics.splice(0..0, errors.iter().map(|item| self.diagnostic(item)));
                Ok(Compiled { ok: false, pages: Vec::new(), diagnostics })
            }
        }
    }

    fn diagnostic(&self, item: &SourceDiagnostic) -> Diagnostic {
        // An error inside a package or a library call belongs to the owner's line that led there.
        let own = |id: FileId| matches!(id.root(), VirtualRoot::Project);
        let direct = item.span.id().filter(|&id| own(id)).and_then(|id| Some((id, self.world.range(item.span)?)));
        let place = direct.or_else(|| {
            item.trace.iter().find_map(|point| {
                let id = point.span.id().filter(|&id| own(id))?;
                Some((id, self.world.range(point.span)?))
            })
        });
        Diagnostic {
            severity: match item.severity {
                Severity::Error => "error",
                Severity::Warning => "warning",
            },
            message: item.message.to_string(),
            hints: item.hints.iter().map(|hint| hint.v.to_string()).collect(),
            place: place.and_then(|(id, range)| self.place(id, range.start, range.end)),
        }
    }

    fn place(&self, id: FileId, start: usize, end: usize) -> Option<Place> {
        let source = self.world.sources.get(&id)?;
        let lines = source.lines();
        Some(Place { path: path_of(id), start: lines.byte_to_utf16(start)?, end: lines.byte_to_utf16(end)? })
    }

    fn document(&self) -> Result<&PagedDocument, String> {
        self.document.as_ref().ok_or_else(|| "nothing has compiled yet".to_owned())
    }

    pub fn page_svg(&self, page: usize) -> Result<String, String> {
        let page = self.document()?.pages().get(page).ok_or("no such page")?;
        Ok(typst_svg::svg(page, &SvgOptions::default()))
    }

    /// Exports the last good layout; `now` is the creation date.
    pub fn pdf(&self, now: Option<Datetime>) -> Result<Vec<u8>, String> {
        let options = PdfOptions { ident: Smart::Auto, timestamp: now.map(Timestamp::new_utc), ..Default::default() };
        typst_pdf::pdf(self.document()?, &options).map_err(|errors| {
            errors.iter().map(|error| error.message.as_str()).collect::<Vec<_>>().join("\n")
        })
    }

    /// What is at a point of a page. The place is the clicked character, or the whole syntax node that is no text.
    pub fn click(&self, page: usize, x: f64, y: f64) -> Result<Option<Hit>, String> {
        let Some(number) = NonZeroUsize::new(page + 1) else { return Ok(None) };
        let position = PagedPosition { page: number, point: Point::new(Abs::pt(x), Abs::pt(y)) };
        Ok(match jump_from_click(&self.world, self.document()?, &position) {
            Some(Jump::File(id, offset)) => self.place(id, offset, offset).map(|place| Hit::Source { place }),
            Some(Jump::Url(url)) => Some(Hit::Url { url: url.to_string() }),
            Some(Jump::Position(target)) => Some(Hit::Page {
                page: target.page.get() - 1,
                x: target.point.x.to_pt(),
                y: target.point.y.to_pt(),
            }),
            None => None,
        })
    }

    /// Where a source range appears on the pages: one rectangle per line of text, at most `limit`.
    pub fn locate(&self, path: &str, start: usize, end: usize, limit: usize) -> Result<Vec<Rect>, String> {
        let id = file_id(path)?;
        let Some(source) = self.world.sources.get(&id) else { return Ok(Vec::new()) };
        let lines = source.lines();
        let (Some(start), Some(end)) = (lines.utf16_to_byte(start), lines.utf16_to_byte(end)) else {
            return Ok(Vec::new());
        };
        let mut finder = Finder { source, id, start, end, spans: HashMap::new(), rects: Vec::new(), page: 0 };
        for (index, page) in self.document()?.pages().iter().enumerate() {
            finder.page = index;
            finder.frame(&page.frame, Transform::identity());
            if finder.rects.len() >= limit {
                finder.rects.truncate(limit);
                break;
            }
        }
        Ok(finder.rects)
    }

    /// The headings written in one file. It reads the syntax tree, so it works while the document has errors.
    pub fn outline(&self, path: &str) -> Result<Vec<Heading>, String> {
        let id = file_id(path)?;
        let Some(source) = self.world.sources.get(&id) else { return Ok(Vec::new()) };
        let mut headings = Vec::new();
        collect_headings(source, source.root(), 0, &mut headings);
        Ok(headings)
    }

    /// Every file, for tests and for finding stale ones.
    pub fn files(&self) -> BTreeMap<String, bool> {
        let sources = self.world.sources.keys().map(|&id| (path_of(id), true));
        sources.chain(self.world.files.keys().map(|&id| (path_of(id), false))).collect()
    }
}

fn collect_headings(source: &Source, node: &SyntaxNode, offset: usize, out: &mut Vec<Heading>) {
    if node.kind() == SyntaxKind::Heading {
        let text = &source.text()[offset..offset + node.len()];
        let level = text.chars().take_while(|&c| c == '=').count();
        let lines = source.lines();
        if let (Some(start), Some(end)) = (lines.byte_to_utf16(offset), lines.byte_to_utf16(offset + node.len())) {
            out.push(Heading { level, title: text[level..].trim().to_owned(), start, end });
        }
        return;
    }
    let mut at = offset;
    for child in node.children() {
        collect_headings(source, child, at, out);
        at += child.len();
    }
}

/// Finds the glyphs, images and shapes that come from one source range.
struct Finder<'a> {
    source: &'a Source,
    id: FileId,
    start: usize,
    end: usize,
    spans: HashMap<Span, Option<(usize, usize, bool)>>,
    rects: Vec<Rect>,
    page: usize,
}

impl Finder<'_> {
    /// The span's byte range, and whether offsets inside it are meaningful.
    fn range(&mut self, span: Span) -> Option<(usize, usize, bool)> {
        if span.id() != Some(self.id) {
            return None;
        }
        *self.spans.entry(span).or_insert_with(|| {
            let node = self.source.find(span)?;
            let range = node.range();
            Some((range.start, range.end, matches!(node.kind(), SyntaxKind::Text | SyntaxKind::MathText)))
        })
    }

    fn overlaps(&self, start: usize, end: usize) -> bool {
        // An empty range is a caret: it belongs to the character that follows it, or ends at it.
        if self.start == self.end { start <= self.start && self.start <= end } else { start < self.end && self.start < end }
    }

    fn push(&mut self, transform: Transform, x: Abs, y: Abs, width: Abs, height: Abs) {
        let corners = [(x, y), (x + width, y), (x, y + height), (x + width, y + height)]
            .map(|(x, y)| Point::new(x, y).transform(transform));
        let min = |pick: fn(&Point) -> Abs| corners.iter().map(pick).fold(Abs::inf(), Abs::min).to_pt();
        let max = |pick: fn(&Point) -> Abs| corners.iter().map(pick).fold(-Abs::inf(), Abs::max).to_pt();
        let (left, top) = (min(|p| p.x), min(|p| p.y));
        let rect = Rect { page: self.page, x: left, y: top, width: max(|p| p.x) - left, height: max(|p| p.y) - top };
        if let Some(last) = self.rects.last_mut()
            && last.page == rect.page
            && (last.y + last.height - rect.y - rect.height).abs() < 0.5
            && rect.x >= last.x
            && rect.x - (last.x + last.width) < rect.height
        {
            // The same line goes on.
            let right = (last.x + last.width).max(rect.x + rect.width);
            let bottom = (last.y + last.height).max(rect.y + rect.height);
            last.y = last.y.min(rect.y);
            last.width = right - last.x;
            last.height = bottom - last.y;
            return;
        }
        self.rects.push(rect);
    }

    fn frame(&mut self, frame: &Frame, transform: Transform) {
        for (pos, item) in frame.items() {
            match item {
                FrameItem::Group(group) => {
                    let inner = transform.pre_concat(Transform::translate(pos.x, pos.y)).pre_concat(group.transform);
                    self.frame(&group.frame, inner);
                }
                FrameItem::Text(text) => {
                    let mut x = pos.x;
                    for glyph in &text.glyphs {
                        let width = glyph.x_advance.at(text.size);
                        if let Some((start, end, exact)) = self.range(glyph.span.0) {
                            let hit = if exact {
                                let from = start + usize::from(glyph.span.1);
                                self.overlaps(from, (from + glyph.range().len()).min(end))
                            } else {
                                self.overlaps(start, end)
                            };
                            if hit {
                                self.push(transform, x, pos.y - text.size * 0.8, width, text.size);
                            }
                        }
                        x += width;
                    }
                }
                FrameItem::Image(_, size, span) => {
                    if self.range(*span).is_some_and(|(start, end, _)| self.overlaps(start, end)) {
                        self.push(transform, pos.x, pos.y, size.x, size.y);
                    }
                }
                FrameItem::Shape(shape, span) => {
                    if self.range(*span).is_some_and(|(start, end, _)| self.overlaps(start, end)) {
                        let bounds = shape.geometry.bbox(None);
                        let size = bounds.size();
                        self.push(transform, pos.x + bounds.min.x, pos.y + bounds.min.y, size.x, size.y);
                    }
                }
                FrameItem::Link(..) | FrameItem::Tag(_) => {}
            }
        }
    }
}

#[cfg(test)]
mod tests;
