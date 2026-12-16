# Mandar tickets a la carpeta compartida desde la app

Amplía `2026-12-16-tickets-carpeta-red-design.md`.

## Por qué

Para dejar fotos en la carpeta `Tickets` del NAS hoy hace falta el PC o una app de terceros con SMB en el
móvil. El usuario no quiere instalar nada más y quiere mandarlas también desde fuera de casa, sin VPN.

## Objetivo

- Desde Gastos, mandar una o varias fotos de tickets (cámara o galería) a la carpeta compartida sin
  esperar a Gemini. Se leen en la siguiente ejecución del NAS y aparecen en «Tickets por revisar».
- Que funcione en casa y fuera, también sin cobertura en ese momento.

**No es objetivo:** leer al momento (para eso sigue el escáner de siempre), enseñar en la app cuántas
fotos quedan en la cola, ni cancelar un envío.

## Enfoques

- **A. Cola en Firestore (elegido).** La app deja la foto comprimida en `ticketUploads`; el NAS la saca a
  la carpeta. Funciona desde cualquier sitio, sin permisos ni contraseñas nuevos.
- B. Cola en Storage: sin límite de 1 MiB, pero la cuenta de servicio del NAS necesitaría permiso de
  Storage, que el diseño original evitó, y hay más piezas.
- C. Leer en segundo plano en la app con la clave del móvil: gasta la cuota personal y no deja copia en
  `procesados`.
- Descartado: SMB desde la app. Fuera de casa exige VPN, una librería nueva y la contraseña del NAS en
  el móvil.

## Diseño

**Datos.** `households/{code}/ticketUploads/{id}`: `jpeg` (bytes) y `createdAt`. Las reglas actuales
(`households/{code}/**`) ya la cubren.

**App.**
- El diálogo del botón de la cámara de Gastos pasa a tener tres opciones: «Escanear con la cámara»,
  «Escanear desde la galería» y **«Mandar a la carpeta compartida»**. La tercera pregunta cámara o
  galería; la galería admite varias fotos (`PickMultipleVisualMedia`).
- Cada foto se reduce a 2000 px de lado largo (lo mismo que hace el NAS antes de mandarla a Gemini) y
  se comprime a JPEG bajando la calidad hasta quedar por debajo de 900 KB (el límite de un documento es
  1 MiB). La lógica del tamaño va en una función pura con tests.
- Se escribe con `set` sin esperar al servidor: sin red, Firestore lo guarda en el móvil y lo sube al
  volver la conexión. Mensaje: «N fotos mandadas. Aparecerán en Tickets por revisar en menos de una
  hora.» Textos en `strings.xml` con `plurals`.
- Repositorio nuevo `TicketUploadRepository` (o una función en `TicketInboxRepository`).

**Lector (`tools/tickets`).**
- Al empezar cada ejecución (y en cada pasada del modo bucle), antes de mirar la carpeta, vacía la cola:
  por cada documento escribe `app_<id>.jpg` en la carpeta (a un `.tmp` y luego `rename`) y después borra
  el documento. Si se apaga entre las dos cosas, la siguiente ejecución sobrescribe el mismo fichero; si
  ya se había leído, va a `errores` como foto repetida, sin gastar cuota.
- A partir de ahí es una foto más de la carpeta: dos miradas, Gemini, bandeja, `procesados` y `errores`.
- Si Firestore falla al vaciar la cola, se registra y se sigue con la carpeta.
- Tests con la cola simulada, como `inbox`.

**Despliegue.** Hay que copiar `tools/tickets` otra vez al NAS y ejecutar `docker compose build`. La tarea
del Programador no cambia.

## Decisiones mías (corregibles)

- La opción va dentro del diálogo del botón de la cámara, no como icono nuevo en la barra superior.
- 2000 px y 900 KB como tope.
- No se enseña en la app la cola pendiente: el aviso al mandar basta.

## Comprobado (2026-12-16)

Una foto mandada desde Gastos en el S25 (APK release) pasa por la cola, el NAS la recoge con la tarea
del Programador y aparece en «Tickets por revisar». Sin probar todavía: mandar sin conexión y una tanda
de varias fotos de la galería.
