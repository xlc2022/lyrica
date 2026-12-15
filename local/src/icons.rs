//! The web's one icon set (web/src/icons.tsx, docs/ux.md §2): 16 px line
//! icons drawn from the same SVG paths on a 24-unit grid, stroke 1.75
//! (3 for `more`), round caps and joins. A test checks every path here
//! against icons.tsx.

use egui::{Color32, Pos2, Rect, Response, Sense, Stroke, Ui, Vec2, pos2, vec2};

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
pub fn polylines(d: &str) -> Vec<(Vec<Pos2>, bool)> {
    let mut out: Vec<(Vec<Pos2>, bool)> = Vec::new();
    let toks = tokens(d);
    let mut i = 0;
    let mut cur = pos2(0.0, 0.0);
    let mut start = cur;
    let mut cmd = 'M';
    let num = |i: &mut usize| -> f32 {
        let v = match toks.get(*i) {
            Some(Tok::Num(n)) => *n,
            _ => 0.0,
        };
        *i += 1;
        v
    };
    while i < toks.len() {
        if let Tok::Cmd(c) = toks[i] {
            cmd = c;
            i += 1;
            if c == 'Z' || c == 'z' {
                if let Some(last) = out.last_mut() {
                    last.1 = true;
                }
                cur = start;
                continue;
            }
        }
        let rel = cmd.is_ascii_lowercase();
        let base = if rel { cur.to_vec2() } else { Vec2::ZERO };
        match cmd.to_ascii_uppercase() {
            'M' => {
                let p = pos2(num(&mut i), num(&mut i)) + base;
                out.push((vec![p], false));
                cur = p;
                start = p;
                // Further pairs after a move are lines.
                cmd = if rel { 'l' } else { 'L' };
                continue;
            }
            'L' => cur = pos2(num(&mut i), num(&mut i)) + base,
            'H' => cur.x = num(&mut i) + if rel { cur.x } else { 0.0 },
            'V' => cur.y = num(&mut i) + if rel { cur.y } else { 0.0 },
            'C' => {
                let c1 = pos2(num(&mut i), num(&mut i)) + base;
                let c2 = pos2(num(&mut i), num(&mut i)) + base;
                let end = pos2(num(&mut i), num(&mut i)) + base;
                let p0 = cur;
                let line = &mut out.last_mut().expect("a path starts with M").0;
                for k in 1..=12 {
                    let t = k as f32 / 12.0;
                    let u = 1.0 - t;
                    line.push(pos2(
                        u * u * u * p0.x + 3.0 * u * u * t * c1.x + 3.0 * u * t * t * c2.x + t * t * t * end.x,
                        u * u * u * p0.y + 3.0 * u * u * t * c1.y + 3.0 * u * t * t * c2.y + t * t * t * end.y,
                    ));
                }
                cur = end;
                continue;
            }
            'A' => {
                let (rx, ry, rot) = (num(&mut i), num(&mut i), num(&mut i));
                let (large, sweep) = (num(&mut i) != 0.0, num(&mut i) != 0.0);
                let end = pos2(num(&mut i), num(&mut i)) + base;
                let pts = arc(cur, rx, ry, rot, large, sweep, end);
                out.last_mut().expect("a path starts with M").0.extend(pts);
                cur = end;
                continue;
            }
            _ => {
                i += 1;
                continue;
            }
        }
        out.last_mut().expect("a path starts with M").0.push(cur);
    }
    out
}

#[derive(Debug, PartialEq)]
enum Tok {
    Cmd(char),
    Num(f32),
}

fn tokens(d: &str) -> Vec<Tok> {
    let b = d.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let c = b[i] as char;
        if c.is_ascii_alphabetic() {
            out.push(Tok::Cmd(c));
            i += 1;
        } else if c == '-' || c == '.' || c.is_ascii_digit() {
            let s = i;
            i += 1;
            let mut dot = c == '.';
            while i < b.len() {
                let x = b[i] as char;
                if x.is_ascii_digit() || (x == '.' && !dot) {
                    dot |= x == '.';
                    i += 1;
                } else {
                    break;
                }
            }
            out.push(Tok::Num(d[s..i].parse().unwrap_or(0.0)));
        } else {
            i += 1;
        }
    }
    out
}

/// An SVG elliptical arc as points (SVG 1.1, F.6.5).
fn arc(p1: Pos2, mut rx: f32, mut ry: f32, rot_deg: f32, large: bool, sweep: bool, p2: Pos2) -> Vec<Pos2> {
    if rx == 0.0 || ry == 0.0 || p1 == p2 {
        return vec![p2];
    }
    let (rx_abs, ry_abs) = (rx.abs(), ry.abs());
    rx = rx_abs;
    ry = ry_abs;
    let phi = rot_deg.to_radians();
    let (sin, cos) = phi.sin_cos();
    let dx = (p1.x - p2.x) / 2.0;
    let dy = (p1.y - p2.y) / 2.0;
    let x1 = cos * dx + sin * dy;
    let y1 = -sin * dx + cos * dy;
    let lambda = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
    if lambda > 1.0 {
        rx *= lambda.sqrt();
        ry *= lambda.sqrt();
    }
    let num = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1;
    let den = rx * rx * y1 * y1 + ry * ry * x1 * x1;
    let mut co = (num / den).max(0.0).sqrt();
    if large == sweep {
        co = -co;
    }
    let cx1 = co * rx * y1 / ry;
    let cy1 = -co * ry * x1 / rx;
    let cx = cos * cx1 - sin * cy1 + (p1.x + p2.x) / 2.0;
    let cy = sin * cx1 + cos * cy1 + (p1.y + p2.y) / 2.0;
    let angle = |ux: f32, uy: f32, vx: f32, vy: f32| {
        let a = (ux * vx + uy * vy) / ((ux * ux + uy * uy).sqrt() * (vx * vx + vy * vy).sqrt());
        let s = if ux * vy - uy * vx < 0.0 { -1.0 } else { 1.0 };
        s * a.clamp(-1.0, 1.0).acos()
    };
    let t1 = angle(1.0, 0.0, (x1 - cx1) / rx, (y1 - cy1) / ry);
    let mut dt = angle((x1 - cx1) / rx, (y1 - cy1) / ry, (-x1 - cx1) / rx, (-y1 - cy1) / ry);
    let tau = std::f32::consts::TAU;
    if !sweep && dt > 0.0 {
        dt -= tau;
    } else if sweep && dt < 0.0 {
        dt += tau;
    }
    let n = ((dt.abs() / tau) * 32.0).ceil().max(2.0) as usize;
    (1..=n)
        .map(|k| {
            let t = t1 + dt * k as f32 / n as f32;
            let (st, ct) = t.sin_cos();
            pos2(cx + rx * ct * cos - ry * st * sin, cy + rx * ct * sin + ry * st * cos)
        })
        .collect()
}

pub fn path(name: &str) -> &'static str {
    PATHS.iter().find(|(n, _)| *n == name).map(|(_, d)| *d).unwrap_or_else(|| panic!("no icon {name}"))
}

/// Paints icon `name` into `rect` (normally 16 px square).
pub fn paint(ui: &Ui, rect: Rect, name: &str, color: Color32) {
    let scale = rect.width() / 24.0;
    let width = if name == "more" { 3.0 } else { 1.75 } * scale;
    let painter = ui.painter();
    let map = |p: Pos2| rect.min + p.to_vec2() * scale;
    for (pts, closed) in polylines(path(name)) {
        // Points that nearly coincide add nothing but work.
        let mut pts: Vec<Pos2> = pts.into_iter().map(map).collect();
        pts.dedup_by(|b, a| a.distance(*b) < 0.05);
        if closed && pts.len() > 2 && pts[0].distance(pts[pts.len() - 1]) < 0.05 {
            pts.pop();
        }
        // Round caps and joins, as the web's stroke-linecap/linejoin.
        for p in &pts {
            painter.circle_filled(*p, width / 2.0, color);
        }
        // Each segment on its own, joined by the circles above: a polyline
        // would mitre, and a path that turns back on itself (the copy
        // icon's corner) mitres into a long spike.
        let stroke = Stroke::new(width, color);
        for pair in pts.windows(2) {
            painter.line_segment([pair[0], pair[1]], stroke);
        }
        if closed && pts.len() > 2 {
            painter.line_segment([pts[pts.len() - 1], pts[0]], stroke);
        }
    }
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

    #[test]
    fn paths_parse_onto_the_grid() {
        for (name, d) in PATHS {
            for (pts, _) in polylines(d) {
                for p in pts {
                    assert!((-0.5..=24.5).contains(&p.x) && (-0.5..=24.5).contains(&p.y), "{name}: {p:?}");
                }
            }
        }
        // A full circle from two arcs comes back to where it started.
        let lines = polylines("M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0z");
        let last = *lines[0].0.last().unwrap();
        assert!((last - pos2(18.0, 11.0)).length() < 0.01);
        assert!(lines[0].0.iter().any(|p| (p.y - 4.0).abs() < 0.1), "reaches the top");
    }
}
