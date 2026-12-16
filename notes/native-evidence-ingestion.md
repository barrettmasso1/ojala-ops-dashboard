# Recepción independiente de evidencia nativa

Este cambio permite conservar nuevas fotografías y revisiones del dispositivo aunque la validación del ledger nativo anterior tenga un `serverFence` retenido. El acuse de recepción tiene autoridad `ingestion_only` y estado `recibido_sin_validar`: confirma persistencia, no validación. La solicitud de ingreso no ejecuta IA. Para fotos NUEVAS se crea, en el mismo UPDATE que adjunta la imagen, una tarea durable de análisis visual independiente del ledger. Ni el ingreso ni la tarea adelantan el ledger nativo o crean pruebas de CV, conteos físicos, ventas o revisiones humanas.

## Rutas y acuses

`frigate.evidenceIngestionCapabilities` anuncia el protocolo `ojala_native_evidence_ingestion_v1`. Las capacidades antiguas `frigate.localLedgerCapabilities` y `frigate.localEvidenceCapabilities` añaden `durableIngestionProtocol` con ese valor. Los trabajadores seleccionan la nueva vía solo después de verificar las capacidades. Conservan el protocolo anterior cuando el servidor no anuncia el nuevo.

Todas las rutas de datos usan la credencial de máquina existente. La tienda se resuelve en el servidor; el cliente no elige el tenant. Las rutas conservan el límite de autenticación existente.

- `frigate.ingestLocalCupObservationBatch` recibe `{apiKey, sequence, documentJson, documentSha256}`. Conserva una revisión completa e inmutable en el namespace privado `native-evidence-inbox/v1/store-{id}/{device}/{day}/revision-{sequence}.json`. Su acuse usa `ojala_native_observation_inbox_receipt_v1`.
- `frigate.localCupObservationInboxReceipt` recibe solo `{apiKey, deviceId, businessDate, sequence, documentSha256}`. Lee esa revisión exacta; no escribe ni recibe el documento otra vez.
- `frigate.ingestLocalCupEvidence` recibe el sobre fotográfico nativo existente más `sourceObservationJson`. Valida la identidad, fecha local, captura, prueba de normalización y SHA-256 del JPEG. Su acuse usa `ojala_native_evidence_inbox_receipt_v1`.
- `frigate.localCupEvidenceInboxReceipt` recibe el mismo sobre sin `imageDataUrl`. Concilia la identidad original con dos lecturas SQL y no necesita leer el ledger retenido.

El lote contiene afirmaciones del emisor, no validación nativa. La fotografía fija el SHA-256 de los bytes exactos de `sourceObservationJson`. Una clasificación posterior se recibe como una nueva revisión del lote; no cambia el sobre fijado de una foto ya enviada.

## Lectura Cámara del último inbox confirmado

La ingestión de un lote confirmado registra después su identidad exacta en `private/native-observation-inbox-latest/v1/store-{id}/{device}/{day}.json`. El índice contiene solamente scope, secuencia, SHA-256 y recepción original. Su creación y avance usan CAS directo S3 y readback completo; nunca retrocede, no acepta otro hash para la misma secuencia y no modifica las revisiones originales ni el ledger retenido. Si falla el registro del índice, la ruta informa el fallo; la revisión puede estar persistida y su acuse exacto sigue siendo independiente. No reenviar por incertidumbre. La conciliación del índice requiere registrar la identidad verificada, no reimportar el lote.

`dashboard.localCupLedger` toma tienda desde la sesión administrativa y selecciona una sola snapshot. Lee índice → revisión completa validada dos veces → índice otra vez; un movimiento concurrente obliga a una relectura acotada. No concatena revisiones ni consulta legacy cuando hay inbox confirmado. Sin índice usa legacy etiquetado, sin afirmar ausencia de revisiones no indexadas; un 403 o error nunca se interpreta como ausencia. La query no hace PUT, SQL de escritura, análisis ni conteos físicos.

Su respuesta opcional usa `availability: available|absent|unavailable`. `absent` exige ausencia confirmada de índice y legacy; si el inbox no se puede leer, un legacy ausente no prueba ausencia de recepción. Si legacy válido sirve de respaldo tras error inbox, mantiene ese diagnóstico y origen explícitos. Un estado ilegible no contiene contadores. `dashboard.glassObservations` aplica la misma distinción: objeto 404 confirmado, documento disponible o lectura ilegible con `records:null,total:null`. Los recibos de máquina mantienen su contrato anterior. Logs de ambos lectores registran solo diagnóstico permitido; no cuerpos de errores, URLs, credenciales o imágenes.

El panel muestra origen, autoridad `ingestion_only`, secuencia, SHA-256, última recepción y última lectura UTC real del servidor convertidas a la zona de la tienda. Conserva cada fila Sin clasificar. Las detecciones sin tamaño se muestran separadas del desglose de observaciones utilizables: un track sin evidencia de la misma escena permanece visible, pero no aumenta un tamaño utilizable ni representa una entrega física.

Las revisiones anteriores al índice requieren conciliación puntual con secuencia y SHA exactos conocidos. El registro de esa metadata no prueba instalación de un cliente ni transmisión automática. La vía del detector sigue siendo `NativeHttp` → `frigate.ingestLocalCupObservationBatch` más acuse exacto. Las escenas del JSONL real usan la fuente separada descrita abajo; nunca inventar identidad de copa, timestamps, tamaños o semántica de entregas a partir de ellas.

## Lecturas reales de copas visibles

El archivo recibido utiliza exactamente `observed_at`, `visible_cups` y `labels`. `frigate.ingestVisibleCupReadings` recibe `{apiKey,deviceId,jsonlText}`, deriva la tienda de la credencial existente y separa las fechas mediante su zona horaria. Guarda líneas y SHA-256 originales en `private/visible-cup-readings/v1/store-{id}/{device}/{day}.json`, con autoridad `visible_snapshot_only`. La identidad es dispositivo/hora de escena: replay idéntico conserva recepción y filas; otra cuenta o etiquetas para esa hora es conflicto. CAS y lectura fuerte íntegra son obligatorios. Si otro envío añade filas entre PUT y GET, solo se confirma cuando el documento validado conserva todas las filas candidatas exactas, incluida recepción original; ni una fila faltante ni un cambio de contenido confirma el acuse. Nunca genera tracks, imágenes, entregas físicas, ventas ni suma escenas.

Si el primer GET de un objeto nuevo es ilegible, la ingestión puede intentar únicamente `If-None-Match: *` en S3. No interpreta un 403 como ausencia: un objeto existente causa conflicto y queda intacto, mientras que una creación confirmada requiere GET fuerte y contenido candidato íntegro antes de ACK. Una respuesta incierta del PUT o un GET transitorio posterior se concilia mediante lecturas acotadas, sin otro PUT a ciegas. Metadatos débiles, corruptos o sin lectura independiente confirmada siguen siendo errores. El cliente solo permite primer envío ante prereceipt 5xx tras negociar capacidades y cuando no hay despacho previo; los marcadores unknown/acknowledged y 401/403 nunca habilitan reenvío.

`frigate.visibleCupReadingsCapabilities` anuncia este contrato. `frigate.visibleCupReadingsReceipt` consulta `{apiKey,deviceId,businessDate}` sin escribir. `dashboard.visibleCupReadings` usa sesión administrativa, tienda y fecha seleccionada y alimenta un panel separado dentro de Cámara. El cero escrito en una escena es válido; ausencia o error no es cero. Sin etiqueta se presenta Sin clasificar sin cambiar la etiqueta original ni reclasificar observaciones inbox.

El total principal y su desglose son de la última escena de la fecha elegida, no del día acumulado: 10 → 10 → 5 muestra 10 → 10 → 5. Incluye Sin clasificar en el total y conserva historial, hora de escena, última recepción y zona de tienda. Consulta cada segundo sin escrituras, con la misma política de las otras secciones activas de vasos; esto no garantiza captura ni envío del dispositivo cada segundo. Una lectura real cero no se sustituye por ausencia. Los diagnósticos históricos de HTTP500 deben separar los fallos reproducidos en pruebas de una causa probada en logs del runtime; una reproducción aislada no identifica por sí sola un incidente anterior.

El helper `beelink/local-cup-engine/visible_cups_sync.py` reutiliza `NativeHttp`, origen aprobado y archivo privado de credencial. Antes del primer envío crea un marcador durable local; ante ACK perdido solo concilia lecturas exactas. Un 401/403 conserva el bloqueo, no reintenta ciegamente ni cambia credenciales. Es un helper de una ejecución: no instala ni inicia daemon, scheduler, servicios o configuración Beelink. El operador existente puede integrarlo con su archivo/configuración reales usando `--config`, `--file` y `--timezone`; no ejecutar el helper en WebDev. Las pruebas se importan desde una copia externa con red simulada.

## Persistencia y privacidad

Los documentos utilizan el adaptador de almacenamiento oficial Forge/S3, limitado a la tienda y a operaciones de creación condicional. Una revisión existente nunca se actualiza. El acuse exige ETag fuerte y lectura del objeto completo con la identidad exacta.

El JPEG usa una clave determinista que incluye tienda, evento y SHA-256 completo. El PUT directo firmado de S3 lleva `If-None-Match: *`. Un HTTP 409/412 solo permite leer y verificar el objeto; nunca confirma por sí mismo la recepción. Antes de adjuntar la clave a SQL se verifica el contenido mediante GET privado y SHA-256. No hay almacenamiento de producción en filesystem ni modificación del helper genérico `storagePut`.

La unión de imagen y fila SQL es condicional a identidad, imagen vacía, estado pendiente, cero intentos y ausencia de revisión o lease. La lectura posterior debe coincidir. Una fila nativa original que ya tiene imagen se devuelve sin reprocesarla ni modificar sus decisiones.

El proxy público rechaza tanto `native-evidence-inbox` como `native-evidence-inbox-images`. La bandeja autenticada existente mantiene la autorización por tienda y firma privada de las imágenes. Los procesadores genéricos de IA, sus claims y finalizers excluyen expresamente el origen inbox.

## Procesamiento durable de nuevas fotos

La tarea `ojala_native_inbox_task_v1` vive en `analysisEvidenceJson.nativeInboxTask`, con ID estable `native-inbox:{storeId}:{eventId}`, hash de la imagen, origen y hash de metadatos originales. La actualización de imagen y tarea es atómica en SQL. Un replay no resetea tarea, intentos o revisión. Las fotos históricas sin ese marcador no se incorporan automáticamente.

El callback publicado `/api/scheduled/native-inbox-analysis` se ejecuta por Heartbeat cada cinco minutos, independientemente del dashboard abierto. Verifica JWT de la plataforma, proyecto, expiración e identidad `taskUid` mediante introspección y un registro privado durable. El cuerpo de la llamada no decide tienda o evento. El registro se crea una sola vez después de confirmar la publicación del handler, con PUT condicional y lectura exacta; fallo de registro o de autenticación no modifica fotos.

El trabajador toma leases SQL, revalida procedencia y bytes de la imagen, revisa la zona activa de la tienda y analiza evidencia visual con el modelo existente. Solo guarda tamaños con evidencia suficiente; unknown permanece unknown. Los fallos temporales se reintentan sin reenviar foto. Los ambiguos requieren revisión y una decisión humana concurrente no se sobrescribe. No llama a finalizadores legacy ni lee un fence como requisito para procesar la tarea nueva.

Handoff Review muestra Recibida, En validación, Validada o Requiere revisión, aparte del estado de revisión humana. Consultar estado del bloqueo es una query administrativa de solo lectura; un respaldo ilegible, incluido 403, no se etiqueta ausente. La vista previa 1230061 es separada y no amplía la allowlist de ejecución de los cinco holds históricos.

## Cliente de la mini PC

Se modifican `native_sync.py`, `native_photos.py` y `native_photo_validation.py`; se añade `native_inbox.py`. No hay nuevo daemon, planificador o servicio web. Los auxiliares no deben ejecutarse dentro del proyecto WebDev.

`native_inbox_batches` y `native_inbox_observations` guardan las revisiones y acuses en el SQLite local existente. No marcan como confirmado el outbox nativo ni cambian `native_sync`. Las fotos se descubren también desde revisiones admitidas por inbox, sin depender del ACK de un ledger retenido.

La cola fotográfica añade dos columnas locales, `inbox_pinned` y `source_excluded`. Fija el sobre original antes de consultar o enviar por inbox. Mantiene por separado las exclusiones posteriores y no degrada una foto fijada a la ruta antigua. Una respuesta perdida se concilia por acuse de metadatos, sin reenviar el JPEG. El replay solo se admite tras dos lecturas de ausencia, un período de 120 segundos y un máximo de tres intentos. Los errores de lectura no cuentan como ausencia. HTTP 401/403 conserva un hold de autorización; no se borra para activar esta vía.

La validación automática mantiene su ruta original para acuses antiguos. Los acuses inbox terminan como `received_unvalidated`; nunca disparan `finalizeLocalCupEvidence`.

### Primer envío cuando el pre-receipt falla

Una revisión con estado `pending`, cero intentos y ninguna marca de despacho puede intentar su primera creación condicional si, después de negociar capacidades, la consulta previa del acuse devuelve un error HTTP 5xx. El cliente confirma en SQLite la marca `unknown`, el intento y el momento de despacho **antes** del I/O. No considera el 5xx una prueba de ausencia. Tras un envío incierto, no vuelve a usar esta excepción: concilia el acuse exacto y mantiene los límites de ausencia/tiempo/intentos. Un `unknown` histórico sin marca de despacho tampoco se degrada a `pending`.

Los 401/403 siguen conservando los holds de autorización. Si el servidor logra escribir pero falla el GET posterior, no devuelve ACK. Los errores de firma y lectura llevan únicamente diagnóstico permitido de etapa/código/status; un AccessDenied nunca se convierte en ausencia.

### Cancelación histórica

La cancelación de los cinco fences del 5 al 9-dic se realiza por un flujo administrativo independiente y con respaldo privado verificado. Nunca se interpreta como COMMIT, ni se usa el helper de liberación reconstruyendo un handle. La cuarentena terminal evita repetir finalizaciones legacy de resultado indeterminado; no afecta a la nueva recepción inbox. La instalación del cliente y el evento real de aceptación siguen siendo pasos separados de publicar código o cancelar un fence.

## Activación en el equipo instalado

Publicar primero el checkpoint del proyecto original en el mismo sitio, conservando visibilidad y configuración. Verificar las tres capacidades públicas desde una vía autorizada. Una respuesta 403 es un bloqueo de acceso; no acredita ausencia de la ruta y no autoriza cambiar de dominio, identidad o controles.

Después, el operador que ya administra Beelink debe detener brevemente los dos trabajadores existentes mediante su mecanismo instalado. Debe conservar copia privada del código y respaldos SQLite coherentes de ledger y fotos, incluidos sus WAL según el mecanismo de backup usado. Instalar juntos los cuatro archivos de ejecución indicados arriba, sin sustituir configuraciones, claves, imágenes, sidecars, calibraciones ni modelos. Conservar los archivos de hold. Reiniciar únicamente los servicios existentes mediante su configuración actual.

No cambiar `networkEnabled`, credenciales, endpoints de binding de credenciales ni holds como parte de la copia de código. Si el envío ya está habilitado, la selección del protocolo es automática cuando el servidor anuncia las capacidades. Si está deshabilitado o retenido por autorización, sigue así hasta corregir el motivo por una vía soportada.

## Aceptación con datos reales

Esperar un evento real posterior a la publicación y a la instalación. Debe recibirse la revisión nueva y luego su fotografía con acuses inbox del mismo tenant/dispositivo/fecha. Consultar el acuse de metadatos nuevamente y comprobar una sola fila en la bandeja autenticada tras recargar. Verificar que la foto carga por la ruta privada existente. Conservar los hashes de los ledgers retenidos antes y después, sin liberarlos.

Ese resultado acredita recepción. La validación y la clasificación de tamaños permanecen separadas. El panel Cámara incorpora la revisión inbox confirmada mediante el índice privado descrito arriba, sin mezclarla con el ledger nativo anterior. No convertir fotos, tracks, ACK o etiquetas en vasos físicos únicos. No usar evidencia sintética en producción ni reejecutar migraciones para esta entrega.

## Validación del código

Las pruebas del cliente se ejecutan desde una copia externa con `python3 -m unittest discover -v`, sin ejecutar `main`, daemons, cámara, configuración instalada ni red real. Las pruebas web usan Vitest con credenciales de producción eliminadas del entorno. También se comprueban TypeScript y el build de frontend/backend.

Las pruebas de almacenamiento usan respuestas de red simuladas para comprobar el contrato Forge/S3. No sustituyen la aceptación del runtime publicado y del almacenamiento real. El ensayo aislado anterior probó el fallo tras A y su fence, el replay idempotente de A, y la recepción por HTTP de B y una C creada después del bloqueo, con DB y objetos exclusivos de prueba. Ese entorno y sus holds se conservan por separado.
