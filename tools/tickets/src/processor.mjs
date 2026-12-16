// Pasada por la carpeta: elige fotos, las lee y las mueve. Recibe la bandeja (Firestore) y el lector
// (Gemini) como parámetros para poder probar el recorrido entero con una carpeta temporal.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { archiveName, fileKind, stableFiles, toTicket } from "./logic.mjs";
import { KeyError, PhotoError } from "./gemini.mjs";
import { forArchive, forGemini } from "./image.mjs";

export const DONE_DIR = "procesados";
export const ERROR_DIR = "errores";
/** Respuestas ilegibles de Gemini que se toleran por foto antes de apartarla. */
const MAX_BAD_ANSWERS = 3;
const KEY_WAIT_MS = 60 * 60_000;

/** Id de la foto por su contenido: la misma foto copiada dos veces, aun con otro nombre, es la misma. */
/**
 * La app siempre manda JPEG. Cualquiera con el código de casa puede escribir en la cola, así que a la
 * carpeta del NAS solo llegan bytes que empiezan como un JPEG.
 */
const isJpeg = (data) => data instanceof Uint8Array && data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;

export const photoId = (buffer) => createHash("sha256").update(buffer).digest("hex").slice(0, 12);

export class Processor {
  /**
   * @param inbox  `{ get(id), add(id, ticket, jpeg) }`; `get` devuelve null si no está
   * @param read   `(jpeg) => { payload, model } | { waitUntil, reason }`
   * @param uploads  `{ list(), remove(id) }`: fotos mandadas desde la app (`ticketUploads`). Opcional.
   */
  constructor({ dir, inbox, read, log, uploads = null, pauseMs = 0, clock = () => new Date(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
    Object.assign(this, { dir, inbox, read, log, uploads, pauseMs, clock, sleep });
    this.seen = new Map();
    this.badAnswers = new Map();
    this.pausedUntil = new Date(0);
    this.stopped = false;
  }

  /**
   * Deja en la carpeta lo que se mandó desde la app, y desde ahí es una foto más. Primero el fichero
   * completo y después se borra de la cola: si se corta entre medias, no se pierde. No se escribe si
   * ya está en la carpeta (así sigue estable aunque no se haya podido borrar de la cola) ni si ya se
   * leyó (si no, iría a `errores` como repetida). Lo que no trae un JPEG se borra sin más. Cada documento
   * va por su cuenta: uno que falle no frena a los demás, y un fallo de Firestore no frena la carpeta.
   */
  async #drainUploads() {
    if (!this.uploads) return;
    let queued;
    try {
      queued = await this.uploads.list();
    } catch (e) {
      this.log(`ERROR al leer la cola de la app: ${e?.code ?? e?.name ?? "Error"}; se sigue con la carpeta`);
      return;
    }
    for (const { id, jpeg } of queued) {
      try {
        if (isJpeg(jpeg) && !(await this.#archived(photoId(jpeg)))) {
          const target = join(this.dir, `app_${id}.jpg`);
          if (!(await stat(target).catch(() => null))) {
            const tmp = join(this.dir, `.app_${id}.tmp`);
            await writeFile(tmp, jpeg);
            await rename(tmp, target);
          }
        }
        await this.uploads.remove(id);
      } catch (e) {
        this.log(`ERROR con una foto de la cola de la app: ${e?.code ?? e?.name ?? "Error"}; se reintenta en la siguiente pasada`);
      }
    }
  }

  async #list() {
    const files = [];
    for (const entry of await readdir(this.dir, { withFileTypes: true })) {
      if (!entry.isFile() || fileKind(entry.name) === "ignore") continue;
      const info = await stat(join(this.dir, entry.name)).catch(() => null); // la han borrado entretanto
      if (info) files.push({ name: entry.name, size: info.size, mtimeMs: info.mtimeMs });
    }
    return files;
  }

  /** Una pasada. Devuelve cuántas se han leído, apartado y siguen esperando. */
  async tick() {
    await this.#drainUploads();
    const files = await this.#list();
    const ready = stableFiles(files, this.seen);
    this.seen = new Map(files.map((f) => [f.name, f]));
    const result = { read: 0, failed: 0, waiting: files.length };
    for (const file of ready) {
      if (this.stopped) break;
      if (fileKind(file.name) === "other") {
        await this.#fail(file.name, "Formato no admitido. Usa JPG, PNG o WebP.");
        result.failed++;
        result.waiting--;
        continue;
      }
      if (this.clock() < this.pausedUntil) continue;
      const outcome = await this.#process(file.name);
      if (outcome === "read" || outcome === "failed") {
        result[outcome]++;
        result.waiting--;
      }
      if (outcome === "read" && this.pauseMs) await this.sleep(this.pauseMs);
    }
    return result;
  }

  /**
   * Una ejecución completa para lanzarla desde el programador de tareas del NAS, sin nada en memoria
   * entre ejecuciones. La primera pasada solo mira: una foto se coge si no ha cambiado tras `waitMs`.
   * Repite mientras haya respuestas ilegibles, para que los 3 intentos quepan en una ejecución; si no,
   * se olvidarían y la foto se leería cada vez sin llegar nunca a `errores`.
   */
  async runOnce(waitMs) {
    await this.tick();
    const total = { read: 0, failed: 0, waiting: 0 };
    for (let i = 0; i < MAX_BAD_ANSWERS && !this.stopped; i++) {
      await this.sleep(waitMs);
      const { read, failed, waiting } = await this.tick();
      total.read += read;
      total.failed += failed;
      total.waiting = waiting;
      if (this.badAnswers.size === 0 || this.clock() < this.pausedUntil) break;
    }
    return total;
  }

  async #process(name) {
    const path = join(this.dir, name);
    const original = await readFile(path);
    const id = photoId(original);

    if (await this.#archived(id)) return this.#fail(name, "Esta foto ya se había leído.", id);

    let archive;
    let photo;
    try {
      photo = await forGemini(original);
      archive = await forArchive(original);
    } catch {
      return this.#fail(name, "No se puede abrir la foto: está dañada o no es una imagen.", id);
    }

    // Si el NAS se apagó después de guardar y antes de mover, no se gasta otra lectura.
    let ticket = await this.inbox.get(id);
    if (!ticket) {
      let answer;
      try {
        answer = await this.read(photo);
      } catch (e) {
        if (e instanceof PhotoError) return this.#fail(name, e.message, id);
        if (!(e instanceof KeyError)) throw e;
        this.#pause(new Date(this.clock().getTime() + KEY_WAIT_MS), "clave de Gemini no válida");
        return "waiting";
      }
      if (answer.waitUntil) {
        this.#pause(answer.waitUntil, answer.reason);
        return "waiting";
      }
      if (answer.payload == null) {
        const bad = (this.badAnswers.get(id) ?? 0) + 1;
        this.badAnswers.set(id, bad);
        if (bad < MAX_BAD_ANSWERS) return "waiting";
        this.badAnswers.delete(id);
        return this.#fail(name, "Gemini no ha dado una respuesta válida en 3 intentos.", id);
      }
      ticket = toTicket(answer.payload);
      if (!ticket) return this.#fail(name, "No se ha encontrado ningún producto. ¿Es un ticket?", id);
      await this.inbox.add(id, ticket, archive);
      this.badAnswers.delete(id);
    }

    // Primero la copia comprimida completa; el original solo se borra cuando ya está en su sitio.
    const target = archiveName(ticket, id, this.clock());
    const folder = join(this.dir, DONE_DIR, target.month);
    await mkdir(folder, { recursive: true });
    const tmp = join(folder, `.${target.name}.tmp`);
    await writeFile(tmp, archive);
    await rename(tmp, join(folder, target.name));
    await unlink(path);
    return "read";
  }

  #pause(until, reason) {
    this.pausedUntil = until;
    this.log(`en pausa hasta ${until.toISOString()}: ${reason}`);
  }

  async #archived(id) {
    const root = join(this.dir, DONE_DIR);
    const entries = await readdir(root, { recursive: true }).catch((e) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    return entries.some((e) => e.endsWith(`_${id}.jpg`));
  }

  /** Aparta la foto con un .txt al lado que dice el motivo, para que se vea desde la propia carpeta. */
  async #fail(name, reason, id = Date.now().toString(36)) {
    const folder = join(this.dir, ERROR_DIR);
    await mkdir(folder, { recursive: true });
    const target = `${id}_${name}`;
    await rename(join(this.dir, name), join(folder, target));
    await writeFile(join(folder, `${target}.txt`), `${reason}\n`);
    return "failed";
  }
}
