//! The web interface's look (web/src/app.css, docs/ux.md §2), copied
//! value by value. Each token names the CSS variable it copies, and a test
//! reads app.css and fails when one differs, so a change to the web's look
//! is followed here.

use egui::{Color32, FontData, FontDefinitions, FontFamily, FontId, TextStyle};

/// One palette: (CSS variable, value) pairs in app.css's order.
pub type Tokens = [(&'static str, &'static str); 17];

pub const LIGHT: Tokens = [
    ("--bg", "#f7f8f8"),
    ("--panel", "#ffffff"),
    ("--side", "#f0f2f2"),
    ("--fg", "#1d2626"),
    ("--muted", "#5d6969"),
    ("--line", "#dfe5e5"),
    ("--edge", "#889494"),
    ("--tool", "#f3f5f5"),
    ("--danger", "#a8322d"),
    ("--ok", "#26704a"),
    ("--warn", "#9a6a0a"),
    ("--info", "#2b6cb0"),
    ("--hl-kw", "#7a3e9d"),
    ("--hl-str", "#2f6b2f"),
    ("--hl-com", "#5d6969"),
    ("--hl-num", "#9a5b12"),
    ("--hl-fn", "#2b6cb0"),
];

pub const DARK: Tokens = [
    ("--bg", "#141818"),
    ("--panel", "#1a1f1f"),
    ("--side", "#171c1c"),
    ("--fg", "#e3eaea"),
    ("--muted", "#9aa8a8"),
    ("--line", "#2a3333"),
    ("--edge", "#607070"),
    ("--tool", "#1e2424"),
    ("--danger", "#f08a80"),
    ("--ok", "#7fc79a"),
    ("--warn", "#e3b45b"),
    ("--info", "#7fb3f0"),
    ("--hl-kw", "#c9a0ef"),
    ("--hl-str", "#9fd18b"),
    ("--hl-com", "#9aa8a8"),
    ("--hl-num", "#e3a95b"),
    ("--hl-fn", "#7fb3f0"),
];

/// `--user-accent`'s default; the client has no profile to set another.
pub const USER_ACCENT: (&str, &str) = ("--user-accent", "#1f6f78");
/// `--accent-fg` in light and dark.
pub const ACCENT_FG: [(&str, &str); 2] = [("--accent-fg", "#ffffff"), ("--accent-fg", "#0f1414")];
/// `--radius` (cards), and the 8 px of buttons and fields.
pub const RADIUS: (&str, f32) = ("--radius", 12.0);
pub const CONTROL_RADIUS: f32 = 8.0;
/// `--tap`: the height of a button or field.
pub const TAP: (&str, f32) = ("--tap", 36.0);

/// The type scale of docs/ux.md §2.
pub const TITLE: f32 = 22.0;
pub const CHAT: f32 = 15.0;
pub const BODY: f32 = 14.0;
pub const META: f32 = 13.0;
pub const CAPTION: f32 = 12.0;
pub const EYEBROW: f32 = 11.0;

/// The palette in use, with the mixed colours app.css computes.
#[derive(Clone, Copy, Debug)]
pub struct Palette {
    pub bg: Color32,
    pub panel: Color32,
    pub side: Color32,
    pub fg: Color32,
    pub muted: Color32,
    pub line: Color32,
    pub edge: Color32,
    pub tool: Color32,
    pub danger: Color32,
    pub ok: Color32,
    pub warn: Color32,
    pub info: Color32,
    pub hl: [Color32; 5],
    pub accent: Color32,
    pub accent_fg: Color32,
    pub hover: Color32,
    pub selected: Color32,
    pub user_block: Color32,
    pub dark: bool,
}

pub fn hex(s: &str) -> Color32 {
    let v = u32::from_str_radix(s.trim_start_matches('#'), 16).unwrap_or(0);
    Color32::from_rgb((v >> 16) as u8, (v >> 8) as u8, v as u8)
}

fn to_lin(c: u8) -> f32 {
    let c = c as f32 / 255.0;
    if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
}

fn from_lin(c: f32) -> u8 {
    let c = if c <= 0.003_130_8 { c * 12.92 } else { 1.055 * c.powf(1.0 / 2.4) - 0.055 };
    (c.clamp(0.0, 1.0) * 255.0).round() as u8
}

fn oklab(c: Color32) -> [f32; 3] {
    let (r, g, b) = (to_lin(c.r()), to_lin(c.g()), to_lin(c.b()));
    let l = (0.412_221_46 * r + 0.536_332_55 * g + 0.051_445_995 * b).cbrt();
    let m = (0.211_903_5 * r + 0.680_699_5 * g + 0.107_396_96 * b).cbrt();
    let s = (0.088_302_46 * r + 0.281_718_85 * g + 0.629_978_7 * b).cbrt();
    [
        0.210_454_26 * l + 0.793_617_8 * m - 0.004_072_047 * s,
        1.977_998_5 * l - 2.428_592_2 * m + 0.450_593_7 * s,
        0.025_904_037 * l + 0.782_771_77 * m - 0.808_675_77 * s,
    ]
}

fn from_oklab([l, a, b]: [f32; 3]) -> Color32 {
    let l_ = (l + 0.396_337_78 * a + 0.215_803_76 * b).powi(3);
    let m_ = (l - 0.105_561_346 * a - 0.063_854_17 * b).powi(3);
    let s_ = (l - 0.089_484_18 * a - 1.291_485_5 * b).powi(3);
    Color32::from_rgb(
        from_lin(4.076_741_7 * l_ - 3.307_711_6 * m_ + 0.230_969_94 * s_),
        from_lin(-1.268_438 * l_ + 2.609_757_4 * m_ - 0.341_319_38 * s_),
        from_lin(-0.004_196_086_3 * l_ - 0.703_418_6 * m_ + 1.707_614_7 * s_),
    )
}

/// CSS `color-mix(in oklab, a p, b)`.
pub fn mix(a: Color32, p: f32, b: Color32) -> Color32 {
    let (x, y) = (oklab(a), oklab(b));
    from_oklab([0, 1, 2].map(|i| x[i] * p + y[i] * (1.0 - p)))
}

impl Palette {
    pub fn new(dark: bool) -> Self {
        let t = if dark { DARK } else { LIGHT };
        let c = |i: usize| hex(t[i].1);
        let user = hex(USER_ACCENT.1);
        let accent = if dark { mix(user, 0.55, Color32::WHITE) } else { user };
        let panel = c(1);
        Self {
            bg: c(0),
            panel,
            side: c(2),
            fg: c(3),
            muted: c(4),
            line: c(5),
            edge: c(6),
            tool: c(7),
            danger: c(8),
            ok: c(9),
            warn: c(10),
            info: c(11),
            hl: [c(12), c(13), c(14), c(15), c(16)],
            accent,
            accent_fg: hex(ACCENT_FG[usize::from(dark)].1),
            hover: mix(c(3), 0.07, panel),
            selected: mix(accent, 0.14, panel),
            user_block: mix(accent, 0.07, panel),
            dark,
        }
    }
}

pub fn palette(ctx: &egui::Context) -> Palette {
    Palette::new(ctx.global_style().visuals.dark_mode)
}

/// IBM Plex Sans (400 and 600) and Mono, built into the binary
/// (assets/fonts/OFL.txt). No system fonts are read.
pub fn fonts() -> FontDefinitions {
    let mut f = FontDefinitions::empty();
    let add = |f: &mut FontDefinitions, name: &str, bytes: &'static [u8]| {
        f.font_data.insert(name.into(), std::sync::Arc::new(FontData::from_static(bytes)));
    };
    add(&mut f, "sans", PLEX_SANS);
    add(&mut f, "sans-semibold", PLEX_SANS_SEMIBOLD);
    add(&mut f, "mono", PLEX_MONO);
    let mut tail: Vec<String> = Vec::new();
    // Plex has no Chinese, Japanese or Korean: as a browser does, the
    // system's CJK font draws those characters.
    if let Some(bytes) = cjk_font() {
        let data = FontData::from_owned(bytes.to_vec());
        f.font_data.insert("cjk".into(), std::sync::Arc::new(data));
        tail.push("cjk".into());
    }
    let family = |first: &[&str]| first.iter().map(|s| s.to_string()).chain(tail.iter().cloned()).collect::<Vec<_>>();
    f.families.insert(FontFamily::Proportional, family(&["sans", "mono"]));
    f.families.insert(FontFamily::Monospace, family(&["mono", "sans"]));
    f.families.insert(FontFamily::Name("semibold".into()), family(&["sans-semibold", "sans"]));
    f
}

pub const PLEX_SANS: &[u8] = include_bytes!("../assets/fonts/IBMPlexSans-Regular.ttf");
pub const PLEX_SANS_SEMIBOLD: &[u8] = include_bytes!("../assets/fonts/IBMPlexSans-SemiBold.ttf");
pub const PLEX_MONO: &[u8] = include_bytes!("../assets/fonts/IBMPlexMono-Regular.ttf");

/// The system's CJK font, read once (the PDF viewer uses it too).
pub fn cjk_font() -> Option<std::sync::Arc<Vec<u8>>> {
    static FONT: std::sync::OnceLock<Option<std::sync::Arc<Vec<u8>>>> = std::sync::OnceLock::new();
    FONT.get_or_init(|| find_cjk_font().map(std::sync::Arc::new)).clone()
}

/// The first CJK font file found, by file name, in this order.
fn find_cjk_font() -> Option<Vec<u8>> {
    const WANT: [&str; 7] =
        ["NotoSansCJK-Regular", "NotoSansCJK", "SourceHanSans", "NotoSansJP", "NotoSansSC", "wqy-microhei", "unifont_jp"];
    // Only system folders: the app may read nothing else outside its own.
    let roots =
        [std::path::PathBuf::from("/usr/share/fonts"), "/run/current-system/sw/share/X11/fonts".into(), "/usr/local/share/fonts".into()];
    let mut found: Vec<std::path::PathBuf> = Vec::new();
    fn walk(dir: &std::path::Path, depth: u8, out: &mut Vec<std::path::PathBuf>) {
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() && depth < 6 {
                walk(&p, depth + 1, out);
            } else if matches!(p.extension().and_then(|e| e.to_str()), Some("ttf" | "otf" | "ttc")) {
                out.push(p);
            }
        }
    }
    for r in &roots {
        walk(r, 0, &mut found);
    }
    let name = |p: &std::path::Path| p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let pick = WANT.iter().find_map(|w| found.iter().find(|p| name(p).starts_with(w)))?;
    std::fs::read(pick).ok()
}

pub fn semibold(size: f32) -> FontId {
    FontId::new(size, FontFamily::Name("semibold".into()))
}

/// The egui style for a palette.
pub fn style(p: &Palette, base: &egui::Style) -> egui::Style {
    let mut s = base.clone();
    s.text_styles = [
        (TextStyle::Heading, FontId::proportional(TITLE)),
        (TextStyle::Body, FontId::proportional(BODY)),
        (TextStyle::Button, FontId::proportional(BODY)),
        (TextStyle::Small, FontId::proportional(CAPTION)),
        (TextStyle::Monospace, FontId::monospace(META)),
    ]
    .into();
    s.spacing.item_spacing = egui::vec2(8.0, 8.0);
    s.spacing.button_padding = egui::vec2(12.0, 6.0);
    s.spacing.interact_size.y = TAP.1;
    let v = &mut s.visuals;
    v.dark_mode = p.dark;
    v.override_text_color = Some(p.fg);
    v.panel_fill = p.bg;
    v.window_fill = p.panel;
    v.window_stroke = egui::Stroke::new(1.0, p.line);
    v.window_corner_radius = egui::CornerRadius::same(RADIUS.1 as u8);
    v.extreme_bg_color = p.bg;
    v.faint_bg_color = p.tool;
    v.hyperlink_color = p.accent;
    v.selection.bg_fill = p.selected;
    v.selection.stroke = egui::Stroke::new(1.0, p.accent);
    v.error_fg_color = p.danger;
    v.warn_fg_color = p.warn;
    let r = egui::CornerRadius::same(CONTROL_RADIUS as u8);
    // Secondary actions are borderless (docs/ux.md §3); fields have a 3:1 edge.
    for (w, fill, stroke) in [
        // egui's own frames (selects, checkboxes) take the field edge;
        // buttons drawn here set no stroke of their own.
        (&mut v.widgets.inactive, Color32::TRANSPARENT, p.edge),
        (&mut v.widgets.hovered, p.hover, p.edge),
        (&mut v.widgets.active, p.selected, p.edge),
        (&mut v.widgets.open, p.selected, p.edge),
    ] {
        w.bg_fill = fill;
        w.weak_bg_fill = fill;
        w.bg_stroke = egui::Stroke::new(1.0, stroke);
        w.corner_radius = r;
        w.fg_stroke = egui::Stroke::new(1.0, p.fg);
        w.expansion = 0.0;
    }
    v.widgets.noninteractive.bg_stroke = egui::Stroke::new(1.0, p.line);
    v.widgets.noninteractive.fg_stroke = egui::Stroke::new(1.0, p.fg);
    v.widgets.noninteractive.corner_radius = r;
    v.text_edit_bg_color = Some(p.bg);
    s
}

/// Sets fonts and both palettes; the system's light or dark choice picks one.
pub fn install(ctx: &egui::Context) {
    ctx.set_fonts(fonts());
    // As a browser: light unless the system asks for dark.
    ctx.options_mut(|o| o.fallback_theme = egui::Theme::Light);
    for (theme, dark) in [(egui::Theme::Light, false), (egui::Theme::Dark, true)] {
        let base = ctx.style_of(theme);
        ctx.set_style_of(theme, style(&Palette::new(dark), &base));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The variables of the first CSS block that `selector` opens.
    fn block(css: &str, selector: &str) -> Vec<(String, String)> {
        let at = css.find(selector).unwrap_or_else(|| panic!("{selector} not in app.css"));
        let open = at + css[at..].find('{').unwrap() + 1;
        let close = open + css[open..].find('}').unwrap();
        css[open..close]
            .split(';')
            .filter_map(|d| d.split_once(':'))
            .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
            .filter(|(k, _)| k.starts_with("--"))
            .collect()
    }

    fn get<'a>(vars: &'a [(String, String)], name: &str) -> &'a str {
        &vars.iter().find(|(k, _)| k == name).unwrap_or_else(|| panic!("{name} not in app.css")).1
    }

    #[test]
    fn tokens_match_the_web() {
        let css = include_str!("../../web/src/app.css");
        let light = block(css, ":root {");
        let dark = block(css, ":root[data-theme=\"dark\"]");
        for (name, value) in LIGHT {
            assert_eq!(get(&light, name), value, "light {name}");
        }
        for (name, value) in DARK {
            assert_eq!(get(&dark, name), value, "dark {name}");
        }
        assert_eq!(get(&light, USER_ACCENT.0), USER_ACCENT.1);
        assert_eq!(get(&light, ACCENT_FG[0].0), ACCENT_FG[0].1);
        assert_eq!(get(&dark, ACCENT_FG[1].0), ACCENT_FG[1].1);
        assert_eq!(get(&light, RADIUS.0), format!("{}px", RADIUS.1));
        assert_eq!(get(&light, TAP.0), format!("{}px", TAP.1));
        // The mixes this file computes are the ones app.css writes.
        assert_eq!(get(&dark, "--accent"), "color-mix(in oklab, var(--user-accent) 55%, white)");
        assert_eq!(get(&light, "--hover"), "color-mix(in oklab, var(--fg) 7%, var(--panel))");
        assert_eq!(get(&light, "--selected"), "color-mix(in oklab, var(--accent) 14%, var(--panel))");
        assert_eq!(get(&light, "--user-block"), "color-mix(in oklab, var(--accent) 7%, var(--panel))");
    }

    #[test]
    fn oklab_round_trips() {
        for c in ["#1f6f78", "#ffffff", "#000000", "#a8322d"] {
            assert_eq!(mix(hex(c), 1.0, Color32::BLACK), hex(c), "{c}");
        }
    }
}
