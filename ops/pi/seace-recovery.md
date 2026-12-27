# Recuperación de SEACE en la Pi

## Activación

El buscador de procesos comparte la espera entre tareas manuales y programadas.
Una respuesta HTTP 403, 429 o 503 activa una espera inicial de 30 minutos.
Si el rechazo se repite, la espera local aumenta a 1, 2, 4 y finalmente 6 horas.
Un `Retry-After` mayor tiene prioridad, incluso si supera seis horas. La próxima
consulta se realiza en el siguiente turno normal después del vencimiento. No se
crea un temporizador adicional. Un ciclo completo de procesos reinicia la espera.

Conservar `prod2-cooldown-until` (fecha límite Unix) y `prod2-cooldown-step`
(nivel de espera) bajo el bloqueo compartido. Se respetan los vencimientos de
versiones anteriores. Un intento rechazado falla y se registra con `status_http`.
Un turno programado con `deferred=cooldown` omite procesos sin registrar otra
consulta fallida. Comprobar también la última sincronización de procesos en
`seace_sync_state`. Una solicitud manual incompleta sigue informando un fallo.
Los contratos y avisos mantienen su programación independiente.

Verificar los archivos activos con `systemctl show -p BindReadOnlyPaths` en
las tres unidades de recolección. Desplegar juntos `scripts/seace-collect.py`,
`services/seace/incremental.py`, `refresh.py`, `publish.py` y
`vendor/seace_mcp/server.py` de la misma versión. Un montaje de una versión
anterior puede ocultar el contenido del directorio de la publicación.
Si persiste el rechazo, consultar el canal oficial del OECE sobre el acceso
a convocatorias vigentes y los límites permitidos.

Probar primero con una copia aislada. Conservar la versión previa del código y del temporizador y comprobar si hay reemplazos con `systemctl cat edicius-seace-scheduled.timer edicius-seace-scheduled.service`. La versión activa debe incluir el nuevo `scripts/seace-collect.py`. Instalar el archivo de temporizador del mismo cambio, recargar systemd y reiniciar solo el temporizador tras finalizar el ciclo en curso.

```sh
sudo install -m 0644 ops/pi/systemd/edicius-seace-scheduled.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl restart edicius-seace-scheduled.timer
systemctl list-timers 'edicius-seace-*'
journalctl --since today -u edicius-seace-scheduled.service -u edicius-seace-notices.service -u edicius-seace-requests.service
```

La tarea principal comienza al minuto 03 y ocho minutos después del arranque. Los avisos siguen cada cinco minutos. Una espera local de hasta 90 segundos solo intenta adquirir el bloqueo. Buscar `waiting=lock_busy`, `status=resumed` y `deferred=lock_busy`. El código 75 indica que un ciclo programado no pudo empezar. Si persiste, revisar la duración de la tarea en curso antes de reprogramar el trabajo omitido. Las solicitudes manuales pendientes se conservan para la siguiente revisión de cola. Cada fuente registra su propio resultado. Si una falla, la tarea agrupada informa error después de intentar las demás. Ante un 403 repetido, solicitar acceso al proveedor y evitar reintentos manuales. Para revertir, restaurar unidad y versión anteriores y recargar el temporizador.

## Conciliación sin contactar a SEACE

1. Conservar una copia de PostgreSQL y los archivos del mismo periodo. Ejecutar `ops/pi/local/snapshot-collectors.sh` desde una instalación que incluya el lector actualizado en `$HOME/.local/share/edicius-hq/app/ops/pi/local`. Confirmar en el archivo comprimido la presencia de `seace/data.js` para procesos, `seace/minor-data.js` para contratos y `seace/minor-notices.js` para avisos. Usar una captura confiable e inmutable, con permisos restringidos.
2. Restaurar primero en una base aislada. Establecer mediante la configuración privada del entorno `EDICIUS_OWNER_ID` y `SEACE_RESTORE_DSN` del destino. Usar un rol con acceso de lectura completo para ese propietario. La aplicación requiere además INSERT en `public.seace_records`. Verificar destino, identidad y permisos. El programa no usa la conexión habitual de producción.
3. Usar Python del entorno API con psycopg 3 y MCP. Ejecutar desde el repositorio. Las fechas son inclusivas en Lima y deben pertenecer a un año. El año explícito permite recuperar 2026 después del cambio de año.

```sh
umask 077
services/api/.venv/bin/python scripts/seace-reconcile.py /ruta/segura/seace/minor-data.js --kind contracts --region Arequipa --start 2026-01-01 --end 2026-12-22 --details > plan.json
```

4. Revisar los totales mensuales y las claves de ambos lados. Para contratos se usa la firma, para avisos y procesos la publicación. Repetir con periodos acotados desde el 10 de noviembre si procede. Las filas `db_outside_dates` incluyen fechas inválidas o fuera del intervalo pese a la etiqueta de año. Las claves diferentes con igual identidad y las versiones discrepantes requieren revisión independiente. Nunca compartir el archivo de detalle sin comprobar su contenido.
5. Tras validar cada alta, repetir exactamente el comando añadiendo `--apply DIGEST` con el valor de `plan` de la vista previa y un archivo de salida diferente. El plan corresponde a ese destino lógico y sus altas. Cualquier cambio en los candidatos requiere una nueva revisión. La operación usa una sola transacción, solo inserta claves ausentes y conserva la fecha de la captura. No cambia registros existentes, marcas de progreso ni archivos. Una nueva vista previa debe mostrar cero altas. Si faltan registros en ambas copias, solicitar un histórico autorizado.
6. Validar recuentos, fechas y documentos de la copia aislada. Para producción, obtener una copia recuperable reciente, repetir la vista previa con el destino correcto, revisar y aplicar durante una ventana sin escrituras del recolector. Ante inconsistencias suspender la importación y revisar el respaldo en aislamiento. Conservar los identificadores del lote para revisar cualquier reversión sin eliminar actualizaciones posteriores.
