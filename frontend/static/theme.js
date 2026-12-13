// Light or dark, the visitor's choice, remembered in this browser. Loaded in
// <head> WITHOUT defer (app.html), so the choice applies before the page is
// drawn: a dark page never flashes white.
// Choices: "system" (the default: follows the device), "light", "dark".
// Sets data-theme on <html> ("light" or "dark"; none for "system"), which
// app.css reads. The sidebar's Theme button and Settings → UI change it
// through window.LedgerTheme (src/lib/theme.svelte.ts); every open Ledger
// tab and pane follows.
(() => {
	if (window.LedgerTheme) return;
	const KEY = 'ledger.theme';
	const ORDER = ['system', 'light', 'dark'];
	const read = () => {
		try {
			const v = localStorage.getItem(KEY);
			return ORDER.includes(v) ? v : 'system';
		} catch {
			return 'system';
		}
	};
	const apply = (choice) => {
		if (choice === 'system') document.documentElement.removeAttribute('data-theme');
		else document.documentElement.setAttribute('data-theme', choice);
		dispatchEvent(new CustomEvent('ledger-theme', { detail: choice }));
	};
	const choose = (choice) => {
		if (!ORDER.includes(choice)) choice = 'system';
		try {
			if (choice === 'system') localStorage.removeItem(KEY);
			else localStorage.setItem(KEY, choice);
		} catch {}
		apply(choice);
	};
	window.LedgerTheme = { ORDER, read, choose };
	apply(read());
	// Another tab or pane changed it.
	addEventListener('storage', (e) => {
		if (e.key === KEY || e.key === null) apply(read());
	});
})();
