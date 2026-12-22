# Auditoría de documentos

En la consola de Neon identificar el proyecto, el plan y el intervalo de facturación. Revisar Usage y contrastar cómputo, almacenamiento y transferencia con los límites que muestre el plan. Registrar recurso, consumo y fecha de renovación si corresponde. El error de cuota por sí solo no identifica la causa. No contratar capacidad ni ejecutar importaciones como parte del diagnóstico.

Usar preferiblemente dos restauraciones aisladas del mismo periodo. Verificar que son destinos distintos y que ambos roles de lectura ven todas las filas del propietario en edicius_owners, finance_documents y app_documents, incluida la política RLS. Configurar EDICIUS_OWNER_ID, PI_AUDIT_DSN y NEON_AUDIT_DSN desde secretos privados, con TLS verificado para conexiones remotas. Usar Python con psycopg 3 y ejecutar `python scripts/pi-db/document_audit.py`.

Las consultas solo leen claves, revisiones, fechas y huellas de contenido. La salida agrupa por tabla y estado. Una tabla vacía puede señalar falta de visibilidad. Los estados ahead indican una revisión superior con fecha igual o posterior. Las fechas invertidas o las revisiones iguales con contenido distinto requieren conciliación manual. Las dos lecturas no son simultáneas. Confirmar cualquier diferencia en copias estables antes de decidir cómo recuperar datos. No se escriben filas ni se exportan claves o contenidos.
