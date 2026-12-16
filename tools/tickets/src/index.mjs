// Lector de tickets para el NAS (spec 2026-12-16-tickets-carpeta-red-design.md).
//
// Vigila una carpeta compartida. Cada foto se lee con Gemini mientras quede cuota gratuita y deja un
// ticket pendiente de revisar en Firestore; la foto pasa, comprimida, a `procesados/AAAA-MM`.
//
// Uso: node src/index.mjs [--check | --once]
//   --check  comprueba carpeta, permisos, Firestore y clave, y termina. No lee ninguna foto.
//   --once   una ejecución y termina: es lo que lanza el programador de tareas del NAS cada 30 min.
//            Sin opción se queda en marcha y mira la carpeta cada POLL_SECONDS.
//
// Variables: HOUSEHOLD_CODE, FIREBASE_SERVICE_ACCOUNT_FILE, GEMINI_API_KEY, TICKETS_DIR y,
// opcionales, GEMINI_MODELS, PAUSE_SECONDS y POLL_SECONDS.
//
// IMPORTANTE: el repo es público. Los logs solo llevan recuentos: nada de código de casa, productos,
// importes ni nombres de fichero.
import { constants, readFileSync } from "node:fs";
import { access } from "node:fs/promises";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { ModelPool } from "./logic.mjs";
import { readTicket } from "./gemini.mjs";
import { Processor } from "./processor.mjs";

/**
 * Sin gemini-3.8-flash a propósito: es el que usan por defecto la app y el script de ofertas, y la
 * cuota es por modelo. Así una tanda grande en la carpeta no deja sin lecturas al móvil.
 */
const DEFAULT_MODELS = "gemini-3.7-flash,gemini-3.6-flash,gemini-3.5-flash";

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`Falta la variable ${name}`);
    process.exit(1);
  }
  return value;
}

function seconds(name, fallback) {
  const value = Number(process.env[name]?.trim() || fallback);
  if (!Number.isFinite(value) || value < 0) {
    console.error(`${name} no es un número válido`);
    process.exit(1);
  }
  return value * 1000;
}

const safeError = (e) => e?.code ?? e?.name ?? "Error";
const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);

const dir = requireEnv("TICKETS_DIR");
const code = requireEnv("HOUSEHOLD_CODE");
const apiKey = requireEnv("GEMINI_API_KEY");
const account = JSON.parse(readFileSync(requireEnv("FIREBASE_SERVICE_ACCOUNT_FILE"), "utf8"));
const models = (process.env.GEMINI_MODELS?.trim() || DEFAULT_MODELS).split(",").map((m) => m.trim()).filter(Boolean);
const pollMs = Math.max(5_000, seconds("POLL_SECONDS", 30));
const pauseMs = seconds("PAUSE_SECONDS", 15);

initializeApp({ credential: cert(account) });
const db = getFirestore();
const household = db.collection("households").doc(code);
const tickets = household.collection("ticketInbox");
const photos = household.collection("ticketInboxPhotos");
const queued = household.collection("ticketUploads");

const inbox = {
  async get(id) {
    const doc = await tickets.doc(id).get();
    return doc.exists ? { store: doc.get("store") ?? "", date: doc.get("date") ?? null } : null;
  },
  /** Ticket y foto van juntos: la app nunca ve uno sin la otra. */
  async add(id, ticket, jpeg) {
    const batch = db.batch();
    batch.set(photos.doc(id), { jpeg });
    batch.set(tickets.doc(id), { ...ticket, createdAt: FieldValue.serverTimestamp() });
    await batch.commit();
  },
};

/**
 * Fotos mandadas desde la app. Como mucho 50 por pasada (cada una por debajo de 1 MiB) para no
 * cargar de golpe en memoria una tanda enorme; el resto entra en la siguiente.
 */
const uploads = {
  async list() {
    // Sin orderBy: dejaría fuera los documentos sin `createdAt`, que se quedarían para siempre.
    const snapshot = await queued.limit(50).get();
    return snapshot.docs.map((d) => ({ id: d.id, jpeg: d.get("jpeg") ?? null }));
  },
  async remove(id) {
    await queued.doc(id).delete();
  },
};

if (process.argv.includes("--check")) {
  try {
    await access(dir, constants.R_OK | constants.W_OK);
    log("carpeta: se puede leer y escribir");
    await tickets.limit(1).get();
    log("Firestore: bien");
    for (const model of models) {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}`, { headers: { "x-goog-api-key": apiKey } });
      log(`${model}: ${r.ok ? "bien" : `HTTP ${r.status}`}`);
    }
    process.exit(0);
  } catch (e) {
    log(`ERROR ${safeError(e)}`);
    process.exit(1);
  }
}

const pool = new ModelPool(models);
const processor = new Processor({
  dir, inbox, uploads, log, pauseMs, read: (jpeg) => readTicket({ apiKey, pool, jpeg }),
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    // Se puede cortar a mitad: hasta que la copia no está en su sitio, el original sigue en la carpeta.
    processor.stopped = true;
    log("parado");
    process.exit(0);
  });
}

if (process.argv.includes("--once")) {
  // POLL_SECONDS aquí es la espera entre las dos miradas: lo que puede tardar en copiarse una foto.
  try {
    const { read, failed, waiting } = await processor.runOnce(pollMs);
    log(`leídos: ${read}, apartados: ${failed}, en espera: ${waiting}`);
    process.exit(0);
  } catch (e) {
    log(`ERROR ${safeError(e)}`);
    process.exit(1);
  }
}

log(`lector de tickets en marcha (${models.length} modelos)`);
let lastError = null;
for (;;) {
  try {
    const { read, failed, waiting } = await processor.tick();
    if (read || failed) log(`leídos: ${read}, apartados: ${failed}, en espera: ${waiting}`);
    lastError = null;
  } catch (e) {
    // Carpeta sin permisos, Firestore sin red…: se reintenta en la siguiente pasada sin llenar el log.
    const error = safeError(e);
    if (error !== lastError) log(`ERROR ${error}; se sigue intentando`);
    lastError = error;
  }
  await new Promise((r) => setTimeout(r, pollMs));
}
