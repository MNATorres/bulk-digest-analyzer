# Generación asíncrona de resúmenes de cuenta pesados

> Propuesta de arquitectura para procesar resúmenes cuyo JSON supera 1 MB y cuya
> generación en PDF demora ~40 minutos, sin mantener conexiones HTTP abiertas.

## Contexto

| Componente               | Rol actual                                                                 |
| ------------------------ | -------------------------------------------------------------------------- |
| **sisrespdf**            | Recibe un JSON por HTTP y devuelve el resumen en PDF (contrato sincrónico). |
| **sisres-core-interface**| Arma y envía los JSON; ya clasifica los que pesan más de 1 MB. Es dueño de la DB y responsable de persistir el PDF. |

### El problema

- Los resúmenes pesados (hasta ~43.000 páginas) tardan **~40 minutos** en generarse.
- Ninguna conexión HTTP sobrevive abierta ese tiempo (timeouts de load balancers,
  proxies y clientes).
- El contrato request/response de sisrespdf es sincrónico, pero el trabajo es de
  naturaleza batch/asíncrona.

### Restricciones

- sisrespdf **no puede acceder a las entidades de la DB** de negocio.
- sisrespdf sí puede conocer: un bucket S3 nuevo y colas SQS/SNS.
- Por capacidad (memoria/CPU), se procesa **de a un resumen a la vez**.
- Volumen estimado: **~600 resúmenes pesados por mes** (~20 por día). Sin SLA ni
  fecha límite: la generación es asíncrona, no por demanda.

## Principio rector

**Separar el plano de datos del plano de control.**

- Los payloads pesados (JSON de entrada, PDF de salida) **nunca viajan por HTTP
  ni por colas**: viajan por S3.
- Por HTTP y SQS solo viajan mensajes chicos: IDs, estados y referencias
  (keys de S3).

## Arquitectura propuesta

### Piezas

| Pieza | Responsabilidad |
| ----- | --------------- |
| **Tabla de encolamiento** (DB de core-interface) | Fuente de verdad del estado de cada job: `id`, `s3_key_json`, `estado`, `reintentos`, timestamps. |
| **Bucket S3** | Transporte de datos en ambas direcciones: `entradas/{jobId}.json` y `resultados/{jobId}.pdf` (o `resultados/{jobId}.error.json` si falló). |
| **S3 Event Notification → SNS/SQS** | Señal durable de finalización: cuando aterriza un objeto bajo `resultados/`, cae un mensaje en la cola que consume core-interface. |
| **`POST /generaciones`** (sisrespdf) | Acepta `{ jobId, s3KeyJson }`, responde `202 Accepted` en milisegundos y procesa en background. Responde `409 Conflict` si ya hay un job en curso. |
| **Cron watchdog** (core-interface) | Corre cada 10–15 min. Solo rescata anomalías; no es el motor del flujo. |

### Flujo

1. **Encolado.** core-interface detecta el JSON pesado, lo sube a S3
   (`entradas/{jobId}.json`) e inserta el registro `PENDIENTE` en su tabla.
   En ese mismo acto chequea: si no hay ningún job `PROCESANDO`, despacha ya.
   No espera a ningún cron: el productor es core-interface mismo.
2. **Despacho.** `POST /generaciones` a sisrespdf con `{ jobId, s3KeyJson }`.
   sisrespdf responde `202` y el job pasa a `PROCESANDO`.
3. **Generación.** sisrespdf baja el JSON de S3, genera el PDF (~40 min) y sube
   el resultado a S3: `resultados/{jobId}.pdf` si salió bien, o
   `resultados/{jobId}.error.json` con el detalle si falló. Éxito y error
   terminan igual: con un objeto en S3.
4. **Notificación.** El evento de S3 sobre el prefijo `resultados/` publica en
   SNS/SQS. El mensaje es **durable**: si core-interface está caído o
   deployando, el evento espera en la cola.
5. **Cierre y encadenamiento.** El consumer de SQS en core-interface baja el
   PDF, lo guarda en la DB, marca el job `TERMINADO` (o `ERROR`) y **en ese
   mismo acto despacha el siguiente `PENDIENTE`**. Cada finalización dispara la
   siguiente generación: la cadena se auto-alimenta sin polling.

### Diagrama de secuencia

```mermaid
sequenceDiagram
    autonumber
    participant CI as sisres-core-interface
    participant DB as DB (tabla de jobs)
    participant S3 as Bucket S3
    participant PDF as sisrespdf
    participant SQS as SNS/SQS

    Note over CI: Detecta JSON > 1 MB
    CI->>S3: PUT entradas/{jobId}.json
    CI->>DB: INSERT job (PENDIENTE)
    CI->>DB: ¿Hay job PROCESANDO?
    DB-->>CI: No
    CI->>PDF: POST /generaciones { jobId, s3KeyJson }
    PDF-->>CI: 202 Accepted
    CI->>DB: UPDATE job → PROCESANDO

    PDF->>S3: GET entradas/{jobId}.json
    Note over PDF: Genera el PDF (~40 min)

    alt Generación exitosa
        PDF->>S3: PUT resultados/{jobId}.pdf
    else Falla la generación
        PDF->>S3: PUT resultados/{jobId}.error.json
    end

    S3->>SQS: Event Notification (prefijo resultados/)
    SQS->>CI: Mensaje { s3Key }
    CI->>S3: GET resultados/{jobId}.pdf
    CI->>DB: Guarda PDF + UPDATE job → TERMINADO / ERROR
    CI->>DB: ¿Hay PENDIENTE?
    DB-->>CI: Sí, siguiente job
    CI->>PDF: POST /generaciones (siguiente)
    Note over CI,PDF: La cadena se auto-alimenta
```

### Máquina de estados del job

```mermaid
stateDiagram-v2
    [*] --> PENDIENTE: JSON subido a S3 + INSERT
    PENDIENTE --> PROCESANDO: Despacho aceptado (202)
    PROCESANDO --> TERMINADO: PDF guardado en DB
    PROCESANDO --> ERROR: error.json recibido
    PROCESANDO --> PENDIENTE: Watchdog (> 2 h sin resultado,\ncon reintentos disponibles)
    ERROR --> PENDIENTE: Reintento manual / automático
    ERROR --> [*]: Reintentos agotados
    TERMINADO --> [*]
```

## ¿Quién despacha? Un solo punto de entrada, tres disparadores

El despacho (`POST /generaciones` a sisrespdf) es **una única función en
core-interface** — "si hay slot libre, tomar el `PENDIENTE` más viejo y
despacharlo" — invocada desde tres lugares:

| Disparador | Cuándo | Frecuencia |
| ---------- | ------ | ---------- |
| **Al encolar** | core-interface inserta un job nuevo y no hay nada `PROCESANDO` (la cola estaba vacía). | Solo cuando la cola arranca de cero. |
| **Al cerrar** (consumer de SQS) | Tras guardar el PDF y marcar `TERMINADO`/`ERROR`, en el mismo acto despacha el siguiente. Es el encadenamiento normal. | El 99% de los despachos. |
| **Watchdog** | Encuentra `PENDIENTE`s con el slot libre: la cadena se cortó. | Solo ante fallas. |

El cron **no** despacha en el caso normal: el motor es el consumer de SQS.
Que dos disparadores coincidan es inocuo: los tres pasan por el mismo update
condicional (ver abajo) y sisrespdf además rechaza con `409` si está ocupado.

## El cron como watchdog (no como motor)

El cron corre cada 10–15 minutos, consulta **únicamente la tabla de jobs**
(apoyándose en los timestamps de cada transición: `despachado_at`,
`actualizado_at`) y verifica dos anomalías.

### 1. ¿sisrespdf colgó? — jobs `PROCESANDO` hace demasiado tiempo

```sql
SELECT * FROM jobs
WHERE estado = 'PROCESANDO'
  AND despachado_at < NOW() - INTERVAL '2 hours';
```

Si un job aparece acá hay dos causas posibles, y se distinguen con un `HEAD` a
S3 sobre `resultados/{jobId}.pdf` y `resultados/{jobId}.error.json`:

- **El objeto existe en S3** → la generación terminó; lo que falló fue el
  cierre (el consumer explotó después del evento, o el mensaje terminó en una
  DLQ). No se regenera nada: el watchdog ejecuta el mismo cierre que haría el
  consumer — baja el PDF, lo guarda, marca `TERMINADO`. Cuarenta minutos de
  trabajo rescatados.
- **No hay nada en S3** → sisrespdf murió a mitad de la generación. Incrementa
  `reintentos` y vuelve el job a `PENDIENTE` para re-despacho, o lo pasa a
  `ERROR` si agotó los intentos. Como el JSON sigue en `entradas/`, el
  reintento no re-transmite nada.

Opcionalmente, un `GET /health` a sisrespdf sirve como señal temprana (si no
responde, no hace falta esperar las 2 horas), pero el chequeo contra S3 es el
que decide.

### 2. ¿La cadena se cortó? — trabajo pendiente sin nadie procesando

```sql
SELECT COUNT(*) FROM jobs WHERE estado = 'PROCESANDO';
-- si es menor que N (hoy N=1):
SELECT * FROM jobs WHERE estado = 'PENDIENTE'
ORDER BY creado_at ASC LIMIT 1;
```

Si hay `PENDIENTE`s y el slot está libre, algún eslabón del encadenamiento
falló (p. ej. el consumer marcó `TERMINADO` pero se cayó antes de despachar el
siguiente). El watchdog despacha el más viejo, igual que lo haría el consumer.

### Concurrencia entre watchdog y consumer

Ambos pueden intentar cerrar o despachar el mismo job a la vez. La protección
son **updates condicionales** sobre el estado:

```sql
UPDATE jobs SET estado = 'PROCESANDO', despachado_at = NOW()
WHERE id = ? AND estado = 'PENDIENTE';
```

Solo se actúa si el update afectó una fila; el que pierde la carrera no hace
nada. Con eso, la coincidencia es inocua.

En resumen: la tabla dice qué *debería* estar pasando, S3 dice qué pasó *de
verdad*, y el watchdog reconcilia las dos. El 99% de las ejecuciones no hace
nada — el motor del flujo son los eventos; el cron es la red de seguridad.

## Decisiones y alternativas descartadas

| Alternativa | Por qué se descartó |
| ----------- | ------------------- |
| **Encolamiento por DB con cron como motor** | El polling constante era evitable teniendo SQS: los eventos de S3 dan la señal de finalización sin latencia ni consultas periódicas. La tabla se conserva, pero como fuente de verdad, no como mecanismo de transporte. |
| **JSON en el body HTTP (ida y vuelta de consultas)** | Empuja megas por HTTP sin necesidad; el payload pesado en tránsito es el origen del problema. Con S3 el JSON queda persistido y los reintentos no re-transmiten nada. |
| **Webhook de sisrespdf hacia core-interface** | Si el callback se pierde (core-interface reiniciando), el job queda huérfano y se necesita un polling de reconciliación igual. SQS es durable: el mensaje espera. |
| **Redis para el estado de los jobs en sisrespdf** | Su único rol era sobrevivir reinicios de sisrespdf antes de que core-interface consultara el estado. Con S3 como estado durable (el PDF/error subido *es* el estado) queda redundante. Reconsiderar solo si algún día hay múltiples instancias que necesiten locks o estado compartido. |
| **sisrespdf como consumer directo de SQS** | Válido, pero convierte a sisrespdf en un worker de cola (cambio de contrato más invasivo) y se pierde el control fino del "de a uno" que da la máquina de estados. Reconsiderar si el volumen exige paralelizar. |

## Detalles de implementación importantes

- **Idempotencia en sisrespdf**: si recibe un `POST /generaciones` de un jobId
  que ya está procesando o ya terminó, responde el estado actual en vez de
  arrancar de nuevo. Hace seguros los reintentos del dispatcher.
- **Slot único explícito**: sisrespdf rechaza con `409 Conflict` si le mandan
  un job mientras procesa otro. Doble protección junto con la máquina de
  estados.
- **Lifecycle policy en el bucket**: borrado automático de JSONs y PDFs a los
  N días para que el bucket no crezca sin límite.
- **Límite de concurrencia configurable**: el "de a uno" es una regla del
  dispatcher ("máximo N en `PROCESANDO`", hoy N=1). Dejarlo configurable desde
  el arranque.
- **Métrica de profundidad de cola**: un count de `PENDIENTE` expuesto como
  métrica, para ver venir el backlog con tiempo.

## Capacidad y escalamiento

Con ~20 resúmenes por día a 40 minutos cada uno, de a uno, se usan ~13 horas de
procesamiento diario: **~55% de la capacidad teórica del slot único** (máximo
~36/día). Alcanza, pero el margen no es enorme: un pico de fin de mes acumula
backlog (tolerable al no haber SLA, pero conviene monitorearlo).

Cuando el volumen lo exija, el diseño escala sin cambios estructurales:

1. Levantar una segunda instancia de sisrespdf.
2. Subir el límite del dispatcher de N=1 a N=2.

Nada más cambia: la tabla de estados, S3 y SQS ya soportan concurrencia.

## Pendiente de definir con el equipo

- **¿El PDF debe vivir *dentro* de la DB?** Hoy es requisito, pero blobs de
  cientos de MB (43.000 páginas) en una DB relacional encarecen backups y
  restores. Alternativa a evaluar: PDF en S3 y en la DB solo la referencia +
  metadata.
- Valor exacto del timeout del watchdog (propuesto: ~2 h) y política de
  reintentos (propuesto: 2–3 intentos antes de `ERROR` definitivo).
- Convención definitiva de nombres/prefijos en el bucket y política de
  retención (lifecycle).
