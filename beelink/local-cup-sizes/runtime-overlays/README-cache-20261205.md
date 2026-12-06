# Corrección aislada de caché de abstenciones Ojala

Estado: código congelado y artefactos actualizados. Root informó instalación
del runtime y ambos helpers a las 18:51 del 05/12/2026, America/Mazatlan;
la rama de código fuente sigue pendiente de push. Este subagente no instaló,
activó ni modificó el runtime: esta actualización solo regenera artefactos.

## Bug demostrado

El worker anterior reutiliza cualquier caché cuyo `key` coincida. Ese key incluye
modelo/calibración, máscara, hash de foto y caja, pero no el código del clasificador,
descriptor o localizador. Por ello, `assessment: null` queda congelado incluso
después de desplegar código corregido. La regresión se reproduce tanto en el
worker de GitHub e17139f4 como en el runtime con diagnóstico del 3 de diciembre.

La prueba con 13 registros es una fixture de regresión, NO un resultado de
clasificación sobre 13 fotografías reales. Este parche no demuestra que esas
abstenciones deban convertirse en tallas; solo permite reevaluarlas correctamente.

## Dos integraciones, no intercambiables

- `repository-e171.patch`: integración sobre GitHub e17139f4.
- `runtime-preserve-diagnostics.patch`: integración sobre el runtime real de
  Beelink. Conserva exactamente las cuatro funciones de diagnóstico, la CLI
  `--diagnose-read-only`, `classify_with_diagnostics`, `diagnosticKey` y sus campos.
- `patched/cache_policy.py`: decisiones y hashes puros, sin I/O.
- `patched/cache_store.py`: bloqueo cooperativo, respaldo durable, reemplazo
  atómico y lectura nueva de la fuente SQLite en modo solo lectura.
- `patched/test_counter_cache.py`: suite portable que también se añade en los diffs.
- `test_cache_fix.py`: suite ampliada con ambos baselines y adaptadores locales.

No reemplazar el runtime por `patched/counter_jobs.py`: esa versión corresponde
al repositorio más corto. Para el runtime corresponde
`runtime-patched/counter_jobs.py` más los dos helpers compartidos.

## Política

1. El key original se conserva sin modificar.
2. Huella separada: SHA-256 de los bytes de `counter_reference.py`,
   `bar_detector.py`, `size_classifier.py` y del protocolo de esta política.
   Ambas integraciones pasan obligatoriamente las tres fuentes. No se leen
   imágenes ni credenciales para construir esa huella.
3. Misma identidad con resultado no nulo: se preserva, aunque cambie el código.
4. Misma identidad con abstención: una evaluación completada por huella.
   Una abstención completada vuelve a guardarse con la nueva huella y no se
   reinfiere cada cinco segundos.
5. Una identidad realmente nueva conserva la reevaluación legítima del worker
   original, con respaldo previo. No reutiliza una clasificación de otra foto,
   modelo, máscara o caja.
6. Revisiones humanas y `sourceFalsePositive` se excluyen antes de entrar a la
   caché. Se verifica la fuente otra vez antes y después del cálculo local.
7. Fallos o interrupciones del cálculo NO crean claims permanentes. Conservan
   el original y pueden reintentarse mediante el backoff que ya tenía el worker.
8. Durante un backlog se relee la temperatura entre imágenes, conservando el
   umbral existente `>=95 °C`. Ante lectura ausente o ese límite se interrumpe
   el lote antes de preparar/escribir la caché o inferir la siguiente imagen;
   se libera el lock y se conserva el descanso existente. No cambia ningún
   umbral de clasificación, modelo ni diagnóstico de capacidad.

## Protección de datos

- Copia byte por byte de cada caché reemplazada en
  `<cache>/cache-history/<archivo>.<sha256>.backup.json`.
- No se elimina ni sobrescribe ningún respaldo. Una colisión se rechaza.
- `fsync` de archivo y directorio antes de dar el respaldo por durable, también
  cuando se reutiliza una copia de un intento anterior interrumpido.
- Archivo nuevo temporal, `fsync`, comprobación del original, `os.replace` y
  `fsync` del directorio. El único borrado posible es el temporal de ese intento
  que todavía no se publicó.
- Permisos 0700 para historial nuevo, 0600 para archivos nuevos.
- Rechazo de symlinks y archivos no regulares en los puntos de lectura/escritura.
- Bloqueo por observación entre workers que usen este protocolo. No protege
  contra un worker antiguo que ignore el lock: detener/reemplazar ese worker
  durante la instalación corresponde a quien despliegue el parche.
- La comprobación SQLite usa conexión nueva `mode=ro` y `query_only=ON`: el
  cursor principal puede mantener un snapshot WAL antiguo. La suite reproduce
  esta diferencia con SQLite real.
- No existe atomicidad distribuida entre SQLite y la caché de archivos. La
  precedencia de revisiones humanas/exclusiones del consumidor sigue siendo
  indispensable. No se anuncian estas comprobaciones como una transacción total.
- Sin cambios de modelo, umbrales, calibraciones, cámara, zona, recibos, ventas,
  inventario o conteos. No hay ninguna llamada de envío en los helpers.

## Verificación ejecutada

```sh
python -B -m unittest discover -s counter_cache_fix -p 'test_cache_fix.py' -q
python -B -m unittest discover -s counter_cache_fix/patched -p 'test_counter_cache.py' -q
git apply --check --directory=counter_cache_fix/applycheck-repo counter_cache_fix/repository-e171.patch
git apply --check --directory=counter_cache_fix/applycheck-runtime counter_cache_fix/runtime-preserve-diagnostics.patch
```

Resultados repetidos sobre los archivos congelados: 62/62 pruebas ampliadas
PASS; 38/38 portables PASS (son un subconjunto, no 100 pruebas distintas).
Las 4 ejecuciones térmicas están en la suite de integración: los dos casos
se heredan para los dos workers. Ambos `git apply --check` PASS después de
regenerar los parches. Root también informó 38/38 portables PASS en Beelink.

La base runtime fue leída en Beelink y su SHA-256 verificada directamente:
`01b1f814c98724395efd2408cff0d195445e56243158d8db6e57a9c82f8d1cc0`.

El runtime parcheado tiene SHA-256:
`593a43b507b74c437e1f0ff8c6035ad056ebda72c47b9b36460c14887b4c8dbd`.

La instalación informada por root tiene respaldo en
`stage-B3OzZW/backup-wcrl29gc` (identificador de respaldo reportado, no una
ruta completa reconstruida), servicio activo PID 883375 y NRestarts 0;
su lectura posterior fue entrada/proceso 5/5 FPS, skipped 0 y 87 °C.
Estos datos proceden del informe de root, no de una nueva consulta remota
de este subagente. Root indicó modelo, matcher y configuración inmutables.

Este subagente no ejecutó el worker contra cachés, fotografías ni datos de
producción; las pruebas propias usan fixtures aisladas. No se repitió ningún
despliegue durante la regeneración de estos artefactos.
El parche de caché no habilita los matchers experimentales de vidrio ni afirma
haber resuelto la discriminación de tamaños o el 403 de almacenamiento.
