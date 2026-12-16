# Memoria Expansiva — operación y escalado

Este módulo agrega observabilidad del proceso Node.js, memoria del contenedor, retraso del event loop y espacio libre de los volúmenes configurados. No elimina archivos, no modifica datos de usuarios y no toca posiciones, órdenes, saldos ni transacciones.

## Variables opcionales

- `MEMORIA_EXPANSIVA_INTERVAL_MS`: intervalo de inspección; predeterminado 30000 ms.
- `MEMORIA_EXPANSIVA_WARNING_MEMORY`: umbral de advertencia de memoria; predeterminado 0.85.
- `MEMORIA_EXPANSIVA_CRITICAL_MEMORY`: umbral crítico; predeterminado 0.92.
- `MEMORIA_EXPANSIVA_WARNING_STORAGE`: umbral de advertencia de almacenamiento usado; predeterminado 0.85.
- `MEMORIA_EXPANSIVA_CRITICAL_STORAGE`: umbral crítico de almacenamiento usado; predeterminado 0.95.
- `MEMORIA_EXPANSIVA_STORAGE_PATHS`: rutas de volúmenes separadas por `:` en Linux; por defecto inspecciona `uploads`.
- `MEMORIA_EXPANSIVA_AUTO_GC`: desactivado por defecto. No habilitar sin pruebas específicas.

## Escalado real en Railway

El proceso Node.js no puede reservar RAM, ampliar discos ni crear réplicas por sí solo. Eso pertenece a la infraestructura. Para completar el escalado en Railway, el propietario del proyecto debe:

1. Asignar al servicio memoria y CPU acordes con el consumo medido.
2. Configurar un volumen persistente para archivos que deban sobrevivir a los redeploys y montar la ruta correspondiente; añadirla a `MEMORIA_EXPANSIVA_STORAGE_PATHS`.
3. Configurar réplicas/replica autoscaling según el plan disponible y las métricas de CPU/memoria/tráfico.
4. Confirmar que las sesiones y el estado compartido no dependan de memoria local de una sola réplica. Este cambio no migra sesiones ni datos por sí mismo.
5. Ejecutar pruebas de carga en un entorno de staging y verificar operaciones financieras, sockets, aislamiento de usuarios, persistencia y reconexión antes de producción.

No se activa limpieza automática del almacenamiento: borrar archivos por presión podría eliminar documentos o evidencias de clientes. El monitor solo avisa; la ampliación de volumen y cualquier política de retención requieren decisión explícita y respaldo.

## Caché del navegador

JavaScript y CSS usan `no-cache` para que el navegador revalide los archivos tras un despliegue, ya que el repositorio no demuestra que todos los nombres de assets estén versionados. Imágenes y fuentes usan una hora de caché. Las respuestas API no se cachean con esta política.

## Pruebas

`npm test` ejecuta pruebas unitarias del clasificador de presión de recursos. La prueba unitaria no sustituye una prueba de carga HTTP real ni una prueba de producción.
