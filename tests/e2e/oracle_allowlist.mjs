// Known divergences between Gecko (GetComputedRole/GetComputedLabel) and our role/name, read by oracle.mjs.
// An entry matches a divergence when every key it names (field, page, tag, sel, gecko, ours) is equal; values are
// whitespace-collapsed, and our "img" is compared as Gecko's "image". Seeded 2026-12-09 from FireDragon 13.14 (Gecko 161)
// against vendored Playwright roleUtils v1.65.2 on the oracle corpus; every entry needs a reason.
export const ALLOW = [
  { field: 'role', tag: 'label', gecko: '', ours: 'generic', reason: 'Gecko exposes <label> with its internal LABEL role, which has no ARIA token; HTML-AAM gives label no role' },
  { field: 'name', tag: 'label', ours: '', reason: 'Gecko names <label> from its content; an element without an ARIA role gets no AccName name' },
  { field: 'role', tag: 'legend', gecko: '', ours: 'generic', reason: 'Gecko internal LABEL role for <legend>, no ARIA token; HTML-AAM gives legend no role' },
  { field: 'name', tag: 'legend', ours: '', reason: 'Gecko names <legend> from its content; AccName names the fieldset with it instead' },
  { field: 'role', tag: 'summary', gecko: '', reason: 'Gecko internal SUMMARY role has no ARIA token; HTML-AAM has no role for summary' },
  { field: 'role', tag: 'iframe', gecko: '', reason: 'Gecko internal frame role has no ARIA token; read_page prints frames as "iframe" lines (AX-TREE.md §3.1)' },
  { field: 'role', tag: 'input', gecko: '', ours: 'textbox', reason: 'Gecko PASSWORD_TEXT role has no ARIA token; HTML-AAM maps input type=password to textbox' },
  { field: 'role', tag: 'tbody', gecko: 'none', ours: 'rowgroup', reason: 'Gecko does not expose an implicit tbody; HTML-AAM maps it to rowgroup (shape collapses it)' },
  { field: 'name', tag: 'tr', gecko: '', reason: 'AccName 1.2 allows name from content for row; Gecko leaves table rows unnamed' },
  { field: 'name', tag: 'li', ours: '', reason: 'Gecko names list items from content including the list marker ("• Item"); ARIA listitem takes no name from content' },
  { field: 'role', page: 'm2/roles.html', tag: 'span', gecko: 'none', ours: 'generic', reason: 'Gecko drops the generic of a span re-shown inside a visibility:hidden parent' },
  { field: 'role', page: 'm2/shadow.html', tag: 'span', gecko: 'none', ours: 'generic', reason: 'Gecko drops the generic of a span slotted into a closed shadow root' },
  { field: 'name', page: 'm2/leak.html', tag: 'td', ours: '', reason: 'Gecko keeps only type=password values out of names; read_page also keeps one-time-code and card values out (AX-TREE.md §3.6)' },
  { field: 'name', page: 'm2/leak.html', tag: 'input', gecko: 'Expires 1131-secret', ours: 'Expires', reason: 'a cc-exp select embedded in aria-labelledby contributes nothing in read_page (AX-TREE.md §3.6); Gecko reads its selected option' },
  { field: 'role', page: 'm2/modal.html', tag: 'div', gecko: 'none', ours: 'generic', reason: 'Gecko drops a generic whose only child aria-owns moved elsewhere' },
  { field: 'role', page: 'm2/prune.html', tag: 'div', gecko: 'none', ours: 'generic', reason: 'Gecko drops a generic whose only child aria-owns moved elsewhere' },
  { field: 'role', page: 'spikes/trusted-and-oracle/ax.html', tag: 'img', gecko: 'generic', ours: 'image', reason: 'S9: Gecko demotes a broken <img alt> to generic and keeps the alt as label' },
];
