# Lector de tickets (NAS)

Vigila una carpeta compartida del NAS. Cada foto de un ticket se lee con Gemini mientras quede cuota
gratuita y aparece en la app, en **Gastos → Tickets por revisar**. Nada entra en Gastos sin revisarlo.

Diseño: `docs/superpowers/specs/2026-12-16-tickets-carpeta-red-design.md`.

```
tickets/
├── IMG_1234.jpg                 ← se dejan aquí; esperan hasta que se leen
├── procesados/2026-12/          ← copia comprimida: 2026-12-14_Lidl_1a2b3c4d5e6f.jpg
└── errores/                     ← lo que no se pudo leer, con un .txt que dice por qué
```

- Admite JPG, PNG y WebP. HEIC y PDF van a `errores`.
- La misma foto copiada dos veces no se lee dos veces. Para releer una, borra su copia de `procesados`
  y vuelve a dejar la original.
- El original se borra cuando la copia comprimida ya está en `procesados`.

## Cuota

- Una foto cada vez, con 15 s entre una y otra.
- La cuota de Gemini es por modelo: si uno la agota, sigue con el siguiente de `GEMINI_MODELS`.
- Si se agotan todos, las fotos esperan en la carpeta hasta que se renueva (medianoche de
  California, las 09:00 en España casi todo el año). No hay que hacer nada.
- Si Gemini está saturado (503), espera 10 minutos.
- No usa `gemini-3.8-flash`, el modelo por defecto de la app y de `tools/offers`, para no dejarlos sin
  cuota. Si cambias el modelo en los Ajustes de la app, revisa esta lista.

**La clave tiene que ser de un proyecto sin facturación.** El programa no sabe si una clave es de pago:
con facturación activada, Google cobraría en vez de devolver el error de cuota.

**El repo es público.** Los logs solo llevan recuentos. No añadas logs con productos, importes,
nombres de fichero ni el código de casa.

## Instalación en el DS224+

1. **Carpeta:** Panel de control → Carpeta compartida → Crear → `tickets`. Da lectura y escritura a
   los usuarios de la casa y al usuario que pondrás en `PUID`. El permiso tiene que estar puesto al
   usuario, no solo a su grupo.
2. **SMB:** Panel de control → Servicios de archivos → SMB → activar.
3. Copia `tools/tickets` a `/volume1/docker/snhome-tickets`, sin `node_modules`.
4. Crea `secrets/sa.json`. Sirve la misma cuenta de servicio del notificador (`snhome-notifier`): no
   hacen falta más permisos.
5. Crea `.env` a partir de `.env.example`.
6. Por SSH:
   ```bash
   cd /volume1/docker/snhome-tickets
   sudo chown 1026:100 secrets/sa.json && sudo chmod 400 secrets/sa.json
   sudo chmod 600 .env
   sudo docker compose build
   sudo docker compose run --rm snhome-tickets node src/index.mjs --check
   sudo docker compose up -d
   ```
   `--check` comprueba la carpeta, Firestore y la clave sin leer ninguna foto.

En Windows la carpeta es `\\NOMBRE-DEL-NAS\tickets`. En el móvil, cualquier gestor de archivos que
admita SMB; fuera de casa, con la VPN.

## En local

```bash
cd tools/tickets
npm install
npm test
```
