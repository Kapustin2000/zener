//! Rendering only: every number comes from the snapshot / task detail (rules live in the harness).
use crate::app::{App, CoreRow, DetailState, Hit, Screen, Tab};
use crate::model::*;
use crate::timefmt::{age_text, date_of};
use crate::widgets::*;
use ratatui::layout::{Alignment, Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span, Text};
use ratatui::buffer::Buffer;
use ratatui::widgets::{Block, BorderType, Clear, Paragraph, StatefulWidget, Widget, Wrap};
use ratatui::Frame;
use ratatui_flow::{Connection, FlowState, NodeGraph, NodeLayout};

const SEL_BG: Color = Color::Rgb(36, 48, 68);
const DIM: Color = Color::DarkGray;
const ACCENT: Color = Color::Cyan;

fn dim() -> Style {
    Style::default().fg(DIM)
}
fn block(title: String, focused: bool) -> Block<'static> {
    Block::bordered()
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(if focused { ACCENT } else { Color::Rgb(70, 78, 96) }))
        .title(Span::styled(format!(" {title} "), Style::default().add_modifier(if focused { Modifier::BOLD } else { Modifier::empty() })))
}
fn window(sel: usize, h: usize, len: usize) -> usize {
    if h == 0 || len <= h {
        return 0;
    }
    sel.saturating_sub(h - 1).min(len - h)
}
/// Footer line: the key hints, or (when a refresh failed) the failure in red so the user knows the data is the last good one.
fn footer(app: &App, hints: String) -> Paragraph<'static> {
    if app.status.is_empty() {
        Paragraph::new(hints).style(dim())
    } else {
        Paragraph::new(Line::from(vec![Span::styled(format!(" {} ", app.status), Style::default().fg(Color::Red)), Span::styled(hints, dim())]))
    }
}
fn header(app: &App, title: String) -> Paragraph<'static> {
    let now = app.now();
    let snap_age = (now - app.snapshot_now()).max(0);
    let age = if snap_age < 90 { format!("{snap_age}s") } else { age_text(Some(&app.snap.generated_at), now) };
    let refresh = if app.refresh_ms > 0 { format!(" · refresh {} ms", app.refresh_ms) } else { String::new() };
    let t = format!(" ZENER · {title}   snapshot {}Z (age {age}){refresh}", app.snap.generated_at.get(11..19).unwrap_or(""));
    Paragraph::new(t).style(Style::default().bg(SEL_BG).add_modifier(Modifier::BOLD))
}

pub fn draw(f: &mut Frame, app: &mut App) {
    app.hits.clear();
    let area = f.area();
    let rows = Layout::vertical([Constraint::Length(1), Constraint::Min(3), Constraint::Length(1)]).split(area);
    match app.screen.clone() {
        Screen::Core => draw_core(f, app, rows[0], rows[1], rows[2]),
        Screen::Product(id) => draw_product(f, app, &id, rows[0], rows[1], rows[2]),
        Screen::Orphan(id) => draw_orphan(f, app, &id, rows[0], rows[1], rows[2]),
    }
    if app.task.is_some() {
        draw_task(f, app, area);
    }
    if app.help {
        draw_help(f, app, area);
    }
}

// ================= core overview =================
fn draw_core(f: &mut Frame, app: &mut App, hdr: Rect, body: Rect, foot: Rect) {
    let now = app.now();
    let c = &app.snap.core;
    let worst = c.totals.worst_budget_pct.map(|p| format!("{p:.0}%")).unwrap_or_else(|| "?".into());
    let dec = c.totals.decisions.map(|d| d.to_string()).unwrap_or_else(|| "?".into());
    let orph = app.snap.orphaned.totals.groups;
    f.render_widget(header(app, format!("core overview · {} products · {} stuck · decisions {dec} · worst budget {worst}{}", c.totals.products, c.totals.stuck, if orph > 0 { format!(" · {orph} orphaned") } else { String::new() })), hdr);
    let cols = Layout::horizontal([Constraint::Percentage(34), Constraint::Percentage(36), Constraint::Percentage(30)]).split(body);
    let focus = app.core_pane;
    let order = app.snap.rules.status_order.clone();

    // 1 products (+ the separate ORPHANED section: PRDs/epics/stories whose project was removed — kept visible)
    let b = block("1 Products (enter opens one)".into(), focus == 0);
    let inner = b.inner(cols[0]);
    f.render_widget(b, cols[0]);
    let rows = app.core_rows();
    let h = inner.height as usize;
    let top = window(app.core_sel[0], h, rows.len());
    let barw = (inner.width as usize).saturating_sub(24).clamp(6, 14);
    for (i, row) in rows.iter().enumerate().skip(top).take(h) {
        let y = inner.y + (i - top) as u16;
        let r = Rect { x: inner.x, y, width: inner.width, height: 1 };
        let sel = i == app.core_sel[0];
        let marker = Span::styled(if sel { "▌" } else { " " }, Style::default().fg(ACCENT));
        let mut spans = vec![marker];
        match *row {
            CoreRow::Product(pi) => {
                let p = &c.products[pi];
                spans.push(Span::styled(format!("{} ", health_glyph(&p.health)), status_style(&p.health)));
                spans.push(Span::raw(pad(&p.id, 14)));
                if p.tasks == 0 {
                    spans.push(Span::styled(pad("no tasks in the Store", barw + 7), dim()));
                } else {
                    spans.extend(stacked_bar(&p.open_counts, &order, barw));
                    spans.push(Span::styled(format!(" {:>3}%", p.progress_pct.unwrap_or(0)), Style::default().fg(Color::Green)));
                    if p.failed > 0 {
                        spans.push(Span::styled(format!(" !{}", p.failed), bold(Color::Red)));
                    } else if p.blocked > 0 {
                        spans.push(Span::styled(format!(" ~{}", p.blocked), Style::default().fg(Color::Yellow)));
                    }
                }
            }
            CoreRow::OrphanHeader => {
                let t = app.snap.orphaned.totals.clone();
                spans.push(Span::styled(pad(&format!("ORPHANED · project removed ({} PRD, {} epic, {} story)", t.prds, t.epics, t.stories), inner.width.saturating_sub(1) as usize), bold(Color::Yellow)));
            }
            CoreRow::Orphan(oi) => {
                let g = &app.snap.orphaned.groups[oi];
                spans.push(Span::styled("⚠ ", Style::default().fg(Color::Yellow)));
                spans.push(Span::styled(pad(&g.missing_project_id, 21), Style::default().fg(Color::Yellow)));
                spans.push(Span::styled(format!("{}·{}·{}·{} prd·epic·story·task", g.prds.len(), g.epics.len(), g.stories.len(), total(&g.task_counts)), dim()));
            }
        }
        let mut line = Paragraph::new(Line::from(spans));
        if sel {
            line = line.style(Style::default().bg(SEL_BG));
        }
        f.render_widget(line, r);
        app.hits.push((r, Hit::CoreRow(i)));
    }

    // 2 stuck
    let items = app.core_stuck_items();
    let follow = if app.core_follow { match rows.get(app.core_sel[0]) { Some(CoreRow::Product(pi)) => app.snap.core.products[*pi].id.clone(), _ => "(select a product)".into() } } else { "all products".into() };
    let b = block(format!("2 Stuck · {follow} · {}  (s: follow)", items.len()), focus == 1);
    let inner = b.inner(cols[1]);
    f.render_widget(b, cols[1]);
    let h = inner.height as usize;
    let top = window(app.core_sel[1], h, items.len());
    for (i, s) in items.iter().enumerate().skip(top).take(h) {
        let y = inner.y + (i - top) as u16;
        let sel = i == app.core_sel[1];
        let glyph = match s.reason.as_str() { "failed" => "✖", "blocked" => "■", _ => "▶" };
        let w = inner.width as usize;
        let line = Line::from(vec![
            Span::styled(if sel { "▌" } else { " " }, Style::default().fg(ACCENT)),
            Span::styled(format!("{glyph} "), status_style(&s.status)),
            Span::styled(pad(s.product_id.as_deref().unwrap_or("-"), 9), Style::default().fg(Color::Magenta)),
            Span::raw(format!(" {}", pad(&s.title, w.saturating_sub(18)))),
            Span::styled(padl(&age_text(Some(&s.since), now), 4), dim()),
        ]);
        let mut p = Paragraph::new(line);
        if sel {
            p = p.style(Style::default().bg(SEL_BG));
        }
        f.render_widget(p, Rect { x: inner.x, y, width: inner.width, height: 1 });
    }

    // 3 decisions + 4 budgets/notes
    let right = Layout::vertical([Constraint::Percentage(52), Constraint::Percentage(48)]).split(cols[2]);
    let dn = c.owner_decisions.as_ref().map(|d| format!(" · {} open", d.len())).unwrap_or_default();
    let b = block(format!("3 Owner decisions{dn}"), focus == 2);
    let inner = b.inner(right[0]);
    f.render_widget(b, right[0]);
    match &c.owner_decisions {
        None => f.render_widget(Paragraph::new(Span::styled("no source (observe snapshot --decisions FILE)", dim())), inner),
        Some(list) => {
            let h = inner.height as usize;
            let top = window(app.core_sel[2], h, list.len());
            for (i, d) in list.iter().enumerate().skip(top).take(h) {
                let sel = i == app.core_sel[2];
                let col = match d.urgency.as_str() { "high" => Color::Red, "low" => DIM, _ => Color::Yellow };
                let w = inner.width as usize;
                let line = Line::from(vec![
                    Span::styled(if sel { "▌" } else { " " }, Style::default().fg(ACCENT)),
                    Span::styled(pad(&format!("{}{}", if d.urgency == "high" { "!" } else { "" }, d.id), 5), bold(col)),
                    Span::raw(pad(&d.title, w.saturating_sub(22))),
                    Span::styled(format!(" {}", pad(d.product_id.as_deref().unwrap_or("all"), 7)), Style::default().fg(Color::Magenta)),
                    Span::styled(padl(&age_text(Some(&d.since), now), 4), dim()),
                ]);
                let mut p = Paragraph::new(line);
                if sel {
                    p = p.style(Style::default().bg(SEL_BG));
                }
                f.render_widget(p, Rect { x: inner.x, y: inner.y + (i - top) as u16, width: inner.width, height: 1 });
            }
        }
    }
    let b = block("4 Budgets · data notes".into(), focus == 3);
    let inner = b.inner(right[1]);
    f.render_widget(b, right[1]);
    let mut lines: Vec<Line> = vec![];
    match &c.budgets {
        None => lines.push(Line::styled("budgets: no source in the Store yet", dim())),
        Some(bs) => {
            for bg in bs {
                let col = match bg.used_pct { None => DIM, Some(p) if p >= 85.0 => Color::Red, Some(p) if p >= 60.0 => Color::Yellow, _ => Color::Green };
                lines.push(Line::from(vec![Span::raw(pad(&format!("{} {}", bg.provider, bg.window), 22)), Span::styled(bg.used_pct.map(|p| format!("{p:.0}%")).unwrap_or_else(|| "unknown".into()), Style::default().fg(col))]));
            }
        }
    }
    for w in &c.warnings {
        if w.code != "budgets_no_source" {
            lines.push(Line::styled(format!("⚠ {}", w.text), Style::default().fg(Color::Yellow)));
        }
    }
    f.render_widget(Paragraph::new(lines).wrap(Wrap { trim: true }), inner);
    f.render_widget(footer(app, " Tab pane · j/k move · Enter open product · s follow selection · ? help · q quit  (mouse: click a product)".to_string()), foot);
}

// ================= product view =================
struct Card<'a> {
    title: String,
    sub: String,
    about: &'a str,
    open: &'a Counts,
    total: u64,
    needs: &'a NeedsAttention,
    last: Option<&'a str>,
    running: &'a [Running],
    source: &'a str,
}

fn card_lines(app: &App, c: &Card, width: usize) -> Vec<Line<'static>> {
    let now = app.now();
    let order = &app.snap.rules.status_order;
    let mut out: Vec<Line> = vec![Line::styled(c.title.clone(), bold(Color::White)), Line::styled(c.sub.clone(), dim())];
    if !c.about.trim().is_empty() {
        out.push(Line::raw(""));
        out.push(Line::styled("ABOUT", bold(ACCENT)));
        out.push(Line::raw(c.about.trim().to_string()));
    }
    out.push(Line::raw(""));
    let n = c.needs;
    if n.failed + n.blocked > 0 {
        let col = if n.failed > 0 { Color::Red } else { Color::Yellow };
        let mut spans = vec![Span::styled(format!("✖ {} failed · ■ {} blocked", n.failed, n.blocked), bold(col))];
        if let Some(o) = &n.oldest {
            spans.push(Span::styled(format!("  · oldest: {} ({})", o.title, age_text(Some(&o.since), now)), Style::default().fg(col)));
        }
        out.push(Line::from(spans));
    } else {
        out.push(Line::styled("✔ nothing failed or blocked", Style::default().fg(Color::Green)));
    }
    out.push(Line::raw(""));
    if total(c.open) > 0 {
        out.push(Line::styled("OPEN TASKS", bold(ACCENT)));
        out.push(Line::from(stacked_bar(c.open, order, width.max(8))));
        out.push(Line::from(legend(c.open, order)));
    } else {
        out.push(Line::styled(if c.total == 0 { "no tasks in the Store" } else { "no open tasks" }, dim()));
    }
    out.push(Line::raw(""));
    out.push(Line::styled(match c.last { Some(t) => format!("last activity {} ({} ago)", date_of(t), age_text(Some(t), now)), None => "last activity: none recorded".into() }, dim()));
    if !c.running.is_empty() {
        out.push(Line::raw(""));
        let note = if c.source == "dispatched-tasks" { "  (from dispatched tasks: the run table is stale)" } else { "" };
        out.push(Line::from(vec![Span::styled(format!("AGENTS running now ({})", c.running.len()), bold(ACCENT)), Span::styled(note, dim())]));
        for r in c.running.iter().take(6) {
            out.push(Line::styled(format!("▶ {} {} {} {}", pad(&r.model_id, 16), pad(&r.role, 5), r.task_id.as_deref().unwrap_or("-"), age_text(Some(&r.started_at), now)), Style::default().fg(Color::Cyan)));
        }
    }
    out
}

fn draw_product(f: &mut Frame, app: &mut App, id: &str, hdr: Rect, body: Rect, foot: Rect) {
    let Some(scope) = app.snap.scopes.get(id).cloned() else { return };
    let lock = if app.locked { " (locked)" } else { "" };
    f.render_widget(header(app, format!("product:{id}{lock} · {} projects · {} tasks", scope.totals.projects, scope.totals.tasks)), hdr);
    let parts = Layout::vertical([Constraint::Length(1), Constraint::Min(3)]).split(body);
    let tabs = Line::from(vec![
        Span::styled(if app.tab == Tab::Tree { " [1 Tree] " } else { "  1 Tree  " }, if app.tab == Tab::Tree { bold(ACCENT) } else { dim() }),
        Span::styled(if app.tab == Tab::Board { " [2 Board] " } else { "  2 Board  " }, if app.tab == Tab::Board { bold(ACCENT) } else { dim() }),
        Span::styled(if app.tab == Tab::Board && app.selected_group().is_some() { format!("   group: {}", app.selected_group().map(|g| g.name.clone()).unwrap_or_default()) } else { String::new() }, dim()),
        Span::styled(format!("   {}", load_banner(app, &scope)), if scope.tasks_complete && !app.slice_loading { Style::default().fg(Color::Green) } else { Style::default().fg(Color::Yellow) }),
    ]);
    f.render_widget(Paragraph::new(tabs), parts[0]);
    app.hits.push((Rect { x: parts[0].x, y: parts[0].y, width: 11, height: 1 }, Hit::Tab(Tab::Tree)));
    app.hits.push((Rect { x: parts[0].x + 11, y: parts[0].y, width: 12, height: 1 }, Hit::Tab(Tab::Board)));
    match app.tab {
        Tab::Tree => draw_tree(f, app, &scope, parts[1]),
        Tab::Board => draw_board(f, app, &scope, parts[1]),
    }
    let up = if app.locked { "" } else { " · u up to core" };
    f.render_widget(footer(app, format!(" Tab tree/board · j/k move · h/l columns · c completed · Enter open task{up} · ? help · q quit  (mouse: click a card)")), foot);
}

/// Never a silent cut: say how many of the product's tasks the lists hold and why.
fn load_banner(app: &App, scope: &Scope) -> String {
    let shown = scope.tasks.len();
    let all = scope.totals.tasks;
    if app.slice_loading {
        format!("loading the full task list… (showing {shown} of {all})")
    } else if scope.tasks_complete {
        format!("all {all} tasks loaded{}", if app.show_completed { "" } else { " · completed hidden (c)" })
    } else if app.source.file.is_some() {
        format!("file snapshot: bounded list, {shown} of {all} tasks")
    } else {
        format!("bounded list: {shown} of {all} tasks")
    }
}

fn draw_tree(f: &mut Frame, app: &mut App, scope: &Scope, area: Rect) {
    let cols = Layout::horizontal([Constraint::Percentage(38), Constraint::Percentage(62)]).split(area);
    let b = block(format!("Projects of {}", scope.product_id), app.tab == Tab::Tree);
    let inner = b.inner(cols[0]);
    f.render_widget(b, cols[0]);
    let n = scope.groups.len() + 1;
    let h = inner.height as usize;
    let top = window(app.group, h, n);
    let order = app.snap.rules.status_order.clone();
    let barw = (inner.width as usize).saturating_sub(34).clamp(0, 10);
    for i in (top..n).take(h) {
        let (name, open, needs, kind) = if i == 0 { ("(whole product)".to_string(), &scope.open_counts, &scope.needs_attention, "all") } else { let g = &scope.groups[i - 1]; (g.name.clone(), &g.open_counts, &g.needs_attention, g.kind.as_str()) };
        let sel = i == app.group;
        let y = inner.y + (i - top) as u16;
        let r = Rect { x: inner.x, y, width: inner.width, height: 1 };
        let tag = match kind { "foreign-project" => "↗ ", "no-project" => "∅ ", "orphaned-project" => "⚠ ", _ => "  " };
        let mut spans = vec![Span::styled(if sel { "▌" } else { " " }, Style::default().fg(ACCENT)), Span::styled(tag, dim()), Span::raw(pad(&name, (inner.width as usize).saturating_sub(22 + barw)))];
        spans.push(Span::styled(padl(&total(open).to_string(), 5), dim()));
        spans.push(Span::raw(" "));
        if barw > 0 {
            spans.extend(stacked_bar(open, &order, barw));
        }
        if needs.failed > 0 {
            spans.push(Span::styled(format!(" !{}", needs.failed), bold(Color::Red)));
        }
        let mut p = Paragraph::new(Line::from(spans));
        if sel {
            p = p.style(Style::default().bg(SEL_BG));
        }
        f.render_widget(p, r);
        app.hits.push((r, Hit::Group(i)));
    }
    // card
    let b = block("Project card".into(), false);
    let inner = b.inner(cols[1]);
    f.render_widget(b, cols[1]);
    let card = if app.group == 0 {
        Card { title: scope.product_id.clone(), sub: format!("{} · {} projects · {} tasks", scope.repository_path, scope.totals.projects, scope.totals.tasks), about: "", open: &scope.open_counts, total: scope.totals.tasks,
            needs: &scope.needs_attention, last: scope.freshness.tasks_updated_at.as_deref(), running: &scope.running, source: &scope.running_source }
    } else {
        let g = &scope.groups[app.group - 1];
        let sub = match g.kind.as_str() { "foreign-project" => format!("project {} of product {} · holds this product's tasks", g.project_id.clone().unwrap_or_default(), g.project_product_id.clone().unwrap_or_default()), "no-project" => "tasks with no project link".into(),
            "orphaned-project" => format!("their project '{}' was removed; shown, not hidden (see the core overview, ORPHANED)", g.project_id.clone().unwrap_or_default()), _ => format!("project {}", g.project_id.clone().unwrap_or_default()) };
        Card { title: g.name.clone(), sub, about: &g.description, open: &g.open_counts, total: total(&g.task_counts), needs: &g.needs_attention, last: g.last_activity_at.as_deref(), running: &g.running, source: &g.running_source }
    };
    let lines = card_lines(app, &card, inner.width.saturating_sub(1) as usize);
    f.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), Rect { x: inner.x + 1, y: inner.y, width: inner.width.saturating_sub(1), height: inner.height });
}

fn draw_board(f: &mut Frame, app: &mut App, scope: &Scope, area: Rect) {
    let names = app.columns();
    let n = names.len();
    let cols = Layout::default().direction(Direction::Horizontal).constraints(vec![Constraint::Ratio(1, n as u32); n]).split(area);
    let now = app.now();
    let group_counts: Option<Counts> = app.selected_group().map(|g| g.task_counts.clone());
    for (ci, status) in names.iter().enumerate() {
        let tasks: Vec<Task> = app.column_tasks(ci).into_iter().cloned().collect();
        let total_n = group_counts.as_ref().map(|c| count(c, status)).unwrap_or_else(|| count(&scope.totals.task_counts, status));
        let focused = app.col == ci;
        let b = Block::bordered().border_type(BorderType::Rounded).border_style(Style::default().fg(if focused { status_color(status) } else { Color::Rgb(70, 78, 96) }))
            .title(Span::styled(format!(" {status} ({total_n}) "), bold(status_color(status))));
        let inner = b.inner(cols[ci]);
        f.render_widget(b, cols[ci]);
        let h = inner.height.saturating_sub(1) as usize;
        let sel = app.row[ci].min(tasks.len().saturating_sub(1));
        let top = window(sel, h, tasks.len());
        for (i, t) in tasks.iter().enumerate().skip(top).take(h) {
            let y = inner.y + (i - top) as u16;
            let r = Rect { x: inner.x, y, width: inner.width, height: 1 };
            let is_sel = focused && i == sel;
            let w = inner.width as usize;
            let line = Line::from(vec![Span::styled(padl(&age_text(Some(&t.updated_at), now), 3), dim()), Span::raw(" "), Span::styled(pad(&t.title, w.saturating_sub(5)), if is_sel { Style::default().add_modifier(Modifier::BOLD) } else { Style::default() })]);
            let mut p = Paragraph::new(line);
            if is_sel {
                p = p.style(Style::default().bg(SEL_BG));
            }
            f.render_widget(p, r);
            app.hits.push((r, Hit::Card(ci, i)));
        }
        let shown = tasks.len() as u64;
        if inner.height > 0 {
            let foot = if total_n > shown && scope.tasks_complete {
                Some(format!("⚠ {} not shown", total_n - shown))
            } else if total_n > shown {
                Some(format!("+{} more (bounded list)", total_n - shown))
            } else if !tasks.is_empty() {
                Some(format!("{} of {}", sel + 1, shown))
            } else {
                None
            };
            if let Some(t) = foot {
                f.render_widget(Paragraph::new(Span::styled(t, if total_n > shown && scope.tasks_complete { Style::default().fg(Color::Red) } else { dim() })), Rect { x: inner.x, y: inner.y + inner.height - 1, width: inner.width, height: 1 });
            }
        }
    }
}

// ================= orphaned group screen =================
fn draw_orphan(f: &mut Frame, app: &mut App, id: &str, hdr: Rect, body: Rect, foot: Rect) {
    let Some(g) = app.snap.orphaned.groups.iter().find(|g| g.missing_project_id == id).cloned() else { return };
    f.render_widget(header(app, format!("orphaned · project '{id}' was removed")), hdr);
    let cols = Layout::horizontal([Constraint::Percentage(58), Constraint::Percentage(42)]).split(body);
    let items = app.orphan_items(id);
    let b = block(format!("Still pointing at '{id}' · {} items", items.len()), true);
    let inner = b.inner(cols[0]);
    f.render_widget(b, cols[0]);
    let h = inner.height as usize;
    let top = window(app.orphan_sel, h, items.len());
    for (i, (kind, iid, name, status)) in items.iter().enumerate().skip(top).take(h) {
        let sel = i == app.orphan_sel;
        let line = Line::from(vec![
            Span::styled(if sel { "▌" } else { " " }, Style::default().fg(ACCENT)),
            Span::styled(pad(kind, 6), Style::default().fg(Color::Yellow)),
            Span::styled(pad(status, 12), status_style(&status.to_lowercase())),
            Span::raw(pad(iid, 22)),
            Span::styled(pad(name, (inner.width as usize).saturating_sub(42)), dim()),
        ]);
        let mut p = Paragraph::new(line);
        if sel {
            p = p.style(Style::default().bg(SEL_BG));
        }
        f.render_widget(p, Rect { x: inner.x, y: inner.y + (i - top) as u16, width: inner.width, height: 1 });
    }
    let b = block("Why this is here".into(), false);
    let inner = b.inner(cols[1]);
    f.render_widget(b, cols[1]);
    let order = app.snap.rules.status_order.clone();
    let mut lines = vec![
        Line::styled(format!("project '{id}' no longer exists"), bold(Color::Yellow)),
        Line::raw(""),
        Line::raw(format!("{} PRD · {} epic · {} story · {} tasks still point at it.", g.prds.len(), g.epics.len(), g.stories.len(), total(&g.task_counts))),
        Line::styled("Nothing is hidden: they stay here until someone re-creates the project or archives them (planning commands, outside this UI).", dim()),
    ];
    if total(&g.task_counts) > 0 {
        lines.push(Line::raw(""));
        lines.push(Line::styled("TASKS", bold(ACCENT)));
        lines.push(Line::from(stacked_bar(&g.task_counts, &order, inner.width.saturating_sub(2) as usize)));
        lines.push(Line::from(legend(&g.task_counts, &order)));
        lines.push(Line::styled("Enter on a TASK row opens its history on demand.", dim()));
    }
    f.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), Rect { x: inner.x + 1, y: inner.y, width: inner.width.saturating_sub(1), height: inner.height });
    f.render_widget(footer(app, " j/k move · Enter on a TASK opens it · Esc/u back to core · ? help · q quit".to_string()), foot);
}

// ================= task overlay (on-demand history, Markdown card, dependency graph) =================
fn draw_task(f: &mut Frame, app: &mut App, area: Rect) {
    let w = (area.width as f32 * 0.94) as u16;
    let h = (area.height as f32 * 0.92) as u16;
    let r = Rect { x: area.x + (area.width - w) / 2, y: area.y + (area.height - h) / 2, width: w, height: h };
    f.render_widget(Clear, r);
    let Some(tv) = &app.task else { return };
    let tabs = ["Card", "History", "Graph"];
    let title = format!("task {} · {} · {}", tv.id, tv.status, trunc(&tv.title, 60));
    let b = Block::bordered().border_type(BorderType::Rounded).border_style(Style::default().fg(status_color(&tv.status))).title(Span::styled(format!(" {title} "), bold(Color::White)));
    let inner = b.inner(r);
    f.render_widget(b, r);
    let parts = Layout::vertical([Constraint::Length(1), Constraint::Min(2), Constraint::Length(1)]).split(inner);
    let tabline: Vec<Span> = tabs.iter().enumerate().map(|(i, t)| Span::styled(if i == tv.tab { format!(" [{} {t}] ", i + 1) } else { format!("  {} {t}  ", i + 1) }, if i == tv.tab { bold(ACCENT) } else { dim() })).collect();
    f.render_widget(Paragraph::new(Line::from(tabline)), parts[0]);
    f.render_widget(Paragraph::new(" Tab/h/l tab · j/k scroll · Esc back").style(dim()), parts[2]);
    match &tv.state {
        DetailState::Loading => f.render_widget(Paragraph::new(Span::styled("loading… (task card + task_state_events history by task id, on demand)", dim())), parts[1]),
        DetailState::Failed(e) => f.render_widget(Paragraph::new(Span::styled(format!("cannot load: {e}"), Style::default().fg(Color::Red))), parts[1]),
        DetailState::Ready(d) => match tv.tab {
            0 => {
                let text: Text = tui_markdown::from_str(&d.task.markdown);
                let wants = format!("wants {} / {}{}{}{}", d.task.provider.as_deref().unwrap_or("-"), d.task.model.as_deref().unwrap_or("-"), d.task.thinking.as_ref().map(|t| format!(" · thinking {t}")).unwrap_or_default(), d.task.reversibility.as_ref().map(|t| format!(" · {t}")).unwrap_or_default(), d.task.estimated_cost.as_ref().map(|t| format!(" · est. cost {t}")).unwrap_or_default());
                f.render_widget(Paragraph::new(Span::styled(wants, dim())), Rect { x: parts[1].x + 1, y: parts[1].y, width: parts[1].width.saturating_sub(2), height: 1 });
                f.render_widget(Paragraph::new(text).wrap(Wrap { trim: false }).scroll((tv.scroll, 0)), Rect { x: parts[1].x + 1, y: parts[1].y + 1, width: parts[1].width.saturating_sub(2), height: parts[1].height.saturating_sub(1) });
            }
            1 => {
                let now = app.now();
                let mut lines = vec![Line::styled(format!("{} status changes (task_state_events of this task id)", d.history.len()), dim())];
                for hr in &d.history {
                    lines.push(Line::from(vec![
                        Span::styled(format!("{} ", hr.at.get(0..16).unwrap_or(&hr.at).replace('T', " ")), dim()),
                        Span::styled(format!("{:>5} ", age_text(Some(&hr.at), now)), dim()),
                        Span::styled(pad(hr.from.as_deref().unwrap_or("∅"), 10), status_style(hr.from.as_deref().unwrap_or(""))),
                        Span::raw(" → "),
                        Span::styled(pad(&hr.to, 10), bold(status_color(&hr.to))),
                        Span::styled(format!(" {}", hr.actor.as_deref().unwrap_or("")), Style::default().fg(Color::Magenta)),
                        Span::styled(hr.note.as_ref().map(|n| format!("  {n}")).unwrap_or_default(), dim()),
                    ]));
                }
                lines.push(Line::raw(""));
                lines.push(Line::styled(format!("{} runs of this task (agent_executions)", d.runs.len()), dim()));
                for r in &d.runs {
                    lines.push(Line::from(vec![Span::styled(format!("{} ", r.started_at.get(0..16).unwrap_or(&r.started_at).replace('T', " ")), dim()), Span::styled(pad(&r.state, 10), status_style(&r.state)), Span::raw(format!(" {} {} {}", pad(&r.model_id, 18), pad(&r.role, 6), r.outcome.as_deref().unwrap_or("")))]));
                }
                f.render_widget(Paragraph::new(lines).scroll((tv.scroll, 0)), Rect { x: parts[1].x + 1, y: parts[1].y, width: parts[1].width.saturating_sub(2), height: parts[1].height });
            }
            _ => draw_graph(f, &d.graph, parts[1], (tv.hscroll, tv.scroll)),
        },
    }
}

fn draw_graph(f: &mut Frame, g: &Graph, area: Rect, offset: (u16, u16)) {
    if g.nodes.len() <= 1 {
        f.render_widget(Paragraph::new(Span::styled("no dependencies (task_dependencies has no edge for this task)", dim())), area);
        return;
    }
    let contents: Vec<String> = g.nodes.iter().map(|n| format!("{}\n{}", trunc(&n.title, 26), n.status)).collect();
    let titles: Vec<String> = g.nodes.iter().map(|n| trunc(&n.id, 24)).collect();
    let layouts: Vec<NodeLayout> = g.nodes.iter().enumerate().map(|(i, n)| NodeLayout::from_content(&contents[i]).with_title(&titles[i]).with_border_style(if n.is_self { bold(Color::White) } else { status_style(&n.status) })).collect();
    let idx = |id: &str| g.nodes.iter().position(|n| n.id == id);
    // every edge gets its own port on both ends, so fan-in/fan-out routes cleanly
    let mut out_n = vec![0usize; g.nodes.len()];
    let mut in_n = vec![0usize; g.nodes.len()];
    let mut conns: Vec<Connection> = vec![];
    for e in &g.edges {
        if let (Some(a), Some(b)) = (idx(&e.from), idx(&e.to)) {
            conns.push(Connection::new(a.into(), out_n[a].into(), b.into(), in_n[b].into()));
            out_n[a] += 1;
            in_n[b] += 1;
        }
    }
    // The drawing lives on an off-screen canvas that may be larger than the window; it is blitted with a pan offset (j/k, H/L).
    let levels = g.nodes.iter().map(|n| n.depth).max().unwrap_or(0) as usize + 1;
    let widest = (0..levels).map(|d| g.nodes.iter().filter(|n| n.depth as usize == d).count()).max().unwrap_or(1);
    let cw = (area.width as usize).max(levels * 40);
    let ch = (area.height as usize).max(widest * 5).min(300);
    let canvas = Rect { x: 0, y: 0, width: cw as u16, height: ch as u16 };
    let mut graph = NodeGraph::new(layouts, conns, cw, ch).show_arrows(true);
    graph.calculate();
    let zones = graph.split(canvas);
    let selected = g.nodes.iter().position(|n| n.is_self).map(|i| i.into());
    let mut state = FlowState::new().select(selected);
    let diag = graph.diagnostics().len();
    // ratatui-flow when it can route every edge; otherwise our own layered layout (flow would replace lines by letter glyphs)
    let simple = if diag > 0 { Some(crate::graph::layout(g)) } else { None };
    let (cw, ch, canvas) = match &simple {
        Some(l) => { let (w, h) = crate::graph::canvas_size(l); (w as usize, h as usize, Rect { x: 0, y: 0, width: w.max(area.width), height: h.max(area.height) }) }
        None => (cw, ch, canvas),
    };
    let (cw, ch) = (cw.max(canvas.width as usize), ch.max(canvas.height as usize));
    let mut buf = Buffer::empty(canvas);
    match &simple {
        Some(l) => crate::graph::render(g, l, &mut buf),
        None => {
            for (i, z) in zones.into_iter().enumerate() {
                Paragraph::new(contents[i].clone()).render(z, &mut buf);
            }
            graph.render(canvas, &mut buf, &mut state);
        }
    }
    let (ox, oy) = (offset.0.min((cw as u16).saturating_sub(area.width)), offset.1.min((ch as u16).saturating_sub(area.height.saturating_sub(1))));
    let view_h = area.height.saturating_sub(1);
    for y in 0..view_h {
        for x in 0..area.width {
            if let (Some(src), Some(dst)) = (buf.cell((x + ox, y + oy)), f.buffer_mut().cell_mut((area.x + x, area.y + y))) {
                *dst = src.clone();
            }
        }
    }
    f.render_widget(Paragraph::new(Span::styled(format!("{} tasks, {} edges · prerequisite → dependent · j/k H/L pan{}", g.nodes.len(), g.edges.len(), if simple.is_some() { format!(" · layout: own (ratatui-flow could not route {diag} edges)") } else { " · layout: ratatui-flow".to_string() }), dim())), Rect { x: area.x, y: area.y + view_h, width: area.width, height: 1 });
}

fn draw_help(f: &mut Frame, app: &App, area: Rect) {
    let w = 74.min(area.width);
    let h = 22.min(area.height);
    let r = Rect { x: area.x + (area.width - w) / 2, y: area.y + (area.height - h) / 2, width: w, height: h };
    f.render_widget(Clear, r);
    let b = Block::bordered().border_type(BorderType::Rounded).border_style(Style::default().fg(ACCENT)).title(" Zener keys ");
    let inner = b.inner(r);
    f.render_widget(b, r);
    let l = |k: &str, d: &str| Line::from(vec![Span::styled(pad(k, 18), bold(ACCENT)), Span::raw(d.to_string())]);
    let mut lines = vec![
        l("q / ctrl-c", "quit"), l("?", "this help (any key closes)"), l("Tab / shift-Tab", "next / previous pane or tab"), l("j k ↓ ↑", "move"), l("h l ← →", "move between panes / columns / tabs"),
        l("g G", "first / last"), l("Enter", "open (core: product · board: task history on demand)"), l("Esc / u", "back / up to core (not in a locked window)"),
        l("s (core)", "stuck list follows the selected product"), l("c (product)", "show / hide the completed column"), l("1 2 (product)", "Tree / Board"), l("mouse click", "product row · group · card (opens the task)"),
    ];
    lines.push(Line::raw(""));
    lines.push(Line::styled(format!("data: snapshot every 5-10 s (observe snapshot --json); task detail on demand (observe task). screen: {:?}", app.screen), dim()));
    f.render_widget(Paragraph::new(lines).wrap(Wrap { trim: true }).alignment(Alignment::Left), inner);
}
