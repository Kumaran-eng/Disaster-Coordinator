# Community Support

A local-first community response app. The backend uses Python's standard library, SQLite, a Gemini 2.5 Flash REST call for triage, and live browser notifications over Server-Sent Events. No Docker or `pip install` is needed.

## Run on Windows

1. Copy `.env.example` to `.env` if `.env` does not already exist. Add your Gemini API key as `GEMINI_API_KEY`; keep the key only in this server-side file. Set a private `TEAM_INVITE_CODE` for provider signups.
2. From the project folder run:

   ```powershell
   python -m backend.main
   ```

3. Open `http://127.0.0.1:8001` (or the port set in `.env`).

SQLite creates `community.sqlite3` on first launch. Requests and notifications are stored there. If no Gemini key is set or the model call is unavailable, the app uses a local keyword/count fallback so the rest of the workflow remains usable.

## Workflow

- People submit a plain-language help request with location coordinates.
- Local officers submit field reports with a map pin or device location. The report agent extracts hazard type and severity from the officer's wording, and the Leaflet heat layer maps those observations around Wayanad.
- The triage agent classifies food, rescue, hospital, or other requests and extracts the affected headcount.
- The dispatch step filters teams by availability and capacity, then offers the request to the closest eligible team.
- Teams can accept or decline; a decline dispatches to the next eligible team. Requesters receive offer, acceptance, and completion updates over SSE.
- Local officers can report hazards with a map pin or device location. The report agent classifies incident type and severity, then plots the observation on the Wayanad Leaflet map and updates other officer sessions live.
- Food capacity is compared with requested headcount; hospital beds are checked against headcount. Rescue teams must have at least one available team.

## API

- `POST /api/auth/signup`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`
- `GET|PUT /api/team/profile`, `GET /api/team/assignments`
- `POST /api/requests`, `GET /api/requests/mine`
- `POST /api/assignments/{id}/respond`, `POST /api/assignments/{id}/complete`
- `GET|POST /api/officer/reports` (local officer sessions)
- `GET /api/notifications`, `GET /api/events`, `GET /healthz`

The included SSE subscriber queues are process-local, so this setup is intended for a single Python process. For public production hosting, put it behind HTTPS and configure `COOKIE_SECURE=true`.
