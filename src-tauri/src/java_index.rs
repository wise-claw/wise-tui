//! 高性能 Java / Kotlin / MyBatis 工作区符号索引。
//!
//! 面向大型多模块 Maven/Gradle 仓库（如 ruoyi-vue-pro），在后台用 `rayon` 并行扫描
//! 仓库内 `.java` / `.kt` / MyBatis `.xml` 文件，构建常驻内存的轻量符号图，提供：
//! - O(1) 类型解析（FQCN / 同包 / 跨模块简单名）
//! - 继承树实现类与子类查询（含多接口实现、多行声明、传递继承、MyBatis XML namespace 精确匹配）
//! - 仅限 JVM/XML 源码的并行引用查找（避免全仓扫描 JS/Vue/SQL 造成污染与截断）
//! - IDEA 风格 CamelCase 类搜索（⌘O / Ctrl+N）
//! - 批量子类存在性探测（驱动装订线 C↓ / I↓ 图标）

use rayon::prelude::*;
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use walkdir::WalkDir;

const INDEX_TTL: Duration = Duration::from_secs(30);
const MAX_CACHED_REPOS: usize = 3;
const MAX_SCAN_FILES: usize = 120_000;
const MAX_SOURCE_FILE_BYTES: u64 = 1024 * 1024;
const MAX_XML_FILE_BYTES: u64 = 512 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaTypeIndexEntry {
    pub name: String,
    pub fqcn: String,
    pub package_name: String,
    pub kind: String,
    pub path: String,
    pub line: u32,
    pub extends_types: Vec<String>,
    pub implements_types: Vec<String>,
    pub annotations: Vec<String>,
    pub is_abstract: bool,
    pub is_test: bool,
    pub module_prefix: String,
    pub javadoc_summary: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MyBatisMapperXmlEntry {
    pub namespace: String,
    pub simple_name: String,
    pub path: String,
    pub statements: HashMap<String, u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaIndexedTarget {
    pub path: String,
    pub line: u32,
    pub title: String,
    pub detail: String,
    pub kind: String,
    pub preview: Option<String>,
    pub fqcn: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaSymbolSearchHit {
    pub name: String,
    pub fqcn: String,
    pub package_name: String,
    pub kind: String,
    pub path: String,
    pub line: u32,
    pub module_prefix: String,
    pub score: i32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaIndexStats {
    pub type_count: usize,
    pub file_count: usize,
    pub xml_count: usize,
    pub build_ms: u64,
}

#[derive(Debug, Clone)]
struct JavaWorkspaceIndex {
    built_at: Instant,
    last_accessed: Instant,
    build_ms: u64,
    types: Vec<JavaTypeIndexEntry>,
    xml_mappers: Vec<MyBatisMapperXmlEntry>,
    all_source_files: Vec<String>,
    by_fqcn: HashMap<String, usize>,
    by_simple_name: HashMap<String, Vec<usize>>,
    subtypes_by_super: HashMap<String, Vec<usize>>,
    xml_by_namespace: HashMap<String, Vec<usize>>,
    xml_by_simple_name: HashMap<String, Vec<usize>>,
}

static INDEX_CACHE: OnceLock<Mutex<HashMap<String, Arc<JavaWorkspaceIndex>>>> = OnceLock::new();

fn index_cache() -> &'static Mutex<HashMap<String, Arc<JavaWorkspaceIndex>>> {
    INDEX_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn normalize_root_key(root: &str) -> String {
    PathBuf::from(root)
        .canonicalize()
        .unwrap_or_else(|_| PathBuf::from(root))
        .to_string_lossy()
        .to_string()
}

fn should_skip_dir(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | "node_modules"
            | "target"
            | "build"
            | "out"
            | "dist"
            | ".idea"
            | ".gradle"
            | ".mvn"
            | ".vscode"
            | ".next"
            | ".nuxt"
            | "vendor"
            | "coverage"
            | ".turbo"
            | "__pycache__"
            | ".cache"
            | "DerivedData"
    )
}

fn should_skip_xml_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == "pom.xml"
        || lower == "settings.xml"
        || lower == "androidmanifest.xml"
        || lower.starts_with("logback")
        || lower.starts_with("log4j")
        || lower.starts_with("checkstyle")
        || lower.starts_with("pmd")
}

fn rel_path_forward(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let s = rel.to_string_lossy().replace('\\', "/");
    let trimmed = s.trim_start_matches('/').to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

fn module_prefix_of(rel_path: &str) -> String {
    if let Some(idx) = rel_path.find("/src/main/") {
        return rel_path[..idx].to_string();
    }
    if let Some(idx) = rel_path.find("/src/test/") {
        return rel_path[..idx].to_string();
    }
    String::new()
}

fn dirname_of(rel_path: &str) -> String {
    match rel_path.rfind('/') {
        Some(idx) => rel_path[..idx].to_string(),
        None => String::new(),
    }
}

fn basename_of(rel_path: &str) -> &str {
    match rel_path.rfind('/') {
        Some(idx) => &rel_path[idx + 1..],
        None => rel_path,
    }
}

fn is_test_path(rel_path: &str) -> bool {
    rel_path.starts_with("src/test/")
        || rel_path.contains("/src/test/")
        || basename_of(rel_path).ends_with("Test.java")
        || basename_of(rel_path).ends_with("Tests.java")
        || basename_of(rel_path).ends_with("Test.kt")
}

fn classify_path_kind(rel_path: &str) -> &'static str {
    let base = basename_of(rel_path);
    let lower = base.to_ascii_lowercase();
    if lower.ends_with(".xml") {
        return "mapper-xml";
    }
    if lower.ends_with("controller.java") || lower.ends_with("controller.kt") {
        return "controller";
    }
    if lower.ends_with("serviceimpl.java") || lower.ends_with("serviceimpl.kt") {
        return "implementation";
    }
    if lower.ends_with("service.java") || lower.ends_with("service.kt") {
        return "service";
    }
    if lower.ends_with("mapper.java")
        || lower.ends_with("dao.java")
        || lower.ends_with("mapper.kt")
        || lower.ends_with("dao.kt")
    {
        return "mapper";
    }
    "usage"
}

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b'$'
}

fn is_ident_part(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

#[derive(Debug, Clone)]
enum TokKind {
    Word(String),
    Annotation(String),
    Symbol(u8),
    Javadoc(String),
}

#[derive(Debug, Clone)]
struct Tok {
    kind: TokKind,
    line: u32,
}

fn extract_javadoc_summary(raw: &str) -> Option<String> {
    // raw starts with /** and ends with */
    let inner = raw
        .strip_prefix("/**")
        .unwrap_or(raw)
        .strip_suffix("*/")
        .unwrap_or(raw);
    let mut summary_parts: Vec<&str> = Vec::new();
    for line in inner.lines() {
        let cleaned = line.trim().trim_start_matches('*').trim();
        if cleaned.is_empty() {
            if !summary_parts.is_empty() {
                break;
            }
            continue;
        }
        if cleaned.starts_with('@') {
            break;
        }
        summary_parts.push(cleaned);
        if summary_parts.len() >= 2 {
            break;
        }
    }
    if summary_parts.is_empty() {
        None
    } else {
        let joined = summary_parts.join(" ");
        let trimmed = joined.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.chars().take(180).collect())
        }
    }
}

fn tokenize_jvm_source(text: &str) -> Vec<Tok> {
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut line: u32 = 1;
    let mut out = Vec::with_capacity(len / 8);

    while i < len {
        let b = bytes[i];
        if b == b'\n' {
            line += 1;
            i += 1;
            continue;
        }
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        // Single-line comment
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'/' {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Multi-line comment / Javadoc
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            let start = i;
            let start_line = line;
            let is_javadoc = i + 2 < len && bytes[i + 2] == b'*' && (i + 3 >= len || bytes[i + 3] != b'/');
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                if bytes[i] == b'\n' {
                    line += 1;
                }
                i += 1;
            }
            if i + 1 < len {
                i += 2;
            } else {
                i = len;
            }
            if is_javadoc {
                if let Some(raw) = text.get(start..i) {
                    if let Some(summary) = extract_javadoc_summary(raw) {
                        out.push(Tok {
                            kind: TokKind::Javadoc(summary),
                            line: start_line,
                        });
                    }
                }
            }
            continue;
        }
        // Text block """..."""
        if b == b'"' && i + 2 < len && bytes[i + 1] == b'"' && bytes[i + 2] == b'"' {
            i += 3;
            while i < len {
                if bytes[i] == b'\\' {
                    i = (i + 2).min(len);
                    continue;
                }
                if bytes[i] == b'\n' {
                    line += 1;
                }
                if bytes[i] == b'"' && i + 2 < len && bytes[i + 1] == b'"' && bytes[i + 2] == b'"' {
                    i += 3;
                    break;
                }
                i += 1;
            }
            continue;
        }
        // String or char literal
        if b == b'"' || b == b'\'' {
            let quote = b;
            i += 1;
            while i < len && bytes[i] != quote && bytes[i] != b'\n' {
                if bytes[i] == b'\\' {
                    i = (i + 2).min(len);
                    continue;
                }
                i += 1;
            }
            if i < len && bytes[i] == quote {
                i += 1;
            }
            continue;
        }
        // Annotation @Foo (skip @interface)
        if b == b'@' {
            let start_line = line;
            let mut j = i + 1;
            while j < len && (bytes[j] == b' ' || bytes[j] == b'\t') {
                j += 1;
            }
            let name_start = j;
            while j < len && is_ident_part(bytes[j]) {
                j += 1;
            }
            if j > name_start {
                let first_word = &text[name_start..j];
                if first_word == "interface" {
                    out.push(Tok {
                        kind: TokKind::Symbol(b'@'),
                        line: start_line,
                    });
                    i += 1;
                    continue;
                }
                let mut last_simple = first_word;
                while j < len && bytes[j] == b'.' {
                    let mut k = j + 1;
                    while k < len && is_ident_part(bytes[k]) {
                        k += 1;
                    }
                    if k == j + 1 {
                        break;
                    }
                    last_simple = &text[j + 1..k];
                    j = k;
                }
                out.push(Tok {
                    kind: TokKind::Annotation(last_simple.to_string()),
                    line: start_line,
                });
                i = j;
                continue;
            }
            out.push(Tok {
                kind: TokKind::Symbol(b'@'),
                line: start_line,
            });
            i += 1;
            continue;
        }
        // Identifier / keyword
        if is_ident_start(b) {
            let start = i;
            let start_line = line;
            i += 1;
            while i < len && is_ident_part(bytes[i]) {
                i += 1;
            }
            out.push(Tok {
                kind: TokKind::Word(text[start..i].to_string()),
                line: start_line,
            });
            continue;
        }
        // Single-byte punctuation of interest
        if matches!(
            b,
            b'{' | b'}' | b'(' | b')' | b'<' | b'>' | b';' | b',' | b'.' | b':' | b'='
        ) {
            out.push(Tok {
                kind: TokKind::Symbol(b),
                line,
            });
        }
        i += 1;
    }

    out
}

fn find_matching_symbol(tokens: &[Tok], open_idx: usize, open: u8, close: u8) -> Option<usize> {
    let mut depth = 0usize;
    for (idx, tok) in tokens.iter().enumerate().skip(open_idx) {
        if let TokKind::Symbol(sym) = tok.kind {
            if sym == open {
                depth += 1;
            } else if sym == close {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Some(idx);
                }
            }
        }
    }
    None
}

fn skip_annotation_args(tokens: &[Tok], idx: usize) -> usize {
    let next = idx + 1;
    if matches!(tokens.get(next), Some(Tok { kind: TokKind::Symbol(b'('), .. })) {
        if let Some(close) = find_matching_symbol(tokens, next, b'(', b')') {
            return close + 1;
        }
    }
    next
}

fn is_modifier_word(w: &str) -> bool {
    matches!(
        w,
        "public"
            | "protected"
            | "private"
            | "static"
            | "final"
            | "abstract"
            | "sealed"
            | "non-sealed"
            | "strictfp"
            | "open"
            | "data"
            | "internal"
    )
}

fn is_java_keyword(w: &str) -> bool {
    matches!(
        w,
        "abstract"
            | "boolean"
            | "break"
            | "byte"
            | "case"
            | "catch"
            | "char"
            | "class"
            | "const"
            | "continue"
            | "default"
            | "do"
            | "double"
            | "else"
            | "enum"
            | "extends"
            | "false"
            | "final"
            | "finally"
            | "float"
            | "for"
            | "if"
            | "implements"
            | "import"
            | "instanceof"
            | "int"
            | "interface"
            | "long"
            | "native"
            | "new"
            | "null"
            | "package"
            | "permits"
            | "private"
            | "protected"
            | "public"
            | "record"
            | "return"
            | "sealed"
            | "short"
            | "static"
            | "super"
            | "switch"
            | "synchronized"
            | "this"
            | "throw"
            | "throws"
            | "transient"
            | "true"
            | "try"
            | "var"
            | "void"
            | "volatile"
            | "while"
    )
}

fn parse_super_type_list(tokens: &[Tok], start: usize, end: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = start;
    while i < end {
        match &tokens[i].kind {
            TokKind::Symbol(b'<') => {
                if let Some(close) = find_matching_symbol(tokens, i, b'<', b'>') {
                    i = (close + 1).min(end);
                    continue;
                }
            }
            TokKind::Symbol(b'(') => {
                if let Some(close) = find_matching_symbol(tokens, i, b'(', b')') {
                    i = (close + 1).min(end);
                    continue;
                }
            }
            TokKind::Word(w) if !is_java_keyword(w) => {
                let mut last_simple = w.as_str();
                let mut j = i;
                while j + 2 < end {
                    let is_dot = matches!(tokens[j + 1].kind, TokKind::Symbol(b'.'));
                    if is_dot {
                        if let TokKind::Word(next_w) = &tokens[j + 2].kind {
                            last_simple = next_w.as_str();
                            j += 2;
                            continue;
                        }
                    }
                    break;
                }
                if last_simple
                    .as_bytes()
                    .first()
                    .is_some_and(|b| b.is_ascii_uppercase())
                {
                    out.push(last_simple.to_string());
                }
                i = j + 1;
                continue;
            }
            _ => {}
        }
        i += 1;
    }
    out
}

fn parse_jvm_file_types(rel_path: &str, text: &str) -> Vec<JavaTypeIndexEntry> {
    let tokens = tokenize_jvm_source(text);
    let mut package_name = String::new();
    let mut i = 0usize;

    // 1) Extract package declaration
    while i < tokens.len() {
        if let TokKind::Word(w) = &tokens[i].kind {
            if w == "package" {
                let mut parts = Vec::new();
                let mut j = i + 1;
                while j < tokens.len() {
                    match &tokens[j].kind {
                        TokKind::Symbol(b';') => break,
                        TokKind::Word(pw) => parts.push(pw.as_str()),
                        TokKind::Symbol(b'.') => {}
                        _ => break,
                    }
                    j += 1;
                }
                package_name = parts.join(".");
                break;
            }
            if matches!(w.as_str(), "import" | "public" | "class" | "interface" | "enum" | "record") {
                break;
            }
        }
        i += 1;
    }

    let is_test = is_test_path(rel_path);
    let module_prefix = module_prefix_of(rel_path);
    let mut results = Vec::new();
    let mut pending_annotations: Vec<String> = Vec::new();
    let mut pending_javadoc: Option<String> = None;
    let mut pending_abstract = false;

    // Track enclosing type stack by brace depth so nested types get Outer.Inner FQCN
    let mut brace_depth: usize = 0;
    let mut type_stack: Vec<(String, usize)> = Vec::new();

    let mut idx = 0usize;
    while idx < tokens.len() {
        match &tokens[idx].kind {
            TokKind::Javadoc(doc) => {
                pending_javadoc = Some(doc.clone());
                idx += 1;
                continue;
            }
            TokKind::Annotation(a) => {
                pending_annotations.push(a.clone());
                idx = skip_annotation_args(&tokens, idx);
                continue;
            }
            TokKind::Word(w) if is_modifier_word(w) => {
                if w == "abstract" {
                    pending_abstract = true;
                }
                idx += 1;
                continue;
            }
            TokKind::Symbol(b'@') => {
                if matches!(tokens.get(idx + 1), Some(Tok { kind: TokKind::Word(w), .. }) if w == "interface")
                {
                    if let Some(Tok {
                        kind: TokKind::Word(name),
                        line,
                    }) = tokens.get(idx + 2)
                    {
                        let fqcn = build_fqcn(&package_name, &type_stack, name);
                        results.push(JavaTypeIndexEntry {
                            name: name.clone(),
                            fqcn,
                            package_name: package_name.clone(),
                            kind: "annotation".to_string(),
                            path: rel_path.to_string(),
                            line: *line,
                            extends_types: Vec::new(),
                            implements_types: Vec::new(),
                            annotations: std::mem::take(&mut pending_annotations),
                            is_abstract: false,
                            is_test,
                            module_prefix: module_prefix.clone(),
                            javadoc_summary: pending_javadoc.take(),
                        });
                        pending_abstract = false;
                        idx += 3;
                        continue;
                    }
                }
                idx += 1;
                continue;
            }
            TokKind::Word(w)
                if matches!(w.as_str(), "class" | "interface" | "enum" | "record") =>
            {
                // Skip Foo.class
                if w == "class"
                    && idx > 0
                    && matches!(tokens[idx - 1].kind, TokKind::Symbol(b'.'))
                {
                    pending_annotations.clear();
                    pending_javadoc = None;
                    pending_abstract = false;
                    idx += 1;
                    continue;
                }
                let kind = w.clone();
                let Some(Tok {
                    kind: TokKind::Word(name),
                    line,
                }) = tokens.get(idx + 1)
                else {
                    pending_annotations.clear();
                    pending_javadoc = None;
                    pending_abstract = false;
                    idx += 1;
                    continue;
                };
                if is_java_keyword(name) {
                    pending_annotations.clear();
                    pending_javadoc = None;
                    pending_abstract = false;
                    idx += 1;
                    continue;
                }
                let name = name.clone();
                let line = *line;

                let mut cursor = idx + 2;
                if matches!(tokens.get(cursor), Some(Tok { kind: TokKind::Symbol(b'<'), .. })) {
                    if let Some(close) = find_matching_symbol(&tokens, cursor, b'<', b'>') {
                        cursor = close + 1;
                    }
                }
                if (kind == "record" || kind == "class")
                    && matches!(tokens.get(cursor), Some(Tok { kind: TokKind::Symbol(b'('), .. }))
                {
                    if let Some(close) = find_matching_symbol(&tokens, cursor, b'(', b')') {
                        cursor = close + 1;
                    }
                }

                // Scan header until `{` or `;`
                let mut header_end = cursor;
                let mut found_brace = false;
                while header_end < tokens.len() {
                    match tokens[header_end].kind {
                        TokKind::Symbol(b'{') => {
                            found_brace = true;
                            break;
                        }
                        TokKind::Symbol(b';') => break,
                        TokKind::Symbol(b'(') => {
                            if let Some(close) = find_matching_symbol(&tokens, header_end, b'(', b')')
                            {
                                header_end = close + 1;
                                continue;
                            }
                        }
                        TokKind::Symbol(b'<') => {
                            if let Some(close) = find_matching_symbol(&tokens, header_end, b'<', b'>')
                            {
                                header_end = close + 1;
                                continue;
                            }
                        }
                        _ => {}
                    }
                    header_end += 1;
                }

                let mut extends_types = Vec::new();
                let mut implements_types = Vec::new();

                // Parse Java `extends` / `implements` or Kotlin `: Super1, Super2`
                let mut h = cursor;
                while h < header_end {
                    match &tokens[h].kind {
                        TokKind::Word(hw) if hw == "extends" || hw == "implements" => {
                            let is_extends = hw == "extends";
                            let mut clause_end = h + 1;
                            let mut angle = 0usize;
                            while clause_end < header_end {
                                match &tokens[clause_end].kind {
                                    TokKind::Symbol(b'<') => angle += 1,
                                    TokKind::Symbol(b'>') => angle = angle.saturating_sub(1),
                                    TokKind::Word(cw)
                                        if angle == 0
                                            && matches!(
                                                cw.as_str(),
                                                "extends" | "implements" | "permits"
                                            ) =>
                                    {
                                        break;
                                    }
                                    _ => {}
                                }
                                clause_end += 1;
                            }
                            let parsed = parse_super_type_list(&tokens, h + 1, clause_end);
                            if is_extends {
                                extends_types.extend(parsed);
                            } else {
                                implements_types.extend(parsed);
                            }
                            h = clause_end;
                            continue;
                        }
                        TokKind::Symbol(b':') => {
                            let parsed = parse_super_type_list(&tokens, h + 1, header_end);
                            implements_types.extend(parsed);
                            break;
                        }
                        _ => {}
                    }
                    h += 1;
                }

                let fqcn = build_fqcn(&package_name, &type_stack, &name);
                results.push(JavaTypeIndexEntry {
                    name: name.clone(),
                    fqcn,
                    package_name: package_name.clone(),
                    kind,
                    path: rel_path.to_string(),
                    line,
                    extends_types,
                    implements_types,
                    annotations: std::mem::take(&mut pending_annotations),
                    is_abstract: pending_abstract,
                    is_test,
                    module_prefix: module_prefix.clone(),
                    javadoc_summary: pending_javadoc.take(),
                });
                pending_abstract = false;

                if found_brace {
                    brace_depth += 1;
                    type_stack.push((name, brace_depth));
                    idx = header_end + 1;
                } else {
                    idx = header_end + 1;
                }
                continue;
            }
            TokKind::Symbol(b'{') => {
                brace_depth += 1;
                pending_annotations.clear();
                pending_javadoc = None;
                pending_abstract = false;
                idx += 1;
                continue;
            }
            TokKind::Symbol(b'}') => {
                while type_stack
                    .last()
                    .is_some_and(|(_, depth)| *depth >= brace_depth)
                {
                    type_stack.pop();
                }
                brace_depth = brace_depth.saturating_sub(1);
                pending_annotations.clear();
                pending_javadoc = None;
                pending_abstract = false;
                idx += 1;
                continue;
            }
            TokKind::Symbol(b';') => {
                pending_annotations.clear();
                pending_javadoc = None;
                pending_abstract = false;
                idx += 1;
                continue;
            }
            _ => {
                // Any non-modifier token breaks pending javadoc/abstract before a class
                pending_annotations.clear();
                pending_abstract = false;
                idx += 1;
            }
        }
    }

    results
}

fn build_fqcn(package_name: &str, type_stack: &[(String, usize)], name: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    if !package_name.is_empty() {
        parts.push(package_name);
    }
    for (outer, _) in type_stack {
        parts.push(outer.as_str());
    }
    parts.push(name);
    parts.join(".")
}

fn extract_xml_attr<'a>(line: &'a str, attr: &str) -> Option<&'a str> {
    let bytes = line.as_bytes();
    let attr_bytes = attr.as_bytes();
    let mut start = 0usize;
    while let Some(pos) = line[start..].find(attr) {
        let abs = start + pos;
        let left_ok = abs == 0
            || bytes[abs - 1].is_ascii_whitespace()
            || bytes[abs - 1] == b'<';
        let after = abs + attr_bytes.len();
        if left_ok {
            let mut j = after;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'=' {
                j += 1;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j < bytes.len() && (bytes[j] == b'"' || bytes[j] == b'\'') {
                    let quote = bytes[j];
                    let val_start = j + 1;
                    if let Some(rel_end) = line[val_start..].find(quote as char) {
                        return Some(&line[val_start..val_start + rel_end]);
                    }
                }
            }
        }
        start = after;
    }
    None
}

fn parse_mybatis_xml(rel_path: &str, text: &str) -> Option<MyBatisMapperXmlEntry> {
    if !text.contains("<mapper") || !text.contains("namespace") {
        return None;
    }
    let mut namespace = String::new();
    let mut statements = HashMap::new();

    for (idx, line) in text.lines().enumerate() {
        let trimmed = line.trim();
        if namespace.is_empty() && trimmed.contains("<mapper") {
            if let Some(ns) = extract_xml_attr(trimmed, "namespace") {
                namespace = ns.trim().to_string();
            }
        }
        if trimmed.starts_with("<select")
            || trimmed.starts_with("<insert")
            || trimmed.starts_with("<update")
            || trimmed.starts_with("<delete")
            || trimmed.starts_with("<sql")
            || trimmed.starts_with("<resultMap")
        {
            if let Some(id) = extract_xml_attr(trimmed, "id") {
                let id_str = id.trim();
                if !id_str.is_empty() {
                    statements.entry(id_str.to_string()).or_insert((idx + 1) as u32);
                }
            }
        }
    }

    if namespace.is_empty() {
        return None;
    }

    let simple_name = namespace
        .rsplit('.')
        .next()
        .unwrap_or(&namespace)
        .to_string();

    Some(MyBatisMapperXmlEntry {
        namespace,
        simple_name,
        path: rel_path.to_string(),
        statements,
    })
}

fn build_workspace_index(root: &Path) -> Result<JavaWorkspaceIndex, String> {
    if !root.is_dir() {
        return Err("Not a directory".to_string());
    }
    let started = Instant::now();

    let mut source_files: Vec<(String, PathBuf)> = Vec::new();
    let mut xml_files: Vec<(String, PathBuf)> = Vec::new();
    let mut scanned = 0usize;

    let walker = WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            if e.file_type().is_dir() && should_skip_dir(&e.file_name().to_string_lossy()) {
                return false;
            }
            true
        });

    for entry in walker.filter_map(|e| e.ok()) {
        scanned += 1;
        if scanned > MAX_SCAN_FILES {
            break;
        }
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
            continue;
        };
        if ext.eq_ignore_ascii_case("java") || ext.eq_ignore_ascii_case("kt") {
            let Ok(meta) = entry.metadata() else { continue };
            if meta.len() == 0 || meta.len() > MAX_SOURCE_FILE_BYTES {
                continue;
            }
            if let Some(rel) = rel_path_forward(root, path) {
                source_files.push((rel, path.to_path_buf()));
            }
        } else if ext.eq_ignore_ascii_case("xml") {
            let file_name = entry.file_name().to_string_lossy();
            if should_skip_xml_name(&file_name) {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if meta.len() == 0 || meta.len() > MAX_XML_FILE_BYTES {
                continue;
            }
            if let Some(rel) = rel_path_forward(root, path) {
                xml_files.push((rel, path.to_path_buf()));
            }
        }
    }

    let parsed_types: Vec<JavaTypeIndexEntry> = source_files
        .par_iter()
        .flat_map_iter(|(rel, abs)| {
            fs::read_to_string(abs)
                .map(|text| parse_jvm_file_types(rel, &text))
                .unwrap_or_default()
        })
        .collect();

    let parsed_xmls: Vec<MyBatisMapperXmlEntry> = xml_files
        .par_iter()
        .filter_map(|(rel, abs)| {
            let text = fs::read_to_string(abs).ok()?;
            parse_mybatis_xml(rel, &text)
        })
        .collect();

    let mut by_fqcn = HashMap::with_capacity(parsed_types.len());
    let mut by_simple_name: HashMap<String, Vec<usize>> = HashMap::new();
    let mut subtypes_by_super: HashMap<String, Vec<usize>> = HashMap::new();

    for (idx, ty) in parsed_types.iter().enumerate() {
        by_fqcn.entry(ty.fqcn.clone()).or_insert(idx);
        by_simple_name.entry(ty.name.clone()).or_default().push(idx);
        for sup in ty.extends_types.iter().chain(ty.implements_types.iter()) {
            subtypes_by_super.entry(sup.clone()).or_default().push(idx);
        }
    }

    let mut xml_by_namespace: HashMap<String, Vec<usize>> = HashMap::new();
    let mut xml_by_simple_name: HashMap<String, Vec<usize>> = HashMap::new();
    for (idx, xml) in parsed_xmls.iter().enumerate() {
        xml_by_namespace
            .entry(xml.namespace.clone())
            .or_default()
            .push(idx);
        xml_by_simple_name
            .entry(xml.simple_name.clone())
            .or_default()
            .push(idx);
    }

    let all_source_files: Vec<String> = source_files.into_iter().map(|(rel, _)| rel).collect();
    let now = Instant::now();

    Ok(JavaWorkspaceIndex {
        built_at: now,
        last_accessed: now,
        build_ms: started.elapsed().as_millis() as u64,
        types: parsed_types,
        xml_mappers: parsed_xmls,
        all_source_files,
        by_fqcn,
        by_simple_name,
        subtypes_by_super,
        xml_by_namespace,
        xml_by_simple_name,
    })
}

fn get_or_build_index(root: &str, force_rebuild: bool) -> Result<Arc<JavaWorkspaceIndex>, String> {
    let key = normalize_root_key(root);
    if !force_rebuild {
        let mut guard = index_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.get_mut(&key) {
            if existing.built_at.elapsed() < INDEX_TTL {
                let mut cloned = Arc::clone(existing);
                // Refresh access time when unique, otherwise keep existing
                if let Some(inner) = Arc::get_mut(&mut cloned) {
                    inner.last_accessed = Instant::now();
                }
                return Ok(cloned);
            }
        }
    }

    let root_path = PathBuf::from(root);
    let built = Arc::new(build_workspace_index(&root_path)?);
    let mut guard = index_cache().lock().unwrap_or_else(|e| e.into_inner());
    guard.retain(|_, idx| idx.built_at.elapsed() < INDEX_TTL);
    if guard.len() >= MAX_CACHED_REPOS && !guard.contains_key(&key) {
        if let Some(oldest_key) = guard
            .iter()
            .min_by_key(|(_, idx)| idx.last_accessed)
            .map(|(k, _)| k.clone())
        {
            guard.remove(&oldest_key);
        }
    }
    guard.insert(key, Arc::clone(&built));
    Ok(built)
}

fn find_method_line_in_source_fast(
    text: &str,
    method_name: &str,
    preferred_param_count: Option<usize>,
) -> Option<(u32, String)> {
    let mut best: Option<(u32, String)> = None;
    let lines: Vec<&str> = text.lines().collect();
    for (idx, raw_line) in lines.iter().enumerate() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("//")
            || trimmed.starts_with('*')
            || trimmed.starts_with("import ")
            || trimmed.starts_with("package ")
            || trimmed.starts_with("return ")
        {
            continue;
        }
        let Some(pos) = trimmed.find(method_name) else {
            continue;
        };
        // Word boundary check before method_name
        if pos > 0 && is_ident_part(trimmed.as_bytes()[pos - 1]) {
            continue;
        }
        // Exclude `obj.methodName(` calls
        if pos > 0 && trimmed.as_bytes()[pos - 1] == b'.' {
            continue;
        }
        let after = pos + method_name.len();
        let rest = trimmed[after..].trim_start();
        if !rest.starts_with('(') {
            continue;
        }
        // Must have a return type / modifier before method name (not a bare call like `foo(bar);`)
        let before = trimmed[..pos].trim();
        if before.is_empty()
            || before.ends_with('=')
            || before.ends_with('(')
            || before.ends_with(',')
            || before.ends_with('!')
            || before.ends_with("->")
        {
            continue;
        }
        // Exclude control flow / `new`
        let last_word_before = before
            .rsplit(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '$')
            .next()
            .unwrap_or("");
        if matches!(last_word_before, "new" | "return" | "throw" | "if" | "while" | "for" | "switch") {
            continue;
        }

        let line_no = (idx + 1) as u32;
        if let Some(want_count) = preferred_param_count {
            if let Some(close_paren) = rest.find(')') {
                let inside = rest[1..close_paren].trim();
                let count = if inside.is_empty() {
                    0
                } else {
                    count_top_level_commas(inside) + 1
                };
                if count == want_count {
                    return Some((line_no, trimmed.to_string()));
                }
            }
        }
        if best.is_none() {
            best = Some((line_no, trimmed.to_string()));
        }
    }
    best
}

fn count_top_level_commas(s: &str) -> usize {
    let mut angle = 0usize;
    let mut paren = 0usize;
    let mut commas = 0usize;
    for b in s.bytes() {
        match b {
            b'<' => angle += 1,
            b'>' => angle = angle.saturating_sub(1),
            b'(' => paren += 1,
            b')' => paren = paren.saturating_sub(1),
            b',' if angle == 0 && paren == 0 => commas += 1,
            _ => {}
        }
    }
    commas
}

fn resolve_type_in_index<'a>(
    index: &'a JavaWorkspaceIndex,
    simple_name: &str,
    fqcn_hint: Option<&str>,
    from_relative_path: Option<&str>,
    wildcard_packages: &[String],
) -> Option<&'a JavaTypeIndexEntry> {
    let trimmed = simple_name.trim();
    if trimmed.is_empty() {
        return None;
    }

    // 1) Exact FQCN match
    if let Some(fqcn) = fqcn_hint.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(&idx) = index.by_fqcn.get(fqcn) {
            return index.types.get(idx);
        }
    }

    // 2) Same package as from_relative_path
    let from_pkg = from_relative_path.and_then(|from| {
        index
            .types
            .iter()
            .find(|t| t.path == from)
            .map(|t| t.package_name.as_str())
    });

    if let Some(pkg) = from_pkg.filter(|p| !p.is_empty()) {
        let same_pkg_fqcn = format!("{pkg}.{trimmed}");
        if let Some(&idx) = index.by_fqcn.get(&same_pkg_fqcn) {
            return index.types.get(idx);
        }
    }

    // 3) Wildcard imports
    for pkg in wildcard_packages {
        let candidate_fqcn = format!("{pkg}.{trimmed}");
        if let Some(&idx) = index.by_fqcn.get(&candidate_fqcn) {
            return index.types.get(idx);
        }
    }

    // 4) If an explicit FQCN hint was given and wasn't found in the workspace index,
    // check if it belongs to a different package (external JAR dependency like org.springframework.stereotype.Service).
    // Do NOT wrongly jump to an unrelated workspace class when FQCN is explicitly imported from outside!
    if let Some(fqcn) = fqcn_hint.map(str::trim).filter(|s| s.contains('.')) {
        let _ = fqcn;
        return None;
    }

    // 5) Simple name lookup with module & main-source scoring
    let candidates = index.by_simple_name.get(trimmed)?;
    if candidates.is_empty() {
        return None;
    }
    if candidates.len() == 1 {
        return index.types.get(candidates[0]);
    }

    let from_module = from_relative_path.map(module_prefix_of).unwrap_or_default();
    candidates
        .iter()
        .filter_map(|&idx| index.types.get(idx))
        .min_by_key(|ty| {
            let mut score = 0i32;
            if !from_module.is_empty() && ty.module_prefix == from_module {
                score -= 20;
            }
            if from_pkg.is_some_and(|p| !p.is_empty() && ty.package_name == p) {
                score -= 30;
            }
            if ty.is_test {
                score += 40;
            }
            (score, ty.path.len())
        })
}

fn find_implementations_in_index(
    root: &Path,
    index: &JavaWorkspaceIndex,
    type_name: &str,
    fqcn_hint: Option<&str>,
    from_relative_path: Option<&str>,
    method_name: Option<&str>,
    preferred_param_count: Option<usize>,
    include_mapper_xml: bool,
) -> Vec<JavaIndexedTarget> {
    let norm_from = from_relative_path
        .map(|s| s.replace('\\', "/").trim_start_matches('/').to_string())
        .unwrap_or_default();

    // BFS over inheritance graph (up to depth 4)
    let mut visited_names: HashSet<String> = HashSet::new();
    let mut queue: VecDeque<(String, usize)> = VecDeque::new();
    visited_names.insert(type_name.to_string());
    queue.push_back((type_name.to_string(), 0));

    let mut matched_type_indices: Vec<usize> = Vec::new();
    let mut seen_type_indices: HashSet<usize> = HashSet::new();

    while let Some((current, depth)) = queue.pop_front() {
        if depth >= 4 {
            continue;
        }
        if let Some(subs) = index.subtypes_by_super.get(&current) {
            for &sub_idx in subs {
                if !seen_type_indices.insert(sub_idx) {
                    continue;
                }
                if let Some(sub_ty) = index.types.get(sub_idx) {
                    if sub_ty.path != norm_from || sub_ty.name != type_name {
                        matched_type_indices.push(sub_idx);
                    }
                    if visited_names.insert(sub_ty.name.clone()) {
                        queue.push_back((sub_ty.name.clone(), depth + 1));
                    }
                }
            }
        }
    }

    // Cap candidates to read files in parallel
    let candidates: Vec<&JavaTypeIndexEntry> = matched_type_indices
        .into_iter()
        .filter_map(|i| index.types.get(i))
        .take(40)
        .collect();

    let mut targets: Vec<JavaIndexedTarget> = candidates
        .par_iter()
        .map(|ty| {
            let abs = root.join(&ty.path);
            let content = fs::read_to_string(&abs).ok();
            let mut line = ty.line;
            let mut title = ty.name.clone();
            let mut preview = content
                .as_deref()
                .and_then(|c| c.lines().nth(ty.line.saturating_sub(1) as usize))
                .map(|l| l.trim().to_string());

            if let (Some(mname), Some(text)) = (method_name, content.as_deref()) {
                if let Some((mline, mpreview)) =
                    find_method_line_in_source_fast(text, mname, preferred_param_count)
                {
                    line = mline;
                    title = format!("{}.{}", ty.name, mname);
                    preview = Some(mpreview);
                } else {
                    title = format!("{} (继承/未覆写 {})", ty.name, mname);
                }
            }

            let kind = if ty.kind == "interface" {
                "interface"
            } else {
                "implementation"
            };

            JavaIndexedTarget {
                path: ty.path.clone(),
                line,
                title,
                detail: dirname_of(&ty.path),
                kind: kind.to_string(),
                preview,
                fqcn: Some(ty.fqcn.clone()),
            }
        })
        .collect();

    // MyBatis Mapper XML lookup (namespace exact match first, then simple name)
    if include_mapper_xml
        || type_name.ends_with("Mapper")
        || type_name.ends_with("Dao")
        || fqcn_hint.is_some_and(|f| index.xml_by_namespace.contains_key(f))
    {
        let mut xml_indices: Vec<usize> = Vec::new();
        if let Some(fqcn) = fqcn_hint {
            if let Some(hits) = index.xml_by_namespace.get(fqcn) {
                xml_indices.extend(hits.iter().copied());
            }
        }
        if xml_indices.is_empty() {
            if let Some(hits) = index.xml_by_simple_name.get(type_name) {
                xml_indices.extend(hits.iter().copied());
            }
        }
        let mut seen_xml = HashSet::new();
        for xml_idx in xml_indices {
            if !seen_xml.insert(xml_idx) {
                continue;
            }
            if let Some(xml) = index.xml_mappers.get(xml_idx) {
                let line = method_name
                    .and_then(|m| xml.statements.get(m).copied())
                    .unwrap_or(1);
                let preview = fs::read_to_string(root.join(&xml.path))
                    .ok()
                    .and_then(|c| c.lines().nth(line.saturating_sub(1) as usize).map(|s| s.trim().to_string()));
                let title = match method_name {
                    Some(m) => format!("{} #{}", basename_of(&xml.path), m),
                    None => basename_of(&xml.path).to_string(),
                };
                targets.push(JavaIndexedTarget {
                    path: xml.path.clone(),
                    line,
                    title,
                    detail: dirname_of(&xml.path),
                    kind: "mapper-xml".to_string(),
                    preview,
                    fqcn: Some(xml.namespace.clone()),
                });
            }
        }
    }

    sort_and_dedupe_targets(targets)
}

fn contains_word_boundary(line: &str, needle: &str) -> bool {
    let bytes = line.as_bytes();
    let nlen = needle.len();
    let mut start = 0usize;
    while let Some(pos) = line[start..].find(needle) {
        let abs = start + pos;
        let left_ok = abs == 0 || !is_ident_part(bytes[abs - 1]);
        let right_idx = abs + nlen;
        let right_ok = right_idx >= bytes.len() || !is_ident_part(bytes[right_idx]);
        if left_ok && right_ok {
            return true;
        }
        start = abs + 1;
    }
    false
}

fn find_usages_in_index(
    root: &Path,
    index: &JavaWorkspaceIndex,
    symbol_name: &str,
    kind: &str,
    from_relative_path: Option<&str>,
    exclude_line: Option<u32>,
) -> Vec<JavaIndexedTarget> {
    let needle = symbol_name.trim();
    if needle.is_empty() {
        return Vec::new();
    }
    let norm_from = from_relative_path
        .map(|s| s.replace('\\', "/").trim_start_matches('/').to_string())
        .unwrap_or_default();

    let dot_call = format!(".{needle}(");
    let ref_call = format!("::{needle}");

    let mut targets: Vec<JavaIndexedTarget> = index
        .all_source_files
        .par_iter()
        .flat_map_iter(|rel| {
            let abs = root.join(rel);
            let Ok(text) = fs::read_to_string(&abs) else {
                return Vec::new();
            };
            if !text.contains(needle) {
                return Vec::new();
            }
            let mut hits = Vec::new();
            let file_kind = classify_path_kind(rel);
            let stem = basename_of(rel)
                .trim_end_matches(".java")
                .trim_end_matches(".kt");

            for (idx, raw_line) in text.lines().enumerate() {
                let line_no = (idx + 1) as u32;
                if rel == &norm_from && exclude_line == Some(line_no) {
                    continue;
                }
                let trimmed = raw_line.trim();
                if trimmed.is_empty()
                    || trimmed.starts_with("//")
                    || trimmed.starts_with('*')
                    || trimmed.starts_with("/*")
                    || trimmed.starts_with("package ")
                {
                    continue;
                }
                if trimmed.starts_with("import ") && kind != "import" {
                    continue;
                }

                let matched = match kind {
                    "method" => {
                        trimmed.contains(&dot_call)
                            || trimmed.contains(&ref_call)
                            || (rel == &norm_from
                                && contains_word_boundary(trimmed, needle)
                                && trimmed.contains(&format!("{needle}(")))
                    }
                    "type" => contains_word_boundary(trimmed, needle),
                    "field" => {
                        trimmed.contains(&format!(".{needle}"))
                            || (rel == &norm_from && contains_word_boundary(trimmed, needle))
                    }
                    _ => contains_word_boundary(trimmed, needle),
                };

                if !matched {
                    continue;
                }

                hits.push(JavaIndexedTarget {
                    path: rel.clone(),
                    line: line_no,
                    title: format!("{stem}:{line_no}"),
                    detail: dirname_of(rel),
                    kind: file_kind.to_string(),
                    preview: Some(trimmed.chars().take(160).collect()),
                    fqcn: None,
                });
                if hits.len() >= 8 {
                    break;
                }
            }
            hits
        })
        .collect();

    // For type usages, also check MyBatis XML references (namespace / resultType / parameterType)
    if kind == "type" {
        for xml in &index.xml_mappers {
            if xml.simple_name == needle {
                targets.push(JavaIndexedTarget {
                    path: xml.path.clone(),
                    line: 1,
                    title: basename_of(&xml.path).to_string(),
                    detail: dirname_of(&xml.path),
                    kind: "mapper-xml".to_string(),
                    preview: Some(format!("namespace=\"{}\"", xml.namespace)),
                    fqcn: Some(xml.namespace.clone()),
                });
            }
        }
    }

    let mut sorted = sort_and_dedupe_targets(targets);
    sorted.truncate(60);
    sorted
}

fn kind_sort_rank(kind: &str, path: &str) -> i32 {
    let test_penalty = if is_test_path(path) { 50 } else { 0 };
    let base = match kind {
        "implementation" => 1,
        "interface" => 2,
        "superclass" => 3,
        "mapper-xml" => 4,
        "definition" => 5,
        "controller" => 10,
        "service" => 11,
        "mapper" => 12,
        _ => 20,
    };
    base + test_penalty
}

fn sort_and_dedupe_targets(targets: Vec<JavaIndexedTarget>) -> Vec<JavaIndexedTarget> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(targets.len());
    for t in targets {
        let key = format!("{}:{}", t.path, t.line);
        if seen.insert(key) {
            out.push(t);
        }
    }
    out.sort_by(|a, b| {
        kind_sort_rank(&a.kind, &a.path)
            .cmp(&kind_sort_rank(&b.kind, &b.path))
            .then_with(|| a.path.cmp(&b.path))
            .then_with(|| a.line.cmp(&b.line))
    });
    out
}

fn camel_case_score(name: &str, query: &str) -> Option<i32> {
    let q_chars: Vec<char> = query.chars().collect();
    if q_chars.is_empty() {
        return None;
    }
    let name_chars: Vec<char> = name.chars().collect();
    let mut qi = 0usize;
    let mut consecutive_bonus = 0i32;
    let mut prev_match_idx: Option<usize> = None;

    for (ni, &nc) in name_chars.iter().enumerate() {
        if qi >= q_chars.len() {
            break;
        }
        let qc = q_chars[qi];
        let is_word_head = ni == 0
            || nc.is_uppercase()
            || name_chars[ni - 1] == '_'
            || name_chars[ni - 1] == '$';

        if nc.eq_ignore_ascii_case(&qc) && (is_word_head || prev_match_idx == Some(ni.saturating_sub(1))) {
            if prev_match_idx == Some(ni.saturating_sub(1)) {
                consecutive_bonus += 15;
            } else if is_word_head {
                consecutive_bonus += 25;
            }
            prev_match_idx = Some(ni);
            qi += 1;
        }
    }

    if qi == q_chars.len() {
        Some(650 + consecutive_bonus - (name_chars.len() as i32))
    } else {
        None
    }
}

fn score_symbol_match(ty: &JavaTypeIndexEntry, query: &str, from_module: &str) -> Option<i32> {
    let q = query.trim();
    if q.is_empty() {
        return Some(if ty.is_test { 10 } else { 100 });
    }
    let q_lower = q.to_ascii_lowercase();
    let name_lower = ty.name.to_ascii_lowercase();

    let mut base = if name_lower == q_lower {
        1000
    } else if name_lower.starts_with(&q_lower) {
        850 - (ty.name.len() as i32)
    } else if let Some(cc) = camel_case_score(&ty.name, q) {
        cc
    } else if name_lower.contains(&q_lower) {
        500 - (ty.name.len() as i32)
    } else if ty.fqcn.to_ascii_lowercase().contains(&q_lower) {
        300 - (ty.fqcn.len() as i32 / 2)
    } else {
        return None;
    };

    if !from_module.is_empty() && ty.module_prefix == from_module {
        base += 40;
    }
    if ty.is_test {
        base -= 120;
    }
    Some(base)
}

fn search_symbols_in_index(
    index: &JavaWorkspaceIndex,
    query: &str,
    from_relative_path: Option<&str>,
    limit: usize,
) -> Vec<JavaSymbolSearchHit> {
    let from_module = from_relative_path.map(module_prefix_of).unwrap_or_default();
    let mut hits: Vec<JavaSymbolSearchHit> = index
        .types
        .iter()
        .filter_map(|ty| {
            let score = score_symbol_match(ty, query, &from_module)?;
            Some(JavaSymbolSearchHit {
                name: ty.name.clone(),
                fqcn: ty.fqcn.clone(),
                package_name: ty.package_name.clone(),
                kind: ty.kind.clone(),
                path: ty.path.clone(),
                line: ty.line,
                module_prefix: ty.module_prefix.clone(),
                score,
            })
        })
        .collect();

    hits.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then_with(|| a.name.len().cmp(&b.name.len()))
            .then_with(|| a.fqcn.cmp(&b.fqcn))
    });
    hits.truncate(limit.clamp(1, 100));
    hits
}

// ── Tauri Commands (all async + spawn_blocking) ──

#[tauri::command]
pub(crate) async fn java_index_warmup(root: String) -> Result<JavaIndexStats, String> {
    tokio::task::spawn_blocking(move || {
        let index = get_or_build_index(&root, false)?;
        Ok(JavaIndexStats {
            type_count: index.types.len(),
            file_count: index.all_source_files.len(),
            xml_count: index.xml_mappers.len(),
            build_ms: index.build_ms,
        })
    })
    .await
    .map_err(|e| format!("Java 索引预热异常: {e}"))?
}

#[tauri::command]
pub(crate) async fn java_index_invalidate(root: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let key = normalize_root_key(&root);
        let mut guard = index_cache().lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(&key);
        Ok(())
    })
    .await
    .map_err(|e| format!("Java 索引失效异常: {e}"))?
}

#[tauri::command]
pub(crate) async fn java_index_resolve_type(
    root: String,
    simple_name: String,
    fqcn_hint: Option<String>,
    from_relative_path: Option<String>,
    wildcard_packages: Option<Vec<String>>,
) -> Result<Option<JavaTypeIndexEntry>, String> {
    tokio::task::spawn_blocking(move || {
        let index = get_or_build_index(&root, false)?;
        let wildcards = wildcard_packages.unwrap_or_default();
        Ok(resolve_type_in_index(
            &index,
            &simple_name,
            fqcn_hint.as_deref(),
            from_relative_path.as_deref(),
            &wildcards,
        )
        .cloned())
    })
    .await
    .map_err(|e| format!("Java 类型解析异常: {e}"))?
}

#[tauri::command]
pub(crate) async fn java_index_find_implementations(
    root: String,
    type_name: String,
    fqcn_hint: Option<String>,
    from_relative_path: Option<String>,
    method_name: Option<String>,
    preferred_param_count: Option<usize>,
    include_mapper_xml: Option<bool>,
) -> Result<Vec<JavaIndexedTarget>, String> {
    tokio::task::spawn_blocking(move || {
        let index = get_or_build_index(&root, false)?;
        Ok(find_implementations_in_index(
            Path::new(&root),
            &index,
            &type_name,
            fqcn_hint.as_deref(),
            from_relative_path.as_deref(),
            method_name.as_deref(),
            preferred_param_count,
            include_mapper_xml.unwrap_or(false),
        ))
    })
    .await
    .map_err(|e| format!("Java 实现类查询异常: {e}"))?
}

#[tauri::command]
pub(crate) async fn java_index_find_usages(
    root: String,
    symbol_name: String,
    kind: Option<String>,
    from_relative_path: Option<String>,
    exclude_line: Option<u32>,
) -> Result<Vec<JavaIndexedTarget>, String> {
    tokio::task::spawn_blocking(move || {
        let index = get_or_build_index(&root, false)?;
        let kind_str = kind.as_deref().unwrap_or("method");
        Ok(find_usages_in_index(
            Path::new(&root),
            &index,
            &symbol_name,
            kind_str,
            from_relative_path.as_deref(),
            exclude_line,
        ))
    })
    .await
    .map_err(|e| format!("Java 引用查询异常: {e}"))?
}

#[tauri::command]
pub(crate) async fn java_index_search_symbols(
    root: String,
    query: String,
    from_relative_path: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<JavaSymbolSearchHit>, String> {
    tokio::task::spawn_blocking(move || {
        let index = get_or_build_index(&root, false)?;
        Ok(search_symbols_in_index(
            &index,
            &query,
            from_relative_path.as_deref(),
            limit.unwrap_or(40),
        ))
    })
    .await
    .map_err(|e| format!("Java 符号搜索异常: {e}"))?
}

#[tauri::command]
pub(crate) async fn java_index_has_subtypes(
    root: String,
    type_names: Vec<String>,
) -> Result<HashMap<String, usize>, String> {
    tokio::task::spawn_blocking(move || {
        let index = get_or_build_index(&root, false)?;
        let mut counts = HashMap::with_capacity(type_names.len());
        for name in type_names {
            let sub_count = index
                .subtypes_by_super
                .get(&name)
                .map_or(0, |v| v.len())
                + index.xml_by_simple_name.get(&name).map_or(0, |v| v.len());
            counts.insert(name, sub_count);
        }
        Ok(counts)
    })
    .await
    .map_err(|e| format!("Java 子类探测异常: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn write_fixture(root: &Path, rel: &str, content: &str) {
        let full = root.join(rel);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(full, content).unwrap();
    }

    #[test]
    fn indexes_multi_module_java_inheritance_mybatis_and_camelcase_search() {
        let dir = tempdir().unwrap();
        let root = dir.path();

        write_fixture(
            root,
            "mod-api/src/main/java/cn/demo/api/LoginLogApi.java",
            r#"package cn.demo.api;

/**
 * 登录日志 API 接口
 * @author demo
 */
public interface LoginLogApi {
    void createLoginLog(String req);
}
"#,
        );
        write_fixture(
            root,
            "mod-sys/src/main/java/cn/demo/sys/LoginLogApiImpl.java",
            r#"package cn.demo.sys;

import cn.demo.api.LoginLogApi;
import org.springframework.stereotype.Service;

@Service
public class LoginLogApiImpl implements Serializable,
    LoginLogApi {
    @Override
    public void createLoginLog(String req) {
        loginLogMapper.selectByReq(req);
    }
}
"#,
        );
        write_fixture(
            root,
            "mod-sys/src/main/java/cn/demo/sys/LoginLogMapper.java",
            r#"package cn.demo.sys;

import org.apache.ibatis.annotations.Mapper;

@Mapper
public interface LoginLogMapper {
    Object selectByReq(String req);
}
"#,
        );
        write_fixture(
            root,
            "mod-sys/src/main/resources/mapper/CustomNamedMapper.xml",
            r#"<?xml version="1.0" encoding="UTF-8"?>
<mapper namespace="cn.demo.sys.LoginLogMapper">
    <select id="selectByReq" resultType="map">
        SELECT 1
    </select>
</mapper>
"#,
        );

        let index = build_workspace_index(root).unwrap();
        assert_eq!(index.types.len(), 3);
        assert_eq!(index.xml_mappers.len(), 1);

        // 1) Cross-module FQCN resolve + Javadoc extraction
        let api = resolve_type_in_index(
            &index,
            "LoginLogApi",
            Some("cn.demo.api.LoginLogApi"),
            Some("mod-sys/src/main/java/cn/demo/sys/LoginLogApiImpl.java"),
            &[],
        )
        .unwrap();
        assert_eq!(api.path, "mod-api/src/main/java/cn/demo/api/LoginLogApi.java");
        assert_eq!(api.javadoc_summary.as_deref(), Some("登录日志 API 接口"));

        // 2) External FQCN must NOT resolve to random workspace type
        let external = resolve_type_in_index(
            &index,
            "Service",
            Some("org.springframework.stereotype.Service"),
            Some("mod-sys/src/main/java/cn/demo/sys/LoginLogApiImpl.java"),
            &[],
        );
        assert!(external.is_none());

        // 3) Multi-line, multi-interface implementation lookup
        let impls = find_implementations_in_index(
            root,
            &index,
            "LoginLogApi",
            Some("cn.demo.api.LoginLogApi"),
            Some("mod-api/src/main/java/cn/demo/api/LoginLogApi.java"),
            Some("createLoginLog"),
            Some(1),
            false,
        );
        assert_eq!(impls.len(), 1);
        assert_eq!(impls[0].path, "mod-sys/src/main/java/cn/demo/sys/LoginLogApiImpl.java");
        assert_eq!(impls[0].line, 10);

        // 4) MyBatis XML resolved by namespace even when XML filename differs
        let mapper_impls = find_implementations_in_index(
            root,
            &index,
            "LoginLogMapper",
            Some("cn.demo.sys.LoginLogMapper"),
            Some("mod-sys/src/main/java/cn/demo/sys/LoginLogMapper.java"),
            Some("selectByReq"),
            Some(1),
            true,
        );
        assert_eq!(mapper_impls.len(), 1);
        assert_eq!(mapper_impls[0].kind, "mapper-xml");
        assert_eq!(mapper_impls[0].path, "mod-sys/src/main/resources/mapper/CustomNamedMapper.xml");
        assert_eq!(mapper_impls[0].line, 3);

        // 5) Method usages
        let usages = find_usages_in_index(
            root,
            &index,
            "selectByReq",
            "method",
            Some("mod-sys/src/main/java/cn/demo/sys/LoginLogMapper.java"),
            Some(7),
        );
        assert_eq!(usages.len(), 1);
        assert_eq!(usages[0].path, "mod-sys/src/main/java/cn/demo/sys/LoginLogApiImpl.java");
        assert_eq!(usages[0].line, 11);

        // 6) CamelCase symbol search
        let hits = search_symbols_in_index(&index, "LLAI", None, 10);
        assert!(!hits.is_empty());
        assert_eq!(hits[0].name, "LoginLogApiImpl");
    }
}
