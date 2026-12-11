// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Builds documents whose correct extraction is known, for `run.ts` and
 * `extract-quality.ts`:
 *
 *   - prose, headings and tables: ATF's documentation at a fixed tag, and the
 *     German text of `quality-set/synthetic`, set in A4 pages by Chrome;
 *   - a real layout: pages of the BDSG as published (`--law <pdf>`, an official
 *     work without copyright), checked against the PDF's own text;
 *   - process diagrams, drawn here.
 *
 * Every document comes twice: `digital` with its text layer, and `scan`,
 * rasterised, slightly rotated and noisy, where only the vision model can read
 * it. Output goes to the git-ignored `out/`.
 *
 *   bun run scripts/eval/extract-set/build.ts [--law <bdsg.pdf>] [--chrome <binary>]
 *
 * Needs Chrome, poppler and ImageMagick.
 */

import { $ } from "bun";
import { copyFile, mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const ROOT = resolve(import.meta.dir, "../../..");
const OUT = resolve(import.meta.dir, "out");
const REVISION = "v0.34.0";
/** Documents and how many of their pages to take. */
const DOCS: ReadonlyArray<readonly [file: string, pages: number]> = [
	["docs/DSFA-VORLAGE.md", 4],
	["docs/OPERATIONS-TCO.md", 5],
	["docs/EU-AI-ACT.md", 4],
	["docs/runbooks/backup-restore.md", 3],
	["docs/STABILITY.md", 3],
];
const LAW_PAGES = [8, 15] as const;
/** Header and footer of the published BDSG, not part of its text. */
export const LAW_FURNITURE = /^(Ein Service des Bundesministeri.*|sowie des Bundesamts für Justiz.*|- Seite \d+ von \d+ -)$/;

type Cell = string | { text: string; colspan?: number; rowspan?: number; header?: boolean };
type Block =
	| { type: "heading"; level: number; text: string }
	| { type: "paragraph"; text: string }
	| { type: "list"; ordered: boolean; items: string[] }
	| { type: "table"; headerRows: Cell[][]; rows: Cell[][] };

export interface Diagram {
	id: string;
	nodes: { id: string; label: string; kind: "event" | "task" | "gateway"; x: number; y: number }[];
	edges: { from: string; to: string; label?: string }[];
}

export const DIAGRAMS: readonly Diagram[] = [
	{
		id: "urlaub",
		nodes: [
			{ id: "a", label: "Antrag eingegangen", kind: "event", x: 0, y: 1 },
			{ id: "b", label: "Resturlaub prüfen", kind: "task", x: 1, y: 1 },
			{ id: "c", label: "Genug Tage?", kind: "gateway", x: 2, y: 1 },
			{ id: "d", label: "Vertretung klären", kind: "task", x: 3, y: 1 },
			{ id: "e", label: "Antrag ablehnen", kind: "task", x: 3, y: 2 },
			{ id: "f", label: "Antrag erledigt", kind: "event", x: 4, y: 1 },
		],
		edges: [
			{ from: "a", to: "b" },
			{ from: "b", to: "c" },
			{ from: "c", to: "d", label: "ja" },
			{ from: "c", to: "e", label: "nein" },
			{ from: "d", to: "f" },
			{ from: "e", to: "f" },
		],
	},
	{
		id: "rechnung",
		nodes: [
			{ id: "a", label: "Rechnung erhalten", kind: "event", x: 0, y: 1 },
			{ id: "b", label: "Rechnung erfassen", kind: "task", x: 1, y: 1 },
			{ id: "c", label: "Betrag über 5000 €?", kind: "gateway", x: 2, y: 1 },
			{ id: "d", label: "Freigabe durch Leitung", kind: "task", x: 2, y: 0 },
			{ id: "e", label: "Freigegeben?", kind: "gateway", x: 3, y: 0 },
			{ id: "f", label: "Zahlung anweisen", kind: "task", x: 3, y: 1 },
			{ id: "g", label: "Rechnung zurückweisen", kind: "task", x: 4, y: 0 },
			{ id: "h", label: "Rechnung bezahlt", kind: "event", x: 4, y: 1 },
		],
		edges: [
			{ from: "a", to: "b" },
			{ from: "b", to: "c" },
			{ from: "c", to: "d", label: "ja" },
			{ from: "c", to: "f", label: "nein" },
			{ from: "d", to: "e" },
			{ from: "e", to: "f", label: "ja" },
			{ from: "e", to: "g", label: "nein" },
			{ from: "f", to: "h" },
		],
	},
	{
		id: "stoerung",
		nodes: [
			{ id: "a", label: "Störung gemeldet", kind: "event", x: 0, y: 0 },
			{ id: "b", label: "Ticket anlegen", kind: "task", x: 1, y: 0 },
			{ id: "c", label: "Dringlichkeit?", kind: "gateway", x: 2, y: 0 },
			{ id: "d", label: "Bereitschaft rufen", kind: "task", x: 3, y: 0 },
			{ id: "e", label: "In Warteschlange stellen", kind: "task", x: 2, y: 1 },
			{ id: "f", label: "Störung beheben", kind: "task", x: 3, y: 1 },
			{ id: "g", label: "Ursache dokumentieren", kind: "task", x: 3, y: 2 },
			{ id: "h", label: "Ticket geschlossen", kind: "event", x: 4, y: 2 },
		],
		edges: [
			{ from: "a", to: "b" },
			{ from: "b", to: "c" },
			{ from: "c", to: "d", label: "hoch" },
			{ from: "c", to: "e", label: "normal" },
			{ from: "d", to: "f" },
			{ from: "e", to: "f" },
			{ from: "f", to: "g" },
			{ from: "g", to: "h" },
		],
	},
];

const inline = (s: string): string =>
	s
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/`([^`]*)`/g, "$1")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/(^|\s)\*([^*\s][^*]*)\*/g, "$1$2")
		.replace(/\\\|/g, "|")
		.replace(/\s+/g, " ")
		.trim();

/** The subset of Markdown the documentation uses; code blocks are left out. */
export function parseMarkdown(md: string): Block[] {
	// A space per comment, so that what is left of one cannot form another.
	const lines = md.split(/<!--[\s\S]*?(?:-->|$)/).join(" ").split("\n");
	const blocks: Block[] = [];
	const cells = (line: string): string[] =>
		line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map(inline);
	for (let i = 0; i < lines.length; ) {
		const line = lines[i] ?? "";
		const heading = /^(#{1,6})\s+(.*)$/.exec(line);
		if (/^\s*```/.test(line)) {
			for (i++; i < lines.length && !/^\s*```/.test(lines[i] ?? ""); i++);
			i++;
		} else if (line.trim() === "" || /^---+$/.test(line.trim())) i++;
		else if (heading !== null) {
			blocks.push({ type: "heading", level: heading[1]?.length ?? 1, text: inline(heading[2] ?? "") });
			i++;
		} else if (line.trim().startsWith("|")) {
			const rows: string[][] = [];
			for (; (lines[i] ?? "").trim().startsWith("|"); i++) rows.push(cells(lines[i] ?? ""));
			blocks.push({ type: "table", headerRows: rows.slice(0, 1), rows: rows.slice(2) });
		} else if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
			const ordered = /^\s*\d/.test(line);
			const items: string[] = [];
			for (; i < lines.length && (lines[i] ?? "").trim() !== ""; i++) {
				const item = /^\s*([-*]|\d+\.)\s+(.*)$/.exec(lines[i] ?? "");
				if (/^\s*```/.test(lines[i] ?? "") || /^(#|\|)/.test(lines[i] ?? "")) break;
				if (item !== null) items.push(item[2] ?? "");
				else items[items.length - 1] += ` ${(lines[i] ?? "").trim()}`;
			}
			blocks.push({ type: "list", ordered, items: items.map(inline) });
		} else {
			const text: string[] = [];
			for (; i < lines.length && (lines[i] ?? "").trim() !== "" && !/^\s*(#{1,6}\s|```|\||[-*]\s|\d+\.\s)/.test(lines[i] ?? ""); i++)
				text.push((lines[i] ?? "").replace(/^>\s?/, ""));
			if (text.length === 0) text.push(lines[i++] ?? "");
			blocks.push({ type: "paragraph", text: inline(text.join(" ")) });
		}
	}
	return blocks;
}

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const textOf = (c: Cell): string => (typeof c === "string" ? c : c.text);

function html(b: Block): string {
	if (b.type === "heading") return `<h${b.level}>${esc(b.text)}</h${b.level}>`;
	if (b.type === "paragraph") return `<p>${esc(b.text)}</p>`;
	if (b.type === "list") {
		const tag = b.ordered ? "ol" : "ul";
		return `<${tag}>${b.items.map((i) => `<li>${esc(i)}</li>`).join("")}</${tag}>`;
	}
	const row = (cells: Cell[], tag: string): string =>
		`<tr>${cells
			.map((c) => {
				const span = typeof c === "string" ? "" : `${c.colspan ? ` colspan=${c.colspan}` : ""}${c.rowspan ? ` rowspan=${c.rowspan}` : ""}`;
				return `<${tag}${span}>${esc(textOf(c))}</${tag}>`;
			})
			.join("")}</tr>`;
	return `<table>${b.headerRows.map((r) => row(r, "th")).join("")}${b.rows.map((r) => row(r, "td")).join("")}</table>`;
}

const STYLE = `@page{size:A4;margin:0}body{margin:0;font:10.5pt/1.4 Helvetica,Arial,sans-serif;color:#000}
section{box-sizing:border-box;width:210mm;height:296.5mm;padding:20mm;overflow:hidden;break-after:page}
h1{font-size:20pt}h2{font-size:15pt}h3{font-size:12pt}h4{font-size:11pt}h1,h2,h3,h4{margin:.8em 0 .4em}
p,ul,ol,table{margin:0 0 .7em}table{border-collapse:collapse;width:100%;font-size:9pt}
td,th{border:.5pt solid #555;padding:1.5mm 2mm;text-align:left;vertical-align:top;overflow-wrap:break-word}th{background:#e8e8e8}`;

/** Fills A4 sections with whole blocks, in the browser, and notes which block went where. */
const PAGINATE = `const src=[...document.querySelectorAll('#src>*')],pages=[];let sec,inner;
const open=()=>{sec=document.createElement('section');inner=document.createElement('div');sec.append(inner);document.body.append(sec);pages.push([])};
const max=256*96/25.4;open();
src.forEach((el,i)=>{inner.append(el);
 if(inner.offsetHeight>max){el.remove();
  const last=pages.at(-1);let carry=[];
  if(last.length>1&&/^H\\d/.test(inner.lastElementChild?.tagName??'')){carry=[[last.pop(),inner.lastElementChild]];inner.lastElementChild.remove()}
  if(last.length>0)open();
  for(const[j,h]of carry){inner.append(h);pages.at(-1).push(j)}
  inner.append(el);if(inner.offsetHeight>max){el.remove();return}}
 pages.at(-1).push(i)});
document.getElementById('src').remove();const m=document.createElement('pre');m.id='map';m.style.display='none';m.textContent=JSON.stringify(pages);document.body.append(m);`;

function expectedPage(page: number, blocks: readonly Block[]): object {
	const text = blocks.flatMap((b) =>
		b.type === "heading" || b.type === "paragraph" ? [b.text] : b.type === "list" ? b.items : [],
	);
	return {
		page,
		text: text.join("\n"),
		headings: blocks.flatMap((b) => (b.type === "heading" ? [{ level: b.level, text: b.text }] : [])),
		tables: blocks.flatMap((b) => (b.type === "table" ? [{ headerRows: b.headerRows, rows: b.rows }] : [])),
	};
}

function diagramSvg(d: Diagram): string {
	const W = 170;
	const H = 170;
	const at = (id: string) => {
		const n = d.nodes.find((x) => x.id === id);
		if (n === undefined) throw new Error(`no node ${id}`);
		return { ...n, cx: 80 + n.x * W, cy: 80 + n.y * H, rx: n.kind === "task" ? 62 : 26, ry: n.kind === "task" ? 32 : 26 };
	};
	const parts = d.edges.map(({ from, to, label }) => {
		const a = at(from);
		const b = at(to);
		let points: number[][];
		if (a.y === b.y) points = [[a.cx + Math.sign(b.cx - a.cx) * a.rx, a.cy], [b.cx - Math.sign(b.cx - a.cx) * b.rx, b.cy]];
		else if (a.x === b.x) points = [[a.cx, a.cy + Math.sign(b.cy - a.cy) * a.ry], [b.cx, b.cy - Math.sign(b.cy - a.cy) * b.ry]];
		else if (a.kind === "gateway") points = [[a.cx, a.cy + Math.sign(b.cy - a.cy) * a.ry], [a.cx, b.cy], [b.cx - b.rx, b.cy]];
		else points = [[a.cx + a.rx, a.cy], [b.cx, a.cy], [b.cx, b.cy - Math.sign(b.cy - a.cy) * b.ry]];
		const p = points[0] ?? [0, 0];
		const q = points[1] ?? [0, 0];
		const mark = label === undefined ? "" : `<text x="${((p[0] ?? 0) + (q[0] ?? 0)) / 2 + 12}" y="${((p[1] ?? 0) + (q[1] ?? 0)) / 2 - 6}" font-size="13" text-anchor="middle">${label}</text>`;
		return `<polyline points="${points.map((x) => x.join(",")).join(" ")}" fill="none" stroke="#000" stroke-width="1.5" marker-end="url(#m)"/>${mark}`;
	});
	for (const { id } of d.nodes) {
		const n = at(id);
		const words = n.label.split(" ");
		const lines = n.kind === "task" && words.length > 1 ? [words.slice(0, Math.ceil(words.length / 2)).join(" "), words.slice(Math.ceil(words.length / 2)).join(" ")] : [n.label];
		const label = (x: number, y: number) => lines.map((l, i) => `<text x="${x}" y="${y + i * 16}" font-size="13" text-anchor="middle">${esc(l)}</text>`).join("");
		if (n.kind === "task") parts.push(`<rect x="${n.cx - 62}" y="${n.cy - 32}" width="124" height="64" rx="8" fill="#fff" stroke="#000"/>${label(n.cx, n.cy + (lines.length > 1 ? -3 : 5))}`);
		else if (n.kind === "event") parts.push(`<circle cx="${n.cx}" cy="${n.cy}" r="26" fill="#fff" stroke="#000"/>${label(n.cx, n.cy + 44)}`);
		else parts.push(`<path d="M${n.cx - 26} ${n.cy}l26 -26l26 26l-26 26z" fill="#fff" stroke="#000"/>${label(n.cx, n.cy - 34)}`);
	}
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 840 500" width="100%" font-family="Helvetica"><defs><marker id="m" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="9" markerHeight="9" orient="auto"><path d="M0 0L10 5L0 10z"/></marker></defs>${parts.join("")}</svg>`;
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			law: { type: "string" },
			chrome: { type: "string", default: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
		},
	});
	await rm(OUT, { recursive: true, force: true });
	for (const dir of ["digital", "scan", "tmp"]) await mkdir(`${OUT}/${dir}`, { recursive: true });
	const chrome = [values.chrome, "--headless=new", "--disable-gpu", `--user-data-dir=${OUT}/tmp/chrome`, "--no-first-run", "--disable-extensions"];
	const cases: string[] = [];

	const emit = async (id: string, pages: object[]): Promise<void> => {
		const pdf = `${OUT}/digital/${id}.pdf`;
		await $`pdftoppm -r 150 -gray ${pdf} ${OUT}/tmp/${id}`.quiet();
		const images = (await $`ls ${OUT}/tmp`.text()).split("\n").filter((f) => f.startsWith(`${id}-`) && f.endsWith(".pgm")).sort();
		if (images.length !== pages.length) throw new Error(`${id}: ${images.length} pages rendered, ${pages.length} expected`);
		// Fixed seed: the same scan every time. TrueColor, because ImageMagick
		// declares grey JPEGs in a PDF as RGB, which garbles the page.
		await $`magick ${images.map((f) => `${OUT}/tmp/${f}`)} -background white -rotate 0.5 +repage -seed 7 -attenuate 0.25 +noise Gaussian -colorspace sRGB -type TrueColor -density 150 -quality 55 -compress jpeg ${OUT}/scan/${id}.pdf`.quiet();
		for (const dir of ["digital", "scan"]) await Bun.write(`${OUT}/${dir}/${id}.expected.json`, JSON.stringify({ id, pages }, null, 2));
		cases.push(id);
		console.log(`${id}: ${pages.length} pages`);
	};
	const print = async (id: string, source: string): Promise<string> => {
		const file = `${OUT}/tmp/${id}.html`;
		await Bun.write(file, `<!doctype html><meta charset=utf-8><style>${STYLE}</style>${source}`);
		await $`${chrome} --no-pdf-header-footer --print-to-pdf=${OUT}/tmp/${id}.pdf file://${file}`.quiet();
		return $`${chrome} --dump-dom file://${file}`.quiet().text();
	};

	for (const [file, wanted] of DOCS) {
		const id = file.replace(/^.*\/|\.md$/g, "").toLowerCase();
		const blocks = parseMarkdown(await $`git -C ${ROOT} show ${REVISION}:${file}`.quiet().text());
		const dom = await print(id, `<div id=src>${blocks.map(html).join("")}</div><script>${PAGINATE}</script>`);
		const map = JSON.parse(/<pre id="map"[^>]*>([^<]*)</.exec(dom)?.[1] ?? "[]") as number[][];
		const count = Math.min(wanted, map.length);
		await $`pdfseparate -l ${count} ${OUT}/tmp/${id}.pdf ${OUT}/tmp/${id}-s%03d.pdf`.quiet();
		const parts = Array.from({ length: count }, (_, i) => `${OUT}/tmp/${id}-s${String(i + 1).padStart(3, "0")}.pdf`);
		await $`pdfunite ${parts} ${OUT}/digital/${id}.pdf`.quiet();
		await emit(id, map.slice(0, count).map((ix, p) => expectedPage(p + 1, ix.flatMap((i) => blocks[i] ?? []))));
	}

	const synthetic = resolve(ROOT, "scripts/eval/quality-set/synthetic");
	for (const { id } of (await Bun.file(`${synthetic}/manifest.json`).json()).cases as { id: string }[]) {
		const expected = (await Bun.file(`${synthetic}/${id}.expected.json`).json()) as {
			pages: { text?: string; headings?: { level: number; text: string }[]; tables?: { headerRows: Cell[][]; rows: Cell[][] }[] }[];
		};
		const body = expected.pages.map((p) => {
			const lines = (p.text ?? "").split("\n").map((t): Block => {
				const h = p.headings?.find((x) => x.text === t);
				return h === undefined ? { type: "paragraph", text: t } : { type: "heading", ...h };
			});
			const tables = (p.tables ?? []).map((t): Block => ({ type: "table", ...t }));
			return `<section>${[...lines, ...tables].map(html).join("")}</section>`;
		});
		await print(id, body.join(""));
		await copyFile(`${OUT}/tmp/${id}.pdf`, `${OUT}/digital/${id}.pdf`);
		await emit(id, expected.pages);
	}

	for (const d of DIAGRAMS) {
		await print(d.id, `<section><h1>Prozess</h1><p>Das Diagramm zeigt den Ablauf.</p>${diagramSvg(d)}</section>`);
		await copyFile(`${OUT}/tmp/${d.id}.pdf`, `${OUT}/digital/${d.id}.pdf`);
		await emit(d.id, [{ page: 1 }]);
	}

	if (values.law !== undefined) {
		const [first, last] = LAW_PAGES;
		await $`pdfseparate -f ${first} -l ${last} ${values.law} ${OUT}/tmp/law-s%03d.pdf`.quiet();
		const parts = Array.from({ length: last - first + 1 }, (_, i) => `${OUT}/tmp/law-s${String(first + i).padStart(3, "0")}.pdf`);
		await $`pdfunite ${parts} ${OUT}/digital/bdsg.pdf`.quiet();
		const pages: object[] = [];
		for (let p = 1; p <= parts.length; p++) {
			const text = await $`pdftotext -f ${p} -l ${p} ${OUT}/digital/bdsg.pdf -`.quiet().text();
			const lines = text.split("\n").map((l) => l.replace("\f", "").trim());
			pages.push({ page: p, text: lines.filter((l) => l !== "" && !LAW_FURNITURE.test(l)).join("\n") });
		}
		await emit("bdsg", pages);
	}

	for (const dir of ["digital", "scan"])
		await Bun.write(
			`${OUT}/${dir}/manifest.json`,
			JSON.stringify({ version: `1.0.0+${REVISION}`, kind: "public", description: `Extract set, ${dir}`, cases: cases.map((id) => ({ id })) }, null, 2),
		);
	await rm(`${OUT}/tmp`, { recursive: true, force: true });
}

if (import.meta.main) await main();
