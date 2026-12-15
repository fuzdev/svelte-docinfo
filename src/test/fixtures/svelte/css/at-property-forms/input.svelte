<div class="a"></div>

<style>
	@property --a {
		inherits: false;
	}
	@property --b {
	}
	@media (min-width: 1px) {
		@property --c {
			syntax: '<color>';
		}
	}
	.a {
		@property --d {
			syntax: '*';
		}
		color: var(--a, red) var(--b) var(--c);
		margin: var(--d, 1px);
	}
</style>
