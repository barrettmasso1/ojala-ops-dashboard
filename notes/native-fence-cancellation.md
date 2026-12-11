# Cancelación administrativa de los cinco holds históricos

## Alcance

El protocolo `ojala_native_fence_cancellation_v1` permite cancelar exclusivamente los cinco holds `native_evidence_finalize` de Store 1, dispositivo `38395f07-90c9-4ab4-a47e-a8881a3498fb`, de los días 5–9 de diciembre de 2026. Es una cancelación terminal con resultado SQL indeterminado; no es una liberación como COMMIT confirmado, una reparación, una aprobación ni un reenvío.

La cancelación conserva el documento original, su hash, secuencia, timestamps de recepción, token y versión del fence. No modifica la fila SQL de la fotografía. Antes de cambiar el marcador guarda el objeto original y el snapshot completo de esa fila en un respaldo privado e inmutable, ligado por SHA-256 y comprobado por lectura exacta. No contiene el JPEG ni lo publica.

| Fecha | Evento | Token |
|---|---:|---|
| 2026-12-05 | 1230056 | `2b3ba9ce-c036-4f96-bd8e-fde21a6f0824` |
| 2026-12-06 | 1230057 | `d23345e2-70ae-4933-8e97-0e364a28b2bf` |
| 2026-12-07 | 1230058 | `1bcee2be-a483-41b4-ba83-92c9ee56fd3a` |
| 2026-12-08 | 1230059 | `9608f195-caac-4958-8b98-9977341143c2` |
| 2026-12-09 | 1230060 | `7ebff228-9c64-488c-8429-43ebabf826aa` |

## Efecto terminal

El estado cambia de `held` a `cancelled`, con `sqlOutcome=indeterminate`. El ledger de ese día puede leerse y avanzar conservando el marcador, pero no vuelve a alimentar validación/finalización legacy. Esto es una cuarentena de las cinco fechas, no un borrado del historial. Las revisiones humanas y el acceso administrativo a las fotos permanecen intactos. La recepción independiente por inbox no depende de este estado y puede continuar.

Se conserva esta restricción para no ejecutar otra vez una operación cuyo resultado original se desconoce. No elimina autenticación, integridad, límites de tenant, controles de almacenamiento ni holds de autorización.

## Requisitos antes de ejecutar

1. Confirmar por el control oficial que el código con este protocolo está desplegado en el mismo sitio. Una página Preview no acredita ese despliegue.
2. El operador existente de Beelink debe detener/drenar los emisores y finalizadores legacy de estas fechas. También debe quedar resuelta cualquier instancia antigua en vuelo: una publicación exitosa por sí sola no prueba un corte instantáneo. El sistema registra `legacyWritersDrained` como declaración del operador, no como hecho comprobado automáticamente.
3. Usar una sesión administrativa real de Store 1 en el sitio publicado. No construir un `ctx.user`, token o cookie ni sustituir la sesión con un acceso directo a SQL.
4. Aceptar explícitamente la cuarentena terminal descrita arriba. La cancelación no promete que una operación indeterminada haya hecho COMMIT o ROLLBACK.

## Flujo publicado

La aplicación expone `nativeFenceCancellation.preview` (query administrativa) y `nativeFenceCancellation.commit` (mutación administrativa), un solo hold por llamada. La tienda proviene de la sesión; no se admite `storeId` de cliente. No hay operación de borrado ni lote automático.

Para `preview`, enviar únicamente `deviceId`, `businessDate`, `token` y `eventId` exactos de la tabla. La respuesta no escribe respaldos ni datos. Devuelve fingerprints, ETag, hash y `commitInput`. Revisar y conservar el payload completo en el registro privado de la operación. No sustituir valores para superar una discrepancia.

Invocar `commit` una sola vez con ese `commitInput`, después de que el operador confirme los requisitos. La transacción toma `FOR UPDATE` sobre la misma fila usada por los finalizadores, vuelve a verificar fila/ledger/identidad y crea el respaldo condicionalmente antes del CAS del ledger. Los finalizadores nuevos vuelven a probar la propiedad del fence con CAS contra origen dentro del bloqueo SQL; una lectura cacheada por sí sola no los autoriza a continuar después de la cancelación.

Confirmar `disposition=cancelled`, `sqlOutcome=indeterminate`, `released=false`, el token exacto y el hash del respaldo. Conservar el resultado metadata-only. Releer el estado y comprobar que las fotografías y decisiones siguen intactas antes de continuar con el siguiente hold.

## Si el resultado es incierto

`unknown` nunca autoriza otro CAS de cancelación. Detenerse. No borrar el respaldo/reserva para volver a intentar, no reconstruir un handle y no cambiar ETags. La misma solicitud exacta puede conciliar por lectura un estado ya cancelado; una solicitud diferente no puede apropiarse de esa operación. Un respaldo existente tras un intento fallido no es prueba de que el ledger haya cambiado.

Los errores 403 de almacenamiento no se interpretan como ausencia. La primera escritura del respaldo es creación condicional en origen, no depende de un GET previo de una clave aún inexistente. El acuse exige GET exacto posterior. Si un control de acceso impide verificarlo, se conserva el estado incierto y no se afirma cancelación.

## Instalación y aceptación de recepción nueva

La corrección del primer envío reside en el cliente Beelink y requiere instalar el conjunto coordinado descrito en `notes/native-evidence-ingestion.md`; publicar el servidor no instala ese cliente. No ejecutar los auxiliares dentro de WebDev. La aceptación final requiere un evento real y sus acuses exactos, una sola foto persistida y lectura de la bandeja autenticada. No usar fotografías sintéticas en producción ni convertir ese resultado en conteo físico o venta.
