# bulk-digest-analyzer

> Express API designed for analyzing heavy summary (digest) generation workloads.

---

## 📋 Requirements

* **Node.js** >= 20
* **npm** >= 10

---

## 🚀 Getting Started

### 1. Installation

```bash
npm install
```

### 2. Environment Configuration

Create a `.env` file in the root directory or set your environment variables directly:

```env
PORT=3000
NODE_ENV=development
```

### 3. Running the Application

```bash
# Development (watch mode)
npm run dev

# Production
npm start
```

By default, the server runs at **`http://localhost:3000`**.

---

## 📡 API Reference

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/health` | Service health check |

---

## 📂 Project Structure

```text
src/
├── app.js          # Express application factory & middleware setup
├── server.js       # HTTP server bootstrap & entry point
└── routes/
    └── health.js   # Health check route handler
```

---

## 📚 Architecture & Documentation

* **[Generación asíncrona de resúmenes pesados](docs/generacion-resumenes-pesados.md)**  
  Architecture proposal outlining the S3 + callback pattern between `digest_orchestrator` and `pdf_generator`.
