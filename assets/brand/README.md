# Gillie brand

The mark is a G drawn as one trail that stops just short of a dot, the waymark. The gap is the point: the agent walks up to a site and waits there until the owner says yes.

## Files

| File | Use |
|---|---|
| `mark.svg` | Symbol on light backgrounds: ink trail, Loch dot |
| `mark-dark.svg` | Symbol on dark backgrounds: paper trail, Loch Light dot |
| `mark-tile.svg` | App tile (ink square, paper trail, Loch Light dot), 32 px and up; same art as `extension/icons/icon.svg` |
| `logo.svg`, `logo-dark.svg` | Horizontal lockup, tile plus wordmark, for light / dark backgrounds |
| `wordmark.svg`, `wordmark-dark.svg` | "Gillie" alone, drawn as stroked paths (no font) |
| `social-preview.png` | 1280x640 repository / link preview |
| `../../extension/icons/toolbar-on-light.svg`, `toolbar-on-dark.svg` | 16-grid toolbar glyph, one colour, for light / dark toolbars |

Below 32 px use the toolbar glyph, never the tile or the large mark: the glyph is drawn on a 16 px grid with 2 px strokes on whole-pixel centrelines, so it stays sharp.

## Palette

| Name | Hex | Use | Contrast |
|---|---|---|---|
| Loch | `#2f7f9a` | Accent on light surfaces: links, primary buttons (white text), the waymark dot | 4.54 on white, 4.32 on `#f9f9fb`; white on Loch 4.54 |
| Loch Light | `#5fb8d3` | Accent on dark surfaces | 7.55 on `#1c1b22`, 6.27 on `#2b2a33` |
| Ink | `#1c1b22` | Text and marks on light, tile background | 17.08 on white |
| Paper | `#fbfbfe` | Text and marks on dark | 16.54 on `#1c1b22`, 13.72 on `#2b2a33` |

The accent appears only in the dot: the waymark in the mark and the i-dots in the wordmark. Everything else is Ink or Paper. Loch passes 3:1 on both light and dark, so a Loch-only glyph (`icon-16.png`) works on either; for text on dark use Loch Light.

## Clear space and size

- Clear space: at least a quarter of the tile height (or of the symbol height when there is no tile) on every side, measured from the artwork, not the SVG box.
- Minimum sizes: toolbar glyph 16 px, tile 32 px, lockup 120 px wide.

## Do

- Use `logo-dark.svg` / `mark-dark.svg` on dark backgrounds; the light versions vanish there.
- Keep the gap between the trail and the dot; it is the idea.
- Use the tile where a square container is expected (add-on listing, avatars).

## Don't

- Don't join the dot to the trail, close the gap, or move the dot to the centre of the counter.
- Don't recolour the trail in the accent, add gradients, shadows or outlines, or put the mark on a busy photo.
- Don't set "Gillie" in a font; use the wordmark files.
- Don't scale the large mark down for the toolbar; use the toolbar glyph.

The design is original work and is MIT-licensed with the rest of the project.
