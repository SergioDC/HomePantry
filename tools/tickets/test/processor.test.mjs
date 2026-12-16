// El recorrido completo con una carpeta temporal, imágenes de verdad y Gemini y Firestore simulados.
import { beforeEach, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { MAX_ARCHIVE_BYTES, forArchive, forGemini } from "../src/image.mjs";
import { KeyError } from "../src/gemini.mjs";
import { Processor } from "../src/processor.mjs";

let dir;
let docs;
let reads;
let now;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tickets-"));
  docs = new Map();
  reads = 0;
  now = new Date("2026-12-16T12:00:00Z");
  logs = [];
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const photo = (color = "#fff") => sharp({ create: { width: 300, height: 600, channels: 3, background: color } }).jpeg().toBuffer();
const good = { payload: { store: "Lidl", date: "2026-11-30", total: 1, products: [{ name: "PAN", price: 1 }] }, model: "a" };
let logs;
const make = (reply = good, inbox = {}, uploads = null) => new Processor({
  dir,
  uploads,
  log: (msg) => logs.push(msg),
  clock: () => now,
  inbox: { get: async (id) => docs.get(id) ?? null, add: async (id, t, jpeg) => { docs.set(id, { ...t, jpeg }); }, ...inbox },
  read: async () => { reads++; return typeof reply === "function" ? reply() : reply; },
});
const twice = async (p) => { await p.tick(); return p.tick(); };
const tree = async () => (await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(dir.length + 1).replaceAll("\\", "/")).sort(); // en Windows, join usa \

test("una foto acaba en la bandeja y, comprimida, en procesados", async () => {
  const original = await photo();
  await writeFile(join(dir, "IMG_1.jpg"), original);
  const p = make();
  assert.deepEqual(await p.tick(), { read: 0, failed: 0, waiting: 1 }); // aún podría estar copiándose
  assert.deepEqual(await p.tick(), { read: 1, failed: 0, waiting: 0 });
  const [id] = docs.keys();
  assert.deepEqual(await tree(), [`procesados/2026-11/2026-11-30_Lidl_${id}.jpg`]);
  assert.deepEqual(await readFile(join(dir, (await tree())[0])), docs.get(id).jpeg);
});

test("la misma foto otra vez, con otro nombre, no gasta cuota", async () => {
  const original = await photo();
  await writeFile(join(dir, "a.jpg"), original);
  const p = make();
  await twice(p);
  docs.clear(); // ya revisada en la app
  await writeFile(join(dir, "copia.jpg"), original);
  assert.deepEqual(await twice(p), { read: 0, failed: 1, waiting: 0 });
  assert.equal(reads, 1);
  assert.equal(docs.size, 0);
});

test("sin cuota las fotos esperan en su sitio y se leen al volver", async () => {
  await writeFile(join(dir, "a.jpg"), await photo("#eee"));
  await writeFile(join(dir, "b.jpg"), await photo("#ddd"));
  let quota = false;
  const p = make(() => (quota ? good : { waitUntil: new Date("2026-12-17T08:00:00Z"), reason: "cuota" }));
  assert.deepEqual(await twice(p), { read: 0, failed: 0, waiting: 2 });
  await p.tick();
  assert.equal(reads, 1, "en pausa no se vuelve a llamar");
  assert.deepEqual(await tree(), ["a.jpg", "b.jpg"]);
  quota = true;
  now = new Date("2026-12-17T08:00:01Z");
  assert.deepEqual(await p.tick(), { read: 2, failed: 0, waiting: 0 });
});

test("lo que no se puede leer va a errores con el motivo", async () => {
  await writeFile(join(dir, "ticket.pdf"), "%PDF");
  await writeFile(join(dir, "rota.jpg"), "esto no es una foto");
  await writeFile(join(dir, "gato.jpg"), await photo());
  assert.equal((await twice(make({ payload: { products: [] }, model: "a" }))).failed, 3);
  const files = await tree();
  assert.equal(files.length, 6);
  assert.ok(files.every((f) => f.startsWith("errores/")));
  const reason = async (n) => readFile(join(dir, files.find((f) => f.endsWith(`${n}.txt`))), "utf8");
  assert.match(await reason("ticket.pdf"), /Formato/);
  assert.match(await reason("rota.jpg"), /dañada/);
  assert.match(await reason("gato.jpg"), /ningún producto/);
  assert.equal(reads, 1);
});

test("si se cae Firestore, la foto sigue en la carpeta", async () => {
  await writeFile(join(dir, "a.jpg"), await photo());
  const p = make(good, { add: async () => { throw new Error("sin red"); } });
  await p.tick();
  await assert.rejects(p.tick(), /sin red/);
  assert.deepEqual(await tree(), ["a.jpg"]);
});

test("si el NAS se apagó tras guardar y antes de mover, no se vuelve a leer", async () => {
  await writeFile(join(dir, "a.jpg"), await photo());
  const p = make(good, { get: async () => ({ store: "Aldi", date: "2026-12-01" }) });
  assert.equal((await twice(p)).read, 1);
  assert.equal(reads, 0);
  assert.match((await tree())[0], /^procesados\/2026-12\/2026-12-01_Aldi_/);
});

test("una clave mala no aparta fotos; tres respuestas ilegibles sí", async () => {
  await writeFile(join(dir, "a.jpg"), await photo());
  assert.deepEqual(await twice(make(() => { throw new KeyError("403"); })), { read: 0, failed: 0, waiting: 1 });
  const p = make({ payload: null, model: "a" });
  await p.tick();
  assert.equal((await p.tick()).waiting, 1);
  assert.equal((await p.tick()).waiting, 1);
  assert.equal((await p.tick()).failed, 1);
});

test("una ejecución desde el cron mira dos veces y lee las fotos que no han cambiado", async () => {
  await writeFile(join(dir, "a.jpg"), await photo());
  assert.deepEqual(await make().runOnce(0), { read: 1, failed: 0, waiting: 0 });
  assert.equal(docs.size, 1);
});

test("desde el cron, las tres respuestas ilegibles caben en una sola ejecución", async () => {
  await writeFile(join(dir, "a.jpg"), await photo());
  assert.deepEqual(await make({ payload: null, model: "a" }).runOnce(0), { read: 0, failed: 1, waiting: 0 });
  assert.equal(reads, 3);
});

test("desde el cron, sin cuota no se insiste hasta la siguiente ejecución", async () => {
  await writeFile(join(dir, "a.jpg"), await photo());
  const p = make({ waitUntil: new Date("2026-12-17T08:00:00Z"), reason: "cuota" });
  assert.deepEqual(await p.runOnce(0), { read: 0, failed: 0, waiting: 1 });
  assert.equal(reads, 1);
});

/** La cola de `ticketUploads` simulada: un Map de id a bytes. */
const queue = (entries, { removeFails = false } = {}) => {
  const map = new Map(entries);
  return {
    map,
    list: async () => [...map].map(([id, jpeg]) => ({ id, jpeg })),
    remove: async (id) => { if (removeFails) throw new Error("sin red"); map.delete(id); },
  };
};

test("lo mandado desde la app pasa a la carpeta y se lee como cualquier otra foto", async () => {
  const q = queue([["abc", await photo()]]);
  assert.deepEqual(await make(good, {}, q).runOnce(0), { read: 1, failed: 0, waiting: 0 });
  assert.equal(q.map.size, 0);
  assert.equal(docs.size, 1);
  assert.match((await tree())[0], /^procesados\/2026-11\//);
});

test("si la cola falla, se sigue con la carpeta", async () => {
  await writeFile(join(dir, "a.jpg"), await photo());
  const q = { list: async () => { throw new Error("sin red"); }, remove: async () => {} };
  assert.equal((await make(good, {}, q).runOnce(0)).read, 1);
  assert.ok(logs.some((l) => l.startsWith("ERROR")));
});

test("si no se puede borrar de la cola, el fichero no se reescribe y se lee igual", async () => {
  const q = queue([["abc", await photo()]], { removeFails: true });
  const p = make(good, {}, q);
  await p.tick();
  assert.deepEqual(await tree(), ["app_abc.jpg"]);
  assert.equal((await p.tick()).read, 1, "no se ha tocado entre pasadas, así que está estable");
  assert.equal(q.map.size, 1);
});

test("de la cola se borra lo que no trae foto y lo que ya se había leído, sin escribirlo", async () => {
  const original = await photo();
  const p = make();
  await writeFile(join(dir, "a.jpg"), original);
  await twice(p);
  const q = queue([["sinfoto", null], ["repetida", original]]);
  await make(good, {}, q).tick();
  assert.equal(q.map.size, 0);
  assert.equal((await tree()).filter((f) => !f.startsWith("procesados/")).length, 0);
});

test("de la cola solo se escriben JPEG: lo demás se borra sin tocar la carpeta", async () => {
  const q = queue([["texto", Buffer.from("#!/bin/sh\necho hola")], ["png", await sharp({ create: { width: 10, height: 10, channels: 3, background: "#fff" } }).png().toBuffer()], ["jpeg", await photo()]]);
  await make(good, {}, q).tick();
  assert.equal(q.map.size, 0);
  assert.deepEqual(await tree(), ["app_jpeg.jpg"]);
});

test("un documento de la cola que falla no frena a los demás", async () => {
  const q = queue([["mala", await photo("#000")], ["buena", await photo()]]);
  const remove = q.remove;
  q.remove = async (id) => { if (id === "mala") throw new Error("sin red"); return remove(id); };
  await make(good, {}, q).tick();
  assert.deepEqual(await tree(), ["app_buena.jpg", "app_mala.jpg"]);
  assert.deepEqual([...q.map.keys()], ["mala"]);
  assert.ok(logs.some((l) => l.startsWith("ERROR")));
});

test("las fotos se enderezan, se reducen y pierden los metadatos", async () => {
  // Ruido: lo peor para comprimir. Tumbada por EXIF, como las de móvil.
  const raw = Buffer.from(Array.from({ length: 3000 * 2000 * 3 }, () => Math.random() * 256));
  const big = await sharp(raw, { raw: { width: 3000, height: 2000, channels: 3 } }).jpeg({ quality: 95 }).withMetadata({ orientation: 6 }).toBuffer();
  const gemini = await sharp(await forGemini(big)).metadata();
  assert.deepEqual([gemini.width, gemini.height], [1333, 2000]);
  const archive = await forArchive(big);
  assert.ok(archive.length <= MAX_ARCHIVE_BYTES, `${archive.length}`);
  const meta = await sharp(archive).metadata();
  assert.ok(meta.height > meta.width);
  assert.equal(meta.exif, undefined);
});
