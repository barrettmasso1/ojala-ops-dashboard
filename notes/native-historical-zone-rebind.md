# Reparación histórica nativa con reserva CAS del ledger

La reparación cambia únicamente el snapshot de zona del servidor y su auditoría. No modifica la fotografía, el JSON original de captura, la normalización, la revisión humana, las ventas ni los conteos. Requiere una sesión administrativa real de Store1; tienda y administrador se derivan en servidor. No existe endpoint de reparación con credencial de máquina ni polígono, prueba o rol aportados por cliente.

## Vista previa y ejecución

`storeAdmin.previewNativeHistoricalPhotoZoneRebind` es una mutación de solo lectura con `{deviceId,eventIds}`: entre 1 y 25 IDs persistidos distintos. Deriva día y observación de cada fila y compara originales con la zona activa. Devuelve `eligible`, `already_repaired` o `blocked`, y `commitInput` solamente cuando es elegible. Una fila que ya usa la geometría activa no necesariamente posee auditoría de reparación ni validación automática.

`storeAdmin.commitNativeHistoricalPhotoZoneRebind` recibe literalmente el `commitInput`: eventId, deviceId, businessDate, observationId, expectedRowFingerprint, expectedActiveZoneFingerprint y expectedActiveZoneVersion. No se infiere un lote diario de fotografías ni se fuerzan decisiones para superar controles.

El fingerprint del evento abarca todas sus columnas crudas: originales, imagen, source, snapshot, recepción/captura, revisiones, análisis, retries y leases. El fingerprint de zona abarca geometría exacta, versión, identidad y timestamps. Son expectativas de comparación, no autorización ni sustitutos de la prueba original.

## Protección del objeto y SQL

La revisión de concurrencia de e17139f4 demostró una carrera: otra publicación legítima del ledger podía excluir una observación después del GET y antes del commit SQL. Los locks de SQL y un recheck de ETag solos no protegían esa elegibilidad.

El nuevo protocolo `ojala_local_ledger_object_fence_v1` reserva **el mismo objeto** de ledger. El servidor valida envelope y documento, genera un UUID nuevo sin vencimiento, y publica metadata estricta `serverFence.state=held` mediante PUT S3 directo con `If-Match` del ETag observado. Exige ACK HTTP200 con ETag fuerte y lectura exacta de los bytes y UUID recién publicados. Un GET de CDN anterior no pudo contener ese UUID y nunca autoriza SQL. Una respuesta perdida, caché antigua o resultado incierto no autoriza la transacción.

Todos los writers nativos identificados usan `saveLocalLedger`. Rechazan un hold y conservan el marker `released` en futuras revisiones. Un PUT anterior ya despachado pierde CAS frente al ETag fenced. El envío idéntico también comprueba CAS antes de emitir recibo: una CDN antigua no puede confirmar indebidamente el ledger. Los parsers legacy estrictos rechazan la metadata nueva; los writers compatibles deben estar desplegados antes de reparar. Otros namespaces no son este ledger.

Bajo la reserva, el reparador usa solamente la observación fijada. La transacción bloquea primero la zona activa, luego la fila Store1/evento con `FOR UPDATE`. Revalida originales, elegibilidad y fingerprints, actualiza snapshot y auditoría, y comprueba la fila cruda. Mantiene la reserva hasta que la promesa transaccional confirme COMMIT y una lectura SQL posterior confirme fila y recibo.

Solo entonces libera con CAS del ETag y UUID propietarios, conservando un marker `released` único y permanente. No vuelve a los bytes anteriores, para evitar ABA y la aceptación de PUTs antiguos. No hay leases, expiración, robo de reserva, release en catch/finally ni reintento automático de SQL.

No es una transacción distribuida MySQL/S3. El protocolo serializa writers cooperantes; no acredita políticas de bucket, Object Lock, ni protección contra writes, borrados o restauraciones externas. La firma/destino S3 se valida antes de cada PUT; la documentación y los fixtures no equivalen a un CAS real ya ejecutado.

## Desenlaces e interfaz

El resultado conserva `disposition: rebound | already_repaired` y agrega `sqlOutcome: committed_readback_confirmed` y `objectFence`.

- `objectFence.state=released`: SQL y liberación leídos de vuelta; el lote puede continuar.
- `objectFence.state=committed_but_fenced`: SQL confirmado, liberación no confirmada. Incluye fenceToken y blockerCode. La interfaz conserva el éxito SQL y detiene el lote; no vuelve a ejecutar ni ofrece liberar automáticamente.
- Adquisición o SQL inciertos: error controlado con token de reserva. Puede existir un hold o un PUT tardío que lo instale. No se asume cancelación por timeout. La conciliación requiere evidencia del desenlace; no basta esperar una lease.

Una vista previa nueva puede comprobar estado, pero no roba ni libera holds. Si la liberación fue confirmada, un replay exacto devuelve `already_repaired` sin otra escritura SQL. Si el hold sigue incierto, no se permite repetir.

## Originales y auditoría

Se exige fila nativa JPEG ya vinculada, `pending_review`, attempts0, ambas revisiones humanas null, sin lease activo ni token no vacío. Notas y descripciones se preservan, no autorizan reparar. Otro analysisEvidenceJson no se sustituye.

Se revalida la normalización desde bytes/hashes originales de sidecar y zona, significado, dimensiones, imagen, evento y captura. El polígono original normalizado debe coincidir con la zona activa configurada independientemente. No se reconstruyen originales para fabricar coincidencia.

Solo cambian zoneId, zoneGeometryVersion, zoneGeometryJson y la auditoría dedicada analysisEvidenceJson. updatedAt se fija al valor original. Identidad, MIME/key/hash de foto, JSON original, procedencia, timestamps, decisiones, motivos, señales, retries/leases y conteos se preservan.

La auditoría estricta `historicalZoneRebindAudit` reside en la fila existente, sin migración. Sus entradas ligan administrador, momento, fingerprints, snapshots before/after y `ledgerVersionBinding`: sequence, documentSha256, recordRevision, payloadSha256, observationId, ETags, UUID y operationSha256. Las auditorías históricas sin binding opcional siguen válidas. No se reutilizan tablas de cierres o inventario como auditoría.

## Finalización nativa independiente

Reparar no aprueba. Toda invocación de `db.finalizeLocalCupEvidence`, tanto desde submit como desde finalize, adquiere su propia reserva antes de SQL. No confía en el proof anterior guardado en JS: reconstruye desde la observación fijada y compara contenido semántico. Una exclusión o cambio de prueba entre la lectura del router y el fence rechaza la aprobación.

El finalizador conserva locks, fingerprint completo, revisiones y auditoría histórica. Su proof nuevo contiene binding estricto de versión del ledger. Mantiene la reserva hasta COMMIT y lectura SQL posterior. Un release incierto devuelve fila confirmada y nativeObjectFence; el router publica el recibo confirmado, informa objectFence y marca retryable=false. No hay fence anidado ni doble SQL.

Los procesos de una versión anterior ya in-flight no adquieren mágicamente el nuevo protocolo. Antes de una operación real se debe comprobar el despliegue compatible y conciliar/drenar consumidores antiguos por mecanismos documentados. No se atribuye al cambio de código revocación retroactiva de instrucciones SQL en ejecución.

## Verificación real pendiente

Los fixtures prueban intercalados, CAS, UUID/CDN, timeout/crash sin expiración, SQL incierto, release incierto, preservación y replay. No crean objetos, fotografías ni filas de prueba en producción.

La zona Store1 versión2 guardada por el usuario se verificó por SELECT el 2026-12-06; no se guardó otra vez. Las tres filas 1200013/1200021/1230003 estaban intactas y pendientes. El desarrollo no implica reparación ejecutada. Para operar se exige auth.me administrativo Store1 real, vista previa actual, primera fotografía, readback completo de originales/revisiones, y únicamente después continuar. La recepción, aprobación de una imagen y clasificación provisional no son conteos físicos únicos ni ventas.
