# Lector de tickets (NAS)

Lee las fotos que se dejan en una carpeta compartida del NAS. El Programador de tareas de DSM lo lanza
cada 30 minutos; cada foto de un ticket se lee con Gemini mientras quede cuota gratuita y aparece en
la app, en **Gastos → Tickets por revisar**. Nada entra en Gastos sin revisarlo.

Entre ejecuciones no hay nada en marcha. Una foto aparece en la app como mucho 30 minutos después de
dejarla (hasta 60 si se estaba copiando justo durante una ejecución): cada ejecución mira la carpeta
dos veces, con 30 s entre medias, y solo coge las fotos que no han cambiado, para no leer una a medio
copiar.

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
  California, las 09:00 en España casi todo el año). No hay que hacer nada. Cada ejecución lo vuelve
  a intentar con una llamada por modelo, que Google rechaza sin cobrar.
- Si Gemini está saturado (503), la foto espera a la siguiente ejecución.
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
   sudo docker compose run --rm -T snhome-tickets node src/index.mjs --check
   which flock
   ```
   `--check` comprueba la carpeta, Firestore y la clave sin leer ninguna foto. `which flock` tiene
   que dar una ruta; si no da nada, quita `flock -n /tmp/snhome-tickets.lock` del script del paso 7.
   No uses `docker compose up -d`: el contenedor no se queda en marcha.
7. **Programador de tareas:** Panel de control → Programador de tareas → Crear → Tarea programada →
   Script definido por el usuario.
   - General: nombre `snhome-tickets`, usuario `root`.
   - Programación: diariamente, cada 30 minutos, de 00:00 a 23:30.
   - Configuración de tareas, script:
     ```bash
     cd /volume1/docker/snhome-tickets && flock -n /tmp/snhome-tickets.lock /usr/local/bin/docker compose run --rm -T snhome-tickets
     ```
   `-T` hace falta porque la tarea no tiene terminal. `flock -n` evita que dos ejecuciones se pisen si una tanda grande tarda más de 30 minutos: la
   nueva no arranca y la foto se coge en la siguiente. Para probarla, selecciónala y pulsa
   **Ejecutar**; la salida se ve activando «Enviar detalles de ejecución por correo» o con
   «Guardar los resultados» en la configuración del Programador.

En Windows la carpeta es `\\NOMBRE-DEL-NAS\tickets`. En el móvil, cualquier gestor de archivos que
admita SMB; fuera de casa, con la VPN.

## En local

```bash
cd tools/tickets
npm install
npm test
```
