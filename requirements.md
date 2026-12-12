# Requisitos de OJALÁ Ops Dashboard

El sistema existente conserva sus flujos de personal y gerentes, permisos por tienda, cierres, inventario, ventas y sus históricos. La recepción visual, las observaciones del detector, las estimaciones de tamaño, los conteos físicos revisados y los datos POS son fuentes diferentes; ninguna foto, track, acuse ni salida de IA crea un vaso físico único, una venta o un movimiento de inventario.

## Recepción nativa independiente

Las nuevas revisiones y fotografías deben poder recibirse por inbox con autoridad `ingestion_only` aunque la validación/finalización legacy esté retenida. La tienda se resuelve desde la credencial existente del servidor. El cliente conserva SQLite, identidad exacta, sobre fijado, creación condicional, deduplicación y readback durable antes de ACK. Una revisión nunca despachada puede intentar su primera creación condicional si falla con 5xx la consulta previa del acuse. Esto no convierte un error de lectura en ausencia ni autoriza reenvíos de operaciones ya despachadas o inciertas. Los holds de autorización 401/403 y las conciliaciones exactas siguen vigentes.

Los fallos de almacenamiento deben exponer únicamente etapa/código/status de una lista segura. Un 403/AccessDenied no significa que el objeto esté ausente. Ninguna respuesta pública contiene credenciales, imágenes privadas, documento completo o enlaces firmados.

## Cinco holds históricos de Store 1

La autorización del 11-dic incluye preparar y ejecutar por flujo administrativo la cancelación de los cinco holds del 5 al 9-dic, no su liberación como operaciones confirmadas. Su resultado SQL sigue siendo indeterminado. No se borran fotos, registros, revisiones ni metadatos originales y no se repiten finalizaciones.

La cancelación debe comprobar administrador de Store 1, el dispositivo autorizado, fecha, token, evento, ETag, bytes del ledger y fingerprint SQL exactos. Antes de la transición debe existir un respaldo privado inmutable verificado por lectura. El marcador terminal conserva el token y versión originales y registra actor, fecha, identidad de cancelación, respaldo y `sqlOutcome=indeterminate`. No equivale a COMMIT, ROLLBACK, aprobación humana ni validación.

Los escritores legacy deben estar detenidos/drenados explícitamente antes de la ejecución. Publicar una versión no prueba por sí solo que ya no existan instancias antiguas. Las mutaciones nuevas comprueban la propiedad del fence después de tomar el bloqueo SQL de la misma fila, para serializarse con la cancelación. Un resultado incierto de CAS nunca se reintenta automáticamente; se concilia solo por lectura exacta.

El ledger cancelado mantiene una cuarentena terminal para la validación legacy de ese día. Esto no bloquea la recepción independiente por inbox. Mantener esta protección evita repetir operaciones de resultado desconocido; no se ofrece eliminar autenticación, integridad o controles de seguridad para prometer ausencia absoluta de bloqueos.

## Procesamiento automático de fotos nuevas

Al confirmar una foto nueva del inbox se crea una tarea durable en la misma fila, identificada por tienda y evento. La recepción no espera al analizador ni depende de un ledger legacy. La ejecución automática debe continuar con el dashboard cerrado mediante un callback autenticado del programador de la aplicación; la tarea, lease y reintentos viven en almacenamiento durable, no en memoria del navegador. Una pérdida de acuse o un reinicio no crea otra foto ni repite una finalización legacy.

El procesador comprueba identidad, bytes, procedencia normalizada y coherencia con la zona de la tienda antes de validar evidencia. Solo conserva tamaños respaldados con confianza suficiente; mantiene unknown cuando falte evidencia. Los fallos temporales tienen reintentos acotados y los casos ambiguos conservan revisión administrativa. Nunca se sobrescriben decisiones o descripciones manuales con un resultado tardío.

Handoff Review distingue Recibida, En validación, Validada y Requiere revisión, sin convertir una validación automática en aprobación humana o entrega física. La acción Consultar estado del bloqueo es de solo lectura y distingue held/cancelled, ID de cancelación y legibilidad verificada del respaldo. El evento 1230061 tiene una vista previa individual separada: preparar esa vista no autoriza ejecutar su cancelación.

Las pruebas de aceptación se ejecutan fuera de producción con dos eventos nuevos, dashboard cerrado, pérdida de acuse, reintento y persistencia única. Las fotos y sus tamaños se miden como observaciones, por separado de entregas físicas revisadas y registros manuales/POS; ausencia, unknown o cobertura parcial nunca se sustituyen por cero ni por un conteo inventado.

## Operación y entrega

Conservar el mismo proyecto, repositorio, integración GitHub, dominio y visibilidad. Probar escrituras solo con dependencias aisladas, nunca con datos sintéticos en producción. No ejecutar los auxiliares Beelink dentro de WebDev ni reejecutar la migración 0018. La publicación, instalación en Beelink, cancelación real y recepción real se reportan por separado y solo como verificadas cuando exista evidencia de cada una.
