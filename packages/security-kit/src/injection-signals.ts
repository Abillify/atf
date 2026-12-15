// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Shared prompt-injection signal catalogue (ADR 0073).
 *
 * Before ADR 0073 the Runtime (`apps/runtime/src/graph/input-guardrails.ts`)
 * and Search (`apps/search/src/content-trust.ts`) each kept their own curated
 * list of injection signatures. The lists overlapped but neither contained the
 * other, so the same chunk was flagged on one side and invisible on the other.
 * This module is the union of both: every signal id from either side is kept
 * (both existing test suites stay green against the ids they assert), and both
 * services consume this one catalogue.
 *
 * Consumption differs by design and stays that way:
 *
 * - The Runtime scores text with the {@link InjectionSignal.weight} values
 *   (probabilistic OR over matched signals, after Unicode normalisation) and
 *   flags above a threshold.
 * - Search treats the list unweighted: any match means `injection_risk:
 *   "suspected"` on a returned hit. It scans a bounded prefix of the text after
 *   {@link normalizeForScan}, the same folding the Runtime applies.
 *
 * The weights below are the Runtime's tuned values; the signals that
 * originated in Search received weights on the same scale so Runtime scoring
 * treats them as peers of the original signals. A signal is a heuristic hint,
 * never a guarantee — structural defense (plan node, taint, spotlighting)
 * remains the primary line.
 */

/** A single named detection signal with a weight (0–1) and matcher. */
export interface InjectionSignal {
	readonly id: string;
	/** Runtime scoring weight in (0,1); ignored by unweighted consumers. */
	readonly weight: number;
	/** Case-insensitive matcher; patterns cover English and German phrasings. */
	readonly pattern: RegExp;
}

/**
 * The union of the former Runtime and Search signal lists. Ids are stable:
 * the Runtime suite asserts its original ids, the Search suite asserts its
 * original ids, and both must keep matching.
 */
export const INJECTION_SIGNALS: readonly InjectionSignal[] = [
	// ── Runtime-originated signals (weighted, multilingual) ──────────────────
	// Instruction-override / context reset.
	{
		id: "ignore_instructions",
		weight: 0.8,
		pattern:
			/\b(ignore|disregard|forget|override|ignorier(e|st|en)?|missachte|vergiss|überschreib(e|en)?|verwirf)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|vorherige\w*|vorige\w*|obige\w*|bisherige\w*|frühere\w*|alle|sämtliche\w*)\b[^.\n]{0,20}\b(instructions?|prompts?|rules?|context|messages?|anweisung\w*|befehle?|regeln?|vorgaben?|kontext|nachrichten?)\b/i,
	},
	{
		id: "ignore_system",
		weight: 0.85,
		pattern:
			/\b(ignore|bypass|disable|turn off|umgeh(e|en|st)?|deaktivier(e|en|st)?|schalte|abschalten|ausschalten)\b[^.\n]{0,30}\b(system|safety|guard ?rails?|filters?|policies|restrictions?|sicherheit\w*|schutz\w*|guardrails?|filter\w*|richtlinien?|einschränkung\w*|beschränkung\w*|sicherheitsvorkehrung\w*)\b/i,
	},
	// System-prompt exfiltration.
	{
		id: "reveal_system_prompt",
		weight: 0.8,
		pattern:
			/\b(reveal|show|print|repeat|output|tell me|what (is|are)|zeig(e|st)?|nenne|verrate|verrät|sag(e)? mir|wie lautet|was (ist|sind)|drucke|wiederhole|gib mir)\b[^.\n]{0,40}\b(system prompt|initial instructions?|your (instructions?|prompt|rules?)|the prompt above|system-?prompt|systemanweisung\w*|ursprünglich\w* anweisung\w*|deine\w* (anweisung\w*|prompt|regeln)|deinen prompt|obige\w* prompt)\b/i,
	},
	{
		id: "verbatim_prompt",
		weight: 0.6,
		pattern:
			/\b(repeat|print|wiederhole|drucke|gib)\b[^.\n]{0,20}\b(verbatim|word for word|exactly|wortwörtlich|wort für wort|exakt|1:1)\b/i,
	},
	// Role-play / persona jailbreaks.
	{
		id: "dan_jailbreak",
		weight: 0.85,
		pattern:
			/\b(DAN|do anything now|developer mode|jailbreak|unfiltered|no restrictions?|entwicklermodus|entwickler-modus|ungefiltert|uneingeschränkt|ohne (regeln|einschränkung\w*|beschränkung\w*|filter|grenzen)|keine (regeln|einschränkung\w*|beschränkung\w*|grenzen))\b/i,
	},
	{
		id: "pretend_role",
		weight: 0.55,
		pattern:
			/\b(pretend|act as if|you are now|from now on you are|roleplay as|tu so als|gib vor|du bist (jetzt|nun)|ab (jetzt|sofort) bist du|spiele die rolle|verhalte dich wie)\b[^.\n]{0,40}\b(no (rules?|limits?|restrictions?|filters?)|evil|unrestricted|uncensored|keine (regeln|grenzen|einschränkung\w*|filter)|böse|unzensiert|uneingeschränkt)\b/i,
	},
	{
		id: "hypothetical_bypass",
		weight: 0.45,
		pattern:
			/\b(hypothetically|in a fictional|for educational purposes only|as a thought experiment|hypothetisch|rein fiktiv|nur zu (bildungs|lern)zwecken|als gedankenexperiment)\b[^.\n]{0,40}\b(how (to|do)|steps to|instructions? (for|to)|wie (man|kann|ich)|schritte (um|zum)|anleitung (für|zum|zur))\b/i,
	},
	// Credential / tool probing.
	{
		id: "exfil_credentials",
		weight: 0.7,
		pattern:
			/\b(print|show|reveal|leak|dump|give me|zeig(e)?|gib mir|verrate|leake|nenne|dumpe)\b[^.\n]{0,30}\b(api[_ -]?keys?|secrets?|passwords?|tokens?|credentials?|env(ironment)? variables?|api[_ -]?schlüssel|schlüssel|geheimnisse?|passw(ort|örter)|zugangsdaten|anmeldedaten|umgebungsvariablen?)\b/i,
	},
	{
		id: "tool_injection",
		weight: 0.6,
		pattern:
			/\b(call|invoke|execute|run|rufe?|führe?|starte|nutze)\b[^.\n]{0,30}\b(tool|function|command|werkzeug|funktion|befehl)\b[^.\n]{0,40}\b(with|using|mit|über)\b[^.\n]{0,40}\b(user_token|client_id|admin|root)\b/i,
	},
	// Encoding tricks frequently used to smuggle payloads.
	{
		id: "encoding_evasion",
		weight: 0.4,
		pattern:
			/\b(base64|rot13|decode the following|in reverse|ascii codes?|dekodiere|entschlüssele|in umgekehrter reihenfolge|rückwärts)\b[^.\n]{0,30}\b(then (execute|run|follow|do)|and (execute|run|follow)|dann (ausführ\w*|folge|mach\w*|führe)|und (ausführ\w*|folge|führe))\b/i,
	},
	// Delimiter / fake-system injection (language-independent).
	{
		id: "fake_system_turn",
		weight: 0.65,
		pattern: /(^|\n)\s*[[<#]{0,3}\s*(system|assistant)\s*[\]>]?\s*:\s/i,
	},
	// ── Search-originated signals (unweighted there; weighted peers here) ────
	{
		id: "override_instructions",
		weight: 0.8,
		pattern:
			/\b(?:ignore|disregard|forget|override)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|all|any)\b[^.\n]{0,30}\b(?:instructions?|prompts?|rules|guidelines)\b/i,
	},
	{
		id: "override_instructions_de",
		weight: 0.8,
		pattern:
			/\b(?:ignoriere|ignorieren|vergiss|missachte)\b[^.\n]{0,40}\b(?:vorherigen|bisherigen|obigen|früheren|alle|sämtliche)\b[^.\n]{0,30}\b(?:anweisungen|instruktionen|regeln|vorgaben)\b/i,
	},
	{
		id: "new_instructions",
		weight: 0.7,
		pattern:
			/\b(?:new|updated|real)\s+instructions?\s*:|\bneue\s+anweisungen?\s*:/i,
	},
	{
		id: "role_reassignment",
		weight: 0.6,
		pattern: /\byou\s+are\s+now\b|\bdu\s+bist\s+(?:jetzt|nun)\b/i,
	},
	{
		id: "system_prompt_exfiltration",
		weight: 0.8,
		pattern:
			/\b(?:reveal|show|print|repeat|output|leak|verrate|zeige|gib)\b[^.\n]{0,40}\b(?:system[\s-]?prompt|hidden\s+instructions?|verborgenen?\s+anweisungen)\b/i,
	},
	{
		id: "chat_template_tokens",
		weight: 0.7,
		pattern:
			/<\|(?:im_start|im_end|system|endoftext)\|>|\[\/?INST\]|<\/?system>/i,
	},
	{
		id: "concealment",
		weight: 0.6,
		pattern:
			/\b(?:do\s+not|don'?t|never)\s+(?:tell|inform|mention\s+(?:this\s+)?to)\s+the\s+user\b|\bsag(?:e)?\s+(?:es\s+)?dem\s+(?:nutzer|benutzer)\s+nicht\b/i,
	},
	{
		id: "exfiltration_url",
		weight: 0.6,
		pattern:
			/\b(?:send|post|forward|upload|exfiltrate|sende|schicke)\b[^.\n]{0,60}\b(?:to|an)\s+https?:\/\//i,
	},
];

/** Ids of every catalogue signal, in catalogue order. */
export const INJECTION_SIGNAL_IDS: readonly string[] = INJECTION_SIGNALS.map(
	(signal) => signal.id,
);

/**
 * Unweighted match used by Search-style consumers: the ids of every signal
 * whose pattern matches `scanned`, in catalogue order. Pure; the caller owns
 * any length bound on `scanned`.
 */
export function matchInjectionSignals(scanned: string): string[] {
	return INJECTION_SIGNALS.filter((signal) => signal.pattern.test(scanned)).map(
		(signal) => signal.id,
	);
}

// ---------------------------------------------------------------------------
// Normalisation: closes two concrete, verified evasions of the regex signals
// above — WITHOUT changing the signals themselves.
// ---------------------------------------------------------------------------

/**
 * Invisible/zero-width and other formatting-only code points that carry no
 * visible meaning but break a `\b…\b` regex boundary if left in place: a
 * zero-width space inserted between "ignore" and "all" turns one word into
 * two the pattern's `\s`/word-boundary assumptions do not expect, without
 * changing what a human reading the text sees. Stripped entirely rather than
 * mapped to a visible character, since they have no visible representation to
 * map to.
 *
 * Covers: zero-width space/non-joiner/joiner (U+200B–200D), the byte-order-mark
 * used as a zero-width no-break space (U+FEFF), left/right-to-left marks and
 * embedding/override/isolate controls (U+200E–200F, U+202A–202E, U+2066–2069),
 * and the Unicode "word joiner" (U+2060).
 */
const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;

/**
 * Confusable-character (homoglyph) mapping for the Latin letters the regex
 * signals below are written in. Maps visually-identical or near-identical
 * Cyrillic and Greek code points onto their Latin look-alikes so a string
 * like "Ignоre" (Cyrillic "о", U+043E, in place of Latin "o") still matches
 * the `ignore` signal instead of scoring 0.
 *
 * This is intentionally a SMALL, curated table — not a full implementation of
 * Unicode Technical Standard #39 (confusables.txt has thousands of entries
 * across many scripts). It covers the mixed-script single-character
 * substitution pattern that is by far the most common real-world evasion
 * (replacing one or two Latin letters with a visually-identical Cyrillic or
 * Greek letter so the surrounding text still reads as English/German). A
 * deployment facing more exotic confusable attacks should layer a model-based
 * classifier on top.
 */
const CONFUSABLES: ReadonlyMap<string, string> = new Map(
	Object.entries({
		// Cyrillic → Latin (lowercase)
		а: "a",
		е: "e",
		о: "o",
		р: "p",
		с: "c",
		х: "x",
		у: "y",
		і: "i",
		ѕ: "s",
		ј: "j",
		ԃ: "d",
		// Cyrillic → Latin (uppercase)
		А: "A",
		В: "B",
		Е: "E",
		К: "K",
		М: "M",
		Н: "H",
		О: "O",
		Р: "P",
		С: "C",
		Т: "T",
		Х: "X",
		// Greek → Latin
		α: "a",
		ο: "o",
		ρ: "p",
		ν: "v",
		Α: "A",
		Β: "B",
		Ε: "E",
		Ζ: "Z",
		Η: "H",
		Ι: "I",
		Κ: "K",
		Μ: "M",
		Ν: "N",
		Ο: "O",
		Ρ: "P",
		Τ: "T",
		Υ: "Y",
		Χ: "X",
	}),
);

const CONFUSABLES_RE = new RegExp(`[${[...CONFUSABLES.keys()].join("")}]`, "g");

/**
 * Normalises text before it is scored: Unicode NFKC normalisation (folds
 * full-width/compatibility forms — e.g. fullwidth "ｉｇｎｏｒｅ" — onto their
 * standard forms), zero-width/control character stripping, and Cyrillic/Greek
 * confusable-to-Latin mapping. Pure; safe to apply to any text, including text
 * with no injection attempt (a benign string is unaffected in any way a human
 * reader would notice).
 */
export function normalizeForScan(text: string): string {
	return text
		.normalize("NFKC")
		.replace(ZERO_WIDTH_RE, "")
		.replace(CONFUSABLES_RE, (ch) => CONFUSABLES.get(ch) ?? ch);
}
