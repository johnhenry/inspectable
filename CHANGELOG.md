# Changelog

## Unreleased

- **Own getters are not invoked on built-in kinds either.** `serialize()` called an own `source` or `flags` getter on a regexp, `href` on a URL, `size` on a Map or Set, `length`, `byteLength`, `byteOffset` or `buffer` on binary values, `toISOString` on a Date and `outerHTML` and others on a DOM element. The same goes for subclass overrides of these, an own or overridden `Symbol.iterator` on a Map or Set, and `toString` of an object used as an error's `name` or `message`. Built-in values are now read with their classes' own members, so the preview shows the real data. An object that only has the prototype of such a subclass, or a Proxy of a value whose class overrides these members, is `unreadable`. A getter that a subclass of Array or a typed array defines for an index reads as `getter`. An element with such a getter previews as an object that lists it (#8).
- **A Map or Set is read up to `maxEntries`**; the rest is counted from its size. A subclass with an endless iterator used to hang the preview (#8).
- An error `name` or `message` that is an object reads `(…)` in the error's text; the `message` entry shows it in full (#8).

## 0.2.0 (2026-12-26)

Fixes from the 2026-12 audit (#6). A minor release because some previews and `toTable()` results look different; the API is the same.

- **Own getters are no longer invoked** on array elements and properties, error properties (including while the engine formats the stack), function and constructor `name`, `Symbol.toStringTag`, or by `toTable()`.
- **Previews are bounded** for error messages and names, symbols, bigints, object keys, URLs, regexps, function names and parameter lists, and `<threw …>` messages. `maxString` (or `maxSource` for parameter lists) cuts them, ending in `…`.
- **`toTable()`** no longer overflows the stack on large arrays of arrays, and returns `undefined` for data it can't read instead of throwing.
- **`<value-inspector>`** applies `value`, `expand` and `renderValue` set before the element was defined.
- **Function text** is no longer cut short when a parameter default contains parentheses, and such arrow functions report `kind: "arrow"`.
- **`promiseState()`** clears its timer once the promise settles, so a long `wait` no longer keeps Node running.
- Dev only: happy-dom `^21.0.4` (#5).
- All of the above: #6.
- **Upgrading:** `^0.1.0` doesn't reach `0.2.0`; change the range. Three things to check: an own getter now shows as `(…)` (`type: "getter"`) where its value was shown before; error text, bigints, regexps, URLs and object keys longer than `maxString` (default 2000) are cut, so raise `maxString` to see them whole; and `toTable()` returns `undefined` where it used to throw, so check the result instead of catching.

## 0.1.0 (2026-10-20)

- **Binary values carry their bytes.** `arraybuffer`, `dataview` and `typedarray` previews gain `byteLength`, `bytes` (the first `maxBytes` bytes, default 256, each 0-255) and `bytesMore`; `maxBytes: 0` omits them. Clone-safe, so a hex view can be drawn on the other side of a Worker. Fixes #1.
- **`renderValue(preview, { document })` hook** on `renderPreview()` and a `renderValue` property on `<value-inspector>`: called for every value, nested ones included; a returned node replaces that value's default rendering. A hook that throws or returns nothing falls back to the default. Fixes #1.
- **`hexDump(bytes, { width, offset })`** formats bytes as offset, hex pairs and ASCII.

## 0.0.0 (2026-10-09)

First release. A new package, never published under another name.

- **`createInspector()` / `serialize()`: any value to a structured-clone-safe preview tree.** Functions (with kind, params and source), cycles, Maps (with node keys), Sets, errors (with stack and cause), typed arrays, buffers, dates, regexps, URLs, promises, weak collections, module namespaces and DOM nodes; limits by depth, entries, string and source length.
- **Lazy expansion by handle.** Past `depth`, expandable values get a `handle`; `expand(handle)` returns the next level and `release(scope)` lets the values go.
- **Hostile values can't sink a preview.** Own getters aren't invoked, throwing proxies become `unreadable`. A truncated string's `more` count was one short (it counted the ellipsis); fixed before release, covered by the "long strings are truncated" test.
- **`toTable()`** for record-shaped data and **`promiseState()`**. A promise's preview claims no state (it can't be read synchronously; an earlier draft always said "pending").
- **`<value-inspector>` without an `expand` callback** says a collapsed node can't be expanded here, instead of reporting every handle as expired; setting `expand` re-renders.
- **`<value-inspector>`, `renderPreview()` and `renderTable()`**: native `<details>` trees, text-only rendering (no HTML sinks), theming through `--inspectable-*` custom properties with `light-dark()` defaults.
- Built for the miso spatial notebook, where cell values live in an `@johnhenry/andbox` Worker.
