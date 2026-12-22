# Recuperación de vuelos en la Pi

El recolector programado y el manual usan hasta dos consultas simultáneas por lote. El intervalo mínimo entre inicios dentro de un proceso es un segundo. `FARES_REQUEST_GAP_SECONDS` permite aumentarlo. El planificador conserva el orden de salidas próximas primero, después de descartar fechas aún sin turno. Una pausa tiene prioridad sobre una consulta forzada.

## Activación

1. Confirmar que el proveedor autoriza la integración. Instalar juntos el adaptador, los servicios, el comando y la interfaz. Comprobar que los procesos de recolección comparten el mismo directorio de tarifas con acceso de escritura y reloj sincronizado.
2. Tras finalizar el lote activo, reiniciar el trabajador manual con la nueva versión. Dejar que el temporizador ejecute el siguiente ciclo ordinario. Consultar `journalctl -u edicius-airfare.service -u edicius-airfare-requests.service --since today`.
3. Ante verificación, consentimiento, HTTP 403 o 429 se activa `provider-paused` durante seis horas. Los envíos ya iniciados pueden terminar. Ante el estado interno 13 se activa `calendar-paused` durante una hora solo para calendarios. Los archivos ocultos con esos nombres, precedidos de punto, registran el inicio mediante su hora de modificación. Las pausas sobreviven a un reinicio y vencen automáticamente. La frecuencia normal de cada ruta sigue aplicando después de la pausa. Respetar cualquier espera más larga exigida por el proveedor, suspendiendo el temporizador y el trabajador si procede.
4. Revisar la cobertura diaria para salidas en los próximos 7 días y días 8 a 30 por ruta y moneda. Comparar fechas con precios recientes, errores y pendientes antes y después durante 24 horas. La vista de salidas muestra las ofertas diarias guardadas cuando falta la curva y etiqueta su cobertura parcial. Si existe una curva previa, muestra su fecha de captura más reciente. Los fallos no generan curvas ni precios cero.
5. Si persisten las denegaciones o el estado 13, suspender las consultas afectadas y revisar el acceso con el proveedor. Para revertir una regresión, detener la recolección y restaurar la versión anterior completa sin alterar el archivo de tarifas. Mantener la pausa antes de reanudar cualquier envío.

## Pruebas sin proveedor

Desde `services/api` ejecutar `python -m pytest tests/fares/test_google_verification.py tests/fares/test_calendar_pass.py tests/fares/test_calendar_adapter.py tests/fares/test_collect_command.py tests/fares/test_fares_endpoint.py tests/test_fare_collector_manual_concurrency.py tests/test_airfare_request_worker.py`. Desde `apps/web` ejecutar `npm test -- src/features/airfare/ui/AnalysisPanel.test.tsx src/features/airfare/AirfarePage.test.tsx`.
