/**
 * Props declared with `export let`, the legacy syntax that Svelte 5 still accepts.
 *
 * A legacy component has no `$props()` declaration to read its props from. Two readings replace it:
 * a syntactic scan of the original instance script (`scanLegacyExports`), and the `props` value in
 * the svelte2tsx virtual, which has the types (`resolveLegacyPropsAnchor`). `svelte.ts` joins them,
 * and extracts the props as it does a runes component's.
 *
 * Events, named slots, and slot props aren't modeled. A default slot sets `acceptsChildren`, in
 * `svelte.ts`.
 *
 * @internal
 *
 * @module
 */

import ts from 'typescript';

/** A prop found by `scanLegacyExports`. */
export interface LegacyProp {
	/** Exported prop name (the rename in the `export {a as b}` form). */
	name: string;
	/** Offset, within the script's content, of the exported name or its export clause entry. */
	pos: number;
	/**
	 * Whether the binding has an initializer, as a destructured one always does. This is what makes
	 * the prop optional when the props type can't say (`LegacyPropsAnchor.kind`).
	 */
	hasInitializer: boolean;
	/**
	 * Verbatim source text of the initializer. Absent without one, for a destructured binding, and
	 * for an explicit `undefined`, which says the same as no default.
	 */
	defaultValue?: string;
}

/** What `scanLegacyExports` reads from an instance script. */
export interface LegacyExports {
	/** Props, in source order of their exports. */
	props: Array<LegacyProp>;
	/**
	 * Exported names of accessors: `export const`, `export function`,
	 * `export class`, and export clauses over those bindings. svelte2tsx lists
	 * them among the props too, but they're read from the component instance, never
	 * passed in.
	 */
	accessors: Set<string>;
}

/** What a top-level binding in the instance script is, for the export-clause forms. */
type BindingInfo =
	| { kind: 'mutable'; hasInitializer: boolean; initializer: ts.Expression | undefined }
	| { kind: 'accessor' };

/** The identifiers that a declaration's name binds: itself, or each one in a pattern. */
const boundIdentifiers = (name: ts.BindingName): Array<ts.Identifier> =>
	ts.isIdentifier(name)
		? [name]
		: name.elements.flatMap((element) =>
				ts.isBindingElement(element) ? boundIdentifiers(element.name) : []
			);

/**
 * Scan an instance script for a legacy component's props and accessors.
 *
 * A mutable binding that is exported is a prop, either directly (`export let a`, `export var a`) or
 * by a clause (`let a; export {a as b}`), which can name a prop with a reserved word. A destructured
 * `export let {a: b} = c` makes a prop of each name it binds, `b` here, with no `defaultValue`. An
 * exported `const`, function, or class is an accessor. An exported type is neither.
 *
 * The scan says what a script exports, not whether that is a prop. A mutable binding that a runes
 * component exports is an instance export, so don't scan a runes component (`classifyRenderMode` in
 * `svelte.ts`).
 *
 * @param scriptSource - the content of the original script. The virtual won't do, since svelte2tsx
 *   rewrites the `export` away
 */
export const scanLegacyExports = (scriptSource: ts.SourceFile): LegacyExports => {
	// top-level bindings by local name, for the export-clause forms
	const bindings: Map<string, BindingInfo> = new Map();
	const props: Array<LegacyProp> = [];
	const accessors: Set<string> = new Set();

	const toProp = (
		name: string,
		pos: number,
		{ hasInitializer, initializer }: BindingInfo & { kind: 'mutable' }
	): LegacyProp => {
		const prop: LegacyProp = { name, pos, hasInitializer };
		if (initializer && !(ts.isIdentifier(initializer) && initializer.text === 'undefined')) {
			prop.defaultValue = initializer.getText(scriptSource);
		}
		return prop;
	};

	for (const statement of scriptSource.statements) {
		const exported =
			ts.canHaveModifiers(statement) &&
			(ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
		if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
			if (!statement.name) continue;
			bindings.set(statement.name.text, { kind: 'accessor' });
			if (exported) accessors.add(statement.name.text);
			continue;
		}
		if (!ts.isVariableStatement(statement)) continue;
		// const/using/await-using bindings aren't reassignable — accessors, not props
		const mutable = !(statement.declarationList.flags & (ts.NodeFlags.Const | ts.NodeFlags.Using));
		for (const declaration of statement.declarationList.declarations) {
			// a destructured name's value is a part of the initializer, which has no
			// source text of its own
			const binding: BindingInfo = mutable
				? {
						kind: 'mutable',
						hasInitializer: declaration.initializer !== undefined,
						initializer: ts.isIdentifier(declaration.name) ? declaration.initializer : undefined
					}
				: { kind: 'accessor' };
			for (const identifier of boundIdentifiers(declaration.name)) {
				const name = identifier.text;
				// a directly-exported binding can still be renamed by a clause, so
				// record it either way — `export let a; export {a as b}` scans as
				// `a` and `b`, and svelte2tsx's props value then keeps only `b`
				bindings.set(name, binding);
				if (!exported) continue;
				if (binding.kind === 'mutable') {
					props.push(toProp(name, identifier.getStart(scriptSource), binding));
				} else {
					accessors.add(name);
				}
			}
		}
	}

	// separate pass — an export clause may precede the binding it re-exports
	for (const statement of scriptSource.statements) {
		if (
			!ts.isExportDeclaration(statement) ||
			statement.isTypeOnly ||
			statement.moduleSpecifier !== undefined ||
			statement.exportClause === undefined ||
			!ts.isNamedExports(statement.exportClause)
		) {
			continue;
		}
		for (const spec of statement.exportClause.elements) {
			if (spec.isTypeOnly) continue;
			const binding = bindings.get((spec.propertyName ?? spec.name).text);
			if (!binding) continue;
			if (binding.kind === 'mutable') {
				props.push(toProp(spec.name.text, spec.getStart(scriptSource), binding));
			} else {
				accessors.add(spec.name.text);
			}
		}
	}

	props.sort((a, b) => a.pos - b.pos);
	return { props, accessors };
};

/** The checker anchor for a legacy component's props, resolved by `resolveLegacyPropsAnchor`. */
export interface LegacyPropsAnchor {
	type: ts.Type;
	/**
	 * The node the type was read from, in the component's own virtual: the written type, or for an
	 * `'untyped'` value the object literal, since there is no type node.
	 */
	node: ts.Node;
	/**
	 * Which props value shape `node` was read from:
	 *
	 * - `'untyped'` — a bare object literal (a JS component, and a TS one whose
	 *   exports are all untyped and uninitialized). Every property reads as
	 *   required, so optionality comes from the script instead
	 *   (`LegacyProp.hasInitializer`). Only the scanned prop names are props.
	 * - `'generated'` — a type svelte2tsx wrote from the exports, whose
	 *   properties carry their own optionality. It lists every export,
	 *   accessors and type-only exports included, so only the scanned prop
	 *   names are props.
	 * - `'authored'` — the author's own `$$Props`, whose properties carry their
	 *   own optionality. It can declare props the script never exports, so all
	 *   of its properties are props except the accessors, which svelte2tsx
	 *   intersects in beside it.
	 */
	kind: 'untyped' | 'generated' | 'authored';
}

/** The reserved alias svelte2tsx reads a legacy component's authored props type from. */
const PROPS_ALIAS = '$$Props';

/** Whether a type node is a reference to the reserved `$$Props`. */
const isPropsAliasReference = (node: ts.TypeNode): boolean =>
	ts.isTypeReferenceNode(node) &&
	ts.isIdentifier(node.typeName) &&
	node.typeName.text === PROPS_ALIAS;

/**
 * Classify the written props type of a legacy component: `'generated'` for the
 * literal svelte2tsx writes from the exports, `'authored'` for a `$$Props`
 * (bare, or intersected with the literal that carries the accessors:
 * `{fn?: typeof fn} & $$Props`), `undefined` for a type that is neither.
 */
const classifyWrittenPropsType = (node: ts.TypeNode): 'generated' | 'authored' | undefined => {
	if (ts.isTypeLiteralNode(node)) return 'generated';
	if (isPropsAliasReference(node)) return 'authored';
	if (
		ts.isIntersectionTypeNode(node) &&
		node.types.some(isPropsAliasReference) &&
		node.types.every((member) => ts.isTypeLiteralNode(member) || isPropsAliasReference(member))
	) {
		return 'authored';
	}
	return undefined;
};

/**
 * The props anchor of a legacy component, from the `props` value of the object that svelte2tsx's
 * `$$render` returns. `LegacyPropsAnchor.kind` lists the shapes it can have. For any other it is
 * `undefined`, so that the caller can report it rather than document guessed props. It is
 * `undefined` too when the checker throws.
 *
 * One of the others is an empty object, bare or under a cast (`{} as Record<string, never>`), which
 * svelte2tsx writes when it finds no exports. The caller asks only when its own scan found some, so
 * an empty object means that svelte2tsx read another script than the scan did.
 *
 * Ask only about a component that svelte2tsx read as legacy (`classifyRenderMode` in `svelte.ts`).
 *
 * The props are what the type declares, so an `export let` that the author's `$$Props` leaves out
 * isn't one. Where svelte2tsx departs from Svelte, the output follows svelte2tsx:
 *
 * - A binding exported both directly and through a renaming clause
 *   (`export let a; export {a as b}`) keeps only the renamed prop, without the
 *   binding's JSDoc. In TS it reads as optional.
 * - An export clause written above its binding loses the binding's JSDoc too,
 *   and in TS reads as optional.
 */
export const resolveLegacyPropsAnchor = (
	propsValue: ts.Expression | undefined,
	checker: ts.TypeChecker
): LegacyPropsAnchor | undefined => {
	if (!propsValue) return undefined;

	let node: ts.Node;
	let kind: LegacyPropsAnchor['kind'];
	if (ts.isObjectLiteralExpression(propsValue)) {
		if (propsValue.properties.length === 0) return undefined;
		node = propsValue;
		kind = 'untyped';
	} else if (ts.isAsExpression(propsValue)) {
		const written = classifyWrittenPropsType(propsValue.type);
		if (!written) return undefined;
		node = propsValue.type;
		kind = written;
	} else {
		return undefined;
	}

	try {
		return { type: checker.getTypeAtLocation(node), node, kind };
	} catch (_) {
		return undefined;
	}
};
