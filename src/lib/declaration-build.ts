/**
 * The shapes that declarations and modules have while they are being built.
 *
 * The extractors create a plain object and set its fields one at a time, so `DeclarationJsonBuild`
 * and `MemberJsonBuild` are looser than the output's types: every field but `kind` is optional, and
 * nothing says which kinds have which fields. The schemas check that when `parseModuleJson` makes
 * the final `ModuleJson`, and reject a field that the kind doesn't have.
 *
 * What a field means is documented on its namesake in the output.
 *
 * @see `types.ts` for the output's schemas
 *
 * @module
 */

import type {
	DeclarationKind,
	DeclarationModifier,
	GenericParamJsonInput,
	ReturnPredicateJsonInput,
	ThrowsJsonInput,
	MemberKind,
	ParameterJsonInput,
	OverloadJsonInput,
	ComponentCssPropertyJsonInput,
	ComponentPropJsonInput,
	Reactivity,
	ReExportJsonInput,
	ExternalReExportJsonInput,
	TypeJson
} from './types.ts';
import type { TsdocParsedComment } from './tsdoc.ts';

/** A member being built, which becomes a `MemberJson`. */
export interface MemberJsonBuild {
	name?: string;
	kind: MemberKind;
	docComment?: string;
	typeSignature?: string;
	modifiers?: Array<DeclarationModifier>;
	sourceLine?: number;
	genericParams?: Array<GenericParamJsonInput>;
	parameters?: Array<ParameterJsonInput>;
	returnType?: string;
	returnTypeInfo?: TypeJson;
	returnPredicate?: ReturnPredicateJsonInput;
	thisType?: string;
	thisTypeInfo?: TypeJson;
	returnDescription?: string;
	overloads?: Array<OverloadJsonInput>;
	examples?: Array<string>;
	deprecatedMessage?: string;
	internalMessage?: string;
	seeAlso?: Array<string>;
	throws?: Array<ThrowsJsonInput>;
	since?: string;
	mutates?: Record<string, string>;
	reactivity?: Reactivity;
	partial?: boolean;
	optional?: boolean;
	property?: boolean;
	defaultValue?: string;
	typeInfo?: TypeJson;
}

/** A declaration being built, which becomes a `DeclarationJson`. */
export interface DeclarationJsonBuild {
	name?: string;
	kind: DeclarationKind;
	docComment?: string;
	typeSignature?: string;
	modifiers?: Array<DeclarationModifier>;
	sourceLine?: number;
	parameters?: Array<ParameterJsonInput>;
	returnType?: string;
	returnTypeInfo?: TypeJson;
	returnPredicate?: ReturnPredicateJsonInput;
	thisType?: string;
	thisTypeInfo?: TypeJson;
	returnDescription?: string;
	genericParams?: Array<GenericParamJsonInput>;
	overloads?: Array<OverloadJsonInput>;
	examples?: Array<string>;
	deprecatedMessage?: string;
	internalMessage?: string;
	seeAlso?: Array<string>;
	throws?: Array<ThrowsJsonInput>;
	since?: string;
	mutates?: Record<string, string>;
	extends?: Array<string>;
	extendsInfo?: Array<TypeJson>;
	externalTypes?: Array<string>;
	implements?: Array<string>;
	implementsInfo?: Array<TypeJson>;
	members?: Array<MemberJsonBuild>;
	props?: Array<ComponentPropJsonInput>;
	acceptsChildren?: boolean;
	cssCustomProperties?: Array<ComponentCssPropertyJsonInput>;
	lang?: 'js';
	alsoExportedFrom?: Array<string>;
	aliasOf?: { module: string; name: string };
	reactivity?: Reactivity;
	partial?: boolean;
	module?: string;
	defaultValue?: string;
	mergedValue?: boolean;
	typeInfo?: TypeJson;
}

/** One analyzed export. */
export interface DeclarationAnalysis {
	declaration: DeclarationJsonBuild;
	/** Whether the declaration is marked `@nodocs`, which leaves it out of the output. */
	nodocs: boolean;
}

/** What a module's exports were analyzed as, before the output sorts and filters them. */
export interface ModuleExportsAnalysis {
	/**
	 * The parsed module comment, whose fields `toModuleDocFields` picks out for `ModuleJson`.
	 * `analyzeExports` leaves it `undefined` for a svelte2tsx virtual file, since
	 * `analyzeSvelteModule` reads it from the original source.
	 */
	moduleDoc?: TsdocParsedComment;
	/** The declarations, the `@nodocs` ones included. */
	declarations: Array<DeclarationAnalysis>;
	/**
	 * The same-name re-exports, which become `ModuleJson.reExports`. They are unsorted, and two can
	 * be the same: `export {default, X} from './X.svelte'` gives `X` twice, once for the component.
	 */
	reExports: Array<ReExportJsonInput>;
	/** The `ModuleJson.path` of each module re-exported whole. */
	starExports: Array<string>;
	/** The re-exports straight from a package, unsorted. */
	externalReExports: Array<ExternalReExportJsonInput>;
	/** The specifier of each package re-exported whole, as written. */
	externalStarExports: Array<string>;
}

/** An analyzed module, the same for a TypeScript file and a Svelte one. */
export interface ModuleAnalysis extends ModuleExportsAnalysis {
	/** The `ModuleJson.path`. */
	path: string;
	/** The `ModuleJson.path` of each module that this one imports. */
	dependencies: Array<string>;
	/** The `ModuleJson.path` of each module that imports this one. */
	dependents: Array<string>;
}
