# Tickets desde una carpeta compartida del NAS — diseño

Fecha: 2026-12-16

## Por qué

Los tickets se meten de uno en uno desde el móvil y cada lectura espera a Gemini. El usuario quiere
dejar las fotos en una carpeta de red y que se vayan leyendo solas según la cuota gratuita.

## Decisiones del usuario

- Cada ticket leído **se revisa en la app** antes de entrar en Gastos.
- La foto, una vez leída, **se mueve y se comprime** para que no ocupe.

## Anti-objetivos

- Que se pierda una foto: por falta de cuota, por un corte de red o porque se apague el NAS.
- Que se guarde un ticket sin revisar, o que la misma foto gaste cuota dos veces.
- Que se cobre algo, o que una tanda grande deje sin cuota a la app.

## No objetivos

- PDF y HEIC. Van a `errores` con el motivo.
- Aviso push cuando hay tickets por revisar. La bandeja se ve al entrar en Gastos.
- Que dos personas revisen el mismo ticket a la vez. Si pasa, sale como «posible duplicado».

## Enfoques

- **A (elegido): contenedor propio en el NAS (`tools/tickets`).** Está siempre encendido y tiene la
  carpeta al lado. Va aparte del notificador: usa librerías de imagen y un fallo suyo no debe
  dejar sin avisos a SNcount.
- **B: que la app lea la carpeta por SMB.** Solo funcionaría con la app abierta y en la red de casa.
- **C: GitHub Actions.** No llega a la carpeta.

## Flujo

1. El Programador de tareas de DSM lanza una ejecución cada 30 min (`--once`, con `flock` para que no
   se solapen) y termina: entre medias no ocupa memoria. Cada ejecución mira la carpeta dos veces con
   30 s entre medias, y una foto se coge si no ha cambiado (las copias por red tardan), de la más
   antigua a la más nueva. Una foto tarda como mucho 30 min en aparecer en la app (60 si se estaba
   copiando durante una ejecución).
2. Su id es el hash del contenido. Si ya está en `procesados`, va a `errores` sin gastar cuota.
3. Se endereza, se reduce a 2000 px y se manda a Gemini con el mismo prompt que la app (un test
   comprueba que no se separen) más el total impreso.
4. Se escriben juntos `ticketInbox/{id}` y `ticketInboxPhotos/{id}`.
5. La copia comprimida pasa a `procesados/AAAA-MM` y solo entonces se borra el original. Si el NAS se
   apaga entre el 4 y el 5, al volver ve que el ticket ya está y solo mueve la foto.

## Cuota

Google no publica las cifras de la cuota gratuita, así que no se fija un número: se interpreta el 429.

Las esperas solo duran lo que dura una ejecución: la siguiente lo vuelve a intentar, y con la cuota
agotada eso cuesta una llamada rechazada por modelo cada 30 min, sin cobrar. Las 3 respuestas
ilegibles se cuentan dentro de una misma ejecución, que repite la pasada hasta 3 veces.

| Respuesta | Qué se hace |
|---|---|
| 429 con `…PerDay…` | Ese modelo descansa hasta la medianoche de California; sigue otro |
| 429 por minuto | Espera lo que diga `RetryInfo` (1 min si no lo dice); al tercero seguido, una hora |
| 5xx o sin respuesta | Otro modelo; si fallan todos, 10 min |
| 401, 403 o clave no válida | Una hora, sin apartar fotos |
| Otro 4xx, o 3 respuestas ilegibles | La foto va a `errores` |

## Datos

`households/{code}/ticketInbox/{id}`: `store`, `date` ("YYYY-MM-DD" o null), `total`, `lines[]` (`name`,
`price`, `quantity`, `unit`, `productName`, `packSize`, `packUnit`) y `createdAt`.

`households/{code}/ticketInboxPhotos/{id}`: `jpeg` (bytes, como mucho 700 KB). Va aparte para que
escuchar la bandeja no descargue las fotos, y en Firestore y no en Storage para no dar otro permiso a
la cuenta de servicio. Las reglas actuales ya cubren las dos colecciones.

## App

- `InboxTicket` (lógica pura, con tests) y `TicketInboxRepository`.
- Gastos enseña «N tickets por revisar». Al tocar uno se abre la hoja de revisión de siempre, con los
  alias de la casa aplicados y un aviso si las líneas no suman el total impreso.
- El borrador lleva `inboxId`. Al guardar se quita de la bandeja; al salir sin guardar, sigue en ella.
- La foto se descarga a un temporal y sigue el camino normal: se sube a Storage al guardar.

## Comprobado (2026-12-16)

- La app compila; la verificación completa pasa (tests, lint y `app-release.apk` de 5,6 MB).
- Lectura real con la clave gratuita, desde Windows: 4 tickets leídos y archivados (126–152 KB cada
  uno). Gemini tardó unos 3 min por foto. La foto repetida, un PDF y una foto que no es un ticket
  fueron a `errores` con su motivo; solo esta última gastó una lectura.
- En el DS224+: la imagen se construye, `--check` pasa y la tarea del Programador lee un ticket.
  El contenedor usa unos 85 MiB mientras lee y nada entre ejecuciones.

## Pendiente de comprobar

- Probar la bandeja en el S25 con el APK release: revisar, guardar, descartar y que el escáner de
  la cámara siga igual.
- Que `flock` existe en DSM y evita dos ejecuciones a la vez.
- Los avisos de cuota agotada y de Gemini saturado con la API real.
