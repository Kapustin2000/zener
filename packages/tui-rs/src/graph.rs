//! Own layered layout for task dependency graphs: the fallback when ratatui-flow cannot route every edge (it then replaces a
//! line with a letter glyph). Prerequisites are on the left, dependents on the right; edges between adjacent layers are drawn as
//! orthogonal lines with an arrow; longer edges are listed under the drawing, never silently dropped or replaced by letters.
use crate::model::Graph;
use crate::widgets::{bold, status_style, trunc};
use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::{Color, Style};

pub struct Placed {
    pub node: usize,
    pub rect: Rect,
}
pub struct SimpleLayout {
    pub width: u16,
    pub height: u16,
    pub nodes: Vec<Placed>,
    /// edges drawn as lines: (from node, to node)
    pub drawn: Vec<(usize, usize)>,
    /// edges spanning more than one layer, listed as text
    pub long: Vec<(usize, usize)>,
    pub layers: Vec<usize>,
    /// line cells: (x, y, glyph)
    pub cells: Vec<(u16, u16, char)>,
}

const BOX_H: u16 = 4;
const V_GAP: u16 = 1;

fn layers_of(g: &Graph) -> Vec<usize> {
    let idx = |id: &str| g.nodes.iter().position(|n| n.id == id);
    let edges: Vec<(usize, usize)> = g.edges.iter().filter_map(|e| Some((idx(&e.from)?, idx(&e.to)?))).collect();
    let mut layer = vec![0usize; g.nodes.len()];
    for _ in 0..g.nodes.len() {
        let mut changed = false;
        for &(a, b) in &edges {
            if layer[b] < layer[a] + 1 && layer[a] < g.nodes.len() {
                layer[b] = layer[a] + 1;
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
    layer
}

fn put(cells: &mut Vec<(u16, u16, char)>, x: u16, y: u16, c: char) {
    if let Some(e) = cells.iter_mut().find(|(cx, cy, _)| *cx == x && *cy == y) {
        if e.2 != '▶' && c != '─' {
            e.2 = c; // a junction/corner wins over a plain horizontal
        }
    } else {
        cells.push((x, y, c));
    }
}

pub fn layout(g: &Graph) -> SimpleLayout {
    let n = g.nodes.len();
    let layer = layers_of(g);
    let nlayers = layer.iter().copied().max().map(|m| m + 1).unwrap_or(1);
    let idx = |id: &str| g.nodes.iter().position(|x| x.id == id);
    let edges: Vec<(usize, usize)> = g.edges.iter().filter_map(|e| Some((idx(&e.from)?, idx(&e.to)?))).collect();
    // box widths per layer
    let box_w = |i: usize| -> u16 {
        let t = trunc(&g.nodes[i].title, 26).chars().count().max(g.nodes[i].status.chars().count()).max(trunc(&g.nodes[i].id, 24).chars().count() + 2);
        (t as u16) + 2
    };
    let mut lw = vec![8u16; nlayers];
    for i in 0..n {
        lw[layer[i]] = lw[layer[i]].max(box_w(i));
    }
    // order within a layer: alphabetical by id (stable, deterministic)
    let mut order: Vec<Vec<usize>> = vec![vec![]; nlayers];
    for i in 0..n {
        order[layer[i]].push(i);
    }
    for o in &mut order {
        o.sort_by(|a, b| g.nodes[*a].id.cmp(&g.nodes[*b].id));
    }
    // one lane (shared vertical bus) per TARGET node in the gap before it: all edges into the same node merge on it
    let mut lanes = vec![0u16; nlayers];
    let mut lane_of_target: Vec<Option<u16>> = vec![None; n];
    for &(a, b) in &edges {
        if layer[b] == layer[a] + 1 && lane_of_target[b].is_none() {
            lane_of_target[b] = Some(lanes[layer[a]]);
            lanes[layer[a]] += 1;
        }
    }
    let gap: Vec<u16> = lanes.iter().map(|l| (l + 3).max(7)).collect();
    let mut col_x = vec![0u16; nlayers];
    let mut x = 0u16;
    for l in 0..nlayers {
        col_x[l] = x;
        x += lw[l] + if l + 1 < nlayers { gap[l] } else { 0 };
    }
    let width = x;
    let height = order.iter().map(|o| o.len() as u16 * (BOX_H + V_GAP)).max().unwrap_or(BOX_H);
    let mut nodes = vec![];
    let mut rect_of = vec![Rect::default(); n];
    for (l, o) in order.iter().enumerate() {
        for (row, &i) in o.iter().enumerate() {
            let r = Rect { x: col_x[l], y: row as u16 * (BOX_H + V_GAP), width: lw[l], height: BOX_H };
            rect_of[i] = r;
            nodes.push(Placed { node: i, rect: r });
        }
    }
    let mut cells = vec![];
    let mut drawn = vec![];
    let mut long = vec![];
    let mut sorted = edges.clone();
    sorted.sort();
    // group the drawable edges by target
    let mut by_target: Vec<(usize, Vec<usize>)> = vec![];
    for (a, b) in sorted {
        if layer[b] != layer[a] + 1 {
            long.push((a, b));
            continue;
        }
        drawn.push((a, b));
        match by_target.iter_mut().find(|(t, _)| *t == b) {
            Some((_, v)) => v.push(a),
            None => by_target.push((b, vec![a])),
        }
    }
    for (b, sources) in by_target {
        let lb = layer[b];
        let la = lb - 1;
        let rb = rect_of[b];
        let lane_x = col_x[la] + lw[la] + 1 + lane_of_target[b].unwrap_or(0);
        let yt = rb.y + 1;
        let rows: Vec<u16> = sources.iter().map(|&a| rect_of[a].y + 1).collect();
        let (lo, hi) = (rows.iter().copied().chain([yt]).min().unwrap(), rows.iter().copied().chain([yt]).max().unwrap());
        for &a in &sources {
            let ra = rect_of[a];
            for xx in ra.x + ra.width..lane_x {
                put(&mut cells, xx, ra.y + 1, '─');
            }
        }
        for y in lo..=hi {
            let (up, down, left, right) = (y != lo, y != hi, rows.contains(&y), y == yt);
            let g = match (up, down, left, right) {
                (false, true, true, false) => '┐',
                (true, false, true, false) => '┘',
                (false, true, false, true) => '┌',
                (true, false, false, true) => '└',
                (true, true, true, false) => '┤',
                (true, true, false, true) => '├',
                (true, true, true, true) => '┼',
                (true, true, false, false) => '│',
                _ => '─',
            };
            put(&mut cells, lane_x, y, g);
        }
        for xx in lane_x + 1..rb.x.saturating_sub(1) {
            put(&mut cells, xx, yt, '─');
        }
        put(&mut cells, rb.x.saturating_sub(1), yt, '▶');
    }
    SimpleLayout { width, height, nodes, drawn, long, layers: layer, cells }
}

/// Draw the layout (plus the list of long edges) into `buf` (origin 0,0).
pub fn render(g: &Graph, l: &SimpleLayout, buf: &mut Buffer) {
    for (x, y, c) in &l.cells {
        if let Some(cell) = buf.cell_mut((*x, *y)) {
            cell.set_char(*c).set_style(Style::default().fg(Color::Gray));
        }
    }
    for p in &l.nodes {
        let n = &g.nodes[p.node];
        let style = if n.is_self { bold(Color::White) } else { status_style(&n.status) };
        let r = p.rect;
        let w = r.width as usize;
        let title = trunc(&n.id, w.saturating_sub(4));
        let top = format!("┌{}{}┐", title, "─".repeat(w.saturating_sub(2 + title.chars().count())));
        let mid = |s: &str| format!("│{}{}│", trunc(s, w - 2), " ".repeat((w - 2).saturating_sub(trunc(s, w - 2).chars().count())));
        let lines = [top, mid(&trunc(&n.title, 26)), mid(&n.status), format!("└{}┘", "─".repeat(w - 2))];
        for (dy, line) in lines.iter().enumerate() {
            for (dx, ch) in line.chars().enumerate() {
                if let Some(cell) = buf.cell_mut((r.x + dx as u16, r.y + dy as u16)) {
                    cell.set_char(ch).set_style(style);
                }
            }
        }
    }
    for (y, (a, b)) in (l.height + 1..).zip(&l.long) {
        let t = format!("long edge (not drawn as a line): {} ▶ {}", g.nodes[*a].id, g.nodes[*b].id);
        for (dx, ch) in t.chars().enumerate() {
            if let Some(cell) = buf.cell_mut((dx as u16, y)) {
                cell.set_char(ch).set_style(Style::default().fg(Color::DarkGray));
            }
        }
    }
}
/// Canvas size needed (including the long-edge list).
pub fn canvas_size(l: &SimpleLayout) -> (u16, u16) {
    (l.width.max(40), l.height + 2 + l.long.len() as u16)
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{GraphEdge, GraphNode};
    fn g() -> Graph {
        let n = |id: &str, d: u32, me: bool| GraphNode { id: id.into(), title: format!("T {id}"), status: "proposed".into(), depth: d, is_self: me };
        let e = |a: &str, b: &str| GraphEdge { from: a.into(), to: b.into(), kind: "ordinary".into() };
        Graph { nodes: vec![n("a", 1, false), n("b", 1, false), n("c", 0, true), n("d", 1, false)], edges: vec![e("a", "c"), e("b", "c"), e("c", "d"), e("a", "d")] }
    }
    #[test]
    fn layers_put_prerequisites_left_and_dependents_right() {
        let l = layout(&g());
        assert_eq!(l.layers, vec![0, 0, 1, 2]);
        let x = |i: usize| l.nodes.iter().find(|p| p.node == i).unwrap().rect.x;
        assert!(x(0) < x(2) && x(2) < x(3));
    }
    #[test]
    fn adjacent_edges_are_drawn_and_long_edges_are_listed_not_dropped() {
        let l = layout(&g());
        assert_eq!(l.drawn.len(), 3); // a→c, b→c, c→d
        assert_eq!(l.long, vec![(0, 3)]); // a→d spans two layers
        let mut buf = Buffer::empty(Rect { x: 0, y: 0, width: 80, height: 20 });
        render(&g(), &l, &mut buf);
        let text: String = buf.content().iter().map(|c| c.symbol().to_string()).collect();
        assert!(!text.contains('α') && !text.contains('β'), "no letter glyph may replace a line");
        assert_eq!(text.matches('▶').count(), 2 + 1); // one arrowhead per target (c, d) + the long-edge list line
        assert!(text.contains("long edge") && text.contains("a ▶ d"));
    }
    #[test]
    fn no_overlap_between_boxes() {
        let l = layout(&g());
        for (i, a) in l.nodes.iter().enumerate() {
            for b in l.nodes.iter().skip(i + 1) {
                assert!(!a.rect.intersects(b.rect));
            }
        }
    }
}
