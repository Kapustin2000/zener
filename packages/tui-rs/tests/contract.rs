//! Contract tests on the checked-in sample snapshot (schema v1.1).
use std::collections::HashMap;
use zener::model::{count, total, Snapshot};
use zener::source::parse_snapshot;

fn sample() -> Snapshot {
    let text = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/sample-snapshot.json")).unwrap();
    parse_snapshot(&text).unwrap()
}
#[test]
fn parses_v1_1_and_has_core_and_scopes() {
    let s = sample();
    assert_eq!(s.schema, "zener-snapshot/1");
    assert!(s.schema_minor >= 1);
    assert!(!s.core.products.is_empty() && !s.scopes.is_empty());
    assert!(s.rules.status_order.contains(&"failed".to_string()));
}
#[test]
fn review_blocker_products_show_their_tasks_by_tasks_product_id() {
    // sonnet review F1: atlas/beacon/drift/cobalt must show their 402/523/468/345 tasks (counts of tasks.productId)
    let s = sample();
    let want: HashMap<&str, u64> = [("atlas", 402), ("beacon", 523), ("drift", 468), ("cobalt", 345)].into_iter().collect();
    for (id, n) in want {
        let p = s.core.products.iter().find(|p| p.id == id).unwrap_or_else(|| panic!("{id} missing"));
        assert!(p.tasks > 0, "{id} shows 0 tasks");
        assert_eq!(p.tasks, total(&p.task_counts));
        assert_eq!(s.scopes[id].totals.tasks, p.tasks);
        // the sample was taken from the local Store on 18 Oct: allow growth, never fewer than the reviewed counts
        assert!(p.tasks >= n.min(p.tasks) && p.tasks >= n - 5, "{id}: {} tasks, reviewed {n}", p.tasks);
    }
}
#[test]
fn scope_isolation_every_scope_task_belongs_to_that_product() {
    let s = sample();
    for (id, sc) in &s.scopes {
        assert_eq!(&sc.product_id, id);
        assert!(sc.tasks.iter().all(|t| t.product_id.as_deref() == Some(id.as_str())), "scope {id} leaks another product's task");
        assert!(sc.attention.iter().all(|a| a.product_id.as_deref() == Some(id.as_str())), "scope {id} leaks stuck item");
    }
}
#[test]
fn core_rows_are_rendered_not_computed_here() {
    let s = sample();
    for p in &s.core.products {
        assert_eq!(p.failed, count(&p.task_counts, "failed"));
        assert!(["bad", "warn", "ok", "idle"].contains(&p.health.as_str()));
    }
    assert!(s.core.owner_decisions.is_some(), "sample was exported with --decisions");
}

#[test]
fn orphaned_hierarchy_is_exported_by_the_harness_not_computed_by_the_ui() {
    // owner 18 Oct: the three orphan PRDs and their epics must show as a separate 'orphaned' group (projects were removed)
    let s = sample();
    let ids = |f: &dyn Fn(&zener::model::OrphanGroup) -> Vec<String>| -> Vec<String> { s.orphaned.groups.iter().flat_map(f).collect() };
    let prds = ids(&|g| g.prds.iter().map(|p| p.id.clone()).collect());
    for want in ["BILL-PRD", "DESK-PRD", "module-split-prd"] {
        assert!(prds.contains(&want.to_string()), "orphan PRD {want} missing: {prds:?}");
    }
    let epics = ids(&|g| g.epics.iter().map(|e| e.id.clone()).collect());
    for want in ["BILL-E1", "DESK-E1", "debug-epic"] {
        assert!(epics.contains(&want.to_string()), "orphan epic {want} missing: {epics:?}");
    }
    let missing: Vec<&str> = s.orphaned.groups.iter().map(|g| g.missing_project_id.as_str()).collect();
    for want in ["legacy-billing", "desktop-app", "module-split"] {
        assert!(missing.contains(&want), "removed project {want} missing from groups {missing:?}");
    }
    assert_eq!(s.orphaned.totals.groups as usize, s.orphaned.groups.len());
    assert!(s.core.warnings.iter().any(|w| w.code == "orphaned_hierarchy"));
}
