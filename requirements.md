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

## Cámara: detecciones y tamaños recibidos

La consulta administrativa `dashboard.localCupLedger` utiliza también el último lote confirmado del inbox de la tienda autenticada, dispositivo y fecha de negocio. Un índice privado monotónico fija la secuencia y SHA-256 de una revisión inmutable cuyo contenido, procedencia y acuse se verifican por lectura. La ingestión autenticada actualiza ese índice después de persistir y confirmar la revisión, sin modificar el ledger legacy ni sus reservas. Un lote existente puede incorporarse al índice solo después de verificar su identidad exacta; eso no reimporta observaciones ni fotos.

Se selecciona un solo conjunto completo de observaciones, no la concatenación del inbox con revisiones anteriores. La lectura administrativa no escribe ni acumula filas. La vista muestra el origen, secuencia y horas distintas de última recepción y última lectura del servidor, usando la zona de la tienda. Una fuente ilegible no significa ausencia; el fallback legacy se identifica como tal y no se presenta como último inbox confirmado. Se mantienen Sin clasificar, revisiones humanas y la separación de detecciones frente a entregas físicas.

El archivo real `visible-cups.jsonl` usa `observed_at`, `visible_cups` y `labels`. Son lecturas puntuales de escenas, sin identidad de copa ni pruebas de entrega: se reciben en una fuente privada separada por tienda, dispositivo y fecha local. El envío usa la credencial de máquina existente, conserva líneas y huellas originales, deduplica por dispositivo/hora y rechaza contenido distinto para la misma identidad. Las etiquetas sin etiqueta se muestran Sin clasificar; el cero explícito de una escena se conserva, pero la ausencia o error nunca se convierte en cero. No se suman escenas como total diario ni se usan sus etiquetas para reclasificar tracks del inbox. El emisor conserva un marcador durable antes del envío y concilia un acuse perdido por lectura sin reenvío ciego. Publicar el código o enviar el archivo adjunto desde Sandbox no prueba que el nuevo emisor esté instalado o corriendo automáticamente en Beelink.

El panel destaca el total de la última escena de la fecha seleccionada, su hora local y el desglose Chico, Mediano, Pint, Litro y Sin clasificar, incluyendo todos los vasos sin talla en el total. Dos escenas consecutivas de 10 mantienen 10 visibles y una escena posterior de 5 cambia el total a 5. Conserva el historial y las etiquetas originales; refresca cada cinco segundos sin mutaciones. La recepción de una nueva escena confirma persistencia, no exactitud del detector ni entregas físicas.

Las fuentes opcionales `dashboard.glassObservations` y `dashboard.localCupLedger` devuelven estados explícitos disponible, ausencia confirmada o lectura no verificable. Solo un GET de objeto realmente 404 puede representar ausencia; 403, fallos del firmador, interrupciones, corrupción y holds no representan registros vacíos ni ceros. La UI y cualquier comparación consumidora verifican esos estados antes de acceder a cifras; las fuentes conservan la tienda de la sesión administrativa y no elevan permisos. Los diagnósticos y logs contienen únicamente etapa, código permitido y HTTP, nunca URLs firmadas, claves, imágenes ni cuerpos de errores privados.

La ingestión de escenas usa la identidad existente dispositivo/hora y conserva bytes, hashes y recepción originales al reintentar. Un avance concurrente del documento diario puede confirmar el acuse solo mediante lectura fuerte íntegra que conserve todas las filas candidatas exactas. Una respuesta perdida o un fallo transitorio posterior a escritura se concilia mediante lectura acotada, nunca mediante un segundo PUT a ciegas. Sin prueba durable no se genera acuse. Los ensayos de persistencia, respuesta perdida, reintento y deduplicación se ejecutan fuera de producción; los controles reales se verifican sin reenviar datos.

## Operación y entrega

Conservar el mismo proyecto, repositorio, integración GitHub, dominio y visibilidad. Probar escrituras solo con dependencias aisladas, nunca con datos sintéticos en producción. No ejecutar los auxiliares Beelink dentro de WebDev ni reejecutar la migración 0018. La publicación, instalación en Beelink, cancelación real y recepción real se reportan por separado y solo como verificadas cuando exista evidencia de cada una.
