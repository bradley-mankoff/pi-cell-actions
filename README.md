Maintained by bradley-mankoff; written by EJX537 (https://github.com/EJX537/pi-cell-actions, MIT, archived).

# pi cell actions

A dump of one extension from my personal [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)
extensions. It makes the fullscreen chat feel less read-only: copies come from the source text, tables
select like a spreadsheet, and every message gets a small action menu.

It's free to use as is, or to clone and change. It isn't a maintained package, so I don't plan to take
issues or keep it working across pi releases.

## What it does

**Copy from source text.** pi normally copies the rows it drew, so wrapped lines turn into newlines and
gutters come along. With this extension, a selection copies the text each block came from.

| Selection over | Copies |
| --- | --- |
| A wrapped paragraph | One line, with no wrap newlines |
| A code block | The code without line numbers or the language label, with wrapped lines whole and tabs restored |
| Bars, margins, padding | Nothing: they stay out of both the highlight and the copy |

**Spreadsheet-style table selection.**

| Gesture | Selects | Copies |
| --- | --- | --- |
| Drag inside one cell | Text in that cell | The cell's text, with words broken by a wrap rejoined |
| Drag out of the cell | A rectangle of whole cells, following the pointer | TSV |
| Double-click | One cell | The cell's text |
| Triple-click | One row | The row as TSV |

**Action menu.** Hover a message, code block, table or tool call, and a `⋯` button appears at its top
right. Click it for actions: copy, copy a table as Markdown, TSV or CSV, copy a tool call's input or
output, and run a shell code block. Arrow keys, Enter and Esc work in the menu.

## Warning

This extension patches **private internals** of pi's TUI, such as the selection methods on
`TuiAltScreen`. I wrote it against pi 1.8.0, and any later pi release may break it. The patch layer
checks the private fields it reads and throws when they look wrong, so a mismatch fails loudly.

The run action runs a code block in your login shell, outside any sandbox.

## Try it

Clone the repo, then load the entry file:

```sh
pi -e ./cell-actions/index.ts
```

The selection features need pi's fullscreen mode.

Settings go under `cellActions` in pi's `settings.json`, globally or per project:

```json
{ "cellActions": { "copyMarkdown": "rendered" } }
```

`copyMarkdown` sets what a Markdown selection copies. The default, `rendered`, copies the text as
drawn, without Markdown syntax. `source` copies the raw Markdown, and whole table rows as Markdown rows.

## Layout

| Path | What it is |
| --- | --- |
| `cell-actions/index.ts` | Entry point: the hover button and action menus |
| `cell-actions/selection-source.ts` | Maps a selection to the components that drew it and asks each one for its source text |
| `cell-actions/table-selection.ts` | In-cell drags, cell rectangles, and double- and triple-click in tables |
| `cell-actions/markdown-source.ts`, `source-text.ts` | Source text for Markdown, and the row-to-source mapping |
| `cell-actions/code-blocks.ts`, `tables.ts`, `fences.ts` | Code block and table rendering |
| `cell-actions/run.ts` | Runs shell code blocks |
| `lib/pi-patcher/` | Layered, reload-safe patches on pi internals |
| `lib/custom-tui/` | The chip, action strip and cell chrome helpers it uses |

The files are copied as they are from my larger extensions tree. The only change is that imports of the
two shared packages now point at `lib/`. The tests stay behind, because they need that tree's harness.

## License

[MIT](LICENSE)
