//! Frame tests: render the screens on a TestBackend from the checked-in sample snapshot and check what is (and is not) on screen.
use ratatui::backend::TestBackend;
use ratatui::Terminal;
use std::sync::Arc;
use zener::app::{parse_script, App, DetailState};
use zener::model::{Snapshot, TaskDetail};
use zener::source::{parse_snapshot, Source};
use zener::ui;

fn sample() -> Snapshot {
    parse_snapshot(&std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/sample-snapshot.json")).unwrap()).unwrap()
}
fn app() -> App {
    let src = Arc::new(Source { root: ".".into(), file: None, decisions: None });
    let mut a = App::new(sample(), src, None);
    a.fixed_now = Some(a.snapshot_now());
    a
}
fn frame(a: &mut App, cols: u16, rows: u16) -> String {
    let mut t = Terminal::new(TestBackend::new(cols, rows)).unwrap();
    t.draw(|f| ui::draw(f, a)).unwrap();
    let buf = t.backend().buffer();
    buf.content().chunks(cols as usize).map(|r| r.iter().map(|c| c.symbol()).collect::<String>()).collect::<Vec<_>>().join("\n")
}
fn keys(a: &mut App, script: &str) {
    for k in parse_script(script).unwrap() {
        a.on_key(k);
    }
}
#[test]
fn core_overview_is_a_different_screen_from_the_product_view() {
    let mut a = app();
    let core = frame(&mut a, 130, 34);
    assert!(core.contains("core overview") && core.contains("Owner decisions") && core.contains("Stuck") && core.contains("Budgets"));
    assert!(!core.contains("Project card") && !core.contains("OPEN TASKS"));
    keys(&mut a, "enter");
    let prod = frame(&mut a, 130, 34);
    assert!(prod.contains("Project card") && prod.contains("OPEN TASKS") && !prod.contains("Owner decisions"));
}
#[test]
fn product_card_has_the_agreed_parts_and_no_removed_blocks() {
    let mut a = app();
    a.open_product("beacon");
    let f = frame(&mut a, 130, 34);
    for want in ["OPEN TASKS", "last activity"] {
        assert!(f.contains(want), "missing {want}");
    }
    for gone in ["COST", "METADATA", "USAGE", "DEPENDENCIES", "PRDS", "0/0", "%"] {
        assert!(!f.contains(gone), "removed block/progress is back: {gone}");
    }
}
#[test]
fn opened_product_shows_only_its_own_tasks_on_the_board() {
    let mut a = app();
    a.open_product("atlas");
    keys(&mut a, "tab");
    let f = frame(&mut a, 140, 34);
    assert!(f.contains("product:atlas") || f.contains("atlas"));
    let sc = &a.snap.scopes["atlas"];
    assert!(sc.tasks.iter().all(|t| t.product_id.as_deref() == Some("atlas")));
    for col in 0..5 {
        assert!(a.column_tasks(col).iter().all(|t| t.product_id.as_deref() == Some("atlas")));
    }
}
#[test]
fn locked_product_cannot_go_up() {
    let mut a = app();
    a.open_product("drift");
    a.locked = true;
    keys(&mut a, "u,esc");
    assert!(format!("{:?}", a.screen).contains("drift"));
}
#[test]
fn task_overlay_renders_markdown_history_and_graph_from_fixtures() {
    let mut a = app();
    a.open_product("harness");
    keys(&mut a, "tab,l,l,l,l,enter"); // failed column, first card -> overlay (async loader not wired in tests)
    assert!(a.task.is_some());
    let hist: TaskDetail = serde_json::from_str(&std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/task-detail-history.json")).unwrap()).unwrap();
    let id = a.task.as_ref().unwrap().id.clone();
    a.finish_task(&id, Ok(hist.clone()));
    let card = frame(&mut a, 120, 32);
    assert!(card.contains("Description") && card.contains(&hist.task.id), "markdown card missing");
    keys(&mut a, "2");
    let h = frame(&mut a, 120, 32);
    assert!(h.contains("status changes") && h.contains("proposed"));
    let g: TaskDetail = serde_json::from_str(&std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/task-detail-graph.json")).unwrap()).unwrap();
    a.finish_task(&id, Ok(g.clone()));
    // finish_task ignores a different id; re-open with the graph task id
    let gid = g.task.id.clone();
    a.task.as_mut().unwrap().id = gid.clone();
    a.finish_task(&gid, Ok(g));
    keys(&mut a, "3");
    let gf = frame(&mut a, 140, 32);
    assert!(gf.contains("final-regression") && gf.contains("edges"), "graph not drawn");
    assert!(matches!(a.task.as_ref().unwrap().state, DetailState::Ready(_)));
}

fn click(a: &mut App, x: u16, y: u16) {
    use crossterm::event::{KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
    a.on_mouse(MouseEvent { kind: MouseEventKind::Down(MouseButton::Left), column: x, row: y, modifiers: KeyModifiers::NONE });
}
#[test]
fn mouse_click_opens_a_product_and_a_board_card_opens_its_task() {
    let mut a = app();
    let _ = frame(&mut a, 130, 34);
    let (r, _) = a.hits.iter().find(|(_, h)| matches!(h, zener::app::Hit::CoreRow(1))).cloned().expect("product row hit area");
    click(&mut a, r.x + 2, r.y);
    let id = a.snap.core.products[1].id.clone();
    assert_eq!(format!("{:?}", a.screen), format!("Product({id:?})"));
    keys(&mut a, "tab");
    let _ = frame(&mut a, 140, 34);
    let (r, _) = a.hits.iter().find(|(_, h)| matches!(h, zener::app::Hit::Card(_, 0))).cloned().expect("board card hit area");
    click(&mut a, r.x + 1, r.y);
    assert!(a.task.is_some(), "clicking a card opens the task view (history is loaded on demand)");
}

#[test]
fn slice_merge_replaces_only_its_scope_and_is_never_downgraded() {
    let mut a = app();
    let others_before = a.snap.scopes.len();
    a.select_product("atlas");
    *a.slice_target.lock().unwrap() = Some("atlas".into());
    a.slice_loading = true;
    // a per-product slice: only atlas, with the COMPLETE task list (synthetic: extend the bounded list up to the totals)
    let mut s = sample();
    s.slice = Some("atlas".into());
    s.scopes.retain(|k, _| k == "atlas");
    {
        let sc = s.scopes.get_mut("atlas").unwrap();
        let base = sc.tasks[0].clone();
        while (sc.tasks.len() as u64) < sc.totals.tasks {
            let mut t = base.clone();
            t.id = format!("synthetic-{}", sc.tasks.len());
            sc.tasks.push(t);
        }
        sc.tasks_complete = true;
        sc.tasks_truncated = false;
    }
    a.apply_snapshot(s, 7);
    assert!(!a.slice_loading && a.refresh_ms == 7);
    assert_eq!(a.snap.scopes.len(), others_before, "other scopes are kept");
    let (complete, shown, total) = { let m = &a.snap.scopes["atlas"]; (m.tasks_complete, m.tasks.len() as u64, m.totals.tasks) };
    assert!(complete && shown == total);
    let f = frame(&mut a, 130, 20);
    assert!(f.contains(&format!("all {total} tasks loaded")), "banner must say all tasks are loaded:\n{f}");
    // a normal (bounded) snapshot arriving while atlas is open must not downgrade the full list
    a.apply_snapshot(sample(), 9);
    assert!(a.snap.scopes["atlas"].tasks_complete);
}
#[test]
fn bounded_list_is_announced_not_silent() {
    let mut a = app();
    a.open_product("beacon"); // no Store in tests: stays on the bounded sample list
    let sc = &a.snap.scopes["beacon"];
    assert!(sc.tasks_truncated && !sc.tasks_complete);
    let f = frame(&mut a, 130, 20);
    assert!(f.contains("bounded list:") || f.contains("file snapshot"), "a cut list must be announced:\n{f}");
}
#[test]
fn completed_column_is_hidden_by_default_and_toggles_with_c() {
    let mut a = app();
    a.open_product("harness");
    keys(&mut a, "tab");
    assert!(!frame(&mut a, 150, 20).contains("completed ("));
    keys(&mut a, "c");
    assert!(frame(&mut a, 150, 20).contains("completed ("));
}

#[test]
fn orphaned_group_is_visible_in_the_overview_not_hidden() {
    let mut a = app();
    let f = frame(&mut a, 140, 34);
    assert!(f.contains("ORPHANED"), "overview lacks the orphaned section:\n{f}");
    for id in ["legacy-billing", "desktop-app", "module-split"] {
        assert!(f.contains(id), "orphaned group {id} is hidden");
    }
    assert!(f.contains("3 orphaned"), "header should count the orphaned groups");
}
#[test]
fn orphan_screen_lists_prds_epics_stories_and_does_not_mix_with_products() {
    let mut a = app();
    // select the first orphan row (after the products and the header row) and open it
    let rows = a.core_rows();
    let first_orphan = rows.iter().position(|r| matches!(r, zener::app::CoreRow::Orphan(_))).expect("orphan rows");
    a.core_sel[0] = first_orphan;
    keys(&mut a, "enter");
    assert!(matches!(a.screen, zener::app::Screen::Orphan(_)));
    let f = frame(&mut a, 140, 30);
    assert!(f.contains("was removed") && f.contains("PRD") && f.contains("EPIC") && f.contains("STORY"), "{f}");
    keys(&mut a, "esc");
    assert!(matches!(a.screen, zener::app::Screen::Core));
}
#[test]
fn j_k_in_the_first_pane_never_rests_on_the_orphaned_header() {
    let mut a = app();
    let n = a.core_rows().len();
    for _ in 0..n + 2 {
        keys(&mut a, "j");
        assert_ne!(a.core_rows()[a.core_sel[0]], zener::app::CoreRow::OrphanHeader);
    }
    for _ in 0..n + 2 {
        keys(&mut a, "k");
        assert_ne!(a.core_rows()[a.core_sel[0]], zener::app::CoreRow::OrphanHeader);
    }
}
