// Llamada a Gemini para un ticket, saltando de modelo según la cuota que le quede a cada uno.
import { parseQuotaError } from "./logic.mjs";

const BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const TIMEOUT_MS = 180_000;
/** Con un modelo saturado (503) se prueba otro; si están todos igual, se espera este tiempo. */
export const OVERLOADED_WAIT_MS = 10 * 60_000;
const MISSING_MODEL_WAIT_MS = 24 * 60 * 60_000;

/** Es la misma petición que hace la app (`RECEIPT_PROMPT`); un test comprueba que no se separen. */
export const RECEIPT_PROMPT = `Eres un asistente que extrae la lista de la compra de la foto de un
ticket de supermercado español. Devuelve TODOS los productos comprados
con estos campos:
- name: el nombre del producto tal y como aparece impreso.
- price: el importe final de esa línea (el total impreso, ya con los
  descuentos de esa línea aplicados; NO el precio por unidad).
- quantity y unit: cuánto se compró cuando el ticket lo indica
  ("2 x 1,25" es quantity 2 y unit UD; "0,850 kg x 3,99 €/kg" es
  quantity 0.85 y unit KG; los líquidos por litros, unit L). Si el
  ticket no lo indica, quantity 1 y unit UD.
- productName: el nombre genérico del producto en español, tipo y
  variedad, sin marca ni tamaño ni formato, con la primera letra en
  mayúscula ("ARANDANO 300GR" → "Arándanos", "LECHE ENT. HACENDADO 1L"
  → "Leche entera", "LECHE SEMI PASCUAL" → "Leche semidesnatada").
- packSize y packUnit: el peso o volumen de UNA unidad cuando el nombre
  impreso lo indica, en KG o L ("300GR" → 0.3 KG, "1,5L" → 1.5 L,
  "6X1L" → 6 L); omítelos si no aparece.
Devuelve además store: el nombre del supermercado o cadena que aparece en
la cabecera del ticket (por ejemplo "Mercadona" o "Lidl"), sin dirección
ni CIF; omítelo si no se lee con claridad.
Devuelve además date: la fecha de la compra impresa en el ticket, en
formato YYYY-MM-DD (en España se imprime como día/mes/año); omítela si
no se lee con claridad.
Ignora totales, subtotales, líneas de IVA, cambio, tarjeta/efectivo,
promociones sueltas y cualquier línea que no sea un producto comprado.`;

const TOTAL_PROMPT = `
Aparte de los productos, devuelve total: el importe total pagado que aparece impreso en el ticket;
omítelo si no se lee con claridad. Si la foto no es un ticket de compra, devuelve products vacío.`;

const SCHEMA = {
  type: "object",
  properties: {
    store: { type: "string" },
    date: { type: "string" },
    total: { type: "number" },
    products: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          price: { type: "number" },
          quantity: { type: "number" },
          unit: { type: "string", enum: ["UD", "KG", "L"] },
          productName: { type: "string" },
          packSize: { type: "number" },
          packUnit: { type: "string", enum: ["KG", "L"] },
        },
        required: ["name", "price"],
      },
    },
  },
  required: ["products"],
};

/** La foto tiene un problema: repetir la llamada no lo arregla. */
export class PhotoError extends Error {}
/** La clave no vale: no tiene sentido seguir gastando llamadas. */
export class KeyError extends Error {}

/**
 * Lee la foto con el primer modelo disponible. Devuelve `{ payload, model }`, o `{ waitUntil, reason }`
 * si ahora no hay ninguno ("cuota" o "saturado"). La foto se queda en la carpeta hasta entonces.
 */
export async function readTicket({ apiKey, pool, jpeg, fetchImpl = fetch, clock = () => new Date() }) {
  const body = JSON.stringify({
    contents: [{
      role: "user",
      parts: [
        { text: RECEIPT_PROMPT + TOTAL_PROMPT },
        { inlineData: { mimeType: "image/jpeg", data: jpeg.toString("base64") } },
      ],
    }],
    generationConfig: { responseMimeType: "application/json", responseSchema: SCHEMA },
  });

  let overloaded = false;
  for (const model of pool.available(clock())) {
    let response;
    try {
      response = await fetchImpl(`${BASE}/${model}:generateContent`, {
        method: "POST",
        // La clave va en la cabecera: en la URL acabaría en los logs de cualquier intermediario.
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      overloaded = true;
      continue;
    }
    if (response.ok) {
      pool.ok(model);
      return { payload: await parsePayload(response), model };
    }
    const errorText = await response.text().catch(() => "");
    if (response.status === 429) {
      pool.limited(model, parseQuotaError(errorText), clock());
    } else if (response.status >= 500) {
      overloaded = true;
    } else if (response.status === 404) {
      pool.pause(model, new Date(clock().getTime() + MISSING_MODEL_WAIT_MS));
    } else if (response.status === 401 || response.status === 403 || errorText.includes("API_KEY_INVALID")) {
      throw new KeyError(`Gemini: ${response.status}`);
    } else {
      throw new PhotoError(`Gemini rechazó la foto (HTTP ${response.status})`);
    }
  }
  if (overloaded) return { waitUntil: new Date(clock().getTime() + OVERLOADED_WAIT_MS), reason: "saturado" };
  return { waitUntil: pool.nextAvailable(), reason: "cuota" };
}

async function parsePayload(response) {
  try {
    const data = await response.json();
    const out = data.candidates?.[0]?.content?.parts?.filter((p) => !p.thought).map((p) => p.text ?? "").join("") ?? "";
    return JSON.parse(out);
  } catch {
    // Respuesta vacía, cortada o bloqueada: cuenta como intento fallido de esta foto.
    return null;
  }
}
