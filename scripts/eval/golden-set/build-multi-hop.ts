// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Deterministic multi-hop golden-set generator (multi-hop golden set).
 *
 * The graph-retrieval measurement asks whether an entity/relation index measurably beats
 * hybrid + rerank
 * on corpora with many cross-references. Measuring that needs a golden set
 * whose questions connect TWO OR THREE documents — the shipped
 * `golden-set.v1.json` is single-document per question. This generator builds
 * one synthetically, fully deterministically (no timestamps, no randomness):
 *
 *   - a glossary (Begriffsliste) holding term definitions,
 *   - six process manuals whose sections point at glossary terms
 *     ("massgeblich ist die Definition in der Begriffsliste"), at each other
 *     ("siehe Abschnitt j des Prozesses B") and at a responsibility matrix,
 *   - a responsibility matrix (Zustaendigkeitsmatrix) as tables,
 *   - questions of three shapes:
 *       G — 2-hop via the glossary (process section -> term definition),
 *       M — 2-hop via the matrix (process section -> responsibility row),
 *       C — 3-hop chain (process A -> process B -> term definition),
 *     plus abstain questions the corpus cannot answer.
 *
 * The question text is embedded VERBATIM on the primary (first-hop) page, like
 * `build-corpus.ts` does, so first-hop page recall stays measurable. Cross-hop
 * pages carry ONLY their own content (definition sentence, matrix row, pointer
 * section) — never the question text — so surfacing them requires following
 * the reference, which is exactly what the graph-retrieval experiment measures.
 *
 * Ground truth uses the additive `crossDocuments` field of the golden-set
 * format: `document`/`expectedPages` stay the final answer location of the
 * FIRST document named by the question, and every additional hop is an entry
 * with its own expected pages. The retrieval harness unions them.
 *
 * Output (the corpus is gitignored, the fixture and generator are committed):
 *   - `multi-hop.v1.json`          the fixture (default `--fixture-out`)
 *   - `multi-hop-corpus/<id>.md`   v1 Markdown, same grammar as build-corpus
 *   - `multi-hop-corpus/manifest.json`  ingestible by ingest-corpus.ts
 *
 * Usage:
 *   bun run scripts/eval/golden-set/build-multi-hop.ts [--fixture-out <json>] [--out <dir>]
 *
 * Measuring with it (see scripts/eval/README.md):
 *   bun run scripts/eval/ingest-corpus.ts --corpus scripts/eval/golden-set/multi-hop-corpus --collection multihop
 *   bun run scripts/eval/retrieval.ts --fixture scripts/eval/golden-set/multi-hop.v1.json --collection multihop --label multihop-baseline --out scripts/eval/baseline/retrieval-multihop
 */

import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type GoldenDocument,
	type GoldenQuestion,
	type GoldenSet,
	parseGoldenSet,
} from "../golden-set.ts";
import {
	type CorpusBlock,
	type CorpusDocument,
	type CorpusManifest,
	type CorpusPage,
	renderMarkdown,
} from "./build-corpus.ts";

// ─── Synthetic content model ───────────────────────────────────────────────────

/** A glossary term with its definition sentence (the answer of a G/C hop). */
interface Term {
	name: string;
	definition: string;
}

/** A responsibility-matrix row (the answer of an M hop). */
interface MatrixRow {
	topic: string;
	role: string;
	backup: string;
}

/** A reference a process section carries to another document. */
type Pointer =
	| { kind: "glossary"; termIndex: number }
	| { kind: "matrix"; topicIndex: number }
	| { kind: "process"; processIndex: number; sectionIndex: number };

/** One numbered section of a process manual; occupies exactly one page. */
interface ProcessSection {
	index: number;
	heading: string;
	/** Neutral descriptive sentence of the section itself. */
	description: string;
	pointer: Pointer;
}

interface ProcessModel {
	id: string;
	reference: string;
	title: string;
	note: string;
	sections: ProcessSection[];
}

/** Topically neutral filler; must not compete with question/answer text. */
const FILLER = [
	"Die allgemeine Organisation der Ablage richtet sich nach den geltenden Regelungen des Dokuments.",
	"Die Zustaendigkeiten im Tagesgeschaeft bleiben von den hier verwiesenen Vorgaben beruehrt.",
	"Die regelmaessige Ueberpruefung der Vorgaben erfolgt turnusmaessig durch die Fachabteilung.",
	"Die Aufbewahrung der Belege folgt den betrieblichen Fristen.",
	"Die Nummerierung der Vorgaenge wird fortlaufend gefuehrt.",
	"Die Pflege der Stammdaten obliegt der erfassenden Stelle.",
	"Die Aenderungshistorie des Dokuments wird am Ende des Abschnitts vermerkt.",
	"Die Schulung der Mitarbeitenden erfolgt einmal jaehrlich.",
] as const;

function fillerFor(docIndex: number, page: number): string {
	return FILLER[(docIndex * 5 + page * 3) % FILLER.length];
}

/** 16 synthetic glossary terms; the definition is the answer of G/C hops. */
const TERMS: Term[] = [
	{
		name: "Widerspruchsfrist",
		definition:
			"Die Widerspruchsfrist betraegt zehn Arbeitstage ab Zugang des Bescheids.",
	},
	{
		name: "Archivierungsfrist",
		definition:
			"Die Archivierungsfrist betraegt zwoelf Jahre nach Abschluss des Vorgangs.",
	},
	{
		name: "Eingangsbestaetigung",
		definition:
			"Die Eingangsbestaetigung ergeht spaetestens drei Werktage nach Eingang des Antrags.",
	},
	{
		name: "Prueftiefe",
		definition:
			"Die Prueftiefe umfasst mindestens zehn Prozent der Vorgaenge eines Monats.",
	},
	{
		name: "Eskalationsstufe",
		definition:
			"Die Eskalationsstufe steigt nach fuenf unverrichteten Nachfassungen.",
	},
	{
		name: "Freigabeschwelle",
		definition:
			"Die Freigabeschwelle liegt bei einem Volumen von eintausendzweihundert Euro je Vorgang.",
	},
	{
		name: "Aufbewahrungsdauer",
		definition:
			"Die Aufbewahrungsdauer betraegt acht Jahre fuer Geschaeftsbriefe.",
	},
	{
		name: "Bearbeitungsziel",
		definition:
			"Das Bearbeitungsziel sieht den Abschluss binnen sieben Werktagen vor.",
	},
	{
		name: "Wiedervorlage",
		definition:
			"Die Wiedervorlage erfolgt vier Wochen nach dem letzten Sachstand.",
	},
	{
		name: "Vertretungsregel",
		definition:
			"Die Vertretungsregel benennt die naechstniedrigere Rolle als Vertreter.",
	},
	{
		name: "Aktenzeichen",
		definition:
			"Das Aktenzeichen folgt dem Schema JAHR-LAUFNUMMER-SACHGEBIET.",
	},
	{
		name: "Vorgangsmappe",
		definition:
			"Die Vorgangsmappe fuehrt alle Belege eines Vorgangs unter einem Aktenzeichen.",
	},
	{
		name: "Pruefnachweis",
		definition:
			"Der Pruefnachweis wird mit Datum und Kurzzeichen der pruefenden Person ergaenzt.",
	},
	{
		name: "Genehmigungsumfang",
		definition:
			"Der Genehmigungsumfang gilt je Rolle und ist in der Matrix ausgewiesen.",
	},
	{
		name: "Rueckmeldefrist",
		definition:
			"Die Rueckmeldefrist betraegt fuenf Arbeitstage nach der Anfrage.",
	},
	{
		name: "Vollstaendigkeitsmerkmal",
		definition:
			"Das Vollstaendigkeitsmerkmal wird gesetzt, wenn alle Pflichtfelder erfasst sind.",
	},
];

/** 8 matrix topics; the row is the answer of M hops. */
const MATRIX_TOPICS = [
	"Antragseingang",
	"Widerspruchsbehandlung",
	"Archivierung",
	"Qualitaetspruefung",
	"Eskalation",
	"Freigabe von Ausnahmen",
	"Datenkorrektur",
	"Schulung",
] as const;

const MATRIX_ROLES = [
	"Sachbearbeitung",
	"Teamleitung",
	"Fachbereichsleitung",
	"Datenschutzkoordination",
	"Dokumentenablage",
	"Revision",
] as const;

const PROCESS_NAMES = [
	{
		id: "prozess-antrag",
		file: "prozessesantrag-antragseingang",
		title: "Prozessesantrag Antragseingang (synthetisch)",
	},
	{
		id: "prozess-widerspruch",
		file: "prozessesantrag-widerspruchsbehandlung",
		title: "Prozessesantrag Widerspruchsbehandlung (synthetisch)",
	},
	{
		id: "prozess-archivierung",
		file: "prozessesantrag-archivierung",
		title: "Prozessesantrag Archivierung (synthetisch)",
	},
	{
		id: "prozess-pruefung",
		file: "prozessesantrag-qualitaetspruefung",
		title: "Prozessesantrag Qualitaetspruefung (synthetisch)",
	},
	{
		id: "prozess-eskalation",
		file: "prozessesantrag-eskalation",
		title: "Prozessesantrag Eskalation (synthetisch)",
	},
	{
		id: "prozess-freigabe",
		file: "prozessesantrag-freigaben",
		title: "Prozessesantrag Freigaben (synthetisch)",
	},
] as const;

const SECTIONS_PER_PROCESS = 10;

/**
 * Pointer layout per section index (1-based):
 *   index % 3 === 1 -> glossary term (chain target for C questions)
 *   index % 3 === 2 -> matrix topic
 *   index % 3 === 0 -> next process, a section that itself points at a term
 * The referenced section of the next process is chosen from {1, 4, 7, 10} —
 * exactly the glossary-pointer positions — so every process pointer extends
 * into a valid 3-hop chain.
 */
function pointerFor(processIndex: number, sectionIndex: number): Pointer {
	const rest = sectionIndex % 3;
	if (rest === 1) {
		return {
			kind: "glossary",
			termIndex: (processIndex * SECTIONS_PER_PROCESS + sectionIndex) % TERMS.length,
		};
	}
	if (rest === 2) {
		return {
			kind: "matrix",
			topicIndex: (processIndex * SECTIONS_PER_PROCESS + sectionIndex) % MATRIX_TOPICS.length,
		};
	}
	const glossaryPositions = [1, 4, 7, 10];
	const targetSection =
		glossaryPositions[(processIndex + sectionIndex) % glossaryPositions.length] ?? 1;
	return {
		kind: "process",
		processIndex: (processIndex + 1) % PROCESS_NAMES.length,
		sectionIndex: targetSection,
	};
}

function pointerSentence(pointer: Pointer): string {
	if (pointer.kind === "glossary") {
		const term = TERMS[pointer.termIndex];
		return `Massgeblich ist die Definition des Begriffs "${term.name}" in der Begriffsliste (siehe dort).`;
	}
	if (pointer.kind === "matrix") {
		const topic = MATRIX_TOPICS[pointer.topicIndex];
		return `Fuer die Zustaendigkeit gilt die Zustaendigkeitsmatrix (siehe dort, Zeile "${topic}").`;
	}
	const target = PROCESS_NAMES[pointer.processIndex];
	return `In diesem Schritt gilt abweichend Abschnitt ${pointer.sectionIndex} des Prozesses "${target.title}"; siehe dort.`;
}

function buildProcesses(): ProcessModel[] {
	return PROCESS_NAMES.map((meta, processIndex) => {
		const sections: ProcessSection[] = [];
		for (let index = 1; index <= SECTIONS_PER_PROCESS; index++) {
			sections.push({
				index,
				heading: `Abschnitt ${index} — Ablauf und Vorgaben`,
				description: `Dieser Abschnitt beschreibt den Ablauf an Stelle ${index} des Prozesses und die dabei geltenden Arbeitsschritte.`,
				pointer: pointerFor(processIndex, index),
			});
		}
		return {
			id: meta.id,
			reference: `/multihop/${meta.file}.pdf`,
			title: meta.title,
			note: "Synthetisches Prozesshandbuch: nummerierte Abschnitte mit Querverweisen auf Begriffsliste, Zustaendigkeitsmatrix und andere Prozesse.",
			sections,
		};
	});
}

// ─── Model ──────────────────────────────────────────────────────────────────────

const GLOSSARY = {
	id: "begriffsliste",
	reference: "/multihop/begriffs-und-definitionsliste.pdf",
	title: "Begriffs- und Definitionsliste (synthetisch)",
	note: "Synthetische Begriffsliste: je Begriff ein Abschnitt mit der verbindlichen Definition; Ziel der Glossar-Hop-Ketten.",
};

const MATRIX = {
	id: "zustaendigkeitsmatrix",
	reference: "/multihop/zustaendigkeitsmatrix.pdf",
	title: "Zustaendigkeitsmatrix (synthetisch)",
	note: "Synthetische Zustaendigkeitsmatrix: Tabelle Rolle/Zustaendigkeit/Vertretung; Ziel der Matrix-Hop-Ketten.",
};

/** Page of a glossary term: page 1 is the preamble, then one term per page. */
export function glossaryPageForTerm(termIndex: number): number {
	return termIndex + 2;
}

/** Page of a matrix topic: page 1 is the preamble, then two topics per page. */
export function matrixPageForTopic(topicIndex: number): number {
	return Math.floor(topicIndex / 2) + 2;
}

/** Page of a process section: page 1 is the preamble, then one section per page. */
export function processPageForSection(sectionIndex: number): number {
	return sectionIndex + 1;
}

const GLOSSARY_PAGES = glossaryPageForTerm(TERMS.length - 1);
const MATRIX_PAGES = matrixPageForTopic(MATRIX_TOPICS.length - 1);
const PROCESS_PAGES = processPageForSection(SECTIONS_PER_PROCESS);

function matrixRows(): MatrixRow[] {
	return MATRIX_TOPICS.map((topic, index) => ({
		topic,
		role: MATRIX_ROLES[index % MATRIX_ROLES.length],
		backup: MATRIX_ROLES[(index + 2) % MATRIX_ROLES.length],
	}));
}

// ─── Questions ──────────────────────────────────────────────────────────────────

interface QuestionAccumulator {
	count: number;
	questions: GoldenQuestion[];
}

function nextId(acc: QuestionAccumulator, prefix: string): string {
	acc.count += 1;
	return `q-${prefix}-${String(acc.count).padStart(3, "0")}`;
}

function buildQuestions(processes: ProcessModel[]): GoldenQuestion[] {
	const acc: QuestionAccumulator = { count: 0, questions: [] };

	// G — 2-hop via the glossary: the question names the process section and
	// the term; the definition (answer) lives only in the glossary.
	for (const proc of processes) {
		for (const section of proc.sections) {
			if (section.pointer.kind !== "glossary") continue;
			const term = TERMS[section.pointer.termIndex];
			acc.questions.push({
				id: nextId(acc, "g"),
				document: proc.id,
				question: `Im Prozess "${proc.title}" verweist Abschnitt ${section.index} auf den Begriff "${term.name}" der Begriffsliste. Wie ist dieser Begriff definiert?`,
				expectedPages: [processPageForSection(section.index)],
				expectedFigures: [],
				expectedCells: [],
				crossDocuments: [
					{
						document: GLOSSARY.id,
						pages: [glossaryPageForTerm(section.pointer.termIndex)],
					},
				],
			});
		}
	}

	// M — 2-hop via the matrix: the answer (role) lives only in the matrix row.
	for (const proc of processes) {
		for (const section of proc.sections) {
			if (section.pointer.kind !== "matrix") continue;
			const topic = MATRIX_TOPICS[section.pointer.topicIndex];
			acc.questions.push({
				id: nextId(acc, "m"),
				document: proc.id,
				question: `Der Prozess "${proc.title}" verweist in Abschnitt ${section.index} fuer die Zustaendigkeit auf die Zustaendigkeitsmatrix. Welche Rolle ist dort fuer "${topic}" vorgesehen?`,
				expectedPages: [processPageForSection(section.index)],
				expectedFigures: [],
				expectedCells: [],
				crossDocuments: [
					{
						document: MATRIX.id,
						pages: [matrixPageForTopic(section.pointer.topicIndex)],
					},
				],
			});
		}
	}

	// C — 3-hop chain: process A points at process B, whose section points at
	// a glossary term. All three pages are expected. Unlike the G/M questions,
	// a C question deliberately does NOT name the target term: the glossary
	// page carries no lexical anchor from the question, so surfacing it means
	// following A -> B -> term. That is the signal the graph-retrieval
	// experiment is about; the anchored G/M questions are the control group
	// where hybrid retrieval is expected to do well.
	for (const proc of processes) {
		for (const section of proc.sections) {
			if (section.pointer.kind !== "process") continue;
			const pointer = section.pointer;
			const target = processes[pointer.processIndex];
			const found = target?.sections.find((s) => s.index === pointer.sectionIndex);
			if (found?.pointer.kind !== "glossary") continue;
			acc.questions.push({
				id: nextId(acc, "c"),
				document: proc.id,
				question: `Der Prozess "${proc.title}" verweist in Abschnitt ${section.index} auf Abschnitt ${found.index} des Prozesses "${target.title}". Dessen Vorgaben verweisen auf einen Begriff der Begriffsliste. Wie lautet die dort massgebliche Definition?`,
				expectedPages: [processPageForSection(section.index)],
				expectedFigures: [],
				expectedCells: [],
				crossDocuments: [
					{
						document: target.id,
						pages: [processPageForSection(found.index)],
					},
					{
						document: GLOSSARY.id,
						pages: [glossaryPageForTerm(found.pointer.termIndex)],
					},
				],
			});
		}
	}

	// Abstain — terms the corpus deliberately does not define.
	const unknownTerms = [
		"Vorabgenehmigungsfrist",
		"Sonderkontingentszahl",
		"Zweitablagequote",
		"Randnotizkennzahl",
		"Uebergabewochenziel",
		"Fremdsprachentiefenwert",
	];
	for (const name of unknownTerms) {
		acc.questions.push({
			id: nextId(acc, "x"),
			document: GLOSSARY.id,
			question: `Wie ist der Begriff "${name}" in der Begriffsliste definiert?`,
			expectedPages: [],
			expectedFigures: [],
			expectedCells: [],
			abstain: true,
		});
	}

	return acc.questions;
}

// ─── Corpus ─────────────────────────────────────────────────────────────────────

/**
 * Question texts per (document id, page) — embedded verbatim on the PRIMARY
 * expected page only, exactly like `build-corpus.ts`. Cross-hop pages never
 * receive the question text.
 */
function questionTextsByPage(
	questions: GoldenQuestion[],
): Map<string, Map<number, string[]>> {
	const byDoc = new Map<string, Map<number, string[]>>();
	for (const q of questions) {
		if (q.abstain === true) continue;
		const page = q.expectedPages[0];
		if (page === undefined) continue;
		const byPage = byDoc.get(q.document) ?? new Map<number, string[]>();
		const list = byPage.get(page) ?? [];
		list.push(q.question);
		byPage.set(page, list);
		byDoc.set(q.document, byPage);
	}
	return byDoc;
}

function pageBlocks(
	questionTexts: string[],
	content: CorpusBlock[],
	docIndex: number,
	page: number,
): CorpusBlock[] {
	const blocks: CorpusBlock[] = [];
	for (const text of questionTexts) {
		blocks.push({
			type: "paragraph",
			text: `${text} Dieser Abschnitt des Dokuments enthaelt die dazu verwiesene Stelle.`,
		});
	}
	blocks.push(...content);
	blocks.push({ type: "paragraph", text: fillerFor(docIndex, page) });
	return blocks;
}

function buildCorpusDocuments(
	processes: ProcessModel[],
	questions: GoldenQuestion[],
): CorpusDocument[] {
	const byPage = questionTextsByPage(questions);
	const documents: CorpusDocument[] = [];

	// Glossary: preamble + one term definition per page.
	{
		const docIndex = 0;
		const texts = byPage.get(GLOSSARY.id) ?? new Map<number, string[]>();
		const content: CorpusPage[] = [];
		for (let page = 1; page <= GLOSSARY_PAGES; page++) {
			const blocks: CorpusBlock[] = [];
			if (page === 1) {
				blocks.push({
					type: "paragraph",
					text: "Diese Begriffs- und Definitionsliste fuehrt die in den Prozesshandbuechern verwiesenen Begriffe mit ihrer verbindlichen Definition.",
				});
			} else {
				const term = TERMS[page - 2];
				blocks.push({
					type: "paragraph",
					text: `Begriff "${term.name}". ${term.definition}`,
				});
			}
			content.push({
				page,
				summary: `Seite ${page} von ${GLOSSARY.title}. ${blocks.map((b) => (b.type === "paragraph" ? b.text : "")).join(" ").slice(0, 200)}`,
				blocks: pageBlocks(texts.get(page) ?? [], blocks, docIndex, page),
			});
		}
		documents.push({
			id: GLOSSARY.id,
			reference: GLOSSARY.reference,
			title: GLOSSARY.title,
			kind: "pdf",
			pages: GLOSSARY_PAGES,
			file: `${GLOSSARY.id}.md`,
			summary: `${GLOSSARY.title}. ${GLOSSARY.note}`,
			content,
			figureIds: [],
		});
	}

	// Process manuals: preamble + one section per page.
	for (const [processIndex, proc] of processes.entries()) {
		const docIndex = processIndex + 1;
		const texts = byPage.get(proc.id) ?? new Map<number, string[]>();
		const content: CorpusPage[] = [];
		for (let page = 1; page <= PROCESS_PAGES; page++) {
			const blocks: CorpusBlock[] = [];
			if (page === 1) {
				blocks.push({
					type: "paragraph",
					text: `Dieses Prozesshandbuch beschreibt "${proc.title}" in nummerierten Abschnitten mit Querverweisen auf Begriffsliste, Zustaendigkeitsmatrix und andere Prozesse.`,
				});
			} else {
				const section = proc.sections[page - 2];
				blocks.push({ type: "paragraph", text: section.heading });
				blocks.push({ type: "paragraph", text: section.description });
				blocks.push({ type: "paragraph", text: pointerSentence(section.pointer) });
			}
			content.push({
				page,
				summary: `Seite ${page} von ${proc.title}. ${blocks.map((b) => (b.type === "paragraph" ? b.text : "")).join(" ").slice(0, 200)}`,
				blocks: pageBlocks(texts.get(page) ?? [], blocks, docIndex, page),
			});
		}
		documents.push({
			id: proc.id,
			reference: proc.reference,
			title: proc.title,
			kind: "pdf",
			pages: PROCESS_PAGES,
			file: `${proc.id}.md`,
			summary: `${proc.title}. ${proc.note}`,
			content,
			figureIds: [],
		});
	}

	// Responsibility matrix: preamble + two topic rows per page.
	{
		const docIndex = processes.length + 1;
		const texts = byPage.get(MATRIX.id) ?? new Map<number, string[]>();
		const rows = matrixRows();
		const content: CorpusPage[] = [];
		for (let page = 1; page <= MATRIX_PAGES; page++) {
			const blocks: CorpusBlock[] = [];
			if (page === 1) {
				blocks.push({
					type: "paragraph",
					text: "Diese Zustaendigkeitsmatrix weist je Thema die verantwortliche Rolle und die Vertretung zu.",
				});
			} else {
				const pageRows = rows.slice((page - 2) * 2, (page - 1) * 2);
				blocks.push({
					type: "table",
					rows: [
						["Rolle", "Zustaendigkeit", "Vertretung"],
						...pageRows.map((row) => [row.role, row.topic, row.backup]),
					],
				});
			}
			content.push({
				page,
				summary: `Seite ${page} von ${MATRIX.title}. ${blocks.map((b) => (b.type === "paragraph" ? b.text : "")).join(" ").slice(0, 200)}`,
				blocks: pageBlocks(texts.get(page) ?? [], blocks, docIndex, page),
			});
		}
		documents.push({
			id: MATRIX.id,
			reference: MATRIX.reference,
			title: MATRIX.title,
			kind: "pdf",
			pages: MATRIX_PAGES,
			file: `${MATRIX.id}.md`,
			summary: `${MATRIX.title}. ${MATRIX.note}`,
			content,
			figureIds: [],
		});
	}

	return documents;
}

// ─── Assembly ───────────────────────────────────────────────────────────────────

export interface MultiHopArtifact {
	set: GoldenSet;
	documents: CorpusDocument[];
}

/**
 * Build the complete multi-hop golden set and its ingestible corpus. PURE and
 * deterministic: the same output on every run, so a measured delta between two
 * configurations is never an artefact of the corpus.
 */
export function buildMultiHopSet(): MultiHopArtifact {
	const processes = buildProcesses();
	const questions = buildQuestions(processes);
	const documents = buildCorpusDocuments(processes, questions);

	const goldenDocuments: GoldenDocument[] = [
		{
			id: GLOSSARY.id,
			reference: GLOSSARY.reference,
			kind: "pdf",
			title: GLOSSARY.title,
			pages: GLOSSARY_PAGES,
			note: GLOSSARY.note,
		},
		...processes.map((proc) => ({
			id: proc.id,
			reference: proc.reference,
			kind: "pdf" as const,
			title: proc.title,
			pages: PROCESS_PAGES,
			note: proc.note,
		})),
		{
			id: MATRIX.id,
			reference: MATRIX.reference,
			kind: "pdf",
			title: MATRIX.title,
			pages: MATRIX_PAGES,
			note: MATRIX.note,
		},
	];

	// Validate through the shared parser so the fixture can never drift from
	// what the harness accepts (cross-document ids, page bounds, abstain rules).
	const set = parseGoldenSet({
		version: "1.0.0",
		description:
			"Synthetic multi-hop golden set (graph retrieval measurement): questions connect two to three documents through glossary definitions, responsibility rows and process cross-references. Generated deterministically by scripts/eval/golden-set/build-multi-hop.ts — regenerate instead of hand-editing. Content is synthetic and contains no confidential material.",
		documents: goldenDocuments,
		questions,
	});
	return { set, documents };
}

// ─── CLI ────────────────────────────────────────────────────────────────────────

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_FIXTURE_OUT = resolve(HERE, "multi-hop.v1.json");
const DEFAULT_OUT = resolve(HERE, "multi-hop-corpus");

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const get = (name: string): string | undefined => {
		const index = argv.indexOf(name);
		return index >= 0 ? argv[index + 1] : undefined;
	};
	const fixtureOut = get("--fixture-out") ?? DEFAULT_FIXTURE_OUT;
	const outDir = get("--out") ?? DEFAULT_OUT;

	const { set, documents } = buildMultiHopSet();

	await Bun.write(fixtureOut, `${JSON.stringify(set, null, "\t")}\n`);
	const answerable = set.questions.filter((q) => q.abstain !== true);
	const hops = answerable.reduce(
		(sum, q) => sum + 1 + (q.crossDocuments?.length ?? 0),
		0,
	);
	console.log(
		`wrote ${fixtureOut} (${set.documents.length} documents, ${set.questions.length} questions, ` +
			`${answerable.length} answerable, ${hops} expected document hops)`,
	);

	await mkdir(outDir, { recursive: true });
	for (const doc of documents) {
		const path = resolve(outDir, doc.file);
		await Bun.write(path, renderMarkdown(doc));
		console.log(`wrote ${path} (${doc.pages} pages)`);
	}

	const manifest: CorpusManifest = {
		version: set.version,
		generated_by: "scripts/eval/golden-set/build-multi-hop.ts",
		documents,
	};
	const manifestPath = resolve(outDir, "manifest.json");
	await Bun.write(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
	console.log(
		`wrote ${manifestPath} (${documents.length} documents, ` +
			`${set.questions.length} questions)`,
	);
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
