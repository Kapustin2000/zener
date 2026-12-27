#!/usr/bin/env python3
"""Generates hero.svg, architecture.svg and task-lifecycle.svg in the parent folder.

One visual family: graph paper, ink, one orange. Three name chips recur in every picture:
ZENER (orange), HERDR (paper on a dark terminal window), pi (orange outline inside a pane).

Text is 18px or larger on a 1280 canvas, so it stays readable at README width (about 850px).
Every text is checked against the room it has, at a glyph width of 0.64em. That is wider
than Menlo, SF Mono, Consolas and Liberation Mono, so the layout survives a font fallback.
"""
from pathlib import Path
from xml.sax.saxutils import escape

HERE = Path(__file__).resolve().parent
INK, SOFT, HOT, HOTTEXT, PAPER, PAD = '#16231C', '#41604D', '#E8481C', '#B93408', '#FBFDF6', '#EEF3E3'
SHADE = '#BFCDB2'      # hard shadow on paper
BAR = '#2B4035'        # title bar and tab on a dark window
DIM = '#A9C2B2'        # quiet text on dark
GLOW = '#FF8A66'       # orange text on dark
EM = 0.64              # budgeted glyph width, in em
W = 1280
PROBLEMS = []


def tw(s, size=18):
    return len(s) * size * EM


def T(x, y, s, cls='', size=18, fill=None, room=None):
    """Text. `room` is the width it may use; without it the canvas edge is the limit."""
    need = tw(s, size)
    if 'm' in cls.split():
        lo, hi = x - need / 2, x + need / 2
    elif 'e' in cls.split():
        lo, hi = x - need, x
    else:
        lo, hi = x, x + need
    if lo < 16 or hi > W - 16 or (room is not None and need > room):
        PROBLEMS.append(f'text too wide: {s!r} needs {need:.0f}, room {room}, span {lo:.0f}..{hi:.0f}')
    f = f' style="fill:{fill}"' if fill else ''
    return f'<text x="{x}" y="{y}" class="{cls}" font-size="{size}"{f}>{escape(s)}</text>'


def R(x, y, w, h, fill=PAPER, stroke=INK, sw=2, extra=''):
    return f'<rect x="{x}" y="{y}" width="{w}" height="{h}" fill="{fill}" stroke="{stroke}" stroke-width="{sw}" {extra}/>'


def L(d, cls='w', arrow='a', sw=2.5, extra=''):
    m = f' marker-end="url(#{arrow})"' if arrow else ''
    return f'<path class="{cls}" d="{d}" stroke-width="{sw}"{m} {extra}/>'


def chip(x, y, name, kind, size=18):
    """Name chip with its top-left corner at x, y. Returns (svg, width). Height is size + 12."""
    w = round(tw(name, size) + 22)
    h = size + 12
    fill, stroke, col = {'zener': (HOT, INK, INK), 'herdr': (PAPER, PAPER, INK), 'herdr-ink': (INK, INK, PAPER),
                         'pi': (INK, HOT, GLOW), 'pi-solid': (HOT, HOT, INK)}[kind]
    s = (f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="4" fill="{fill}" stroke="{stroke}" stroke-width="2"/>'
         + T(x + w / 2, y + h / 2 + size * 0.35, name, 'b m', size, col))
    return s, w


def shadow(x, y, w, h, d=8, fill=SHADE):
    return f'<rect x="{x + d}" y="{y + d}" width="{w}" height="{h}" fill="{fill}"/>'


def page(name, h, title, desc, body, css=''):
    marker = lambda i, c: (f'<marker id="{i}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="14" markerHeight="14" '
                           f'markerUnits="userSpaceOnUse" orient="auto"><path d="M0 0L10 5L0 10Z" fill="{c}"/></marker>')
    svg = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {h}" width="{W}" height="{h}" role="img" aria-labelledby="t d">
<title id="t">{escape(title)}</title>
<desc id="d">{escape(desc)}</desc>
<style>
text{{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;fill:{INK}}}
.b{{font-weight:700}} .s{{fill:{SOFT}}} .o{{fill:{HOTTEXT}}} .m{{text-anchor:middle}} .e{{text-anchor:end}} .i{{fill:{PAPER}}} .d{{fill:{DIM}}}
.w{{fill:none;stroke:{INK}}} .h{{fill:none;stroke:{HOT}}}
{css}</style>
<defs>
<pattern id="g" width="50" height="50" patternUnits="userSpaceOnUse"><path d="M10 0V50M20 0V50M30 0V50M40 0V50M0 10H50M0 20H50M0 30H50M0 40H50" stroke="#E2EAD7" fill="none"/><path d="M0 0V50M0 0H50" stroke="#CFDDC4" stroke-width="1.5" fill="none"/></pattern>
{marker('a', INK)}{marker('as', INK).replace('orient="auto"', 'orient="auto-start-reverse"')}{marker('ao', HOT)}{marker('ad', DIM)}
</defs>
<rect width="{W}" height="{h}" rx="6" fill="{PAD}"/><rect width="{W}" height="{h}" rx="6" fill="url(#g)"/>
{chr(10).join(body)}
</svg>
'''
    (HERE.parent / name).write_text(svg)


CURSOR_CSS = '@media (prefers-reduced-motion:no-preference){@keyframes c{50%{fill-opacity:0}}.cur{animation:c 1.2s steps(1) infinite}}\n'
TABS = ['EX-1 · zai-coding-cn · glm-5.3-flash', 'EX-2 · anthropic · claude-sonnet-5-5', 'EX-3 · anthropic · claude-haiku-5-5']


def window(x, y, w, h, caption, right=None):
    """A dark Herdr window with a title bar. Returns svg list."""
    o = [shadow(x, y, w, h, 9, HOT), R(x, y, w, h, INK, INK), f'<rect x="{x}" y="{y}" width="{w}" height="46" fill="{BAR}"/>']
    c, cw = chip(x + 14, y + 8, 'HERDR', 'herdr')
    o += [c, T(x + 14 + cw + 14, y + 30, caption, 'i b', 18)]
    if right:
        o.append(T(x + w - 16, y + 30, right, 'e d'))
    return o


def tab(x, y, w, label, h=36):
    return [f'<path d="M{x} {y + h}V{y + 7}Q{x} {y} {x + 7} {y}H{x + w - 7}Q{x + w} {y} {x + w} {y + 7}V{y + h}Z" fill="{BAR}"/>',
            T(x + 12, y + 25, label, 'i', 18, room=w - 20)]


def hero():
    b = [f'<g transform="translate(40 36) scale(.66) translate(-669.8 -62)">{(HERE / "wordmark.svgfrag").read_text().strip()}</g>']
    # legend: the three programs and what each does
    for i, (name, kind, text) in enumerate((('ZENER', 'zener', 'decides what may start, and keeps the record'),
                                            ('HERDR', 'herdr-ink', 'shows every task in its own terminal tab'),
                                            ('pi', 'pi', 'is the coding agent at work in each pane'))):
        y = 30 + i * 38
        c, _ = chip(452, y, name, kind)
        b += [c, T(548, y + 22, text, 'b', 20)]

    # Zener: an L-shaped sheet, the gate on the left and the record along the bottom
    ell = 'M40 176H336V560H1240V694H40Z'
    b += [f'<path d="{ell}" transform="translate(8 8)" fill="{SHADE}"/>', f'<path d="{ell}" fill="{PAPER}" stroke="{INK}" stroke-width="2.5"/>']
    c, cw = chip(58, 192, 'ZENER', 'zener')
    b += [c, T(58 + cw + 12, 214, 'decides', 'b', 20)]
    b.append(T(58, 256, 'tasks waiting', 's'))
    for i in range(3):
        x = 58 + i * 88
        b += [R(x, 268, 78, 36), T(x + 39, 293, f'EX-{i + 5}', 'b m')]
    b += [L('M97 304V322H273V304', arrow=None), L('M185 304V340')]
    # the gate: ten slots, three taken
    b += [R(58, 346, 260, 78, INK, INK), T(74, 374, 'admission', 'b i', 20), T(302, 374, '3 of 10', 'e d')]
    for i in range(10):
        b.append(R(74 + i * 23.4, 390, 17, 17, HOT if i < 3 else INK, HOT if i < 3 else DIM, 2))
    b += [L('M318 372H372', sw=4)]
    # refusal
    b += [L('M98 424V446', 'h', 'ao', 3), R(58, 452, 80, 36, PAPER, HOT, 2.5), T(98, 477, 'EX-8', 'b m o'), T(152, 477, 'refused', 'b o'),
          T(58, 514, 'PATH_CONFLICT', 'b o'), T(58, 540, 'no agent was started', 's', room=262)]

    # Herdr: one dark window, a tab and a pane for each admitted task
    wx, wy, ww, wh = 380, 176, 860, 352
    b += window(wx, wy, ww, wh, 'one tab per task, watch any agent live', 'workspace w1')
    lines = [('reading src/parser.ts', None), ('npm test: 2 failed, fixing', None), ('"done, all tests pass"', 'a claim')]
    for i, (label, (line, tag)) in enumerate(zip(TABS, lines)):
        y = wy + 58 + i * 98
        b += tab(wx + 16, y, 450, label)
        b.append(f'<rect x="{wx + 16}" y="{y + 36}" width="{ww - 32}" height="50" fill="#0E1712" stroke="{BAR}" stroke-width="2"/>')
        c, cw = chip(wx + 30, y + 46, 'pi', 'pi')
        b.append(c)
        cur = '' if tag else '<tspan class="cur"> █</tspan>'
        b.append(f'<text x="{wx + 30 + cw + 14}" y="{y + 68}" class="i" font-size="20">{escape(line)}{cur}</text>')
        if tag:
            b.append(T(wx + ww - 32, y + 68, tag, 'b e', 20, GLOW))

    # the record
    c, cw = chip(58, 578, 'ZENER', 'zener')
    b += [c, T(58 + cw + 12, 600, 'records', 'b', 20), T(58, 640, 'Postgres event_stream', 'b', room=270), T(58, 666, 'append-only', 's')]
    x = 344
    for ev in ('child_admitted', 'pane_lifecycle', 'child_started', 'leaf_report'):
        w = round(tw(ev) + 26)
        hot = ev == 'leaf_report'
        b += [R(x, 612, w, 64, PAPER, HOT if hot else INK, 5 if hot else 2), T(x + w / 2, 640, ev, 'b m'), T(x + w / 2, 664, 'EX-3', 'm s')]
        if hot:
            cx = x + w / 2
            b += [L(f'M{cx} 520V602', 'h', 'ao', 4), T(cx - 18, 594, 'a claim until stored', 'b o e')]
        x += w + 12
    b.append(T(x + 8, 652, '…', 'b', 24))
    # census: Zener compares what is live in Herdr with what it admitted
    b += [f'<path class="w" d="M402 546V600" stroke-width="3" marker-end="url(#a)" marker-start="url(#as)"/>', T(420, 594, "census: live panes vs record", "b", room=330)]
    page('hero.svg', 712, 'Zener decides and records, Herdr shows the work, pi does it',
         'Three programs. Zener decides: tasks wait at one admission gate with ten slots, and one task is refused with PATH_CONFLICT before any agent starts. '
         'Herdr shows the work: each admitted task has its own terminal tab, labelled with the task, provider and model, and a pi coding agent runs in its pane. '
         'Zener records: one agent says it is done, which is a claim until its leaf_report is stored in the append-only Postgres event stream.',
         b, CURSOR_CSS)


def lifecycle():
    X = [215, 330, 450, 580, 800, 930, 1075, 1205]
    names = ['spawn', 'admit', 'open tab', 'start pi', 'report', 'complete', 'verify', 'close']
    b = [T(40, 56, 'One task, from spawn to close', 'b', 28)]
    c, _ = chip(40, 98, 'ZENER', 'zener')
    b += [c, T(40, 150, 'drives', 's')]
    for i, (x, n) in enumerate(zip(X, names)):
        b += [f'<path d="M{x} 162V{452 if i else 200}" stroke="{SOFT}" stroke-width="1.5" stroke-dasharray="3 6"/>',
              f'<circle cx="{x}" cy="104" r="16" fill="{INK}"/>', T(x, 110, str(i + 1), 'b m i'), T(x, 150, n, 'b m')]
    # Herdr lane: the tab exists from step 3 to step 8
    c, cw = chip(40, 200, 'HERDR', 'herdr-ink')
    b += [c, T(40, 254, 'tab and pane', 's')]
    b += [L(f'M190 216H{X[2]}', arrow=None, sw=2, extra='stroke-dasharray="2 7"'), L(f'M{X[7]} 216H1240', arrow=None, sw=2, extra='stroke-dasharray="2 7"')]
    b += [shadow(X[2], 192, X[7] - X[2], 48, 6, HOT), R(X[2], 192, X[7] - X[2], 48, INK, INK)]
    b += tab(X[2] + 10, 198, 440, TABS[0], 42)
    b.append(T(X[7] - 14, 223, 'closed at step 8', 'e d'))
    # pi lane: the agent runs inside the pane
    c, cw = chip(40, 286, 'pi', 'pi')
    b += [c, T(40, 340, 'the agent', 's')]
    b += [L(f'M190 302H{X[3]}', arrow=None, sw=2, extra='stroke-dasharray="2 7"'), L(f'M{X[7]} 302H1240', arrow=None, sw=2, extra='stroke-dasharray="2 7"')]
    b += [R(X[3], 280, X[4] - X[3], 44, HOT, INK, 2.5), T((X[3] + X[4]) / 2, 308, 'works on the card', 'b m', room=X[4] - X[3] - 16),
          R(X[4], 280, X[7] - X[4], 44, PAPER, INK, 2.5), T(X[4] + 16, 308, 'report filed', 's')]
    # task state
    b += [T(40, 394, 'task state', 'b'), L(f'M190 388H{X[1]}', arrow=None, sw=2, extra='stroke-dasharray="2 7"')]
    for x0, x1, s in ((X[1], X[3], 'admitted'), (X[3], X[5], 'started'), (X[5], X[6], 'completed'), (X[6], 1240, 'verified')):
        b += [f'<path d="M{x0 + 10} 366H{x1 - 10}L{x1} 388L{x1 - 10} 410H{x0 + 10}L{x0} 388Z" fill="{PAPER}" stroke="{INK}" stroke-width="2.5"/>',
              T((x0 + x1) / 2, 394, s, 'b m', room=x1 - x0 - 24)]
    # the record
    b += [T(40, 474, 'the record', 'b'), T(40, 498, 'event_stream', 's'), L('M190 476H1240', arrow=None, sw=5)]
    ev = [('child_admitted', 0), ('pane_lifecycle', 1), ('child_started', 0), ('leaf_report', 1), ('child_completed', 0), ('child_completed', 1), ('pane_lifecycle', 0)]
    for x, (n, low) in zip(X[1:], ev):
        y = 556 if low else 528
        b.append(R(x - 8, 452, 16, 48, HOT, INK, 2.5))
        b.append(T(1240 if x == X[7] else x, y, n, 'e' if x == X[7] else 'm'))
    b.append(L('M40 588H1240', arrow=None, sw=2))
    b += [T(40, 628, 'Refused at step 2: a reason, and no agent', 'b o', 20)]
    for i, (p, q) in enumerate((('PATH_CONFLICT', 'GLOBAL_CEILING'), ('PROVIDER_CAPACITY', 'LANE_CAP_REACHED'), ('PROBE_UNAVAILABLE', 'POWER_GUARD_ON_BATTERY_LOW'))):
        b += [T(40, 660 + i * 28, p), T(270, 660 + i * 28, q)]
    b += [T(690, 628, 'When an attempt fails', 'b o', 20), T(690, 660, 'A wave allows 3 attempts, then the'), T(690, 688, 'orchestrator decides.'),
          T(690, 716, 'Provider limit: failover to a listed route.')]
    page('task-lifecycle.svg', 748, 'One task from spawn to close, across Zener, Herdr and pi',
         'Timing diagram with eight steps that Zener drives: spawn, admit, open tab, start pi, report, complete, verify, close. '
         'A Herdr lane shows the task\'s tab, labelled with task, provider and model, open from step 3 to step 8. A pi lane shows the agent working from step 4 until it files its report at step 5. '
         'Below them are the task state (admitted, started, completed, verified) and the events recorded: child_admitted, pane_lifecycle, child_started, leaf_report, child_completed twice, pane_lifecycle.', b)


def architecture():
    b = [T(40, 56, 'Three programs, one record', 'b', 28)]
    # Zener: a stack of layers over Postgres
    zx, zw = 40, 380
    b += [shadow(zx, 90, zw, 734), R(zx, 90, zw, 734, PAPER, INK, 2.5)]
    c, cw = chip(zx + 18, 104, 'ZENER', 'zener')
    b += [c, T(zx + 18 + cw + 12, 126, 'decides and records', 'b', room=zw - cw - 48)]
    layers = [('packages/cli', 'one CLI, named refusals'), ('gateway', 'admission, spawn, reads'), ('orchestration', 'planner, waves, retries'),
              ('communication', 'leaf-report, mailbox'), ('runtime', 'Herdr, pi launch, census'), ('store', 'events, task graph')]
    for i, (name, text) in enumerate(layers):
        y = 150 + i * 78
        b += [R(zx + 18, y, zw - 36, 78, PAD if i % 2 else PAPER, INK, 2), T(zx + 34, y + 32, name, 'b', 20), T(zx + 34, y + 60, text, 's', room=zw - 68)]
    b += [L(f'M{zx + zw / 2} 618V648', sw=3)]
    b += [R(zx + 18, 654, zw - 36, 152, INK, INK), T(zx + 34, 688, 'Postgres', 'b i', 20), T(zx + 34, 718, 'event_stream', 'i b'),
          T(zx + 34, 746, 'append-only', 'd'), T(zx + 34, 774, 'one SHA-256 per event', 'd', room=zw - 68)]

    # Herdr: one window, one tab, one pane; pi inside the pane
    hx, hy, hw, hh = 772, 90, 468, 610
    b += window(hx, hy, hw, hh, 'shows the work')
    b += [T(hx + 16, hy + 76, 'workspace w1', 'd')]
    b += tab(hx + 16, hy + 90, hw - 32, TABS[0])
    b.append(f'<rect x="{hx + 16}" y="{hy + 126}" width="{hw - 32}" height="{hh - 190}" fill="#0E1712" stroke="{BAR}" stroke-width="2"/>')
    px, py, pw, ph = hx + 32, hy + 142, hw - 64, hh - 222
    b.append(f'<rect x="{px}" y="{py}" width="{pw}" height="{ph}" fill="{INK}" stroke="{HOT}" stroke-width="2.5"/>')
    c, cw = chip(px + 14, py + 14, 'pi', 'pi-solid')
    b += [c, T(px + 14 + cw + 12, py + 36, 'the coding agent', 'i b')]
    rows = [('--provider', 'zai-coding-cn'), ('--model', 'glm-5.3-flash'), ('--thinking', 'low')]
    for i, (k, v) in enumerate(rows):
        b += [T(px + 16, py + 84 + i * 30, k, 'd'), T(px + 160, py + 84 + i * 30, v, 'i b')]
    b.append(f'<path d="M{px + 16} {py + 166}H{px + pw - 16}" stroke="{BAR}" stroke-width="2"/>')
    b += [T(px + 16, py + 200, 'system prompt', 'd'), T(px + 16, py + 228, 'agent file, hash recorded', 'i b', room=pw - 32),
          T(px + 16, py + 270, 'first message', 'd'), T(px + 16, py + 298, 'the task card', 'i b'),
          T(px + 16, py + 340, 'pinned: no default model', '', 18, GLOW, room=pw - 32)]
    b.append(T(hx + 16, hy + hh - 24, 'EX-2, EX-3: their own tabs', 'd', room=hw - 32))

    # what passes between them
    ax0, ax1 = zx + zw + 14, hx - 12
    mid = (ax0 + ax1) / 2
    room = ax1 - ax0 - 8
    rungs = [(196, 'herdr tab create', 'one tab per task', 1, 0), (296, 'herdr pane run', 'starts the pinned pi', 1, 0),
             (396, 'herdr pane list', 'census: panes vs record', 0, 0), (496, 'agents leaf-report', 'pi files its report', 0, 1),
             (596, 'herdr pane close', 'refused unless verified', 1, 0)]
    for y, cmd, cap, right, hot in rungs:
        end = px - 4 if hot else ax1
        d = f'M{ax0} {y}H{end}' if right else f'M{end} {y}H{ax0}'
        b += [L(d, 'h' if hot else 'w', 'ao' if hot else 'a', 3.5 if hot else 3)]
        b += [R(mid - tw(cmd) / 2 - 8, y - 38, tw(cmd) + 16, 28, PAD, PAD, 0), T(mid, y - 17, cmd, 'b m' + (' o' if hot else ''), room=room),
              T(mid, y + 28, cap, 'm s', room=room)]
    b += [T(ax0 + 14, 752, 'Herdr panes and pi processes do the work.', 'b', 20), T(ax0 + 14, 786, 'Only the record says what happened.', 'b o', 20)]
    page('architecture.svg', 850, 'Zener, Herdr and pi: three programs, one record',
         'Left: Zener, a stack of layers (CLI, gateway, orchestration, communication, runtime, store) over Postgres, whose event_stream is append-only with one SHA-256 per event. '
         'Right: a Herdr window with one tab per task and one pane; inside the pane runs pi, the coding agent, with a pinned provider, model and thinking level, '
         'the agent file as system prompt and the task card as first message. Between them: Zener calls herdr tab create, herdr pane run, herdr pane list for the census, '
         'and herdr pane close; pi answers with agents leaf-report.', b)


hero(); lifecycle(); architecture()
if PROBLEMS:
    raise SystemExit('\n'.join(PROBLEMS))
