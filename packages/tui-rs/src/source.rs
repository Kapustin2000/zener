//! Where data comes from: ONLY the harness. The snapshot (`observe snapshot --json`, state tables) or a snapshot file; the
//! per-task detail on demand (`observe task --task-id ID --json`, task_state_events by task id). Never the database directly.
use crate::model::{Snapshot, TaskDetail};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Instant;

#[derive(Clone, Debug)]
pub struct Source {
    pub root: PathBuf,
    pub file: Option<PathBuf>,
    pub decisions: Option<PathBuf>,
}

/// Walk up from `start` to the repo root (the dir that has packages/cli/harness.ts).
pub fn find_root(start: &Path) -> Option<PathBuf> {
    let mut cur = Some(start);
    while let Some(d) = cur {
        if d.join("packages/cli/harness.ts").is_file() {
            return Some(d.to_path_buf());
        }
        cur = d.parent();
    }
    None
}

fn run_harness(root: &Path, args: &[&str]) -> Result<String, String> {
    let out = Command::new("node")
        .arg(root.join("packages/cli/harness.ts"))
        .args(args)
        .current_dir(root)
        .output()
        .map_err(|e| format!("cannot run node: {e}"))?;
    if !out.status.success() {
        return Err(format!("harness exited {}: {}", out.status, String::from_utf8_lossy(&out.stderr).lines().last().unwrap_or("")));
    }
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    text.lines().find(|l| l.starts_with('{')).map(|l| l.to_string()).ok_or_else(|| "harness printed no JSON".to_string())
}

pub fn parse_snapshot(text: &str) -> Result<Snapshot, String> {
    let s: Snapshot = serde_json::from_str(text).map_err(|e| format!("bad snapshot: {e}"))?;
    if s.schema != "zener-snapshot/1" {
        return Err(format!("unsupported snapshot schema '{}'", s.schema));
    }
    Ok(s)
}

impl Source {
    /// One snapshot and how long it took (ms). `slice` = a per-product slice with the COMPLETE task list of that product.
    pub fn snapshot(&self, slice: Option<&str>) -> Result<(Snapshot, u128), String> {
        let t = Instant::now();
        let text = match &self.file {
            Some(f) => std::fs::read_to_string(f).map_err(|e| format!("cannot read {}: {e}", f.display()))?,
            None => {
                let mut args = vec!["observe", "snapshot", "--json"];
                if let Some(id) = slice {
                    args.push("--slice");
                    args.push(id);
                }
                let dec = self.decisions.as_ref().map(|d| d.to_string_lossy().to_string());
                if let Some(d) = dec.as_deref() {
                    args.push("--decisions");
                    args.push(d);
                }
                run_harness(&self.root, &args)?
            }
        };
        let snap = parse_snapshot(text.lines().find(|l| l.starts_with('{')).unwrap_or(&text))?;
        Ok((snap, t.elapsed().as_millis()))
    }
    /// On-demand task detail. Called only when a task is opened.
    pub fn task(&self, id: &str) -> Result<TaskDetail, String> {
        let text = run_harness(&self.root, &["observe", "task", "--task-id", id, "--json"])?;
        serde_json::from_str(&text).map_err(|e| format!("bad task detail: {e}"))
    }
}
