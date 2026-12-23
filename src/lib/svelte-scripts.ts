/**
 * Locating a Svelte component's script tags: its instance `<script>` and its
 * `<script module>`.
 *
 * Svelte takes a `<script>` for one of those only at the top level of the
 * file. Nested in an element, a block, or `<svelte:head>` it's an ordinary
 * element (a JSON-LD block, an inline analytics snippet), and its content says
 * nothing about the component. So finding the tags takes two steps: a regex
 * scan for candidates (`scanScriptTags`), then a decision about which of
 * them are top-level (`findScriptTags`).
 *
 * @internal
 *
 * @module
 */

import { parse } from 'svelte/compiler';

/** A located script tag: parsed attributes, content, and where the content starts in the source. */
export interface SvelteScriptTag {
	/** Opening-tag attributes; bare attributes (`module`) map to `true`. */
	attributes: Map<string, string | true>;
	content: string;
	/** Offset of `content` within the source, for mapping script positions to original lines. */
	start: number;
}

/** A script tag the scan matched, before anything has decided whether it's top-level. */
export interface ScannedScriptTag extends SvelteScriptTag {
	/** Offset of the tag's opening `<`, which is where Svelte's parser places the script. */
	open: number;
	/** Offset just past the tag's closing `>`. */
	end: number;
	/** Whether the scan alone proves the tag top-level, with no parser (`scanScriptTags`). */
	provenTopLevel: boolean;
}

/**
 * Matches, left to right, an HTML comment or a script tag, with the tag's attributes in group 1 and
 * its content in group 2. A script in a comment is consumed with the comment.
 *
 * It is the regex of Svelte's preprocessor (`svelte/src/compiler/preprocess`), in which a `>` in a
 * quoted attribute value doesn't end the tag, and a self-closing tag has no content. Three things
 * are added: the `d` flag, for the content's offset, and, as in Svelte's parser, whitespace after an
 * attribute's `=` and before the closing tag's `>`. It has to stay case-sensitive, since `<Script>`
 * is a component.
 */
const SCRIPT_TAG_MATCHER =
	/<!--[^]*?-->|<script((?:\s+[^=>'"/\s]+=\s*(?:"[^"]*"|'[^']*'|[^>\s]+)|\s+[^=>'"/\s]+)*\s*)(?:\/>|>([^]*?)<\/script\s*>)/dg;

/**
 * `SCRIPT_TAG_MATCHER` for style tags, whose content `blankVerbatimContent`
 * blanks: attributes in group 1, content in group 2.
 */
const STYLE_TAG_MATCHER =
	/<!--[^]*?-->|<style((?:\s+[^=>'"/\s]+=\s*(?:"[^"]*"|'[^']*'|[^>\s]+)|\s+[^=>'"/\s]+)*\s*)>([^]*?)<\/style\s*>/dg;

/**
 * Matches, left to right, an HTML comment (its content captured), a script
 * tag, or a style tag. The tag alternatives are `SCRIPT_TAG_MATCHER`'s and
 * `STYLE_TAG_MATCHER`'s, uncaptured: they consume the tags' raw text, where
 * a `<!--` doesn't start a comment.
 */
const HTML_COMMENT_MATCHER =
	/<!--([^]*?)-->|<script(?:\s+[^=>'"/\s]+=\s*(?:"[^"]*"|'[^']*'|[^>\s]+)|\s+[^=>'"/\s]+)*\s*(?:\/>|>[^]*?<\/script\s*>)|<style(?:\s+[^=>'"/\s]+=\s*(?:"[^"]*"|'[^']*'|[^>\s]+)|\s+[^=>'"/\s]+)*\s*>[^]*?<\/style\s*>/g;

/** An HTML comment's raw content (between `<!--` and `-->`) and where the comment starts. */
export interface HtmlComment {
	content: string;
	/** Offset of the `<!--` in the Svelte source. */
	start: number;
}

/**
 * The HTML comments (`<!-- ... -->`) in a Svelte source, in order. A `<!--` in a script's or
 * style's text, an attribute value, or a template expression isn't one, as in Svelte.
 *
 * Svelte's parser is asked only when it could matter: when a match with an `@` in it, so one that
 * can document something, comes after more than whitespace and other comments. Otherwise, and when
 * the parser throws, every match is returned, and one can be text in an attribute value or an
 * expression.
 */
export const findHtmlComments = (svelteSource: string): Array<HtmlComment> => {
	const comments: Array<HtmlComment> = [];
	let atRoot = true;
	let unproven = false;
	let cursor = 0;
	HTML_COMMENT_MATCHER.lastIndex = 0;
	let match;
	while ((match = HTML_COMMENT_MATCHER.exec(svelteSource)) !== null) {
		const content = match[1];
		atRoot &&= content !== undefined && isWhitespaceBetween(svelteSource, cursor, match.index);
		cursor = match.index + match[0].length;
		if (content === undefined) continue;
		comments.push({ content, start: match.index });
		unproven ||= !atRoot && content.includes('@');
	}
	if (!unproven) return comments;
	let parsed: SvelteTemplateScripts;
	try {
		parsed = parseSvelteTemplate(blankVerbatimContent(svelteSource, scanScriptTags(svelteSource)));
	} catch (_) {
		return comments;
	}
	const parsedComments: Array<HtmlComment> = [];
	visitTemplate(parsed.fragment, (node) => {
		if (node.type !== 'Comment') return;
		// without the `<!--` and `-->`
		const content = svelteSource.slice(node.start + 4, node.end - 3);
		parsedComments.push({ content, start: node.start });
	});
	return parsedComments.sort((a, b) => a.start - b.start);
};

/** What `visitTemplate` hands over: any node of the template, or of an expression in it. */
interface TemplateNode {
	type: string;
	start: number;
	end: number;
	name?: unknown;
}

/** Call `visit` on every node under `value`, a parsed template or a part of one. */
const visitTemplate = (value: unknown, visit: (node: TemplateNode) => void): void => {
	if (typeof value !== 'object' || value === null) return;
	if ('type' in value && 'start' in value) visit(value as TemplateNode);
	for (const child of Object.values(value)) visitTemplate(child, visit);
};

/**
 * The attribute spellings the scan's proof accepts: names of word characters,
 * values double-quoted, single-quoted, or bare word characters, whitespace
 * between attributes. Narrower than `SCRIPT_TAG_MATCHER`'s attribute branch
 * on purpose. That branch can backtrack into a second reading of the same
 * text (an unterminated quote read as a bare value), and Svelte's parser,
 * which never backtracks, may take the other one. This grammar has a single
 * reading, the one the parser's `read_static_attribute` makes.
 */
const UNAMBIGUOUS_ATTRIBUTES_MATCHER =
	/^(?:[ \t\r\n]+[A-Za-z][\w-]*(?:=(?:"[^"]*"|'[^']*'|[\w.-]+))?)*[ \t\r\n]*$/;

const WHITESPACE_MATCHER = /\s*/y;

/** Whether `source` holds only whitespace from `start` up to `end`. */
const isWhitespaceBetween = (source: string, start: number, end: number): boolean => {
	WHITESPACE_MATCHER.lastIndex = start;
	WHITESPACE_MATCHER.test(source);
	return WHITESPACE_MATCHER.lastIndex >= end;
};

/**
 * Find the script tags in a Svelte source, in order, and mark the ones that the scan alone proves
 * top-level (`ScannedScriptTag.provenTopLevel`). Nested tags are returned too, and `findScriptTags`
 * says which are the component's. A self-closing tag has no content and isn't returned.
 *
 * A tag is proven when only whitespace, complete HTML comments, and proven script tags come before
 * it, and its own attributes match `UNAMBIGUOUS_ATTRIBUTES_MATCHER`. Svelte's parser reads each of
 * those at the root and comes back to the root, over the extents that the regex matched, so it
 * meets this tag at the root too.
 *
 * So a `<style>` or a self-closing `<script />` leaves every later tag unproven.
 */
export const scanScriptTags = (svelteSource: string): Array<ScannedScriptTag> => {
	const scripts: Array<ScannedScriptTag> = [];
	// whether everything up to `cursor` is whitespace, comments, and proven scripts
	let atRoot = true;
	let cursor = 0;
	SCRIPT_TAG_MATCHER.lastIndex = 0;
	let match;
	while ((match = SCRIPT_TAG_MATCHER.exec(svelteSource)) !== null) {
		atRoot &&= isWhitespaceBetween(svelteSource, cursor, match.index);
		cursor = match.index + match[0].length;
		const attrs = match[1];
		// the comment alternative captures no attributes
		if (attrs === undefined) continue;
		const content = match[2];
		if (content === undefined) {
			// self-closing, so no content to return
			atRoot = false;
			continue;
		}
		atRoot &&= UNAMBIGUOUS_ATTRIBUTES_MATCHER.test(attrs);
		scripts.push({
			attributes: parseAttributes(attrs),
			content,
			start: match.indices![2]![0],
			open: match.index,
			end: cursor,
			provenTopLevel: atRoot
		});
	}
	return scripts;
};

/**
 * Parse an opening-tag attribute string into a name → value map — bare
 * attributes map to `true`. The token grammar mirrors `SCRIPT_TAG_MATCHER`'s
 * attribute branch, so anything that regex matched parses cleanly here.
 */
const parseAttributes = (attrs: string): Map<string, string | true> => {
	const attributes: Map<string, string | true> = new Map();
	const attributeRegex = /([^=>'"/\s]+)(?:=\s*(?:"([^"]*)"|'([^']*)'|([^>\s]+)))?/g;
	let match;
	while ((match = attributeRegex.exec(attrs)) !== null) {
		attributes.set(match[1]!, match[2] ?? match[3] ?? match[4] ?? true);
	}
	return attributes;
};

/**
 * A script tag is a module script when it carries a `module` attribute
 * (Svelte 5) or `context="module"` (Svelte 4) — Svelte's `read_script` test,
 * minus its error paths.
 */
export const isModuleScript = (attributes: Map<string, string | true>): boolean =>
	attributes.has('module') || attributes.get('context') === 'module';

export interface BlankVerbatimContentOptions {
	/**
	 * Whether to keep a style tag's content as written, by its opening-tag
	 * attributes. Every style's content is blanked when absent.
	 */
	keepStyle?: (attributes: Map<string, string | true>) => boolean;
}

/**
 * Copy `svelteSource` with spaces over the content of its script and style tags, for Svelte's
 * parser, which throws on script content that isn't valid. Newlines are kept, so every offset and
 * line is the same as in the original.
 *
 * A style tag that opens inside a script tag is text in that script, and the
 * search for styles resumes after the script. A leading byte-order mark
 * becomes a space too: Svelte's `parse` strips one, which would shift every
 * offset it reports.
 *
 * @param scripts - every tag that `scanScriptTags` finds, nested ones included
 */
export const blankVerbatimContent = (
	svelteSource: string,
	scripts: ReadonlyArray<ScannedScriptTag>,
	options?: BlankVerbatimContentOptions
): string => {
	const ranges: Array<[start: number, end: number]> = scripts.map((tag) => [
		tag.start,
		tag.start + tag.content.length
	]);
	STYLE_TAG_MATCHER.lastIndex = 0;
	let match;
	while ((match = STYLE_TAG_MATCHER.exec(svelteSource)) !== null) {
		const range = match.indices![2];
		// the comment alternative captures no content
		if (!range) continue;
		const open = match.index;
		const enclosing = scripts.find((tag) => tag.open < open && open < tag.end);
		if (enclosing) {
			STYLE_TAG_MATCHER.lastIndex = enclosing.end;
			continue;
		}
		if (options?.keepStyle?.(parseAttributes(match[1]!))) continue;
		ranges.push(range);
	}
	// a style's content can hold a matched script, so ranges can overlap: each
	// is clipped to what's still ahead of the cursor
	ranges.sort((a, b) => a[0] - b[0]);

	let blanked = '';
	let cursor = 0;
	if (svelteSource.charCodeAt(0) === 0xfeff) {
		blanked = ' ';
		cursor = 1;
	}
	for (const [rangeStart, end] of ranges) {
		const start = Math.max(rangeStart, cursor);
		if (end <= start) continue;
		blanked +=
			svelteSource.slice(cursor, start) + svelteSource.slice(start, end).replace(/[^\n]/g, ' ');
		cursor = end;
	}
	return blanked + svelteSource.slice(cursor);
};

/** The part of Svelte's parsed root that `findScriptTags` reads. */
export interface SvelteTemplateScripts {
	/** The instance script, at the offset of its opening `<`. */
	instance?: { start: number } | null;
	/** The module script, at the offset of its opening `<`. */
	module?: { start: number } | null;
	/** The template. */
	fragment?: unknown;
}

/**
 * Parses a Svelte source whose script and style content is blanked, and says
 * where its top-level scripts are. Throws when the source doesn't parse.
 */
export type ParseSvelteTemplate = (blankedSource: string) => SvelteTemplateScripts;

/**
 * The default `ParseSvelteTemplate`: Svelte's own parser. `loose` keeps it
 * from throwing on most template errors, the way svelte2tsx parses under
 * `emitOnTemplateError`; `modern` skips the conversion to the legacy AST.
 */
const parseSvelteTemplate: ParseSvelteTemplate = (blankedSource) =>
	parse(blankedSource, { modern: true, loose: true });

/**
 * How `findScriptTags` decided which tags are top-level:
 *
 * - `'scan'` — the scan proved every tag top-level (`provenTopLevel`), so
 *   nothing was parsed
 * - `'parser'` — Svelte's parser said which tags are the instance and module
 *   scripts
 * - `'unparsed'` — the parser threw, and every matched tag is returned
 */
export type ScriptTagsDecision = 'scan' | 'parser' | 'unparsed';

export interface FoundScriptTags {
	/** The component's script tags, in source order. */
	tags: Array<SvelteScriptTag>;
	decidedBy: ScriptTagsDecision;
	/**
	 * Offsets of the opening `<` of each match that the parser reads as text, such as one in an
	 * attribute value, an expression, or a style. A match inside a nested script is left out. Empty
	 * unless `decidedBy` is `'parser'`.
	 */
	spelled: ReadonlySet<number>;
}

const NONE_SPELLED: ReadonlySet<number> = new Set();

export interface FindScriptTagsOptions {
	/**
	 * Take the scan's proof when it covers every tag, without parsing.
	 * `false` sends every source with a tag to the parser.
	 *
	 * @default true
	 */
	scanProof?: boolean;
	/** The parser asked about tags the scan can't prove. Defaults to Svelte's. */
	parseTemplate?: ParseSvelteTemplate;
}

const toScriptTag = ({ attributes, content, start }: ScannedScriptTag): SvelteScriptTag => ({
	attributes,
	content,
	start
});

/**
 * Find a component's script tags, its instance `<script>` and its `<script module>`, in source
 * order. They are the ones at the top level.
 *
 * When the scan proves every tag top-level (`scanScriptTags`), as it does for a component that
 * starts with its scripts, nothing is parsed. Otherwise Svelte's parser decides, on the source with
 * script and style content blanked. If it throws, every tag is returned, nested ones included.
 *
 * A `</script>` or `</style>` inside a string or comment ends that tag's content early, and what's
 * left over is parsed as template.
 */
export const findScriptTags = (
	svelteSource: string,
	options?: FindScriptTagsOptions
): FoundScriptTags => {
	const scripts = scanScriptTags(svelteSource);
	if (scripts.length === 0) return { tags: [], decidedBy: 'scan', spelled: NONE_SPELLED };
	if (options?.scanProof !== false && scripts.every((tag) => tag.provenTopLevel)) {
		return { tags: scripts.map(toScriptTag), decidedBy: 'scan', spelled: NONE_SPELLED };
	}
	const parseTemplate = options?.parseTemplate ?? parseSvelteTemplate;
	let parsed: SvelteTemplateScripts;
	try {
		parsed = parseTemplate(blankVerbatimContent(svelteSource, scripts));
	} catch (_) {
		// Every matched tag, nested ones included: the answer the scan alone
		// gives. Svelte's parser throws here on a template error when it predates
		// `loose` parsing (Svelte 5.13), which the peer range (5.0 and up) still
		// admits, and in any version on the few errors `loose` doesn't absorb
		return { tags: scripts.map(toScriptTag), decidedBy: 'unparsed', spelled: NONE_SPELLED };
	}
	const topLevel = new Set([parsed.instance?.start, parsed.module?.start]);
	const spelled = new Set<number>();
	for (const { open } of scripts) if (!topLevel.has(open)) spelled.add(open);
	if (spelled.size) {
		visitTemplate(parsed.fragment, ({ type, name, start, end }) => {
			if (type !== 'RegularElement' || name !== 'script') return;
			// a nested script, and what is matched inside it
			for (const open of spelled) if (start <= open && open < end) spelled.delete(open);
		});
	}
	return {
		tags: scripts.filter((tag) => topLevel.has(tag.open)).map(toScriptTag),
		decidedBy: 'parser',
		spelled
	};
};

/**
 * The name that replaces `script` in a tag that is only text (`FoundScriptTags.spelled`). It has
 * the same length, so no offset moves, and `transformSvelteSource` puts `script` back in the output.
 * The private-use character is there because an author's text is unlikely to hold it: the name is
 * replaced wherever it appears.
 */
export const SPELLED_TAG_NAME = '\ue000cript';

/**
 * Move the whitespace after each attribute's `=` to the end of an opening tag's attribute string,
 * whose length stays the same. The token grammar is `parseAttributes`'s.
 */
const tightenAttributes = (attrs: string): string => {
	let moved = '';
	const tight = attrs.replace(
		/([^=>'"/\s]+=)(\s*)("[^"]*"|'[^']*'|[^>\s]+)/g,
		(_, name: string, space: string, value: string) => {
			moved += space;
			return name + value;
		}
	);
	return tight + moved;
};

/**
 * Copy `svelteSource` for svelte2tsx, which finds the component's script tags by a regex. The copy
 * corrects for three cases where the regex and Svelte differ. No offset or line changes outside the
 * tags themselves.
 *
 * - It doesn't match a closing tag with whitespace before its `>` (`</script >`), so the whitespace
 *   goes after the `>`. A nested script is left alone, since Svelte doesn't end one there either.
 * - It doesn't match an opening tag with whitespace after an attribute's `=` (`data-a= "b"`), so the
 *   whitespace goes to the end of the tag.
 * - It takes a tag spelled in text, such as an attribute value or an expression, for the
 *   component's own, so a spelled tag gets another name.
 *
 * No tag is renamed when the parser threw (`'unparsed'`).
 *
 * A leading byte-order mark becomes a space, as in `blankVerbatimContent`.
 *
 * @param found - what `findScriptTags` returns for `svelteSource`
 */
export const toSvelte2tsxSource = (svelteSource: string, found: FoundScriptTags): string => {
	// TODO: a spelled `<script>` whose match runs past the end of its string can make the parser throw,
	// and the transform then fails, though Svelte compiles the component
	const topLevelStarts = new Set(found.tags.map((tag) => tag.start));
	let copy = '';
	let cursor = 0;
	for (const { open, start, content, end } of scanScriptTags(svelteSource)) {
		// just past the `</script` that closes the tag
		const closeNameEnd = start + content.length + 8;
		if (found.spelled.has(open)) {
			copy +=
				svelteSource.slice(cursor, open + 1) +
				SPELLED_TAG_NAME +
				svelteSource.slice(open + 7, closeNameEnd - 6) +
				SPELLED_TAG_NAME;
			cursor = closeNameEnd;
		} else if (topLevelStarts.has(start)) {
			copy +=
				svelteSource.slice(cursor, open + 7) +
				tightenAttributes(svelteSource.slice(open + 7, start - 1)) +
				svelteSource.slice(start - 1, closeNameEnd) +
				'>' +
				svelteSource.slice(closeNameEnd, end - 1);
			cursor = end;
		}
	}
	return (copy + svelteSource.slice(cursor)).replace(/^\ufeff/, ' ');
};
