# MedTrack AI — Medical Expiry & Manufacturing Code Tracking

A 3-tier full-stack web application built with **React.js** (separated `App.jsx` and `style.css`), **Python FastAPI**, **Gemini Vision AI**, **Supabase PostgreSQL**, and automated **Gmail SMTP + Twilio WhatsApp/SMS** expiry alerting.

---

## Architecture Overview

| Tier | Stack | Responsibility |
| :--- | :--- | :--- |
| **Tier 1 — Frontend** | React 18 + Vite (`src/App.jsx`, `src/style.css`) | Top navigation bar with live Alerts badge & drawer, **AI Camera Scanner** (`getUserMedia` + upload fallback + Web Audio expired alarm), **Shopkeeper FEFO Portal**, and **Patient Box** cabinet cards |
| **Tier 2 — Backend API & AI** | Python FastAPI + `google-genai` + APScheduler | `POST /api/scan` Gemini Vision OCR, FEFO CRUD endpoints (`GET/POST/DELETE /api/records`), manual & scheduled daily Gmail SMTP + Twilio WhatsApp/SMS alerts (`POST /api/send-alert/{id}`) |
| **Tier 3 — Database** | Supabase PostgreSQL (`supabase/schema.sql`) | `medicines` table with FEFO indexes (`expiry_date ASC`), role check (`shopkeeper` / `patient`), batch/QR metadata, and contact info *(includes an automatic local SQLite fallback when `SUPABASE_URL` is unset for instant local testing)* |

---

## Project Structure

```text
medicine/
├── supabase/
│   └── schema.sql               # Tier 3: Supabase PostgreSQL schema & FEFO indexes
├── backend/
│   ├── main.py                  # FastAPI REST API + daily scheduler lifespan
│   ├── config.py                # Environment settings loader
│   ├── models.py                # Pydantic request/response schemas
│   ├── requirements.txt
│   ├── .env.example
│   ├── services/
│   │   ├── expiry.py            # Date normalization & SAFE / EXPIRING_SOON (<=60d) / EXPIRED logic
│   │   ├── gemini_vision.py     # Gemini Vision tablet packet extractor
│   │   ├── database.py          # Supabase PostgreSQL repository (FEFO sorted)
│   │   ├── alerts.py            # Gmail SMTP email + Twilio WhatsApp & SMS dispatcher
│   │   └── scheduler.py         # Daily APScheduler background expiry check job
│   └── tests/
│       └── test_api.py          # Pytest FastAPI endpoint & FEFO unit tests
└── frontend/
    ├── package.json
    ├── vite.config.js           # Proxies /api to http://127.0.0.1:8000
    ├── index.html
    ├── .env.example
    └── src/
        ├── main.jsx
        ├── App.jsx              # Separated React application & 3 child views
        └── style.css            # Separated clinical stylesheet
```

---

## Setup & Running Locally

### 1. Tier 3 — Supabase PostgreSQL Setup
1. Open your Supabase project dashboard and navigate to **SQL Editor**.
2. Paste and run the contents of [`supabase/schema.sql`](supabase/schema.sql) to create the `medicines` table and FEFO indexes.
3. Copy your **Project URL** and **API Key** (`service_role` recommended for backend) from **Project Settings → API**.

### 2. Tier 2 — Python FastAPI Backend
```powershell
cd backend
copy .env.example .env
# Edit backend/.env with your GEMINI_API_KEY, SUPABASE_URL, SUPABASE_KEY,
# GMAIL_ADDRESS, GMAIL_APP_PASSWORD, and Twilio credentials.

# Activate virtual environment & install dependencies
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt

# Start the FastAPI server (port 8000)
uvicorn main:app --reload --port 8000
```

Interactive Swagger API documentation is available at `http://localhost:8000/docs`.

### 3. Tier 1 — React.js Frontend
```powershell
cd frontend
npm install
npm run dev
```

Open **`http://localhost:5173`** in your browser.

---

## API Endpoints Reference

| Method & Path | Description |
| :--- | :--- |
| `POST /api/scan` | Accepts multipart `file` (camera capture or image upload), extracts Tablet Name, Batch/Mfg Code, QR/Serial ID, and Expiry Date via Gemini Vision AI, and evaluates status (`SAFE`, `EXPIRING_SOON`, `EXPIRED`). |
| `GET /api/records` | Returns all medicines sorted earliest expiry first (**FEFO**). Supports `?role=shopkeeper\|patient` and `?status=SAFE\|EXPIRING_SOON\|EXPIRED`. |
| `POST /api/records` | Inserts a new record into Supabase PostgreSQL and automatically queues an alert if expired or expiring within 60 days. |
| `DELETE /api/records/{id}` | Deletes a medicine record by UUID. |
| `POST /api/send-alert/{id}` | Immediately sends real Gmail SMTP email and Twilio WhatsApp/SMS notifications to the saved contact. |
| `GET /api/alerts/summary` | Returns live counts (`expired_count`, `expiring_soon_count`, `urgent_count`) for the top-nav badge. |
| `POST /api/alerts/run-daily-check` | Manually triggers the daily expiry alert sweep across all records. |
| `GET /api/health` | Reports API health, active database mode (`supabase` or `local_sqlite_fallback`), integration readiness, and scheduler schedule. |

---

## Running Backend Tests

```powershell
cd backend
.\.venv\Scripts\python.exe -m pytest -v
```
