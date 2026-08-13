# Generación asíncrona de resúmenes de cuenta pesados

> Propuesta de arquitectura para procesar resúmenes cuyo JSON supera 1 MB y cuya
> generación en PDF demora ~40 minutos, sin mantener conexiones HTTP abiertas.

## Contexto

| Componente             | Rol                                                                        |
| ---------------------- | -------------------------------------------------------------------------- |
| **pdf_generator**      | Recibe un JSON y genera el resumen de cuenta en PDF. Hoy el contrato es sincrónico (request/response HTTP). |
| **digest_orchestrator**| Arma y envía los JSON; ya clasifica los que pesan más de 1 MB. Es dueño de la DB y responsable de persistir el PDF. |

### El problema

- Los resúmenes pesados (hasta ~43.000 páginas) tardan **~40 minutos** en generarse.
- Ninguna conexión HTTP sobrevive abierta ese tiempo (timeouts de load balancers,
  proxies y clientes).
- El contrato request/response de pdf_generator es sincrónico, pero el trabajo es
  de naturaleza batch/asíncrona.

### Restricciones

- pdf_generator **no puede acceder a las entidades de la DB** de negocio.
- pdf_generator sí puede conocer: un bucket S3 nuevo y la URL de un endpoint de
  notificación de digest_orchestrator (por configuración).
- **No hay SQS/SNS disponible.**
- Por capacidad (memoria/CPU), se procesa **de a un resumen a la vez**.
- Volumen estimado: **~600 resúmenes pesados por mes** (~20 por día). Sin SLA ni
  fecha límite: la generación es asíncrona, no por demanda.

## Principio rector

**Separar el plano de datos del plano de control.**

- Los payloads pesados (JSON de entrada, PDF de salida) **nunca viajan por
  HTTP**: viajan por S3.
- Por HTTP solo viajan mensajes chicos: IDs, estados y referencias (keys de S3).
- S3 es la **fuente de verdad de qué pasó de verdad**; el callback HTTP es solo
  un aviso ("andá a mirar"), y el watchdog reconcilia cuando el aviso se pierde.

## Arquitectura propuesta

### Piezas

| Pieza | Responsabilidad |
| ----- | --------------- |
| **Tabla de jobs** (DB de digest_orchestrator) | Fuente de verdad del estado de cada job: `id`, `s3_key_json`, `estado`, `reintentos`, `creado_at`, `despachado_at`, `actualizado_at`. |
| **Bucket S3** | Transporte de datos en ambas direcciones: `entradas/{jobId}.json` y `resultados/{jobId}.pdf` (o `resultados/{jobId}.error.json` si falló). |
| **`POST /generaciones`** (pdf_generator) | Acepta `{ jobId, s3KeyJson }`, responde `202 Accepted` en milisegundos y procesa en background. Responde `409 Conflict` si ya hay un job en curso. |
| **`POST /jobs/{jobId}/notificacion`** (digest_orchestrator) | Callback que pdf_generator invoca al terminar (éxito o error). Aviso mínimo e idempotente: dispara el cierre, no transporta el resultado. |
| **Cron watchdog** (digest_orchestrator) | Corre cada 10–15 min. Reconcilia tabla vs. S3 y rescata anomalías; no es el motor del flujo. |

### Diagrama de arquitectura y flujo entre microservicios

Las flechas llenas son el plano de control (mensajes chicos por HTTP); las
flechas punteadas son el plano de datos (payloads pesados por S3).

```mermaid
flowchart LR
    subgraph DO["digest_orchestrator"]
        ENC["Encolador<br/>(detecta JSON > 1 MB)"]
        DISP["Dispatcher<br/>(slot único, N=1)"]
        NOTIF["POST /jobs/{id}/notificacion<br/>(cierre + encadenamiento)"]
        WD["Cron watchdog<br/>(cada 10–15 min)"]
    end

    DB[("DB<br/>tabla de jobs")]
    S3[("Bucket S3<br/>entradas/ · resultados/")]

    subgraph PG["pdf_generator"]
        API["POST /generaciones<br/>(202 / 409)"]
        GEN["Generación del PDF<br/>(~40 min)"]
    end

    ENC -- "1· INSERT PENDIENTE" --> DB
    ENC -. "2· PUT entradas/{id}.json" .-> S3
    ENC -- "3· si slot libre" --> DISP
    DISP -- "4· POST { jobId, s3KeyJson }" --> API
    API --> GEN
    GEN -. "5· GET entradas/{id}.json" .-> S3
    GEN -. "6· PUT resultados/{id}.pdf<br/>o {id}.error.json" .-> S3
    GEN -- "7· callback (con reintentos)" --> NOTIF
    NOTIF -. "8· GET resultados/{id}.pdf" .-> S3
    NOTIF -- "9· guarda PDF · TERMINADO" --> DB
    NOTIF -- "10· despacha siguiente" --> DISP
    WD -- "lee estados" --> DB
    WD -. "HEAD resultados/ (reconcilia)" .-> S3
    WD -- "rescate: cierre o re-despacho" --> DISP
```

### Flujo

1. **Encolado.** digest_orchestrator detecta el JSON pesado, lo sube a S3
   (`entradas/{jobId}.json`) e inserta el registro `PENDIENTE` en su tabla.
   En ese mismo acto chequea: si no hay ningún job `PROCESANDO`, despacha ya.
2. **Despacho.** `POST /generaciones` a pdf_generator con `{ jobId, s3KeyJson }`.
   pdf_generator responde `202` y el job pasa a `PROCESANDO`.
3. **Generación.** pdf_generator baja el JSON de S3 y genera el PDF (~40 min).
4. **Resultado a S3 — el orden es sagrado.** pdf_generator sube el resultado a
   S3 **antes** de avisar: `resultados/{jobId}.pdf` si salió bien, o
   `resultados/{jobId}.error.json` con el detalle si falló. Éxito y error
   terminan igual: con un objeto en S3. Si pdf_generator muere entre el upload
   y el aviso, el trabajo no se pierde.
5. **Callback.** pdf_generator invoca `POST /jobs/{jobId}/notificacion` en
   digest_orchestrator. Reintenta 2–3 veces con backoff; si todos los intentos
   fallan, **se olvida**: el resultado ya está en S3 y el watchdog lo rescata.
   pdf_generator no acumula estado por callbacks fallidos — su responsabilidad
   terminó al subir el archivo.
6. **Cierre y encadenamiento.** El handler de la notificación verifica contra
   S3 (no le cree ciegamente al payload), baja el PDF, lo guarda en la DB,
   marca el job `TERMINADO` (o `ERROR`) y **en ese mismo acto despacha el
   siguiente `PENDIENTE`**. Cada finalización dispara la siguiente generación:
   la cadena se auto-alimenta.

### Diagrama de secuencia

```mermaid
sequenceDiagram
    autonumber
    participant DO as digest_orchestrator
    participant DB as DB (tabla de jobs)
    participant S3 as Bucket S3
    participant PG as pdf_generator

    Note over DO: Detecta JSON > 1 MB
    DO->>S3: PUT entradas/{jobId}.json
    DO->>DB: INSERT job (PENDIENTE)
    DO->>DB: ¿Hay job PROCESANDO?
    DB-->>DO: No
    DO->>PG: POST /generaciones { jobId, s3KeyJson }
    PG-->>DO: 202 Accepted
    DO->>DB: UPDATE job → PROCESANDO

    PG->>S3: GET entradas/{jobId}.json
    Note over PG: Genera el PDF (~40 min)

    alt Generación exitosa
        PG->>S3: PUT resultados/{jobId}.pdf
    else Falla la generación
        PG->>S3: PUT resultados/{jobId}.error.json
    end

    Note over PG: Primero S3, después el aviso
    PG->>DO: POST /jobs/{jobId}/notificacion (reintenta 2–3 veces)
    DO->>S3: HEAD/GET resultados/{jobId}.pdf (verifica)
    DO->>DB: Guarda PDF + UPDATE job → TERMINADO / ERROR
    DO->>DB: ¿Hay PENDIENTE?
    DB-->>DO: Sí, siguiente job
    DO->>PG: POST /generaciones (siguiente)
    Note over DO,PG: La cadena se auto-alimenta

    opt Callback perdido (digest_orchestrator caído en ese momento)
        Note over DO: Watchdog (cada 10–15 min):<br/>HEAD resultados/ por cada PROCESANDO
        DO->>S3: HEAD resultados/{jobId}.pdf → existe
        DO->>DB: Cierre normal + despacho del siguiente
    end
```

### Máquina de estados del job

```mermaid
stateDiagram-v2
    [*] --> PENDIENTE: JSON subido a S3 + INSERT
    PENDIENTE --> PROCESANDO: Despacho aceptado (202)
    PROCESANDO --> TERMINADO: PDF guardado en DB
    PROCESANDO --> ERROR: error.json recibido
    PROCESANDO --> PENDIENTE: Watchdog (> 2 h sin resultado en S3,\ncon reintentos disponibles)
    ERROR --> PENDIENTE: Reintento manual / automático
    ERROR --> [*]: Reintentos agotados
    TERMINADO --> [*]
```

## ¿Quién despacha? Un solo punto de entrada, tres disparadores

El despacho (`POST /generaciones` a pdf_generator) es **una única función en
digest_orchestrator** — "si hay slot libre, tomar el `PENDIENTE` más viejo y
despacharlo" — invocada desde tres lugares:

| Disparador | Cuándo | Frecuencia |
| ---------- | ------ | ---------- |
| **Al encolar** | digest_orchestrator inserta un job nuevo y no hay nada `PROCESANDO` (la cola estaba vacía). | Solo cuando la cola arranca de cero. |
| **Al cerrar** (handler de notificación) | Tras guardar el PDF y marcar `TERMINADO`/`ERROR`, en el mismo acto despacha el siguiente. Es el encadenamiento normal. | El 99% de los despachos. |
| **Watchdog** | Encuentra `PENDIENTE`s con el slot libre, o cierra un job cuyo callback se perdió. | Solo ante fallas. |

El cron **no** despacha en el caso normal: el motor es el callback de
pdf_generator. Que dos disparadores coincidan es inocuo: los tres pasan por el
mismo update condicional (ver abajo) y pdf_generator además rechaza con `409`
si está ocupado.

## El callback: reglas de diseño

- **Aviso mínimo e idempotente, no transporte del resultado.** El body lleva el
  jobId y a lo sumo la key de S3. digest_orchestrator verifica contra S3 y su
  tabla antes de actuar. Si el aviso llega dos veces, el update condicional
  hace que el segundo no haga nada.
- **Primero S3, después el aviso** (nunca al revés). S3 es la fuente de verdad;
  el callback es el timbre.
- **Reintentos acotados y sin estado**: 2–3 intentos con backoff y listo. El
  watchdog cubre el resto.
- **El caso de error también avisa**: sube `error.json` y llama al mismo
  endpoint. El flujo de falla no depende solo del watchdog.
- **Costo de acoplamiento asumido**: pdf_generator ahora conoce la URL de
  digest_orchestrator (antes solo conocía S3). Va por configuración.

## El cron como watchdog (no como motor)

El cron corre cada 10–15 minutos, consulta **únicamente la tabla de jobs**
(apoyándose en los timestamps de cada transición: `despachado_at`,
`actualizado_at`) y reconcilia contra S3.

### 1. ¿Se perdió un callback? — chequeo barato en cada corrida

Por **cada** job `PROCESANDO` (hoy a lo sumo uno), un `HEAD` a S3 sobre
`resultados/{jobId}.pdf` y `resultados/{jobId}.error.json`:

- **El objeto existe en S3** → la generación terminó pero el aviso nunca llegó
  (digest_orchestrator estaba caído o deployando, o los reintentos del callback
  se agotaron). No se regenera nada: el watchdog ejecuta el mismo cierre que
  haría el handler de notificación — baja el PDF, lo guarda, marca `TERMINADO`
  y despacha el siguiente. Un callback perdido cuesta como máximo una corrida
  del cron (~15 min), irrelevante contra los 40 de generación.
- **No hay nada en S3** → la generación sigue en curso (o colgó). Se pasa al
  chequeo 2.

### 2. ¿pdf_generator colgó? — jobs `PROCESANDO` hace demasiado tiempo

```sql
SELECT * FROM jobs
WHERE estado = 'PROCESANDO'
  AND despachado_at < NOW() - INTERVAL '2 hours';
```

Si un job supera el umbral **y no hay nada en S3**, pdf_generator murió a
mitad de la generación. El watchdog incrementa `reintentos` y vuelve el job a
`PENDIENTE` para re-despacho, o lo pasa a `ERROR` si agotó los intentos. Como
el JSON sigue en `entradas/`, el reintento no re-transmite nada.

Opcionalmente, un `GET /health` a pdf_generator sirve como señal temprana (si
no responde, no hace falta esperar las 2 horas), pero el chequeo contra S3 es
el que decide.

### 3. ¿La cadena se cortó? — trabajo pendiente sin nadie procesando

```sql
SELECT COUNT(*) FROM jobs WHERE estado = 'PROCESANDO';
-- si es menor que N (hoy N=1):
SELECT * FROM jobs WHERE estado = 'PENDIENTE'
ORDER BY creado_at ASC LIMIT 1;
```

Si hay `PENDIENTE`s y el slot está libre, algún eslabón del encadenamiento
falló (p. ej. el handler marcó `TERMINADO` pero se cayó antes de despachar el
siguiente). El watchdog despacha el más viejo, igual que lo haría el handler.

### Concurrencia entre watchdog y handler de notificación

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
nada — el motor del flujo es el callback; el cron es la red de seguridad.

## Decisiones y alternativas descartadas

| Alternativa | Por qué se descartó |
| ----------- | ------------------- |
| **S3 Event Notification → SNS/SQS** | Era la variante preferida (mensaje de finalización durable sin acoplar pdf_generator a digest_orchestrator), pero **no hay SQS/SNS disponible** en la infraestructura. El callback + watchdog logra la misma robustez: la durabilidad la aporta S3, y el watchdog reemplaza a la cola como garantía de entrega. |
| **Encolamiento por DB con cron como motor** | El cron pasa de motor a red de seguridad: el flujo lo mueven el encadenamiento y el callback, sin polling constante. La tabla se conserva, pero como fuente de verdad, no como mecanismo de transporte. |
| **JSON en el body HTTP (ida y vuelta de consultas)** | Empuja megas por HTTP sin necesidad; el payload pesado en tránsito es el origen del problema. Con S3 el JSON queda persistido y los reintentos no re-transmiten nada. |
| **Callback como único mecanismo (sin watchdog)** | Un callback perdido (digest_orchestrator reiniciando en ese momento) deja el job huérfano para siempre. El callback solo es aceptable **porque** existe la reconciliación contra S3. |
| **Redis para el estado de los jobs en pdf_generator** | Su único rol era sobrevivir reinicios de pdf_generator antes de que se consultara el estado. Con S3 como estado durable (el PDF/error subido *es* el estado) queda redundante. Reconsiderar solo si algún día hay múltiples instancias que necesiten locks o estado compartido. |
| **Polling HTTP de estado (`GET /generaciones/{id}`)** | Válido y simple, pero requiere que pdf_generator mantenga estado consultable de sus jobs (memoria o Redis) y agrega latencia de polling. El callback + reconciliación por S3 cubre lo mismo sin ese estado. Queda como alternativa si el acoplamiento del callback molestara. |

## Detalles de implementación importantes

- **Idempotencia en pdf_generator**: si recibe un `POST /generaciones` de un
  jobId que ya está procesando o ya terminó, responde el estado actual en vez
  de arrancar de nuevo. Hace seguros los reintentos del dispatcher.
- **Slot único explícito**: pdf_generator rechaza con `409 Conflict` si le
  mandan un job mientras procesa otro. Doble protección junto con la máquina
  de estados.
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

1. Levantar una segunda instancia de pdf_generator.
2. Subir el límite del dispatcher de N=1 a N=2.

Nada más cambia: la tabla de estados, S3 y el callback ya soportan concurrencia.

## Pendiente de definir con el equipo

- **¿El PDF debe vivir *dentro* de la DB?** Hoy es requisito, pero blobs de
  cientos de MB (43.000 páginas) en una DB relacional encarecen backups y
  restores. Alternativa a evaluar: PDF en S3 y en la DB solo la referencia +
  metadata.
- Valor exacto del timeout del watchdog (propuesto: ~2 h) y política de
  reintentos (propuesto: 2–3 intentos antes de `ERROR` definitivo).
- Convención definitiva de nombres/prefijos en el bucket y política de
  retención (lifecycle).
- Autenticación del callback (`POST /jobs/{jobId}/notificacion`): token de
  servicio o mTLS, para que solo pdf_generator pueda invocarlo.
