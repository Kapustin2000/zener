#!/usr/bin/env python3
"""Generates hero.svg, architecture.svg and task-lifecycle.svg in the parent folder.

Text is 18px or larger on a 1280 canvas, so it stays readable at README width (about 850px).
"""
from pathlib import Path
from xml.sax.saxutils import escape

HERE = Path(__file__).resolve().parent
INK, SOFT, HOT, HOTTEXT, PAPER, PAD = '#16231C', '#41604D', '#E8481C', '#B93408', '#FBFDF6', '#EEF3E3'

def T(x, y, s, cls='', size=18, fill=None):
    f = f' style="fill:{fill}"' if fill else ''
    return f'<text x="{x}" y="{y}" class="{cls}" font-size="{size}"{f}>{escape(s)}</text>'

def R(x, y, w, h, fill=PAPER, stroke=INK, sw=2, extra=''):
    return f'<rect x="{x}" y="{y}" width="{w}" height="{h}" fill="{fill}" stroke="{stroke}" stroke-width="{sw}" {extra}/>'

def L(d, cls='w', arrow='a', sw=2.5):
    m = f' marker-end="url(#{arrow})"' if arrow else ''
    return f'<path class="{cls}" d="{d}" stroke-width="{sw}"{m}/>'

def page(name, h, title, desc, body, css=''):
    marker = lambda i, c: (f'<marker id="{i}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="13" markerHeight="13" '
                           f'markerUnits="userSpaceOnUse" orient="auto"><path d="M0 0L10 5L0 10Z" fill="{c}"/></marker>')
    svg = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 {h}" width="1280" height="{h}" role="img" aria-labelledby="t d">
<title id="t">{escape(title)}</title>
<desc id="d">{escape(desc)}</desc>
<style>
text{{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;fill:{INK}}}
.b{{font-weight:700}} .s{{fill:{SOFT}}} .o{{fill:{HOTTEXT}}} .m{{text-anchor:middle}} .e{{text-anchor:end}} .i{{fill:{PAPER}}}
.w{{fill:none;stroke:{INK}}} .h{{fill:none;stroke:{HOT}}}
{css}</style>
<defs>
<pattern id="g" width="50" height="50" patternUnits="userSpaceOnUse"><path d="M10 0V50M20 0V50M30 0V50M40 0V50M0 10H50M0 20H50M0 30H50M0 40H50" stroke="#E2EAD7" fill="none"/><path d="M0 0V50M0 0H50" stroke="#CFDDC4" stroke-width="1.5" fill="none"/></pattern>
{marker('a', INK)}{marker('ao', HOT)}
</defs>
<rect width="1280" height="{h}" rx="6" fill="{PAD}"/><rect width="1280" height="{h}" rx="6" fill="url(#g)"/>
{chr(10).join(body)}
</svg>
'''
    (HERE.parent / name).write_text(svg)

def hero():
    b = [f'<g transform="translate(40 34) scale(.66) translate(-669.8 -62)">{(HERE / "wordmark.svgfrag").read_text().strip()}</g>']
    b += [T(440, 66, 'Many coding agents. One gate.', 'b', 26), T(440, 102, 'Nothing counts until it is on record.', 'b', 26)]
    # queue
    b.append(T(40, 172, 'tasks waiting', 's'))
    for i, y in enumerate((192, 248, 304)):
        b += [R(40, y, 110, 40), T(95, y + 27, f'EX-{i + 5}', 'b m')]
    b += [L('M150 212H196V268H400', arrow=None), L('M150 324H196V268', arrow=None), L('M150 268H196', arrow=None)]
    # gate: two posts with a narrow opening
    b += [T(330, 172, 'admission', 'b m'), R(300, 188, 60, 56, INK), R(300, 292, 60, 110, INK)]
    b.append(f'<path d="M322 258L340 268L322 278Z" fill="{INK}"/>')
    b += [L('M300 372H262V404H206', 'h', 'ao', 3), R(90, 384, 110, 40, PAPER, HOT, 2.5), T(145, 411, 'EX-8', 'b m o'),
          T(90, 450, 'refused: PATH_CONFLICT', 'b o')]
    # panes
    b.append(T(470, 172, 'terminal panes', 's'))
    panes = [(188, 'EX-1', 'reading src/parser.ts', None), (266, 'EX-2', 'npm test: 2 failed, fixing', None),
             (344, 'EX-3', '"done, all tests pass"', 'a claim')]
    b.append(L('M400 218V374', arrow=None))
    for y, task, line, tag in panes:
        b += [L(f'M400 {y + 30}H462'), R(470, y, 770, 60, INK), T(490, y + 37, '$ pi', 'b', 20, HOT), T(556, y + 37, task, 'b i', 20),
              T(640, y + 37, line, 'i', 20)]
        if tag:
            b += [T(1220, y + 37, tag, 'b e', 20, '#FF8A66')]
        else:
            b.append(f'<rect class="cur" x="{640 + len(line) * 12.05 + 8:.0f}" y="{y + 20}" width="11" height="21" fill="{PAPER}"/>')
    # record
    b += [R(0, 484, 1280, 116, INK, INK), T(40, 526, 'Postgres', 'b i', 20), T(40, 552, 'event_stream', 'i', 18), T(40, 577, 'append-only', '', 18, '#A9C2B2')]
    x = 226
    for ev, w in (('child_admitted', 182), ('child_started', 172), ('leaf_report', 172), ('child_completed', 194)):
        hot = ev.startswith('leaf')
        b += [R(x, 508, w, 68, PAPER, HOT if hot else PAPER, 5 if hot else 2), T(x + w / 2, 537, ev, 'b m'), T(x + w / 2, 562, 'EX-3', 'm s')]
        if hot:
            b += [L(f'M{x + w / 2} 404V500', 'h', 'ao', 3.5), T(x + w / 2 + 18, 452, 'the report is stored, then it counts', 'b o')]
        x += w + 16
    page('hero.svg', 600, 'Zener: many coding agents, one gate, one record',
         'Tasks wait in a queue and pass one admission gate. One task is refused with the reason PATH_CONFLICT. Three admitted tasks run as pi agents '
         'in terminal panes. One agent says it is done: that is a claim. Its stored report in the append-only Postgres event stream is what counts.',
         b, '@media (prefers-reduced-motion:no-preference){@keyframes c{50%{opacity:0}}.cur{animation:c 1.2s steps(1) infinite}}\n')

def lifecycle():
    X = [230, 365, 500, 635, 790, 925, 1060, 1195]
    names = ['spawn', 'admission', 'pane', 'pi works', 'report', 'complete', 'verify', 'close']
    b = [T(40, 56, 'One task, launched by an orchestrator', 'b', 28)]
    for i, (x, n) in enumerate(zip(X, names)):
        b += [f'<path d="M{x} 150V{418 if i else 330}" stroke="{SOFT}" stroke-width="1.5" stroke-dasharray="3 6"/>',
              f'<circle cx="{x}" cy="100" r="16" fill="{INK}"/>', T(x, 106, str(i + 1), 'b m i'), T(x, 142, n, 'b m')]
    b += [T(40, 205, 'pane', 'b'), L('M190 222H494L506 180H1189L1201 222H1240', arrow=None, sw=4)]
    b += [T(40, 281, 'agent', 'b'), '<path class="h" stroke-width="4" stroke-linejoin="round" d="M190 276H635L648 296L664 250L680 300L694 262L708 290L722 246L738 298L752 264L766 286L778 276H1240"/>']
    b.append(T(40, 354, 'task state', 'b')); b.append(L('M190 348H365', arrow=None, sw=4))
    for x0, x1, s in ((365, 635, 'admitted'), (635, 925, 'started'), (925, 1060, 'completed'), (1060, 1240, 'verified')):
        b += [f'<path d="M{x0 + 10} 326H{x1 - 10}L{x1} 348L{x1 - 10} 370H{x0 + 10}L{x0} 348Z" fill="{PAPER}" stroke="{INK}" stroke-width="2.5"/>', T((x0 + x1) / 2, 354, s, 'b m')]
    b += [T(40, 440, 'recorded', 'b'), T(40, 462, 'events', 'b'), L('M190 440H1240', arrow=None, sw=5)]
    ev = [('child_admitted', 0), ('pane_lifecycle', 1), ('child_started', 0), ('leaf_report', 1), ('child_completed', 0), ('child_completed', 1), ('pane_lifecycle', 0)]
    for x, (n, low) in zip(X[1:], ev):
        y = 520 if low else 492
        b.append(R(x - 8, 416, 16, 48, HOT, INK, 2.5))
        b.append(T(1240 if x == 1195 else x, y, n, 'e' if x == 1195 else 'm'))
    b.append(L('M40 552H1240', arrow=None, sw=2))
    b += [T(40, 592, 'Refused at step 2, always with a reason', 'b o', 20)]
    for i, (p, q) in enumerate((('PATH_CONFLICT', 'GLOBAL_CEILING'), ('PROVIDER_CAPACITY', 'LANE_CAP_REACHED'), ('PROBE_UNAVAILABLE', 'POWER_GUARD_ON_BATTERY_LOW'))):
        b += [T(40, 624 + i * 28, p), T(260, 624 + i * 28, q)]
    b += [T(660, 592, 'When an attempt fails', 'b o', 20), T(660, 624, 'A wave allows 3 attempts, then the'), T(660, 652, 'orchestrator decides.'),
          T(660, 680, 'Provider limit: failover to a listed route.')]
    page('task-lifecycle.svg', 712, 'One task, launched by an orchestrator, from spawn to close',
         'Timing diagram. Eight steps: spawn, admission, pane, pi works, report, complete, verify, close. Below them: the pane opening and closing, the agent working, '
         'the task state (admitted, started, completed, verified) and the event recorded at each step from admission on.', b)

def architecture():
    def box(x, y, w, h, name, *lines, fill=PAPER, inv=False):
        o = [R(x, y, w, h, fill, INK, 2.5), T(x + 20, y + 33, name, 'b i' if inv else 'b', 21)]
        return o + [T(x + 20, y + 61 + 25 * i, s, 'i' if inv else 's') for i, s in enumerate(lines)]
    b = [T(40, 56, 'Panes execute. Postgres remembers.', 'b', 28)]
    b += box(300, 90, 680, 80, 'packages/cli', 'parses arguments, sets the exit code')
    b += box(40, 90, 200, 80, 'packages/tui', 'read-only view')
    b += box(300, 220, 680, 80, 'src/gateway', 'admission, spawn from an agent file, reads, registry')
    b += box(1040, 220, 200, 80, 'AGENT.md', 'your agent')
    b += box(300, 360, 210, 130, 'orchestration', 'planner, loop,', 'routing, retry,', 'verify, observer')
    b += box(535, 360, 210, 130, 'communication', 'protocol,', 'mailbox,', 'leaf-report')
    b += box(770, 360, 210, 130, 'runtime', 'pi launch,', 'pane census,', 'power guard')
    for k in (2, 1, 0):
        b.append(R(1040 + k * 8, 344 + 16 - k * 8, 184, 130, INK, PAD, 2))
    b += [T(1058, 393, 'Herdr panes', 'b i', 20)] + [T(1058, y, '$ pi', 'b', 20, HOT) for y in (423, 449, 475)]
    b += box(40, 570, 940, 80, 'src/store', 'event stream, task graph, executions')
    b += box(1040, 570, 200, 80, 'src/config', 'env.ts')
    b += [R(40, 710, 1200, 110, INK, INK), T(60, 744, 'Postgres', 'b i', 21), T(60, 772, 'event_stream: append-only, one SHA-256 per event', 'i'),
          T(60, 799, 'taskmgr: product, project, prd, epic, story, task', '', 18, '#A9C2B2')]
    b += [L('M300 130H248'), L('M640 170V212'), L('M1040 260H988'), L('M405 300V352'), L('M640 300V352'), L('M875 300V352'),
          L('M510 415H527'), L('M745 415H762'), L('M980 415H1032'), L('M140 170V562'), L('M300 260H270V562'),
          L('M380 490V562'), L('M640 490V516A9 9 0 0 1 640 534V562'), L('M910 490V562'), L('M460 490V525H830V498'),
          L('M980 610H1032'), L('M510 650V702')]
    page('architecture.svg', 850, 'Zener architecture',
         'The CLI calls the gateway, which uses the orchestration, communication and runtime layers. Runtime starts pi agents in Herdr panes. '
         'State lives in Postgres, behind the store layer. The agent is a file passed to the gateway.', b)

hero(); lifecycle(); architecture()
