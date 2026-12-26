import { test } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { createInspector, serialize, toTable, promiseState } from "../src/index.mjs";

const cloneable = (x) => assert.deepEqual(structuredClone(x), x) || JSON.stringify(x);

test("primitives keep clone-safe values and readable text", () => {
  assert.deepEqual(serialize(1), { type: "number", text: "1", value: 1 });
  assert.deepEqual(serialize(true), { type: "boolean", text: "true", value: true });
  assert.deepEqual(serialize(null), { type: "null", text: "null" });
  assert.deepEqual(serialize(undefined), { type: "undefined", text: "undefined" });
  assert.equal(serialize("hi").text, "'hi'");
  assert.equal(serialize("hi").value, "hi");
  assert.equal(serialize(10n).text, "10n");
  assert.equal(serialize(Symbol("s")).text, "Symbol(s)");
});

test("non-finite numbers and -0 have no value field, only text (JSON can't hold them)", () => {
  assert.deepEqual(serialize(NaN), { type: "number", text: "NaN" });
  assert.deepEqual(serialize(-Infinity), { type: "number", text: "-Infinity" });
  assert.deepEqual(serialize(-0), { type: "number", text: "-0" });
});

test("long strings are truncated with a `more` count", () => {
  const p = serialize("x".repeat(50), { maxString: 10 });
  assert.equal(p.value.length, 11); // 10 + ellipsis
  assert.equal(p.size, 50);
  assert.equal(p.more, 40);
});

test("functions report kind, name, params and source", () => {
  assert.equal(serialize(function add(a, b) {}).text, "ƒ add(a, b)");
  assert.equal(serialize((x) => x + 1).text, "(x) => …");
  assert.equal(serialize(async (x) => x).text, "async (x) => …");
  assert.equal(serialize(class Foo {}).text, "class Foo");
  assert.equal(serialize(function* gen() {}).kind, "generator");
  assert.match(serialize((x) => x + 1).source, /x \+ 1/);
});

test("arrays, objects, maps and sets expand to `depth` and report sizes", () => {
  const p = serialize({ a: [1, 2], m: new Map([["k", 1]]), s: new Set([1]) }, { depth: 2 });
  assert.equal(p.type, "object");
  const byKey = Object.fromEntries(p.entries.map((e) => [e.key, e.value]));
  assert.equal(byKey.a.text, "[2]");
  assert.deepEqual(byKey.a.entries.map((e) => e.value.value), [1, 2]);
  assert.equal(byKey.m.text, "Map(1)");
  assert.equal(byKey.m.entries[0].key.value, "k");
  assert.equal(byKey.s.text, "Set(1)");
});

test("class instances are named by their constructor", () => {
  class Point {
    constructor() {
      this.x = 1;
    }
  }
  assert.equal(serialize(new Point()).name, "Point");
  assert.equal(serialize(new Point()).text, "Point {…}");
  assert.equal(serialize(Object.create(null)).name, "Object");
});

test("dates, regexps, urls, errors, buffers and typed arrays", () => {
  assert.equal(serialize(new Date(0)).text, "1970-01-01T00:00:00.000Z");
  assert.equal(serialize(new Date(NaN)).text, "Invalid Date");
  assert.equal(serialize(/a+/g).text, "/a+/g");
  assert.equal(serialize(new URL("https://example.com/x")).text, "https://example.com/x");
  const e = serialize(new TypeError("bad"));
  assert.equal(e.type, "error");
  assert.equal(e.text, "TypeError: bad");
  assert.match(e.source, /TypeError: bad/);
  assert.equal(serialize(new ArrayBuffer(8)).text, "ArrayBuffer(8)");
  assert.equal(serialize(new Uint8Array([1, 2, 3])).text, "Uint8Array(3)");
  assert.deepEqual(serialize(new Uint8Array([1, 2, 3])).entries.map((x) => x.value.value), [1, 2, 3]);
});

test("promises, weak collections and module-like values are previewed without walking them", () => {
  assert.equal(serialize(Promise.resolve(1)).type, "promise");
  assert.equal(serialize(Promise.resolve(1)).source, undefined, "no made-up state: promiseState() reads it");
  assert.equal(serialize(new WeakMap()).type, "weak");
});

test("circular references are cut, not looped", () => {
  const a = { name: "a" };
  a.self = a;
  const p = serialize(a, { depth: 5 });
  const self = p.entries.find((e) => e.key === "self").value;
  assert.equal(self.type, "circular");
});

test("maxEntries cuts children and reports the rest as `more`", () => {
  const p = serialize(Array.from({ length: 10 }, (_, i) => i), { maxEntries: 3 });
  assert.equal(p.entries.length, 3);
  assert.equal(p.more, 7);
});

test("sparse arrays show holes", () => {
  // eslint-disable-next-line no-sparse-arrays
  const p = serialize([1, , 3]);
  assert.equal(p.entries[1].value.text, "<empty>");
});

test("getters are not invoked", () => {
  let called = false;
  const obj = {
    get boom() {
      called = true;
      throw new Error("no");
    },
  };
  const p = serialize(obj);
  assert.equal(called, false);
  assert.equal(p.entries[0].value.type, "getter");
});

test("a throwing proxy becomes `unreadable` instead of throwing", () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.equal(serialize(proxy).type, "unreadable");
  assert.equal(serialize({ inner: proxy }, { depth: 2 }).entries[0].value.type, "unreadable");
});

test("every preview is structured-clone and JSON safe", () => {
  const value = { f: (x) => x, e: new Error("x"), m: new Map([[{ k: 1 }, new Set([1n])]]), d: new Date(0), n: NaN, u: undefined, s: Symbol("q") };
  const p = serialize(value, { depth: 4 });
  cloneable(p);
  assert.doesNotThrow(() => JSON.stringify(p));
});

test("handles expand deeper levels lazily, and release drops them", () => {
  const inspector = createInspector({ depth: 1 });
  const deep = { a: { b: { c: 42 } } };
  const p = inspector.serialize(deep, { scope: "cell1" });
  const a = p.entries[0].value;
  assert.ok(a.handle, "level 2 is a handle");
  assert.equal(a.entries, undefined);
  const level2 = inspector.expand(a.handle);
  assert.equal(level2.entries[0].key, "b");
  const b = level2.entries[0].value;
  const level3 = inspector.expand(b.handle);
  assert.equal(level3.entries[0].value.value, 42);
  assert.ok(inspector.size >= 2);
  inspector.release("cell1");
  assert.equal(inspector.size, 0);
  assert.equal(inspector.expand(a.handle), undefined);
});

test("functions with own properties can be expanded; plain ones carry no handle", () => {
  const inspector = createInspector();
  const plain = inspector.serialize(() => 1);
  assert.equal(plain.handle, undefined);
  function withProps() {}
  withProps.version = 3;
  const p = inspector.serialize(withProps);
  assert.ok(p.handle);
  assert.equal(inspector.expand(p.handle).entries[0].key, "version");
});

test("the stateless serialize() keeps no handles in its output", () => {
  const p = serialize({ a: { b: 1 } }, { depth: 1 });
  assert.equal(p.entries[0].value.handle, undefined);
});

test("toTable turns arrays of objects, arrays of arrays and objects of objects into rows", () => {
  const t = toTable([{ a: 1, b: "x" }, { a: 2, c: true }]);
  assert.deepEqual(t.columns, ["a", "b", "c"]);
  assert.deepEqual(t.rows, [[1, "x", null], [2, null, true]]);
  assert.equal(t.total, 2);
  assert.deepEqual(toTable([[1, 2], [3, 4]]).rows, [[1, 2], [3, 4]]);
  const byId = toTable({ x: { v: 1 }, y: { v: 2 } });
  assert.deepEqual(byId.index, ["x", "y"]);
  assert.equal(toTable(5), undefined);
  assert.equal(toTable([1, 2]), undefined);
  assert.equal(toTable([]), undefined);
  assert.deepEqual(toTable([{ d: new Date(0), n: NaN }]).rows[0], ["1970-01-01T00:00:00.000Z", "NaN"]);
});

test("toTable respects maxRows but reports the total", () => {
  const t = toTable(Array.from({ length: 5 }, (_, i) => ({ i })), { maxRows: 2 });
  assert.equal(t.rows.length, 2);
  assert.equal(t.total, 5);
});

test("promiseState reports fulfilled, rejected and pending", async () => {
  assert.deepEqual(await promiseState(Promise.resolve(1)), { state: "fulfilled", value: 1 });
  const rejected = await promiseState(Promise.reject(new Error("r")));
  assert.equal(rejected.state, "rejected");
  assert.deepEqual(await promiseState(new Promise(() => {})), { state: "pending" });
});

test("binary values carry a bounded `bytes` array, their byteLength, and a `bytesMore` count", () => {
  const buffer = new Uint8Array([1, 2, 255, 0]).buffer;
  const p = serialize(buffer);
  assert.equal(p.type, "arraybuffer");
  assert.equal(p.byteLength, 4);
  assert.deepEqual(p.bytes, [1, 2, 255, 0]);
  assert.equal(p.bytesMore, undefined);
  const view = serialize(new Uint16Array([0x0102, 0x0304]));
  assert.equal(view.size, 2);
  assert.equal(view.byteLength, 4);
  assert.deepEqual(view.bytes, [...new Uint8Array(new Uint16Array([0x0102, 0x0304]).buffer)]);
  // A view onto part of a buffer shows only its own bytes.
  const sub = serialize(new Uint8Array(new Uint8Array([9, 8, 7, 6, 5]).buffer, 1, 3));
  assert.deepEqual(sub.bytes, [8, 7, 6]);
  const data = serialize(new DataView(new Uint8Array([4, 5, 6]).buffer, 1));
  assert.deepEqual(data.bytes, [5, 6]);
  const big = serialize(new Uint8Array(1000), { maxBytes: 16 });
  assert.equal(big.bytes.length, 16);
  assert.equal(big.bytesMore, 984);
  assert.equal(serialize(new Uint8Array(10), { maxBytes: 0 }).bytes, undefined);
  assert.equal(serialize(new ArrayBuffer(0)).bytes, undefined);
  cloneable(big);
  cloneable(p);
});

test("nested binary values carry bytes too, and expand() honors maxBytes", () => {
  const inspector = createInspector({ maxBytes: 2 });
  const p = inspector.serialize({ a: { raw: new Uint8Array([1, 2, 3]).buffer } }, { depth: 3 });
  assert.deepEqual(p.entries[0].value.entries[0].value.bytes, [1, 2]);
  assert.equal(p.entries[0].value.entries[0].value.bytesMore, 1);
  const q = inspector.serialize({ raw: new Uint8Array([1, 2, 3]).buffer }, { depth: 0 });
  const next = inspector.expand(q.handle, { maxBytes: 3 });
  assert.deepEqual(next.entries[0].value.bytes, [1, 2, 3]);
});

const counting = () => {
  const counter = { calls: 0 };
  counter.define = (target, ...keys) => {
    for (const key of keys) Object.defineProperty(target, key, { get: () => (counter.calls++, "x"), enumerable: true, configurable: true });
    return target;
  };
  return counter;
};
const byKey = (p) => Object.fromEntries(p.entries.map((e) => [e.key, e.value]));

test("own getters on array indices and array properties are not invoked", () => {
  const c = counting();
  const p = serialize(c.define([1, 2], 0, "extra"));
  assert.equal(c.calls, 0);
  assert.equal(byKey(p)["0"].type, "getter");
  assert.equal(byKey(p)["1"].value, 2);
  assert.equal(byKey(p).extra.type, "getter");
});

test("own getters on errors are not invoked, including through the engine's stack formatting", () => {
  for (const keys of [["message", "extra"], ["name"], ["cause", "errors"], ["stack"]]) {
    const c = counting();
    const p = serialize(c.define(new Error("boom"), ...keys));
    assert.equal(c.calls, 0, keys.join());
    assert.equal(p.type, "error");
    for (const key of keys) if (key !== "name" && key !== "stack") assert.equal(byKey(p)[key].type, "getter", key);
  }
  assert.match(serialize(new TypeError("plain")).source, /TypeError: plain\n\s+at /);
});

test("own `name`, `nodeType` and `Symbol.toStringTag` getters are not invoked", () => {
  const c = counting();
  serialize(c.define(function f() {}, "name"));
  serialize(c.define({}, Symbol.toStringTag));
  const Sneaky = class { static get name() { c.calls++; return "x"; } };
  serialize(Sneaky);
  assert.equal(serialize(new Sneaky()).name, "Object");
  const saved = globalThis.Node;
  delete globalThis.Node;
  try {
    serialize(c.define({}, "nodeType", "nodeName"));
  } finally {
    if (saved) globalThis.Node = saved;
  }
  assert.equal(c.calls, 0);
});

test("every string in a preview is bounded", () => {
  const big = "a".repeat(100_000);
  const thrower = new Proxy({}, { getPrototypeOf() { throw new Error(big); } });
  class Named {}
  Object.defineProperty(Named, "name", { value: big });
  const values = {
    message: new Error(big),
    errorName: Object.assign(new Error("m"), { name: big }),
    symbol: Symbol(big),
    bigint: BigInt("9".repeat(100_000)),
    key: { [big]: 1 },
    symbolKey: { [Symbol(big)]: 1 },
    url: new URL(`https://example.com/${big}`),
    regexp: new RegExp(big),
    params: new Function(Array.from({ length: 20_000 }, (_, i) => `p${i}`).join(","), ""),
    fnName: Object.defineProperty(() => {}, "name", { value: big }),
    instance: new Named(),
    thrower,
  };
  for (const [label, value] of Object.entries(values)) {
    const length = JSON.stringify(serialize(value, { maxString: 100, maxSource: 100 })).length;
    assert.ok(length < 2000, `${label}: ${length}`);
  }
});

test("function parameter defaults with parentheses are kept whole", () => {
  const f = () => 1;
  const g = () => 1;
  const arrow = serialize((a = f()) => 1);
  assert.equal(arrow.kind, "arrow");
  assert.equal(arrow.text, "(a = f()) => …");
  assert.equal(serialize(async (a = f(g()), b = ")") => a).text, 'async (a = f(g()), b = ")") => …');
  assert.equal(serialize(function h(a, b = g(1)) {}).text, "ƒ h(a, b = g(1))");
  assert.equal(serialize(function r(a = /[)(]/) {}).text, "ƒ r(a = /[)(]/)");
  assert.equal(serialize({ m(a = (1 + 2) * 3) {} }.m).text, "ƒ m(a = (1 + 2) * 3)");
  assert.equal(serialize((x) => x).text, "(x) => …");
  assert.equal(serialize((x) => (x)).kind, "arrow");
});

test("toTable handles large data, and neither throws nor invokes own getters", () => {
  const big = toTable(Array.from({ length: 200_000 }, (_, i) => [i]));
  assert.equal(big.total, 200_000);
  assert.deepEqual(big.columns, ["0"]);

  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.equal(toTable(proxy), undefined);
  assert.equal(toTable([proxy]), undefined);
  assert.equal(toTable([new Proxy({}, { ownKeys() { throw new Error("no"); } })]), undefined);

  const c = counting();
  assert.deepEqual(toTable([c.define({ a: 1 }, "b")]).rows, [[1, "(…)"]]);
  assert.deepEqual(toTable([c.define([1], 1)]).rows, [[1, "(…)"]]);
  assert.equal(toTable(c.define([{ a: 1 }], 1)), undefined);
  assert.equal(toTable(c.define({ x: { a: 1 } }, "y")), undefined);
  assert.equal(c.calls, 0);
});

test("promiseState clears its timer once the promise settles", async () => {
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
  const before = timers();
  await promiseState(Promise.resolve(1), { wait: 60_000 });
  await promiseState(Promise.reject(new Error("r")), { wait: 60_000 });
  assert.equal(timers(), before);
});

test("own getters on built-in kinds are not invoked, and the preview shows the real data", () => {
  const c = counting();
  const REGEXP = ["source", "flags", "toString", "hasIndices", "global", "ignoreCase", "multiline", "dotAll", "unicode", "unicodeSets", "sticky", Symbol.toPrimitive];
  const cases = [
    [/a\/b/gi, REGEXP, { type: "regexp", text: "/a\\/b/gi" }],
    [new URL("https://example.com/x"), ["href", "toString"], { type: "url", text: "https://example.com/x" }],
    [new Date(0), ["getTime", "toISOString", "valueOf", Symbol.toPrimitive], { type: "date", text: "1970-01-01T00:00:00.000Z" }],
    [new Date(NaN), ["getTime", "toISOString"], { type: "date", text: "Invalid Date" }],
    [new Set([7]), ["size", "values", Symbol.iterator], { type: "set", text: "Set(1)", size: 1 }],
    [new Map([["k", 7]]), ["size", "entries", Symbol.iterator], { type: "map", text: "Map(1)", size: 1 }],
    [new Uint8Array([1, 2]), ["length", "byteLength", "byteOffset", "buffer", Symbol.iterator], { type: "typedarray", text: "Uint8Array(2)", size: 2, bytes: [1, 2] }],
    [new Uint8Array([1, 2]).buffer, ["byteLength"], { type: "arraybuffer", text: "ArrayBuffer(2)", size: 2, bytes: [1, 2] }],
    [new SharedArrayBuffer(1), ["byteLength"], { type: "arraybuffer", text: "SharedArrayBuffer(1)", size: 1, bytes: [0] }],
    [new DataView(new Uint8Array([1, 2, 3]).buffer, 1), ["byteLength", "byteOffset", "buffer"], { type: "dataview", text: "DataView(2)", size: 2, bytes: [2, 3] }],
    [Promise.resolve(), ["then", "constructor", Symbol.toStringTag], { type: "promise", text: "Promise" }],
    [new WeakMap(), ["get", "constructor"], { type: "weak", text: "WeakMap {}" }],
  ];
  for (const [value, keys, expected] of cases) {
    c.define(value, ...keys, "constructor", Symbol.toStringTag);
    const p = serialize(value);
    assert.equal(c.calls, 0, expected.text);
    assert.deepEqual(Object.fromEntries(Object.keys(expected).map((k) => [k, p[k]])), expected);
  }
  assert.equal(serialize(cases[4][0]).entries[0].value.value, 7);
  assert.equal(serialize(cases[5][0]).entries[0].value.value, 7);
});

test("a subclass that overrides an accessor or the iterator does not run", () => {
  let calls = 0;
  class M extends Map {
    get size() { calls++; return 99; }
    *[Symbol.iterator]() { calls++; for (;;) yield ["fake", 0]; }
  }
  class S extends Set {
    get size() { calls++; return 99; }
    *[Symbol.iterator]() { calls++; for (;;) yield "fake"; }
  }
  class D extends Date { getTime() { calls++; return 1; } toISOString() { calls++; return "fake"; } }
  class R extends RegExp { get source() { calls++; return "fake"; } get flags() { calls++; return "g"; } toString() { calls++; return "fake"; } }
  class B extends Uint8Array { get length() { calls++; return 99; } get byteLength() { calls++; return 99; } }
  assert.equal(serialize(new M([["k", 1]])).text, "M(1)");
  assert.equal(serialize(new S([1, 2])).text, "S(2)");
  assert.equal(serialize(new D(0)).text, "1970-01-01T00:00:00.000Z");
  assert.equal(serialize(new R("a", "u")).text, "/a/u");
  assert.equal(serialize(new B([1, 2])).text, "B(2)");
  assert.equal(calls, 0);
});

test("an object that only has a subclass's prototype does not run the subclass's code", () => {
  let calls = 0;
  const ran = () => {
    calls++;
    return 1;
  };
  const isKind = (Class, override) => {
    const Sub = { Sub: class extends Class {} }.Sub;
    for (const key of [...Reflect.ownKeys(Class.prototype), ...(Class === RegExp ? ["valueOf", Symbol.toPrimitive] : []), ...(Class === Uint8Array ? Reflect.ownKeys(Object.getPrototypeOf(Class.prototype)) : []), Symbol.iterator, "0"]) {
      if (key !== "constructor" && key !== Symbol.toStringTag && (!override || override.includes(key))) Object.defineProperty(Sub.prototype, key, { get: ran, configurable: true });
    }
    return Sub;
  };
  for (const Class of [Map, Set, Date, RegExp, Uint8Array, ArrayBuffer, SharedArrayBuffer, DataView, URL]) {
    const { prototype } = isKind(Class);
    assert.equal(serialize(Object.create(prototype)).type, "unreadable", Class.name);
    // The same behind a Proxy, and with data of its own where the class has getters.
    assert.equal(serialize(new Proxy(Object.create(prototype), {})).type, "unreadable", Class.name);
    const data = Object.fromEntries(["size", "length", "byteLength", "byteOffset"].map((key) => [key, { value: 2 }]));
    for (const buffer of [undefined, { get length() { return ran(); }, get [Symbol.iterator]() { return ran(); } }]) serialize(Object.create(prototype, { ...data, buffer: { value: buffer } }), { depth: 2 });
    // One override at a time: the other members are the built-in ones.
    for (const key of Reflect.ownKeys(prototype)) if (key !== "constructor") serialize(Object.create(isKind(Class, [key]).prototype), { depth: 2 });
    assert.equal(calls, 0, Class.name);
  }
  for (const Class of [Promise, WeakMap, WeakSet, WeakRef]) serialize(Object.create(isKind(Class).prototype), { depth: 2 });
  assert.equal(calls, 0);

  class Methods extends Date { getTime() { return ran(); } toISOString() { return ran(); } }
  class Text extends RegExp { toString() { return ran(); } }
  class Items extends Map { *[Symbol.iterator]() { ran(); } }
  assert.equal(serialize(Object.create(Methods.prototype)).type, "unreadable");
  assert.equal(serialize(Object.create(Text.prototype)).type, "unreadable");
  serialize(Object.create(Items.prototype, { size: { value: 2 } }));
  serialize(Object.create(Map.prototype, { size: { value: { toString: ran, valueOf: ran } } }));
  assert.equal(calls, 0);
});

test("a size or text that an object only pretends to have is a finite number or a string", () => {
  const thing = { toString: () => assert.fail("called") };
  const only = (Class, props) => Object.create(Class.prototype, Object.fromEntries(Object.entries(props).map(([key, value]) => [key, { value }])));
  for (const bad of [5n, Infinity, -Infinity, NaN, "5", true, Symbol("s"), null, thing]) {
    for (const [Class, key] of [[Map, "size"], [Set, "size"], [ArrayBuffer, "byteLength"], [SharedArrayBuffer, "byteLength"], [DataView, "byteLength"], [Uint8Array, "length"]]) {
      assert.equal(serialize(only(Class, { [key]: bad })).type, "unreadable", `${Class.name} ${typeof bad}`);
    }
    cloneable(serialize(only(Uint8Array, { length: 1, byteLength: bad, byteOffset: bad, buffer: bad })));
    cloneable(serialize(only(Uint8Array, { length: 1, byteLength: 1, byteOffset: bad, buffer: new ArrayBuffer(1) })));
    const array = serialize(new Proxy([1], { get: (t, key) => (key === "length" ? bad : t[key]) }));
    assert.equal(array.type, "unreadable");
    cloneable(serialize(new Proxy(new Date(0), { get: () => () => bad })));
    if (typeof bad !== "string") assert.equal(serialize(only(URL, { href: bad })).type, "unreadable");
  }
  const ok = serialize(only(ArrayBuffer, { byteLength: 5 }));
  assert.equal(ok.size, 5);
  cloneable(ok);
});

test("a getter that a subclass defines for an index is not invoked", () => {
  let calls = 0;
  class A extends Array { get 0() { calls++; return 1; } }
  assert.equal(serialize(new A(1)).entries[0].value.type, "getter");
  const own = Object.create(Uint8Array.prototype, { length: { value: 1 }, byteLength: { value: 1 }, 0: { get: () => calls++ } });
  assert.equal(serialize(own).entries[0].value.type, "getter");
  assert.equal(calls, 0);
});

test("large Maps and Sets stop at maxEntries and count the rest", () => {
  const p = serialize(new Map(Array.from({ length: 10 }, (_, i) => [i, i])), { maxEntries: 3 });
  assert.equal(p.entries.length, 3);
  assert.equal(p.more, 7);
  assert.equal(serialize(new Set([1, 2, 3]), { maxEntries: 3 }).more, undefined);
});

test("a Proxy that binds a Map's members still previews as a Map; own getters behind it stay uncalled", () => {
  const bind = (target) => new Proxy(target, { get: (t, k) => (typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
  const p = serialize(bind(new Map([["k", 1]])));
  assert.equal(p.text, "Map(1)");
  assert.equal(p.entries[0].value.value, 1);
  assert.equal(serialize(bind(new Set([1]))).text, "Set(1)");
  assert.equal(serialize(bind(new Date(0))).text, "1970-01-01T00:00:00.000Z");
  assert.equal(serialize(bind(/a/g)).text, "/a/g");

  const c = counting();
  for (const [target, key] of [[new Map(), "size"], [new Set(), "size"], [new Date(0), "getTime"], [/a/, "source"], [new URL("https://example.com"), "href"], [new ArrayBuffer(1), "byteLength"]]) {
    assert.equal(serialize(new Proxy(c.define(target, key), {})).type, "unreadable", key);
    assert.equal(serialize(c.define(Object.create(Object.getPrototypeOf(target)), key)).type, "unreadable", key);
  }
  assert.equal(c.calls, 0);
});

test("own getters of an object used as an error's text are not invoked", () => {
  const c = counting();
  const text = () => c.define({}, "toString", "valueOf", Symbol.toPrimitive, "message");
  for (const key of ["name", "message", "stack"]) {
    const error = new Error("boom");
    error[key] = text();
    assert.equal(serialize(error).type, "error", key);
  }
  const thrower = new Proxy({}, { getPrototypeOf() { throw text(); } });
  assert.equal(serialize(thrower).type, "unreadable");
  assert.equal(c.calls, 0);
});

test("own getters on values of another realm are not invoked", () => {
  const c = counting();
  const make = (code) => runInNewContext(code);
  for (const [code, keys] of [
    ["/a/g", ["source", "flags"]], ["new Date(0)", ["getTime", "toISOString"]], ["new Map([[1, 2]])", ["size", Symbol.iterator]],
    ["new Set([1])", ["size", Symbol.iterator]], ["new Uint8Array(2)", ["length", "byteLength"]], ["new ArrayBuffer(2)", ["byteLength"]],
    ["new Error('x')", ["name", "message", "stack", "cause"]], ["Promise.resolve()", ["then"]], ["[1]", ["extra"]],
  ]) {
    serialize(c.define(make(code), ...keys, "constructor", Symbol.toStringTag), { depth: 2 });
    assert.equal(c.calls, 0, code);
  }
});

test("no own getter runs, whatever property of whatever kind it stands for", () => {
  const make = `[/a/g, new Date(1), new Map([[1, 2]]), new Set([1]), new Uint8Array(2), new ArrayBuffer(2), new DataView(new ArrayBuffer(2)),
    new Error("e", { cause: 1 }), new AggregateError([1]), Promise.resolve(), new WeakMap(), new WeakRef({}), [1], { a: 1 }, () => 1, class {},
    (function* () {})(), new Map().values(), Object.create(Map.prototype), new Proxy(new Map(), {}), new Proxy([1], {})]`;
  const url = new URL("https://example.com");
  for (const value of [...(0, eval)(make), ...runInNewContext(make), url, new Proxy(url, {})]) {
    const c = counting();
    const keys = new Set(["cause", "errors", "message", "name", "stack", "then", "toJSON", Symbol.toPrimitive, Symbol.toStringTag]);
    for (let p = value; p; p = Object.getPrototypeOf(p)) for (const key of Reflect.ownKeys(p)) keys.add(key);
    for (const key of keys) {
      try {
        c.define(value, key);
      } catch {
        // an own property that can't be redefined, such as an array's length
      }
    }
    const p = serialize(value, { depth: 3 });
    toTable([value]);
    toTable({ value });
    assert.equal(c.calls, 0, `${p.type} ${p.text}`);
  }
});
