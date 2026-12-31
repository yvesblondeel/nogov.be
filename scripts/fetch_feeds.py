#!/usr/bin/env python3
"""
Standalone, zero-dependency feed fetcher & DeepL EU translator for nogov.be.

Fetches and strictly filters Belgian federal government news from:
  - RTBF Actu (FR): official RTBF Belgique RSS + scoped RTBF search (top 10)
  - VRT NWS (NL): official VRT NWS Atom feed + scoped VRT NWS search (top 10)
  - The Brussels Times (EN): scoped Brussels Times search (top 10)
  - Belgian Monarchy (@MonarchieBe / monarchie.be, EN): strictly official Royal Palace milestones

Optional EU-sovereign translation via DeepL API (Germany):
  - Set DEEPL_API_KEY in environment or in a local .env file (gitignored).
  - Supports both DeepL Free keys (ending in :fx -> api-free.deepl.com) and Pro keys.
  - Caches translations in data/translations_cache.json so existing articles are
    never re-translated, keeping usage tiny (<1% of the 500k chars/month free tier).
"""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import hashlib
import html
import json
import os
from pathlib import Path
import re
import unicodedata
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

ROOT_DIR = Path(__file__).resolve().parent.parent
MAX_NEWS_ITEMS = 10
FETCH_TIMEOUT_SECONDS = 10
DEFAULT_OUTPUT_PATH = ROOT_DIR / "data" / "feeds.json"
BRIEFING_JSON_PATH = ROOT_DIR / "data" / "briefing.json"
TRANSLATIONS_CACHE_PATH = ROOT_DIR / "data" / "translations_cache.json"
ENV_FILE_PATH = ROOT_DIR / ".env"

ALL_LANGS = ("fr", "nl", "de", "en")
DEEPL_TARGET_CODES = {
    "fr": "FR",
    "nl": "NL",
    "de": "DE",
    "en": "EN-GB",
}
DEEPL_SOURCE_CODES = {
    "fr": "FR",
    "nl": "NL",
    "en": "EN",
}

# FR / NL strict topical filters
OFF_TOPIC_BLOCKLIST = re.compile(
    r"(estonie|estonia|estland|tallinn|manneken[\s-]?pis|football|voetbal|diables rouges|rode duivels|"
    r"jupiler pro league|anderlecht|club brugge|union saint-gilloise|standard de liège|champions league|"
    r"red flames|cyclisme|wielrennen|grand prix|formule 1|météo|weerbericht|carnaval|festival|concert|"
    r"cinéma|faits divers|accident de la route|verkeersongeval|grand cactus|tarmac comedy|musiq3|verdi|"
    r"traviata|chanson des restos|marco borsato|oudejaarsduik|schroevendraaier|strandcabines|visveiling|"
    r"voedselbank|oplichting|800\.000 euro|beerschot|hauttekeete|inbreker|herstal|vrede op aarde|quinoa|"
    r"rats à bruxelles|ratten met slimme|stad oostende|gemeenteraad|conseil communal|bourgmestre|burgemeester)",
    re.I,
)

STRICT_CORE_FEDERAL = re.compile(
    r"(gouvernement fédéral|gouvernement de wever|regering-de wever|federale regering|affaires courantes|"
    r"lopende zaken|laufende geschäfte|démission du gouvernement|chute du gouvernement|val van de regering|"
    r"ontslag van de regering|crise gouvernementale|regeringscrisis|crise politique|impasse politique|"
    r"politieke crisis|politieke stilstand|crise budgétaire|begrotingscrisis|formation fédérale|"
    r"regeringsvorming|formateur|informateur|démineur|koninklijk paleis|palais royal|roi philippe|"
    r"koning filip|discours de noël.*roi|kersttoespraak|article 96|artikel 96|douzièmes provisoires|"
    r"voorlopige twaalfden|wetstraat 16|rue de la loi 16|kernkabinet|kern fédéral|conseil des ministres|"
    r"ministerraad|coalition arizona|arizona-coalitie|doorstart van arizona|arizona-regering|"
    r"accord de gouvernement|regeerakkoord|conclave budgétaire|begrotingsconclaaf|élections anticipées|"
    r"vervroegde verkiezingen|begrotingsvoorstel|proposition de budget|begrotingsonderhandelingen|de wever ii)",
    re.I,
)

FEDERAL_ACTOR = re.compile(
    r"(bart de wever|de wever|jan jambon|georges-louis bouchez|bouchez|conner rousseau|maxime prévôt|"
    r"maxime prevot|sammy mahdi|frank vandenbroucke|david clarinval|vincent van peteghem|theo francken|"
    r"\bn-va\b|\bvooruit\b|les engagés|\bcd&v\b|\barizona\b|\bopen vld\b|\bgroen\b|\becolo\b|\bptb\b|\bpvda\b)",
    re.I,
)

FEDERAL_CONTEXT = re.compile(
    r"(budget|begroting|\bkern\b|négociations|onderhandelingen|palais|paleis|\broi\b|\bkoning\b|"
    r"coalition|coalitie|crise|crisis|démission|ontslag|sanering|économies|besparingen|\btva\b|\bbtw\b|"
    r"plus-values|meerwaardebelasting|gouvernement|regering|chambre|kamer|parlement|élections|verkiezingen|"
    r"proposition|voorstel|chute|val\b|wetstraat|rue de la loi|f-35|bpost|pensioen|werkloosheid|chômage|"
    r"staatshervorming|grondwet|constitution)",
    re.I,
)

# EN (The Brussels Times) strict Belgian federal politics filters
EN_OFF_TOPIC_BLOCKLIST = re.compile(
    r"(ferret|rat crackdown|laughing gas|courtois|fastfood|e-scooter|de lijn|turkey|horizon europe|"
    r"cuba|yacht|91-year-old|night trains|football|weather|storm|strike on cuba|us strikes|finnish|"
    r"finland|airspace|christmas market|new year|supermarket|fireworks|cinema|concert|festival|sports)",
    re.I,
)

EN_STRICT_CORE_FEDERAL = re.compile(
    r"(federal government|caretaker government|caretaker capacity|caretaker cabinet|de wever|"
    r"arizona coalition|king philippe|belgian king|royal palace|early elections|snap elections|"
    r"government collapse|government falls|government fall|resignation|budget proposal|budget talks|"
    r"budget impasse|provisional twelfths|belgian government|federal budget|belgian politics|"
    r"parliamentary appearance|reviving coalition)",
    re.I,
)

EN_FEDERAL_ACTOR = re.compile(
    r"(de wever|vooruit|\bn-va\b|les engagés|\bcd&v\b|bouchez|rousseau|jambon|francken|prévôt|prevot|"
    r"mahdi|king philippe|vandenbroucke|francophone parties|flemish.*parties)",
    re.I,
)

EN_FEDERAL_CONTEXT = re.compile(
    r"(government|caretaker|budget|coalition|election|elections|resign|collapse|crisis|parliament|"
    r"minister|palace|f-35|pension|unemployment|tax|reform|chamber|talks|majority)",
    re.I,
)

# Strictly Official Belgian Monarchy (@MonarchieBe / monarchie.be) Milestones
OFFICIAL_PALACE_COMMUNIQUES = [
    {
        "id": "palace-2026-12-24",
        "tag": "Christmas Address",
        "title": "Traditional Christmas & New Year’s Address",
        "text": (
            "In his Christmas address broadcast from the Royal Palace of Brussels, HM King Philippe "
            "referred to the federal political impasse as a 'collective failure' and urged party leaders "
            "to put the general interest above partisan divides."
        ),
        "timestamp": "2026-12-24T13:00:00+01:00",
        "url": "https://www.monarchie.be/en/monarchy/speeches",
        "source": "@MonarchieBe • monarchie.be",
        "isOfficialMilestone": True,
        "translations": {
            "fr": {
                "tag": "Discours de Noël",
                "title": "Traditionnel discours de Noël et de Nouvel An",
                "text": "Dans son discours de Noël prononcé depuis le Palais royal de Bruxelles, S.M. le Roi Philippe a qualifié l’impasse politique fédérale d’« échec collectif » et exhorté les dirigeants politiques à placer l’intérêt général au-dessus des clivages partisans.",
            },
            "nl": {
                "tag": "Kersttoespraak",
                "title": "Traditionele kerst- en nieuwjaarstoespraak",
                "text": "In zijn kersttoespraak vanuit het Koninklijk Paleis te Brussel noemde koning Filip de federale politieke impasse een ‘collectief falen’ en riep hij de partijleiders op het algemeen belang boven partijbelangen te plaatsen.",
            },
            "de": {
                "tag": "Weihnachtsansprache",
                "title": "Traditionelle Weihnachts- und Neujahrsansprache",
                "text": "In seiner Weihnachtsansprache aus dem Königlichen Palast zu Brüssel bezeichnete König Philippe die föderale politische Blockade als „kollektives Versagen“ und forderte die Parteiführungen auf, das Gemeinwohl über Parteiinteressen zu stellen.",
            },
        },
    },
    {
        "id": "palace-2026-12-12",
        "tag": "Resignation Accepted",
        "title": "Audience with Prime Minister Bart De Wever — Caretaker Mandate",
        "text": (
            "On Saturday 12 December 2026 at 15:00 CET, His Majesty the King accepted the resignation "
            "of Prime Minister Bart De Wever’s Federal Government and charged it with handling current "
            "affairs (affaires courantes / lopende zaken / laufende Geschäfte)."
        ),
        "timestamp": "2026-12-12T15:00:00+01:00",
        "url": "https://x.com/MonarchieBe",
        "source": "@MonarchieBe • Royal Palace",
        "isOfficialMilestone": True,
        "translations": {
            "fr": {
                "tag": "Démission acceptée",
                "title": "Audience du Premier ministre Bart De Wever — Affaires courantes",
                "text": "Le samedi 12 décembre 2026 à 15h00 CET, Sa Majesté le Roi a accepté la démission du gouvernement fédéral dirigé par le Premier ministre Bart De Wever et l’a chargé de l’expédition des affaires courantes.",
            },
            "nl": {
                "tag": "Ontslag aanvaard",
                "title": "Audiëntie van premier Bart De Wever — Lopende zaken",
                "text": "Op zaterdag 12 december 2026 om 15:00 CET heeft Zijne Majesteit de Koning het ontslag van de federale regering onder leiding van premier Bart De Wever aanvaard en haar belast met het afhandelen van de lopende zaken.",
            },
            "de": {
                "tag": "Rücktritt angenommen",
                "title": "Audienz von Premierminister Bart De Wever — Laufende Geschäfte",
                "text": "Am Samstag, 12. Dezember 2026 um 15:00 Uhr MEZ nahm Seine Majestät der König den Rücktritt der Föderalregierung unter Premierminister Bart De Wever an und betraute sie mit der Führung der laufenden Geschäfte.",
            },
        },
    },
    {
        "id": "palace-2026-11-16",
        "tag": "Royal Audience",
        "title": "King grants additional time for federal budget negotiations",
        "text": (
            "Following Prime Minister Bart De Wever’s report at the Royal Palace of Brussels, "
            "HM the King maintained his decision on the government’s resignation in abeyance and "
            "granted the coalition additional time to seek a budget agreement."
        ),
        "timestamp": "2026-11-16T18:00:00+01:00",
        "url": "https://x.com/MonarchieBe",
        "source": "@MonarchieBe • Royal Palace",
        "isOfficialMilestone": True,
        "translations": {
            "fr": {
                "tag": "Audience royale",
                "title": "Le Roi accorde un délai supplémentaire pour les négociations budgétaires",
                "text": "À la suite du rapport du Premier ministre Bart De Wever au Palais royal de Bruxelles, S.M. le Roi a maintenu sa décision sur la démission du gouvernement en suspens et accordé à la coalition un délai supplémentaire pour trouver un accord budgétaire.",
            },
            "nl": {
                "tag": "Koninklijke audiëntie",
                "title": "Koning verleent extra tijd voor federale begrotingsonderhandelingen",
                "text": "Na het verslag van premier Bart De Wever op het Koninklijk Paleis te Brussel hield koning Filip zijn beslissing over het ontslag van de regering in beraad en gaf hij de coalitie extra tijd om een begrotingsakkoord te bereiken.",
            },
            "de": {
                "tag": "Königliche Audienz",
                "title": "König gewährt zusätzliche Zeit für föderale Haushaltsverhandlungen",
                "text": "Nach dem Bericht von Premierminister Bart De Wever im Königlichen Palast zu Brüssel hielt König Philippe seine Entscheidung über den Rücktritt weiter in der Schwebe und räumte der Koalition zusätzliche Zeit für eine Haushaltseinigung ein.",
            },
        },
    },
    {
        "id": "palace-2026-11-06",
        "tag": "Royal Consultations",
        "title": "Resignation held in abeyance pending coalition consultations",
        "text": (
            "After bilateral consultations with the coalition party presidents at the Royal Palace "
            "of Brussels, HM the King kept his decision on the resignation offer in abeyance."
        ),
        "timestamp": "2026-11-06T19:00:00+01:00",
        "url": "https://x.com/MonarchieBe",
        "source": "@MonarchieBe • Royal Palace",
        "isOfficialMilestone": True,
        "translations": {
            "fr": {
                "tag": "Consultations royales",
                "title": "Démission tenue en suspens pendant les consultations de la coalition",
                "text": "Après des consultations bilatérales avec les présidents des partis de la coalition au Palais royal de Bruxelles, S.M. le Roi a tenu en suspens sa décision sur l’offre de démission.",
            },
            "nl": {
                "tag": "Koninklijke consultaties",
                "title": "Ontslag in beraad gehouden tijdens consultaties met coalitiepartijen",
                "text": "Na bilaterale consultaties met de voorzitters van de coalitiepartijen op het Koninklijk Paleis te Brussel hield koning Filip zijn beslissing over het ontslagaanbod in beraad.",
            },
            "de": {
                "tag": "Königliche Konsultationen",
                "title": "Rücktritt während Koalitionskonsultationen in der Schwebe gehalten",
                "text": "Nach bilateralen Konsultationen mit den Vorsitzenden der Koalitionsparteien im Königlichen Palast zu Brüssel hielt König Philippe seine Entscheidung über das Rücktrittsgesuch in der Schwebe.",
            },
        },
    },
    {
        "id": "palace-2026-11-02",
        "tag": "Official Communiqué",
        "title": "Prime Minister tenders initial resignation of the Federal Government",
        "text": (
            "Prime Minister Bart De Wever was received in audience by HM the King at the Royal Palace "
            "of Brussels and tendered the resignation of the Federal Government. The King reserved his decision."
        ),
        "timestamp": "2026-11-02T15:35:00+01:00",
        "url": "https://x.com/MonarchieBe",
        "source": "@MonarchieBe • Royal Palace",
        "isOfficialMilestone": True,
        "translations": {
            "fr": {
                "tag": "Communiqué officiel",
                "title": "Le Premier ministre présente une première démission du gouvernement fédéral",
                "text": "Le Premier ministre Bart De Wever a été reçu en audience par S.M. le Roi au Palais royal de Bruxelles et a présenté la démission du gouvernement fédéral. Le Roi a tenu sa décision en suspens.",
            },
            "nl": {
                "tag": "Officieel communiqué",
                "title": "Premier biedt eerste ontslag van de federale regering aan",
                "text": "Premier Bart De Wever werd in audiëntie ontvangen door koning Filip op het Koninklijk Paleis te Brussel en bood het ontslag van de federale regering aan. De Koning hield zijn beslissing in beraad.",
            },
            "de": {
                "tag": "Offizielle Mitteilung",
                "title": "Premierminister bietet erstmals Rücktritt der Föderalregierung an",
                "text": "Premierminister Bart De Wever wurde von König Philippe im Königlichen Palast zu Brüssel in Audienz empfangen und bot den Rücktritt der Föderalregierung an. Der König behielt sich seine Entscheidung vor.",
            },
        },
    },
]


def load_palace_communiques() -> list:
    if BRIEFING_JSON_PATH.exists():
        try:
            data = json.loads(BRIEFING_JSON_PATH.read_text(encoding="utf-8"))
            palace = data.get("palace")
            if isinstance(palace, list) and len(palace) > 0:
                return palace
        except Exception:
            pass
    return OFFICIAL_PALACE_COMMUNIQUES


def load_deepl_api_key() -> str:
    env_key = (os.environ.get("DEEPL_API_KEY") or "").strip()
    if env_key:
        return env_key
    if ENV_FILE_PATH.exists():
        try:
            for line in ENV_FILE_PATH.read_text(encoding="utf-8").splitlines():
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                if k.strip() == "DEEPL_API_KEY":
                    return v.strip().strip('"').strip("'")
        except Exception:
            pass
    return ""


def load_translation_cache() -> dict:
    if TRANSLATIONS_CACHE_PATH.exists():
        try:
            data = json.loads(TRANSLATIONS_CACHE_PATH.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
        except Exception:
            pass
    return {}


def save_translation_cache(cache: dict) -> None:
    try:
        TRANSLATIONS_CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
        # Trim cache if it ever grows very large (keep most recent 4000 entries)
        if len(cache) > 4000:
            keys = list(cache.keys())[-3000:]
            cache = {k: cache[k] for k in keys}
        tmp = TRANSLATIONS_CACHE_PATH.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(cache, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, TRANSLATIONS_CACHE_PATH)
    except Exception:
        pass


def translation_cache_key(src_lang: str, tgt_lang: str, text: str) -> str:
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()[:20]
    return f"deepl:{src_lang}:{tgt_lang}:{digest}"


def deepl_translate_batch(api_key: str, src_lang: str, tgt_lang: str, texts: list) -> list:
    if not texts:
        return []
    endpoint = (
        "https://api-free.deepl.com/v2/translate"
        if api_key.endswith(":fx")
        else "https://api.deepl.com/v2/translate"
    )
    payload = {
        "text": texts,
        "source_lang": DEEPL_SOURCE_CODES[src_lang],
        "target_lang": DEEPL_TARGET_CODES[tgt_lang],
    }
    req = urllib.request.Request(
        endpoint,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"DeepL-Auth-Key {api_key}",
            "Content-Type": "application/json",
            "User-Agent": "nogov.be-feed-monitor/2.2",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=15) as r:
        resp = json.loads(r.read().decode("utf-8"))
        return [item.get("text", "") for item in resp.get("translations", [])]


def enrich_with_deepl_translations(results: dict) -> dict:
    """
    Translates newly-seen FR, NL, and EN articles into the other 3 UI languages
    using DeepL API (Germany), backed by a persistent hash cache.
    Returns status info: { enabled, translatedCount, cachedHits, error }.
    """
    api_key = load_deepl_api_key()
    cache = load_translation_cache()
    stats = {
        "provider": "DeepL",
        "enabled": bool(api_key),
        "translatedNew": 0,
        "cacheHits": 0,
        "error": None,
    }

    cache_dirty = False

    for src_lang in ("fr", "nl", "en"):
        articles = results.get(src_lang, [])
        if not articles:
            continue

        for tgt_lang in ALL_LANGS:
            if tgt_lang == src_lang:
                continue

            # Collect uncached strings (titles + non-empty summaries)
            missing_entries = []  # list of (cache_key, text)
            missing_seen = set()

            for art in articles:
                for field in ("title", "summary"):
                    val = (art.get(field) or "").strip()
                    if not val:
                        continue
                    ck = translation_cache_key(src_lang, tgt_lang, val)
                    if ck in cache:
                        stats["cacheHits"] += 1
                    elif api_key and ck not in missing_seen:
                        missing_seen.add(ck)
                        missing_entries.append((ck, val))

            # Batch call DeepL only for brand-new uncached strings
            if api_key and missing_entries:
                try:
                    for i in range(0, len(missing_entries), 40):
                        chunk = missing_entries[i : i + 40]
                        translated_list = deepl_translate_batch(
                            api_key, src_lang, tgt_lang, [t for _, t in chunk]
                        )
                        for (ck, _), translated_text in zip(chunk, translated_list):
                            if translated_text:
                                cache[ck] = translated_text
                                stats["translatedNew"] += 1
                                cache_dirty = True
                except Exception as exc:
                    stats["error"] = str(exc)

            # Attach available translations from cache onto each article
            for art in articles:
                t_title = ""
                t_summary = ""
                raw_title = (art.get("title") or "").strip()
                raw_summary = (art.get("summary") or "").strip()
                if raw_title:
                    t_title = cache.get(translation_cache_key(src_lang, tgt_lang, raw_title), "")
                if raw_summary:
                    t_summary = cache.get(translation_cache_key(src_lang, tgt_lang, raw_summary), "")
                if t_title:
                    art.setdefault("translations", {})[tgt_lang] = {
                        "title": t_title,
                        "summary": t_summary,
                    }

    if cache_dirty:
        save_translation_cache(cache)

    return stats


def sanitize_url(raw_url: str, fallback: str) -> str:
    candidate = (raw_url or "").strip()
    if not candidate:
        return fallback
    try:
        parsed = urllib.parse.urlparse(candidate)
        if parsed.scheme in ("https", "http") and parsed.netloc:
            return candidate
    except Exception:
        pass
    return fallback


def strip_html(text: str) -> str:
    cleaned = re.sub(r"<[^>]+>", " ", text or "")
    cleaned = html.unescape(cleaned)
    return re.sub(r"\s+", " ", cleaned).strip()


def normalize_key(title: str) -> str:
    s = unicodedata.normalize("NFD", (title or "").lower())
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    s = re.sub(r"^video\s+", "", s)
    return re.sub(r"[^a-z0-9]", "", s)[:44]


def parse_iso(raw: str) -> str:
    if not raw:
        return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    raw = raw.strip()
    try:
        dt = parsedate_to_datetime(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    except Exception:
        pass
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    except Exception:
        return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def clean_publisher_suffix(title: str):
    m = re.match(r"^(.*?)\s+-\s+(?:-\s+)?([^-]{2,45})$", (title or "").strip())
    if not m:
        return (title or "").strip(), ""
    return m.group(1).strip(), m.group(2).strip()


def clean_summary(summary: str, title: str, source: str) -> str:
    if not summary:
        return ""
    nt = re.sub(r"[^a-z0-9]", "", title.lower())[:32]
    ns = re.sub(r"[^a-z0-9]", "", summary.lower())[:32]
    if nt and ns.startswith(nt):
        return ""
    if source and summary.lower() == source.lower():
        return ""
    return summary


def infer_category(text: str, lang: str) -> str:
    low = text.lower()
    if lang == "fr":
        if re.search(r"(affaires courantes|article 96|démissionnaire)", low):
            return "Affaires courantes"
        if re.search(r"(roi|palais|discours de noël|philippe|consultations)", low):
            return "Palais Royal"
        if re.search(r"(élections|anticipées|scrutin|campagne)", low):
            return "Élections"
        if re.search(r"(budget|douzièmes|fiscal|tva|économies|chômage)", low):
            return "Budget 2027"
        if re.search(r"(arizona|vooruit|mr\b|n-va|engagés|cd&v|coalition)", low):
            return "Coalition Arizona"
        return "Politique fédérale"

    if lang == "nl":
        if re.search(r"(lopende zaken|artikel 96|ontslagnemend)", low):
            return "Lopende zaken"
        if re.search(r"(koning|paleis|kersttoespraak|filip|audiëntie)", low):
            return "Koninklijk Paleis"
        if re.search(r"(verkiezingen|vervroegde|kiescampagne|campagne)", low):
            return "Verkiezingen"
        if re.search(r"(begroting|twaalfden|besparingen|btw|meerwaarde)", low):
            return "Begroting 2027"
        if re.search(r"(arizona|vooruit|n-va|cd&v|mr\b|engagés|coalitie)", low):
            return "Arizona-coalitie"
        return "Federale politiek"

    if re.search(r"(caretaker|resign|collapse|fall)", low):
        return "Caretaker Gov"
    if re.search(r"(king philippe|belgian king|royal palace|christmas speech)", low):
        return "Royal Palace"
    if re.search(r"(election|elections|polls)", low):
        return "Elections"
    if re.search(r"(budget|fiscal|tax|spending|f-35|funding|public works)", low):
        return "Budget & Spending"
    if re.search(r"(arizona|coalition|vooruit|francophone|flemish)", low):
        return "Coalition Talks"
    return "Federal Politics"


def passes_strict_federal_filter(title: str, summary: str, lang: str) -> bool:
    if len(title) < 22:
        return False
    combined = f"{title} {summary}".strip()
    if lang == "en":
        if EN_OFF_TOPIC_BLOCKLIST.search(combined):
            return False
        if EN_STRICT_CORE_FEDERAL.search(combined):
            return True
        return bool(EN_FEDERAL_ACTOR.search(combined) and EN_FEDERAL_CONTEXT.search(combined))

    if OFF_TOPIC_BLOCKLIST.search(combined):
        return False
    if STRICT_CORE_FEDERAL.search(combined):
        return True
    return bool(FEDERAL_ACTOR.search(combined) and FEDERAL_CONTEXT.search(combined))


def fetch_xml(url: str) -> str:
    try:
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": "Mozilla/5.0 (compatible; nogov.be-feed-monitor/2.2; +https://nogov.be)",
                "Accept": "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
            },
        )
        with urllib.request.urlopen(req, timeout=FETCH_TIMEOUT_SECONDS) as r:
            return r.read().decode("utf-8", "replace")
    except Exception:
        return ""


def parse_feed(xml_text: str, default_url: str, default_source: str, is_gnews: bool):
    if not xml_text:
        return []
    try:
        root = ET.fromstring(xml_text)
    except Exception:
        return []

    atom_ns = "{http://www.w3.org/2005/Atom}"
    entries = root.findall(f".//{atom_ns}entry")
    out = []
    if entries:
        for e in entries:
            title = strip_html(e.findtext(f"{atom_ns}title") or "")
            summary = strip_html(e.findtext(f"{atom_ns}summary") or e.findtext(f"{atom_ns}content") or "")
            date_raw = e.findtext(f"{atom_ns}updated") or e.findtext(f"{atom_ns}published") or ""
            link = default_url
            for link_el in e.findall(f"{atom_ns}link"):
                if link_el.attrib.get("rel") == "alternate" and link_el.attrib.get("href"):
                    link = link_el.attrib["href"]
                    break
            if len(title) < 12:
                continue
            out.append({
                "title": title,
                "summary": summary,
                "url": sanitize_url(link, default_url),
                "timestamp": parse_iso(date_raw),
                "source": default_source,
                "priority": 2,
            })
        return out

    for it in root.findall(".//item"):
        raw_title = strip_html(it.findtext("title") or "")
        raw_summary = strip_html(it.findtext("description") or "")
        link = (it.findtext("link") or default_url).strip()
        date_raw = it.findtext("pubDate") or ""
        src = strip_html(it.findtext("source") or "") or default_source
        if len(raw_title) < 12:
            continue
        title = raw_title
        if is_gnews:
            title, pub = clean_publisher_suffix(raw_title)
            if pub and src == default_source:
                src = pub
        summary = clean_summary(raw_summary, title, src) if is_gnews else raw_summary
        out.append({
            "title": title,
            "summary": summary,
            "url": sanitize_url(link, default_url),
            "timestamp": parse_iso(date_raw),
            "source": src,
            "priority": 1 if is_gnews else 2,
        })
    return out


def build_feeds_payload() -> dict:
    specs = {
        "fr": [
            ("https://rss.rtbf.be/article/rss/highlight_rtbfinfo_info-belgique.xml?source=internal", False),
            (
                "https://news.google.com/rss/search?q="
                + urllib.parse.quote('site:rtbf.be/article "De Wever" when:30d')
                + "&hl=fr&gl=BE&ceid=BE:fr",
                True,
            ),
            (
                "https://news.google.com/rss/search?q="
                + urllib.parse.quote(
                    'site:rtbf.be/article ("affaires courantes" OR "gouvernement fédéral" OR "Arizona") when:30d'
                )
                + "&hl=fr&gl=BE&ceid=BE:fr",
                True,
            ),
            (
                "https://news.google.com/rss/search?q="
                + urllib.parse.quote(
                    'site:rtbf.be/article ("Roi Philippe" OR "Palais royal" OR "crise politique") when:30d'
                )
                + "&hl=fr&gl=BE&ceid=BE:fr",
                True,
            ),
        ],
        "nl": [
            ("https://www.vrt.be/vrtnws/nl.rss.articles.xml", False),
            (
                "https://news.google.com/rss/search?q="
                + urllib.parse.quote('site:vrt.be/vrtnws/nl "De Wever" when:30d')
                + "&hl=nl&gl=BE&ceid=BE:nl",
                True,
            ),
            (
                "https://news.google.com/rss/search?q="
                + urllib.parse.quote('site:vrt.be/vrtnws/nl "lopende zaken" when:30d')
                + "&hl=nl&gl=BE&ceid=BE:nl",
                True,
            ),
            (
                "https://news.google.com/rss/search?q="
                + urllib.parse.quote('site:vrt.be/vrtnws/nl "koning Filip" when:30d')
                + "&hl=nl&gl=BE&ceid=BE:nl",
                True,
            ),
            (
                "https://news.google.com/rss/search?q="
                + urllib.parse.quote('site:vrt.be/vrtnws/nl "Arizona" when:30d')
                + "&hl=nl&gl=BE&ceid=BE:nl",
                True,
            ),
        ],
        "en": [
            (
                "https://news.google.com/rss/search?q="
                + urllib.parse.quote('site:brusselstimes.com "De Wever" when:30d')
                + "&hl=en&gl=BE&ceid=BE:en",
                True,
            ),
            (
                "https://news.google.com/rss/search?q="
                + urllib.parse.quote('site:brusselstimes.com ("caretaker" OR "federal government") when:30d')
                + "&hl=en&gl=BE&ceid=BE:en",
                True,
            ),
            (
                "https://news.google.com/rss/search?q="
                + urllib.parse.quote('site:brusselstimes.com ("Arizona" OR "early elections") when:30d')
                + "&hl=en&gl=BE&ceid=BE:en",
                True,
            ),
            (
                "https://news.google.com/rss/search?q="
                + urllib.parse.quote('site:brusselstimes.com "King Philippe" government OR crisis OR resignation when:30d')
                + "&hl=en&gl=BE&ceid=BE:en",
                True,
            ),
        ],
    }

    flat = [(group, url, is_gnews) for group, lst in specs.items() for (url, is_gnews) in lst]
    with ThreadPoolExecutor(max_workers=12) as ex:
        bodies = list(ex.map(lambda x: fetch_xml(x[1]), flat))

    grouped = {"fr": [], "nl": [], "en": []}
    ok_counts = {"fr": 0, "nl": 0, "en": 0}
    for (group, _, is_gnews), body in zip(flat, bodies):
        if not body:
            continue
        ok_counts[group] += 1
        grouped[group].append((body, is_gnews))

    results = {}
    for lang, def_url, def_src in [
        ("fr", "https://www.rtbf.be/en-continu", "RTBF Actu"),
        ("nl", "https://www.vrt.be/vrtnws/nl/rubrieken/binnenland/politiek/", "VRT NWS"),
        ("en", "https://www.brusselstimes.com/belgium/politics", "The Brussels Times"),
    ]:
        dedup = {}
        for body, is_gnews in grouped[lang]:
            for item in parse_feed(body, def_url, def_src, is_gnews):
                if lang == "fr" and "auvio" in item["source"].lower():
                    continue
                if not passes_strict_federal_filter(item["title"], item["summary"], lang):
                    continue
                k = normalize_key(item["title"])
                if not k:
                    continue
                prev = dedup.get(k)
                if not prev or item["priority"] > prev["priority"] or (
                    item["priority"] == prev["priority"] and item["timestamp"] > prev["timestamp"]
                ):
                    dedup[k] = item
        ordered = sorted(dedup.values(), key=lambda x: x["timestamp"], reverse=True)[:MAX_NEWS_ITEMS]
        results[lang] = [
            {
                "id": f"{lang}-live-{idx + 1}-{normalize_key(it['title'])[:14]}",
                "title": it["title"],
                "summary": it["summary"],
                "category": infer_category(f"{it['title']} {it['summary']}", lang),
                "timestamp": it["timestamp"],
                "url": it["url"],
                "source": def_src,
                "isLive": True,
            }
            for idx, it in enumerate(ordered)
        ]

    translation_stats = enrich_with_deepl_translations(results)

    return {
        "fetchedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "caretakerStartIso": "2026-12-12T15:00:00+01:00",
        "translation": translation_stats,
        "status": {
            "frLive": len(results["fr"]) > 0,
            "nlLive": len(results["nl"]) > 0,
            "enLive": len(results["en"]) > 0,
            "frSourcesOk": ok_counts["fr"],
            "nlSourcesOk": ok_counts["nl"],
            "enSourcesOk": ok_counts["en"],
        },
        "fr": results["fr"],
        "nl": results["nl"],
        "en": results["en"],
        "palace": load_palace_communiques(),
    }


def write_feeds_json(output_path: Path = DEFAULT_OUTPUT_PATH) -> dict:
    payload = build_feeds_payload()
    if output_path.exists():
        try:
            existing = json.loads(output_path.read_text(encoding="utf-8"))
            for key in ("fr", "nl", "en"):
                if not payload[key] and existing.get(key):
                    payload[key] = existing[key]
        except Exception:
            pass

    output_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = output_path.with_suffix(".json.tmp")
    tmp_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp_path, output_path)
    return payload


if __name__ == "__main__":
    result = write_feeds_json()
    tr = result.get("translation", {})
    print(
        f"Updated {DEFAULT_OUTPUT_PATH}: "
        f"FR={len(result['fr'])}, NL={len(result['nl'])}, EN={len(result['en'])}, "
        f"Palace={len(result['palace'])} | DeepL enabled={tr.get('enabled')} "
        f"(new={tr.get('translatedNew')}, cached={tr.get('cacheHits')}) at {result['fetchedAt']}"
    )
