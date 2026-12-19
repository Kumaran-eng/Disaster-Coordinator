<div align="center">

<img src="docs/assets/banner.svg" alt="Community Support: route-aware multi-agent disaster coordination for Wayanad" width="100%">

<br>

**During landslides and floods, picking the closest relief team often sends trucks straight into a blocked bridge.**  
**Community Support connects citizens, relief teams, and local field officers — checking live road hazards before dispatching help.**

<br>

![workspaces](https://img.shields.io/badge/workspaces-5%20roles-34d399?style=flat-square&labelColor=0b1117)
![routing](https://img.shields.io/badge/routing-hazard--aware-34d399?style=flat-square&labelColor=0b1117)
![python](https://img.shields.io/badge/Python-3.12-3776AB?style=flat-square&logo=python&logoColor=white&labelColor=0b1117)
![langgraph](https://img.shields.io/badge/LangGraph-Agentic%20Coordinator-1C3C3C?style=flat-square&logo=langchain&logoColor=white&labelColor=0b1117)
![groq](https://img.shields.io/badge/Groq-gpt--oss--120b-F55036?style=flat-square&labelColor=0b1117)
![gemini](https://img.shields.io/badge/Gemini-Voice%20STT%20%26%20Call-4285F4?style=flat-square&logo=googlegemini&logoColor=white&labelColor=0b1117)
![leaflet](https://img.shields.io/badge/Leaflet-Satellite%20%2B%20Heat-199900?style=flat-square&logo=leaflet&logoColor=white&labelColor=0b1117)
![sqlite](https://img.shields.io/badge/SQLite-Local--First-003B57?style=flat-square&logo=sqlite&logoColor=white&labelColor=0b1117)
![vercel](https://img.shields.io/badge/Demo-Vercel%20Ready-000000?style=flat-square&logo=vercel&logoColor=white&labelColor=0b1117)

<br>

[**⚡ See it in action**](#-see-it-in-action) &nbsp;·&nbsp;
[**🧭 How it routes**](#-the-dispatch--hazard-pipeline) &nbsp;·&nbsp;
[**🆚 Why it matters**](#-naive-nearest-team-ai-vs-community-support) &nbsp;·&nbsp;
[**🧠 What is inside**](#-what-is-inside) &nbsp;·&nbsp;
[**🚀 Run locally**](#-run-locally) &nbsp;·&nbsp;
[**☁️ Zero-Key Demo**](demo-vercel/README.md)

<sub>Wayanad District Disaster Response Platform · **People** · **Food Supply** · **Rescue** · **Hospital** · **Local Officer**</sub>

</div>

<br>
TEAM_INVITE_CODE=wayanad-local-team-setup

> **The hard part isn't classifying a help message. It's dispatching around live road blockages without overwhelming teams.**  
> Most emergency tools just log requests into a static feed. **Community Support** uses a LangGraph tool-calling coordinator (`openai/gpt-oss-120b` via Groq) backed by SQLite, Server-Sent Events (SSE), Leaflet satellite/heat maps, and Gemini Voice (`gemini-3.5-flash`) — cross-checking every dispatch against live officer and citizen road hazards before assigning a team.

<br>

## ⚡ See it in action

<table>
<tr>
<td width="50%" valign="top"><img src="docs/assets/people-chat-picker.jpg" alt="People workspace guided Chat popup picker and autonomous rockfall clarification"><br><sub><b>People Chat &amp; Clarification Picker.</b> Citizens tap structured options in the translucent charcoal-sage picker or type freely; when a route is blocked by rockfall, the coordinator asks clarifying follow-ups automatically.</sub></td>
<td width="50%" valign="top"><img src="docs/assets/people-voice-call.jpg" alt="People Voice Call bot screen with live transcript and processing status"><br><sub><b>People Voice Call Bot (`Chat | Call`).</b> Powered by Gemini Voice (`gemini-3.5-flash`) for speech recognition and spoken replies across English, Tamil, Malayalam, Hindi, Kannada, Telugu, and more.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/assets/food-route-advisory.png" alt="Food Supply team assignment card with Leaflet map, paired rescue clearance, and route advisory"><br><sub><b>Food Supply &amp; Live Route Advisory (`Chat | Work`).</b> Incoming cards render a live Leaflet map, paired Rescue route-clearance status, and combined Officer + Citizen hazard cautions right above Accept/Decline.</sub></td>
<td width="50%" valign="top"><img src="docs/assets/officer-hazard-heatmap.png" alt="Local Officer Report desk with quick incident chips, intensity selector, and Leaflet hazard heatmap"><br><sub><b>Officer Hazard Map &amp; Heatmap (`Chat | Report`).</b> Officers select incident chips, landmark/GPS, and Green/Yellow/Orange/Red intensity — updating map pins, heat halos, and active team advisories in real time.</sub></td>
</tr>
</table>

<br>

## 🧭 The dispatch & hazard pipeline

<div align="center">
<img src="docs/assets/pipeline.svg" alt="Community Support pipeline: People intake, Triage and Clarify, Officer Hazard Corridor check, Role-Aware Dispatch" width="100%">
</div>

<br>

## 🆚 Naive Nearest-Team AI vs Community Support

| Scenario | **Community Support** | Basic Nearest-Team Matcher |
|---|---|---|
| Blocked road between team & victim | **Checks 5 km hazard corridor** and routes around blocked segments to pick unblocked Team B | Sends closer Team A straight into the landslide |
| Food/Hospital route hits rockfall | **Auto-dispatches paired Rescue clearance** + attaches Route Advisory card | Aid vehicles arrive unaware of road blockages |
| Request exceeds one kitchen/ward | **Splits allocation across multiple teams** (e.g., 50 + 30 = 80) | Fails or leaves request unmatched |
| Flood vs structural rescue | Matches **`Boats` to floods**, **`Rescue Radar` to structural collapses** | Assigns wrong rescue gear |
| Hospital critical triage | Reserves scaled doctors (`N` critical, `⌈N/3⌉` urgent) & **auto-dispatches/restores ambulances** | Overbooks doctors or ignores ambulance return |
| Completed work & cleared roads | **Cleared hazards vanish from Officer map**; completed tasks disappear from active team inboxes | Stale markers clutter live operations |

<br>

## 🧠 What is inside

| Layer | Implementation |
|---|---|
| **LangGraph Coordinator** (`backend/agents.py`) | `StateGraph` tool-calling agent powered by **Groq (`openai/gpt-oss-120b`)** with deterministic LangGraph policy fallback when offline/rate-limited. Tools: `get_nearby_hazards`, `get_available_teams`, `split_and_assign`, `pair_rescue_clearance`, `ask_requester`. |
| **Triage & Officer Analysis** (`backend/agents.py`) | Extracts category, rescue subtype (`flood`, `structural`, `stranded`), urgency (`critical`, `urgent`, `normal`), and people count; classifies Officer reports and detects road clearances (`cleared`, `reopened`, `debris removed`). |
| **Event-Driven Server & DB** (`backend/main.py`) | Python stdlib `ThreadingHTTPServer`, SQLite (`community.sqlite3`), tab-isolated Bearer auth + guest sessions, `WAYANAD_LANDMARKS` geocoder, event-driven route advisory refresh on new requests/officer updates, and live SSE streaming. |
| **Gemini Voice Pipeline** (`backend/main.py`) | Dedicated **Google Gemini (`gemini-3.5-flash`)** integration for `/api/transcribe` (multilingual speech-to-text) and `/api/voice-chat` (multilingual call turns) — kept strictly separate from agent reasoning on Groq. |
| **Role Workspaces** (`public/`) | **People** (`Chat \| Call` with popup intake + mic/call), **Food / Rescue / Hospital** (`Chat \| Work` with guided setup & assignment mini-maps), and **Local Officer** (`Chat \| Report` with Satellite/Street Leaflet map + heat layer). |
| **Static Vercel Demo** | Self-contained zero-backend browser edition mirroring the full workflow via `localStorage` + `BroadcastChannel`: **[Live Vercel Demo](https://disaster-coordinator-versal.vercel.app)** · **[Demo Repo](https://github.com/Kumaran-eng/Disaster-Coordinator-versal)**. |

<br>

## 🚀 Run locally

### Full-stack backend (`backend/` + `public/`)

1. **Install dependencies:**
   ```powershell
   pip install -r requirements.txt
   ```
2. **Configure `.env`:** Copy [`.env.example`](.env.example) to `.env`:
   - `GROQ_API_KEY=` — Groq key for LangGraph agent triage, routing, and hazard analysis (`openai/gpt-oss-120b`).
   - `GEMINI_API_KEY=` — Google Gemini key for voice mic & voice call only (`gemini-3.5-flash`).
   - `TEAM_INVITE_CODE=` — Private invite code for provider and officer account signups.
   *(If API keys are unset, triage, LangGraph coordination, route advisories, and voice chat fall back cleanly to deterministic local handlers.)*
3. **Start the server:**
   ```powershell
   python -m backend.main
   ```
4. **Open:** `http://127.0.0.1:8001` (or the port set in `.env`).

### Live zero-key browser demo
- **Vercel App:** https://disaster-coordinator-versal.vercel.app
- **Source Repo:** https://github.com/Kumaran-eng/Disaster-Coordinator-versal

<br>

<details>
<summary><b>🧭 Role-by-role operation guide</b></summary>

<br>

- **People (`people.html`):** Works immediately in Guest mode (no signup needed). Toggle **`Chat | Call`** at the top — **`Chat`** provides guided popup questions, autonomous clarification on missing counts/blockages, GPS lookup, and **🎤 Voice Input**; **`Call`** opens the multilingual voice call bot.
- **Food Supply / Rescue / Hospital (`food.html`, `rescue.html`, `hospital.html`):** Open **`Work`** by default to inspect capacity bars, route advisories, mini-maps, and accept/complete tasks (completed tasks disappear from the active inbox). Toggle **`Chat`** at the top anytime to update location, capacity/equipment, or `Available / Paused` status via guided popups.
- **Local Officer (`officer.html`):** Toggle **`Chat | Report`**. **`Report`** shows the quick-chip hazard form, Leaflet Satellite/Street map, green/yellow/orange/red heat layer, and **Mark cleared** buttons; **`Chat`** guides through **Place/Landmark → What happened → Intensity** in 3 steps and focuses the map immediately.

</details>

<details>
<summary><b>📡 REST &amp; SSE API reference</b></summary>

<br>

- **Auth:** `POST /api/auth/signup`, `POST /api/auth/login`, `POST /api/auth/guest`, `POST /api/auth/logout`, `GET /api/auth/me`
- **Requests & Clarifications:** `POST /api/requests`, `POST /api/requests/{id}/clarify`, `GET /api/requests/mine`
- **Teams & Assignments:** `GET|PUT /api/team/profile`, `GET /api/team/assignments`, `POST /api/assignments/{id}/respond`, `POST /api/assignments/{id}/complete`
- **Officer Map & Hazards:** `GET|POST /api/officer/reports`, `POST /api/officer/reports/{id}/status`
- **Voice, Geocode & Live Events:** `POST /api/transcribe`, `POST /api/voice-chat`, `POST /api/geocode`, `GET /api/notifications`, `GET /api/events`, `GET /healthz`

</details>

<details>
<summary><b>📊 Verified backend test suites &amp; structure</b></summary>

<br>

```text
lora-agentic/
├── backend/
│   ├── agents.py           # LangGraph coordinator, Groq triage, officer & advisory agents
│   └── main.py             # HTTP server, SQLite migrations, Gemini voice, hazard corridor & SSE
├── public/                 # Full-stack frontend (index, login, people, food, rescue, hospital, officer)
├── docs/assets/            # Banner, pipeline SVG, and UI screenshots
├── requirements.txt        # langgraph, langchain-core, langchain-openai, openai
└── run_server.py
```

Verified automated suites: `test_agentic_langgraph.py` (6 suites), `test_dispatch_enhanced.py` (12 checks), `test_route_advisories.py` (8 checks), `test_officer_geocode.py` (4 checks), and `test_voice_chat.py` (5 checks).

</details>
