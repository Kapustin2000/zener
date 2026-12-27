//! Application state and input handling. No data logic: every number shown comes from the snapshot.
use crate::model::{Group, Scope, Snapshot, Task, TaskDetail};
use crate::source::Source;
use crate::timefmt::parse_iso;
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use ratatui::layout::Rect;
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};

#[derive(Clone, Debug, PartialEq)]
pub enum Screen {
    Core,
    Product(String),
    /// An orphaned group: the removed project's id.
    Orphan(String),
}
/// A row of the overview's first pane: a product, or the separate ORPHANED section (header + one row per removed project).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum CoreRow {
    Product(usize),
    OrphanHeader,
    Orphan(usize),
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Tab {
    Tree,
    Board,
}
pub enum Msg {
    Snapshot(Result<(Snapshot, u128), String>),
    Task(String, Result<TaskDetail, String>),
}
pub enum DetailState {
    Loading,
    Ready(Box<TaskDetail>),
    Failed(String),
}
pub struct TaskView {
    pub id: String,
    pub title: String,
    pub status: String,
    pub state: DetailState,
    /// 0 Card, 1 History, 2 Graph
    pub tab: usize,
    pub scroll: u16,
    pub hscroll: u16,
}
#[derive(Clone, Debug)]
pub enum Hit {
    CoreRow(usize),
    Group(usize),
    Card(usize, usize),
    Tab(Tab),
}
pub struct App {
    pub snap: Snapshot,
    pub screen: Screen,
    pub locked: bool,
    pub tab: Tab,
    // core overview
    pub core_pane: usize,
    pub core_sel: [usize; 3],
    pub core_follow: bool,
    pub orphan_sel: usize,
    // product view
    pub group: usize,
    pub col: usize,
    pub row: Vec<usize>,
    pub task: Option<TaskView>,
    pub help: bool,
    pub quit: bool,
    pub refresh_ms: u128,
    pub status: String,
    pub hits: Vec<(Rect, Hit)>,
    /// Fixed "now" (epoch s) for deterministic --once frames; None = wall clock.
    pub fixed_now: Option<i64>,
    pub source: Arc<Source>,
    pub tx: Option<Sender<Msg>>,
    /// Block on task loading (--once frames).
    pub sync_tasks: bool,
    pub show_completed: bool,
    /// Shared with the refresh thread (see SliceTarget).
    pub slice_target: SliceTarget,
    /// A per-product slice is being fetched (the board says so instead of silently showing a bounded list).
    pub slice_loading: bool,
}

pub const COLUMNS: [&str; 6] = ["proposed", "ready", "dispatched", "blocked", "failed", "completed"];

/// What the background refresh thread should fetch: None = the normal snapshot, Some(id) = the per-product slice (complete task list).
pub type SliceTarget = Arc<Mutex<Option<String>>>;

impl App {
    pub fn new(snap: Snapshot, source: Arc<Source>, tx: Option<Sender<Msg>>) -> App {
        App {
            snap, screen: Screen::Core, locked: false, tab: Tab::Tree, core_pane: 0, core_sel: [0; 3], core_follow: false, orphan_sel: 0, group: 0, col: 0, row: vec![0; 6],
            task: None, help: false, quit: false, refresh_ms: 0, status: String::new(), hits: vec![], fixed_now: None, source, tx, sync_tasks: false, show_completed: false,
            slice_target: Arc::new(Mutex::new(None)), slice_loading: false,
        }
    }
    pub fn now(&self) -> i64 {
        self.fixed_now.unwrap_or_else(|| std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0))
    }
    pub fn snapshot_now(&self) -> i64 {
        parse_iso(&self.snap.generated_at).unwrap_or(0)
    }
    pub fn scope(&self) -> Option<&Scope> {
        match &self.screen {
            Screen::Product(id) => self.snap.scopes.get(id),
            Screen::Core | Screen::Orphan(_) => None,
        }
    }
    /// The product's groups with a virtual "whole product" entry at index 0 (the view renders `group`==0 as the product itself).
    pub fn selected_group(&self) -> Option<&Group> {
        let s = self.scope()?;
        if self.group == 0 { None } else { s.groups.get(self.group - 1) }
    }
    /// Tasks of the current board column, filtered by the selected group (a filter on render data, not a rule).
    pub fn column_tasks(&self, col: usize) -> Vec<&Task> {
        let Some(s) = self.scope() else { return vec![] };
        let status = self.columns().get(col).copied().unwrap_or("proposed");
        s.tasks.iter().filter(|t| t.status == status).filter(|t| match self.selected_group() {
            None => true,
            Some(g) => match g.kind.as_str() {
                "no-project" => t.project_id.is_none() && t.orphan_project_id.is_none(),
                "orphaned-project" => t.orphan_project_id == g.project_id,
                _ => t.project_id == g.project_id,
            },
        }).collect()
    }
    /// Board columns currently shown (`completed` is hidden unless toggled with `c`).
    pub fn columns(&self) -> Vec<&'static str> {
        COLUMNS.iter().copied().filter(|c| self.show_completed || *c != "completed").collect()
    }
    /// Fetch a snapshot in the background (full or per-product slice) and deliver it as Msg::Snapshot.
    pub fn fetch_in_background(&mut self, slice: Option<String>) {
        *self.slice_target.lock().unwrap() = slice.clone();
        if self.source.file.is_some() {
            return; // a file snapshot cannot be sliced: the board says it is bounded
        }
        if self.sync_tasks {
            if let Ok((s, ms)) = self.source.snapshot(slice.as_deref()) {
                self.apply_snapshot(s, ms);
            }
            return;
        }
        if let Some(tx) = &self.tx {
            self.slice_loading = slice.is_some();
            let (tx, src) = (tx.clone(), self.source.clone());
            std::thread::spawn(move || {
                let _ = tx.send(Msg::Snapshot(src.snapshot(slice.as_deref())));
            });
        }
    }
    pub fn open_product(&mut self, id: &str) {
        if self.select_product(id) {
            self.fetch_in_background(Some(id.to_string()));
        }
    }
    /// Switch to a product without fetching (used when its slice is already loaded).
    pub fn select_product(&mut self, id: &str) -> bool {
        if self.snap.scopes.contains_key(id) {
            self.screen = Screen::Product(id.to_string());
            self.tab = Tab::Tree;
            self.group = 0;
            self.col = 0;
            self.row = vec![0; 6];
            self.task = None;
            true
        } else {
            false
        }
    }
    /// Rows of the overview's first pane: products, then (when the harness reports any) the ORPHANED section.
    pub fn core_rows(&self) -> Vec<CoreRow> {
        let mut rows: Vec<CoreRow> = (0..self.snap.core.products.len()).map(CoreRow::Product).collect();
        if !self.snap.orphaned.groups.is_empty() {
            rows.push(CoreRow::OrphanHeader);
            rows.extend((0..self.snap.orphaned.groups.len()).map(CoreRow::Orphan));
        }
        rows
    }
    pub fn open_orphan(&mut self, project_id: &str) {
        if self.snap.orphaned.groups.iter().any(|g| g.missing_project_id == project_id) {
            self.screen = Screen::Orphan(project_id.to_string());
            self.orphan_sel = 0;
            self.task = None;
        }
    }
    /// The orphan screen's list: PRDs, epics, stories, then tasks of the group (kind tag, id, name, status).
    pub fn orphan_items(&self, project_id: &str) -> Vec<(&'static str, String, String, String)> {
        let Some(g) = self.snap.orphaned.groups.iter().find(|g| g.missing_project_id == project_id) else { return vec![] };
        let mut v: Vec<(&'static str, String, String, String)> = vec![];
        v.extend(g.prds.iter().map(|p| ("PRD", p.id.clone(), p.name.clone(), p.status.clone())));
        v.extend(g.epics.iter().map(|e| ("EPIC", e.id.clone(), e.name.clone(), e.status.clone())));
        v.extend(g.stories.iter().map(|x| ("STORY", x.id.clone(), x.title.clone(), x.status.clone())));
        v.extend(g.tasks.iter().map(|t| ("TASK", t.id.clone(), t.title.clone(), t.status.clone())));
        v
    }
    pub fn up(&mut self) {
        if self.locked {
            return;
        }
        if self.task.is_some() {
            self.task = None;
        } else {
            self.screen = Screen::Core;
            self.fetch_in_background(None);
        }
    }
    /// Merge rules: a slice replaces `core` and ITS scope and keeps the other (bounded) scopes; a normal snapshot replaces everything
    /// except the full scope of the product that is open right now (it must not be downgraded to a bounded list).
    pub fn apply_snapshot(&mut self, snap: Snapshot, ms: u128) {
        self.refresh_ms = ms;
        let target = self.slice_target.lock().unwrap().clone();
        if let Some(id) = snap.slice.clone() {
            if target.as_deref() == Some(id.as_str()) {
                self.slice_loading = false;
                let mut merged = std::mem::take(&mut self.snap);
                merged.generated_at = snap.generated_at;
                merged.freshness = snap.freshness;
                merged.rules = snap.rules;
                merged.core = snap.core;
                merged.scopes.extend(snap.scopes);
                self.snap = merged;
            }
            return self.after_snapshot();
        }
        let keep = target.and_then(|id| self.snap.scopes.get(&id).filter(|s| s.tasks_complete).cloned().map(|s| (id, s)));
        self.snap = snap;
        if let Some((id, sc)) = keep {
            self.snap.scopes.insert(id, sc);
        }
        self.after_snapshot();
    }
    fn after_snapshot(&mut self) {
        if let Screen::Product(id) = &self.screen
            && !self.snap.scopes.contains_key(id)
        {
            self.screen = Screen::Core;
        }
    }
    pub fn open_task(&mut self, t: &Task) {
        self.task = Some(TaskView { id: t.id.clone(), title: t.title.clone(), status: t.status.clone(), state: DetailState::Loading, tab: 0, scroll: 0, hscroll: 0 });
        if self.sync_tasks {
            let r = self.source.task(&t.id);
            self.finish_task(&t.id.clone(), r);
        } else if let Some(tx) = &self.tx {
            let (tx, src, id) = (tx.clone(), self.source.clone(), t.id.clone());
            std::thread::spawn(move || {
                let r = src.task(&id);
                let _ = tx.send(Msg::Task(id, r));
            });
        }
    }
    pub fn finish_task(&mut self, id: &str, r: Result<TaskDetail, String>) {
        if let Some(tv) = &mut self.task
            && tv.id == id
        {
            {
                tv.state = match r {
                    Ok(d) => {
                        tv.title = d.task.title.clone();
                        tv.status = d.task.status.clone();
                        DetailState::Ready(Box::new(d))
                    }
                    Err(e) => DetailState::Failed(e),
                };
            }
        }
    }

    pub fn on_mouse(&mut self, m: MouseEvent) {
        if let MouseEventKind::Down(MouseButton::Left) = m.kind {
            if self.task.is_some() || self.help {
                return;
            }
            let hit = self.hits.iter().rev().find(|(r, _)| m.column >= r.x && m.column < r.x + r.width && m.row >= r.y && m.row < r.y + r.height).map(|(_, h)| h.clone());
            match hit {
                Some(Hit::CoreRow(i)) => {
                    self.core_pane = 0;
                    self.core_sel[0] = i;
                    match self.core_rows().get(i).copied() {
                        Some(CoreRow::Product(pi)) => {
                            if let Some(p) = self.snap.core.products.get(pi) {
                                let id = p.id.clone();
                                self.open_product(&id);
                            }
                        }
                        Some(CoreRow::Orphan(oi)) => {
                            if let Some(g) = self.snap.orphaned.groups.get(oi) {
                                let id = g.missing_project_id.clone();
                                self.open_orphan(&id);
                            }
                        }
                        _ => {}
                    }
                }
                Some(Hit::Group(i)) => self.group = i,
                Some(Hit::Tab(t)) => self.tab = t,
                Some(Hit::Card(c, r)) => {
                    self.col = c;
                    self.row[c] = r;
                    let t = self.column_tasks(c).get(r).map(|t| (*t).clone());
                    if let Some(t) = t {
                        self.open_task(&t);
                    }
                }
                None => {}
            }
        }
    }

    pub fn on_key(&mut self, k: KeyEvent) {
        let code = k.code;
        if code == KeyCode::Char('c') && k.modifiers.contains(KeyModifiers::CONTROL) {
            self.quit = true;
            return;
        }
        if self.help {
            self.help = false;
            return;
        }
        if self.task.is_some() {
            return self.task_key(code);
        }
        match code {
            KeyCode::Char('q') => self.quit = true,
            KeyCode::Char('?') => self.help = true,
            KeyCode::Char('u') => self.up(),
            KeyCode::Char('c') if matches!(self.screen, Screen::Product(_)) => {
                self.show_completed = !self.show_completed;
                self.col = self.col.min(self.columns().len() - 1);
            }
            KeyCode::Char('r') => self.status = "refresh runs every 5-10 s on its own".into(),
            _ => match self.screen.clone() {
                Screen::Core => self.core_key(code),
                Screen::Product(_) => self.product_key(code),
                Screen::Orphan(id) => self.orphan_key(code, &id),
            },
        }
    }
    fn core_key(&mut self, code: KeyCode) {
        let lens = [self.core_rows().len(), self.core_stuck_len(), self.snap.core.owner_decisions.as_ref().map(|d| d.len()).unwrap_or(0)];
        let p = self.core_pane;
        match code {
            KeyCode::Tab => self.core_pane = (p + 1) % 4,
            KeyCode::BackTab => self.core_pane = (p + 3) % 4,
            KeyCode::Char('l') | KeyCode::Right => self.core_pane = (p + 1).min(3),
            KeyCode::Char('h') | KeyCode::Left => self.core_pane = p.saturating_sub(1),
            KeyCode::Char('1') => self.core_pane = 0,
            KeyCode::Char('2') => self.core_pane = 1,
            KeyCode::Char('3') => self.core_pane = 2,
            KeyCode::Char('4') => self.core_pane = 3,
            KeyCode::Char('s') => {
                self.core_follow = !self.core_follow;
                self.core_sel[1] = 0;
            }
            KeyCode::Char('j') | KeyCode::Down if p < 3 => {
                self.core_sel[p] = (self.core_sel[p] + 1).min(lens[p].saturating_sub(1));
                if p == 0 {
                    self.skip_header(1);
                    self.core_sel[1] = 0;
                }
            }
            KeyCode::Char('k') | KeyCode::Up if p < 3 => {
                self.core_sel[p] = self.core_sel[p].saturating_sub(1);
                if p == 0 {
                    self.skip_header(-1);
                    self.core_sel[1] = 0;
                }
            }
            KeyCode::Char('g') if p < 3 => self.core_sel[p] = 0,
            KeyCode::Char('G') if p < 3 => self.core_sel[p] = lens[p].saturating_sub(1),
            KeyCode::Enter => {
                if p == 0
                    && let Some(CoreRow::Orphan(oi)) = self.core_rows().get(self.core_sel[0]).copied()
                {
                    {
                        if let Some(g) = self.snap.orphaned.groups.get(oi) {
                            let id = g.missing_project_id.clone();
                            self.open_orphan(&id);
                        }
                        return;
                    }
                }
                let id = match p {
                    0 => match self.core_rows().get(self.core_sel[0]).copied() {
                        Some(CoreRow::Product(pi)) => self.snap.core.products.get(pi).map(|x| x.id.clone()),
                        _ => None,
                    },
                    1 => self.core_stuck_items().get(self.core_sel[1]).and_then(|x| x.product_id.clone()),
                    2 => self.snap.core.owner_decisions.as_ref().and_then(|d| d.get(self.core_sel[2])).and_then(|d| d.product_id.clone()),
                    _ => None,
                };
                if let Some(id) = id {
                    self.open_product(&id);
                }
            }
            _ => {}
        }
    }
    /// The "stuck" pane list: the global list, or (follow mode) only the selected product's. Filtering a rendered list, not a rule.
    pub fn core_stuck_items(&self) -> Vec<&crate::model::Stuck> {
        let sel = match self.core_rows().get(self.core_sel[0]).copied() {
            Some(CoreRow::Product(pi)) => self.snap.core.products.get(pi).map(|p| p.id.as_str()),
            _ => None,
        };
        self.snap.core.stuck.iter().filter(|s| !self.core_follow || sel.is_none() || s.product_id.as_deref() == sel).collect()
    }
    fn skip_header(&mut self, dir: i64) {
        let rows = self.core_rows();
        if rows.get(self.core_sel[0]) == Some(&CoreRow::OrphanHeader) {
            let next = self.core_sel[0] as i64 + dir;
            if next >= 0 && (next as usize) < rows.len() {
                self.core_sel[0] = next as usize;
            } else {
                self.core_sel[0] = (self.core_sel[0] as i64 - dir).max(0) as usize;
            }
        }
    }
    fn core_stuck_len(&self) -> usize {
        self.core_stuck_items().len()
    }
    fn product_key(&mut self, code: KeyCode) {
        let ngroups = self.scope().map(|s| s.groups.len() + 1).unwrap_or(1);
        match code {
            KeyCode::Char('1') => self.tab = Tab::Tree,
            KeyCode::Char('2') => self.tab = Tab::Board,
            KeyCode::Tab => self.tab = if self.tab == Tab::Tree { Tab::Board } else { Tab::Tree },
            KeyCode::Esc => self.up(),
            _ => match self.tab {
                Tab::Tree => match code {
                    KeyCode::Char('j') | KeyCode::Down => self.group = (self.group + 1).min(ngroups - 1),
                    KeyCode::Char('k') | KeyCode::Up => self.group = self.group.saturating_sub(1),
                    KeyCode::Char('g') => self.group = 0,
                    KeyCode::Char('G') => self.group = ngroups - 1,
                    KeyCode::Enter | KeyCode::Char('l') | KeyCode::Right => self.tab = Tab::Board,
                    _ => {}
                },
                Tab::Board => {
                    let len = self.column_tasks(self.col).len();
                    let ncols = self.columns().len();
                    match code {
                        KeyCode::Char('l') | KeyCode::Right => self.col = (self.col + 1).min(ncols - 1),
                        KeyCode::Char('h') | KeyCode::Left => {
                            if self.col == 0 { self.tab = Tab::Tree } else { self.col -= 1 }
                        }
                        KeyCode::Char('j') | KeyCode::Down => self.row[self.col] = (self.row[self.col] + 1).min(len.saturating_sub(1)),
                        KeyCode::Char('k') | KeyCode::Up => self.row[self.col] = self.row[self.col].saturating_sub(1),
                        KeyCode::Char('g') => self.row[self.col] = 0,
                        KeyCode::Char('G') => self.row[self.col] = len.saturating_sub(1),
                        KeyCode::Enter => {
                            let t = self.column_tasks(self.col).get(self.row[self.col]).map(|t| (*t).clone());
                            if let Some(t) = t {
                                self.open_task(&t);
                            }
                        }
                        _ => {}
                    }
                }
            },
        }
    }
    fn orphan_key(&mut self, code: KeyCode, id: &str) {
        let items = self.orphan_items(id);
        match code {
            KeyCode::Char('j') | KeyCode::Down => self.orphan_sel = (self.orphan_sel + 1).min(items.len().saturating_sub(1)),
            KeyCode::Char('k') | KeyCode::Up => self.orphan_sel = self.orphan_sel.saturating_sub(1),
            KeyCode::Char('g') => self.orphan_sel = 0,
            KeyCode::Char('G') => self.orphan_sel = items.len().saturating_sub(1),
            KeyCode::Esc | KeyCode::Char('h') | KeyCode::Left => self.up(),
            KeyCode::Enter => {
                if let Some(("TASK", tid, title, status)) = items.get(self.orphan_sel).map(|(a, b, c, d)| (*a, b.clone(), c.clone(), d.clone())) {
                    let t = Task { id: tid, title, status, ..Default::default() };
                    self.open_task(&t);
                }
            }
            _ => {}
        }
    }
    fn task_key(&mut self, code: KeyCode) {
        let Some(tv) = &mut self.task else { return };
        match code {
            KeyCode::Esc | KeyCode::Char('q') | KeyCode::Backspace => self.task = None,
            KeyCode::Tab | KeyCode::Char('l') | KeyCode::Right => {
                tv.tab = (tv.tab + 1) % 3;
                tv.scroll = 0;
                tv.hscroll = 0;
            }
            KeyCode::BackTab | KeyCode::Char('h') | KeyCode::Left => {
                tv.tab = (tv.tab + 2) % 3;
                tv.scroll = 0;
            }
            KeyCode::Char('1') => tv.tab = 0,
            KeyCode::Char('2') => tv.tab = 1,
            KeyCode::Char('3') => tv.tab = 2,
            KeyCode::Char('j') | KeyCode::Down => tv.scroll = tv.scroll.saturating_add(1),
            KeyCode::Char('k') | KeyCode::Up => tv.scroll = tv.scroll.saturating_sub(1),
            KeyCode::Char('L') => tv.hscroll = tv.hscroll.saturating_add(8),
            KeyCode::Char('H') => tv.hscroll = tv.hscroll.saturating_sub(8),
            KeyCode::PageDown | KeyCode::Char(' ') => tv.scroll = tv.scroll.saturating_add(10),
            KeyCode::PageUp => tv.scroll = tv.scroll.saturating_sub(10),
            KeyCode::Char('g') => tv.scroll = 0,
            _ => {}
        }
    }
}

/// "tab,j,enter,esc,type:abc,ctrl-c" -> key events (for --once frames).
pub fn parse_script(s: &str) -> Result<Vec<KeyEvent>, String> {
    let mut out = vec![];
    for tok in s.split(',').map(str::trim).filter(|t| !t.is_empty()) {
        let k = |c: KeyCode| KeyEvent::new(c, KeyModifiers::NONE);
        if let Some(rest) = tok.strip_prefix("type:") {
            out.extend(rest.chars().map(|c| k(KeyCode::Char(c))));
            continue;
        }
        out.push(match tok {
            "tab" => k(KeyCode::Tab),
            "shift-tab" => k(KeyCode::BackTab),
            "enter" => k(KeyCode::Enter),
            "esc" => k(KeyCode::Esc),
            "up" => k(KeyCode::Up),
            "down" => k(KeyCode::Down),
            "left" => k(KeyCode::Left),
            "right" => k(KeyCode::Right),
            "space" => k(KeyCode::Char(' ')),
            "backspace" => k(KeyCode::Backspace),
            "pageup" => k(KeyCode::PageUp),
            "pagedown" => k(KeyCode::PageDown),
            "ctrl-c" => KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL),
            t if t.chars().count() == 1 => k(KeyCode::Char(t.chars().next().unwrap())),
            t => return Err(format!("unknown key token '{t}'")),
        });
    }
    Ok(out)
}
