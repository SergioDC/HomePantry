// Lógica pura: qué ficheros tocan, qué dice Gemini cuando se acaba la cuota y cómo queda el ticket.
// Sin disco, red ni Firebase para poder probarla con `node --test`.

const PHOTO = /\.(jpe?g|png|webp)$/i;
/** Temporales y metadatos de DSM, Windows y macOS: `@eaDir`, `._foto.jpg`, `~$…`, `Thumbs.db`… */
const IGNORED = /^([.@~#]|thumbs\.db$|desktop\.ini$)|\.(tmp|part|crdownload)$/i;

/** "photo", "other" (no es una foto que sepamos leer) o "ignore". */
export function fileKind(name) {
  if (IGNORED.test(name)) return "ignore";
  return PHOTO.test(name) ? "photo" : "other";
}

/**
 * Ficheros que no han cambiado desde la pasada anterior, del más antiguo al más nuevo. Una copia por
 * red tarda: leer un fichero a medias gastaría cuota en media foto.
 */
export function stableFiles(current, previous) {
  return current
    .filter((f) => {
      const before = previous.get(f.name);
      return before && f.size > 0 && before.size === f.size && before.mtimeMs === f.mtimeMs;
    })
    .sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
}

// --- Cuota ----------------------------------------------------------------------------------------

const pacific = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit",
});

/** La cuota diaria se renueva a medianoche de California (09:00 en España casi todo el año). */
export function nextQuotaReset(now) {
  const today = pacific.format(now);
  // Se busca el cambio de día en pasos de un minuto: así no hay que tratar aparte el horario de verano.
  let t = Math.floor(now.getTime() / 60_000) * 60_000;
  let step = 60 * 60_000;
  while (pacific.format(new Date(t + step)) === today) t += step;
  step = 60_000;
  while (pacific.format(new Date(t + step)) === today) t += step;
  return new Date(t + step);
}

/**
 * Interpreta el cuerpo de un 429. Google distingue el límite diario del de por minuto en
 * `QuotaFailure.violations[].quotaId` ("…PerDay…" o "…PerMinute…") y dice cuánto esperar en `RetryInfo`.
 */
export function parseQuotaError(bodyText) {
  let details = [];
  try {
    details = JSON.parse(bodyText)?.error?.details ?? [];
  } catch { /* cuerpo que no es JSON: se trata como límite corto */ }
  if (!Array.isArray(details)) details = [];
  const violations = details.flatMap((d) => (Array.isArray(d?.violations) ? d.violations : []));
  const daily = violations.some((v) => /perday/i.test(v?.quotaId ?? ""));
  const delay = details.map((d) => /^(\d+(?:\.\d+)?)s$/.exec(d?.retryDelay ?? "")?.[1]).find(Boolean);
  return { daily, retryMs: delay ? Math.ceil(Number(delay) * 1000) : null };
}

const DEFAULT_MINUTE_WAIT_MS = 60_000;
/** 429 seguidos sin que Google diga que es el límite diario: se deja descansar el modelo una hora. */
const MAX_SHORT_LIMITS = 3;
const HOUR_MS = 60 * 60_000;

/** Lleva la cuenta de qué modelos se pueden usar ahora. La cuota es por modelo: si uno se agota, sigue otro. */
export class ModelPool {
  constructor(models) {
    this.models = models.map((name) => ({ name, until: 0, shortLimits: 0 }));
  }

  available(now) {
    return this.models.filter((m) => m.until <= now.getTime()).map((m) => m.name);
  }

  /** Momento en que vuelve a haber algún modelo. */
  nextAvailable() {
    return new Date(Math.min(...this.models.map((m) => m.until)));
  }

  #get(name) {
    return this.models.find((m) => m.name === name);
  }

  ok(name) {
    this.#get(name).shortLimits = 0;
  }

  pause(name, until) {
    this.#get(name).until = until.getTime();
  }

  /** Aplica un 429. */
  limited(name, { daily, retryMs }, now) {
    const model = this.#get(name);
    if (daily) {
      model.shortLimits = 0;
      model.until = nextQuotaReset(now).getTime();
    } else if (++model.shortLimits >= MAX_SHORT_LIMITS) {
      model.shortLimits = 0;
      model.until = now.getTime() + HOUR_MS;
    } else {
      model.until = now.getTime() + (retryMs ?? DEFAULT_MINUTE_WAIT_MS);
    }
  }
}

// --- Ticket ---------------------------------------------------------------------------------------

const UNITS = new Set(["UD", "KG", "L"]);
const text = (v) => (typeof v === "string" ? v.trim() : "");
const positive = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;

/** "YYYY-MM-DD" si es una fecha real; si no, null. Que sea verosímil lo decide la app. */
export function isoDate(value) {
  const v = text(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v) ? v : null;
}

/** Respuesta de Gemini → ticket limpio. Null si no hay ninguna línea que sirva (no es un ticket). */
export function toTicket(payload) {
  const products = Array.isArray(payload?.products) ? payload.products : [];
  const lines = products
    .filter((p) => text(p?.name) && positive(p?.price))
    .map((p) => {
      const unit = text(p.unit).toUpperCase();
      const packUnit = text(p.packUnit).toUpperCase();
      const hasPack = positive(p.packSize) && (packUnit === "KG" || packUnit === "L");
      return {
        name: text(p.name),
        price: p.price,
        quantity: positive(p.quantity) ? p.quantity : 1,
        unit: UNITS.has(unit) ? unit : "UD",
        productName: text(p.productName),
        packSize: hasPack ? p.packSize : null,
        packUnit: hasPack ? packUnit : null,
      };
    });
  if (lines.length === 0) return null;
  return {
    store: text(payload.store),
    date: isoDate(payload.date),
    total: positive(payload.total) ? payload.total : null,
    lines,
  };
}

/** Nombre de la copia comprimida: "2026-12-14_Mercadona_1a2b3c4d5e6f.jpg". El id evita leerla dos veces. */
export function archiveName(ticket, id, now) {
  const date = ticket.date ?? now.toISOString().slice(0, 10);
  const store = (ticket.store || "Ticket")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "Ticket";
  return { month: date.slice(0, 7), name: `${date}_${store}_${id}.jpg` };
}
