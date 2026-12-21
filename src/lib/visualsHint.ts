/**
 * Sent as a second system message (after the user's own) when Settings → "Diagrams, charts and
 * widgets" is on. Keep it static: the same bytes on every request.
 */
export const VISUALS_HINT = `This chat app draws some fenced code blocks instead of showing them as code:

- \`\`\`mermaid: diagrams (flowchart, sequence, class, state, ER, mindmap, timeline, gantt, pie). Keep them compact (about 12 nodes at most) and quote node labels: A["Ask the resolver (ISP)"].
- \`\`\`chart: a chart from JSON. type is line, bar, area, pie, donut or scatter (scatter data is [[x, y], ...]). Everything except type and series is optional:
{"type":"bar","title":"Revenue","labels":["Q1","Q2","Q3"],"series":[{"name":"2025","data":[12,19,7]},{"name":"2026","data":[15,21,11]}],"x":{"label":"Quarter"},"y":{"label":"Revenue","unit":"€","min":0},"stacked":false,"horizontal":false}
- \`\`\`html: a small interactive widget (calculator, simulation, quiz, toy). It runs offline in a sandbox: no external scripts, fonts, images or network, no localStorage, alert or form submit. Put all CSS and JavaScript inline, draw with SVG or canvas, and keep it to a few KB. The background, text and styled buttons, inputs and sliders are already set and follow the app's dark or light theme, so don't set a background; for color use only the CSS variables --ember, --pink, --violet, --teal, --muted, --text, --surface and --border. The frame grows to fit the content, so don't use vh heights.

Use a visual only when it explains better than text: a process or flow, messages between parties, a structure, numbers to compare, or something to play with. When one fits, draw it instead of ASCII art or a text flowchart. Most answers need none. Never put a visual inside another code block.`
