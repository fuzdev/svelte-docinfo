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
			Each component lists every CSS custom property its styles read through <code>var()</code> in
			<code>cssCustomProperties</code>, as <DeclarationLink name="ComponentCssPropertyJson" />
			entries. Some are styling hooks, the properties a consumer sets to style the component; most
			are design tokens, and a few are the component's own plumbing. Each entry carries the facts
			that tell them apart: whether a read gives a fallback, whether an <code>@property</code> rule
			registers the name, whether the component sets it itself, and whether it's read only inside
			another read's fallback. You say which properties are hooks with a <code>@cssprop</code> tag
			in the doc comment.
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
		<p>The component's <code>cssCustomProperties</code>:</p>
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
    "documented": true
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
				<code>--card_width</code> is read with a fallback and tagged: the tag gives
				<code>description</code>, <code>syntax</code>, and <code>default</code>; the read gives
				<code>fallback</code> and <code>sourceLine</code>.
			</li>
			<li>
				<code>--card_padding</code> is read bare and tagged, and its <code>@property</code> rule
				registers it: the rule supplies <code>syntax</code>, and its <code>initial-value</code>
				becomes <code>fallback</code>.
			</li>
			<li>
				<code>--card_bg</code> is read with a fallback and untagged: by the pattern Svelte's docs
				give, a likely hook.
			</li>
			<li>
				<code>--shade_10</code> is read only inside that fallback, so it's
				<code>nestedInFallback</code>: the token the hook defaults to.
			</li>
			<li>
				<code>--border_radius</code> is a global design token, but it's read with a fallback, so it
				looks like a hook too; see
				<a href="#Finding-the-styling-hooks">finding the styling hooks</a>.
			</li>
			<li>
				<code>--text_color</code> is read bare, with no <code>fallback</code>: a token the component
				consumes.
			</li>
			<li>
				<code>--card_gap</code> is set by the component itself, so it's <code>setLocally</code>: its
				own plumbing.
			</li>
		</ul>
		<p>
			Documented entries come first, in tag order, then the rest in the order of their reads. The
			<TomeLink slug="output-format" hash="ComponentCssPropertyJson">output format</TomeLink>
			describes each field.
		</p>
	</TomeSection>

	<TomeSection>
		<TomeSectionHeader text="Reads" />
		<p>Every <code>var()</code> read of a custom property is found, one entry per name, in:</p>
		<ul>
			<li>
				the component's top-level <Code lang="svelte" inline content={'<' + 'style>'} />, at any
				depth: nested rules, <code>@media</code>/<code>@container</code>/<code>@supports</code>
				blocks, keyframes, <code>:global</code>
			</li>
			<li>
				the static text of the markup's <code>style</code> attributes and <code>style:</code>
				directives on elements
			</li>
			<li>
				the static text of a child component's <code>style</code> and <code>--a</code> attributes
				(<Code lang="svelte" inline content={'<Child --a="var(--b, 1px)" />'} /> reads
				<code>--b</code>)
			</li>
		</ul>
		<p>Names are case-sensitive, as in CSS. These fields say what the style makes of each:</p>
		<ul>
			<li>
				<code>fallback</code> is the verbatim source text after the comma, trimmed, comments and
				line breaks included. It's absent when every read is bare
				(<Code lang="css" inline content="var(--a)" />) and no <code>@property</code> rule gives an
				initial value, and empty for <Code lang="css" inline content="var(--a,)" />. Svelte's docs
				use <Code lang="css" inline content="var(--track-color, #aaa)" /> to expose a styling hook,
				so a fallback is the sign of one.
			</li>
			<li>
				<code>nestedInFallback</code> is true when every read of the name sits inside another read's
				fallback: <Code lang="css" inline content="var(--a, var(--b))" /> reads <code>--b</code>
				nested. It's usually the token a hook defaults to.
			</li>
			<li>
				<code>setLocally</code> is true when the component sets the name itself, so its own value
				usually shadows a consumer's: a <Code lang="css" inline content="--a: …" /> declaration in
				its style, a <code>style:--a</code> directive, or <Code lang="css" inline content="--a:" />
				in an element's <code>style</code> attribute. A <code>--a</code> or <code>style</code>
				attribute on a child component styles the child, so it sets nothing here. The flag is per
				name: where the property is set, and to what, isn't recorded.
			</li>
			<li>
				<code>syntax</code>, on an untagged entry, means an <code>@property</code> rule registers
				the name (below).
			</li>
		</ul>
		<p>
			When a name is read several times, a read that isn't nested counts before one that is:
			<code>sourceLine</code> is the line of the first read outside any fallback, else of the first
			nested one, and <code>fallback</code> comes from the first read outside any fallback that has
			one, else from the first nested read that does.
		</p>
	</TomeSection>

	<TomeSection>
		<TomeSectionHeader text="@property" />
		<p>
			An <code>@property</code> rule in the component's style registers a custom property with the
			browser, which marks a read of it as a likely hook even when every read is bare. The rule's
			<code>syntax</code> descriptor becomes <code>syntax</code>, quotes stripped, and its
			<code>initial-value</code> becomes <code>fallback</code>: a registered property is never
			unset, so the initial value wins over any <code>var()</code> fallback. When several rules name
			one property, the last wins, as in CSS. A registered name nothing reads isn't listed.
		</p>
		<p>
			<code>inherits</code> isn't modeled. With
			<Code lang="css" inline content="inherits: false" />, a consumer's value never reaches the
			component's elements, so the property isn't a hook at all; register hooks with
			<Code lang="css" inline content="inherits: true" />. Svelte doesn't scope
			<code>@property</code> rules, so a registration applies to the whole page.
		</p>
	</TomeSection>

	<TomeSection>
		<TomeSectionHeader text="@cssprop" />
		<p>
			<code>@cssprop</code> in the component's doc comment documents a property, in the
			<a href="https://custom-elements-manifest.open-wc.org/">Custom Elements Manifest</a> form
			(<code>@cssproperty</code> is a synonym):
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
						<code>description</code>, raw like <code>docComment</code>, continuation lines included.
						The dash is optional. Inline <code>{'{@link}'}</code> is kept for the renderer.
					</td>
				</tr>
			</tbody>
		</table>
		<p>
			A tagged property is always listed, with <Code lang="ts" inline content="documented: true" />:
			your word that it's a styling hook. Use a tag to describe a hook, or to mark one the facts
			alone wouldn't suggest, like a bare read
			(<Code lang="css" inline content="width: var(--card_width)" />). A tagged name the component
			reads merges with the read, taking its <code>sourceLine</code>, <code>fallback</code>,
			<code>setLocally</code>, and <code>nestedInFallback</code>. A tagged name it never reads takes
			the tag's line and warns <code>unknown_cssprop</code>.
		</p>
		<p>
			<code>default</code> is the author's claim and <code>fallback</code> the style's fact, kept
			side by side so neither hides the other; a renderer wanting one value takes
			<code>default ?? fallback</code>. When both exist and differ (compared as text, whitespace
			runs collapsed), <code>cssprop_default_mismatch</code> warns; usually the style changed and
			the tag didn't. Nothing evaluates CSS, so <code>red</code> against <code>#f00</code> warns
			too: write the default as the style does, or omit it and let <code>fallback</code> speak.
		</p>
		<p>
			Tags come from the one comment that documents the component: the JSDoc above
			<code>$props()</code> when it has prose or a tag (a bare <code>@type</code> doesn't count),
			else the HTML <code>@component</code> comment. When both have content, even a JSDoc of tags
			alone, <code>duplicate_comment</code> warns and the HTML comment is ignored, prose and tags
			alike, so keep the tags beside the component's prose. Legacy
			<Code lang="ts" inline content="export let" /> components read only the HTML comment. A tag on
			a prop, a member, or anything but a component documents no property (see
			<TomeLink slug="tags" hash="cssprop" />).
		</p>
	</TomeSection>

	<TomeSection>
		<TomeSectionHeader text="Warnings" />
		<p>
			Each warning carries the component's name and a line. None removes a listed property; only a
			malformed or repeated tag is itself dropped. The full list is in
			<TomeLink slug="diagnostics" />.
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
					<td><code>css_lang_unsupported</code>, <code>css_parse_failed</code></td>
					<td>
						the style wasn't read (below); the tags are listed unchecked, with no
						<code>fallback</code>
					</td>
				</tr>
			</tbody>
		</table>
	</TomeSection>

	<TomeSection>
		<TomeSectionHeader text="Finding the styling hooks" />
		<p>
			The output keeps every read, and there's deliberately no option to filter during analysis: a
			consumer picks what it shows. A documented entry is a hook on the author's word. Of the rest,
			the likely hooks are the ones with a <code>fallback</code>, or a <code>syntax</code> from an
			<code>@property</code> rule, that the component doesn't set itself and reads outside another
			fallback:
		</p>
		<Code
			lang="ts"
			content={`!p.setLocally && !p.nestedInFallback && (p.fallback !== undefined || p.syntax !== undefined)`}
		/>
		<p>
			<DeclarationLink name="isLikelyStylingHook" /> applies that test, and passes every documented
			entry too, so it picks a component's styling API in one call:
		</p>
		<Code
			lang="ts"
			content={`import {isLikelyStylingHook} from 'svelte-docinfo';

const hooks = declaration.cssCustomProperties.filter(isLikelyStylingHook);`}
		/>
		<p>
			That's a reading, not a fact. A global design token read with a fallback, like
			<Code lang="css" inline content="var(--border_radius, 4px)" /> in the example, passes it,
			because nothing in the style tells a token from a hook. And a real hook can fail it: one read
			bare, or one the component sets from a prop. In your own components, drop the fallback when
			the token always exists, and tag the real hooks. A common rule for a docs page: show the
			documented entries when a component has any, else the likely hooks:
		</p>
		<Code
			lang="ts"
			content={`const properties = declaration.cssCustomProperties;
const documented = properties.filter((p) => p.documented);
const hooks = documented.length > 0 ? documented : properties.filter(isLikelyStylingHook);`}
		/>
		<p>
			The other entries say which design tokens a component consumes, which suits an index of where
			each token is used.
		</p>
		<p>
			An entry maps onto a Custom Elements Manifest <code>cssProperties</code> entry field for field
			(<code>name</code>, <code>description</code>, <code>syntax</code>, <code>default</code>); the
			other fields have no manifest counterpart, and a manifest lists only the hooks.
		</p>
	</TomeSection>

	<TomeSection>
		<TomeSectionHeader text="What isn't read" />
		<ul>
			<li>
				a <Code lang="svelte" inline content={'<' + 'style lang="scss">'} />, or any language but
				CSS (warns <code>css_lang_unsupported</code>)
			</li>
			<li>
				a component Svelte's parser rejects: malformed CSS, or markup its loose parsing can't absorb
				(warns <code>css_parse_failed</code>)
			</li>
			<li>
				reads inside a dynamic <code>style</code> expression (<code>style="color: {'{c}'}"</code>),
				or in a <Code lang="svelte" inline content={'<svelte:head>'} /> style
			</li>
			<li>
				properties set from script (<code>style.setProperty</code>) or in a dynamic
				<code>style</code> expression: they count as unset, so <code>setLocally</code> stays false
			</li>
			<li>
				properties the component sets and never reads, such as one it sets for its children; where
				and to what a property is set isn't recorded either
			</li>
			<li>
				reads in another component: a wrapper documenting a property its child reads through
				inheritance warns <code>unknown_cssprop</code>
			</li>
		</ul>
	</TomeSection>
</TomeContent>
