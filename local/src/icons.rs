//! The web's one icon set (web/src/icons.tsx, docs/ux.md §2): 16 px line
//! icons drawn from the same SVG paths on a 24-unit grid, stroke 1.75
//! (3 for `more`), round caps and joins. A test checks every path here
//! against icons.tsx.

use egui::{Color32, Rect, Response, Sense, Ui, vec2};

pub const PATHS: &[(&str, &str)] = &[
    ("plus", "M12 5v14M5 12h14"),
    ("search", "M20 20l-3.5-3.5M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0z"),
    ("folder", "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"),
    ("file", "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5zM14 3v5h5"),
    ("image", "M5 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM3 16l5-5 4 4 3-3 6 6M16 9h.01"),
    ("right", "M9 6l6 6-6 6"),
    ("down", "M6 9l6 6 6-6"),
    ("back", "M15 6l-6 6 6 6"),
    (
        "gear",
        "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z",
    ),
    ("more", "M5 12h.01M12 12h.01M19 12h.01"),
    ("close", "M6 6l12 12M18 6L6 18"),
    ("expand", "M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7"),
    ("collapse", "M4 14h6v6M4 20l6-6M20 10h-6V4M20 4l-6 6"),
    ("check", "M5 12l5 5L20 7"),
    ("edit", "M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"),
    ("trash", "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"),
    ("up", "M12 19V5M5 12l7-7 7 7"),
    ("stop", "M7 7h10v10H7z"),
    ("play", "M8 5v14l11-7z"),
    ("speaker", "M4 9v6h4l5 4V5L8 9H4zM16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"),
    ("panel", "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM15 4v16"),
    ("lock", "M6 11h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1zM8 11V7a4 4 0 0 1 8 0v4"),
    ("download", "M12 4v11M7 10l5 5 5-5M5 20h14"),
    (
        "copy",
        "M9 9h10a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1",
    ),
    ("refresh", "M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5"),
    ("translate", "M4 5h9M8.5 3v2M6 5c.7 3.5 3 6.3 6.5 7.5M11 5c-.7 3.5-3 6.3-6.5 7.5M13 21l4-10 4 10M14.6 17h4.8"),
    ("terminal", "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM7 9l3 3-3 3M12 15h5"),
    ("pause", "M8 5v14M16 5v14"),
    ("mute", "M4 9v6h4l5 4V5L8 9H4zM16 9.5l5 5M21 9.5l-5 5"),
];

/// The path's subpaths as polylines on the 24-unit grid; `true` marks a
/// closed one.
pub fn path(name: &str) -> &'static str {
    PATHS.iter().find(|(n, _)| *n == name).map(|(_, d)| *d).unwrap_or_else(|| panic!("no icon {name}"))
}

/// The icon as the web draws it: its path in a 24 px viewBox, stroked
/// 1.75 (3 for "more") with round caps and joins, in white for tinting.
fn svg(name: &str) -> egui::load::Bytes {
    type Cache = std::sync::Mutex<std::collections::HashMap<&'static str, std::sync::Arc<[u8]>>>;
    static CACHE: std::sync::OnceLock<Cache> = std::sync::OnceLock::new();
    let key = PATHS.iter().find(|(n, _)| *n == name).map(|(n, _)| *n).unwrap_or_else(|| panic!("no icon {name}"));
    let mut cache = CACHE.get_or_init(Default::default).lock().unwrap_or_else(|p| p.into_inner());
    let bytes = cache.entry(key).or_insert_with(|| {
        let width = if name == "more" { 3.0 } else { 1.75 };
        format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="#fff" stroke-width="{width}" stroke-linecap="round" stroke-linejoin="round"><path d="{}"/></svg>"##,
            path(name)
        )
        .into_bytes()
        .into()
    });
    egui::load::Bytes::Shared(bytes.clone())
}

/// Paints icon `name` into `rect` (normally 16 px square).
pub fn paint(ui: &Ui, rect: Rect, name: &str, color: Color32) {
    egui::Image::from_bytes(format!("bytes://icon/{name}.svg"), svg(name)).tint(color).paint_at(ui, rect);
}

/// A 16 px icon as a widget.
pub fn icon(ui: &mut Ui, name: &str, color: Color32) -> Response {
    let (rect, resp) = ui.allocate_exact_size(vec2(16.0, 16.0), Sense::hover());
    paint(ui, rect, name, color);
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_match_the_web() {
        let tsx = include_str!("../../web/src/icons.tsx");
        for (name, d) in PATHS {
            let key = if name.contains('-') { format!("\"{name}\": ") } else { format!("{name}: ") };
            let line = tsx.lines().find(|l| l.trim_start().starts_with(&key)).unwrap_or_else(|| panic!("{name} not in icons.tsx"));
            assert!(line.contains(&format!("\"{d}\"")), "{name} differs from icons.tsx");
        }
    }
}
