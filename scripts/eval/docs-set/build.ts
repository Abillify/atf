// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * A retrieval set that was not built from its own questions.
 *
 * The golden set writes every question word for word into the page that
 * answers it, which tells a working retriever from a broken one but not a good
 * one from a mediocre one. This set takes real prose, ATF's own documentation
 * at a fixed tag, and asks about it in other words, half in German against
 * English text, with questions the documentation cannot answer.
 *
 * It measures at the level of documents: each file is one page. Output goes to
 * the git-ignored `corpus/`:
 *
 *   bun run scripts/eval/docs-set/build.ts
 *   bun run scripts/eval/ingest-corpus.ts --corpus scripts/eval/docs-set/corpus --collection docs
 *   bun run scripts/eval/retrieval.ts --fixture scripts/eval/docs-set/corpus/fixture.json --collection docs
 */

import { mkdir } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { parseGoldenSet } from "../golden-set.ts";

const HERE = import.meta.dir;
const ROOT = resolve(HERE, "../../..");
const OUT = resolve(HERE, "corpus");

interface DocsQuestions {
	version: string;
	corpusRevision: string;
	questions: {
		id: string;
		language: "de" | "en";
		question: string;
		file?: string;
		abstain?: boolean;
	}[];
}

function git(...args: string[]): string {
	const run = Bun.spawnSync(["git", ...args], { cwd: ROOT });
	if (!run.success) throw new Error(`git ${args[0]}: ${run.stderr.toString()}`);
	return run.stdout.toString();
}

export async function build(): Promise<{ documents: number; questions: number }> {
	const source = (await Bun.file(
		resolve(HERE, "questions.json"),
	).json()) as DocsQuestions;
	const revision = source.corpusRevision;
	const files = git("ls-tree", "-r", "--name-only", revision, "docs")
		.split("\n")
		// Old changelogs repeat the text of every other document.
		.filter((f) => f.endsWith(".md") && !f.startsWith("docs/changelog/"));

	await mkdir(OUT, { recursive: true });
	const documents: {
		path: string;
		id: string;
		title: string;
		reference: string;
		blocks: { type: "paragraph"; text: string }[];
	}[] = [];
	for (const path of files) {
		const id = path.replace(/^docs\//, "").replace(/\.md$/, "").replaceAll("/", "-");
		const markdown = git("show", `${revision}:${path}`);
		const title = /^# (.+)$/m.exec(markdown)?.[1] ?? basename(path);
		// The v1 ingest sends the title as a header.
		const ascii = title.normalize("NFKD").replace(/[^\x20-\x7e]/g, "-");
		await Bun.write(resolve(OUT, `${id}.md`), `## Seite 1\n\n${markdown}`);
		const blocks = markdown
			.split(/\n{2,}/)
			.filter((text) => text.trim() !== "")
			.map((text) => ({ type: "paragraph" as const, text }));
		documents.push({ path, id, title: ascii, blocks, reference: `/docs-set/${path}` });
	}

	const idOf = new Map(documents.map((d) => [d.path, d.id]));
	const fixture = {
		version: `${source.version}+${revision}`,
		description: "ATF documentation, paraphrased questions",
		documents: documents.map((d) => ({
			id: d.id,
			reference: d.reference,
			kind: "docx",
			title: d.title,
			pages: 1,
		})),
		questions: source.questions.map((q) => {
			// A question must not become unanswerable by a typo.
			const document = q.file === undefined ? documents[0]?.id : idOf.get(q.file);
			if (document === undefined) throw new Error(`${q.id}: no file ${q.file}`);
			return {
				id: q.id,
				document,
				question: q.question,
				...(q.abstain === true ? { abstain: true } : { expectedPages: [1] }),
			};
		}),
	};
	const parsed = parseGoldenSet(fixture);
	await Bun.write(resolve(OUT, "fixture.json"), JSON.stringify(fixture, null, "\t"));
	await Bun.write(
		resolve(OUT, "manifest.json"),
		JSON.stringify({
			version: fixture.version,
			generated_by: "scripts/eval/docs-set/build.ts",
			documents: documents.map((d) => ({
				id: d.id,
				reference: d.reference,
				title: d.title,
				kind: "docx",
				pages: 1,
				file: `${d.id}.md`,
				summary: d.title,
				content: [{ page: 1, summary: d.title, blocks: d.blocks }],
				figureIds: [],
			})),
		}),
	);
	return { documents: documents.length, questions: parsed.questions.length };
}

if (import.meta.main) {
	const built = await build();
	console.log(`${built.documents} documents, ${built.questions} questions in ${OUT}`);
}
