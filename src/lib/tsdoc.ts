/**
 * Reads JSDoc and TSDoc comments into plain data, with TypeScript's parser.
 *
 * `parseComment` reads the comment on a node, and `parseCommentText` reads comment text that has no
 * node, such as a component's HTML comment. Both give a `TsdocParsedComment`, whose fields are the
 * tags that are read. Any other tag is dropped with no warning. Nothing is rendered: markdown and
 * inline `{@link}` tags stay in the text.
 *
 * TypeScript attaches a module comment to the file's first statement. `parseComment` skips it
 * there, and `parseModuleComment` reads it.
 *
 * Which text belongs to which tag and declaration follows TypeScript. The main departures:
 *
 * - An `@` in code starts no tag (`readBlock`).
 * - A typedef has its block's prose and tags only when it's the block's one owner
 *   (`typedefOwnsBlock`).
 *
 * @module
 */

import ts from 'typescript';

import type { DeclarationJsonBuild, MemberJsonBuild } from './declaration-build.ts';
import type { ModuleJsonInput, ThrowsJsonInput } from './types.ts';

/**
 * The type node of each braced `@throws {A}` entry that `parseComment` made, keyed by the entry.
 * Parsing has no checker, so `applyThrowsTypeInfo` resolves the node to a `typeInfo` later. The key
 * is the object itself, so a copy of an entry has no node.
 */
export const throwsTypeNodes: WeakMap<ThrowsJsonInput, ts.TypeNode> = new WeakMap();

/**
 * A doc comment as data: its prose, and the tags that are read.
 *
 * A tag with no text is dropped unless its field says otherwise. When a tag that gives one value is
 * repeated, the last one wins.
 */
export interface TsdocParsedComment {
	/** The comment's prose, empty when it has only tags. */
	text: string;
	/**
	 * `@param` descriptions by the name in the tag, which may match no parameter. A dotted tag
	 * keeps its whole name (`opts.a`).
	 */
	params: Record<string, string>;
	/** The description of `@returns`, or its synonym `@return`. */
	returns?: string;
	/**
	 * The `@throws` tags, in order. A braced type with no text after it has an empty description.
	 * No entry has its `typeInfo` yet (`throwsTypeNodes`).
	 */
	throws?: Array<ThrowsJsonInput>;
	/** The `@example` tags, in order, each with its code fences. */
	examples?: Array<string>;
	/** The text of `@deprecated`, empty for a bare tag. */
	deprecatedMessage?: string;
	/**
	 * The text of `@internal`, empty for a bare tag. The tag marks an API that isn't stable, and
	 * the declaration stays documented. `@nodocs` is the tag that takes it out.
	 */
	internalMessage?: string;
	/**
	 * The `@see` tags, in order, each joined onto one line. A URL or an inline `{@link}` is kept as
	 * written.
	 */
	seeAlso?: Array<string>;
	since?: string;
	/** The text of `@default`, or its synonyms `@defaultValue` and `@defaultvalue`. */
	defaultValue?: string;
	/**
	 * `@mutates` descriptions by target, without backticks. A target is any text: a parameter's
	 * name, a path like `this.foo`, or several words. The description is empty when the tag has
	 * only a target.
	 */
	mutates?: Record<string, string>;
	/**
	 * Whether the comment has `@nodocs`, which takes a declaration or an export statement out of
	 * the output and out of the `onDuplicates` check. It does nothing on a member or a prop.
	 */
	nodocs?: boolean;
	/**
	 * CSS custom properties from `@cssprop` (or its `@cssproperty` synonym), in
	 * tag order, one per name: a later tag naming the same property is ignored
	 * (`cssPropertyProblems` records it).
	 */
	cssProperties?: Array<TsdocCssProperty>;
	/**
	 * The `@cssprop` tags that document nothing, in tag order: one whose text
	 * names no custom property (`malformed`), and one naming a property an
	 * earlier tag already documents (`duplicate`). They count as doc content
	 * (`hasDocContent`), so a comment of broken tags alone still reaches the
	 * analyzer that warns about them.
	 */
	cssPropertyProblems?: Array<TsdocCssPropertyProblem>;
}

/** A `@cssprop` tag that documents nothing, for the analyzers to warn about. */
export interface TsdocCssPropertyProblem {
	/** `malformed` when the text names no custom property, `duplicate` when it repeats a name. */
	kind: 'malformed' | 'duplicate';
	/** The tag's text after the tag name, trimmed. */
	text: string;
	/** The repeated name, on a `duplicate`. */
	name?: string;
}

/**
 * A CSS custom property documented by a `@cssprop` tag
 * (`@cssprop {<color>} [--a=red] - Description 1`).
 */
export interface TsdocCssProperty {
	/** The property's name as written, `--` included. */
	name: string;
	/** The tag's description, without its leading `- ` separator. */
	description?: string;
	/** The braced syntax before the name (`<color>`), verbatim without the braces. */
	syntax?: string;
	/** The bracketed default after the name (`[--a=red]` → `red`), verbatim and trimmed. */
	default?: string;
}

/**
 * Drop the `- ` that separates a tag from its description. Only a leading one goes, so a markdown
 * list further on stays.
 */
const cleanTagDescription = (text: string): string => text.trim().replace(/^-\s+/, '');

/**
 * Split the text of an `@mutates` tag into its target and description.
 *
 * The target is everything before the first ` - `, so it can be several words. Without a ` - `, the
 * target is the first line, and any lines below it are the description. The target loses its
 * backticks, so `` `a` `` and `a` are one key. The result is `undefined` when no target is left.
 */
const parseMutatesTag = (text: string): { target: string; description: string } | undefined => {
	const cleaned = text.trim();
	const match = /^(.+?)\s+-\s+([\s\S]+)$/.exec(cleaned);
	let rawTarget: string;
	let description: string;
	if (match) {
		rawTarget = match[1]!;
		// the regex consumed the separator, so a leading `- ` here is
		// content (a markdown list bullet) — trim only, no strip
		description = match[2]!.trim();
	} else {
		const newlineIndex = cleaned.indexOf('\n');
		rawTarget = newlineIndex === -1 ? cleaned : cleaned.slice(0, newlineIndex);
		description = newlineIndex === -1 ? '' : cleaned.slice(newlineIndex + 1).trim();
	}
	const target = rawTarget.replaceAll('`', '').trim();
	return target ? { target, description } : undefined;
};

/**
 * The text of a JSDoc comment or tag comment, inline `{@link}` tags included
 * as written. `ts.getTextOfJSDocComment` reprints each link instead, and its
 * reprint of a link whose target isn't an entity name (`{@link ./x.ts}`, a bare
 * `{@link}`) adds a space (`{@link  ./x.ts}`); the source text is the author's.
 * A link that spans lines is joined onto one.
 */
const jsdocCommentText = (
	comment: string | ts.NodeArray<ts.JSDocComment> | undefined,
	sourceFile: ts.SourceFile
): string | undefined => {
	if (comment === undefined) return undefined;
	const text =
		typeof comment === 'string'
			? comment
			: comment
					.map((part) =>
						// a kind check: `ts.isJSDocText` is typed but not exported at runtime
						part.kind === ts.SyntaxKind.JSDocText
							? part.text
							: part.getText(sourceFile).replace(/\s*\n\s*\*?\s*/g, ' ')
					)
					.join('');
	return unmaskText(text, sourceFile);
};

/**
 * A line that opens a fence: one that starts its line, its tag's text (after `@example`), or a list
 * item's. A quoted fence (after `>`) isn't read as one, since its closer would look like the opener
 * of the next.
 */
const FENCE_OPENER =
	/^\s*(?:\/\*\*\s*)?(?:\*\s*)?(?:@\w+\s+)?(?:(?:[-*+]|\d+[.)])\s+)*(`{3,}(?=[^`]*$)|~{3,})/;

/** A fence line below an opener: its closer, or another opener. */
const FENCE_LINE = /^\s*(?:\*\s*)?(?:@\w+\s+)?(`{3,}(?=[^`]*$)|~{3,})/;

/** A fence line with nothing after the fence, which can close one. */
const FENCE_CLOSER = /^\s*(?:\*\s*)?(?:`{3,}|~{3,})\s*(?:\*\/\s*)?$/;

/**
 * The ranges of a comment's text that are code: closed fences, whole, and code
 * spans, which open and close on one line. An `@` in one never starts a tag.
 *
 * A fence is closed when the next fence line that could close it does. When
 * that line opens another fence instead, the first is a stray and reads as
 * prose, so it can't swallow the tags between them.
 *
 * @param text - a comment's text, with or without its ` * ` margins
 * @returns `[start, end)` offsets, in order
 */
export const findCodeRanges = (text: string): Array<[start: number, end: number]> => {
	const ranges: Array<[number, number]> = [];
	const lines = text.split('\n');
	const starts: Array<number> = [];
	let offset = 0;
	for (const line of lines) {
		starts.push(offset);
		offset += line.length + 1;
	}
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const opener = FENCE_OPENER.exec(line);
		if (opener) {
			const fence = opener[1]!;
			const next = lines.findIndex((l, j) => {
				const other = j > i ? FENCE_LINE.exec(l)?.[1] : undefined;
				return other !== undefined && other[0] === fence[0] && other.length >= fence.length;
			});
			if (next !== -1 && FENCE_CLOSER.test(lines[next]!)) {
				const at = opener[0].length - fence.length;
				ranges.push([starts[i]! + at, starts[next]! + lines[next]!.length]);
				i = next;
				continue;
			}
		}
		addCodeSpans(line, starts[i]!, ranges);
	}
	return ranges;
};

/** @mutates ranges - adds the code spans of one line, offset by its start */
const addCodeSpans = (line: string, start: number, ranges: Array<[number, number]>): void => {
	for (const match of line.matchAll(/(?<![`\\])(`+)(?!`).*?(?<!`)\1(?!`)/g)) {
		ranges.push([start + match.index, start + match.index + match[0].length]);
	}
};

/** Whether an offset is in one of the ranges `findCodeRanges` returns. */
export const inRanges = (index: number, ranges: ReadonlyArray<[number, number]>): boolean =>
	ranges.some(([start, end]) => index >= start && index < end);

/** A block as `readBlock` reads it, cached: itself, or its reparse. */
const blocksRead: WeakMap<ts.JSDoc, ts.JSDoc> = new WeakMap();

/** The character standing in for `@` in the text of a file `readBlock` reparsed. */
const maskedFiles: WeakMap<ts.SourceFile, string> = new WeakMap();

/** The original of each reparsed tag. It's part of the program, so a checker can read its type. */
const originalTags: WeakMap<ts.JSDocTag, ts.JSDocTag> = new WeakMap();

const unmaskText = (text: string, sourceFile: ts.SourceFile): string => {
	const mask = maskedFiles.get(sourceFile);
	return mask === undefined ? text : text.replaceAll(mask, '@');
};

/**
 * A JSDoc block, read so that an `@` in code starts no tag.
 *
 * TypeScript starts a tag at an `@` after whitespace, in a fence and in a code span of the block's
 * prose too (a `ts-expect-error` comment, a scoped package in an install command), and the text
 * after it is lost to that tag. A block with such a tag is parsed again on its own with the `@`s in
 * its code masked. The mask is one character wide, so each tag keeps its position and is matched to
 * its original. Any other block is returned as is.
 *
 * Read a reparsed block's text through its own source file: `jsdocCommentText` and `unmaskText`
 * take the mask out.
 */
const readBlock = (block: ts.JSDoc): ts.JSDoc => {
	const cached = blocksRead.get(block);
	if (cached) return cached;
	const read = reparseBlock(block) ?? block;
	blocksRead.set(block, read);
	return read;
};

const reparseBlock = (block: ts.JSDoc): ts.JSDoc | undefined => {
	if (!block.tags?.length) return undefined;
	const sourceFile = block.getSourceFile();
	const text = sourceFile.text.slice(block.pos, block.end);
	if (!text.includes('`') && !text.includes('~~~')) return undefined;
	const ranges = findCodeRanges(text);
	// tags TypeScript nests under another (`@param opts.a`, a `@callback`'s) included
	const startsInCode = (node: ts.Node): boolean =>
		(node.kind >= ts.SyntaxKind.FirstJSDocTagNode &&
			node.kind <= ts.SyntaxKind.LastJSDocTagNode &&
			inRanges(node.pos - block.pos, ranges)) ||
		!!ts.forEachChild(node, startsInCode);
	if (!block.tags.some(startsInCode)) return undefined;

	const mask = pickCommentTextEscapes(text).at;
	const masked = text.replaceAll('@', (at, index: number) => (inRanges(index, ranges) ? mask : at));
	// the block's column decides how much indentation TypeScript strips from its lines
	const lineStart = sourceFile.text.lastIndexOf('\n', block.pos - 1) + 1;
	const indent = sourceFile.text.slice(lineStart, block.pos).replace(/\S/g, ' ');
	const reparsed = ts.createSourceFile(
		'comment.ts',
		`${indent}${masked}\n0;\n`,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TS
	);
	const read = ts.getJSDocCommentsAndTags(reparsed.statements[0]!).find(ts.isJSDoc);
	if (!read) return undefined;
	maskedFiles.set(reparsed, mask);
	const shift = block.pos - indent.length;
	for (const tag of read.tags ?? []) {
		const original = block.tags.find((t) => t.pos === tag.pos + shift);
		if (original) originalTags.set(tag, original);
	}
	return read;
};

/**
 * Read a node's tags (`ts.getJSDocTags`) through `readBlock`: a tag that starts in code is dropped,
 * and the others of its block come from the reparse, with their whole text.
 *
 * The reparse can also hold a tag that TypeScript read as the text of a tag in code, so that `tags`
 * lacks it. It's kept when `tags` holds every tag of the block, not only one parameter's.
 */
export const readTags = (tags: ReadonlyArray<ts.JSDocTag>): Array<ts.JSDocTag> => {
	const read: Array<ts.JSDocTag> = [];
	const blocks: Set<ts.JSDoc> = new Set();
	for (const tag of tags) {
		const block = ts.isJSDoc(tag.parent) ? readBlock(tag.parent) : undefined;
		if (!block || block === tag.parent) {
			read.push(tag);
			continue;
		}
		if (blocks.has(block)) continue;
		blocks.add(block);
		const whole = (tag.parent as ts.JSDoc).tags!.every((t) => tags.includes(t));
		for (const t of block.tags ?? []) {
			const original = originalTags.get(t);
			if (original ? tags.includes(original) : whole) read.push(t);
		}
	}
	return read;
};

/**
 * The `@param` tags of a parameter, as `ts.getJSDocParameterTags` matches them,
 * by name or for a binding pattern by position, over the function's tags as
 * `readTags` reads them.
 */
export const readParameterTags = (param: ts.ParameterDeclaration): Array<ts.JSDocParameterTag> => {
	const { name, parent } = param;
	// a JSDoc function type's parameter (`function(string)`) has none
	if (!(name as ts.BindingName | undefined)) return [];
	const tags = readTags(ts.getJSDocTags(parent)).filter(ts.isJSDocParameterTag);
	if (ts.isIdentifier(name)) {
		return tags.filter((tag) => ts.isIdentifier(tag.name) && tag.name.text === name.text);
	}
	const tag = tags[parent.parameters.indexOf(param)];
	return tag ? [tag] : [];
};

/**
 * Whether a JSDoc block is a module comment: a line starts with `@module`, the rule `hasModuleTag`
 * applies to cleaned text.
 *
 * TypeScript also reads a `module` tag where a line's prose mentions `@module`. Counting that would
 * make the block neither a module comment nor its declaration's doc.
 */
const isModuleJsdocBlock = (block: ts.JSDoc): boolean => {
	const jsdoc = readBlock(block);
	const tags = jsdoc.tags?.filter((tag) => tag.tagName.text === 'module');
	if (!tags?.length) return false;
	const text = jsdoc.getSourceFile().text;
	// the block's first content position, past its `/**`
	const contentStart = jsdoc.getStart() + 3;
	return tags.some((tag) => {
		// only whitespace around one `*` margin may sit between the line start
		// and the tag, as `cleanComment` strips one `*` per line
		let i = tag.getStart() - 1;
		const skipWhitespace = (): void => {
			while (i >= contentStart && (text[i] === ' ' || text[i] === '\t')) i--;
		};
		skipWhitespace();
		if (i >= contentStart && text[i] === '*') i--;
		skipWhitespace();
		return i < contentStart || text[i] === '\n' || text[i] === '\r';
	});
};

/**
 * Whether a JSDoc node or tag belongs to a module comment, which TypeScript attaches to the file's
 * first statement. Without this check the statement would take its text and tags, `@nodocs`
 * included. The statement's own JSDoc, in a block of its own, still applies.
 */
const belongsToModuleBlock = (node: ts.JSDoc | ts.JSDocTag): boolean =>
	ts.isJSDoc(node)
		? isModuleJsdocBlock(node)
		: ts.isJSDoc(node.parent) && isModuleJsdocBlock(node.parent);

/**
 * Record a `@param` tag's description under its written name, and those of the tags nested in it.
 *
 * After a tag typed `{object}`, `{Object}`, or an array of either (`@param {object} opts`),
 * TypeScript nests the dotted tags that follow (`@param {string} opts.name`) in the first one's
 * type, where `ts.getJSDocTags` doesn't reach them. It does so in `.ts` files too. A nested tag
 * keeps its full written name (`opts.a.b`, `arr[].name`), so the keys are the same as without the
 * nesting.
 *
 * @mutates params - adds one key per described tag, nested ones included
 */
const collectParamTag = (
	tag: ts.JSDocPropertyLikeTag,
	params: Record<string, string>,
	sourceFile: ts.SourceFile
): void => {
	const paramName = paramTagName(tag, sourceFile);
	const tagText = jsdocCommentText(tag.comment, sourceFile);
	if (paramName && tagText) {
		params[paramName] = cleanTagDescription(
			isArrayPatternParamTag(tag, sourceFile) ? dropPatternRest(tagText, tag, sourceFile) : tagText
		);
	}
	const typeNode = tag.typeExpression?.type;
	if (typeNode && ts.isJSDocTypeLiteral(typeNode)) {
		for (const nested of typeNode.jsDocPropertyTags ?? []) {
			collectParamTag(nested, params, sourceFile);
		}
	}
};

/**
 * The description in the comment of an array pattern's tag, which can start with the rest of the
 * pattern (`, b]` of `@param [a, b] - x`).
 */
const dropPatternRest = (
	comment: string,
	tag: ts.JSDocPropertyLikeTag,
	sourceFile: ts.SourceFile
): string => {
	const { open, close } = tagBracket(tag, sourceFile)!;
	const pattern = unmaskText(sourceFile.text.slice(open + 1, close + 1), sourceFile)
		.replace(/\n[ \t]*\*/g, '\n')
		.replace(/\s+/g, '');
	// how much of the pattern TypeScript reads before the comment starts varies, so drop the
	// longest end of the pattern that the comment starts with, whitespace and margin `*`s aside
	for (let start = 0; start < pattern.length; start++) {
		let i = 0;
		let matched = start;
		while (i < comment.length && matched < pattern.length) {
			if (comment[i] === pattern[matched]) matched++;
			else if (!/[\s*]/.test(comment[i]!)) break;
			i++;
		}
		if (matched === pattern.length) return comment.slice(i);
	}
	return comment;
};

/**
 * The name that a `@param` tag's description is recorded under: the written one, dots included. An
 * array pattern whose first element has no name of its own (`[[a, b], c]`, `[{a}, b]`) gives its
 * whole text.
 */
export const paramTagName = (
	tag: ts.JSDocPropertyLikeTag,
	sourceFile: ts.SourceFile = tag.getSourceFile()
): string => {
	const name = ts.isIdentifier(tag.name) ? tag.name.text : tag.name.getText(sourceFile);
	if (name || !isArrayPatternParamTag(tag, sourceFile)) return name;
	const { open, close } = tagBracket(tag, sourceFile)!;
	return unmaskText(
		sourceFile.text.slice(open, close + 1).replace(/\s*\n[ \t]*\*?[ \t]*/g, ' '),
		sourceFile
	);
};

/**
 * Whether a `@param` tag names an array pattern: `@param [a, b] - the pair`, for a parameter
 * written `[a, b]`.
 *
 * TypeScript reads the bracket as JSDoc's optional parameter, so the tag's name is `a` and its
 * comment usually starts with the rest of the pattern (`, b] - the pair`). Match such a tag to its
 * parameter by position, not by that name. It is `false` for a pattern of a single name (`[a]`),
 * which it can't tell from an optional parameter. It is `true` for an optional parameter whose
 * default has a comma outside inner brackets and quotes (`[a=x, y]`).
 */
export const isArrayPatternParamTag = (
	tag: ts.JSDocPropertyLikeTag,
	sourceFile: ts.SourceFile = tag.getSourceFile()
): boolean => {
	const bracket = tagBracket(tag, sourceFile);
	// a comma can also be in an optional parameter's default (`[a=x, y]`), so a caller that must
	// tell them apart checks the parameter too
	return !!bracket && (bracket.comma || (ts.isIdentifier(tag.name) && !tag.name.text));
};

/** The brackets around a `@param` tag's name, when it has them and they close. */
const tagBracket = (
	tag: ts.JSDocPropertyLikeTag,
	sourceFile: ts.SourceFile
): { open: number; close: number; comma: boolean } | undefined => {
	if (!tag.isBracketed) return undefined;
	const { text } = sourceFile;
	// the type can come before the name or after it
	const type = tag.typeExpression;
	const open = text.indexOf('[', type && type.pos < tag.name.pos ? type.end : tag.tagName.end);
	const inner = scanBracket(text, open + 1, tag.end);
	return inner && { open, ...inner };
};

/**
 * Find the `]` that closes a bracket opened before `start`, and whether a comma comes before it
 * outside any inner bracket. Inner brackets and quoted strings are skipped, but a regex literal
 * isn't recognized. The result is `undefined` when nothing closes it before `end`.
 */
const scanBracket = (
	text: string,
	start: number,
	end: number
): { close: number; comma: boolean } | undefined => {
	let comma = false;
	let depth = 0;
	let quote: string | undefined;
	for (let i = start; i < end; i++) {
		const char = text[i]!;
		if (quote) {
			if (char === '\\') i++;
			else if (char === quote) quote = undefined;
		} else if (char === "'" || char === '"' || char === '`') {
			quote = char;
		} else if (char === '[' || char === '{' || char === '(') {
			depth++;
		} else if (char === ']' || char === '}' || char === ')') {
			if (depth === 0) return char === ']' ? { close: i, comma } : undefined;
			depth--;
		} else if (char === ',' && depth === 0) {
			comma = true;
		}
	}
	return undefined;
};

/**
 * The default that a bracketed `@param` tag writes, as source text with its quotes: `0` in
 * `@param {number} [b=0]`. `undefined` when the tag writes none.
 *
 * TypeScript discards the default, so it's read from the source, up to the bracket that closes the
 * name. Brackets and quoted strings inside it are skipped (`[b=[1, 2]]`, `[b='a]']`), but a regex
 * literal isn't recognized: `[c=/]/]` gives `/`.
 *
 * This reads the tag alone. A bracket on a parameter that can't be omitted (`b: number` in
 * TypeScript) gives it no default, which is for the caller to check. Nor does it tell an array
 * pattern (`[a = 1, b]`) from a default with a comma.
 */
export const jsdocParamTagDefault = (
	tag: ts.JSDocParameterTag,
	sourceFile: ts.SourceFile = tag.getSourceFile()
): string | undefined => {
	if (!tag.isBracketed) return undefined;
	const text = sourceFile.text;
	let i = tag.name.end;
	while (i < tag.end && /\s/.test(text[i]!)) i++;
	if (text[i] !== '=') return undefined;
	const start = i + 1;
	const bracket = scanBracket(text, start, tag.end);
	if (!bracket) return undefined;
	const value = text
		.slice(start, bracket.close)
		.replace(/\n[ \t]*\*[ \t]?/g, '\n')
		.trim();
	return value ? unmaskText(value, sourceFile) : undefined;
};

/** A custom property name: `--` and at least one name character (CSS's, escapes aside). */
const CSS_CUSTOM_PROPERTY_NAME = /^--[\w\-\u0080-\uffff]+$/;

/**
 * Parse a `@cssprop` tag's text (after the tag name), the Custom Elements
 * Manifest form: an optional braced syntax (`{<color>}`), the name, bare
 * (`--a`) or bracketed with an optional default (`[--a=red]`), then the
 * description, its leading `- ` separator dropped. The default runs to the
 * bracket that closes the name, skipping nested brackets and quoted strings
 * (`[--a=var(--b, 1px)]`). An empty syntax or default is absent.
 *
 * @param text - the tag's comment text
 * @returns the property, or `undefined` when the text names no custom property
 *   (such as a name without `--`, or an unclosed brace or bracket)
 */
export const parseCsspropTagText = (text: string): TsdocCssProperty | undefined => {
	let rest = text.trim();
	let syntax: string | undefined;
	if (rest.startsWith('{')) {
		const close = rest.indexOf('}');
		if (close === -1) return undefined;
		syntax = rest.slice(1, close).trim() || undefined;
		rest = rest.slice(close + 1).trimStart();
	}
	let name: string;
	let defaultValue: string | undefined;
	if (rest.startsWith('[')) {
		let depth = 0;
		let quote: string | undefined;
		let close = -1;
		for (let i = 1; i < rest.length; i++) {
			const char = rest[i]!;
			if (quote) {
				if (char === '\\') i++;
				else if (char === quote) quote = undefined;
			} else if (char === '"' || char === "'") {
				quote = char;
			} else if (char === '[' || char === '(' || char === '{') {
				depth++;
			} else if (char === ']' || char === ')' || char === '}') {
				if (depth === 0) {
					if (char === ']') close = i;
					break;
				}
				depth--;
			}
		}
		if (close === -1) return undefined;
		const inner = rest.slice(1, close);
		const equals = inner.indexOf('=');
		name = (equals === -1 ? inner : inner.slice(0, equals)).trim();
		if (equals !== -1) {
			defaultValue = inner.slice(equals + 1).trim() || undefined;
		}
		rest = rest.slice(close + 1);
	} else {
		name = /^\S*/.exec(rest)![0];
		rest = rest.slice(name.length);
	}
	if (!CSS_CUSTOM_PROPERTY_NAME.test(name)) return undefined;
	const property: TsdocCssProperty = { name };
	const description = cleanTagDescription(rest);
	if (description) property.description = description;
	if (syntax !== undefined) property.syntax = syntax;
	if (defaultValue !== undefined) property.default = defaultValue;
	return property;
};

/**
 * Parse the doc comment of a TypeScript node.
 *
 * A comment that documents something else is skipped: a module comment (`parseModuleComment`), and
 * a typedef block (`isTypedefBlock`), which documents its typedefs and not the declaration below.
 *
 * These JSDoc nodes have docs of their own:
 *
 * - a `@typedef` or `@callback` tag: the alias's docs (`parseTypedefComment`)
 * - a `@callback`'s signature: its `@param` and `@returns` descriptions
 * - an `@overload`'s signature: that overload's docs
 * - a `@property` or `@param` tag that declares a member: its description, as `text`
 *
 * A JS function with `@overload` tags gets its first overload's docs. The docs of its
 * implementation are hidden (`parseHiddenJSDocImplementationComment`).
 *
 * @param skipTypedefBlocks - `false` keeps the prose of a typedef block and drops only its typedef.
 *   It's for a comment that stands for a module or a component
 * @returns `undefined` when the node has no comment, or only skipped ones. A comment with nothing
 *   to read, such as a lone `@type`, gives an empty result, which `hasDocContent` tells apart
 */
export const parseComment = (
	node: ts.Node,
	sourceFile: ts.SourceFile = node.getSourceFile(),
	skipTypedefBlocks = true
): TsdocParsedComment | undefined => {
	// `@property`/`@param` tags declare symbols themselves (JSDoc typedefs,
	// callbacks); their description rides the tag, not an attached block —
	// `getJSDocCommentsAndTags` on the tag finds nothing
	if (ts.isJSDocPropertyLikeTag(node)) {
		const text = jsdocCommentText(node.comment, sourceFile);
		const cleaned = text && cleanTagDescription(text);
		if (!cleaned) return undefined;
		const params: Record<string, string> = Object.create(null);
		return { text: cleaned, params };
	}

	if (ts.isJSDocTypedefTag(node) || ts.isJSDocCallbackTag(node)) {
		return parseTypedefComment(node);
	}
	if (ts.isJSDocSignature(node)) {
		if (ts.isJSDocCallbackTag(node.parent)) return parseCallbackSignatureComment(node.parent);
		if (ts.isJSDocOverloadTag(node.parent)) {
			return parseOverloadSignatureComment(node, skipTypedefBlocks);
		}
	}
	const overload = firstJSDocOverloadSignature(node);
	if (overload) return parseOverloadSignatureComment(overload, skipTypedefBlocks);

	const tsdocComments = ts
		.getJSDocCommentsAndTags(node)
		.filter((c) => !belongsToModuleBlock(c) && !(skipTypedefBlocks && belongsToTypedefBlock(c)));
	if (tsdocComments.length === 0) return undefined;

	// Extract main comment text. `jsdocCommentText` keeps inline `{@link}`
	// tags — a link node carries its target in `name`, not `text`, so a manual
	// `.map((c) => c.text)` join would silently drop it.
	const texts: Array<string> = [];
	for (const comment of tsdocComments) {
		if (ts.isJSDoc(comment)) {
			const text = blockText(comment);
			if (text) texts.push(text);
		}
	}

	// Extract tags (module- and typedef-block tags filtered like their text above)
	const tags = readTags(ts.getJSDocTags(node)).filter(
		(tag) => !belongsToModuleBlock(tag) && !(skipTypedefBlocks && belongsToTypedefBlock(tag))
	);
	return parseCommentParts(texts, tags);
};

/** A block's prose, before its first tag. */
const blockText = (block: ts.JSDoc): string | undefined => {
	const read = readBlock(block);
	return jsdocCommentText(read.comment, read.getSourceFile());
};

/** Whether a JSDoc tag declares a type alias: `@typedef` or `@callback`. */
const isTypedefDeclaringTag = (tag: ts.JSDocTag): boolean =>
	ts.isJSDocTypedefTag(tag) || ts.isJSDocCallbackTag(tag);

/**
 * Whether a JSDoc block documents a function: it has a `@param` or
 * `@returns` tag. A `@callback`'s own `@param`/`@returns` tags sit under its
 * `JSDocSignature`, not in the block's tags, so they don't count.
 */
const isFunctionDocBlock = (block: ts.JSDoc): boolean =>
	!!readBlock(block).tags?.some((t) => ts.isJSDocParameterTag(t) || ts.isJSDocReturnTag(t));

/**
 * Whether a JSDoc block is a typedef block: it declares a `@typedef` or `@callback`, and isn't a
 * function's doc block (`isFunctionDocBlock`).
 *
 * The declaration below a typedef block takes neither its prose nor its tags, as in TypeScript's
 * hover (`getJsDocCommentsFromDeclarations` and `getJsDocTagsFromDeclarations`). That holds in
 * `.ts` files too, where nothing binds the typedef. `@type` doesn't make a function's doc block, so
 * a block of prose, `@typedef {string} N`, and `@type {N}` above a const gives the prose to `N`.
 */
const isTypedefBlock = (block: ts.JSDoc): boolean =>
	!!readBlock(block).tags?.some(isTypedefDeclaringTag) && !isFunctionDocBlock(block);

/**
 * Whether a JSDoc node or tag belongs to a typedef block (`isTypedefBlock`). A tag outside any
 * block, such as a `@param` nested in a `@callback`, belongs to none.
 */
const belongsToTypedefBlock = (node: ts.JSDoc | ts.JSDocTag): boolean =>
	ts.isJSDoc(node) ? isTypedefBlock(node) : ts.isJSDoc(node.parent) && isTypedefBlock(node.parent);

/**
 * A tag of a block as `readBlock` reads it, with its whole text. A tag that
 * starts in code has no reading but its own.
 */
const readTag = <T extends ts.JSDocTag>(tag: T): T => {
	const block: ts.Node = tag.parent;
	const read = ts.isJSDoc(block)
		? readBlock(block).tags?.find((t) => originalTags.get(t) === tag)
		: undefined;
	return read?.kind === tag.kind ? (read as T) : tag;
};

/**
 * Whether a typedef or callback takes the prose and tags of its JSDoc block, and not only its own
 * tag comment. It does when it's the only one that a typedef block (`isTypedefBlock`) declares, and
 * the block isn't a module comment.
 *
 * These are deliberate departures from TypeScript's hover, which gives every typedef in a block the
 * block's prose, and shows none of the block's tags on it:
 *
 * - Prose without one owner goes to no typedef. That is a block of several typedefs, and a
 *   function's doc block, whose prose stays the function's.
 * - An owning typedef takes the block's tags with the prose (`@nodocs`, `@deprecated`, `@see`).
 */
const typedefOwnsBlock = (tag: ts.JSDocTypedefTag | ts.JSDocCallbackTag): boolean => {
	const block = tag.parent;
	if (isModuleJsdocBlock(block) || !isTypedefBlock(block)) return false;
	const read = readTag(tag);
	return !readBlock(block).tags?.some((t) => t !== read && isTypedefDeclaringTag(t));
};

/**
 * Parse a JSDoc `@typedef` or `@callback`'s documentation: the block's
 * prose and tags when the typedef owns its block (`typedefOwnsBlock`), then
 * its own tag comment (`@typedef {number} A - Description 1`, the leading
 * `- ` dropped). Its `@property`, `@param`, and `@returns` tags describe its
 * members (`extractTypeAliasProperties`), not the alias.
 */
const parseTypedefComment = (
	tag: ts.JSDocTypedefTag | ts.JSDocCallbackTag
): TsdocParsedComment | undefined => {
	const read = readTag(tag);
	const texts: Array<string> = [];
	let tags: Array<ts.JSDocTag> = [];
	const block = tag.parent;
	if (typedefOwnsBlock(tag)) {
		const text = blockText(block);
		if (text) texts.push(text);
		tags = readBlock(block).tags?.filter((t) => t !== read) ?? [];
	}
	const tagText = jsdocCommentText(read.comment, read.getSourceFile());
	const cleaned = tagText && cleanTagDescription(tagText);
	if (cleaned) texts.push(cleaned);
	if (texts.length === 0 && tags.length === 0) return undefined;
	return parseCommentParts(texts, tags);
};

/**
 * Parse a `@callback`'s signature documentation: each `@param` tag's
 * description (dotted and nested names keyed as on a function) and the
 * `@returns` text, which `emitCallOrConstructSignature` puts on the alias's
 * `(call)` member. Prose and block tags document the alias itself
 * (`parseTypedefComment`).
 */
const parseCallbackSignatureComment = (
	tag: ts.JSDocCallbackTag
): TsdocParsedComment | undefined => {
	const signature = readTag(tag).typeExpression;
	const sourceFile = signature.getSourceFile();
	const params: Record<string, string> = Object.create(null);
	// `parameters` also holds a `@this` tag, which names no parameter
	for (const param of signature.parameters) {
		if (ts.isJSDocParameterTag(param)) collectParamTag(param, params, sourceFile);
	}
	const returnText = jsdocCommentText(signature.type?.comment, sourceFile);
	const returns = returnText?.trim() || undefined;
	if (returns === undefined && Object.keys(params).length === 0) return undefined;
	return { text: '', params, returns };
};

/**
 * The signatures of a JS function, method, or constructor's `@overload` tags,
 * in order: its public signatures, which hide the implementation's. A
 * variable declaration reads its function initializer's, whose JSDoc is the
 * statement's. The checker honors `@overload` only in JS, so a `.ts` file's
 * tags declare nothing, and never on an accessor, whose tags declare nothing
 * either.
 */
export const jsdocOverloadSignatures = (node: ts.Node): Array<ts.JSDocSignature> => {
	if (!(node.flags & ts.NodeFlags.JavaScriptFile)) return [];
	const host = functionInitializer(node) ?? node;
	if (!ts.isFunctionLike(host) || ts.isJSDocSignature(host) || ts.isAccessor(host)) return [];
	return ts
		.getJSDocTags(host)
		.filter(ts.isJSDocOverloadTag)
		.map((tag) => tag.typeExpression);
};

/**
 * The docs that `@overload` tags hide on a JS function, method, or constructor: the prose and tags
 * of its JSDoc blocks with no `@overload`, module and typedef blocks aside. TypeScript hides the
 * JSDoc of an implementation signature the same way.
 *
 * The result is `undefined` when the node has no `@overload` tag, or when those blocks document
 * nothing (`hasDocContent`), as with a block of types alone (`@param {T} a`).
 */
export const parseHiddenJSDocImplementationComment = (
	node: ts.Node
): TsdocParsedComment | undefined => {
	if (jsdocOverloadSignatures(node).length === 0) return undefined;
	const blocks = ts
		.getJSDocCommentsAndTags(node)
		.filter(
			(c): c is ts.JSDoc =>
				ts.isJSDoc(c) &&
				!c.tags?.some(ts.isJSDocOverloadTag) &&
				!belongsToModuleBlock(c) &&
				!belongsToTypedefBlock(c)
		);
	const texts: Array<string> = [];
	for (const block of blocks) {
		const text = blockText(block);
		if (text) texts.push(text);
	}
	const parsed = parseCommentParts(
		texts,
		blocks.flatMap((block) => readBlock(block).tags ?? [])
	);
	return hasDocContent(parsed) ? parsed : undefined;
};

/**
 * A variable's arrow-function or function-expression initializer, which
 * carries the variable's function signature (and, in JS, its statement's
 * JSDoc), or undefined for any other node.
 */
export const functionInitializer = (
	node: ts.Node
): ts.ArrowFunction | ts.FunctionExpression | undefined =>
	ts.isVariableDeclaration(node) &&
	node.initializer &&
	(ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
		? node.initializer
		: undefined;

/** The first of `jsdocOverloadSignatures`, whose docs are the whole function's. */
export const firstJSDocOverloadSignature = (node: ts.Node): ts.JSDocSignature | undefined =>
	jsdocOverloadSignatures(node)[0];

/**
 * Parse the docs of an `@overload` as TypeScript reads them (`getCommentHavingNodes`): the prose
 * and tags of its block, then the signature's own `@param` and `@returns` tags, which the parser
 * nests under it.
 *
 * Each of several `@overload` tags in one block gets the block's prose and tags. A module comment
 * contributes neither, and nor does a typedef block (`isTypedefBlock`) unless `skipTypedefBlocks`
 * is `false`.
 */
const parseOverloadSignatureComment = (
	overload: ts.JSDocSignature,
	skipTypedefBlocks: boolean
): TsdocParsedComment | undefined => {
	const tag = overload.parent as ts.JSDocOverloadTag;
	const signature = readTag(tag).typeExpression;
	const texts: Array<string> = [];
	const tags: Array<ts.JSDocTag> = [];
	// typed as the enclosing `JSDoc`, but an overload tag's signature sits under the tag
	const block: ts.Node = tag.parent;
	if (
		ts.isJSDoc(block) &&
		!belongsToModuleBlock(block) &&
		!(skipTypedefBlocks && isTypedefBlock(block))
	) {
		const text = blockText(block);
		if (text) texts.push(text);
		for (const t of readBlock(block).tags ?? []) {
			if (!ts.isJSDocOverloadTag(t)) tags.push(t);
		}
	}
	// `parameters` also holds a `@this` tag, which names no parameter
	for (const param of signature.parameters) {
		if (ts.isJSDocParameterTag(param)) tags.push(param);
	}
	if (signature.type) tags.push(signature.type);
	if (texts.length === 0 && tags.length === 0) return undefined;
	return parseCommentParts(texts, tags);
};

/**
 * Build a parsed comment from description texts, joined by newlines, and the tags to read, as
 * `readTags` or `readBlock` gives them.
 */
const parseCommentParts = (
	texts: ReadonlyArray<string>,
	tags: ReadonlyArray<ts.JSDocTag>
): TsdocParsedComment => {
	// Null-prototype map: keys are parameter names parsed from source. Without it,
	// a parameter named after an `Object.prototype` key (`constructor`, `toString`,
	// `__proto__`, …) with no matching `@param` tag would read the inherited
	// prototype value on lookup (`tsdocParams?.[param.name]`) instead of `undefined`,
	// and writing such a key (`@param __proto__`) would pollute the prototype.
	const params: Record<string, string> = Object.create(null);
	let returns: string | undefined;
	let throws: Array<ThrowsJsonInput> | undefined;
	let examples: Array<string> | undefined;
	let deprecatedMessage: string | undefined;
	let internalMessage: string | undefined;
	let seeAlso: Array<string> | undefined;
	let since: string | undefined;
	let defaultValue: string | undefined;
	let mutates: Record<string, string> | undefined;
	let nodocs: boolean | undefined;
	let cssProperties: Array<TsdocCssProperty> | undefined;
	let cssPropertyProblems: Array<TsdocCssPropertyProblem> | undefined;

	for (const tag of tags) {
		const sourceFile = tag.getSourceFile();
		const tagText = jsdocCommentText(tag.comment, sourceFile);
		const tagName = tag.tagName.text;

		if (tagName === 'param' && ts.isJSDocParameterTag(tag)) {
			collectParamTag(tag, params, sourceFile);
		} else if ((tagName === 'returns' || tagName === 'return') && tagText) {
			returns = tagText.trim();
		} else if (tagName === 'throws') {
			// The standard braced form (`@throws {TypeError} - description`) parses
			// its type into the tag's typeExpression — the comment text carries only
			// the description (or nothing at all, for a bare `@throws {TypeError}`)
			const original = originalTags.get(tag) ?? tag;
			const typeNode = ts.isJSDocThrowsTag(original) ? original.typeExpression?.type : undefined;
			if (typeNode) {
				const entry: ThrowsJsonInput = {
					type: typeNode.getText(),
					description: tagText ? cleanTagDescription(tagText) : ''
				};
				throwsTypeNodes.set(entry, typeNode);
				(throws ??= []).push(entry);
			} else if (tagText) {
				// Unbraced text: heuristically extract a leading word as the error type,
				// in backticks (`` `TypeError` ``), as house styles that backtick every
				// identifier write it, or bare and capitalized, so prose (`@throws if …`)
				// stays description
				const match = /^(?:`(\w+)`|([A-Z]\w*))\s+([\s\S]+)/.exec(tagText);
				if (match) {
					(throws ??= []).push({
						type: match[1] ?? match[2],
						description: cleanTagDescription(match[3]!)
					});
				} else {
					(throws ??= []).push({ description: cleanTagDescription(tagText) });
				}
			}
		} else if (tagName === 'example' && tagText) {
			(examples ??= []).push(tagText.trim());
		} else if (tagName === 'deprecated') {
			deprecatedMessage = tagText?.trim() ?? '';
		} else if (tagName === 'internal') {
			internalMessage = tagText?.trim() ?? '';
		} else if (tagName === 'see') {
			// The TS API strips 'https' from URLs in @see tags, so get full text from source
			const fullTagText = unmaskText(tag.getText(sourceFile), sourceFile);
			// Extract content after @see, handling JSDoc formatting artifacts
			const seeContent = fullTagText
				.replace(/^@see(?:[ \t]|\r?\n[ \t]*\*?)*/, '') // remove @see prefix, and blank lines after it
				.replace(/(?:\r?\n[ \t]*\*?[ \t]*)+/g, ' ') // join lines, blank ones included
				.replace(/\s*\*\s*$/, '') // remove trailing asterisk artifacts
				.trim();

			if (seeContent) {
				(seeAlso ??= []).push(seeContent);
			}
		} else if (tagName === 'since' && tagText) {
			since = tagText.trim();
		} else if (
			(tagName === 'default' || tagName === 'defaultValue' || tagName === 'defaultvalue') &&
			tagText
		) {
			defaultValue = tagText.trim();
		} else if (tagName === 'mutates' && tagText) {
			const parsed = parseMutatesTag(tagText);
			if (parsed) {
				// Null-prototype map: the target comes from source (it can be
				// `__proto__`, `constructor`, …); a plain object would let such a
				// key pollute the prototype on write and read back later by key.
				(mutates ??= Object.create(null))[parsed.target] = parsed.description;
			}
		} else if (tagName === 'nodocs') {
			nodocs = true;
		} else if (tagName === 'cssprop' || tagName === 'cssproperty') {
			const text = tagText?.trim() ?? '';
			const property = parseCsspropTagText(text);
			if (!property) {
				(cssPropertyProblems ??= []).push({ kind: 'malformed', text });
			} else if (cssProperties?.some(({ name }) => name === property.name)) {
				(cssPropertyProblems ??= []).push({ kind: 'duplicate', text, name: property.name });
			} else {
				(cssProperties ??= []).push(property);
			}
		}
	}

	return {
		text: texts.join('\n').trim(),
		params,
		returns,
		throws,
		examples,
		deprecatedMessage,
		internalMessage,
		seeAlso,
		since,
		defaultValue,
		mutates,
		nodocs,
		cssProperties,
		cssPropertyProblems
	};
};

/**
 * Whether a parsed comment documents anything: it has prose, or a tag that is read.
 *
 * A comment of type tags alone (`@type`, `@template`) doesn't. A search for a component's docs
 * passes over such a comment, so that a type annotation doesn't hide the HTML `@component` one.
 *
 * A comment with only a broken `@cssprop` does (`cssPropertyProblems`), since the analyzers warn
 * about the tags of the comment they use, and no other.
 *
 * Every field but `text` and `params` counts when it's set, so a new one needs no change here.
 */
export const hasDocContent = ({ text, params, ...tags }: TsdocParsedComment): boolean =>
	text.length > 0 ||
	Object.keys(params).length > 0 ||
	Object.values(tags).some((value) => value !== undefined);

/**
 * Set the doc fields of a declaration or member from its parsed comment. A field that the comment
 * doesn't have is left as it is.
 *
 * The caller reads the rest of the comment itself: `params`, `returns`, `nodocs`, and the
 * `@cssprop` fields.
 *
 * @param isMember - whether `declaration` is a member. `defaultValue` is set on a variable, and on
 *   a function only when it's a member, where it says what happens when a callback is omitted
 * @mutates declaration - sets the doc fields
 */
export const applyToDeclaration = (
	declaration: DeclarationJsonBuild | MemberJsonBuild,
	tsdoc: TsdocParsedComment | undefined,
	isMember: boolean = false
): void => {
	if (!tsdoc) return;

	if (tsdoc.text) {
		declaration.docComment = tsdoc.text;
	}
	if (tsdoc.deprecatedMessage !== undefined) {
		declaration.deprecatedMessage = tsdoc.deprecatedMessage;
	}
	if (tsdoc.internalMessage !== undefined) {
		declaration.internalMessage = tsdoc.internalMessage;
	}

	// Only assign arrays if they have content
	if (tsdoc.examples?.length) {
		declaration.examples = tsdoc.examples;
	}
	if (tsdoc.seeAlso?.length) {
		declaration.seeAlso = tsdoc.seeAlso;
	}
	if (tsdoc.throws?.length) {
		declaration.throws = tsdoc.throws;
	}
	if (tsdoc.since) {
		declaration.since = tsdoc.since;
	}
	if (tsdoc.mutates && Object.keys(tsdoc.mutates).length > 0) {
		declaration.mutates = tsdoc.mutates;
	}
	// the output schemas have `defaultValue` on these kinds only, and reject an
	// unknown field elsewhere
	if (
		tsdoc.defaultValue !== undefined &&
		(declaration.kind === 'variable' || (isMember && declaration.kind === 'function'))
	) {
		declaration.defaultValue = tsdoc.defaultValue;
	}
};

/** Placeholders for the text `parseCommentText` can't hand TypeScript as written. */
interface CommentTextEscapes {
	/** Stands in for the `/` of a `*\/`, which would end the rewrapped block early. */
	close: string;
	/**
	 * Stands in for an `@` that starts neither a line nor an inline `{@link}`. TypeScript starts a
	 * tag at any `@` after whitespace, so one in the middle of a line would cut the text short
	 * there.
	 */
	at: string;
}

/**
 * Pick two private-use code points the text doesn't hold, so restoring them
 * can't touch author text. Built from char codes, since the formatter would
 * print an escape as the invisible character.
 */
const pickCommentTextEscapes = (text: string): CommentTextEscapes => {
	const picked: Array<string> = [];
	for (let code = 0xe000; picked.length < 2; code++) {
		const char = String.fromCharCode(code);
		if (!text.includes(char)) picked.push(char);
	}
	return { close: picked[0]!, at: picked[1]! };
};

/** Escape `*\/` and every `@` but a line-leading tag's or an inline tag's. */
const escapeCommentText = (text: string, escapes: CommentTextEscapes): string =>
	text
		.replaceAll('*/', `*${escapes.close}`)
		.split('\n')
		.map((line) => {
			const tagStart = /^\s*@/.exec(line)?.[0].length ?? 0;
			return line.slice(0, tagStart) + line.slice(tagStart).replace(/(?<!\{)@/g, escapes.at);
		})
		.join('\n');

/** Restore every escape in a parsed comment's strings, keeping each object's prototype. */
const restoreCommentText = (value: unknown, escapes: CommentTextEscapes): unknown => {
	if (typeof value === 'string') {
		return value.replaceAll(`*${escapes.close}`, '*/').replaceAll(escapes.at, '@');
	}
	if (Array.isArray(value)) return value.map((entry) => restoreCommentText(entry, escapes));
	if (value !== null && typeof value === 'object') {
		const restored = Object.create(Object.getPrototypeOf(value));
		for (const [key, entry] of Object.entries(value)) {
			restored[key] = restoreCommentText(entry, escapes);
		}
		return restored;
	}
	return value;
};

/**
 * Parse comment text that has no node of its own, such as an HTML comment's, with `parseComment`.
 *
 * Only an `@` that starts a line starts a tag here, and not in a fence. In a declaration's JSDoc,
 * TypeScript starts one after whitespace in the middle of a line too.
 *
 * @param text - the comment without its markers, as `cleanComment` returns it
 * @returns `undefined` when a line outside a fence starts with `@module`: that is a module comment,
 *   for `parseModuleComment`
 */
export const parseCommentText = (text: string): TsdocParsedComment | undefined => {
	const escapes = pickCommentTextEscapes(text);
	const escaped = escapeCommentText(text, escapes);
	const lines = escaped.split('\n').map((line) => (line ? ` * ${line}` : ' *'));
	const source = `/**\n${lines.join('\n')}\n */\n0;\n`;
	const sourceFile = ts.createSourceFile(
		'comment.ts',
		source,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TS
	);
	const parsed = parseComment(sourceFile.statements[0]!, sourceFile, false);
	return parsed && escaped !== text
		? (restoreCommentText(parsed, escapes) as TsdocParsedComment)
		: parsed;
};

/** A line that starts with the `@module` tag, as opposed to a mention in prose. */
const MODULE_TAG_LINE = /^\s*@module\b/;

/**
 * Whether cleaned comment text is a module comment: a line starts with
 * `@module`. A backticked or mid-prose mention doesn't count.
 */
export const hasModuleTag = (text: string): boolean => dropModuleTagLines(text) !== text;

/** Remove each `@module` line, but one in a fence, which is an example of a comment. */
const dropModuleTagLines = (text: string): string => {
	const ranges = findCodeRanges(text);
	let offset = 0;
	return text
		.split('\n')
		.filter((line) => {
			const start = offset;
			offset += line.length + 1;
			return !MODULE_TAG_LINE.test(line) || inRanges(start, ranges);
		})
		.join('\n');
};

/**
 * Parse the text of a module comment, from a TypeScript file or a Svelte one, as `parseCommentText`
 * does.
 *
 * Each `@module` line is dropped, with any name on it, and the rest reads as if it weren't there:
 * prose belongs to the tag above it, if there is one.
 *
 * @param text - the comment without its markers
 * @returns `undefined` when the comment holds nothing else, as with a bare `@module`
 */
export const parseModuleComment = (text: string): TsdocParsedComment | undefined => {
	const parsed = parseCommentText(dropModuleTagLines(text));
	return parsed && hasDocContent(parsed) ? parsed : undefined;
};

/** The `ModuleJson` fields a module comment populates. */
export type ModuleDocFields = Partial<
	Pick<
		ModuleJsonInput,
		'moduleComment' | 'examples' | 'deprecatedMessage' | 'seeAlso' | 'since' | 'internalMessage'
	>
>;

/**
 * The `ModuleJson` fields that a parsed module comment gives: its prose as `moduleComment`, and the
 * tags that a module can carry. A tag that only describes a declaration is dropped, and the
 * analyzers warn about it (`MisplacedTagDiagnostic`).
 */
export const toModuleDocFields = (tsdoc: TsdocParsedComment | undefined): ModuleDocFields => {
	const fields: ModuleDocFields = {};
	if (!tsdoc) return fields;
	if (tsdoc.text) fields.moduleComment = tsdoc.text;
	if (tsdoc.examples?.length) fields.examples = tsdoc.examples;
	if (tsdoc.deprecatedMessage !== undefined) fields.deprecatedMessage = tsdoc.deprecatedMessage;
	if (tsdoc.seeAlso?.length) fields.seeAlso = tsdoc.seeAlso;
	if (tsdoc.since) fields.since = tsdoc.since;
	if (tsdoc.internalMessage !== undefined) fields.internalMessage = tsdoc.internalMessage;
	return fields;
};

/**
 * The text of a `/** … *\/` comment, without its markers or the `*` that starts a line. `undefined`
 * when nothing is left.
 *
 * @param commentText - the whole comment, markers included
 *
 * @example
 * ```ts
 * cleanComment('/** Hello world *\/') // => 'Hello world'
 * cleanComment('/**\n * Line 1\n * Line 2\n *\/') // => 'Line 1\nLine 2'
 * ```
 */
export const cleanComment = (commentText: string): string | undefined => {
	const text = commentText
		.replace(/^\/\*\*/, '')
		.replace(/\*\/$/, '')
		.replace(/\r\n/g, '\n')
		.split('\n')
		.map((line) => line.replace(/^\s*\*\s?/, ''))
		.join('\n')
		.trim();

	return text || undefined;
};
