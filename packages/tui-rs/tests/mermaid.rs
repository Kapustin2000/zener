//! Mermaid via `meraid` — ONLY as a test (dev-dependency): the dependency graph of a task, expressed as a Mermaid flowchart,
//! must render. The UI itself draws the graph with ratatui-flow.
use zener::model::TaskDetail;

#[test]
fn dependency_graph_renders_as_mermaid() {
    let d: TaskDetail = serde_json::from_str(&std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/task-detail-graph.json")).unwrap()).unwrap();
    assert!(d.graph.edges.len() >= 2);
    let id = |s: &str| format!("n{}", d.graph.nodes.iter().position(|n| n.id == s).unwrap());
    let mut src = String::from("graph LR\n");
    for n in &d.graph.nodes {
        src.push_str(&format!("  {}[\"{}\"]\n", id(&n.id), n.id.replace('"', "'")));
    }
    for e in &d.graph.edges {
        src.push_str(&format!("  {} --> {}\n", id(&e.from), id(&e.to)));
    }
    let out = meraid::render(&src, meraid::ThemeType::Mono).expect("meraid renders the flowchart");
    assert!(out.contains("final-regression"), "diagram lacks the task node:\n{out}");
    assert!(out.lines().count() > 3);
}
