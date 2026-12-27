//! zener — ratatui front-end for the harness snapshot. Read-only: no Store access, no event_stream.
//!   zener [--snapshot FILE] [--product ID] [--refresh S] [--max-seconds S] [--decisions FILE] [--root DIR]
//!   zener --once [--keys "tab,j,enter"] [--cols N --rows N] [...]   one deterministic text frame to stdout (no TTY needed)
use zener::app::{parse_script, App, Msg};
use zener::{model, ui};
use crossterm::event::{self, DisableMouseCapture, EnableMouseCapture, Event, KeyEventKind};
use crossterm::execute;
use ratatui::backend::TestBackend;
use ratatui::Terminal;
use zener::source::{find_root, Source};
use std::path::PathBuf;
use std::sync::mpsc::channel;
use std::sync::Arc;
use std::time::{Duration, Instant};

struct Args {
    snapshot: Option<PathBuf>,
    product: Option<String>,
    once: bool,
    keys: String,
    cols: u16,
    rows: u16,
    refresh: u64,
    max_seconds: u64,
    decisions: Option<PathBuf>,
    root: Option<PathBuf>,
    open_task: Option<String>,
}
fn parse_args() -> Result<Args, String> {
    let mut a = Args { snapshot: None, product: None, once: false, keys: String::new(), cols: 120, rows: 34, refresh: 10, max_seconds: 300, decisions: None, root: None, open_task: None };
    let mut it = std::env::args().skip(1);
    while let Some(x) = it.next() {
        let mut val = |name: &str| it.next().ok_or(format!("{name} needs a value"));
        match x.as_str() {
            "--snapshot" => a.snapshot = Some(val("--snapshot")?.into()),
            "--product" => a.product = Some(val("--product")?),
            "--once" => a.once = true,
            "--keys" => a.keys = val("--keys")?,
            "--cols" => a.cols = val("--cols")?.parse().map_err(|_| "--cols must be a number")?,
            "--rows" => a.rows = val("--rows")?.parse().map_err(|_| "--rows must be a number")?,
            "--refresh" => a.refresh = val("--refresh")?.parse().map_err(|_| "--refresh must be a number")?,
            "--max-seconds" => a.max_seconds = val("--max-seconds")?.parse().map_err(|_| "--max-seconds must be a number")?,
            "--decisions" => a.decisions = Some(val("--decisions")?.into()),
            "--root" => a.root = Some(val("--root")?.into()),
            "--open-task" => a.open_task = Some(val("--open-task")?),
            "--help" | "-h" => {
                println!("{}", include_str!("help.txt"));
                std::process::exit(0);
            }
            other => return Err(format!("unknown argument '{other}' (try --help)")),
        }
    }
    a.refresh = a.refresh.clamp(5, 60);
    Ok(a)
}

fn buffer_text(t: &Terminal<TestBackend>) -> String {
    let buf = t.backend().buffer();
    let w = buf.area.width as usize;
    let mut lines: Vec<String> = buf.content().chunks(w).map(|row| row.iter().map(|c| c.symbol()).collect::<String>().trim_end().to_string()).collect();
    while lines.last().map(|l| l.is_empty()).unwrap_or(false) {
        lines.pop();
    }
    lines.join("\n")
}

fn run() -> Result<(), String> {
    let args = parse_args()?;
    let cwd = std::env::current_dir().map_err(|e| e.to_string())?;
    let root = args.root.clone().or_else(|| find_root(&cwd)).ok_or("cannot find the harness root (packages/cli/harness.ts): run from the repo or pass --root DIR")?;
    let source = Arc::new(Source { root, file: args.snapshot.clone(), decisions: args.decisions.clone() });
    let locked_product = args.product.clone().filter(|p| p != "core");
    // a locked product starts with its per-product slice (complete task list); the overview starts with the normal snapshot
    let (snap, ms) = source.snapshot(locked_product.as_deref())?;
    let (tx, rx) = channel::<Msg>();
    let mut app = App::new(snap, source.clone(), Some(tx.clone()));
    app.refresh_ms = if args.once { 0 } else { ms };
    if let Some(p) = &args.product
        && p != "core"
    {
        {
            if !app.snap.scopes.contains_key(p) {
                let mut known: Vec<&String> = app.snap.scopes.keys().collect();
                known.sort();
                return Err(format!("unknown product '{p}' (known: {})", known.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", ")));
            }
            app.select_product(p);
            *app.slice_target.lock().unwrap() = Some(p.clone());
            app.locked = true;
        }
    }

    app.sync_tasks = args.once;
    if let Some(id) = &args.open_task {
        let t = model::Task { id: id.clone(), title: id.clone(), status: "?".into(), ..Default::default() };
        app.open_task(&t);
    }
    if args.once {
        app.fixed_now = Some(app.snapshot_now());
        app.sync_tasks = true;
        for k in parse_script(&args.keys)? {
            app.on_key(k);
            if app.quit {
                break;
            }
        }
        let mut term = Terminal::new(TestBackend::new(args.cols, args.rows)).map_err(|e| e.to_string())?;
        term.draw(|f| ui::draw(f, &mut app)).map_err(|e| e.to_string())?;
        println!("{}", buffer_text(&term));
        return Ok(());
    }

    // ---- interactive ----
    // --keys also works interactively: the scripted keys are applied first, then the user takes over (used for window screenshots)
    for k in parse_script(&args.keys)? {
        app.on_key(k);
    }
    let mut terminal = ratatui::init();
    let _ = execute!(std::io::stdout(), EnableMouseCapture);
    let started = Instant::now();
    let refresh = Duration::from_secs(args.refresh);
    {
        // background refresh: the only periodic work (5-10 s), never faster
        let (tx2, src, target) = (tx.clone(), source.clone(), app.slice_target.clone());
        std::thread::spawn(move || loop {
            std::thread::sleep(refresh);
            let slice = target.lock().unwrap().clone();
            if tx2.send(Msg::Snapshot(src.snapshot(slice.as_deref()))).is_err() {
                break;
            }
        });
    }
    let mut dirty = true;
    let result: Result<(), String> = loop {
        if dirty {
            if let Err(e) = terminal.draw(|f| ui::draw(f, &mut app)) {
                break Err(e.to_string());
            }
            dirty = false;
        }
        if app.quit || started.elapsed().as_secs() >= args.max_seconds {
            break Ok(());
        }
        match event::poll(Duration::from_millis(250)) {
            Ok(true) => match event::read() {
                Ok(Event::Key(k)) if k.kind == KeyEventKind::Press => {
                    app.on_key(k);
                    dirty = true;
                }
                Ok(Event::Mouse(m)) => {
                    app.on_mouse(m);
                    dirty = true;
                }
                Ok(Event::Resize(_, _)) => dirty = true,
                Ok(_) => {}
                Err(e) => break Err(e.to_string()),
            },
            Ok(false) => {}
            Err(e) => break Err(e.to_string()),
        }
        while let Ok(m) = rx.try_recv() {
            match m {
                Msg::Snapshot(Ok((s, ms))) => {
                    app.status.clear();
                    app.apply_snapshot(s, ms);
                }
                Msg::Snapshot(Err(e)) => app.status = format!("refresh failed (showing last good): {e}"),
                Msg::Task(id, r) => app.finish_task(&id, r),
            }
            dirty = true;
        }
    };
    let _ = execute!(std::io::stdout(), DisableMouseCapture);
    ratatui::restore();
    result
}

fn main() {
    if let Err(e) = run() {
        eprintln!("zener: {e}");
        std::process::exit(2);
    }
}
