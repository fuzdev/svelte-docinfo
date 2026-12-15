<script lang="ts">
	import Code from '@fuzdev/fuz_code/Code.svelte';
	import TomeContent from '@fuzdev/fuz_ui/TomeContent.svelte';
	import TomeSection from '@fuzdev/fuz_ui/TomeSection.svelte';
	import TomeSectionHeader from '@fuzdev/fuz_ui/TomeSectionHeader.svelte';
	import DeclarationLink from '@fuzdev/fuz_ui/DeclarationLink.svelte';
	import TomeLink from '@fuzdev/fuz_ui/TomeLink.svelte';
	import { tome_get_by_slug } from '@fuzdev/fuz_ui/tome.ts';

	const LIBRARY_ITEM_NAME = 'component-styling';

	const tome = tome_get_by_slug(LIBRARY_ITEM_NAME);
</script>

<svelte:head>
	<title>component styling - svelte-docinfo</title>
</svelte:head>

<TomeContent {tome}>
	<section>
		<p>
			A component's <code>cssCustomProperties</code> lists every CSS custom property its styles read
			through <code>var()</code>, one <DeclarationLink name="ComponentCssPropertyJson" /> per name.
			A few are styling hooks, the properties a consumer sets to style the component; most are
			design tokens, and some are the component's own plumbing. The output keeps them all, with the
			facts that tell them apart, and a <code>@cssprop</code> tag in the doc comment says which are
			hooks on the author's word.
		</p>
	</section>

	<TomeSection>
		<TomeSectionHeader text="Example" />
		<Code
			lang="svelte"
			content={`<!--
@component
A card.

@cssprop {<length>} [--card_width=20rem] - the card's width
@cssprop --card_padding - the inner padding
-->
<div class="card"></div>

<style>
	@property --card_padding {
		syntax: '<length>';
		inherits: true;
		initial-value: 1rem;
	}
	.card {
		width: var(--card_width, 20rem);
		padding: var(--card_padding);
		background: var(--card_bg, var(--shade_10));
		border-radius: var(--border_radius, 4px);
		color: var(--text_color);
		--card_gap: 0.5rem;
		gap: var(--card_gap);
	}
</style>`}
		/>
		<p>Its <code>cssCustomProperties</code>, with <code>false</code> flags left out:</p>
		<Code
			lang="json"
			content={`[
  {
    "name": "--card_width",
    "description": "the card's width",
    "syntax": "<length>",
    "fallback": "20rem",
    "default": "20rem",
    "sourceLine": 17,
    "documented": true
  },
  {
    "name": "--card_padding",
    "description": "the inner padding",
    "syntax": "<length>",
    "fallback": "1rem",
    "sourceLine": 18,
    "documented": true,
    "registered": true
  },
  {"name": "--card_bg", "fallback": "var(--shade_10)", "sourceLine": 19},
  {"name": "--shade_10", "sourceLine": 19, "nestedInFallback": true},
  {"name": "--border_radius", "fallback": "4px", "sourceLine": 20},
  {"name": "--text_color", "sourceLine": 21},
  {"name": "--card_gap", "sourceLine": 23, "setLocally": true}
]`}
		/>
		<ul>
			<li>
				<code>--card_width</code>: tagged, so <code>documented</code>. The tag gives
				<code>description</code>, <code>syntax</code>, and <code>default</code>; the read gives
				<code>fallback</code> and <code>sourceLine</code>.
			</li>
			<li>
				<code>--card_padding</code>: tagged and read bare. The <code>@property</code> rule makes it
				<code>registered</code> and supplies <code>syntax</code>, and its <code>initial-value</code>
				becomes <code>fallback</code>.
			</li>
			<li>
				<code>--card_bg</code>: untagged, read with a fallback. A likely hook.
			</li>
			<li>
				<code>--shade_10</code>: read only inside <code>--card_bg</code>'s fallback, so
				<code>nestedInFallback</code>. The token the hook defaults to.
			</li>
			<li>
				<code>--border_radius</code>: a global token, but read with a fallback, so it looks like a
				hook too (see <a href="#Finding-the-styling-hooks">below</a>).
			</li>
			<li><code>--text_color</code>: read bare. A token the component consumes.</li>
			<li>
				<code>--card_gap</code>: the component sets it itself, so <code>setLocally</code>. Its own
				plumbing.
			</li>
		</ul>
		<p>
			Documented entries come first, in tag order, then the rest in the order of their reads. The
			<TomeLink slug="output-format" hash="ComponentCssPropertyJson">output format</TomeLink>
			describes each field.
		</p>
	</TomeSection>

	<TomeSection>
		<TomeSectionHeader text="Finding the styling hooks" />
		<p>
			There's deliberately no option to filter at analysis; a consumer picks what it shows.
			<DeclarationLink name="groupCssCustomProperties" /> splits the list three ways, each entry in
			exactly one group, in list order:
		</p>
		<Code
			lang="ts"
			content={`import {groupCssCustomProperties} from 'svelte-docinfo';

const {hooks, local, reads} = groupCssCustomProperties(declaration.cssCustomProperties);`}
		/>
		<ul>
			<li>
				<code>hooks</code>, the styling API: every documented entry, plus each undocumented one that
				has a <code>fallback</code> or is <code>registered</code>, isn't set by the component, isn't
				<code>notInherited</code>, and is read outside another read's fallback. That's
				<DeclarationLink name="isLikelyStylingHook" />, for filtering one entry at a time.
			</li>
			<li>
				<code>local</code>: the undocumented entries the component sets itself, its plumbing or a
				hook only a value on the same element overrides
			</li>
			<li><code>reads</code>: the rest, mostly design tokens</li>
		</ul>
		<p>
			A fallback is the sign of a hook because it's the pattern
			<a href="https://svelte.dev/docs/svelte/custom-properties">Svelte's docs</a> give
			(<Code lang="css" inline content="var(--track-color, #aaa)" />). But it's a reading, not a
			fact: a global token read with a fallback, like <code>--border_radius</code> above, passes,
			and a real hook read bare, or set by the component from a prop, fails. In your own components,
			drop the fallback when the token always exists, and tag the real hooks. When a component's
			hooks mix documented and undocumented entries, a docs page can mark the undocumented ones as
			inferred.
		</p>
		<p>
			The <code>reads</code> say which design tokens a component consumes, which suits an index of
			where each token is used. An entry maps onto a Custom Elements Manifest
			<code>cssProperties</code> entry field for field (<code>name</code>, <code>description</code>,
			<code>syntax</code>, <code>default</code>); the other fields have no manifest counterpart, and
			a manifest lists only the hooks.
		</p>
	</TomeSection>

	<TomeSection>
		<TomeSectionHeader text="@cssprop" />
		<p>
			<code>@cssprop</code> (or <code>@cssproperty</code>) in the component's doc comment documents
			a property, in the
			<a href="https://custom-elements-manifest.open-wc.org/">Custom Elements Manifest</a> form:
		</p>
		<Code lang={null} content={`@cssprop {<syntax>} [--name=default] - description`} />
		<table>
			<thead>
				<tr>
					<th class="white-space:nowrap">Part</th>
					<th>Field</th>
				</tr>
			</thead>
			<tbody>
				<tr>
					<td><code>{'{<syntax>}'}</code></td>
					<td>
						<code>syntax</code>, verbatim and unvalidated (<code>&lt;color&gt;</code>,
						<code>&lt;length&gt; | auto</code>). Optional; without it, an <code>@property</code>
						rule's syntax fills in.
					</td>
				</tr>
				<tr>
					<td><code>--name</code></td>
					<td>
						<code>name</code>, <code>--</code> included. The brackets are optional without a
						default.
					</td>
				</tr>
				<tr>
					<td><code>=default</code></td>
					<td>
						<code>default</code>, verbatim and trimmed; nested brackets and quoted strings are fine
						(<code>[--a=var(--b, 1px)]</code>). Optional.
					</td>
				</tr>
				<tr>
					<td><code>- description</code></td>
					<td>
						<code>description</code>, raw like <code>docComment</code>, continuation lines included,
						inline <code>{'{@link}'}</code> kept for the renderer. The dash is optional.
					</td>
				</tr>
			</tbody>
		</table>
		<p>
			A tagged property is always listed, <Code lang="ts" inline content="documented: true" />. Tag
			a hook to describe it, or to mark one the facts alone wouldn't suggest, like a bare read
			(<Code lang="css" inline content="width: var(--card_width)" />). A tagged name the component
			reads merges with its read, which supplies <code>sourceLine</code>, <code>fallback</code>,
			<code>setLocally</code>, and <code>nestedInFallback</code>; one it never reads stays at the
			tag's line and warns <code>unknown_cssprop</code>.
		</p>
		<p>
			<code>default</code> is the author's claim and <code>fallback</code> the style's fact, kept
			side by side; a renderer wanting one value takes <code>default ?? fallback</code>. When they
			differ (as text, whitespace runs collapsed), <code>cssprop_default_mismatch</code> warns,
			usually because the style changed and the tag didn't. Nothing evaluates CSS, so
			<code>red</code> against <code>#f00</code> warns too: write the default as the style does, or
			omit it and let <code>fallback</code> speak.
		</p>
		<p>
			Tags come from the one comment that documents the component: the JSDoc at or above
			<code>$props()</code> when it has prose or a tag (a bare <code>@type</code> doesn't count),
			else the HTML <code>@component</code> comment. When both have content, even a JSDoc of tags
			alone, <code>duplicate_comment</code> warns and the HTML comment is ignored, tags included, so
			keep the tags beside the component's prose. Legacy
			<Code lang="ts" inline content="export let" /> components read only the HTML comment. On a
			prop, a member, or any other declaration, the tag documents nothing (see
			<TomeLink slug="tags" hash="cssprop" />).
		</p>
	</TomeSection>

	<TomeSection>
		<TomeSectionHeader text="Reads" />
		<p>Every <code>var()</code> read of a custom property counts, in:</p>
		<ul>
			<li>
				the component's top-level <Code lang="svelte" inline content={'<' + 'style>'} />, at any
				depth: nested rules, <code>@media</code>/<code>@container</code>/<code>@supports</code>
				blocks, keyframes, <code>:global</code>
			</li>
			<li>
				the static text of <code>style</code> attributes and <code>style:</code> directives on
				elements, <code>&lt;svelte:element&gt;</code> included; in a partly dynamic attribute, its
				static parts (<code>style="width: var(--a, 1px); --b: {'{b}'}"</code> reads
				<code>--a</code>)
			</li>
			<li>
				the static text of a child component's <code>style</code> and <code>--a</code> attributes
				(<Code lang="svelte" inline content={'<Child --a="var(--b, 1px)" />'} /> reads
				<code>--b</code>)
			</li>
		</ul>
		<p>Names are case-sensitive, as in CSS. Per name:</p>
		<ul>
			<li>
				<code>fallback</code> is the verbatim text after the comma, trimmed, comments and line
				breaks included: empty for <Code lang="css" inline content="var(--a,)" />, absent when every
				read is bare (<Code lang="css" inline content="var(--a)" />) and no <code>@property</code>
				rule gives an initial value.
			</li>
			<li>
				<code>nestedInFallback</code> is true when every read sits inside another read's fallback
				(<Code lang="css" inline content="var(--a, var(--b))" /> reads <code>--b</code> nested).
				It's about <code>var()</code> nesting, not CSS rule nesting.
			</li>
			<li>
				<code>setLocally</code> is true when the component sets the name itself, so its own value
				usually shadows a consumer's: a <Code lang="css" inline content="--a: …" /> declaration in
				its style, a <code>style:--a</code> directive, or <Code lang="css" inline content="--a:" />
				in an element's <code>style</code> attribute, whatever the value. A <code>--a</code> or
				<code>style</code> attribute on a child component styles the child, so it sets nothing here.
				The flag is per name: where the property is set, and to what, isn't recorded.
			</li>
		</ul>
		<p>
			When a name is read several times, a read outside any fallback counts before a nested one:
			<code>sourceLine</code> is the first outermost read's line, else the first nested read's, and
			<code>fallback</code> comes from the first outermost read that has one, else the first nested
			one.
		</p>
	</TomeSection>

	<TomeSection>
		<TomeSectionHeader text="@property" />
		<p>
			An <code>@property</code> rule in the component's style registers a custom property with the
			browser, so its reads are <code>registered</code>. Registering is the author's choice to give
			a property a type or a value, which makes it a likely hook even when every read is bare. The
			<code>syntax</code> descriptor becomes <code>syntax</code>, quotes stripped, and
			<code>initial-value</code> becomes <code>fallback</code>, over any <code>var()</code>
			fallback, since a property with an initial value is never unset. Of several rules for one
			name, the last wins, as in CSS. A registered name nothing reads isn't listed.
		</p>
		<p>
			With <Code lang="css" inline content="inherits: false" />, a consumer's value set on the
			component or an ancestor never reaches the elements that read it, so the entry is
			<code>notInherited</code> and isn't a likely hook. Register hooks with the default,
			<Code lang="css" inline content="inherits: true" />.
		</p>
		<p>
			Rules are read as the
			<a href="https://drafts.css-houdini.org/css-properties-values-api-1/">editor's draft</a> reads
			them: every descriptor is optional (<code>inherits</code> defaults to <code>true</code>), one
			rule can register several names
			(<Code lang="css" inline content={'@property --a, --b { … }'} />), and the short form
			<Code lang="css" inline content="@property --a <length>: 0px;" /> gives a syntax and an
			initial value. A rule counts at the top level and in <code>@media</code>,
			<code>@supports</code>, <code>@container</code>, <code>@layer</code>, <code>@scope</code>, and
			<code>@starting-style</code> blocks, not inside a style rule, <code>@keyframes</code>, or a
			descriptor block like <code>@font-face</code>. One in <code>@media</code> or
			<code>@supports</code> counts whatever the condition, though the browser applies it only while
			the condition holds. Descriptor values are taken as written, never checked against the syntax.
			Svelte doesn't scope <code>@property</code>, so a registration applies to the whole page.
		</p>
		<p>
			Browsers may still follow the
			<a href="https://www.w3.org/TR/css-properties-values-api-1/">published Level 1</a> (the
			Working Draft of 26 March 2024), which ignores a rule missing <code>syntax</code> or
			<code>inherits</code>, or missing <code>initial-value</code> under any syntax but
			<code>*</code>, and has no multi-name or short form and no unquoted <code>syntax</code>.
			There, a <code>registered</code> entry may register nothing.
		</p>
	</TomeSection>

	<TomeSection>
		<TomeSectionHeader text="Warnings" />
		<p>
			All are warnings with a line, and none removes a listed property; only a malformed or repeated
			tag is itself dropped. Field details are in <TomeLink slug="diagnostics" />.
		</p>
		<table>
			<thead>
				<tr>
					<th class="white-space:nowrap">kind</th>
					<th>When</th>
				</tr>
			</thead>
			<tbody>
				<tr>
					<td><code>unknown_cssprop</code></td>
					<td>
						a tag names a property the component never reads: a typo, a stale tag, or one it leaves
						to a child (reads aren't resolved across components)
					</td>
				</tr>
				<tr>
					<td><code>cssprop_default_mismatch</code></td>
					<td>a tag's <code>default</code> differs from the style's <code>fallback</code></td>
				</tr>
				<tr>
					<td><code>malformed_tag</code></td>
					<td>
						a tag names no <code>--</code> property (<code>@cssprop card_width</code>, an unclosed
						brace or bracket, an empty tag); it's dropped
					</td>
				</tr>
				<tr>
					<td><code>duplicate_tag</code></td>
					<td>a tag repeats a name an earlier tag documents; the first wins</td>
				</tr>
				<tr>
					<td><code>css_lang_unsupported</code></td>
					<td>
						the <Code lang="svelte" inline content={'<' + 'style>'} /> names another language
						(<code>lang="scss"</code>, <code>type="text/postcss"</code>)
					</td>
				</tr>
				<tr>
					<td><code>css_parse_failed</code></td>
					<td>
						Svelte's parser rejects the component: malformed CSS, two top-level styles, or markup
						its loose parsing can't absorb
					</td>
				</tr>
			</tbody>
		</table>
		<p>
			After <code>css_lang_unsupported</code> or <code>css_parse_failed</code> nothing is read, the
			markup's reads included: the list holds only the tagged properties, unchecked, with no
			<code>fallback</code>.
		</p>
	</TomeSection>

	<TomeSection>
		<TomeSectionHeader text="What isn't read" />
		<ul>
			<li>
				a registration in another component: an <code>@property</code> rule applies to the whole
				page, but only the component holding it marks its reads <code>registered</code>
			</li>
			<li>
				a read in a dynamic expression: <code>style={'{…}'}</code>,
				<code>style:color={'{…}'}</code>, or an expression inside a <code>style</code> attribute
				(<code>style="color: {"{c ? 'var(--a)' : ''}"}"</code>)
			</li>
			<li>
				a read in a <Code lang="svelte" inline content={'<svelte:head>'} /> style, or any
				<Code lang="svelte" inline content={'<' + 'style>'} /> nested in markup
			</li>
			<li>
				a set from script (<code>style.setProperty</code>), in a <code>style={'{…}'}</code> value,
				or through an expression name (<code>style="{'{name}'}: 1"</code>): <code>setLocally</code>
				stays false
			</li>
			<li>a name the component sets and never reads, such as one it sets for its children</li>
			<li>
				a read in another component: a wrapper documenting a property its child reads through
				inheritance warns <code>unknown_cssprop</code>
			</li>
		</ul>
	</TomeSection>
</TomeContent>
