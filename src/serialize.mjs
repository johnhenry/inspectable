/**
 * Turn any JavaScript value into a small, structured-clone-safe (and
 * JSON-safe) preview tree, so a value living in a Worker, iframe or other
 * realm can be shown somewhere else without moving the value itself.
 *
 * Deep values are not walked eagerly: past `depth`, an expandable node gets a
 * `handle`, and `inspector.expand(handle)` returns its children later. That is
 * what makes previews of huge or cyclic structures cheap.
 *
 * This file has no imports and touches no DOM, so it can be shipped into a
 * Worker as source text.
 *
 * Preview node shape (every field optional except `type` and `text`):
 *   type     "undefined" | "null" | "boolean" | "number" | "bigint" | "string" |
 *            "symbol" | "function" | "array" | "object" | "map" | "set" |
 *            "date" | "regexp" | "error" | "promise" | "typedarray" |
 *            "arraybuffer" | "dataview" | "url" | "module" | "weak" |
 *            "element" | "circular" | "unreadable"
 *   text     a one-line display string ("[3]", "Map(2)", "'hi'", "ƒ add(a, b)")
 *   value    the primitive itself when it is clone-safe (booleans, finite numbers, strings)
 *   name     constructor, class, function or error name
 *   size     length / size / byteLength
 *   byteLength  for binary values (buffers, views, typed arrays): their size in bytes
 *   bytes    for binary values: the first `maxBytes` bytes, as an array of 0-255
 *   bytesMore   how many bytes `bytes` leaves out
 *   entries  [{ key, value }] children (key is a string, or a node for Map keys)
 *   more     how many children were cut off by maxEntries
 *   handle   pass to expand() to fetch children not included yet
 *   source   function source (truncated), message/stack for errors, element markup
 */

const DEFAULTS = { depth: 1, maxEntries: 100, maxString: 2000, maxSource: 400, maxBytes: 256 };

const { apply } = Reflect;
const TYPED_ARRAY = Object.getPrototypeOf(Int8Array);
const URL_CLASS = globalThis.URL;
const SHARED_BUFFER = globalThis.SharedArrayBuffer;
const getter = (Class, key) => Class && Object.getOwnPropertyDescriptor(Class.prototype, key)?.get;

// Built-in values are read with the members their classes had when this file
// loaded, called on the value. An own accessor, a subclass override or an own
// `Symbol.iterator` on the value is not run that way.
const MAP = { size: getter(Map, "size"), items: Map.prototype.entries };
const SET = { size: getter(Set, "size"), items: Set.prototype.values };
const DATE = { getTime: Date.prototype.getTime, toISOString: Date.prototype.toISOString };
const VIEW_KEYS = ["byteLength", "byteOffset", "buffer"];
const members = (Class, keys) => Object.fromEntries(keys.map((key) => [key, getter(Class, key)]));
const TYPED = members(TYPED_ARRAY, ["length", ...VIEW_KEYS]);
const VIEW = members(DataView, VIEW_KEYS);
const BUFFER = members(ArrayBuffer, ["byteLength"]);
const SHARED = members(SHARED_BUFFER, ["byteLength"]);
const URL_HREF = getter(URL_CLASS, "href");
const REGEXP_SOURCE = getter(RegExp, "source");
const REGEXP_TEXT = { source: REGEXP_SOURCE, flags: getter(RegExp, "flags"), toString: RegExp.prototype.toString, valueOf: Object.prototype.valueOf };
// The built-in `flags` getter reads each of these from the value, so it can't be used.
const REGEXP_FLAGS = Object.entries({ hasIndices: "d", global: "g", ignoreCase: "i", multiline: "m", dotAll: "s", unicode: "u", unicodeSets: "v", sticky: "y" })
  .map(([key, flag]) => ({ key, flag, get: getter(RegExp, key) }))
  .filter(({ get }) => get);

// They throw for a Proxy of a built-in value, and for an object that only has
// the prototype (`Object.create(Map.prototype)`). The two can't be told apart.
// A Proxy may answer when the property itself is read, so that is tried next,
// but only if it leads to the built-in member: an own accessor or an override
// in a subclass is code that must not run.

/** The descriptor that reading `value[key]` would use. */
function lookup(value, key) {
  for (let obj = value; obj !== null; obj = Object.getPrototypeOf(obj)) {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (desc) return desc;
  }
  return undefined;
}

/** True when `value[key]` leads to `member`, a built-in getter or method (undefined: to nothing). */
function leadsTo(value, key, member) {
  const desc = lookup(value, key);
  return desc ? member !== undefined && (desc.get ?? desc.value) === member : member === undefined;
}

/** Read `value[key]` with a built-in getter. */
function read(value, key, get) {
  try {
    return apply(get, value, []);
  } catch (error) {
    const own = Object.getOwnPropertyDescriptor(value, key);
    if (!(own && "value" in own) && !leadsTo(value, key, get)) throw error;
    const found = own ? own.value : value[key];
    // Such a value can be anything; sizes must be numbers that JSON keeps.
    if (key === "href" ? typeof found !== "string" : key !== "buffer" && !Number.isFinite(found)) throw error;
    return found;
  }
}

/** Like `read`, for a method: what calling it returns. */
function invoke(value, key, method) {
  try {
    return apply(method, value, []);
  } catch (error) {
    if (!leadsTo(value, key, method)) throw error;
    const found = value[key];
    if (found === method) throw error;
    return apply(found, value, []);
  }
}

function regexpText(value) {
  try {
    return `/${apply(REGEXP_SOURCE, value, [])}/${REGEXP_FLAGS.map(({ flag, get }) => (apply(get, value, []) ? flag : "")).join("")}`;
  } catch (error) {
    // All that String() reads.
    const builtIn = Object.keys(REGEXP_TEXT).every((key) => leadsTo(value, key, REGEXP_TEXT[key])) && REGEXP_FLAGS.every(({ key, get }) => leadsTo(value, key, get));
    if (!builtIn || !leadsTo(value, Symbol.toPrimitive, undefined)) throw error;
    return String(value);
  }
}

/** A Map's or Set's items; for a Proxy of one, what its own iteration gives. */
function itemsOf(value, method) {
  try {
    return apply(method, value, []);
  } catch (error) {
    if (!leadsTo(value, Symbol.iterator, method)) throw error;
    return value;
  }
}

const isSharedBuffer = (value) => typeof SHARED_BUFFER === "function" && value instanceof SHARED_BUFFER;

/** True for a real buffer. Anything else would make `new Uint8Array()` iterate it. */
function isBuffer(value) {
  for (const { byteLength } of [BUFFER, SHARED]) {
    try {
      apply(byteLength, value, []);
      return true;
    } catch {
      // the other kind, or no buffer
    }
  }
  return false;
}

/** `{ byteLength, bytes, bytesMore }` for a binary value, `maxBytes` at most. */
function binaryInfo(value, maxBytes, kind) {
  try {
    const byteLength = read(value, "byteLength", kind.byteLength);
    const count = Math.max(0, Math.min(byteLength, maxBytes));
    if (!count) return { byteLength };
    const buffer = kind.buffer ? read(value, "buffer", kind.buffer) : value;
    if (!isBuffer(buffer)) return { byteLength };
    const view = new Uint8Array(buffer, kind.buffer ? read(value, "byteOffset", kind.byteOffset) : 0, count);
    return { byteLength, bytes: Array.from(view), ...(byteLength > count ? { bytesMore: byteLength - count } : {}) };
  } catch {
    return {}; // a detached buffer has nothing to read
  }
}

const ctorName = (value) => {
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto === null) return "Object";
    const ctor = proto?.constructor;
    return typeof ctor === "function" && !isOwnAccessor(ctor, "name") && typeof ctor.name === "string" && ctor.name ? ctor.name : "Object";
  } catch {
    return "Object";
  }
};

const truncate = (s, max) => (s.length > max ? `${s.slice(0, max)}…` : s);

const quote = (s) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n")}'`;

const numberText = (n) => (Object.is(n, -0) ? "-0" : String(n));

/** True when `key` is an own accessor of `obj`: reading it would run code. */
const isOwnAccessor = (obj, key) => {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  return desc !== undefined && !("value" in desc);
};

/** Read a property without running an own getter (GETTER stands in for one). Proxy traps can still throw. */
const ownValue = (obj, key) => {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc) return obj[key];
  return "value" in desc ? desc.value : GETTER;
};

// V8 puts `stack` on each error as an own accessor, the same function every
// time. That one is the engine's, not the value's.
const STACK_GETTER = Object.getOwnPropertyDescriptor(new Error(), "stack")?.get;

/** Text for a value that should be a string. An object's `toString` is its own code, so it isn't called. */
const plainText = (value) => (isPlain(value) ? String(value) : "(…)");
const isPlain = (value) => value !== GETTER && (value === null || (typeof value !== "object" && typeof value !== "function"));

/** An error's stack, or "" when getting it would run an own getter. */
function errorStack(error) {
  const desc = Object.getOwnPropertyDescriptor(error, "stack");
  if (desc && !("value" in desc) && desc.get !== STACK_GETTER) return "";
  // Formatting the stack reads `name` and `message`, and makes strings of them.
  if (!isPlain(ownValue(error, "name")) || !isPlain(ownValue(error, "message"))) return "";
  return plainText(error.stack ?? "");
}

/** The `<threw …>` text of an unreadable value. */
const threwText = (error, max) => {
  let message;
  try {
    const own = typeof error === "object" && error !== null ? ownValue(error, "message") : error;
    message = plainText(own ?? error);
  } catch {
    message = "?";
  }
  return `<threw ${truncate(message, max)}>`;
};

/**
 * The parameter list of a function's source: what is between the first "(" and
 * its matching ")", skipping strings, comments and regular expressions.
 * `end` is the index just past the ")".
 */
function paramList(source) {
  const skip = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`/y;
  const regexp = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\//y;
  let depth = 0;
  let start = 0;
  let last = ""; // the previous significant character: tells a regexp from a division
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === "/" || c === "'" || c === '"' || c === "`") {
      skip.lastIndex = i;
      let m = skip.exec(source);
      const comment = m !== null && c === "/";
      if (!m && c === "/" && /^[=(,:[!&|?{};>+*-]?$/.test(last)) {
        regexp.lastIndex = i;
        m = regexp.exec(source);
      }
      if (m) {
        i += m[0].length - 1;
        if (!comment) last = c === "/" ? ")" : c;
        continue;
      }
    }
    if (c === "(") {
      if (depth++ === 0) start = i + 1;
    } else if (c === ")" && depth > 0 && --depth === 0) {
      return { params: source.slice(start, i), end: i + 1 };
    }
    if (!/\s/.test(c)) last = c;
  }
  return null;
}

function functionInfo(fn, maxSource, maxString) {
  let source = "";
  try {
    source = Function.prototype.toString.call(fn);
  } catch {
    source = "";
  }
  const isClass = /^class[\s{]/.test(source);
  const isAsync = /^async[\s(]/.test(source);
  const isGenerator = /^(async\s+)?function\s*\*/.test(source);
  const single = isClass ? null : source.match(/^(?:async\s*)?([\w$]+)\s*=>/);
  const list = isClass || single ? null : paramList(source);
  const isArrow = Boolean(single) || (Boolean(list) && /^(async\s*)?\(/.test(source) && /^(?:\s|\/\*[\s\S]*?\*\/)*=>/.test(source.slice(list.end)));
  const ownName = isOwnAccessor(fn, "name") ? "" : fn.name;
  const name = typeof ownName === "string" ? truncate(ownName, maxString) : "";
  const params = truncate((single ? single[1] : (list?.params ?? "")).trim(), maxSource);
  let text;
  if (isClass) text = `class ${name || "(anonymous)"}`;
  else if (isArrow) text = `${isAsync ? "async " : ""}(${params}) => …`;
  else text = `${isAsync ? "async " : ""}ƒ${isGenerator ? "*" : ""} ${name || "(anonymous)"}(${params})`;
  return { text, name, source: truncate(source, maxSource), kind: isClass ? "class" : isArrow ? "arrow" : isGenerator ? "generator" : isAsync ? "async" : "function" };
}

const isModuleNamespace = (value) => {
  try {
    // toString reads Symbol.toStringTag; a real namespace has it as a plain value.
    return !isOwnAccessor(value, Symbol.toStringTag) && Object.prototype.toString.call(value) === "[object Module]";
  } catch {
    return false;
  }
};

const ELEMENT_KEYS = ["nodeType", "nodeName", "id", "className", "outerHTML", "textContent"];

const isElementLike = (value) =>
  typeof value === "object" &&
  value !== null &&
  typeof globalThis.Node === "function" &&
  value instanceof globalThis.Node &&
  !ELEMENT_KEYS.some((key) => isOwnAccessor(value, key)) &&
  typeof value.nodeType === "number" &&
  typeof value.nodeName === "string";

/**
 * Create an inspector with a handle registry for lazy expansion.
 * @param {{ depth?: number, maxEntries?: number, maxString?: number, maxSource?: number, maxBytes?: number }} [defaults]
 */
export function createInspector(defaults = {}) {
  const options = { ...DEFAULTS, ...defaults };
  const handles = new Map();
  let next = 0;

  const register = (value, scope) => {
    const handle = `${scope ?? "h"}:${(next++).toString(36)}`;
    handles.set(handle, { value, scope });
    return handle;
  };

  /** Children of an expandable value, as [{ key, value }] previews, plus a `more` count. */
  function children(value, type, depth, seen, opts, scope) {
    const out = [];
    let more = 0;
    const limit = opts.maxEntries;
    const push = (key, child) => {
      if (out.length >= limit) {
        more++;
        return;
      }
      out.push({ key: truncate(key, opts.maxString), value: node(child, depth, seen, opts, scope) });
    };
    const safeGet = (obj, key) => {
      try {
        return ownValue(obj, key);
      } catch (error) {
        return { [UNREADABLE]: error };
      }
    };
    // An index can lead to a getter that a subclass defines.
    const item = (obj, key) => {
      try {
        const desc = lookup(obj, key);
        return desc && !("value" in desc) ? GETTER : obj[key];
      } catch (error) {
        return { [UNREADABLE]: error };
      }
    };
    if (type === "array") {
      for (let i = 0; i < value.length; i++) {
        if (out.length >= limit) {
          more = value.length - i;
          break;
        }
        push(String(i), i in value ? item(value, i) : HOLE);
      }
      // Non-index own properties on arrays (rare, but shown like DevTools does).
      for (const key of Object.keys(value)) if (!/^\d+$/.test(key)) push(key, safeGet(value, key));
    } else if (type === "typedarray") {
      const len = read(value, "length", TYPED.length);
      for (let i = 0; i < Math.min(len, limit); i++) push(String(i), item(value, i));
      if (len > limit) more = len - limit;
    } else if (type === "map" || type === "set") {
      const kind = type === "map" ? MAP : SET;
      const size = read(value, "size", kind.size);
      if (size > 0 && limit > 0) {
        for (const each of itemsOf(value, kind.items)) {
          if (type === "map") out.push({ key: node(each[0], depth, seen, opts, scope), value: node(each[1], depth, seen, opts, scope) });
          else push(String(out.length), each);
          if (out.length >= limit) break;
        }
      }
      more = Math.max(0, size - out.length);
    } else if (type === "error") {
      push("message", safeGet(value, "message"));
      const cause = safeGet(value, "cause");
      if (cause !== undefined) push("cause", cause);
      const errors = safeGet(value, "errors");
      if (errors === GETTER || Array.isArray(errors)) push("errors", errors);
      for (const key of Object.keys(value)) if (!["message", "cause", "errors", "stack"].includes(key)) push(key, safeGet(value, key));
    } else {
      // Plain objects, class instances, module namespaces.
      let keys;
      try {
        keys = Reflect.ownKeys(value);
      } catch {
        keys = [];
      }
      for (const key of keys) {
        let desc;
        try {
          desc = Object.getOwnPropertyDescriptor(value, key);
        } catch {
          desc = undefined;
        }
        if (desc && !desc.enumerable && type !== "module") continue;
        const label = truncate(typeof key === "symbol" ? `[${String(key)}]` : key, opts.maxString);
        if (desc && "get" in desc && !("value" in desc)) {
          if (out.length >= limit) more++;
          else out.push({ key: label, value: node(GETTER, depth, seen, opts, scope) });
          continue;
        }
        push(label, desc ? desc.value : safeGet(value, key));
      }
    }
    return { entries: out, more };
  }

  function node(value, depth, seen, opts, scope) {
    // Proxies (revoked or with throwing traps) and exotic host objects can
    // throw from almost any operation; one bad value must not sink the preview.
    try {
      return nodeUnsafe(value, depth, seen, opts, scope);
    } catch (error) {
      return { type: "unreadable", text: threwText(error, opts.maxString) };
    }
  }

  function nodeUnsafe(value, depth, seen, opts, scope) {
    if (value === HOLE) return { type: "undefined", text: "<empty>" };
    if (value === GETTER) return { type: "getter", text: "(…)" };
    if (value && typeof value === "object" && UNREADABLE in value) {
      return { type: "unreadable", text: threwText(value[UNREADABLE], opts.maxString) };
    }
    switch (typeof value) {
      case "undefined":
        return { type: "undefined", text: "undefined" };
      case "boolean":
        return { type: "boolean", text: String(value), value };
      case "number":
        return Number.isFinite(value) && !Object.is(value, -0)
          ? { type: "number", text: String(value), value }
          : { type: "number", text: numberText(value) };
      case "bigint":
        return { type: "bigint", text: truncate(`${value}n`, opts.maxString) };
      case "string": {
        const shown = truncate(value, opts.maxString);
        const cut = value.length > opts.maxString ? value.length - opts.maxString : 0;
        return { type: "string", text: quote(shown), value: shown, size: value.length, ...(cut ? { more: cut } : {}) };
      }
      case "symbol":
        return { type: "symbol", text: truncate(String(value), opts.maxString) };
      case "function": {
        const info = functionInfo(value, opts.maxSource, opts.maxString);
        const out = { type: "function", text: info.text, name: info.name, source: info.source, kind: info.kind };
        // Functions carry own properties too (static members, attached data); only expand on request.
        let ownKeys = [];
        try {
          ownKeys = Object.keys(value);
        } catch {
          ownKeys = [];
        }
        if (ownKeys.length) out.handle = register(value, scope);
        return out;
      }
    }
    if (value === null) return { type: "null", text: "null" };

    if (seen.includes(value)) return { type: "circular", text: "[Circular]", name: truncate(ctorName(value), opts.maxString) };

    let type = "object";
    let text;
    let name = truncate(ctorName(value), opts.maxString);
    let size;
    let extra = {};
    try {
      if (Array.isArray(value)) {
        type = "array";
        size = value.length;
        if (!Number.isFinite(size)) throw new TypeError("length is not a finite number"); // from a Proxy
        text = `${name === "Array" ? "" : name}[${size}]`;
      } else if (value instanceof Map) {
        type = "map";
        size = read(value, "size", MAP.size);
        text = `${name}(${size})`;
      } else if (value instanceof Set) {
        type = "set";
        size = read(value, "size", SET.size);
        text = `${name}(${size})`;
      } else if (value instanceof Date) {
        type = "date";
        text = Number.isNaN(invoke(value, "getTime", DATE.getTime)) ? "Invalid Date" : plainText(invoke(value, "toISOString", DATE.toISOString));
        return { type, text: truncate(text, opts.maxString), name };
      } else if (value instanceof RegExp) {
        return { type: "regexp", text: truncate(regexpText(value), opts.maxString), name };
      } else if (value instanceof Error) {
        type = "error";
        const own = isOwnAccessor(value, "name") ? "" : value.name;
        if (own) name = truncate(plainText(own), opts.maxString);
        text = truncate(`${name}: ${plainText(ownValue(value, "message"))}`, opts.maxString);
        extra = { source: truncate(errorStack(value), opts.maxSource * 4) };
      } else if (typeof Promise === "function" && value instanceof Promise) {
        // Its state can't be read synchronously; promiseState() can.
        return { type: "promise", text: "Promise", name };
      } else if (value instanceof TYPED_ARRAY) {
        type = "typedarray";
        size = read(value, "length", TYPED.length);
        text = `${name}(${size})`;
        extra = binaryInfo(value, opts.maxBytes, TYPED);
      } else if (value instanceof ArrayBuffer || isSharedBuffer(value)) {
        const kind = isSharedBuffer(value) ? SHARED : BUFFER;
        const byteLength = read(value, "byteLength", kind.byteLength);
        return { type: "arraybuffer", text: `${name}(${byteLength})`, name, size: byteLength, ...binaryInfo(value, opts.maxBytes, kind) };
      } else if (value instanceof DataView) {
        const byteLength = read(value, "byteLength", VIEW.byteLength);
        return { type: "dataview", text: `DataView(${byteLength})`, name, size: byteLength, ...binaryInfo(value, opts.maxBytes, VIEW) };
      } else if (URL_HREF && value instanceof URL_CLASS) {
        return { type: "url", text: truncate(plainText(read(value, "href", URL_HREF)), opts.maxString), name };
      } else if (value instanceof WeakMap || value instanceof WeakSet || (typeof WeakRef === "function" && value instanceof WeakRef)) {
        return { type: "weak", text: `${name} {}`, name };
      } else if (isModuleNamespace(value)) {
        type = "module";
        name = "Module";
        size = Object.keys(value).length;
        text = `Module {${size} exports}`;
      } else if (isElementLike(value)) {
        // These can be something else than a string: an own property, a form's
        // field named "id", or an SVG element's className.
        const string = (key) => {
          const found = value[key];
          return typeof found === "string" ? found : "";
        };
        const tag = string("nodeName").toLowerCase();
        const id = string("id");
        const cls = string("className").trim();
        text = value.nodeType === 1 ? `<${tag}${id && `#${id}`}${cls && `.${cls.split(/\s+/).join(".")}`}>` : tag;
        return { type: "element", text: truncate(text, opts.maxString), name, source: truncate(string("outerHTML") || string("textContent"), opts.maxSource) };
      } else {
        let count = 0;
        try {
          count = Object.keys(value).length;
        } catch {
          count = 0;
        }
        size = count;
        text = name === "Object" ? `{${count ? "…" : ""}}` : `${name} {${count ? "…" : ""}}`;
      }
    } catch (error) {
      return { type: "unreadable", text: threwText(error, opts.maxString) };
    }

    const out = { type, text, name, ...(size !== undefined ? { size } : {}), ...extra };
    if (depth > 0) {
      const { entries, more } = children(value, type, depth - 1, [...seen, value], opts, scope);
      out.entries = entries;
      if (more) out.more = more;
    } else {
      out.handle = register(value, scope);
    }
    return out;
  }

  return {
    /**
     * Preview a value. `depth` levels of children are included inline; deeper
     * expandable values get a `handle` for `expand()`. `scope` prefixes the
     * handles so `release(scope)` can drop them together (for example, one
     * scope per notebook cell, released when the cell reruns).
     */
    serialize(value, { depth = options.depth, maxEntries = options.maxEntries, maxString = options.maxString, maxSource = options.maxSource, maxBytes = options.maxBytes, scope } = {}) {
      return node(value, depth, [], { maxEntries, maxString, maxSource, maxBytes }, scope);
    },

    /** One more level of children for a node's `handle`. Returns `undefined` for an unknown or released handle. */
    expand(handle, { depth = 1, maxEntries = options.maxEntries, maxString = options.maxString, maxSource = options.maxSource, maxBytes = options.maxBytes } = {}) {
      const entry = handles.get(handle);
      if (!entry) return undefined;
      const opts = { maxEntries, maxString, maxSource, maxBytes };
      const value = entry.value;
      if (typeof value === "function") {
        const { entries, more } = children(value, "object", depth - 1, [value], opts, entry.scope);
        return { entries, ...(more ? { more } : {}) };
      }
      const preview = node(value, depth, [], opts, entry.scope);
      return { entries: preview.entries ?? [], ...(preview.more ? { more: preview.more } : {}) };
    },

    /** Drop handles (all of them, or one scope's) so their values can be garbage collected. */
    release(scope) {
      if (scope === undefined) handles.clear();
      else for (const [handle, entry] of handles) if (entry.scope === scope) handles.delete(handle);
    },

    /** How many handles are alive (for tests and leak checks). */
    get size() {
      return handles.size;
    },
  };
}

const HOLE = Symbol("hole");
const UNREADABLE = Symbol("unreadable");
const GETTER = Symbol("getter");

/** Stateless preview: no handles are kept, so nothing past `depth` can be expanded later. */
export function serialize(value, opts = {}) {
  const inspector = createInspector();
  const preview = inspector.serialize(value, opts);
  inspector.release();
  return strip(preview);
}

function strip(node) {
  if (!node || typeof node !== "object") return node;
  const { handle, ...rest } = node;
  if (rest.entries) rest.entries = rest.entries.map((e) => ({ key: typeof e.key === "object" ? strip(e.key) : e.key, value: strip(e.value) }));
  return rest;
}

/** Settle a promise's state without waiting on it: "fulfilled" / "rejected" / "pending" after one macrotask turn. */
export async function promiseState(promise, { wait = 0 } = {}) {
  const PENDING = Symbol("pending");
  let id;
  const timer = new Promise((resolve) => {
    id = setTimeout(() => resolve(PENDING), wait);
  });
  try {
    const result = await Promise.race([promise, timer]);
    return result === PENDING ? { state: "pending" } : { state: "fulfilled", value: result };
  } catch (reason) {
    return { state: "rejected", reason };
  } finally {
    clearTimeout(id);
  }
}

/**
 * A rows/columns view of tabular data (an array of objects, an array of
 * arrays, or an object of objects), JSON-safe, for table and chart renderers.
 * Returns `undefined` when the value isn't table-shaped or can't be read (a
 * revoked or throwing Proxy). Own getters aren't invoked: a getter cell reads
 * "(…)", and a getter in place of a row means there is no table.
 */
export function toTable(value, options) {
  try {
    return tableOf(value, options);
  } catch {
    return undefined;
  }
}

function tableOf(value, { maxRows = 1000, maxColumns = 50 } = {}) {
  let rows;
  let index = null;
  if (Array.isArray(value)) {
    rows = new Array(value.length); // holes stay holes
    for (let i = 0; i < value.length; i++) if (i in value) rows[i] = ownValue(value, i);
  } else if (value && typeof value === "object") {
    index = Object.keys(value);
    rows = index.map((key) => ownValue(value, key));
  } else return undefined;
  if (!rows.length || !rows.every((r) => r !== null && typeof r === "object")) return undefined;
  const cell = (v) => {
    if (v === GETTER) return "(…)";
    if (v === null || typeof v === "boolean" || typeof v === "string") return v;
    if (typeof v === "number") return Number.isFinite(v) ? v : String(v);
    if (v === undefined) return null;
    return serialize(v, { depth: 0 }).text;
  };
  const arrayRows = rows.every(Array.isArray);
  const columns = [];
  if (arrayRows) {
    // A loop, not Math.max(...lengths): spreading a large array overflows the stack.
    const width = Math.min(maxColumns, rows.reduce((max, r) => Math.max(max, r.length), 0));
    for (let i = 0; i < width; i++) columns.push(String(i));
  } else {
    for (const row of rows) {
      for (const key of Object.keys(row)) {
        if (!columns.includes(key) && columns.length < maxColumns) columns.push(key);
      }
    }
  }
  const shown = rows.slice(0, maxRows);
  return {
    columns,
    index: index ? index.slice(0, maxRows) : null,
    rows: shown.map((row) => columns.map((c) => cell(ownValue(row, arrayRows ? Number(c) : c)))),
    total: rows.length,
  };
}
