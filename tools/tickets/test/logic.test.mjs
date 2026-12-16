import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ModelPool, archiveName, fileKind, isoDate, nextQuotaReset, parseQuotaError, stableFiles, toTicket } from "../src/logic.mjs";
import { KeyError, OVERLOADED_WAIT_MS, PhotoError, RECEIPT_PROMPT, readTicket } from "../src/gemini.mjs";

test("fileKind: fotos, temporales de red y formatos que no sabemos leer", () => {
  for (const n of ["IMG_1.JPG", "ticket lidl.jpeg", "a.png", "b.webp"]) assert.equal(fileKind(n), "photo", n);
  for (const n of [".DS_Store", "._IMG.jpg", "~$x.jpg", "@tmp.jpg", "Thumbs.db", "foto.jpg.part", "x.tmp"]) assert.equal(fileKind(n), "ignore", n);
  for (const n of ["a.heic", "ticket.pdf", "nota.txt"]) assert.equal(fileKind(n), "other", n);
});

test("stableFiles: solo lo que no ha cambiado desde la pasada anterior, del más antiguo al más nuevo", () => {
  const f = (name, size, mtimeMs) => ({ name, size, mtimeMs });
  const prev = new Map([f("b", 5, 20), f("a", 5, 10), f("creciendo", 5, 1), f("vacio", 0, 1)].map((x) => [x.name, x]));
  const now = [f("b", 5, 20), f("a", 5, 10), f("creciendo", 9, 2), f("vacio", 0, 1), f("nuevo", 5, 1)];
  assert.deepEqual(stableFiles(now, prev).map((x) => x.name), ["a", "b"]);
});

test("nextQuotaReset: medianoche de California, en invierno, en verano y en los cambios de hora", () => {
  const at = (iso) => nextQuotaReset(new Date(iso)).toISOString();
  assert.equal(at("2026-12-16T12:00:00Z"), "2026-12-17T08:00:00.000Z");
  assert.equal(at("2026-12-16T07:59:59Z"), "2026-12-16T08:00:00.000Z");
  assert.equal(at("2026-12-16T08:00:00Z"), "2026-12-17T08:00:00.000Z");
  assert.equal(at("2026-07-01T12:00:00Z"), "2026-07-02T07:00:00.000Z");
  assert.equal(at("2026-03-08T09:00:00Z"), "2026-03-09T07:00:00.000Z"); // empieza el verano
  assert.equal(at("2026-11-01T08:00:00Z"), "2026-11-02T08:00:00.000Z"); // acaba
});

const quotaBody = (quotaId, retryDelay) => JSON.stringify({ error: { code: 429, details: [
  { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId }] },
  ...(retryDelay ? [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay }] : []),
] } });

test("parseQuotaError distingue el límite diario del de por minuto", () => {
  assert.deepEqual(parseQuotaError(quotaBody("GenerateRequestsPerDayPerProjectPerModel-FreeTier", "30s")), { daily: true, retryMs: 30_000 });
  assert.deepEqual(parseQuotaError(quotaBody("GenerateRequestsPerMinutePerProjectPerModel-FreeTier", "12.5s")), { daily: false, retryMs: 12_500 });
  for (const raro of ["", "<html>", "null", "{}", '{"error":{"details":"x"}}', '{"error":{"details":[null]}}']) {
    assert.deepEqual(parseQuotaError(raro), { daily: false, retryMs: null }, raro);
  }
});

test("ModelPool: sin cuota diaria descansa hasta el reinicio; tres límites cortos seguidos, una hora", () => {
  const now = new Date("2026-12-16T12:00:00Z");
  const pool = new ModelPool(["a", "b"]);
  pool.limited("a", { daily: true, retryMs: null }, now);
  assert.deepEqual(pool.available(now), ["b"]);
  pool.limited("b", { daily: false, retryMs: 5_000 }, now);
  assert.deepEqual(pool.available(now), []);
  assert.equal(pool.nextAvailable().getTime(), now.getTime() + 5_000);
  pool.limited("b", { daily: false, retryMs: null }, now);
  assert.equal(pool.nextAvailable().getTime(), now.getTime() + 60_000);
  pool.limited("b", { daily: false, retryMs: null }, now);
  assert.equal(pool.nextAvailable().getTime(), now.getTime() + 3_600_000);
  assert.deepEqual(pool.available(new Date("2026-12-17T08:00:00Z")), ["a", "b"]);
});

test("isoDate rechaza fechas que no existen", () => {
  assert.equal(isoDate(" 2026-12-14 "), "2026-12-14");
  for (const v of ["2026-02-30", "14/12/2026", "", null, 20261214]) assert.equal(isoDate(v), null);
});

test("toTicket limpia lo que devuelve Gemini", () => {
  const ticket = toTicket({ store: " Lidl ", date: "2026-12-14", total: 3.5, products: [
    { name: " LECHE 1L ", price: 1, unit: "ud", productName: "Leche", packSize: 1, packUnit: "l" },
    { name: "PLATANO", price: 2.5, quantity: 0.85, unit: "KG", packSize: 0, packUnit: "KG" },
    { name: "DESCUENTO", price: -1 }, { name: "", price: 3 }, { price: 3 }, null,
  ] });
  assert.deepEqual(ticket, { store: "Lidl", date: "2026-12-14", total: 3.5, lines: [
    { name: "LECHE 1L", price: 1, quantity: 1, unit: "UD", productName: "Leche", packSize: 1, packUnit: "L" },
    { name: "PLATANO", price: 2.5, quantity: 0.85, unit: "KG", productName: "", packSize: null, packUnit: null },
  ] });
  for (const nada of [null, {}, { products: [] }, { products: "x" }, { products: [{ name: "a" }] }]) assert.equal(toTicket(nada), null);
});

test("archiveName: sin tildes ni barras, y con la fecha de hoy si no se leyó", () => {
  const now = new Date("2026-12-16T12:00:00Z");
  assert.deepEqual(archiveName({ store: "Día / Maxi", date: "2026-11-30" }, "abc", now), { month: "2026-11", name: "2026-11-30_Dia-Maxi_abc.jpg" });
  assert.deepEqual(archiveName({ store: "../..", date: null }, "abc", now), { month: "2026-12", name: "2026-12-16_Ticket_abc.jpg" });
});

// --- Gemini ---------------------------------------------------------------------------------------

const clock = () => new Date("2026-12-16T12:00:00Z");
const answer = (payload) => Response.json({ candidates: [{ content: { parts: [{ text: "pensando", thought: true }, { text: JSON.stringify(payload) }] } }] });
const ask = (pool, byModel) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const model = /models\/(.+):/.exec(url)[1];
    calls.push(model);
    assert.ok(!url.includes("clave"), "la clave no va en la URL");
    assert.equal(init.headers["x-goog-api-key"], "clave");
    return byModel[model]();
  };
  return readTicket({ apiKey: "clave", pool, jpeg: Buffer.from("x"), fetchImpl, clock }).then((result) => ({ result, calls }));
};
const daily = () => new Response(quotaBody("GenerateRequestsPerDayPerProjectPerModel-FreeTier"), { status: 429 });

test("readTicket pasa al siguiente modelo cuando uno agota la cuota y no vuelve a llamarlo ese día", async () => {
  const pool = new ModelPool(["a", "b"]);
  const ok = () => answer({ products: [] });
  const first = await ask(pool, { a: daily, b: ok });
  assert.deepEqual(first.calls, ["a", "b"]);
  assert.deepEqual(first.result, { payload: { products: [] }, model: "b" });
  assert.deepEqual((await ask(pool, { a: daily, b: ok })).calls, ["b"]);
});

test("readTicket espera al reinicio de la cuota cuando no queda ningún modelo", async () => {
  const pool = new ModelPool(["a", "b"]);
  const { result } = await ask(pool, { a: daily, b: daily });
  assert.deepEqual(result, { waitUntil: new Date("2026-12-17T08:00:00Z"), reason: "cuota" });
  assert.deepEqual((await ask(pool, {})).calls, []);
});

test("readTicket: saturado espera 10 minutos; clave mala y foto rechazada se distinguen", async () => {
  const { result } = await ask(new ModelPool(["a"]), { a: () => new Response("", { status: 503 }) });
  assert.deepEqual(result, { waitUntil: new Date(clock().getTime() + OVERLOADED_WAIT_MS), reason: "saturado" });
  await assert.rejects(ask(new ModelPool(["a"]), { a: () => new Response('{"reason":"API_KEY_INVALID"}', { status: 400 }) }), KeyError);
  await assert.rejects(ask(new ModelPool(["a"]), { a: () => new Response("", { status: 403 }) }), KeyError);
  await assert.rejects(ask(new ModelPool(["a"]), { a: () => new Response("{}", { status: 400 }) }), PhotoError);
});

test("readTicket: una respuesta que no es JSON vuelve como null", async () => {
  const { result } = await ask(new ModelPool(["a"]), { a: () => Response.json({ candidates: [] }) });
  assert.deepEqual(result, { payload: null, model: "a" });
});

test("el prompt es el mismo que usa la app", () => {
  const kotlin = readFileSync(new URL("../../../app/src/main/kotlin/com/homepantry/app/data/GeminiReceiptRecognizer.kt", import.meta.url), "utf8");
  const raw = /RECEIPT_PROMPT = """\r?\n([\s\S]*?)\r?\n"""/.exec(kotlin)[1];
  assert.equal(RECEIPT_PROMPT, raw.split(/\r?\n/).map((l) => l.replace(/^ {4}/, "")).join("\n"));
});
