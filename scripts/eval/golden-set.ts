// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Golden-set fixture model and loader for the retrieval eval harness.
 *
 * The fixture is a versioned JSON file (see `golden-set/*.json`). It describes a
 * small set of representative documents and 100–150 questions, each annotated
 * with the page, figure and/or table cell that a correct answer must come from.
 *
 * The fixture that ships in the repository is deliberately **synthetic**: it
 * carries no confidential content so it survives the public-tree guard
 * (`bun run verify:public`). A deployment points the harness at its own,
 * out-of-tree fixture through `--fixture` when it wants to measure against real
 * corpora.
 *
 * References follow the Search result contract:
 *   - a document is addressed by its `base_ref` (path-style, NFC),
 *   - a page by `<base_ref>#page=<n>`,
 *   - a figure by `<base_ref>#figure=<figureId>`,
 *   - a table cell by `<base_ref>#page=<n>;cell=<row>,<col>`.
 * The harness derives the same references from a search hit's `base_ref` and
 * `evidence` (`page_start`/`page_end`, `modality:"image"` + `figure_id`), so a
 * comparison is a plain set-membership test.
 *
 * Validation is intentionally dependency-free (no zod at the repo root) so the
 * harness runs with `bun run scripts/eval/retrieval.ts` without extra installs.
 */

export type GoldenDocumentKind =
	| "docx"
	| "bpmn"
	| "ui_mask"
	| "plan"
	| "pdf"
	| "xlsx"
	| "pptx";

const DOCUMENT_KINDS: readonly GoldenDocumentKind[] = [
	"docx",
	"bpmn",
	"ui_mask",
	"plan",
	"pdf",
	"xlsx",
	"pptx",
];

/** One document in the golden set. */
export interface GoldenDocument {
	/** Stable id used to reference the document from questions. */
	id: string;
	/** `base_ref` under which the document is (or will be) indexed. */
	reference: string;
	/** Original file type, for reporting and coverage checks. */
	kind: GoldenDocumentKind;
	/** Human-readable title. */
	title: string;
	/** Total page count, used to sanity-check expected pages. */
	pages: number;
	/** Optional note describing what the (synthetic) document contains. */
	note?: string;
}

/** A table-cell coordinate on a given page (1-based row/column). */
export interface TableCell {
	page: number;
	row: number;
	col: number;
}

/**
 * A page/figure expectation on a SECOND document of a multi-hop answer chain
 * (WS-19). The question's `document`/`expectedPages` still carry the FINAL
 * answer location; each entry names another document of the same set whose
 * pages a good retrieval must also surface — e.g. the glossary page defining
 * the term the question uses, or the process section that points on to the
 * answer. Absent for single-document questions, so existing fixtures stay
 * valid unchanged.
 */
export interface ExpectedDocumentRef {
	/** `id` of a document in the same golden set. */
	document: string;
	/** Expected page number(s) (1-based) on that document. */
	pages?: number[];
	/** Expected figure id(s) on that document. */
	figures?: string[];
}

/**
 * Ground-truth extraction annotations for a question (task T2.10). Where the
 * page/figure/cell references above locate *where* an answer lives (retrieval),
 * these carry the *content* a correct extraction must reproduce, so the
 * extraction-quality metrics (table-cell accuracy, label-coverage, BPMN
 * node/edge recall) can score the pipeline's output against a known truth.
 *
 * Every field is optional; a question annotates only the facet it exercises.
 */
export interface ExtractionAnnotation {
	/**
	 * Expected table content as a grid of rows of cell values, position-aware.
	 * Row/column order matches the produced table's reading order.
	 */
	expectedTable?: string[][];
	/** Expected labels a correct figure transcription must surface. */
	expectedLabels?: string[];
	/** Expected BPMN/flowchart nodes (by id and/or label). */
	expectedNodes?: { id?: string; label?: string }[];
	/** Expected BPMN/flowchart directed edges (from→to, node ids). */
	expectedEdges?: { from: string; to: string }[];
}

/** One evaluation question with its ground-truth answer location(s). */
export interface GoldenQuestion {
	id: string;
	/** Document this question is answered from. */
	document: string;
	/** Natural-language question sent to Search verbatim. */
	question: string;
	/** Expected page number(s) (1-based). */
	expectedPages: number[];
	/** Expected figure id(s) on the document, when the answer is a figure. */
	expectedFigures: string[];
	/** Expected table cell(s), when the answer is a specific cell. */
	expectedCells: TableCell[];
	/**
	 * Ground-truth extraction content for the extraction-quality metrics
	 * (task T2.10). Absent for questions that only exercise retrieval.
	 */
	extraction?: ExtractionAnnotation;
	/**
	 * Additional documents a multi-hop answer must connect (WS-19). The
	 * harness adds their expected pages/figures to the ground truth, so
	 * Recall@k credits retrieval of every hop, not only the final answer
	 * page. Absent for single-document questions.
	 */
	crossDocuments?: ExpectedDocumentRef[];
	/**
	 * True for an unanswerable question: the corpus holds no answer, so the
	 * expected outcome is "no hit" (abstention). Such a question carries no
	 * expected page, figure or cell and is excluded from the corpus builder.
	 */
	abstain?: boolean;
}

/** The full versioned fixture. */
export interface GoldenSet {
	/** Semantic version of the fixture; bump on every change. */
	version: string;
	/** Free-text description of provenance and intent. */
	description?: string;
	/**
	 * Optional provenance of the annotations (task T2.1). A private goldset
	 * lives outside this repository; the block records where it came from and
	 * whether it holds personal data, so the harness can refuse to write
	 * question or answer text into a report it might be shared as.
	 */
	provenance?: GoldenSetProvenance;
	documents: GoldenDocument[];
	questions: GoldenQuestion[];
}

/**
 * Provenance of a goldset (task T2.1). Every field is optional so the shipped
 * synthetic fixtures stay valid unchanged. `contains_personal_data` is the
 * operative one: when true, the harness writes only ids into its reports.
 */
export interface GoldenSetProvenance {
	/** Stable identifier of the dataset, e.g. `acme-claims-2026-q1`. */
	dataset_id?: string;
	/** Who annotated it (person or team), for accountability. */
	created_by?: string;
	/** Version of the annotation guideline the annotators worked from. */
	annotation_guideline_version?: string;
	/** Licence or usage restriction of the underlying documents. */
	license?: string;
	/**
	 * True when questions or expected answers contain personal data. The
	 * harness then redacts question and answer text from every report and
	 * prints identifiers only.
	 */
	contains_personal_data?: boolean;
}

/** Parse the optional `provenance` block of a goldset. */
export function parseProvenance(
	value: unknown,
	path = "provenance",
): GoldenSetProvenance {
	if (!isRecord(value)) throw new GoldenSetError(`${path} must be an object`);
	const provenance: GoldenSetProvenance = {};
	for (const key of [
		"dataset_id",
		"created_by",
		"annotation_guideline_version",
		"license",
	] as const) {
		if (value[key] !== undefined) {
			provenance[key] = requireString(value[key], `${path}.${key}`);
		}
	}
	if (value.contains_personal_data !== undefined) {
		if (typeof value.contains_personal_data !== "boolean") {
			throw new GoldenSetError(`${path}.contains_personal_data must be a boolean`);
		}
		provenance.contains_personal_data = value.contains_personal_data;
	}
	return provenance;
}

/**
 * True when a goldset is marked as holding personal data. Absent provenance is
 * treated as "no personal data", which is the case for every fixture that
 * ships in this repository.
 */
export function containsPersonalData(set: GoldenSet): boolean {
	return set.provenance?.contains_personal_data === true;
}

/**
 * Render a question or answer for anything the harness writes (reports, logs,
 * error messages). A goldset without personal data keeps the text; a set
 * marked `contains_personal_data` contributes identifiers only, so a report of
 * such a run can be shared without leaking the annotated content (T2.1).
 */
export function safeText(
	set: GoldenSet,
	id: string,
	text: string,
): string {
	return containsPersonalData(set) ? `<redacted ${id}>` : text;
}

class GoldenSetError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, path: string): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw new GoldenSetError(`${path} must be a non-empty string`);
	}
	return value;
}

function requirePositiveInt(value: unknown, path: string): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		throw new GoldenSetError(`${path} must be a positive integer`);
	}
	return value;
}

function optionalIntArray(value: unknown, path: string): number[] {
	if (value === undefined) return [];
	if (!Array.isArray(value))
		throw new GoldenSetError(`${path} must be an array`);
	return value.map((entry, index) =>
		requirePositiveInt(entry, `${path}[${index}]`),
	);
}

function optionalStringArray(value: unknown, path: string): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value))
		throw new GoldenSetError(`${path} must be an array`);
	return value.map((entry, index) => requireString(entry, `${path}[${index}]`));
}

function parseGrid(value: unknown, path: string): string[][] {
	if (!Array.isArray(value))
		throw new GoldenSetError(`${path} must be an array of rows`);
	return value.map((row, rowIndex) => {
		if (!Array.isArray(row))
			throw new GoldenSetError(
				`${path}[${rowIndex}] must be an array of cells`,
			);
		return row.map((cell, colIndex) => {
			if (typeof cell !== "string")
				throw new GoldenSetError(
					`${path}[${rowIndex}][${colIndex}] must be a string`,
				);
			return cell;
		});
	});
}

function parseNode(
	value: unknown,
	path: string,
): { id?: string; label?: string } {
	if (!isRecord(value)) throw new GoldenSetError(`${path} must be an object`);
	const node: { id?: string; label?: string } = {};
	if (value.id !== undefined) node.id = requireString(value.id, `${path}.id`);
	if (value.label !== undefined)
		node.label = requireString(value.label, `${path}.label`);
	if (node.id === undefined && node.label === undefined) {
		throw new GoldenSetError(`${path} must have an id or a label`);
	}
	return node;
}

function parseEdge(value: unknown, path: string): { from: string; to: string } {
	if (!isRecord(value)) throw new GoldenSetError(`${path} must be an object`);
	return {
		from: requireString(value.from, `${path}.from`),
		to: requireString(value.to, `${path}.to`),
	};
}

function parseExtraction(value: unknown, path: string): ExtractionAnnotation {
	if (!isRecord(value)) throw new GoldenSetError(`${path} must be an object`);
	const annotation: ExtractionAnnotation = {};
	if (value.expectedTable !== undefined) {
		annotation.expectedTable = parseGrid(
			value.expectedTable,
			`${path}.expectedTable`,
		);
	}
	if (value.expectedLabels !== undefined) {
		annotation.expectedLabels = optionalStringArray(
			value.expectedLabels,
			`${path}.expectedLabels`,
		);
	}
	if (value.expectedNodes !== undefined) {
		if (!Array.isArray(value.expectedNodes))
			throw new GoldenSetError(`${path}.expectedNodes must be an array`);
		annotation.expectedNodes = value.expectedNodes.map((node, index) =>
			parseNode(node, `${path}.expectedNodes[${index}]`),
		);
	}
	if (value.expectedEdges !== undefined) {
		if (!Array.isArray(value.expectedEdges))
			throw new GoldenSetError(`${path}.expectedEdges must be an array`);
		annotation.expectedEdges = value.expectedEdges.map((edge, index) =>
			parseEdge(edge, `${path}.expectedEdges[${index}]`),
		);
	}
	return annotation;
}

function parseCell(value: unknown, path: string): TableCell {
	if (!isRecord(value)) throw new GoldenSetError(`${path} must be an object`);
	return {
		page: requirePositiveInt(value.page, `${path}.page`),
		row: requirePositiveInt(value.row, `${path}.row`),
		col: requirePositiveInt(value.col, `${path}.col`),
	};
}

function parseExpectedDocumentRef(
	value: unknown,
	path: string,
): ExpectedDocumentRef {
	if (!isRecord(value)) throw new GoldenSetError(`${path} must be an object`);
	const ref: ExpectedDocumentRef = {
		document: requireString(value.document, `${path}.document`),
	};
	if (value.pages !== undefined) {
		ref.pages = optionalIntArray(value.pages, `${path}.pages`);
	}
	if (value.figures !== undefined) {
		ref.figures = optionalStringArray(value.figures, `${path}.figures`);
	}
	if (ref.pages === undefined && ref.figures === undefined) {
		throw new GoldenSetError(`${path} must expect at least pages or figures`);
	}
	return ref;
}

function parseDocument(value: unknown, path: string): GoldenDocument {
	if (!isRecord(value)) throw new GoldenSetError(`${path} must be an object`);
	const kind = requireString(value.kind, `${path}.kind`) as GoldenDocumentKind;
	if (!DOCUMENT_KINDS.includes(kind)) {
		throw new GoldenSetError(
			`${path}.kind "${kind}" is not one of ${DOCUMENT_KINDS.join(", ")}`,
		);
	}
	const doc: GoldenDocument = {
		id: requireString(value.id, `${path}.id`),
		reference: requireString(value.reference, `${path}.reference`),
		kind,
		title: requireString(value.title, `${path}.title`),
		pages: requirePositiveInt(value.pages, `${path}.pages`),
	};
	if (value.note !== undefined)
		doc.note = requireString(value.note, `${path}.note`);
	return doc;
}

function parseQuestion(value: unknown, path: string): GoldenQuestion {
	if (!isRecord(value)) throw new GoldenSetError(`${path} must be an object`);
	const cells = value.expectedCells;
	const question: GoldenQuestion = {
		id: requireString(value.id, `${path}.id`),
		document: requireString(value.document, `${path}.document`),
		question: requireString(value.question, `${path}.question`),
		expectedPages: optionalIntArray(
			value.expectedPages,
			`${path}.expectedPages`,
		),
		expectedFigures: optionalStringArray(
			value.expectedFigures,
			`${path}.expectedFigures`,
		),
		expectedCells:
			cells === undefined
				? []
				: Array.isArray(cells)
					? cells.map((cell, index) =>
							parseCell(cell, `${path}.expectedCells[${index}]`),
						)
					: (() => {
							throw new GoldenSetError(
								`${path}.expectedCells must be an array`,
							);
						})(),
	};
	if (value.extraction !== undefined) {
		question.extraction = parseExtraction(
			value.extraction,
			`${path}.extraction`,
		);
	}
	if (value.crossDocuments !== undefined) {
		if (!Array.isArray(value.crossDocuments)) {
			throw new GoldenSetError(`${path}.crossDocuments must be an array`);
		}
		question.crossDocuments = value.crossDocuments.map((ref, index) =>
			parseExpectedDocumentRef(ref, `${path}.crossDocuments[${index}]`),
		);
	}
	if (value.abstain !== undefined) {
		if (typeof value.abstain !== "boolean") {
			throw new GoldenSetError(`${path}.abstain must be a boolean`);
		}
		if (value.abstain) question.abstain = true;
	}
	return question;
}

/** Parse and validate a golden set from an unknown JSON value. */
export function parseGoldenSet(value: unknown): GoldenSet {
	if (!isRecord(value))
		throw new GoldenSetError("golden set must be a JSON object");
	const version = requireString(value.version, "version");
	const rawDocuments = value.documents;
	const rawQuestions = value.questions;
	if (!Array.isArray(rawDocuments) || rawDocuments.length === 0) {
		throw new GoldenSetError("documents must be a non-empty array");
	}
	if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
		throw new GoldenSetError("questions must be a non-empty array");
	}

	const documents = rawDocuments.map((doc, index) =>
		parseDocument(doc, `documents[${index}]`),
	);
	const questions = rawQuestions.map((q, index) =>
		parseQuestion(q, `questions[${index}]`),
	);

	const docById = new Map<string, GoldenDocument>();
	for (const doc of documents) {
		if (docById.has(doc.id))
			throw new GoldenSetError(`duplicate document id "${doc.id}"`);
		docById.set(doc.id, doc);
	}
	const seenQuestionIds = new Set<string>();
	for (const q of questions) {
		if (seenQuestionIds.has(q.id))
			throw new GoldenSetError(`duplicate question id "${q.id}"`);
		seenQuestionIds.add(q.id);
		const doc = docById.get(q.document);
		if (!doc) {
			throw new GoldenSetError(
				`question "${q.id}" references unknown document "${q.document}"`,
			);
		}
		const hasExpectation =
			q.expectedPages.length > 0 ||
			q.expectedFigures.length > 0 ||
			q.expectedCells.length > 0;
		if (q.abstain === true && (hasExpectation || q.extraction !== undefined)) {
			throw new GoldenSetError(
				`question "${q.id}" is abstain but carries an expected answer`,
			);
		}
		if (q.abstain !== true && !hasExpectation) {
			throw new GoldenSetError(
				`question "${q.id}" has no expected page, figure or cell`,
			);
		}
		if (q.abstain === true && q.crossDocuments !== undefined) {
			throw new GoldenSetError(
				`question "${q.id}" is abstain but carries cross-document expectations`,
			);
		}
		for (const page of q.expectedPages) {
			if (page > doc.pages) {
				throw new GoldenSetError(
					`question "${q.id}" expects page ${page} > document pages ${doc.pages}`,
				);
			}
		}
		for (const ref of q.crossDocuments ?? []) {
			const crossDoc = docById.get(ref.document);
			if (!crossDoc) {
				throw new GoldenSetError(
					`question "${q.id}" cross-references unknown document "${ref.document}"`,
				);
			}
			if (ref.document === q.document) {
				throw new GoldenSetError(
					`question "${q.id}" cross-references its own document "${ref.document}" — use expectedPages/expectedFigures instead`,
				);
			}
			for (const page of ref.pages ?? []) {
				if (page > crossDoc.pages) {
					throw new GoldenSetError(
						`question "${q.id}" cross-expects page ${page} > document "${ref.document}" pages ${crossDoc.pages}`,
					);
				}
			}
		}
		for (const cell of q.expectedCells) {
			if (cell.page > doc.pages) {
				throw new GoldenSetError(
					`question "${q.id}" cell page ${cell.page} > document pages ${doc.pages}`,
				);
			}
		}
	}

	const set: GoldenSet = { version, documents, questions };
	if (value.description !== undefined) {
		set.description = requireString(value.description, "description");
	}
	if (value.provenance !== undefined) {
		set.provenance = parseProvenance(value.provenance);
	}
	return set;
}

/** Load and validate a golden set from a JSON file path. */
export async function loadGoldenSet(path: string): Promise<GoldenSet> {
	const file = Bun.file(path);
	if (!(await file.exists())) {
		throw new Error(`Golden set not found: ${path}`);
	}
	let raw: unknown;
	try {
		raw = await file.json();
	} catch (error) {
		throw new Error(
			`Golden set ${path} is not valid JSON: ${(error as Error).message}`,
		);
	}
	if (isVariantSet(raw)) {
		const basePath = `${path.slice(0, path.lastIndexOf("/") + 1)}${raw.baseFixture}`;
		return expandVariantSet(raw, await loadGoldenSet(basePath));
	}
	return parseGoldenSet(raw);
}

// ─── German morphology variants ─────────────────────────────────────────────────

/** Morphological phenomenon a variant exercises. */
export type MorphologyPhenomenon = "inflection" | "compound" | "derivation";

export interface MorphologyVariant {
	id: string;
	/** Id of the base question in the base fixture whose answer applies. */
	base: string;
	phenomena: MorphologyPhenomenon[];
	question: string;
}

/**
 * A variant fixture (`de-morphology.v1.json`): questions re-asked with other
 * word forms, answered by their base question. Expanded by
 * {@link expandVariantSet} into an ordinary {@link GoldenSet}.
 */
export interface VariantSet {
	version: string;
	description?: string;
	/** Base fixture file name, resolved next to the variant file. */
	baseFixture: string;
	variants: MorphologyVariant[];
}

const PHENOMENA = new Set<MorphologyPhenomenon>(["inflection", "compound", "derivation"]);

export function isVariantSet(value: unknown): value is VariantSet {
	return isRecord(value) && Array.isArray(value.variants) && typeof value.baseFixture === "string";
}

/** Expands variants into a golden set using the base set's answers and documents. */
export function expandVariantSet(variants: VariantSet, base: GoldenSet): GoldenSet {
	const byId = new Map(base.questions.map((q) => [q.id, q]));
	const seen = new Set<string>();
	const questions = variants.variants.map((v, index) => {
		const where = `variants[${index}]`;
		if (typeof v.id !== "string" || v.id === "" || seen.has(v.id)) {
			throw new GoldenSetError(`${where}: missing or duplicate id`);
		}
		seen.add(v.id);
		const source = byId.get(v.base);
		if (source === undefined) {
			throw new GoldenSetError(`${where}: unknown base question "${v.base}"`);
		}
		if (!Array.isArray(v.phenomena) || v.phenomena.length === 0 || !v.phenomena.every((p) => PHENOMENA.has(p))) {
			throw new GoldenSetError(`${where}: phenomena must be a non-empty subset of inflection, compound, derivation`);
		}
		if (typeof v.question !== "string" || v.question.trim() === "" || v.question === source.question) {
			throw new GoldenSetError(`${where}: question must be a re-phrasing of "${v.base}", not empty or identical`);
		}
		return {
			id: v.id,
			document: source.document,
			question: v.question,
			expectedPages: source.expectedPages,
			expectedFigures: source.expectedFigures,
			expectedCells: source.expectedCells,
			// A variant re-asks its base question, so a multi-hop chain (WS-19)
			// carries over unchanged.
			...(source.crossDocuments !== undefined
				? { crossDocuments: source.crossDocuments }
				: {}),
			...(source.abstain === true ? { abstain: true } : {}),
		};
	});
	return {
		version: `${base.version}+de-morphology.${variants.version}`,
		...(variants.description !== undefined ? { description: variants.description } : {}),
		// The variants re-ask base questions, so the base set's provenance —
		// including a personal-data mark — carries over unchanged.
		...(base.provenance !== undefined ? { provenance: base.provenance } : {}),
		documents: base.documents,
		questions,
	};
}

// ─── Reference derivation ──────────────────────────────────────────────────────

/** The document-level reference (a hit's `base_ref`), NFC-normalised. */
export function documentRef(reference: string): string {
	return reference.normalize("NFC");
}

/** A page reference: `<base_ref>#page=<n>`. */
export function pageRef(reference: string, page: number): string {
	return `${documentRef(reference)}#page=${page}`;
}

/** A figure reference: `<base_ref>#figure=<figureId>`. */
export function figureRef(reference: string, figureId: string): string {
	return `${documentRef(reference)}#figure=${figureId}`;
}

/** A table-cell reference: `<base_ref>#page=<n>;cell=<row>,<col>`. */
export function cellRef(reference: string, cell: TableCell): string {
	return `${pageRef(reference, cell.page)};cell=${cell.row},${cell.col}`;
}

// ─── Extraction annotations ────────────────────────────────────────────────────

/** True when a question carries any ground-truth extraction annotation. */
export function hasExtractionAnnotation(question: GoldenQuestion): boolean {
	const e = question.extraction;
	if (e === undefined) return false;
	return (
		e.expectedTable !== undefined ||
		e.expectedLabels !== undefined ||
		e.expectedNodes !== undefined ||
		e.expectedEdges !== undefined
	);
}

/** Count the questions in a set that carry each kind of extraction annotation. */
export function extractionCoverage(set: GoldenSet): {
	table: number;
	label: number;
	bpmn: number;
} {
	let table = 0;
	let label = 0;
	let bpmn = 0;
	for (const q of set.questions) {
		const e = q.extraction;
		if (e === undefined) continue;
		if (e.expectedTable !== undefined) table++;
		if (e.expectedLabels !== undefined) label++;
		if (e.expectedNodes !== undefined || e.expectedEdges !== undefined) bpmn++;
	}
	return { table, label, bpmn };
}
