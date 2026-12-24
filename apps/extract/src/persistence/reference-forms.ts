// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Every stored spelling of one document reference.
 *
 * Search stores references NFC-composed and with a leading slash, and accepts
 * either spelling from a caller. A job takes over Search's form once its source
 * is identified; before that, and in upload sessions, the reference stays as it
 * was sent. A delete that compared one spelling only would remove the document
 * from Search and leave its jobs and source bytes behind in Extract.
 *
 * Only spellings that Search treats as the same document belong here. A new
 * version (`plan_v2.pdf` filed under `/plan.pdf`) does not: Search does not
 * delete the document under that name either.
 */
export function referenceForms(references: readonly string[]): string[] {
	const forms = new Set<string>();
	for (const reference of references) {
		forms.add(reference);
		const rooted = reference.startsWith("/") ? reference : `/${reference}`;
		for (const spelling of [rooted, rooted.slice(1)]) {
			if (spelling === "") continue;
			forms.add(spelling.normalize("NFC"));
			forms.add(spelling.normalize("NFD"));
		}
	}
	return [...forms];
}
