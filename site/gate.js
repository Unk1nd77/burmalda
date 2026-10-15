// The slot-machine gate shows on every visit (its pull also unlocks sound); ?intro=0 skips it.
// A file, not an inline script, so the page's CSP can forbid inline scripts.
if (!/[?&]intro=0\b/.test(location.search)) document.documentElement.classList.add('gated');
