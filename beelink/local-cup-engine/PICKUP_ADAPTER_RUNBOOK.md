# Cruces Beelink: adaptador durable v1

## Estado de esta entrega

Versión: `ojala_pickup_tracking_v1`, base de repositorio `43b4835d`. Es un núcleo de cruces y un adaptador integrable; **no es el detector/tracker de cámara instalado**. El fuente de `pickup-observer` no está en este repositorio. El Sandbox no tiene montado `/tmp/externo` ni acceso actual al Beelink. No se instaló un patch, no se inició un servicio y no se hizo una prueba en vivo. Las pruebas y `crossing-fixtures.json` son observaciones sintéticas AISLADAS, no evidencia de cámara ni datos para enviar al servidor de producción.

El camino mínimo funcional consiste en conectar el tracker real a `Observer.process(frame)`, usando el mismo directorio `pickup-observer` y `pickups.sqlite3`, después de verificar detecciones independientes de tamaño y la dirección personal → cliente. El antiguo escritor de cruces debe quedar detenido/desconectado durante el cutover. No se conoce su nombre de servicio ni su archivo fuente; este paquete no inventa ni modifica ninguno de ellos.

## Archivos y reutilizables

`pickup_tracking.py` implementa la máquina de estados en SQLite. `pickup_observer.py` integra muestras en la base existente y publica `status.json` después del commit. `sync_beelink_pickups.py` sigue usando `NativeHttp`, la configuración privada existente y `ojala_beelink_pickup_readings_v1`; no agrega material al payload. `install_pickup_adapter.py` prepara un paquete en un directorio nuevo, sin reemplazar el observer desconocido ni modificar configuración, credenciales, SQLite o holds.

Las fuentes locales existentes tienen límites concretos:

| Fuente | Reutilizable | Límite para esta integración |
| --- | --- | --- |
| `beelink/local-cup-sizes/bar_detector.py` | Candidatos `cup` con box y score, independientes de clasificación de tamaño | Infiere dentro de ROI y exige pie dentro de handoff; así no observa una trayectoria completa hasta cliente. No aporta identidad temporal. |
| `beelink/local-cup-sizes/size_classifier.py`, `size_runtime.py` | Calibración con binding y rechazo de apariencia ambigua como `unknown` | Tamaño solo anotación; no debe excluir un objeto detectado. `not_cup` es exclusión de objeto, no tamaño. |
| `beelink/glass-sizes/glass_vision.py` | Perfiles de vidrio chico/mediano y referencias con checksum | Exige score/margen de tamaño y pie dentro de la zona; pierde vidrio desconocido y el trayecto fuera de ella. Hay que separar admisión de objeto de clasificación y cubrir ambos lados. |
| `beelink/glass-sizes/glass_worker.py` | Vinculación de resolución/zona/masks | Registra avistamientos estables; no prueba cruces. Su reloj de captura y asociación por tamaño no se copian como identidad de cruce. |
| `beelink/optical-pickup/pickup_core.py`, `PROTOCOL.md` | Reglas de muestras, gaps, confirmación y rechazo de ambigüedad | La geometría cliente está explícitamente marcada `provisional_visual_orientation`. No se usa como dirección validada. |

No se introduce YOLO/OpenCV ni una dependencia nueva en el núcleo. El detector upstream todavía debe cubrir cartón y vidrio también cuando el tamaño sea desconocido. No debe filtrar exclusivamente Pint, ni alimentar scene total, una foto, final de track o un avistamiento estable como cruce.

## Contrato upstream obligatorio

El siguiente JSON es **un contrato nuevo de integración**, no el formato conocido del observer instalado. Cada llamada representa una muestra completa de detecciones reales actuales, con timestamp de adquisición/inferencia, nunca la hora de reenvío. Coordenadas normalizadas del frame completo; `box` es `[x,y,width,height]` y el anchor es bottom-center. `frameId` estable y `trackId` de encarnación estable deben sobrevivir al replay/reinicio del emisor. El mismo objeto no puede recibir dos identidades estables simultáneas. Una reutilización numérica del tracker exige un ID de encarnación distinto. Un matcher no puede resolver una oclusión ambigua asignando la identidad más cercana por fuerza.

```json
{
  "sourceId": "IDENTIDAD_REAL_DE_LA_FUENTE",
  "cameraName": "handoff",
  "coordinateBinding": "HASH_O_VERSION_REAL_RESOLUCION_MODELO_Y_VIEW",
  "frameId": "ID_ESTABLE_REAL_DE_MUESTRA",
  "at": "TIMESTAMP_REAL_ISO8601_CON_OFFSET",
  "actualDetections": true,
  "detections": [
    {
      "trackId": "ID_ESTABLE_DE_ENCARNACION_REAL",
      "objectKind": "glass",
      "identityStatus": "stable",
      "box": [0.1, 0.2, 0.05, 0.1],
      "confidence": 0.9,
      "size": "unknown",
      "sizeReliable": false
    }
  ]
}
```

`objectKind` admite `cardboard`, `glass`, `cup`. El objeto se admite por detección y confidence, no por `size`. `identityStatus` puede ser `ambiguous`; esa muestra queda pendiente y desarma un trayecto incompleto. Boxes superpuestos por encima del umbral también quedan pendientes. Lista vacía significa muestra actual sin detecciones, y desarma tracks faltantes. Un silencio de muestras mayor a `maxGapSeconds` desarma. Nunca se convierte la desaparición en cruce.

Tamaño fiable requiere `sizeReliable: true` de un clasificador o revisión con binding verificado por el integrador. Los tamaños aceptados son chico/mediano/pint/litro; todo lo demás queda `unknown` y **cuenta igual si cruza**. En esta versión la etiqueta se congela al confirmar el cruce; cambiarla después produciría un conflicto de identidad en el receptor. El núcleo no valida por sí solo un modelo/calibración de volumen.

## Configuración dirigida, sin geometría inventada

Se crea un archivo **nuevo y separado**, no se modifica `ledger-config.private.json`. Debe llevar `schema: ojala_pickup_direction_v1`, `sourceId`, `cameraName`, `deviceId`, `coordinateBinding`, `verifiedBy`, `verifiedAt` ISO8601, `directionVerified: true`, `upstreamIdentityVerified: true`, `upstreamObjectCoverageVerified: true`, `coordinateSystem: normalized_full_frame`, `anchor: bottom_center`, `timezone: America/Mazatlan`, `startAfter` y una geometría explícita.

- Línea: `geometry: {type: line, a: [x,y], b: [x,y], staffSign: 1}` o `staffSign: -1`. El lado positivo es el producto cruzado `(b-a) × (p-a)`. `staffSign` designa personal; el otro lado es cliente. Hay que verificar la orientación real en ambos lados. No se entregan endpoints ficticios para el Beelink.
- Polígonos: `geometry: {type: polygons, staff: [[x,y],...], customer: [[x,y],...]}`. Deben ser polígonos simples explícitos de personal y cliente; una muestra en solapamiento queda ambigua. Deben verificarse operativamente en la cámara real. Las coordenadas provisionales del protocolo óptico no sirven como prueba.

Faltar dirección emite exactamente `missing_explicit_directed_line_or_polygons`; faltar confirmación emite `missing_verified_staff_to_customer_direction`; faltar identidad o cobertura emite `missing_verified_upstream_identity` o `missing_verified_cardboard_and_glass_object_coverage`. El adaptador no abre cámara ni red para completar esos requisitos.

Defaults de política ajustables tras la verificación: hysteresis `.025`, minConfidence `.5`, minOriginObservations `2`, minDestinationObservations `2`, minOriginSeconds `.2`, minDestinationSeconds `.2`, maxGapSeconds `1`, maxTransitSeconds `4`, maxSpeedNormalizedPerSecond `2`, identityOverlapThreshold `.4`. Son defaults conservadores del algoritmo, no umbrales calibrados del Beelink. Solo hay un evento tras origen confirmado y destino consecutivo confirmado fuera de hysteresis. Quieto e inverso suman cero. El mismo vaso puede volver al origen, confirmarlo y hacer un segundo forward con otro crossingID; no se certifica unidad física única.

`startAfter` es el cutover real posterior al último tramo procesado por el antiguo observer. Se preservan todas las filas legadas sin renumerar ni relabel. No existe una correspondencia conocida entre legacy IDs y trayectorias; por eso se excluyen muestras históricas anteriores al cutover. Cambiar política/binding con estado existente falla con `direction_or_upstream_binding_changed_requires_new_state`; no borrar SQLite para forzar aceptación. Requiere una migración/cutover explícita revisada.

## Preflight y staging en el Beelink real

No ejecutar estos comandos de red desde el Sandbox. No habilitar cron, timer, daemon ni servicio nuevo. La ruta privada y las otras rutas siguientes vienen del sincronizador ya documentado. `PKG` debe asignarse al paquete transferido realmente al Beelink; no se presupone un checkout remoto.

```bash
# Ejecutar en el Beelink, como el usuario propietario de la cfg y credencial.
set -eu
mountpoint -q /tmp/externo || { echo 'external_storage_unavailable'; exit 1; }
ROOT=/tmp/externo/home-ojala
OBSERVER="$ROOT/frigate/cup-preview-live/pickup-observer"
STATE="$ROOT/ojala-visible-cups/pickup-sync-state"
CFG="$ROOT/ojala-active-evidence-20261017/recovery-debug-20261102/agent/ledger-config.private.json"
: "${PKG:?Asignar PKG al paquete transferido que contiene install_pickup_adapter.py}"
TARGET="$ROOT/ojala-pickup-adapter-20261216"
MANIFEST="$ROOT/ojala-pickup-adapter-20261216.manifest.json"

# Offline: inspección de schema, integrity, cfg privada y holds; no lee API key.
python3 "$PKG/install_pickup_adapter.py" --preflight \
  --observer "$OBSERVER" --state "$STATE" --config "$CFG" --manifest "$MANIFEST"

# Staging únicamente. Target nuevo obligatorio; no sobrescribe observer existente.
python3 "$PKG/install_pickup_adapter.py" --install --target "$TARGET" \
  --observer "$OBSERVER" --state "$STATE" --config "$CFG" --manifest "$MANIFEST"
```

El resultado correcto de staging es `adapter_staged_not_integrated`, `workerEnabled: false`, y, sin la configuración dirigida, `directionMissing: missing_direction_config`. Un staging correcto no prueba detección real ni completa instalación. `--preflight` devuelve información aun con dirección pendiente, pues la verificación autoriza solo staging.

## Integración mínima cuando se recupere el fuente real

Identificar y guardar el fuente/entrypoint real y cómo se detiene/reanuda el proceso existente; no se dispone de ese nombre. Detener solo el escritor antiguo de pickups y su sender durante cutover, no Frigate, cámara ni las otras cargas. Hacer un backup SQLite consistente mediante la API `sqlite3.Connection.backup`, no copiar a ciegas un `.sqlite3` con WAL activo. Guardar cfg privada y hold con permisos privados sin publicarlos. No restaurar estos backups automáticamente sobre eventos/ACK nuevos.

Crear y validar `DIRECTION` en una ruta privada explícita fuera del paquete (no hay archivo existente supuesto):

```bash
: "${DIRECTION:?Asignar ruta de la nueva dirección REAL verificada}"
python3 "$TARGET/pickup_observer.py" --observer "$OBSERVER" \
  --direction "$DIRECTION" --verify
```

`adapter_contract_valid` solo prueba estructura y flags declarados, no la dirección ni el tracker en vivo. Los responsables deben verificar esos flags con trayectorias reales. La función a insertar en el loop del tracker real es:

```python
# TARGET añadido a sys.path por el entrypoint real, sin importar un detector demo.
from pickup_observer import Observer
adapter = Observer(observer_path, verified_direction_dict)
try:
    # El loop REAL adquiere frameId/at/boxes/identity. No usar time.now al reenviar.
    result = adapter.process(actual_upstream_detection_frame)
finally:
    adapter.close()
```

No ejecutar simultáneamente el antiguo escritor que convierte templates/finales de track en pickups. Debe dejar de escribir antes de conectar el adaptador. El estado per-track, replay log, proofs, eventos y pickup_outbox viven en el **mismo** `OBSERVER/pickups.sqlite3`. Evento, proof, FSM y outbox se confirman juntos (`WAL`, `synchronous=FULL`, `BEGIN IMMEDIATE`); solo después se reemplaza status. IDs se derivan de versión, device, source/track, frame de nuevo origen y ordinal persistido; no usan wallclock de envío. Un replay exacto repara status sin nuevos eventos; mismo frameID/evidencia distinta falla. Samples atrasados no crean cruces.

## Verify y envío en el Beelink

Después de integrar upstream y dirección real, ejecutar offline:

```bash
python3 "$TARGET/sync_beelink_pickups.py" --observer "$OBSERVER" \
  --state "$STATE" --config "$CFG" --verify
# Alias de diagnóstico offline existentes: --check / --checkonly.
```

Debe devolver `offline_verified`, `adapterVersion: ojala_pickup_tracking_v1` y `freshObservation: true`. Status anterior a doce segundos produce `not_ready`; no reescribirlo con un reloj nuevo. Comparar pickup IDs, proofs y estado por track en SQLite con movimientos reales y verificar quieto/inverso, cartón desconocido, Pint y vidrio antes de permitir envío. Un vidrio visible quieto no crea un evento.

Solo cuando esa integración real esté aceptada y `networkEnabled` ya sea true en la cfg existente:

```bash
# Una sola pasada, mismo emisor NativeHttp/credencial privada existente.
python3 "$TARGET/sync_beelink_pickups.py" --observer "$OBSERVER" \
  --state "$STATE" --config "$CFG"

# Reconciliación de cualquier despacho desconocido, nunca POST de ingestión:
python3 "$TARGET/sync_beelink_pickups.py" --observer "$OBSERVER" \
  --state "$STATE" --config "$CFG" --receipt-only
```

No cambiar `networkEnabled`, origin, store, device ni credential endpoint para conseguir una prueba. `NativeHttp._key` conserva su chequeo de owner/permisos/endpoint existente. El informe sigue `{deviceId,businessDate,observedAt,events:[{id,at,size}]}` acumulativo por día Mazatlán (incluidas filas UTC cerca de medianoche), máximo 5000 eventos sin truncamiento. El receptor es append-only; un full receipt puede contener eventos adicionales pero debe contener los mismos IDs con exactamente el mismo `at` y `size`. Un ID conflictivo bloquea. Un total sin evidencia exacta no es ACK.

Con una observación actual fresca también se preparan días anteriores pendientes desde SQLite. Su `observedAt` es el último evento real de ese día, no la hora de hoy. `acknowledge_observer` marca `pickup_outbox` en la base origen exclusivamente a partir de recibos exactos ya persistidos; se puede repetir para reparar una caída entre ACK y esa marca, sin red ni reenvío. La autoridad de envío sigue siendo `pickup-sync.sqlite3`.

`STATE/pickup-sync.sqlite3` persiste snapshots acumulativos y known-events append-only. Se preserva/importa una sola vez `ack.json` legado como `legacy_acknowledged`, sin reenviarlo como nuevo. Antes de **cualquier** I/O se confirma `delivery_unknown`. Un crash incluso antes del POST deja readback-only; un recibo ausente/antiguo/parcial nunca autoriza reenvío automático. Un reporte nuevo espera al anterior desconocido. `acknowledged` exige exact receipt; se guarda en SQLite antes del `ack.json` de compatibilidad. El estado de sync (no `pickup_outbox`, que es solo la fila de cola de origen) es la autoridad de entrega. Holds 401/403 se preservan y detienen incluso receipt-only. No borrarlos para desbloquear ni reintentar a ciegas. Un estado blocked exige resolución de acceso/contrato respaldada; este paquete no añade un botón de force-resend.

## Rollback sin perder eventos ni holds

Si solo se hizo staging, el rollback exacto es:

```bash
python3 "$PKG/install_pickup_adapter.py" --rollback --manifest "$MANIFEST"
```

El instalador verifica hashes y que el target solo tenga archivos propios; si un archivo cambió o apareció otro, rechaza borrado. No elimina ni restaura SQLite, cfg, ack o auth holds. El manifest se conserva como evidencia.

Si el fuente real ya fue conectado, primero detener el entrypoint real e invertir **solo** el hook/source respaldado por quien hizo la integración; no se conoce su ruta y no existe un comando genérico seguro. Mantener `pickups.sqlite3`, su WAL, `pickup-sync.sqlite3`, cfg y holds actuales. No reiniciar el emisor viejo si puede reenviar un reporte cuyo despacho está desconocido. Reconciliar con `--receipt-only` usando el paquete aún presente o una copia exacta verificada y coordinar el cutover antes de cualquier sender alternativo. Después se puede retirar el paquete; no restaurar un SQLite antiguo que perdería crossingIDs/ordinals/ACKs.

## Pruebas aisladas

Los archivos `test_pickup_tracking.py`, `test_sync_beelink_pickups.py`, `test_pickup_fixtures.py`, `test_install_pickup_adapter.py` son unit tests deterministas. Solo ejecutarlos desde una copia externa con entorno limpio; FakeHttp es el único transporte de las pruebas nuevas. No hay daemons ni red real. El generador `test_pickup_fixtures.py SALIDA.json` usa `PickupTracker` real y crea reports 0/1/2 con IDs reproducibles de cartón Pint y vidrio unknown; cada fixture está marcado AISLADO y no debe enviarse a producción.

Limitación operativa pendiente: faltan fuente/entrypoint del observer instalado, mapeo del tracker real a este contrato, identidad temporal verificable, detecciones con cobertura de ambos lados para cartón/vidrio desconocido y geometría dirigida real. También falta verificar recepción y rendimiento en Beelink. Por tanto esta entrega prueba el núcleo durable y el contrato de integración, no una corrección instalada ni exactitud comercial de los conteos.
