// The visitor's light/dark choice, kept by /theme.js (loaded in <head> so it
// applies before the page is drawn) and remembered in this browser.
export type Theme = 'system' | 'light' | 'dark';

export const THEME_ORDER: Theme[] = ['system', 'light', 'dark'];
export const THEME_NAMES: Record<Theme, string> = { system: 'System', light: 'Light', dark: 'Dark' };
export const THEME_ICONS: Record<Theme, string> = {
	system: 'M12 4a8 8 0 1 0 0 16a8 8 0 1 0 0-16zM12 4v16',
	light: 'M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
	dark: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z'
};

type Api = { read(): Theme; choose(t: Theme): void };
const api = (): Api | undefined => (globalThis as unknown as { LedgerTheme?: Api }).LedgerTheme;

class ThemeChoice {
	current = $state<Theme>(api()?.read() ?? 'system');
	constructor() {
		if (typeof addEventListener === 'function')
			addEventListener('ledger-theme', (e) => (this.current = (e as CustomEvent<Theme>).detail));
	}
	set(t: Theme) {
		api()?.choose(t);
		this.current = t;
	}
	/** System → Light → Dark → System. */
	next() {
		this.set(THEME_ORDER[(THEME_ORDER.indexOf(this.current) + 1) % THEME_ORDER.length]!);
	}
	get following(): Theme {
		return THEME_ORDER[(THEME_ORDER.indexOf(this.current) + 1) % THEME_ORDER.length]!;
	}
}

export const theme = new ThemeChoice();
