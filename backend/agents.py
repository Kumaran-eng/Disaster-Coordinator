"""Agentic triage, hazard analysis, and LangGraph tool-calling coordinator powered by Groq (openai/gpt-oss-120b)."""
from __future__ import annotations

import json
import os
import re
from typing import Any, Callable, TypedDict
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

try:
    from langgraph.graph import END, START, StateGraph
    from langgraph.prebuilt import ToolNode
    from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage
    from langchain_core.tools import tool as lc_tool
    from langchain_openai import ChatOpenAI

    HAS_LANGGRAPH = hasattr(StateGraph, "compile") or callable(StateGraph)
except Exception:  # pragma: no cover - fallback when run outside .venv
    HAS_LANGGRAPH = False
    StateGraph = None
    END = "__end__"
    START = "__start__"
    ToolNode = None
    AIMessage = HumanMessage = SystemMessage = ToolMessage = None
    lc_tool = None
    ChatOpenAI = None

GROQ_BASE_URL = "https://api.groq.com/openai/v1"
DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b"
DEFAULT_GEMINI_MODEL = "gemini-2.5-flash"

CLEARANCE_RE = re.compile(
    r"\b(road clear(?:ed)?|block(?:age)? clear(?:ed)?|debris removed|route open|reopened|"
    r"traffic resumed|obstacle clear(?:ed)?|path clear(?:ed)?|water receded|flood receded|hazard cleared)\b",
    re.IGNORECASE,
)


def llm_provider_info() -> tuple[str, str]:
    """Return (provider_name, model_name) for logging and health endpoints."""
    groq_key = os.getenv("GROQ_API_KEY", "").strip()
    groq_model = os.getenv("GROQ_MODEL", DEFAULT_GROQ_MODEL).strip() or DEFAULT_GROQ_MODEL
    if groq_key:
        return ("groq", groq_model)
    gemini_key = os.getenv("GEMINI_API_KEY", "").strip()
    if gemini_key:
        return ("gemini_fallback", os.getenv("GEMINI_MODEL", DEFAULT_GEMINI_MODEL))
    return ("local_fallback", groq_model)


def _strip_json_fences(raw: str) -> str:
    text = raw.strip()
    # Remove optional reasoning tags if model emits them
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL).strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    return text.strip()


def _call_groq_json(system_prompt: str, user_prompt: str, temperature: float = 0.0) -> dict | None:
    """Call Groq openai/gpt-oss-120b Chat Completions API and parse JSON response."""
    api_key = os.getenv("GROQ_API_KEY", "").strip()
    if not api_key:
        return None
    model = os.getenv("GROQ_MODEL", DEFAULT_GROQ_MODEL).strip() or DEFAULT_GROQ_MODEL
    body = {
        "model": model,
        "temperature": temperature,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": f"{system_prompt}\nRespond strictly with a valid JSON object."},
            {"role": "user", "content": user_prompt},
        ],
    }
    req = Request(
        f"{GROQ_BASE_URL}/chat/completions",
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
            "User-Agent": "CommunitySupport/1.0",
        },
        method="POST",
    )
    try:
        with urlopen(req, timeout=25) as resp:
            data = json.loads(resp.read())
        content = data["choices"][0]["message"]["content"]
        return json.loads(_strip_json_fences(content))
    except (HTTPError, URLError, TimeoutError, KeyError, IndexError, ValueError, json.JSONDecodeError) as err:
        print(f"Groq API unavailable ({model}); checking fallback: {err}", flush=True)
        return None


def _call_gemini_json(prompt: str, schema: dict, temperature: float = 0.0) -> dict | None:
    """Optional secondary LLM fallback using Gemini if GROQ_API_KEY is unset."""
    key = os.getenv("GEMINI_API_KEY", "").strip()
    if not key:
        return None
    model = os.getenv("GEMINI_MODEL", DEFAULT_GEMINI_MODEL)
    body = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {
            "temperature": temperature,
            "responseMimeType": "application/json",
            "responseSchema": schema,
        },
    }
    req = Request(
        f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json", "x-goog-api-key": key},
        method="POST",
    )
    try:
        with urlopen(req, timeout=20) as resp:
            result = json.loads(resp.read())
        text = result["candidates"][0]["content"]["parts"][0]["text"]
        return json.loads(_strip_json_fences(text))
    except (HTTPError, URLError, TimeoutError, KeyError, IndexError, ValueError, json.JSONDecodeError) as err:
        print(f"Gemini fallback unavailable: {err}", flush=True)
        return None


def _call_llm_json(system_prompt: str, user_prompt: str, gemini_schema: dict | None = None, temperature: float = 0.0) -> dict | None:
    """Prefer Groq openai/gpt-oss-120b; fall back to Gemini only if GROQ_API_KEY is missing."""
    if os.getenv("GROQ_API_KEY", "").strip():
        res = _call_groq_json(system_prompt, user_prompt, temperature=temperature)
        if res is not None:
            return res
    if gemini_schema is not None and os.getenv("GEMINI_API_KEY", "").strip():
        return _call_gemini_json(f"{system_prompt}\n\n{user_prompt}", gemini_schema, temperature=temperature)
    return None


# ---------------------------------------------------------------------------
#  Deterministic Rule Fallbacks & Triage
# ---------------------------------------------------------------------------

def _fallback(message: str) -> dict:
    text = message.lower()
    if re.search(r"\b(food|meal|meals|ration|rations|groceries|supply|rice|drinking water|food kit)\b", text):
        category = "food"
    elif re.search(r"\b(hospital|medical|doctor|ambulance|injur\w*|patient|patients|bed|beds|clinic)\b", text):
        category = "hospital"
    elif re.search(r"\b(rescue|trapped|boat|evacuat\w*|stranded|landslide|rockfall|sweep)\b", text):
        category = "rescue"
    else:
        category = "other"
    count_match = re.search(r"\b(\d{1,6})\s*(?:people|persons?|patients?|families|members?|victims?)?\b", text)
    count = int(count_match.group(1)) if count_match else 0
    urgency = (
        "critical"
        if re.search(r"\b(critical|life[- ]threatening|immediate danger|dying|unconscious)\b", text)
        else "urgent"
        if re.search(r"\b(urgent|emergency|trapped|severe|bleeding)\b", text)
        else "normal"
    )
    rescue_type = None
    if category == "rescue":
        if re.search(r"\b(flood|water|drown|river|boat|submerge)\b", text):
            rescue_type = "flood"
        elif re.search(r"\b(collaps|structur|building|rubble|debris|earthquake|rockfall|landslide)\b", text):
            rescue_type = "structural"
        elif re.search(r"\b(strand|rooftop|hilltop|marooned|isolated|tree)\b", text):
            rescue_type = "stranded"
        else:
            rescue_type = "other"
    return {
        "category": category,
        "people_count": count,
        "urgency": urgency,
        "summary": message.strip()[:280],
        "rescue_type": rescue_type,
    }


def _normalize_triage(parsed: dict, message: str) -> dict:
    if parsed.get("category") not in {"food", "rescue", "hospital", "other"}:
        raise ValueError("Invalid request category")
    parsed["people_count"] = max(0, int(parsed.get("people_count") or 0))
    if parsed.get("urgency") not in {"normal", "urgent", "critical"}:
        parsed["urgency"] = "normal"
    parsed["summary"] = str(parsed.get("summary") or message)[:280]
    if parsed["category"] == "rescue":
        if parsed.get("rescue_type") not in {"flood", "structural", "stranded", "other"}:
            parsed["rescue_type"] = "other"
    else:
        parsed["rescue_type"] = None
    return parsed


def triage_node(message: str, location_label: str) -> dict:
    """Extract request fields using Groq openai/gpt-oss-120b (with Gemini / regex fallback)."""
    schema = {
        "type": "OBJECT",
        "properties": {
            "category": {"type": "STRING", "enum": ["food", "rescue", "hospital", "other"]},
            "people_count": {"type": "INTEGER"},
            "urgency": {"type": "STRING", "enum": ["normal", "urgent", "critical"]},
            "summary": {"type": "STRING"},
            "rescue_type": {"type": "STRING", "enum": ["flood", "structural", "stranded", "other"], "nullable": True},
        },
        "required": ["category", "people_count", "urgency", "summary"],
    }
    system_prompt = (
        "Classify this community disaster help request. Do not invent facts. "
        "Return JSON with keys: category (food|rescue|hospital|other), people_count (integer, 0 if unstated), "
        "urgency (normal|urgent|critical), summary (concise factual summary), and rescue_type "
        "(flood|structural|stranded|other when category=='rescue', else null)."
    )
    user_prompt = f"Location: {location_label}\nRequest: {message}"
    parsed = _call_llm_json(system_prompt, user_prompt, gemini_schema=schema, temperature=0.0)
    if parsed is not None:
        try:
            return _normalize_triage(parsed, message)
        except Exception as err:
            print(f"Triage normalization error; using local extraction: {err}", flush=True)
    return _fallback(message)


def route_node(triage: dict) -> str:
    if triage.get("category") not in {"food", "rescue", "hospital"}:
        return "needs_human"
    if int(triage.get("people_count") or 0) < 1:
        return "needs_count"
    return triage["category"]


def _build_clarification_question(triage: dict, location_label: str) -> str | None:
    """Generate a targeted clarification question when category or people_count is missing."""
    route = route_node(triage)
    if route not in {"needs_human", "needs_count"}:
        return None
    missing_cat = triage.get("category") not in {"food", "rescue", "hospital"}
    missing_cnt = int(triage.get("people_count") or 0) < 1
    loc_hint = f" near {location_label}" if location_label else ""

    if os.getenv("GROQ_API_KEY", "").strip():
        res = _call_groq_json(
            "You are a concise disaster-response chat assistant. Ask ONE short, calm question (max 1 sentence) "
            "requesting only the missing detail(s) needed to dispatch help. Return JSON: {\"question\": \"...\"}.",
            f"Location: {location_label}\nSummary: {triage.get('summary')}\nMissing category: {missing_cat}\nMissing headcount: {missing_cnt}",
            temperature=0.1,
        )
        if res and isinstance(res.get("question"), str) and res["question"].strip():
            return res["question"].strip()[:240]

    if missing_cat and missing_cnt:
        return f"To dispatch the right team{loc_hint}, do you need food, rescue, or medical help — and how many people need assistance?"
    if missing_cat:
        return f"Do you need food supplies, rescue evacuation, or hospital care{loc_hint}?"
    return f"Got it — this looks like a {triage['category']} request{loc_hint}. How many people need help?"


class TriageState(TypedDict, total=False):
    message: str
    location_label: str
    triage: dict
    route: str
    clarification_question: str | None


def _triage_step(state: TriageState) -> dict:
    triage = triage_node(state["message"], state["location_label"])
    return {"triage": triage}


def _route_and_clarify_step(state: TriageState) -> dict:
    triage = state["triage"]
    route = route_node(triage)
    question = _build_clarification_question(triage, state.get("location_label", ""))
    return {"route": route, "clarification_question": question}


def _build_triage_graph():
    if not HAS_LANGGRAPH:
        return None
    graph = StateGraph(TriageState)
    graph.add_node("triage", _triage_step)
    graph.add_node("route_clarify", _route_and_clarify_step)
    graph.add_edge(START, "triage")
    graph.add_edge("triage", "route_clarify")
    graph.add_edge("route_clarify", END)
    return graph.compile()


_TRIAGE_GRAPH = _build_triage_graph()


def run_triage_graph(message: str, location_label: str) -> dict:
    """LangGraph sequential orchestration: triage -> route & autonomous clarification."""
    if _TRIAGE_GRAPH is not None:
        final = _TRIAGE_GRAPH.invoke({"message": message, "location_label": location_label})
    else:
        s1 = _triage_step({"message": message, "location_label": location_label})
        s2 = _route_and_clarify_step({"triage": s1["triage"], "location_label": location_label})
        final = {**s1, **s2}
    result = dict(final["triage"])
    result["route"] = final["route"]
    result["clarification_question"] = final.get("clarification_question")
    return result


def clarify_request_with_agent(original_message: str, location_label: str, followup_message: str) -> dict:
    """Combine original incomplete request and user follow-up reply, then re-triage."""
    combined = f"{original_message.strip()} — Clarification: {followup_message.strip()}"
    state = run_triage_graph(combined, location_label)
    # Fallback regex merge if LLM wasn't available and count/category split across messages
    if state["route"] in {"needs_human", "needs_count"}:
        orig_fb = _fallback(original_message)
        foll_fb = _fallback(followup_message)
        merged = dict(state)
        if merged["category"] not in {"food", "rescue", "hospital"}:
            if foll_fb["category"] in {"food", "rescue", "hospital"}:
                merged["category"] = foll_fb["category"]
                merged["rescue_type"] = foll_fb["rescue_type"]
            elif orig_fb["category"] in {"food", "rescue", "hospital"}:
                merged["category"] = orig_fb["category"]
                merged["rescue_type"] = orig_fb["rescue_type"]
        if (merged.get("people_count") or 0) < 1:
            merged["people_count"] = max(foll_fb["people_count"], orig_fb["people_count"])
        if merged.get("urgency") == "normal":
            for u in ("critical", "urgent"):
                if foll_fb["urgency"] == u or orig_fb["urgency"] == u:
                    merged["urgency"] = u
                    break
        merged["route"] = route_node(merged)
        merged["clarification_question"] = _build_clarification_question(merged, location_label)
        return merged
    return state


# ---------------------------------------------------------------------------
#  Officer Report & Hazard Lifecycle Analysis
# ---------------------------------------------------------------------------

def detect_hazard_clearance(message: str) -> bool:
    """Return True if a report indicates a previously reported blockage/hazard is now cleared."""
    return bool(CLEARANCE_RE.search(message or ""))


def _fallback_officer_report(message: str) -> dict:
    text = message.lower()
    if re.search(r"\b(rock ?fall|falling rocks?|boulder|rockslide)\b", text):
        hazard_type = "rockfall"
    elif re.search(r"\b(land ?slide|mudslide|debris flow)\b", text):
        hazard_type = "landslide"
    elif re.search(r"\b(flood|flooding|waterlogging|inundat)\b", text):
        hazard_type = "flood"
    elif re.search(r"\b(road blocked|roadblock|blocked road|road closure|road clear|reopened)\b", text):
        hazard_type = "road_blockage"
    else:
        hazard_type = "other"

    is_clearance = detect_hazard_clearance(message)
    if is_clearance:
        severity = "low"
    elif re.search(r"\b(critical|life[- ]threatening|people trapped|fatalit|casualt|urgent rescue)\b", text):
        severity = "critical"
    elif re.search(r"\b(large|major|severe|injur|blocked|multiple|heavy)\b", text):
        severity = "high"
    elif re.search(r"\b(minor|small|cleared|contained)\b", text):
        severity = "low"
    else:
        severity = "medium"
    return {
        "hazard_type": hazard_type,
        "severity": severity,
        "summary": message.strip()[:280],
        "is_clearance": is_clearance,
    }


def analyze_officer_report(message: str, location_label: str) -> dict:
    """Classify an officer's report (and detect road-cleared status) via Groq gpt-oss-120b."""
    schema = {
        "type": "OBJECT",
        "properties": {
            "hazard_type": {"type": "STRING", "enum": ["rockfall", "landslide", "flood", "road_blockage", "other"]},
            "severity": {"type": "STRING", "enum": ["low", "medium", "high", "critical"]},
            "summary": {"type": "STRING"},
            "is_clearance": {"type": "BOOLEAN"},
        },
        "required": ["hazard_type", "severity", "summary"],
    }
    system_prompt = (
        "Analyze this local officer's first-hand field report for a Wayanad hazard map. "
        "Use only facts in the report. Return JSON with: "
        "hazard_type (rockfall|landslide|flood|road_blockage|other), severity (low|medium|high|critical), "
        "summary (concise factual summary), and is_clearance (true ONLY if the report states a blockage/road/hazard has been cleared or reopened)."
    )
    user_prompt = f"Reported location: {location_label}\nOfficer report: {message}"
    parsed = _call_llm_json(system_prompt, user_prompt, gemini_schema=schema, temperature=0.0)
    if parsed is not None:
        try:
            if parsed.get("hazard_type") not in {"rockfall", "landslide", "flood", "road_blockage", "other"}:
                raise ValueError("Invalid hazard type")
            if parsed.get("severity") not in {"low", "medium", "high", "critical"}:
                parsed["severity"] = "medium"
            parsed["summary"] = str(parsed.get("summary") or message)[:280]
            parsed["is_clearance"] = bool(parsed.get("is_clearance", False)) or detect_hazard_clearance(message)
            return parsed
        except Exception as err:
            print(f"Officer report normalization error; using local extraction: {err}", flush=True)
    return _fallback_officer_report(message)


# ---------------------------------------------------------------------------
#  Route Advisory & Cluster Synthesis
# ---------------------------------------------------------------------------

def _fallback_route_suggestion(category: str, location_label: str, hazards: list[dict]) -> str:
    if not hazards:
        return ""
    primary = hazards[0]
    h_type = str(primary.get("hazard_type", "hazard")).replace("_", " ")
    place = primary.get("location_label") or location_label
    dist = primary.get("distance_km", 0)
    dist_text = "at destination" if dist < 0.2 else f"{dist} km from destination"
    if category == "food":
        action = "Use an alternate route for supply vehicles or arrange hand-carry transfer near the blockage."
    elif category == "hospital":
        action = "Reroute ambulance via a clear access road and prepare field stabilization if delayed."
    elif category == "rescue":
        action = "Approach cautiously with clearance/safety gear and verify road access before committing heavy vehicles."
    else:
        action = "Consider an alternate route and coordinate with local officers before entering the area."
    extra = f" (+{len(hazards) - 1} more nearby report{'s' if len(hazards) > 2 else ''})" if len(hazards) > 1 else ""
    return f"{h_type.capitalize()} reported {dist_text} ({place}){extra}. {action}"


def generate_route_advisory(category: str, location_label: str, raw_message: str, hazards: list[dict]) -> str:
    """Cross-analyze a help request and active nearby hazards via Groq openai/gpt-oss-120b."""
    if not hazards:
        return ""
    hazard_lines = []
    for h in hazards[:6]:
        src = "Officer report" if h.get("source") == "officer" else "Community report"
        hazard_lines.append(
            f"- [{src}] {h.get('hazard_type', 'hazard')} (severity: {h.get('severity', 'medium')}, "
            f"{h.get('distance_km', 0)} km away at {h.get('location_label', '')}): {h.get('summary', '')}"
        )
    schema = {"type": "OBJECT", "properties": {"suggestion": {"type": "STRING"}}, "required": ["suggestion"]}
    system_prompt = (
        "You are an emergency dispatch coordinator in Wayanad, Kerala. "
        "Given a help request and nearby active hazard reports, return JSON {\"suggestion\": \"...\"} "
        "with ONE concise, actionable route/safety suggestion (max 2 sentences) for the dispatched team."
    )
    user_prompt = (
        f"Dispatched team type: {category}\nDestination: {location_label}\n"
        f"Help request: {raw_message}\nNearby active hazards:\n" + "\n".join(hazard_lines)
    )
    parsed = _call_llm_json(system_prompt, user_prompt, gemini_schema=schema, temperature=0.1)
    if parsed and isinstance(parsed.get("suggestion"), str) and parsed["suggestion"].strip():
        return parsed["suggestion"].strip()[:400]
    return _fallback_route_suggestion(category, location_label, hazards)


def synthesize_cluster_alert(location_label: str, items: list[dict]) -> str:
    """Synthesize a high-priority cluster escalation summary for local officers."""
    count = len(items)
    if os.getenv("GROQ_API_KEY", "").strip():
        lines = [f"- [{it.get('kind')}] {it.get('location_label')}: {it.get('summary')}" for it in items[:8]]
        res = _call_groq_json(
            "You are a disaster escalation monitor. Summarize a cluster of urgent incidents into 1-2 sentences "
            "for local officers. Return JSON: {\"alert\": \"...\"}.",
            f"Area: {location_label}\nIncident count in 15 min: {count}\nIncidents:\n" + "\n".join(lines),
            temperature=0.1,
        )
        if res and isinstance(res.get("alert"), str) and res["alert"].strip():
            return res["alert"].strip()[:360]
    req_cnt = sum(1 for it in items if it.get("kind") == "request")
    rep_cnt = count - req_cnt
    return (
        f"Area surge near {location_label}: {count} incidents in 15 minutes "
        f"({req_cnt} citizen requests, {rep_cnt} hazard reports). Urgency escalated to critical."
    )


# ---------------------------------------------------------------------------
#  LangGraph Tool-Calling Coordinator Loop (ReAct + Deterministic Policy)
# ---------------------------------------------------------------------------

class CoordinatorState(TypedDict, total=False):
    messages: list[Any]
    request_id: str
    category: str
    people_count: int
    urgency: str
    rescue_type: str | None
    location_label: str
    latitude: float
    longitude: float
    raw_message: str
    route: str
    clarification_question: str | None
    iterations: int
    resolved: bool
    status: str
    assignment_ids: list[str]
    paired_clearance_id: str | None
    agent_notes: list[str]
    advisories: list[dict]


def _make_langgraph_tools(callbacks: dict[str, Callable], state_tracker: dict):
    """Wrap request-scoped callback functions into LangChain tools for ToolNode."""

    @lc_tool
    def get_available_teams(role: str, lat: float, lon: float) -> str:
        """Query available teams for role ('food', 'rescue', 'hospital') near (lat, lon) with capacity, distance, load, and whether active hazards block their route."""
        teams = callbacks["get_available_teams"](role, lat, lon)
        return json.dumps(teams, ensure_ascii=False)

    @lc_tool
    def get_nearby_hazards(lat: float, lon: float, radius_km: float = 5.0) -> str:
        """Query active officer hazard reports and hazard-mentioning citizen requests within radius_km of (lat, lon)."""
        hazards = callbacks["get_nearby_hazards"](lat, lon, radius_km)
        return json.dumps(hazards, ensure_ascii=False)

    @lc_tool
    def split_and_assign(request_id: str, team_allocations: list[dict]) -> str:
        """Assign one or more teams to request_id. Each item in team_allocations is {'team_id': str, 'allocated_count': int}. Prefer unblocked teams (route_blocked=false). Split food/hospital headcount across teams when one team lacks full capacity."""
        res = callbacks["split_and_assign"](request_id, team_allocations)
        if res.get("status") == "offered":
            state_tracker["resolved"] = True
            state_tracker["status"] = "offered"
            state_tracker["assignment_ids"] = res.get("assignmentIds", [])
            state_tracker["advisories"] = res.get("routeAdvisories", [])
            if res.get("note"):
                state_tracker["notes"].append(res["note"])
        return json.dumps(res, ensure_ascii=False)

    @lc_tool
    def pair_rescue_clearance(request_id: str, hazard_summary: str, hazard_type: str, location_label: str, lat: float, lon: float) -> str:
        """Automatically dispatch a linked rescue route-clearance team when a food/hospital route or destination has an active blockage."""
        res = callbacks["pair_rescue_clearance"](request_id, hazard_summary, hazard_type, location_label, lat, lon)
        if res.get("clearanceRequestId"):
            state_tracker["paired_clearance_id"] = res["clearanceRequestId"]
            state_tracker["notes"].append(f"Paired rescue clearance ({hazard_type}) at {location_label}")
        return json.dumps(res, ensure_ascii=False)

    @lc_tool
    def ask_requester(request_id: str, question: str) -> str:
        """Ask the citizen requester a concise follow-up question when category or people_count is missing."""
        res = callbacks["ask_requester"](request_id, question)
        state_tracker["resolved"] = True
        state_tracker["status"] = res.get("status", "needs_count")
        state_tracker["notes"].append(f"Asked requester: {question}")
        return json.dumps(res, ensure_ascii=False)

    return [get_available_teams, get_nearby_hazards, split_and_assign, pair_rescue_clearance, ask_requester]


def _deterministic_policy_dispatch(request_data: dict, callbacks: dict[str, Callable], state_tracker: dict) -> dict:
    """Deterministic tool-calling dispatch policy implementing all 5 agentic rules cleanly."""
    req_id = request_data["request_id"]
    role = request_data["category"]
    count = int(request_data.get("people_count") or 0)
    lat = float(request_data["latitude"])
    lon = float(request_data["longitude"])
    loc_label = request_data["location_label"]
    route = request_data.get("route") or route_node(request_data)

    # 1. Autonomous clarification when incomplete
    if route in {"needs_human", "needs_count"}:
        q = request_data.get("clarification_question") or _build_clarification_question(request_data, loc_label)
        res = callbacks["ask_requester"](req_id, q)
        state_tracker["resolved"] = True
        state_tracker["status"] = res.get("status", route)
        state_tracker["notes"].append(f"Clarification requested: {q}")
        return state_tracker

    # 2. Inspect hazards BEFORE choosing a team
    hazards = callbacks["get_nearby_hazards"](lat, lon, 5.0)
    teams = callbacks["get_available_teams"](role, lat, lon)

    if not teams:
        res = callbacks["mark_unmatched"](req_id)
        state_tracker["resolved"] = True
        state_tracker["status"] = res.get("status", "unmatched")
        state_tracker["notes"].append("No eligible teams available right now.")
        return state_tracker

    # Separate teams with open access vs blocked corridors
    unblocked = [t for t in teams if not t.get("route_blocked")]
    pool = unblocked if unblocked else teams
    if unblocked and len(unblocked) < len(teams):
        skipped = [t["display_name"] for t in teams if t.get("route_blocked")]
        state_tracker["notes"].append(f"Hazard-aware reroute: skipped blocked route team(s) {', '.join(skipped[:2])}.")

    allocations: list[dict] = []
    if role == "rescue":
        # Rescue uses 1 squad per operation
        chosen = pool[0]
        allocations.append({"team_id": chosen["user_id"], "allocated_count": max(1, count)})
    else:
        # Check if a single team in `pool` can cover full headcount
        single = [t for t in pool if t.get("can_cover_full")]
        if single:
            chosen = single[0]
            allocations.append({"team_id": chosen["user_id"], "allocated_count": count})
        else:
            # Try multi-team split across `pool` (food or hospital partial capacities)
            needed = count
            split_allocs = []
            for t in pool:
                cap = int(t.get("max_allocatable", 0))
                if cap <= 0:
                    continue
                take = min(needed, cap)
                split_allocs.append({"team_id": t["user_id"], "allocated_count": take, "team_name": t["display_name"]})
                needed -= take
                if needed <= 0:
                    break
            if needed <= 0 and split_allocs:
                allocations = [{"team_id": a["team_id"], "allocated_count": a["allocated_count"]} for a in split_allocs]
                parts = ", ".join(f"{a['team_name']} ({a['allocated_count']})" for a in split_allocs)
                state_tracker["notes"].append(f"Split {count} people across {len(split_allocs)} teams: {parts}.")
            elif not unblocked:
                # Already tried all teams; cannot cover
                allocations = []
            else:
                # Retry split across all teams (including route_blocked if unblocked lacked total capacity)
                needed = count
                split_allocs = []
                for t in teams:
                    cap = int(t.get("max_allocatable", 0))
                    if cap <= 0:
                        continue
                    take = min(needed, cap)
                    split_allocs.append({"team_id": t["user_id"], "allocated_count": take, "team_name": t["display_name"]})
                    needed -= take
                    if needed <= 0:
                        break
                if needed <= 0 and split_allocs:
                    allocations = [{"team_id": a["team_id"], "allocated_count": a["allocated_count"]} for a in split_allocs]
                    parts = ", ".join(f"{a['team_name']} ({a['allocated_count']})" for a in split_allocs)
                    state_tracker["notes"].append(f"Split {count} people across {len(split_allocs)} teams (using available corridors): {parts}.")

    if not allocations:
        res = callbacks["mark_unmatched"](req_id)
        state_tracker["resolved"] = True
        state_tracker["status"] = res.get("status", "unmatched")
        state_tracker["notes"].append("Insufficient combined team capacity.")
        return state_tracker

    assign_res = callbacks["split_and_assign"](req_id, allocations, note=" ".join(state_tracker["notes"]))
    state_tracker["resolved"] = True
    state_tracker["status"] = assign_res.get("status", "offered")
    state_tracker["assignment_ids"] = assign_res.get("assignmentIds", [])
    state_tracker["advisories"] = assign_res.get("routeAdvisories", [])

    # 3. Pair food/hospital dispatch with automatic rescue clearance if blocked hazard is present
    blocking_hazards = [
        h for h in hazards
        if h.get("hazard_type") in {"rockfall", "landslide", "flood", "road_blockage"}
        and (h.get("distance_km", 99) <= 1.5 or any(t.get("route_blocked") and t["user_id"] in {a["team_id"] for a in allocations} for t in teams))
    ]
    if role in {"food", "hospital"} and blocking_hazards:
        top_h = blocking_hazards[0]
        pair_res = callbacks["pair_rescue_clearance"](
            req_id,
            top_h.get("summary") or f"Route blockage near {loc_label}",
            top_h.get("hazard_type") or "road_blockage",
            top_h.get("location_label") or loc_label,
            lat,
            lon,
        )
        if pair_res.get("clearanceRequestId"):
            state_tracker["paired_clearance_id"] = pair_res["clearanceRequestId"]
            state_tracker["notes"].append(
                f"Auto-dispatched rescue clearance for {top_h.get('hazard_type')} near {top_h.get('location_label') or loc_label}."
            )

    return state_tracker


def run_coordinator_graph(request_data: dict, callbacks: dict[str, Callable]) -> dict:
    """
    Orchestrate dispatch using a LangGraph StateGraph tool-calling coordinator loop
    powered by Groq (openai/gpt-oss-120b), with deterministic StateGraph fallback.
    """
    state_tracker: dict[str, Any] = {
        "resolved": False,
        "status": "triaging",
        "assignment_ids": [],
        "paired_clearance_id": None,
        "advisories": [],
        "notes": [],
    }
    groq_key = os.getenv("GROQ_API_KEY", "").strip()
    groq_model = os.getenv("GROQ_MODEL", DEFAULT_GROQ_MODEL).strip() or DEFAULT_GROQ_MODEL

    # Fast path for missing clarification before invoking ReAct tool loop
    route = request_data.get("route") or route_node(request_data)
    if route in {"needs_human", "needs_count"}:
        _deterministic_policy_dispatch(request_data, callbacks, state_tracker)
        return state_tracker

    if HAS_LANGGRAPH and groq_key and ChatOpenAI is not None and lc_tool is not None:
        tools = _make_langgraph_tools(callbacks, state_tracker)
        try:
            llm = ChatOpenAI(
                model=groq_model,
                api_key=groq_key,
                base_url=GROQ_BASE_URL,
                temperature=0,
                timeout=25,
                max_retries=1,
            ).bind_tools(tools)
            tool_node = ToolNode(tools)

            def agent_node(state: CoordinatorState) -> dict:
                iters = int(state.get("iterations", 0))
                if state_tracker["resolved"] or iters >= 7:
                    return {"iterations": iters, "resolved": True}
                reply = llm.invoke(state["messages"])
                if getattr(reply, "content", None) and not getattr(reply, "tool_calls", None):
                    state_tracker["notes"].append(str(reply.content).strip()[:280])
                return {"messages": [*state["messages"], reply], "iterations": iters + 1}

            def should_continue(state: CoordinatorState) -> str:
                if state_tracker["resolved"] or int(state.get("iterations", 0)) >= 7:
                    return "finalize"
                last = state["messages"][-1] if state.get("messages") else None
                if last is not None and getattr(last, "tool_calls", None):
                    return "tools"
                return "finalize"

            def finalize_node(state: CoordinatorState) -> dict:
                if not state_tracker["resolved"]:
                    _deterministic_policy_dispatch(request_data, callbacks, state_tracker)
                return {"resolved": True}

            def run_tools_node(state: CoordinatorState) -> dict:
                out = tool_node.invoke({"messages": [state["messages"][-1]]})
                new_msgs = out.get("messages", []) if isinstance(out, dict) else []
                return {"messages": [*state["messages"], *new_msgs]}

            graph = StateGraph(CoordinatorState)
            graph.add_node("agent", agent_node)
            graph.add_node("tools", run_tools_node)
            graph.add_node("finalize", finalize_node)
            graph.add_edge(START, "agent")
            graph.add_conditional_edges("agent", should_continue, {"tools": "tools", "finalize": "finalize"})
            graph.add_edge("tools", "agent")
            graph.add_edge("finalize", END)
            compiled = graph.compile()

            sys_msg = SystemMessage(content=(
                "You are an autonomous disaster-response coordinator in Wayanad, Kerala. "
                "Resolve the help request by calling tools in order:\n"
                "1. Always inspect nearby hazards with get_nearby_hazards(lat, lon, 5.0).\n"
                "2. Inspect candidate teams with get_available_teams(role, lat, lon).\n"
                "3. Prefer teams where route_blocked is false (on the unblocked side), even if slightly farther.\n"
                "4. If no single unblocked team covers full people_count for food/hospital, split across multiple teams using split_and_assign.\n"
                "5. If category is food/hospital and an active blockage (rockfall/landslide/flood/road_blockage) is near the destination or blocks the team route, also call pair_rescue_clearance.\n"
                "6. Once assigned (or if ask_requester is needed), stop."
            ))
            usr_msg = HumanMessage(content=(
                f"Request ID: {request_data['request_id']}\n"
                f"Category: {request_data['category']}\n"
                f"People count: {request_data.get('people_count')}\n"
                f"Urgency: {request_data.get('urgency')}\n"
                f"Rescue type: {request_data.get('rescue_type')}\n"
                f"Location: {request_data['location_label']} ({request_data['latitude']}, {request_data['longitude']})\n"
                f"Raw message: {request_data['raw_message']}"
            ))
            compiled.invoke({
                "messages": [sys_msg, usr_msg],
                "request_id": request_data["request_id"],
                "iterations": 0,
                "resolved": False,
            })
            return state_tracker
        except Exception as err:
            print(f"LangGraph Groq coordinator error; executing deterministic LangGraph policy: {err}", flush=True)

    # Deterministic LangGraph StateGraph execution when offline / no GROQ_API_KEY
    if HAS_LANGGRAPH and StateGraph is not None:
        graph = StateGraph(CoordinatorState)
        graph.add_node("policy_dispatch", lambda _s: (_deterministic_policy_dispatch(request_data, callbacks, state_tracker), {"resolved": True})[1])
        graph.add_edge(START, "policy_dispatch")
        graph.add_edge("policy_dispatch", END)
        graph.compile().invoke({"request_id": request_data["request_id"], "resolved": False})
    else:
        _deterministic_policy_dispatch(request_data, callbacks, state_tracker)
    return state_tracker
