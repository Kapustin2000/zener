//! Small drawing helpers: status colours, stacked status bars, legends.
use crate::model::Counts;
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::Span;

pub fn status_color(s: &str) -> Color {
    match s {
        "completed" | "verified" | "ok" => Color::Green,
        "failed" | "killed" | "bad" => Color::Red,
        "blocked" | "warn" => Color::Yellow,
        "dispatched" | "running" | "started" => Color::Cyan,
        "ready" => Color::Magenta,
        _ => Color::DarkGray,
    }
}
pub fn status_style(s: &str) -> Style {
    Style::default().fg(status_color(s))
}
pub fn bold(c: Color) -> Style {
    Style::default().fg(c).add_modifier(Modifier::BOLD)
}
pub fn glyph(s: &str) -> &'static str {
    match s {
        "proposed" => "░",
        "ready" => "▒",
        _ => "█",
    }
}
pub fn health_glyph(h: &str) -> &'static str {
    match h {
        "bad" => "✖",
        "warn" => "■",
        "ok" => "●",
        _ => "○",
    }
}

/// Stacked bar: one coloured segment per status (in `order`), proportional, at least 1 cell per non-zero status.
pub fn stacked_bar(counts: &Counts, order: &[String], width: usize) -> Vec<Span<'static>> {
    let keys: Vec<&String> = order.iter().filter(|k| counts.get(*k).copied().unwrap_or(0) > 0).collect();
    let total: u64 = keys.iter().map(|k| counts[*k]).sum();
    if width == 0 {
        return vec![];
    }
    if total == 0 {
        return vec![Span::styled("·".repeat(width), Style::default().fg(Color::DarkGray))];
    }
    let mut cells: Vec<usize> = keys.iter().map(|k| (((counts[*k] as f64 / total as f64) * width as f64).round() as usize).max(1)).collect();
    let mut used: usize = cells.iter().sum();
    while used > width {
        let i = (0..cells.len()).max_by_key(|&i| cells[i]).unwrap();
        cells[i] -= 1;
        used -= 1;
    }
    while used < width {
        let i = (0..cells.len()).max_by_key(|&i| counts[keys[i]]).unwrap();
        cells[i] += 1;
        used += 1;
    }
    keys.iter().zip(cells).map(|(k, n)| Span::styled(glyph(k).repeat(n), status_style(k))).collect()
}

/// Legend "░ proposed 12   ▒ ready 3" as spans (no percentages).
pub fn legend(counts: &Counts, order: &[String]) -> Vec<Span<'static>> {
    let mut out = vec![];
    for k in order {
        let n = counts.get(k).copied().unwrap_or(0);
        if n > 0 {
            out.push(Span::styled(format!("{} {} {}   ", glyph(k), k, n), status_style(k)));
        }
    }
    out
}
pub fn trunc(s: &str, n: usize) -> String {
    let c: Vec<char> = s.chars().collect();
    if c.len() <= n {
        s.to_string()
    } else if n == 0 {
        String::new()
    } else {
        c[..n - 1].iter().collect::<String>() + "…"
    }
}
pub fn pad(s: &str, n: usize) -> String {
    let t = trunc(s, n);
    let len = t.chars().count();
    format!("{t}{}", " ".repeat(n.saturating_sub(len)))
}
pub fn padl(s: &str, n: usize) -> String {
    let t = trunc(s, n);
    let len = t.chars().count();
    format!("{}{t}", " ".repeat(n.saturating_sub(len)))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bar_fills_exact_width_and_counts_nonzero() {
        let mut c = Counts::new();
        c.insert("proposed".into(), 1000);
        c.insert("failed".into(), 1);
        let order: Vec<String> = ["proposed", "ready", "dispatched", "blocked", "failed"].iter().map(|s| s.to_string()).collect();
        let bar = stacked_bar(&c, &order, 20);
        let w: usize = bar.iter().map(|s| s.content.chars().count()).sum();
        assert_eq!(w, 20);
        assert_eq!(bar.len(), 2); // the single failed task is still visible
        assert_eq!(stacked_bar(&Counts::new(), &order, 5)[0].content, "·····");
    }
    #[test]
    fn trunc_pad() {
        assert_eq!(trunc("abcdef", 4), "abc…");
        assert_eq!(pad("ab", 4), "ab  ");
        assert_eq!(padl("ab", 4), "  ab");
    }
}
