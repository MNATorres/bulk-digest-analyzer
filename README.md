# bulk-digest-analyzer

Express API for analyzing heavy summary (digest) generation workloads.

## Requirements

- Node.js >= 20

## Setup

```bash
npm install
```

## Run

```bash
npm run dev    # watch mode
npm start      # production
```

The server listens on `http://localhost:3000` by default. Override it with the
`PORT` environment variable.

## Endpoints

| Method | Path      | Description          |
| ------ | --------- | -------------------- |
| GET    | `/health` | Service health check |

## Documentation

- [Generación asíncrona de resúmenes pesados](docs/generacion-resumenes-pesados.md) —
  architecture proposal for the S3 + SQS event-driven flow between
  sisres-core-interface and sisrespdf.

## Project structure

```
src/
  app.js            Express app factory
  server.js         HTTP server bootstrap
  routes/
    health.js       Health check route
```
