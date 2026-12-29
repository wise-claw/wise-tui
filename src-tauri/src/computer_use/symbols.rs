//! Local shape proposals only. A symbol match never enters the write path.
use serde_json::{json, Value};

#[derive(Default, Clone, Copy, Debug)]
#[repr(C)]
struct Hit {
    x: f64,
    y: f64,
    score: f64,
    runner: f64,
}

impl Hit {
    // A second template can corroborate the same icon or reveal another
    // plausible location. Preserve both templates' internal competitors.
    fn with_alternate(self, other: Self) -> (Self, bool) {
        let alternate = other.score > self.score;
        let (mut best, second) = if alternate {
            (other, self)
        } else {
            (self, other)
        };
        best.runner = best.runner.max(second.runner);
        if (best.x - second.x).abs() >= 4.0 || (best.y - second.y).abs() >= 4.0 {
            best.runner = best.runner.max(second.score);
        }
        (best, alternate)
    }

    fn candidate(self, symbol: &str, width: u32, height: u32) -> Option<Value> {
        if !(0.74..=1.001).contains(&self.score)
            || !(0.0..=self.score - 0.08).contains(&self.runner)
            || !(0.0..width as f64).contains(&self.x)
            || !(0.0..height as f64).contains(&self.y)
        {
            return None;
        }
        let (engine, symbol) = match symbol.strip_prefix('@') {
            Some("increase" | "decrease" | "play" | "previous" | "next") => {
                ("control_group", &symbol[1..])
            }
            Some("boldplus") => ("system_symbol", "plus"),
            // Circular toolbar marks can also resemble an outline gear.
            Some("gear6" | "gear8") if self.score < 0.87 => return None,
            Some("gear6" | "gear8") => ("system_symbol", "gearshape"),
            Some("boldstar") if self.score < 0.78 => return None,
            Some("boldstar") => ("system_symbol", "star"),
            Some("boldspeaker") => ("system_symbol", "speaker.wave.3"),
            Some("latinformat") => ("system_symbol", "textformat"),
            Some(control) => ("window_controls", control),
            None => ("system_symbol", symbol),
        };
        Some(
            json!({"engine":engine,"symbol":symbol,"requiresVerification":true,
            "x":self.x.floor() as u32, "y":self.y.floor() as u32,
            "imageWidth":width,"imageHeight":height,"similarity":self.score.min(1.0)}),
        )
    }
}

// Match only explicit window intents. An unqualified “close” can mean a
// tab, a popover, a document, or the window itself.
pub(super) fn window_subrole(label: &str) -> Option<&'static str> {
    Some(match label {
        "关闭窗口"
        | "关闭当前窗口"
        | "close window"
        | "close this window"
        | "close the window"
        | "close current window" => "AXCloseButton",
        "最小化"
        | "最小化窗口"
        | "最小化当前窗口"
        | "minimize"
        | "minimize window"
        | "minimize this window"
        | "minimize the window" => "AXMinimizeButton",
        "缩放窗口" | "zoom window" | "zoom this window" | "zoom the window" => "AXZoomButton",
        "窗口全屏" | "全屏显示窗口" | "enter full screen" | "full screen window" => {
            "AXFullScreenButton"
        }
        _ => return None,
    })
}

fn alternate_names(query: &str, name: &str) -> &'static [&'static str] {
    if query.trim().starts_with("symbol:") {
        return &[];
    }
    match name {
        "chevron.left" => &["arrow.left"],
        "chevron.right" => &["arrow.right"],
        "play.fill" => &["@play"],
        "plus" => &["@boldplus"],
        "star" => &["@boldstar"],
        "speaker.wave.2" => &["@boldspeaker"],
        "arrow.down" => &["arrow.down.to.line"],
        "gearshape" => &["@gear6", "@gear8"],
        "textformat" => &["@latinformat"],
        "photo.on.rectangle" => &["photo"],
        "plus.magnifyingglass" => &["@increase"],
        "minus.magnifyingglass" => &["@decrease"],
        "backward.end.fill" => &["@previous"],
        "forward.end.fill" => &["@next"],
        _ => &[],
    }
}

// Recognize single navigation commands, never an arbitrary occurrence of
// "back" in a label such as "feedback" or "back to search results".
fn previous_view(label: &str) -> bool {
    let Some(rest) = ["go back to ", "back to ", "return to ", "go to "]
        .iter()
        .find_map(|prefix| label.strip_prefix(prefix))
    else {
        return false;
    };
    let rest = rest.strip_prefix("the ").unwrap_or(rest);
    matches!(
        rest.strip_prefix("previous "),
        Some("page" | "folder" | "directory" | "screen" | "view")
    )
}

pub(super) fn scoped_search(label: &str) -> bool {
    let scope = label
        .strip_prefix("search in ")
        .or_else(|| label.strip_prefix("search for "))
        .or_else(|| label.strip_prefix('在')?.strip_suffix("中搜索"));
    scope.is_some_and(|s| {
        !s.trim().is_empty()
            && !s.contains([',', ';', '.', '，', '。', '；', '\n'])
            && ![" and ", " or ", " then ", "然后", "并且", "或者"]
                .iter()
                .any(|part| s.contains(part))
    })
}

// Match only a complete command and a known class of controls. A verb
// anywhere in a sentence, or a named document, is not enough to pick a glyph.
fn control_command(label: &str) -> Option<&'static str> {
    let label = label
        .strip_prefix("button to ")
        .or_else(|| label.strip_prefix("to "))
        .unwrap_or(label);
    let (verb, object) = label.split_once(' ')?;
    let object = ["a ", "an ", "the ", "this "]
        .iter()
        .find_map(|article| object.strip_prefix(article))
        .unwrap_or(object);
    if verb == "share" {
        let item = [" with someone", " to someone", " with others"]
            .iter()
            .find_map(|suffix| object.strip_suffix(suffix))
            .unwrap_or(object);
        return matches!(
            item,
            "guide" | "page" | "webpage" | "document" | "note" | "shortcut" | "link" | "file"
        )
        .then_some("square.and.arrow.up");
    }
    match (verb, object) {
        ("play", "previous track" | "previous song") => Some("backward.end.fill"),
        ("play", "next track" | "next song") => Some("forward.end.fill"),
        ("run", "shortcut" | "script" | "workflow") => Some("play.fill"),
        ("forward", "email" | "mail" | "message") => Some("arrowshape.turn.up.right"),
        ("add" | "insert", "photo" | "photos" | "picture" | "pictures" | "image" | "images") => {
            Some("photo.on.rectangle")
        }
        ("adjust" | "change" | "set", "font size" | "text size") => Some("textformat"),
        ("adjust" | "change" | "set", "volume" | "sound volume") => Some("speaker.wave.2"),
        ("pause", "debugger" | "debugging" | "playback" | "video" | "music") => Some("pause.fill"),
        ("terminate" | "stop", "process") => Some("xmark.octagon"),
        ("lock", "note" | "memo" | "document" | "file") => Some("lock"),
        ("delete", "email" | "message" | "note" | "file") => Some("trash"),
        (
            "remove",
            "device"
            | "network connected device"
            | "account"
            | "language"
            | "connection"
            | "input method"
            | "item",
        ) => Some("@decrease"),
        ("add", object) => {
            let object = object.strip_prefix("new ").unwrap_or(object);
            match object {
                "recipient" | "contact" => Some("plus.circle"),
                "item"
                | "one"
                | "device"
                | "account"
                | "profile"
                | "language"
                | "preferred language"
                | "package"
                | "connection"
                | "shortcut"
                | "shortcut to the toolbar"
                | "input method"
                | "tab"
                | "entry"
                | "server"
                | "printer" => Some("plus"),
                _ => None,
            }
        }
        _ => None,
    }
}

// A destination or a named item cannot be established by a standalone
// glyph. Limit aliases to a single action on the current page or control.
fn favorite_page(label: &str) -> bool {
    let Some((page, list)) = label
        .strip_prefix("add ")
        .and_then(|s| s.split_once(" to "))
    else {
        return false;
    };
    let page = page.strip_prefix("the ").unwrap_or(page);
    matches!(
        page,
        "page" | "this page" | "current page" | "this webpage" | "current webpage"
    ) && matches!(list, "favorites" | "favourites" | "bookmarks")
}

pub(super) fn symbol_name(query: &str) -> Option<&str> {
    if let Some(name) = query.trim().strip_prefix("symbol:") {
        return (!name.is_empty()
            && name.len() <= 96
            && name
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'.'))
        .then_some(name);
    }
    let label = super::visual_match::label_hint(query);
    let label = label.to_ascii_lowercase();
    // label_hint removes “tab” as a control suffix.
    if matches!(label.as_str(), "a new" | "add a new" | "add new")
        && query.trim_end().to_ascii_lowercase().ends_with(" tab")
    {
        return Some("plus");
    }
    // Internal group requests cannot be injected via a literal symbol ID.
    match window_subrole(&label) {
        Some("AXCloseButton") => return Some("@close"),
        Some("AXMinimizeButton") => return Some("@minimize"),
        _ => {}
    }
    Some(match label.as_str() {
        "最大化"
        | "最大化窗口"
        | "最大化当前窗口"
        | "maximize"
        | "maximize window"
        | "maximize this window"
        | "maximize the window" => "@maximize",
        "查找" | "搜索" | "搜索框" | "放大镜" | "search" | "find" | "magnifying glass"
        | "search bar" | "search box" | "search field" | "搜索栏" => "magnifyingglass",
        s if scoped_search(s) => "magnifyingglass",
        s if previous_view(s) => "chevron.left",
        "系统设置" | "系统偏好设置" | "system settings" | "windows settings" | "设置" | "齿轮"
        | "偏好设置" | "settings" | "preferences" | "gear" => "gearshape",
        "消息提醒" | "通知" | "铃铛" | "notifications" | "notification" | "bell" => "bell",
        "添加" | "新建" | "加号" | "add" | "new" | "plus" | "new tab" | "新标签页" => {
            "plus"
        }
        "关闭" | "叉号" | "close" => "xmark",
        "收藏" | "星标" | "favorite" | "favourite" | "star" => "star",
        s if favorite_page(s) => "star",
        "收藏此页" | "收藏当前页面" | "添加到收藏夹" | "add to favorites" | "add to favourites" => {
            "star"
        }
        "下载" | "下载页" | "下载页面" | "下载列表" | "downloads" | "download"
        | "download page" | "downloads page" => "arrow.down",
        "从云端下载" | "从云盘下载" | "download from cloud" | "download from icloud" => {
            "icloud.and.arrow.down"
        }
        "转发邮件" | "转发此邮件" | "转发消息" => "arrowshape.turn.up.right",
        "添加图片" | "插入图片" | "插入照片" | "添加照片" => "photo.on.rectangle",
        "调节音量" | "调整音量" | "设置音量" => "speaker.wave.2",
        "调整字号" | "字号" | "调整字体大小" | "字体大小" | "font size" | "text size" => {
            "textformat"
        }
        "暂停调试" | "暂停视频" | "暂停音乐" => "pause.fill",
        "结束进程" | "终止进程" | "停止进程" | "结束当前进程" => "xmark.octagon",
        "分享指南" | "分享网页" => "square.and.arrow.up",
        "主页" | "首页" | "home" | "home page" => "house",
        "书签" | "bookmark" | "bookmarks" => "bookmark",
        "返回"
        | "后退"
        | "back"
        | "go back"
        | "上一页"
        | "返回上一页"
        | "返回上一个文件夹"
        | "previous page" => "chevron.left",
        "前进" | "forward" | "go forward" | "下一页" | "next page" => "chevron.right",
        "播放" | "开始播放" | "play" | "start playback" | "运行快捷指令" => "play.fill",
        "上一首" | "上一曲" | "播放上一首" | "previous track" | "previous song" => {
            "backward.end.fill"
        }
        "下一首" | "下一曲" | "播放下一首" | "next track" | "next song" => {
            "forward.end.fill"
        }
        "添加账号" | "添加账户" | "添加设备" | "添加语言" | "添加输入法" | "添加快捷指令"
        | "添加项目" | "新增项目" | "新建标签页" => "plus",
        "添加收件人" | "添加联系人" => "plus.circle",
        "移除设备" | "移除账号" | "移除账户" | "移除输入法" | "移除项目" => {
            "@decrease"
        }
        "信息" | "详细信息" | "详情" | "info" | "details" | "information"
        | "detail information" => "info.circle",
        "锁定备忘录" | "锁定文档" => "lock",
        "删除邮件" | "删除文件" | "删除备忘录" => "trash",
        "暂停" | "暂停播放" | "pause" | "pause playback" => "pause.fill",
        "放大" | "zoom in" => "plus.magnifyingglass",
        "缩小" | "zoom out" => "minus.magnifyingglass",
        "无线网络" | "wi-fi" | "wifi" => "wifi",
        "音量" | "volume" => "speaker.wave.2",
        "静音" | "mute" => "speaker.slash",
        "解锁" | "unlock" => "lock.open",
        "删除" | "废纸篓" | "trash" | "delete" => "trash",
        "分享"
        | "共享"
        | "分享此页"
        | "分享当前页面"
        | "share"
        | "share this page"
        | "share the current page"
        | "share this file"
        | "share the file" => "square.and.arrow.up",
        "刷新" | "刷新页面" | "重新加载" | "refresh" | "reload" | "refresh the page"
        | "reload the page" | "refresh this page" | "reload this page" => "arrow.clockwise",
        "复制" | "copy" => "doc.on.doc",
        "个人资料" | "账户" | "profile" | "account" => "person.crop.circle",
        "编辑" | "edit" => "pencil",
        "锁定" | "lock" => "lock",
        "撤销" | "undo" => "arrow.uturn.backward",
        "重做" | "redo" => "arrow.uturn.forward",
        "相机" | "camera" => "camera",
        "帮助" | "help" => "questionmark.circle",
        "侧边栏" | "隐藏侧边栏" | "显示侧边栏" | "sidebar" | "toggle sidebar" => "sidebar.left",
        "打印" | "打印机" | "print" | "printer" => "printer",
        "发送" | "发送消息" | "send" => "paperplane",
        "文件夹" | "目录" | "folder" => "folder",
        "日历" | "calendar" => "calendar",
        "置顶" | "固定" | "pin" => "pin",
        "筛选" | "过滤" | "filter" => "line.3.horizontal.decrease.circle",
        "排序" | "sort" => "arrow.up.arrow.down",
        _ => return control_command(&label),
    })
}

/// Start AppKit's first symbol render while the driver captures the frame.
/// The only input to this speculative read is a validated system symbol ID.
#[cfg(target_os = "macos")]
pub(super) fn prime(name: &str) {
    use std::ffi::{c_char, CString};
    extern "C" {
        fn wise_symbol_prime(name: *const c_char);
    }
    let name = if name.starts_with('@') {
        "square"
    } else {
        name
    };
    static FIRST: std::sync::Once = std::sync::Once::new();
    FIRST.call_once(|| {
        let Ok(name) = CString::new(name) else { return };
        tokio::task::spawn_blocking(move || {
            // SAFETY: The synchronous helper borrows the string for this call.
            unsafe { wise_symbol_prime(name.as_ptr()) }
        });
    });
}

/// The same immutable frame serves all requested symbols. Keep CPU and
/// decoded memory bounded even when several agents submit simultaneous reads.
#[cfg(target_os = "macos")]
pub(super) async fn locate_frame(
    frame: std::sync::Arc<super::vision_ocr::FrameBuffer>,
    queries: &[&str],
) -> Vec<Option<Value>> {
    use std::ffi::{c_char, CString};
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    extern "C" {
        fn wise_symbol_points(
            data: *const u8,
            len: usize,
            width: i32,
            height: i32,
            names: *const *const c_char,
            count: usize,
            hits: *mut Hit,
        ) -> bool;
    }
    let width = frame.width;
    let height = frame.height;
    let mut result = vec![None; queries.len()];
    if queries.len() > 32
        || width == 0
        || height == 0
        || width > 16384
        || height > 16384
        || width.saturating_mul(height) > 16_000_000
        || frame.bytes.len() > 24 * 1024 * 1024
    {
        return result;
    }
    let mut names = Vec::new();
    let mut intern = |name| {
        names.iter().position(|n| *n == name).unwrap_or_else(|| {
            names.push(name);
            names.len() - 1
        })
    };
    let indices: Vec<_> = queries
        .iter()
        .enumerate()
        .filter_map(|(i, q)| {
            let name = symbol_name(q)?;
            let slot = intern(name);
            let variants = alternate_names(q, name);
            let alternate =
                [variants.first(), variants.get(1)].map(|v| v.copied().map(&mut intern));
            Some((i, slot, alternate))
        })
        .collect();
    if names.is_empty() || names.len() > 64 {
        return result;
    }
    let Ok(permit) = SLOTS.acquire().await else {
        return result;
    };
    let bytes = std::sync::Arc::clone(&frame.bytes);
    super::metrics()
        .frame_decodes_saved
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let strings: Vec<_> = names
        .iter()
        .map(|name| CString::new(*name).unwrap())
        .collect();
    let task = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let pointers: Vec<_> = strings.iter().map(|s| s.as_ptr()).collect();
        let mut hits = vec![Hit::default(); pointers.len()];
        // SAFETY: arrays have identical lengths, all strings and frame bytes
        // stay alive until the synchronous native scan releases the bitmap.
        let ok = unsafe {
            wise_symbol_points(
                bytes.as_ptr(),
                bytes.len(),
                width as i32,
                height as i32,
                pointers.as_ptr(),
                pointers.len(),
                hits.as_mut_ptr(),
            )
        };
        ok.then_some(hits)
    });
    if let Ok(Some(hits)) = task.await {
        for (i, slot, alternate) in indices {
            let mut hit = hits[slot];
            let mut name = names[slot];
            for index in alternate.into_iter().flatten() {
                let group = hits[index];
                // A unique transport strip explains the competing triangle
                // inside a skip button. Only strengthen the same play point.
                let corroborated = names[index] == "@play"
                    && group.score >= 0.74
                    && (hit.x - group.x).abs() < 4.0
                    && (hit.y - group.y).abs() < 4.0;
                let (merged, switched) = if corroborated {
                    (group, true)
                } else {
                    hit.with_alternate(group)
                };
                hit = merged;
                if switched {
                    name = names[index];
                }
            }
            result[i] = hit.candidate(name, width, height);
        }
    }
    result
}

#[cfg(target_os = "macos")]
#[allow(dead_code)]
pub(super) async fn locate(
    pixels: &str,
    width: u32,
    height: u32,
    queries: &[&str],
) -> Vec<Option<Value>> {
    if pixels.len() > 32 * 1024 * 1024 {
        return vec![None; queries.len()];
    }
    match super::vision_ocr::FrameBuffer::from_base64(pixels, width, height) {
        Ok(frame) => locate_frame(frame, queries).await,
        Err(_) => vec![None; queries.len()],
    }
}

#[cfg(not(target_os = "macos"))]
pub(super) async fn locate_frame(
    _: std::sync::Arc<super::vision_ocr::FrameBuffer>,
    queries: &[&str],
) -> Vec<Option<Value>> {
    vec![None; queries.len()]
}

#[cfg(not(target_os = "macos"))]
pub(super) async fn locate(_: &str, _: u32, _: u32, queries: &[&str]) -> Vec<Option<Value>> {
    vec![None; queries.len()]
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn symbols_are_literal_names_or_known_translations() {
        assert_eq!(symbol_name("点击「设置」图标"), Some("gearshape"));
        assert_eq!(
            symbol_name("Click the search icon"),
            Some("magnifyingglass")
        );
        assert_eq!(
            symbol_name("symbol:arrow.down.circle"),
            Some("arrow.down.circle")
        );
        for invalid in [
            "symbol:",
            "symbol:../../file",
            "symbol:a\0b",
            "do not close",
            "搜索结果",
        ] {
            assert!(symbol_name(invalid).is_none());
        }
    }
    #[test]
    fn navigation_and_search_require_a_single_intent() {
        for q in [
            "Click the “Back to the previous folder” button",
            "返回上一页",
            "go back to previous screen",
        ] {
            assert_eq!(symbol_name(q), Some("chevron.left"));
        }
        for q in [
            "Search in Notes",
            "点击搜索栏",
            "在文档中搜索",
            "Search for a project",
        ] {
            assert_eq!(symbol_name(q), Some("magnifyingglass"));
        }
        for q in [
            "feedback",
            "do not go back",
            "back to previous page and close",
            "search results",
            "search in files or settings",
            "search for notes then close",
            "在图库中搜索然后退出",
        ] {
            assert_eq!(symbol_name(q), None, "{q}");
        }
        assert_eq!(alternate_names("返回", "chevron.left"), &["arrow.left"]);
        assert!(alternate_names(" symbol:chevron.left", "chevron.left").is_empty());
    }

    #[test]
    fn toolbar_aliases_require_one_action_and_no_named_destination() {
        for (query, name) in [
            ("点击转发邮件按钮", "arrowshape.turn.up.right"),
            ("Forward this email", "arrowshape.turn.up.right"),
            ("Insert an image", "photo.on.rectangle"),
            ("调整字号", "textformat"),
            ("Add the current page to favourites", "star"),
            ("Open the downloads page", "arrow.down"),
            ("Change the volume", "speaker.wave.2"),
            ("暂停调试", "pause.fill"),
            ("Stop this process", "xmark.octagon"),
            ("Share this guide", "square.and.arrow.up"),
        ] {
            assert_eq!(symbol_name(query), Some(name), "{query}");
        }
        for query in [
            "不要转发邮件",
            "Forward this email to Bob",
            "Insert an image and save",
            "Add this page to the work folder",
            "Do not add this page to favorites",
            "Stop the database process",
            "Adjust volume in another app",
            "Share this guide to Alice",
            "download report from cloud",
            "symbol:@boldstar",
        ] {
            assert_eq!(symbol_name(query), None, "{query}");
        }
        assert!(alternate_names("symbol:star", "star").is_empty());
        assert_eq!(alternate_names("收藏", "star"), &["@boldstar"]);
        assert_eq!(alternate_names("字号", "textformat"), &["@latinformat"]);
        assert!(alternate_names("symbol:textformat", "textformat").is_empty());
    }

    #[test]
    fn multiple_variants_must_agree_on_a_unique_location() {
        let hit = Hit {
            x: 10.,
            y: 30.,
            score: 0.91,
            runner: 0.5,
        };
        let other = Hit {
            x: 12.,
            score: 0.94,
            ..hit
        };
        let (best, switched) = hit.with_alternate(other);
        assert!(switched && best.candidate("arrow.left", 90, 60).is_some());
        for ambiguity in [
            Hit { x: 40., ..hit },
            Hit {
                runner: 0.89,
                ..hit
            },
        ] {
            let (best, _) = other.with_alternate(ambiguity);
            assert!(best.candidate("chevron.left", 90, 60).is_none());
        }
    }

    #[test]
    fn ambiguous_weak_and_invalid_shape_matches_are_rejected() {
        let hit = Hit {
            x: 12.5,
            y: 20.5,
            score: 0.95,
            runner: 0.3,
        };
        assert_eq!(
            hit.candidate("star", 30, 30).unwrap()["requiresVerification"],
            true
        );
        for bad in [
            Hit { score: 0.5, ..hit },
            Hit {
                runner: 0.91,
                ..hit
            },
            Hit { x: 30.0, ..hit },
            Hit { y: f64::NAN, ..hit },
        ] {
            assert!(bad.candidate("star", 30, 30).is_none());
        }
    }

    #[test]
    fn typed_control_commands_reject_negation_names_and_chained_actions() {
        for (query, name) in [
            (
                "Click the button to play the previous song",
                "backward.end.fill",
            ),
            ("下一曲", "forward.end.fill"),
            ("添加设备", "plus"),
            ("Open a new tab", "plus"),
            ("add a server", "plus"),
            ("Add a new tab", "plus"),
            ("remove this account", "@decrease"),
            ("添加收件人", "plus.circle"),
            ("Lock this document", "lock"),
        ] {
            assert_eq!(symbol_name(query), Some(name), "{query}");
        }
        for query in [
            "do not add a device",
            "don't remove this account",
            "add an account and quit",
            "run backup.command",
            "remove everything",
            "delete my tax return",
            "分享文件然后退出",
            "不要移除账号",
            "symbol:@increase",
            "symbol:@next",
        ] {
            assert_eq!(symbol_name(query), None, "{query}");
        }
        assert!(alternate_names("symbol:play.fill", "play.fill").is_empty());
        assert!(alternate_names("symbol:plus", "plus").is_empty());
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn plus_minus_needs_one_aligned_pair_and_a_continuous_dash() {
        for case in [
            "horizontal",
            "vertical",
            "duplicate",
            "dotted",
            "absent",
            "shifted",
        ] {
            let frame = bitmap(|x, y| {
                let pair = |cy: i32| {
                    let dx = (x - 95).abs();
                    let dy = (y - cy).abs();
                    let plus = dx.max(dy) <= 10 && dx.min(dy) <= 1;
                    let (mx, my) = match case {
                        "vertical" => (95, cy + 50),
                        "shifted" => (145, cy + 14),
                        _ => (145, cy),
                    };
                    plus || (case != "absent"
                        && (x - mx).abs() <= 10
                        && (y - my).abs() <= 1
                        && (case != "dotted" || x % 3 == 0))
                };
                pair(50) || (case == "duplicate" && pair(145))
            });
            let hits = locate(&frame, 320, 200, &["移除设备", "zoom out", "放大"]).await;
            if !matches!(case, "horizontal" | "vertical") {
                assert!(hits.iter().all(Option::is_none), "{case}: {hits:?}");
                continue;
            }
            let (mx, my) = if case == "vertical" {
                (95, 100)
            } else {
                (145, 50)
            };
            for (point, (x, y)) in hits.iter().zip([(mx, my), (mx, my), (95, 50)]) {
                let point = point.as_ref().unwrap_or_else(|| panic!("{case}: {hits:?}"));
                assert_eq!(point["engine"], "control_group");
                assert_eq!(point["requiresVerification"], true);
                assert_eq!(point["x"], x);
                assert_eq!(point["y"], y);
            }
        }
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn restored_window_glyph_does_not_offer_maximize() {
        let frame = bitmap(|x, y| {
            let dash = (x - 50).abs() <= 9 && (y - 55).abs() <= 1;
            let front = (x - 128).abs().max((y - 57).abs());
            let back = (x - 132).abs().max((y - 53).abs());
            let restore = (7..=8).contains(&front) || (front > 8 && (7..=8).contains(&back));
            let (dx, dy) = ((x - 210).abs(), (y - 55).abs());
            dash || restore || (dx.max(dy) <= 9 && (dx - dy).abs() <= 1)
        });
        let hits = locate(&frame, 320, 200, &["最小化", "最大化", "关闭窗口"]).await;
        assert_eq!(
            hits[0].as_ref().map(|p| &p["x"]),
            Some(&json!(50)),
            "{hits:?}"
        );
        assert!(hits[1].is_none());
        assert_eq!(hits[2].as_ref().unwrap()["x"], 210);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn transport_requires_ordered_controls_and_even_spacing() {
        for case in ["aligned", "reversed", "uneven", "missing"] {
            let frame = bitmap(|x, y| {
                let dy = (y - 95).abs();
                let skip = |cx: i32, direction: i32| {
                    let dx = (x - cx) * direction * if case == "reversed" { -1 } else { 1 };
                    dy <= 10 && ((8..=10).contains(&dx) || (dx >= -10 && 2 * dx + 3 * dy <= 10))
                };
                skip(80, -1)
                    || skip(if case == "uneven" { 240 } else { 216 }, 1)
                    || (case != "missing" && x >= 138 && x <= 158 && 3 * (x - 138) + 5 * dy <= 60)
            });
            let hits = locate(&frame, 320, 200, &["上一首", "播放", "next track"]).await;
            if case == "aligned" {
                for (point, x) in hits.iter().zip([80, 148, 216]) {
                    let point = point.as_ref().unwrap_or_else(|| panic!("{hits:?}"));
                    assert_eq!(point["engine"], "control_group");
                    assert_eq!(point["x"], x);
                    assert_eq!(point["requiresVerification"], true);
                }
            } else {
                assert!(
                    !hits
                        .iter()
                        .flatten()
                        .any(|p| p["engine"] == "control_group"),
                    "{case}: {hits:?}"
                );
            }
        }
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn skip_bars_can_separate_from_triangles_without_creating_phantom_controls() {
        for half in [5, 9, 13, 15] {
            for duplicate in [false, true] {
                let step = 3 * (2 * half + 1);
                let frame = bitmap(|x, y| {
                    let dy = if duplicate {
                        (y - 50).abs().min((y - 150).abs())
                    } else {
                        (y - 50).abs()
                    };
                    let dx = x - 160;
                    let offset = dx.abs() - step;
                    let bar = offset >= half - half / 7;
                    let triangle = 2 * offset + 3 * dy <= half;
                    let skip = offset.abs() <= half && dy <= half && (bar || triangle);
                    let play = dx >= -half && 3 * dx + 5 * dy <= 3 * half;
                    // Invert one scale to exercise light strokes on a dark background.
                    (skip || play) ^ (half == 13)
                });
                let hits = locate(&frame, 320, 200, &["上一曲", "播放", "下一曲"]).await;
                if duplicate {
                    assert!(hits.iter().all(Option::is_none), "{half}: {hits:?}");
                } else {
                    for (point, x) in hits.iter().zip([160 - step, 160, 160 + step]) {
                        let point = point.as_ref().unwrap_or_else(|| panic!("{half}: {hits:?}"));
                        assert_eq!(point["x"], x);
                        assert_eq!(point["y"], 50);
                        assert_eq!(point["requiresVerification"], true);
                    }
                }
            }
        }
    }

    // Generate a 24-bit bottom-up BMP without screenshot fixtures, user
    // windows, or extra image dependencies. Width is a multiple of four.
    #[cfg(target_os = "macos")]
    fn bitmap(ink: impl Fn(i32, i32) -> bool) -> String {
        use base64::Engine;
        let (width, height) = (320i32, 200i32);
        let size = 54 + width * height * 3;
        let mut data = vec![0u8; size as usize];
        data[..2].copy_from_slice(b"BM");
        for (offset, value) in [(2, size), (10, 54), (14, 40), (18, width), (22, height)] {
            data[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
        }
        data[26] = 1;
        data[28] = 24;
        for y in 0..height {
            for x in 0..width {
                if !ink(x, y) {
                    let start = 54 + (3 * ((height - 1 - y) * width + x)) as usize;
                    data[start..start + 3].fill(255);
                }
            }
        }
        base64::engine::general_purpose::STANDARD.encode(data)
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn text_stems_and_adjacent_letters_are_not_pause_buttons() {
        for inverted in [false, true] {
            let frame = bitmap(|x, y| {
                let stem = (x - 90).abs() <= 3 && (40..60).contains(&y);
                let cap = (x - 90).abs() <= 9 && (40..43).contains(&y);
                let run = (90..112).contains(&y) && (50..85).contains(&x) && (x - 50) % 10 < 6;
                (stem || cap || run) ^ inverted
            });
            assert!(locate(&frame, 320, 200, &["暂停"]).await[0].is_none());
        }
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn gears_require_one_location_across_tooth_counts_and_themes() {
        for case in ["six", "eight", "both", "ring"] {
            let frame = bitmap(|x, y| {
                let gear = |cx: i32, n: f64, phase: f64| {
                    let u = (x - cx) as f64 / 16.;
                    let v = (y - 100) as f64 / 16.;
                    let r = u.hypot(v);
                    let t = ((u.atan2(v) - phase) * n).cos();
                    let rim = if t > 0.1 { 0.91 } else { 0.65 };
                    let end = (r - rim).abs() < 0.085;
                    let edge = t.abs() < 0.30 && (0.59..0.98).contains(&r);
                    end || edge || (r - 0.30).abs() < 0.075
                };
                match case {
                    "six" => gear(90, 6., 0.),
                    "eight" => !gear(210, 8., std::f64::consts::PI / 8.),
                    "both" => gear(90, 6., 0.) || gear(210, 8., std::f64::consts::PI / 8.),
                    _ => ((x - 90) as f64).hypot((y - 100) as f64).round() == 15.,
                }
            });
            let hits = locate(&frame, 320, 200, &["系统设置", "Open settings"]).await;
            assert_eq!(hits[0], hits[1]);
            if matches!(case, "six" | "eight") {
                let hit = hits[0].as_ref().unwrap_or_else(|| panic!("{case}"));
                assert_eq!(hit["x"], if case == "six" { 90 } else { 210 });
                assert_eq!(hit["symbol"], "gearshape");
            } else {
                assert!(hits[0].is_none(), "{case} {hits:?}");
            }
        }
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn detached_pause_strokes_must_match_in_scale_alignment_and_position() {
        for scale in [1, 2, 3] {
            for case in [
                "single",
                "dark",
                "duplicate",
                "staggered",
                "missing",
                "apart",
            ] {
                let frame = bitmap(|x, y| {
                    let bars = |cx: i32| {
                        let dy = y - 100;
                        let dx = x - cx;
                        let left = (-8 * scale..-2 * scale).contains(&dx)
                            && (-11 * scale..11 * scale).contains(&dy);
                        let shift = if case == "staggered" { 8 * scale } else { 0 };
                        let offset = if case == "apart" { 15 * scale } else { 0 };
                        let right = (2 * scale..8 * scale).contains(&(dx - offset))
                            && (-11 * scale..11 * scale).contains(&(dy - shift));
                        left || (case != "missing" && right)
                    };
                    (bars(90) || (case == "duplicate" && bars(230))) ^ (case == "dark")
                });
                let result = locate(&frame, 320, 200, &["pause the debugger", "暂停"]).await;
                assert_eq!(result[0], result[1]);
                if matches!(case, "single" | "dark") {
                    let hit = result[0]
                        .as_ref()
                        .unwrap_or_else(|| panic!("{scale} {case}"));
                    assert_eq!(
                        (hit["x"].as_u64(), hit["y"].as_u64()),
                        (Some(90), Some(100))
                    );
                    assert_eq!(hit["requiresVerification"], true);
                } else {
                    assert!(result[0].is_none(), "{scale} {case}: {result:?}");
                }
            }
        }
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn dense_texture_before_symbols_does_not_hide_hits_or_duplicates() {
        for duplicate in [false, true] {
            let frame = bitmap(|x, y| {
                // Adjacent edges cover over 30,000 connected pixels.
                let plus = |cx: i32| {
                    let (dx, dy) = ((x - cx).abs(), (y - 150).abs());
                    dx.max(dy) <= 12 && dx.min(dy) <= 1
                };
                (y < 100 && x % 4 < 2) || plus(100) || (duplicate && plus(220))
            });
            let hits = locate(&frame, 320, 200, &["symbol:plus", "加号"]).await;
            assert_eq!(hits[0], hits[1]);
            if duplicate {
                assert!(hits[0].is_none());
            } else {
                let point = hits[0].as_ref().unwrap();
                assert_eq!((&point["x"], &point["y"]), (&json!(100), &json!(150)));
            }
        }
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn window_controls_require_one_complete_aligned_strip() {
        let queries = ["最小化窗口", "maximize this window", "关闭当前窗口"];
        assert_eq!(symbol_name("symbol:@close"), None);
        assert_eq!(symbol_name("close"), Some("xmark"));
        assert_eq!(symbol_name("minimize the panel"), None);
        for case in [
            "complete",
            "duplicate",
            "missing square",
            "missing cross",
            "off axis",
            "dots",
        ] {
            let frame = bitmap(|x, y| {
                let dy = if case == "duplicate" {
                    (y - 45).abs().min((y - 145).abs())
                } else {
                    (y - 45).abs()
                };
                let dash = (x - 110).abs() <= 5 && dy == 0 && (case != "dots" || x % 2 == 0);
                let square = (x - 155).abs().max(dy) == 5 && case != "missing square";
                let cx = (x - 200).abs();
                let cy = if case == "off axis" {
                    (y - 55).abs()
                } else {
                    dy
                };
                let cross = cx == cy && cx <= 5 && case != "missing cross";
                dash || square || cross
            });
            let result = locate(&frame, 320, 200, &queries).await;
            if case != "complete" {
                assert!(result.iter().all(Option::is_none), "{case}: {result:?}");
                continue;
            }
            for (i, candidate) in result.iter().enumerate() {
                let point = candidate.as_ref().unwrap();
                assert_eq!(point["engine"], "window_controls");
                assert_eq!(point["requiresVerification"], true);
                assert_eq!(point["x"], 110 + 45 * i);
                assert_eq!(point["y"], 45);
            }
        }
    }
}
