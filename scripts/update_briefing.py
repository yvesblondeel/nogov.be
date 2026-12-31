#!/usr/bin/env python3
"""
Gemini-powered Situational Briefing & Royal Palace updater for nogov.be.

Designed for human-in-the-loop approval (GitHub Pull Request workflow):
  1. Reads the current data/briefing.json and latest verified articles from data/feeds.json.
  2. Uses the official Google GenAI SDK (Interactions API, gemini-helium + Google Search grounding)
     with strict JSON Schema structured output to decide whether a genuine institutional or
     political development in Belgium warrants updating the briefing or Royal Palace timeline.
  3. If no material development occurred, exits cleanly without modifying any files (no PR noise).
  4. If a material development occurred:
     - Preserves existing human-reviewed FR/NL/DE translations for unchanged entries.
     - Translates newly added or revised English text into FR, NL, and DE via DeepL EU API
       (reusing data/translations_cache.json), falling back to Gemini translations if DeepL
       is unavailable.
     - Writes the proposed update to data/briefing.json and generates a clear Markdown review
       summary (--pr-body-out / --pr-title-out) so the site owner can approve or reject it
       with one click before anything goes live.

Environment variables (or local gitignored .env):
  - GEMINI_API_KEY   (required for live proposals)
  - DEEPL_API_KEY    (optional; recommended for EU-sovereign FR/NL/DE translations)
  - GEMINI_MODEL     (optional; defaults to "gemini-helium")
"""

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sys
from zoneinfo import ZoneInfo

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR / "scripts"))
import fetch_feeds  # noqa: E402

BRIEFING_PATH = ROOT_DIR / "data" / "briefing.json"
FEEDS_PATH = ROOT_DIR / "data" / "feeds.json"
ENV_FILE_PATH = ROOT_DIR / ".env"
BRUSSELS_TZ = ZoneInfo("Europe/Brussels")
DEFAULT_GEMINI_MODEL = "gemini-helium"
FALLBACK_GEMINI_MODELS = ("gemini-helium", "gemini-4-hydrogen", "gemini-3.5-flash-lite")
VALID_ICONS = ("coalition", "crown", "shield")


BRIEFING_PROPOSAL_SCHEMA = {
    "type": "object",
    "properties": {
        "changed": {
            "type": "boolean",
            "description": (
                "True ONLY if there is a verified, material new institutional or political "
                "development in Belgium not already reflected in the current briefing."
            ),
        },
        "new_government_formed": {
            "type": "boolean",
            "description": (
                "True ONLY if a new full-powers Belgian Federal Government has officially "
                "been sworn in before HM King Philippe, ending caretaker capacity."
            ),
        },
        "change_headline": {
            "type": "string",
            "description": "Short 5-10 word headline for the PR title (empty string if changed=false).",
        },
        "reviewer_summary": {
            "type": "string",
            "description": (
                "Concise 2-4 sentence explanation for the human reviewer describing what changed "
                "(or why no update is needed) and why it is verified."
            ),
        },
        "change_bullets": {
            "type": "array",
            "items": {"type": "string"},
            "description": "Specific bullet points listing each factual change made.",
        },
        "source_urls": {
            "type": "array",
            "items": {"type": "string"},
            "description": "Verified source URLs (RTBF, VRT NWS, Brussels Times, monarchie.be) backing the update.",
        },
        "milestones_en": {
            "type": "array",
            "description": (
                "Full reverse-chronological list (NEWEST FIRST, oldest last) of 4 to 6 crisis "
                "milestones in English. Preserve unchanged milestones verbatim. Keep the 12 Dec 2026 "
                "caretaker milestone marked isActive=true unless a new government has been sworn in."
            ),
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "isActive": {"type": "boolean"},
                    "date": {"type": "string"},
                    "text": {"type": "string"},
                },
                "required": ["id", "isActive", "date", "text"],
            },
        },
        "cards_en": {
            "type": "array",
            "description": (
                "Exactly 3 constitutional & political context cards in English "
                "(icons: coalition, crown, shield). Preserve unchanged cards verbatim."
            ),
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "icon": {"type": "string", "enum": ["coalition", "crown", "shield"]},
                    "title": {"type": "string"},
                    "body": {"type": "string"},
                    "meta": {"type": "string"},
                },
                "required": ["id", "icon", "title", "body", "meta"],
            },
        },
        "new_palace_communiques": {
            "type": "array",
            "description": (
                "Zero or more BRAND-NEW verified official Belgian Royal Palace communiqués "
                "(@MonarchieBe / monarchie.be) NOT already in current palace list. "
                "NEVER include press commentary or party statements here."
            ),
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "tag": {"type": "string"},
                    "title": {"type": "string"},
                    "text": {"type": "string"},
                    "timestamp": {
                        "type": "string",
                        "description": "ISO-8601 timestamp with Brussels offset (+01:00 or +02:00).",
                    },
                    "url": {"type": "string"},
                    "source": {"type": "string"},
                },
                "required": ["id", "tag", "title", "text", "timestamp", "url", "source"],
            },
        },
    },
    "required": [
        "changed",
        "new_government_formed",
        "change_headline",
        "reviewer_summary",
        "change_bullets",
        "source_urls",
        "milestones_en",
        "cards_en",
        "new_palace_communiques",
    ],
}

SYSTEM_INSTRUCTION = """You are the neutral, non-partisan Belgian constitutional & civic briefing editor for nogov.be.

Your job is to compare the current Situational Briefing (data/briefing.json) against the latest verified Belgian political news (RTBF Actu, VRT NWS, The Brussels Times) and official Royal Palace announcements (monarchie.be / @MonarchieBe).

STRICT EDITORIAL RULES:
1. HIGH BAR FOR UPDATES: Set changed=true ONLY when there is a verified, concrete, material development in Belgium's federal caretaker crisis not already reflected in the current briefing — for example:
   - HM King Philippe appoints or discharges a royal informateur, formateur, mediator, or royal envoy, or holds new official Palace consultations;
   - Coalition negotiations formally resume, collapse, or produce a new agreement/coalition formula;
   - The Chamber takes concrete constitutional action toward dissolution or snap federal elections;
   - A major caretaker-period constitutional ruling or provisional-twelfths milestone occurs;
   - A new full-powers Federal Government is sworn in (in which case also set new_government_formed=true).
2. NO NOISE: If the latest articles are routine commentary, polls, opinion columns, or repeat the same deadlock already described in the current briefing, set changed=false and return the existing milestones_en and cards_en unchanged.
3. FACTUAL ACCURACY & NEUTRALITY: Never speculate, invent dates, or exaggerate. Use calm, institutional, factual English.
4. PRESERVE UNCHANGED ITEMS VERBATIM: Keep any unchanged milestone or card text word-for-word identical to the current English text so existing curated FR/NL/DE translations are preserved.
5. COMPACT FORMAT:
   - Keep milestones_en in REVERSE-CHRONOLOGICAL order (newest development FIRST, oldest last) with 4–6 concise entries (1–2 sentences each). Keep the 12 Dec 2026 resignation milestone present and active unless a new government has taken office.
   - Keep cards_en to exactly 3 cards (1: Coalition/Political Status, 2: Royal Mandate & Constitutional Steps, 3: Caretaker Capacity Art. 96), each 2–3 concise sentences.
6. STRICT PALACE SEPARATION: Only add an item to new_palace_communiques if it is a verified official announcement, audience communiqué, or speech from the Belgian Royal Palace (monarchie.be / @MonarchieBe). Never add journalist commentary or party press releases there.
7. CITATIONS: Populate source_urls with real, verified URLs from the provided feeds or Google Search."""


def load_env_key(name: str) -> str:
    env_val = (os.environ.get(name) or "").strip()
    if env_val:
        return env_val
    if ENV_FILE_PATH.exists():
        try:
            for line in ENV_FILE_PATH.read_text(encoding="utf-8").splitlines():
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                if k.strip() == name:
                    return v.strip().strip('"').strip("'")
        except Exception:
            pass
    return ""


def validate_briefing_data(data: dict) -> list:
    errors = []
    if not isinstance(data, dict):
        return ["Top-level briefing.json must be a JSON object."]

    for field in ("updatedAt", "milestones", "cards", "palace"):
        if field not in data:
            errors.append(f"Missing required top-level field: {field}")

    milestones = data.get("milestones")
    if not isinstance(milestones, list) or not (1 <= len(milestones) <= 8):
        errors.append("milestones must be a list of 1 to 8 items.")
    else:
        for idx, ms in enumerate(milestones):
            for lang in ("en", "fr", "nl", "de"):
                if not (ms.get("date", {}).get(lang) or "").strip():
                    errors.append(f"Milestone #{idx + 1} missing date.{lang}")
                if not (ms.get("text", {}).get(lang) or "").strip():
                    errors.append(f"Milestone #{idx + 1} missing text.{lang}")

    cards = data.get("cards")
    if not isinstance(cards, list) or len(cards) != 3:
        errors.append("cards must contain exactly 3 items.")
    else:
        for idx, card in enumerate(cards):
            if card.get("icon") not in VALID_ICONS:
                errors.append(f"Card #{idx + 1} invalid icon: {card.get('icon')}")
            for lang in ("en", "fr", "nl", "de"):
                if not (card.get("title", {}).get(lang) or "").strip():
                    errors.append(f"Card #{idx + 1} missing title.{lang}")
                if not (card.get("body", {}).get(lang) or "").strip():
                    errors.append(f"Card #{idx + 1} missing body.{lang}")

    palace = data.get("palace")
    if not isinstance(palace, list) or len(palace) == 0:
        errors.append("palace must be a non-empty list.")
    else:
        for idx, item in enumerate(palace):
            for req in ("id", "tag", "title", "text", "timestamp", "url"):
                if not (item.get(req) or "").strip():
                    errors.append(f"Palace item #{idx + 1} missing {req}")

    return errors


def build_prompt(current_briefing: dict, feeds: dict) -> str:
    now_be = datetime.now(BRUSSELS_TZ).strftime("%Y-%m-%d %H:%M %Z")

    compact_current = {
        "updatedAt": current_briefing.get("updatedAt"),
        "caretakerActive": current_briefing.get("caretakerActive", True),
        "caretakerStartIso": current_briefing.get("caretakerStartIso", "2026-12-12T15:00:00+01:00"),
        "milestones_en": [
            {
                "id": m.get("id", f"ms-{i+1}"),
                "isActive": bool(m.get("isActive")),
                "date": m.get("date", {}).get("en", ""),
                "text": m.get("text", {}).get("en", ""),
            }
            for i, m in enumerate(current_briefing.get("milestones", []))
        ],
        "cards_en": [
            {
                "id": c.get("id", f"card-{i+1}"),
                "icon": c.get("icon", VALID_ICONS[min(i, 2)]),
                "title": c.get("title", {}).get("en", ""),
                "body": c.get("body", {}).get("en", ""),
                "meta": c.get("meta", ""),
            }
            for i, c in enumerate(current_briefing.get("cards", []))
        ],
        "existing_palace_ids": [
            {"id": p.get("id"), "timestamp": p.get("timestamp"), "title": p.get("title")}
            for p in current_briefing.get("palace", [])
        ],
    }

    digest = {}
    for lang in ("fr", "nl", "en"):
        digest[lang] = [
            {
                "timestamp": a.get("timestamp"),
                "source": a.get("source"),
                "title": a.get("title"),
                "summary": a.get("summary", ""),
                "url": a.get("url"),
            }
            for a in (feeds.get(lang) or [])[:10]
        ]

    return (
        f"Current Brussels date/time: {now_be}\n\n"
        f"=== CURRENT BRIEFING (data/briefing.json) ===\n"
        f"{json.dumps(compact_current, ensure_ascii=False, indent=2)}\n\n"
        f"=== LATEST VERIFIED BELGIAN MEDIA HEADLINES (data/feeds.json) ===\n"
        f"{json.dumps(digest, ensure_ascii=False, indent=2)}\n\n"
        "Task: Evaluate strictly from the verified Belgian media articles above whether any concrete, "
        "material new institutional or political development in Belgium has occurred since the "
        "current briefing's updatedAt timestamp. Only cite source URLs present in the provided "
        "articles or current briefing. Return strictly the JSON object matching the schema."
    )


def translate_en_map(en_strings: list, existing_lookup: dict, deepl_key: str) -> dict:
    """
    Returns { en_text: { "en": ..., "fr": ..., "nl": ..., "de": ... } }.
    Preserves existing curated translations for unchanged English text, and uses DeepL EU API
    (backed by data/translations_cache.json) for newly added or revised strings.
    """
    cache = fetch_feeds.load_translation_cache()
    cache_dirty = False
    result = {}

    for text in en_strings:
        clean = (text or "").strip()
        if not clean:
            continue
        if clean in existing_lookup:
            result[clean] = dict(existing_lookup[clean])
        else:
            result[clean] = {"en": clean}

    for tgt_lang in ("fr", "nl", "de"):
        missing = []
        seen = set()
        for clean, mapping in result.items():
            if mapping.get(tgt_lang):
                continue
            ck = fetch_feeds.translation_cache_key("en", tgt_lang, clean)
            if ck in cache:
                mapping[tgt_lang] = cache[ck]
            elif deepl_key and ck not in seen:
                seen.add(ck)
                missing.append((ck, clean))

        if deepl_key and missing:
            for i in range(0, len(missing), 35):
                chunk = missing[i : i + 35]
                translated_list = fetch_feeds.deepl_translate_batch(
                    deepl_key, "en", tgt_lang, [t for _, t in chunk]
                )
                for (ck, src_text), translated_text in zip(chunk, translated_list):
                    if translated_text:
                        cache[ck] = translated_text
                        result[src_text][tgt_lang] = translated_text
                        cache_dirty = True

        # Ensure every language has at least a non-empty fallback
        for clean, mapping in result.items():
            if not mapping.get(tgt_lang):
                mapping[tgt_lang] = clean

    if cache_dirty:
        fetch_feeds.save_translation_cache(cache)

    return result


def merge_proposal_into_briefing(current: dict, proposal: dict, deepl_key: str) -> dict:
    # Build lookup of existing English -> {en, fr, nl, de} so unchanged copy keeps curated wording
    existing_lookup = {}
    for ms in current.get("milestones", []):
        for field in ("date", "text"):
            d = ms.get(field) or {}
            en_val = (d.get("en") or "").strip()
            if en_val and all((d.get(l) or "").strip() for l in ("en", "fr", "nl", "de")):
                existing_lookup[en_val] = {l: d[l] for l in ("en", "fr", "nl", "de")}
    for card in current.get("cards", []):
        for field in ("title", "body"):
            d = card.get(field) or {}
            en_val = (d.get("en") or "").strip()
            if en_val and all((d.get(l) or "").strip() for l in ("en", "fr", "nl", "de")):
                existing_lookup[en_val] = {l: d[l] for l in ("en", "fr", "nl", "de")}

    strings_to_translate = []
    for ms in proposal.get("milestones_en", []):
        strings_to_translate.extend([ms.get("date", ""), ms.get("text", "")])
    for card in proposal.get("cards_en", []):
        strings_to_translate.extend([card.get("title", ""), card.get("body", "")])
    for pal in proposal.get("new_palace_communiques", []):
        strings_to_translate.extend([pal.get("tag", ""), pal.get("title", ""), pal.get("text", "")])

    tr_map = translate_en_map(strings_to_translate, existing_lookup, deepl_key)

    def localized(en_text: str) -> dict:
        clean = (en_text or "").strip()
        return tr_map.get(clean, {"en": clean, "fr": clean, "nl": clean, "de": clean})

    new_milestones = [
        {
            "id": (ms.get("id") or f"ms-{idx + 1}").strip(),
            "isActive": bool(ms.get("isActive")),
            "date": localized(ms.get("date", "")),
            "text": localized(ms.get("text", "")),
        }
        for idx, ms in enumerate(proposal.get("milestones_en", [])[:6])
    ]

    new_cards = [
        {
            "id": (card.get("id") or f"card-{idx + 1}").strip(),
            "icon": card.get("icon") if card.get("icon") in VALID_ICONS else VALID_ICONS[min(idx, 2)],
            "title": localized(card.get("title", "")),
            "body": localized(card.get("body", "")),
            "meta": (card.get("meta") or "").strip(),
        }
        for idx, card in enumerate(proposal.get("cards_en", [])[:3])
    ]

    # Merge any genuinely new official Royal Palace communiqués at the top
    existing_palace = list(current.get("palace") or [])
    existing_ids = {p.get("id") for p in existing_palace if p.get("id")}
    added_palace = []
    for pal in proposal.get("new_palace_communiques") or []:
        pid = (pal.get("id") or "").strip()
        if not pid or pid in existing_ids:
            continue
        tag_loc = localized(pal.get("tag", ""))
        title_loc = localized(pal.get("title", ""))
        text_loc = localized(pal.get("text", ""))
        added_palace.append(
            {
                "id": pid,
                "tag": tag_loc["en"],
                "title": title_loc["en"],
                "text": text_loc["en"],
                "timestamp": (pal.get("timestamp") or datetime.now(BRUSSELS_TZ).isoformat()).strip(),
                "url": fetch_feeds.sanitize_url(pal.get("url") or "", "https://www.monarchie.be/en"),
                "source": (pal.get("source") or "@MonarchieBe • Royal Palace").strip(),
                "isOfficialMilestone": True,
                "translations": {
                    lang: {
                        "tag": tag_loc[lang],
                        "title": title_loc[lang],
                        "text": text_loc[lang],
                    }
                    for lang in ("fr", "nl", "de")
                },
            }
        )
        existing_ids.add(pid)

    merged_palace = (added_palace + existing_palace)[:8]

    sources = [u.strip() for u in (proposal.get("source_urls") or []) if isinstance(u, str) and u.strip()]
    if not sources:
        sources = current.get("lastReviewedSources") or []

    now_brussels_iso = datetime.now(BRUSSELS_TZ).replace(microsecond=0).isoformat()
    return {
        "schemaVersion": 1,
        "updatedAt": now_brussels_iso,
        "caretakerActive": not bool(proposal.get("new_government_formed")),
        "caretakerStartIso": current.get("caretakerStartIso", "2026-12-12T15:00:00+01:00"),
        "lastReviewedSources": sources[:8],
        "milestones": new_milestones or current.get("milestones", []),
        "cards": new_cards if len(new_cards) == 3 else current.get("cards", []),
        "palace": merged_palace,
    }


def render_pr_markdown(proposal: dict, updated: dict, model_name: str, deepl_used: bool) -> str:
    lines = []
    if proposal.get("new_government_formed"):
        lines.extend(
            [
                "> [!WARNING]",
                "> **MAJOR INSTITUTIONAL CHANGE DETECTED:** Sources indicate a new full-powers Belgian Federal Government may have been sworn in. Please verify carefully and decide whether to freeze/archive the caretaker counter.",
                "",
            ]
        )

    lines.extend(
        [
            "## Proposed Situational Briefing Update for `nogov.be`",
            "",
            "This update was drafted automatically by **Gemini** (`" + model_name + "`) from verified Belgian news sources and is **waiting for your approval** before going live.",
            "",
            "- **To publish to `nogov.be`:** Click **Merge pull request** below.",
            "- **To reject / skip:** Click **Close pull request** below.",
            "",
            "### Why this update is proposed",
            (proposal.get("reviewer_summary") or "").strip(),
            "",
        ]
    )

    bullets = proposal.get("change_bullets") or []
    if bullets:
        lines.append("### Summary of changes")
        for b in bullets:
            lines.append(f"- {b}")
        lines.append("")

    sources = proposal.get("source_urls") or []
    if sources:
        lines.append("### Verified sources")
        for s in sources:
            lines.append(f"- {s}")
        lines.append("")

    lines.append("### Preview of updated milestones (EN)")
    for ms in updated.get("milestones", []):
        marker = " **[ACTIVE]**" if ms.get("isActive") else ""
        lines.append(f"- **{ms['date']['en']}**{marker}: {ms['text']['en']}")
    lines.append("")

    lines.append("### Preview of updated context cards (EN)")
    for card in updated.get("cards", []):
        lines.append(f"- **{card['title']['en']}**: {card['body']['en']}")
    lines.append("")

    added_palace = proposal.get("new_palace_communiques") or []
    if added_palace:
        lines.append("### New official Royal Palace communiqué(s) added")
        for pal in added_palace:
            lines.append(f"- **{pal.get('tag')} — {pal.get('title')}** ({pal.get('timestamp')}): {pal.get('text')}")
        lines.append("")

    tr_note = (
        "Translated into FR / NL / DE via **DeepL EU API** (unchanged text preserved verbatim)."
        if deepl_used
        else "DeepL API key not configured — please review FR / NL / DE translations before merging."
    )
    lines.append(f"---\n*Translations:* {tr_note}  ")
    lines.append(f"*Timestamp (Brussels):* `{updated.get('updatedAt')}`")
    return "\n".join(lines) + "\n"


def call_gemini_for_proposal(
    api_key: str,
    model: str,
    current_briefing: dict,
    feeds: dict,
    enable_search: bool = False,
) -> tuple:
    try:
        from google import genai
    except ImportError as exc:
        raise RuntimeError(
            "Missing required package 'google-genai'. Install it with: pip install -r requirements.txt"
        ) from exc

    client = genai.Client(api_key=api_key)
    prompt_text = build_prompt(current_briefing, feeds)

    # Try requested model first, then Free-Tier-eligible fallbacks on 429 / quota errors
    candidates = [model] + [m for m in FALLBACK_GEMINI_MODELS if m != model]
    last_exc = None

    for candidate in candidates:
        kwargs = {
            "model": candidate,
            "system_instruction": SYSTEM_INSTRUCTION,
            "input": prompt_text,
            "store": False,
            "response_format": {
                "type": "text",
                "mime_type": "application/json",
                "schema": BRIEFING_PROPOSAL_SCHEMA,
            },
        }
        if enable_search:
            kwargs["tools"] = [{"type": "google_search"}]

        try:
            print(f"Calling Gemini model '{candidate}' (google_search={enable_search})...")
            interaction = client.interactions.create(**kwargs)
            raw_text = (interaction.output_text or "").strip()
            if not raw_text:
                raise RuntimeError(f"Gemini model '{candidate}' returned an empty response.")
            return json.loads(raw_text), candidate
        except Exception as exc:
            last_exc = exc
            err_str = str(exc)
            is_quota = "429" in err_str or "RateLimitError" in type(exc).__name__ or "quota" in err_str.lower()
            if is_quota and candidate != candidates[-1]:
                print(
                    f"Model '{candidate}' hit quota/rate limit (429); trying fallback model...",
                    file=sys.stderr,
                )
                continue
            raise

    raise RuntimeError(f"All Gemini models failed. Last error: {last_exc}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Propose Situational Briefing updates for nogov.be using Gemini.")
    parser.add_argument("--validate", action="store_true", help="Validate data/briefing.json offline and exit.")
    parser.add_argument("--dry-run", action="store_true", help="Evaluate with Gemini without writing data/briefing.json.")
    parser.add_argument("--refresh-feeds", action="store_true", help="Refresh data/feeds.json before checking.")
    parser.add_argument(
        "--with-search",
        action="store_true",
        help="Enable Gemini Google Search grounding (requires Paid Tier / billed AI Studio project).",
    )
    parser.add_argument("--pr-body-out", type=str, default="", help="Write Markdown PR body to this file path.")
    parser.add_argument("--pr-title-out", type=str, default="", help="Write PR title string to this file path.")
    args = parser.parse_args()

    if not BRIEFING_PATH.exists():
        print(f"ERROR: {BRIEFING_PATH} not found.", file=sys.stderr)
        return 1

    current_briefing = json.loads(BRIEFING_PATH.read_text(encoding="utf-8"))
    validation_errors = validate_briefing_data(current_briefing)
    if validation_errors:
        print("ERROR: data/briefing.json failed validation:", file=sys.stderr)
        for err in validation_errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    if args.validate:
        print(
            f"OK: {BRIEFING_PATH} is valid "
            f"(milestones={len(current_briefing['milestones'])}, "
            f"cards={len(current_briefing['cards'])}, "
            f"palace={len(current_briefing['palace'])}, "
            f"updatedAt={current_briefing['updatedAt']})"
        )
        return 0

    gemini_key = load_env_key("GEMINI_API_KEY")
    if not gemini_key:
        print(
            "SKIPPED: GEMINI_API_KEY is not set (add it to GitHub Secrets or local .env to enable "
            "automated briefing proposals).",
            file=sys.stderr,
        )
        return 0

    if args.refresh_feeds or not FEEDS_PATH.exists():
        feeds = fetch_feeds.write_feeds_json(FEEDS_PATH)
    else:
        feeds = json.loads(FEEDS_PATH.read_text(encoding="utf-8"))

    model_name = (os.environ.get("GEMINI_MODEL") or DEFAULT_GEMINI_MODEL).strip() or DEFAULT_GEMINI_MODEL
    deepl_key = load_env_key("DEEPL_API_KEY")

    proposal, used_model = call_gemini_for_proposal(
        api_key=gemini_key,
        model=model_name,
        current_briefing=current_briefing,
        feeds=feeds,
        enable_search=args.with_search,
    )
    model_name = used_model

    changed = bool(proposal.get("changed"))
    summary = (proposal.get("reviewer_summary") or "").strip()
    if not changed:
        print(f"BRIEFING_CHANGED=false")
        print(f"No material update needed: {summary}")
        return 0

    updated = merge_proposal_into_briefing(current_briefing, proposal, deepl_key)
    post_errors = validate_briefing_data(updated)
    if post_errors:
        print("ERROR: Proposed briefing update failed schema validation:", file=sys.stderr)
        for err in post_errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    today_be = datetime.now(BRUSSELS_TZ).strftime("%Y-%m-%d")
    headline = (proposal.get("change_headline") or "Situational briefing update").strip()
    pr_title = f"Briefing proposal ({today_be}): {headline}"
    pr_body = render_pr_markdown(proposal, updated, model_name, bool(deepl_key))

    if args.pr_title_out:
        Path(args.pr_title_out).write_text(pr_title + "\n", encoding="utf-8")
    if args.pr_body_out:
        Path(args.pr_body_out).write_text(pr_body, encoding="utf-8")

    if not args.dry_run:
        tmp = BRIEFING_PATH.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(updated, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, BRIEFING_PATH)

    print("BRIEFING_CHANGED=true")
    print(f"PR_TITLE={pr_title}")
    if args.dry_run:
        print("\n--- DRY RUN REVIEW SUMMARY ---\n" + pr_body)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
