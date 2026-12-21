// Frame-busting: GitHub Pages cannot set response headers, and a CSP
// <meta> tag cannot enforce frame-ancestors (browsers ignore that
// directive from a meta tag), so this script is the real clickjacking
// protection — it breaks the page out of any frame. It is loaded as an
// external file (script-src 'self') instead of inline, so the page's own
// Content-Security-Policy does not block it.
if (window.top !== window.self) { window.top.location = window.self.location; }
