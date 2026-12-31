(function () {
  'use strict';

  /* ------------------------------------------------------------------------
     1. CONSTANTS & PERSISTED STATE
     ------------------------------------------------------------------------ */
  const BRUSSELS_TZ = 'Europe/Brussels';
  const CARETAKER_START_ISO = '2026-12-12T15:00:00+01:00'; // Saturday, 12 Dec 2026 15:00 CET
  const CANONICAL_SHARE_URL = 'https://nogov.be/';
  const ENABLE_GLOBAL_TRANSLATE = true; // Set to false to instantly hide the "Other languages" popover
  const SYNC_INTERVAL_SECONDS = 300; // Background check every 5 min (feeds refresh ~every 15 min via GitHub Actions)
  const MAX_ARTICLES_PER_COLUMN = 10;
  const MAX_PALACE_ITEMS = 8;
  const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

  const STORAGE_KEYS = {
    lang: 'nogov_ui_lang',
    feedsCache: 'nogov_feeds_cache_v3'
  };

  const ICON_EXT =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>';

  const BRIEFING_CARD_ICONS = {
    coalition:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    crown:
      '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M5 16L3 5l5.5 5L12 4l3.5 6L21 5l-2 11H5zm14 3c0 .6-.4 1-1 1H6c-.6 0-1-.4-1-1v-1h14v1z"/></svg>',
    shield:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>'
  };

  const savedLang = localStorage.getItem(STORAGE_KEYS.lang);
  const validLangs = ['fr', 'nl', 'de', 'en'];
  const IS_EXTERNALLY_TRANSLATED =
    typeof window !== 'undefined' && (window.location.hostname || '').toLowerCase().endsWith('.translate.goog');

  // Anti-clickjacking / anti-embedding guard (allows Google Translate full-page proxy)
  if (typeof window !== 'undefined' && window.top !== window.self && !IS_EXTERNALLY_TRANSLATED) {
    try {
      const topHost = (window.top.location.hostname || '').toLowerCase();
      if (topHost !== window.location.hostname.toLowerCase()) {
        window.top.location.href = window.location.href;
      }
    } catch {
      // Cross-origin frame detected: break out if permitted
      try {
        window.top.location = window.location.href;
      } catch {
        // Ignore sandboxed frame restrictions
      }
    }
  }

  function sanitizeExternalUrl(rawUrl, fallbackUrl) {
    const safeFallback = fallbackUrl || 'https://nogov.be/';
    if (typeof rawUrl !== 'string') return safeFallback;
    const trimmed = rawUrl.trim();
    if (!trimmed) return safeFallback;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return parsed.href;
      }
    } catch {
      // Reject malformed or non-http(s) URLs (e.g. javascript:, data:)
    }
    return safeFallback;
  }

  const state = {
    uiLang: IS_EXTERNALLY_TRANSLATED ? 'en' : validLangs.includes(savedLang) ? savedLang : 'en',
    syncRemaining: SYNC_INTERVAL_SECONDS,
    isSyncing: false,
    currentDays: 0,
    frArticles: [],
    nlArticles: [],
    enArticles: [],
    palaceItems: [],
    briefingData: null,
    frFilterQuery: '',
    nlFilterQuery: '',
    enFilterQuery: '',
    colLang: {
      fr: IS_EXTERNALLY_TRANSLATED ? 'en' : 'orig',
      nl: IS_EXTERNALLY_TRANSLATED ? 'en' : 'orig',
      en: 'orig',
      palace: 'orig'
    },
    mobileActiveCol: validLangs.includes(savedLang) && savedLang !== 'de' ? savedLang : 'fr',
    deeplEnabled: false,
    lastSyncIso: null,
    feedMode: {
      fr: 'loading',
      nl: 'loading',
      en: 'loading'
    }
  };

  /* ------------------------------------------------------------------------
     2. BELGIAN TIME (Europe/Brussels) & AUTOMATIC SUMMER TIME (CET / CEST)
     ------------------------------------------------------------------------ */
  const brusselsPartsFormatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: BRUSSELS_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });

  function getBrusselsParts(date) {
    const parts = {};
    for (const p of brusselsPartsFormatter.formatToParts(date)) {
      if (p.type !== 'literal') {
        parts[p.type] = Number(p.value);
      }
    }
    return {
      year: parts.year,
      month: parts.month,
      day: parts.day,
      hour: parts.hour === 24 ? 0 : parts.hour,
      minute: parts.minute,
      second: parts.second
    };
  }

  function getBrusselsOffsetMinutes(date) {
    const p = getBrusselsParts(date);
    const brusselsAsUtcMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const actualUtcMs = Math.floor(date.getTime() / 1000) * 1000;
    return Math.round((brusselsAsUtcMs - actualUtcMs) / 60000);
  }

  function isBrusselsSummerTime(date) {
    return getBrusselsOffsetMinutes(date) === 120;
  }

  function getBrusselsTzLabel(date, uiLang) {
    const dst = isBrusselsSummerTime(date);
    if (uiLang === 'de') {
      return dst ? 'MESZ' : 'MEZ';
    }
    return dst ? 'CEST' : 'CET';
  }

  function formatBrusselsTimeShort(date, uiLang) {
    const p = getBrusselsParts(date);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(p.hour)}:${pad(p.minute)} ${getBrusselsTzLabel(date, uiLang)}`;
  }

  function formatBrusselsDateTimeShort(date, locale, uiLang) {
    const p = getBrusselsParts(date);
    const pad = (n) => String(n).padStart(2, '0');
    const timePart = `${pad(p.hour)}:${pad(p.minute)} ${getBrusselsTzLabel(date, uiLang)}`;
    try {
      const datePart = new Intl.DateTimeFormat(locale || 'en-GB', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: BRUSSELS_TZ
      }).format(date);
      return {
        desktop: `${datePart}, ${timePart}`,
        mobile: `${pad(p.day)}/${pad(p.month)}/${p.year} ${timePart}`
      };
    } catch {
      const compact = `${pad(p.day)}/${pad(p.month)}/${p.year} ${timePart}`;
      return { desktop: compact, mobile: compact };
    }
  }

  function formatBrusselsIsoLabel(date, uiLang) {
    const p = getBrusselsParts(date);
    const pad = (n) => String(n).padStart(2, '0');
    return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)} ${getBrusselsTzLabel(date, uiLang)}`;
  }

  function formatDateHuman(dateObj, locale, uiLang) {
    try {
      const formatted = new Intl.DateTimeFormat(locale || 'en-GB', {
        weekday: 'long',
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
        timeZone: BRUSSELS_TZ
      }).format(dateObj);
      return `${formatted} ${getBrusselsTzLabel(dateObj, uiLang)}`;
    } catch {
      return formatBrusselsIsoLabel(dateObj, uiLang);
    }
  }

  /* ------------------------------------------------------------------------
     3. QUADRILINGUAL UI DICTIONARY (FR | NL | DE | EN)
        Translates all UI chrome, counter labels, benchmarks, milestones,
        briefing cards & share prompts — NEVER translating FR/NL articles.
     ------------------------------------------------------------------------ */
  const UI_TRANSLATIONS = {
    en: {
      locale: 'en-GB',
      headerTagline: 'Belgium Federal Governance & Caretaker Watch',
      liveSync: 'Updated',
      syncPillTitle: 'Feeds refresh automatically ~every 15 min · Click to check now',
      themeLight: 'Light',
      themeDark: 'Dark',
      statusCaretaker: 'WITHOUT A FULL-POWERS FEDERAL GOVERNMENT • CARETAKER STATUS',
      shareBtn: 'Share',
      copyShare: 'Copy link',
      shareCopied: 'Live status & link copied to clipboard',
      shareCopiedForApp: (app) => `Live status & link copied — paste in ${app}`,
      sharePrompt: (days) =>
        `Belgium’s Federal Government has been in caretaker capacity for ${days} ${days === 1 ? 'day' : 'days'} (since 12 Dec 2026, 15:00 CET). Live tracker: ${CANONICAL_SHARE_URL}`,
      shareEmailSubject: (days) => `nogov.be — Day ${days} of Belgium’s Federal Caretaker Government`,
      daySingular: 'DAY',
      dayPlural: 'DAYS',
      sinceMandateEnd: 'in caretaker capacity',
      heroTitle: ['Days without a fully functional', 'Belgian Federal Government'],
      heroSubtitleCaretaker:
        'Following HM King Philippe’s acceptance of Prime Minister Bart De Wever’s resignation, Belgium’s Federal Government has been operating in caretaker capacity (affaires courantes / lopende zaken / laufende Geschäfte) since',
      timerElapsedLabel: 'Elapsed Time in Caretaker Capacity',
      unitHours: 'Hours',
      unitMinutes: 'Minutes',
      unitSeconds: 'Seconds',
      referencePrefix: 'Caretaker since:',
      phaseCaretaker: 'Caretaker Active • BE Time',
      summerTimeTag: 'Summer Time',
      winterTimeTag: 'Standard Time',
      benchmarksTitle: 'Previous periods without a fully functional Federal Government',
      benchmarksSubtitle: 'Live comparison against modern Belgian government formation & caretaker records',
      benchProgressPrefix: 'Progress toward record:',
      bench1Title: '2010–2011 (World Record)',
      bench1Days: '541 days',
      bench1Desc: 'Leterme II caretaker to Di Rupo I',
      bench2Title: '2019–2020 (652d w/ caretaker)',
      bench2Days: '494 days',
      bench2Desc: 'Michel II / Wilmès I & II to De Croo',
      bench3Title: '2024–2025 (Arizona Coalition)',
      bench3Days: '236 days',
      bench3Desc: 'June 2024 elections to De Wever I',
      briefingHeading: 'Situational Briefing — Federal Caretaker Period & Constitutional Mechanics',
      briefingDateBadge: 'Since 12 Dec 2026 • 15:00 CET',
      briefingSubheading: 'Constitutional context and key milestones in your selected interface language (EN)',
      briefingUpdatedPrefix: 'Updated',
      briefingCollapse: 'Collapse',
      briefingExpand: 'Expand',
      ms1Date: '24 – 30 Dec 2026',
      ms1Text:
        'In his Christmas address, the King calls the collapse a “collective failure.” Vooruit rejects a late-December De Wever proposal as snap-election talk intensifies.',
      ms2Date: '12 Dec 2026 • 15:00 CET',
      ms2Text:
        'King Philippe accepts the Federal Government’s resignation and charges it with caretaker duties (affaires courantes / lopende zaken).',
      ms3Date: '6 Nov – 11 Dec 2026',
      ms3Text:
        'Royal Palace consultations and extended negotiations among the five Arizona coalition parties fail to bridge disputes over taxes, healthcare, and indexation.',
      ms4Date: '2 Nov 2026',
      ms4Text:
        'PM Bart De Wever first tenders the government’s resignation amid the €10B 2027 budget impasse; HM King Philippe holds his decision in abeyance.',
      briefCard1Title: '1. Coalition Breakdown & €10B Impasse',
      briefCard1Body:
        'The five-party Arizona coalition (N-VA, MR, Les Engagés, Vooruit, CD&V) collapsed over the €10 billion multi-year federal consolidation required to meet EU fiscal rules. With late-December relaunch talks stalled, parties remain split between rebuilding a parliamentary majority or calling early federal elections.',
      briefCard2Title: '2. Royal Mandate & Next Constitutional Steps',
      briefCard2Body:
        'Having accepted the resignation on 12 December 2026 at 15:00 CET, HM King Philippe oversees institutional continuity under Article 96. Possible constitutional paths include appointing a royal informateur/formateur to test a new coalition within the current Chamber, or parliamentary dissolution leading to snap elections.',
      briefCard3Title: '3. What Caretaker Capacity Means (Art. 96)',
      briefCard3Body:
        'In caretaker capacity (affaires courantes / lopende zaken / laufende Geschäfte), outgoing ministers handle routine administration, public-service continuity, and urgent EU duties. New structural laws and major multi-billion commitments (such as new defense procurements) are frozen, while 2027 spending runs on monthly provisional twelfths.',
      frColTitle: 'News — French Federal Politics',
      nlColTitle: 'News — Dutch Federal Politics',
      enColTitle: 'News — English Federal Politics',
      languageBadge: 'Original language',
      monarchyLanguageBadge: 'English',
      monarchySourceLabel: '@MonarchieBe',
      strictFilterBadge: 'Strict filter: Federal Gov & Coalition Talks',
      frFilterPlaceholder: 'Filter French headlines (e.g. De Wever, budget, Roi)...',
      nlFilterPlaceholder: 'Filter Dutch headlines (e.g. De Wever, begroting, Koning)...',
      enFilterPlaceholder: 'Filter English headlines (e.g. De Wever, caretaker, King)...',
      frFooterSource: 'Source: RTBF Actu (FR)',
      frFooterLink: 'Open rtbf.be/en-continu',
      nlFooterSource: 'Source: VRT NWS (NL)',
      nlFooterLink: 'Open vrt.be/vrtnws',
      enFooterSource: 'Source: The Brussels Times (EN)',
      enFooterLink: 'Open brusselstimes.com',
      monarchyTitle: 'News — Belgian Monarchy',
      monarchyEnPill: 'Official EN',
      monarchyOfficialBadge: 'Official Communiqués · Art. 96',
      mobTabPalace: 'Palace',
      monarchyFooterLeft: 'Royal Palace of Brussels',
      monarchyFooterLink: 'Follow @MonarchieBe',
      footerBadge: 'Independent Civic Monitor',
      footerDescription:
        'Tracking Belgian federal governance, caretaker periods (affaires courantes / lopende zaken / laufende Geschäfte), and original-language reporting from RTBF, VRT NWS, and The Brussels Times.',
      snackSyncComplete: 'Live sync complete — RTBF, VRT NWS & Brussels Times updated',
      snackSyncCached: 'Showing recent cached feeds — live sources temporarily unreachable',
      statusLive: 'Live',
      statusCached: 'Cached',
      statusOffline: 'Snapshot',
      translateOrigLabel: (code) => `Original (${code})`,
      translateNotice: (from, to) => `Translated from ${from} → ${to} via DeepL · Original text remains authoritative`,
      translatePalaceNotice: (to) => `Translated from EN → ${to} · Official Royal Palace English text remains authoritative`,
      translatePendingNotice: (from) => `DeepL translation unavailable yet (add DEEPL_API_KEY in .env or GitHub Secrets) · Showing original ${from}`,
      translateResetBtn: 'Original',
      globalTranslateTitle: 'Other languages',
      globalTranslateDesc:
        'nogov.be is natively published in Belgium’s official languages (FR, NL, DE) and English. For other languages, open a full-page translation (via Google Translate):',
      globalTranslateGo: 'Translate full page',
      globalTranslateLocalNote:
        'Local preview detected — once nogov.be is published online, this translates the live page directly (opens nogov.be for now).',
      globalTranslateTip: 'Tip: Safari, Chrome, Edge & Firefox can also translate this page directly from your address bar.'
    },

    fr: {
      locale: 'fr-BE',
      headerTagline: 'Suivi de la gouvernance fédérale belge et des affaires courantes',
      liveSync: 'Mis à jour',
      syncPillTitle: 'Actualisation automatique ~toutes les 15 min · Cliquer pour vérifier',
      themeLight: 'Clair',
      themeDark: 'Sombre',
      statusCaretaker: 'SANS GOUVERNEMENT FÉDÉRAL DE PLEIN EXERCICE • AFFAIRES COURANTES',
      shareBtn: 'Partager',
      copyShare: 'Copier le lien',
      shareCopied: 'Statut en direct et lien copiés dans le presse-papiers',
      shareCopiedForApp: (app) => `Statut et lien copiés — collez dans ${app}`,
      sharePrompt: (days) =>
        `Le gouvernement fédéral belge est en affaires courantes depuis ${days} ${days === 1 ? 'jour' : 'jours'} (depuis le 12 déc. 2026 à 15h00 CET). Suivi en direct : ${CANONICAL_SHARE_URL}`,
      shareEmailSubject: (days) => `nogov.be — Jour ${days} d’affaires courantes en Belgique`,
      daySingular: 'JOUR',
      dayPlural: 'JOURS',
      sinceMandateEnd: 'en affaires courantes',
      heroTitle: ['Jours sans gouvernement fédéral belge', 'de plein exercice'],
      heroSubtitleCaretaker:
        'À la suite de l’acceptation par S.M. le Roi Philippe de la démission du Premier ministre Bart De Wever, le gouvernement fédéral belge gère les affaires courantes depuis le',
      timerElapsedLabel: 'Temps écoulé en affaires courantes',
      unitHours: 'Heures',
      unitMinutes: 'Minutes',
      unitSeconds: 'Secondes',
      referencePrefix: 'Affaires courantes depuis :',
      phaseCaretaker: 'Affaires courantes • Heure BE',
      summerTimeTag: 'Heure d’été',
      winterTimeTag: 'Heure d’hiver',
      benchmarksTitle: 'Périodes précédentes sans gouvernement fédéral de plein exercice',
      benchmarksSubtitle: 'Comparaison en direct avec les records belges de formation gouvernementale et d’affaires courantes',
      benchProgressPrefix: 'Progression vers le record :',
      bench1Title: '2010–2011 (Record mondial)',
      bench1Days: '541 jours',
      bench1Desc: 'Affaires courantes Leterme II jusqu’à Di Rupo I',
      bench2Title: '2019–2020 (652 j. avec aff. cour.)',
      bench2Days: '494 jours',
      bench2Desc: 'Michel II / Wilmès I & II jusqu’à De Croo',
      bench3Title: '2024–2025 (Coalition Arizona)',
      bench3Days: '236 jours',
      bench3Desc: 'Élections de juin 2024 jusqu’à De Wever I',
      briefingHeading: 'Note de situation — Affaires courantes fédérales et cadre constitutionnel',
      briefingDateBadge: 'Depuis le 12 déc. 2026 • 15:00 CET',
      briefingSubheading: 'Contexte constitutionnel et repères clés dans la langue choisie (FR)',
      briefingUpdatedPrefix: 'Mis à jour',
      briefingCollapse: 'Réduire',
      briefingExpand: 'Afficher',
      ms1Date: '24 – 30 déc. 2026',
      ms1Text:
        'Dans son discours de Noël, le Roi évoque un « échec collectif ». Vooruit rejette une nouvelle proposition de Bart De Wever tandis que l’hypothèse d’élections anticipées grandit.',
      ms2Date: '12 déc. 2026 • 15:00 CET',
      ms2Text:
        'Le Roi Philippe accepte la démission du gouvernement fédéral et le charge d’expédier les affaires courantes.',
      ms3Date: '6 nov. – 11 déc. 2026',
      ms3Text:
        'Les consultations au Palais royal et les négociations prolongées de la coalition Arizona ne lèvent pas les blocages fiscaux, sociaux et de soins de santé.',
      ms4Date: '2 nov. 2026',
      ms4Text:
        'Bart De Wever présente une première fois la démission du gouvernement sur l’impasse budgétaire de 10 milliards € ; le Roi Philippe la tient en suspens.',
      briefCard1Title: '1. Chute de la coalition & impasse des 10 milliards €',
      briefCard1Body:
        'La coalition Arizona (N-VA, MR, Les Engagés, Vooruit, CD&V) a chuté sur la trajectoire budgétaire pluriannuelle de 10 milliards € imposée par les règles européennes. Les tentatives de relance fin décembre restant bloquées, les partis hésitent entre nouvelle majorité et élections anticipées.',
      briefCard2Title: '2. Rôle du Palais & scénarios constitutionnels',
      briefCard2Body:
        'Après avoir accepté la démission le 12 décembre 2026 à 15h00, S.M. le Roi Philippe veille à la continuité de l’État (article 96). Les pistes incluent la désignation d’un informateur/formateur royal au sein de la Chambre actuelle ou une dissolution ouvrant la voie à un scrutin anticipé.',
      briefCard3Title: '3. Ce qu’impliquent les affaires courantes (Art. 96)',
      briefCard3Body:
        'En affaires courantes, les ministres démissionnaires assurent la gestion quotidienne, la continuité des services publics et les urgences européennes. Les nouvelles réformes structurelles et grands engagements (comme de nouveaux achats de défense) sont gelés ; le budget 2027 repose sur les douzièmes provisoires.',
      frColTitle: 'Actualités — Français (Fédéral)',
      nlColTitle: 'Actualités — Néerlandais (Fédéral)',
      enColTitle: 'Actualités — Anglais (Fédéral)',
      languageBadge: 'Langue originale',
      monarchyLanguageBadge: 'Anglais',
      monarchySourceLabel: '@MonarchieBe',
      strictFilterBadge: 'Filtre strict : Gouvernement fédéral & négociations',
      frFilterPlaceholder: 'Filtrer les titres français (ex. De Wever, budget, Roi)...',
      nlFilterPlaceholder: 'Filtrer les titres néerlandais (ex. De Wever, begroting, Koning)...',
      enFilterPlaceholder: 'Filtrer les titres anglais (ex. De Wever, caretaker, King)...',
      frFooterSource: 'Source : RTBF Actu (FR)',
      frFooterLink: 'Ouvrir rtbf.be/en-continu',
      nlFooterSource: 'Source : VRT NWS (NL)',
      nlFooterLink: 'Ouvrir vrt.be/vrtnws',
      enFooterSource: 'Source : The Brussels Times (EN)',
      enFooterLink: 'Ouvrir brusselstimes.com',
      monarchyTitle: 'Actualités — Monarchie belge',
      monarchyEnPill: 'Officiel EN',
      monarchyOfficialBadge: 'Communiqués officiels · Art. 96',
      mobTabPalace: 'Palais',
      monarchyFooterLeft: 'Palais Royal de Bruxelles',
      monarchyFooterLink: 'Suivre @MonarchieBe',
      footerBadge: 'Moniteur civique indépendant',
      footerDescription:
        'Suivi de la gouvernance fédérale belge, des affaires courantes et de l’actualité politique en langue originale sur RTBF, VRT NWS et The Brussels Times.',
      snackSyncComplete: 'Synchronisation terminée — Flux RTBF, VRT NWS et Brussels Times actualisés',
      snackSyncCached: 'Affichage du cache récent — sources momentanément indisponibles',
      statusLive: 'Direct',
      statusCached: 'Cache',
      statusOffline: 'Aperçu',
      translateOrigLabel: (code) => `Original (${code})`,
      translateNotice: (from, to) => `Traduit de ${from} → ${to} via DeepL · Le texte original fait foi`,
      translatePalaceNotice: (to) => `Traduit de EN → ${to} · Le texte officiel en anglais du Palais fait foi`,
      translatePendingNotice: (from) => `Traduction DeepL non encore active (ajoutez DEEPL_API_KEY dans .env ou GitHub Secrets) · Affichage original (${from})`,
      translateResetBtn: 'Original',
      globalTranslateTitle: 'Autres langues',
      globalTranslateDesc:
        'nogov.be est publié nativement dans les langues officielles de la Belgique (FR, NL, DE) et en anglais. Pour d’autres langues, ouvrez une traduction complète (via Google Traduction) :',
      globalTranslateGo: 'Traduire toute la page',
      globalTranslateLocalNote:
        'Aperçu local détecté — une fois en ligne, ce bouton traduira directement le site publié (ouvre nogov.be pour l’instant).',
      globalTranslateTip: 'Astuce : Safari, Chrome, Edge et Firefox peuvent aussi traduire cette page depuis la barre d’adresse.'
    },

    nl: {
      locale: 'nl-BE',
      headerTagline: 'Opvolging van de Belgische federale regering en lopende zaken',
      liveSync: 'Bijgewerkt',
      syncPillTitle: 'Automatische verversing ~elke 15 min · Klik om nu te controleren',
      themeLight: 'Licht',
      themeDark: 'Donker',
      statusCaretaker: 'ZONDER VOLWAARDIGE FEDERALE REGERING • LOPENDE ZAKEN',
      shareBtn: 'Delen',
      copyShare: 'Link kopiëren',
      shareCopied: 'Live status en link gekopieerd naar klembord',
      shareCopiedForApp: (app) => `Status en link gekopieerd — plak in ${app}`,
      sharePrompt: (days) =>
        `De Belgische federale regering is al ${days} ${days === 1 ? 'dag' : 'dagen'} in lopende zaken (sinds 12 dec 2026 om 15:00 CET). Live teller: ${CANONICAL_SHARE_URL}`,
      shareEmailSubject: (days) => `nogov.be — Dag ${days} van de Belgische regering in lopende zaken`,
      daySingular: 'DAG',
      dayPlural: 'DAGEN',
      sinceMandateEnd: 'in lopende zaken',
      heroTitle: ['Dagen zonder volwaardige', 'Belgische federale regering'],
      heroSubtitleCaretaker:
        'Na de aanvaarding door koning Filip van het ontslag van premier Bart De Wever bestuurt de Belgische federale regering in lopende zaken sinds',
      timerElapsedLabel: 'Verstreken tijd in lopende zaken',
      unitHours: 'Uren',
      unitMinutes: 'Minuten',
      unitSeconds: 'Seconden',
      referencePrefix: 'Lopende zaken sinds:',
      phaseCaretaker: 'Lopende zaken • BE-tijd',
      summerTimeTag: 'Zomertijd',
      winterTimeTag: 'Wintertijd',
      benchmarksTitle: 'Eerdere periodes zonder volwaardige federale regering',
      benchmarksSubtitle: 'Live vergelijking met moderne Belgische regeringsvormingen en periodes in lopende zaken',
      benchProgressPrefix: 'Voortgang richting record:',
      bench1Title: '2010–2011 (Wereldrecord)',
      bench1Days: '541 dagen',
      bench1Desc: 'Lopende zaken Leterme II tot Di Rupo I',
      bench2Title: '2019–2020 (652d incl. lop. zaken)',
      bench2Days: '494 dagen',
      bench2Desc: 'Michel II / Wilmès I & II tot De Croo',
      bench3Title: '2024–2025 (Arizona-coalitie)',
      bench3Days: '236 dagen',
      bench3Desc: 'Verkiezingen juni 2024 tot De Wever I',
      briefingHeading: 'Situatieschets — Federale lopende zaken & grondwettelijk kader',
      briefingDateBadge: 'Sinds 12 dec 2026 • 15:00 CET',
      briefingSubheading: 'Grondwettelijke context en mijlpalen in de gekozen interfacetaal (NL)',
      briefingUpdatedPrefix: 'Bijgewerkt',
      briefingCollapse: 'Inklappen',
      briefingExpand: 'Uitklappen',
      ms1Date: '24 – 30 dec 2026',
      ms1Text:
        'In zijn kersttoespraak noemt de Koning de val een “collectief falen”. Vooruit wijst een nieuw voorstel van De Wever af terwijl het debat over vervroegde verkiezingen aanzwelt.',
      ms2Date: '12 dec 2026 • 15:00 CET',
      ms2Text:
        'Koning Filip aanvaardt het ontslag van de federale regering en belast haar met het afhandelen van de lopende zaken.',
      ms3Date: '6 nov – 11 dec 2026',
      ms3Text:
        'Consultaties op het Paleis en verlengde onderhandelingen binnen de vijf Arizona-partijen slagen er niet in de knopen over fiscaliteit, zorg en index te ontwarren.',
      ms4Date: '2 nov 2026',
      ms4Text:
        'Premier Bart De Wever biedt een eerste keer het ontslag aan na de begrotingsimpasse van 10 miljard €; koning Filip houdt zijn beslissing in beraad.',
      briefCard1Title: '1. Val van de coalitie & begrotingsimpasse (€10 mld)',
      briefCard1Body:
        'De vijfpartijencoalitie Arizona (N-VA, MR, Les Engagés, Vooruit, CD&V) viel over de meerjarenbegroting van 10 miljard euro in het kader van de Europese begrotingsregels. Nu pogingen tot doorstart vastzitten, blijft de Kamer verdeeld tussen een nieuwe meerderheid en vervroegde verkiezingen.',
      briefCard2Title: '2. Koninklijke rol & grondwettelijke pistes',
      briefCard2Body:
        'Sinds de aanvaarding van het ontslag op 12 december 2026 om 15:00 uur waakt koning Filip over de continuïteit van het bestuur (artikel 96). Mogelijke pistes zijn de aanstelling van een koninklijke informateur/formateur of een ontbinding van de Kamer met nieuwe verkiezingen.',
      briefCard3Title: '3. Wat betekenen lopende zaken? (Art. 96)',
      briefCard3Body:
        'In lopende zaken verzekeren ontslagnemende ministers het dagelijks bestuur, openbare diensten en dringende Europese verplichtingen. Nieuwe structurele wetgeving en grote miljardenbeslissingen (zoals extra defensie-aankopen) liggen stil, en 2027 draait op voorlopige twaalfden.',
      frColTitle: 'Nieuws — Frans (Federaal)',
      nlColTitle: 'Nieuws — Nederlands (Federaal)',
      enColTitle: 'Nieuws — Engels (Federaal)',
      languageBadge: 'Originele taal',
      monarchyLanguageBadge: 'Engels',
      monarchySourceLabel: '@MonarchieBe',
      strictFilterBadge: 'Strikte filter: Federale regering & onderhandelingen',
      frFilterPlaceholder: 'Filter Franse koppen (bv. De Wever, begroting, Koning)...',
      nlFilterPlaceholder: 'Filter Nederlandse koppen (bv. De Wever, begroting, Koning)...',
      enFilterPlaceholder: 'Filter Engelse koppen (bv. De Wever, caretaker, King)...',
      frFooterSource: 'Bron: RTBF Actu (FR)',
      frFooterLink: 'Open rtbf.be/en-continu',
      nlFooterSource: 'Bron: VRT NWS (NL)',
      nlFooterLink: 'Open vrt.be/vrtnws',
      enFooterSource: 'Bron: The Brussels Times (EN)',
      enFooterLink: 'Open brusselstimes.com',
      monarchyTitle: 'Nieuws — Belgische Monarchie',
      monarchyEnPill: 'Officieel EN',
      monarchyOfficialBadge: 'Officiële communiqués · Art. 96',
      mobTabPalace: 'Paleis',
      monarchyFooterLeft: 'Koninklijk Paleis te Brussel',
      monarchyFooterLink: 'Volg @MonarchieBe',
      footerBadge: 'Onafhankelijke burgermonitor',
      footerDescription:
        'Opvolging van het Belgische federale bestuur, lopende zaken en berichtgeving in de originele taal van RTBF, VRT NWS en The Brussels Times.',
      snackSyncComplete: 'Live synchronisatie voltooid — RTBF, VRT NWS & Brussels Times bijgewerkt',
      snackSyncCached: 'Recente gecachte berichten getoond — bronnen tijdelijk onbereikbaar',
      statusLive: 'Live',
      statusCached: 'Cache',
      statusOffline: 'Snapshot',
      translateOrigLabel: (code) => `Origineel (${code})`,
      translateNotice: (from, to) => `Vertaald van ${from} → ${to} via DeepL · Originele tekst blijft maatgevend`,
      translatePalaceNotice: (to) => `Vertaald van EN → ${to} · Officiële Engelse Paleistekst blijft maatgevend`,
      translatePendingNotice: (from) => `DeepL-vertaling nog niet actief (voeg DEEPL_API_KEY toe in .env of GitHub Secrets) · Origineel (${from}) getoond`,
      translateResetBtn: 'Origineel',
      globalTranslateTitle: 'Andere talen',
      globalTranslateDesc:
        'nogov.be verschijnt standaard in de officiële Belgische talen (FR, NL, DE) en het Engels. Voor andere talen opent u een volledige paginavertaling (via Google Translate):',
      globalTranslateGo: 'Volledige pagina vertalen',
      globalTranslateLocalNote:
        'Lokale voorvertoning gedetecteerd — zodra de site online staat, vertaalt deze knop rechtstreeks de live pagina (opent voorlopig nogov.be).',
      globalTranslateTip: 'Tip: Safari, Chrome, Edge en Firefox kunnen deze pagina ook rechtstreeks via de adresbalk vertalen.'
    },

    de: {
      locale: 'de-BE',
      headerTagline: 'Überwachung der belgischen Föderalregierung & laufenden Geschäfte',
      liveSync: 'Aktualisiert',
      syncPillTitle: 'Automatische Aktualisierung ~alle 15 Min. · Klicken zum Prüfen',
      themeLight: 'Hell',
      themeDark: 'Dunkel',
      statusCaretaker: 'OHNE VOLL HANDLUNGSFÄHIGE FÖDERALREGIERUNG • LAUFENDE GESCHÄFTE',
      shareBtn: 'Teilen',
      copyShare: 'Link kopieren',
      shareCopied: 'Live-Status und Link in die Zwischenablage kopiert',
      shareCopiedForApp: (app) => `Status & Link kopiert — in ${app} einfügen`,
      sharePrompt: (days) =>
        `Die belgische Föderalregierung führt seit ${days} ${days === 1 ? 'Tag' : 'Tagen'} die laufenden Geschäfte (seit 12. Dez. 2026, 15:00 MEZ). Live-Tracker: ${CANONICAL_SHARE_URL}`,
      shareEmailSubject: (days) => `nogov.be — Tag ${days} der laufenden Geschäfte in Belgien`,
      daySingular: 'TAG',
      dayPlural: 'TAGE',
      sinceMandateEnd: 'in laufenden Geschäften',
      heroTitle: ['Tage ohne voll handlungsfähige', 'belgische Föderalregierung'],
      heroSubtitleCaretaker:
        'Nachdem König Philippe das Rücktrittsgesuch von Premierminister Bart De Wever angenommen hat, führt die belgische Föderalregierung die laufenden Geschäfte seit dem',
      timerElapsedLabel: 'Verstrichene Zeit in laufenden Geschäften',
      unitHours: 'Stunden',
      unitMinutes: 'Minuten',
      unitSeconds: 'Sekunden',
      referencePrefix: 'Laufende Geschäfte seit:',
      phaseCaretaker: 'Laufende Geschäfte • BE-Zeit',
      summerTimeTag: 'Sommerzeit',
      winterTimeTag: 'Normalzeit',
      benchmarksTitle: 'Frühere Phasen ohne voll handlungsfähige Föderalregierung',
      benchmarksSubtitle: 'Live-Vergleich mit früheren belgischen Regierungsbildungen und Phasen laufender Geschäfte',
      benchProgressPrefix: 'Fortschritt zum Rekord:',
      bench1Title: '2010–2011 (Weltrekord)',
      bench1Days: '541 Tage',
      bench1Desc: 'Laufende Geschäfte Leterme II bis Di Rupo I',
      bench2Title: '2019–2020 (652 T. inkl. lfd. Gesch.)',
      bench2Days: '494 Tage',
      bench2Desc: 'Michel II / Wilmès I & II bis De Croo',
      bench3Title: '2024–2025 (Arizona-Koalition)',
      bench3Days: '236 Tage',
      bench3Desc: 'Wahlen Juni 2024 bis De Wever I',
      briefingHeading: 'Lagebericht — Laufende Geschäfte & verfassungsrechtlicher Rahmen',
      briefingDateBadge: 'Seit 12. Dez. 2026 • 15:00 MEZ',
      briefingSubheading: 'Verfassungsrechtlicher Kontext und Meilensteine in Ihrer gewählten Sprache (DE)',
      briefingUpdatedPrefix: 'Aktualisiert',
      briefingCollapse: 'Einklappen',
      briefingExpand: 'Ausklappen',
      ms1Date: '24. – 30. Dez. 2026',
      ms1Text:
        'In seiner Weihnachtsansprache bezeichnet der König die Krise als „kollektives Versagen“. Vooruit lehnt Ende Dezember einen neuen Vorschlag De Wevers ab; Rufe nach Neuwahlen werden lauter.',
      ms2Date: '12. Dez. 2026 • 15:00 MEZ',
      ms2Text:
        'König Philippe nimmt den Rücktritt der Föderalregierung an und betraut sie mit der Führung der laufenden Geschäfte.',
      ms3Date: '6. Nov. – 11. Dez. 2026',
      ms3Text:
        'Konsultationen im Palast und verlängerte Verhandlungen der fünf Arizona-Parteien lösen die Blockaden bei Steuern, Gesundheit und Indexierung nicht.',
      ms4Date: '2. Nov. 2026',
      ms4Text:
        'Premierminister Bart De Wever bietet im Streit um die 10-Mrd.-€-Haushaltskonsolidierung erstmals seinen Rücktritt an; König Philippe hält die Entscheidung offen.',
      briefCard1Title: '1. Koalitionsbruch & 10-Mrd.-€-Blockade',
      briefCard1Body:
        'Die Arizona-Koalition (N-VA, MR, Les Engagés, Vooruit, CD&V) scheiterte an der mehrjährigen 10-Milliarden-€-Konsolidierung gemäß den EU-Fiskalregeln. Da ein Neustart Ende Dezember blockiert blieb, stehen eine neue Mehrheit oder vorgezogene Wahlen im Raum.',
      briefCard2Title: '2. Rolle des Königs & Verfassungsoptionen',
      briefCard2Body:
        'Nach der Annahme des Rücktritts am 12. Dezember 2026 um 15:00 Uhr MEZ wahrt König Philippe die staatliche Kontinuität (Artikel 96). Mögliche Schritte sind die Ernennung eines königlichen Informateurs/Formateurs oder eine Parlamentsauflösung mit Neuwahlen.',
      briefCard3Title: '3. Bedeutung der laufenden Geschäfte (Art. 96)',
      briefCard3Body:
        'In den laufenden Geschäften führen die geschäftsführenden Minister die Tagesverwaltung, öffentliche Dienste und dringende EU-Pflichten fort. Neue Strukturgesetze und Großprojekte (etwa Verteidigungsbeschaffungen) ruhen; 2027 wird über monatliche vorläufige Zwölftel finanziert.',
      frColTitle: 'Nachrichten — Französisch',
      nlColTitle: 'Nachrichten — Niederländisch',
      enColTitle: 'Nachrichten — Englisch',
      languageBadge: 'Originalsprache',
      monarchyLanguageBadge: 'Englisch',
      monarchySourceLabel: '@MonarchieBe',
      strictFilterBadge: 'Strikter Filter: Föderalregierung & Verhandlungen',
      frFilterPlaceholder: 'Französische Schlagzeilen filtern (z. B. De Wever, budget, Roi)...',
      nlFilterPlaceholder: 'Niederländische Schlagzeilen filtern (z. B. De Wever, begroting, Koning)...',
      enFilterPlaceholder: 'Englische Schlagzeilen filtern (z. B. De Wever, caretaker, King)...',
      frFooterSource: 'Quelle: RTBF Actu (FR)',
      frFooterLink: 'rtbf.be/en-continu öffnen',
      nlFooterSource: 'Quelle: VRT NWS (NL)',
      nlFooterLink: 'vrt.be/vrtnws öffnen',
      enFooterSource: 'Quelle: The Brussels Times (EN)',
      enFooterLink: 'brusselstimes.com öffnen',
      monarchyTitle: 'Nachrichten — Monarchie',
      monarchyEnPill: 'Offiziell EN',
      monarchyOfficialBadge: 'Offizielle Mitteilungen · Art. 96',
      mobTabPalace: 'Palast',
      monarchyFooterLeft: 'Königlicher Palast zu Brüssel',
      monarchyFooterLink: '@MonarchieBe folgen',
      footerBadge: 'Unabhängiger Bürgermonitor',
      footerDescription:
        'Beobachtung der belgischen Föderalregierung, der laufenden Geschäfte und Nachrichten in der Originalsprache von RTBF, VRT NWS und The Brussels Times.',
      snackSyncComplete: 'Live-Synchronisierung abgeschlossen — RTBF, VRT NWS & Brussels Times aktualisiert',
      snackSyncCached: 'Zwischengespeicherte Live-Feeds angezeigt — Quellen kurzzeitig nicht erreichbar',
      statusLive: 'Live',
      statusCached: 'Cache',
      statusOffline: 'Snapshot',
      translateOrigLabel: (code) => `Original (${code})`,
      translateNotice: (from, to) => `Übersetzt von ${from} → ${to} via DeepL · Originaltext bleibt maßgeblich`,
      translatePalaceNotice: (to) => `Übersetzt von EN → ${to} · Offizieller englischer Palasttext bleibt maßgeblich`,
      translatePendingNotice: (from) => `DeepL-Übersetzung noch nicht aktiv (DEEPL_API_KEY in .env oder GitHub Secrets setzen) · Original (${from}) angezeigt`,
      translateResetBtn: 'Original',
      globalTranslateTitle: 'Weitere Sprachen',
      globalTranslateDesc:
        'nogov.be erscheint nativ in den belgischen Amtssprachen (FR, NL, DE) sowie auf Englisch. Für weitere Sprachen können Sie eine vollständige Seitenübersetzung öffnen (über Google Übersetzer):',
      globalTranslateGo: 'Ganze Seite übersetzen',
      globalTranslateLocalNote:
        'Lokale Vorschau erkannt — sobald die Seite online ist, wird die Live-Seite direkt übersetzt (öffnet derzeit nogov.be).',
      globalTranslateTip: 'Tipp: Safari, Chrome, Edge und Firefox können diese Seite auch direkt über die Adressleiste übersetzen.'
    }
  };

  /* ------------------------------------------------------------------------
     4. OFFLINE SNAPSHOT FALLBACKS (DEC 2026) — ONLY USED IF LIVE & CACHE FAIL
     ------------------------------------------------------------------------ */
  const OFFLINE_FR_SNAPSHOT = [
    {
      id: 'fr-snap-1',
      title: 'Vooruit rejette la nouvelle proposition de budget de Bart De Wever et la juge déséquilibrée',
      summary: 'Les négociations de fin d’année restent dans l’impasse alors que le gouvernement fédéral expédie les affaires courantes depuis le 12 décembre.',
      category: 'Budget 2027',
      timestamp: '2026-12-29T12:11:00+01:00',
      url: 'https://www.rtbf.be/en-continu',
      source: 'RTBF Actu'
    },
    {
      id: 'fr-snap-2',
      title: 'Chute du gouvernement : Bart De Wever soumet une nouvelle proposition à Vooruit',
      summary: 'Le Premier ministre démissionnaire tente de relancer le dialogue au sein de l’ancienne coalition Arizona.',
      category: 'Coalition Arizona',
      timestamp: '2026-12-28T21:42:00+01:00',
      url: 'https://www.rtbf.be/en-continu',
      source: 'RTBF Actu'
    },
    {
      id: 'fr-snap-3',
      title: '« Cet échec collectif aurait pu être évité » : dans son discours de Noël, le Roi ne ménage pas les partis',
      summary: 'S.M. le Roi Philippe appelle les responsables politiques à dépasser les intérêts partisans pour sortir de l’impasse fédérale.',
      category: 'Palais Royal',
      timestamp: '2026-12-24T13:00:00+01:00',
      url: 'https://www.rtbf.be/en-continu',
      source: 'RTBF Actu'
    },
    {
      id: 'fr-snap-4',
      title: 'Affaires courantes : le contrat de gestion de bpost prolongé en 2027',
      summary: 'Le gouvernement démissionnaire assure la continuité des services publics essentiels dans le cadre strict de l’article 96.',
      category: 'Affaires courantes',
      timestamp: '2026-12-23T21:27:00+01:00',
      url: 'https://www.rtbf.be/en-continu',
      source: 'RTBF Actu'
    },
    {
      id: 'fr-snap-5',
      title: 'Chute du gouvernement fédéral : le MR privilégie toujours la relance de l’Arizona',
      summary: 'Les partis de l’ancienne majorité restent divisés entre une nouvelle tentative de compromis et des élections anticipées.',
      category: 'Coalition Arizona',
      timestamp: '2026-12-23T08:35:00+01:00',
      url: 'https://www.rtbf.be/en-continu',
      source: 'RTBF Actu'
    }
  ];

  const OFFLINE_NL_SNAPSHOT = [
    {
      id: 'nl-snap-1',
      title: 'Doorstart van Arizona of vervroegde verkiezingen? "We gaan naar verkiezingen, de vraag is alleen wanneer"',
      summary: 'Na de afwijzing van het nieuwste begrotingsvoorstel groeit de twijfel of een doorstart binnen de huidige Kamer nog haalbaar is.',
      category: 'Verkiezingen',
      timestamp: '2026-12-30T14:48:00+01:00',
      url: 'https://www.vrt.be/vrtnws/nl/rubrieken/binnenland/politiek/',
      source: 'VRT NWS'
    },
    {
      id: 'nl-snap-2',
      title: 'Vooruit wijst nieuw begrotingsvoorstel De Wever af: "Licht in Wetstraat 16 is stilaan aan het doven"',
      summary: 'De federale regering blijft in lopende zaken nadat het voorstel van ontslagnemend premier Bart De Wever op een njet botste.',
      category: 'Begroting 2027',
      timestamp: '2026-12-29T10:12:00+01:00',
      url: 'https://www.vrt.be/vrtnws/nl/rubrieken/binnenland/politiek/',
      source: 'VRT NWS'
    },
    {
      id: 'nl-snap-3',
      title: 'Koning Filip hard voor politieke stilstand in kersttoespraak',
      summary: 'In zijn kersttoespraak noemt koning Filip de val van de regering een collectief falen en roept hij op tot verantwoordelijkheid.',
      category: 'Koninklijk Paleis',
      timestamp: '2026-12-24T13:05:00+01:00',
      url: 'https://www.vrt.be/vrtnws/nl/rubrieken/binnenland/politiek/',
      source: 'VRT NWS'
    },
    {
      id: 'nl-snap-4',
      title: 'Vervroegde verkiezingen lijken dichterbij, maar wanneer kunnen die dan plaatsvinden?',
      summary: 'Grondwetspecialisten lichten de procedure en kalender toe indien de Kamer kiest voor een ontbinding en nieuwe stembusgang.',
      category: 'Verkiezingen',
      timestamp: '2026-12-20T09:00:00+01:00',
      url: 'https://www.vrt.be/vrtnws/nl/rubrieken/binnenland/politiek/',
      source: 'VRT NWS'
    },
    {
      id: 'nl-snap-5',
      title: 'Vooruit en CD&V weigeren in lopende zaken groen licht voor aankoop 11 extra F-35’s',
      summary: 'Grote defensiebeslissingen worden geblokkeerd nu het kabinet-De Wever enkel nog lopende zaken afhandelt.',
      category: 'Lopende zaken',
      timestamp: '2026-12-17T09:00:00+01:00',
      url: 'https://www.vrt.be/vrtnws/nl/rubrieken/binnenland/politiek/',
      source: 'VRT NWS'
    }
  ];

  const OFFLINE_EN_SNAPSHOT = [
    {
      id: 'en-snap-1',
      title: 'Vooruit rejects De Wever’s latest budget proposal aimed at reviving coalition',
      summary: 'Coalition talks remain stalled as Belgium continues under caretaker governance following the 12 December resignation.',
      category: 'Coalition Talks',
      timestamp: '2026-12-29T12:55:00+01:00',
      url: 'https://www.brusselstimes.com/belgium/politics',
      source: 'The Brussels Times'
    },
    {
      id: 'en-snap-2',
      title: 'Belgian King calls government fall ‘collective failure’ in Christmas speech',
      summary: 'HM King Philippe urged Belgian political parties to overcome rivalries and restore a full-powers federal government.',
      category: 'Royal Palace',
      timestamp: '2026-12-24T15:53:00+01:00',
      url: 'https://www.brusselstimes.com/belgium/politics',
      source: 'The Brussels Times'
    },
    {
      id: 'en-snap-3',
      title: 'Francophone parties reject De Wever’s path to Belgian elections',
      summary: 'Disagreements persist across language lines over whether to pursue a coalition reshuffle or dissolve parliament.',
      category: 'Elections',
      timestamp: '2026-12-23T13:29:00+01:00',
      url: 'https://www.brusselstimes.com/belgium/politics',
      source: 'The Brussels Times'
    },
    {
      id: 'en-snap-4',
      title: 'Buying new F-35s deemed inappropriate for caretaker government',
      summary: 'Coalition partners block major new defense commitments while the federal cabinet operates under caretaker rules.',
      category: 'Caretaker Gov',
      timestamp: '2026-12-21T09:00:00+01:00',
      url: 'https://www.brusselstimes.com/belgium/politics',
      source: 'The Brussels Times'
    },
    {
      id: 'en-snap-5',
      title: 'Government experts meet to explore constitutional timeline for early elections',
      summary: 'Constitutional specialists review parliamentary procedures should efforts to revive a federal majority fail.',
      category: 'Elections',
      timestamp: '2026-12-20T19:26:00+01:00',
      url: 'https://www.brusselstimes.com/belgium/politics',
      source: 'The Brussels Times'
    }
  ];

  const OFFICIAL_PALACE_MILESTONES = [
    {
      id: 'palace-2026-12-24',
      tag: 'Christmas Address',
      title: 'Traditional Christmas & New Year’s Address',
      text: 'In his Christmas address broadcast from the Royal Palace of Brussels, HM King Philippe referred to the federal political impasse as a “collective failure” and urged party leaders to put the general interest above partisan divides.',
      timestamp: '2026-12-24T13:00:00+01:00',
      url: 'https://www.monarchie.be/en/monarchy/speeches',
      source: '@MonarchieBe • monarchie.be',
      isOfficialMilestone: true
    },
    {
      id: 'palace-2026-12-12',
      tag: 'Resignation Accepted',
      title: 'Audience with Prime Minister Bart De Wever — Caretaker Mandate',
      text: 'On Saturday 12 December 2026 at 15:00 CET, His Majesty the King accepted the resignation of Prime Minister Bart De Wever’s Federal Government and charged it with handling current affairs (affaires courantes / lopende zaken / laufende Geschäfte).',
      timestamp: '2026-12-12T15:00:00+01:00',
      url: 'https://x.com/MonarchieBe',
      source: '@MonarchieBe • Royal Palace',
      isOfficialMilestone: true
    },
    {
      id: 'palace-2026-11-16',
      tag: 'Royal Audience',
      title: 'King grants additional time for federal budget negotiations',
      text: 'Following Prime Minister Bart De Wever’s report at the Royal Palace of Brussels, HM the King maintained his decision on the government’s resignation in abeyance and granted additional time for a budget agreement.',
      timestamp: '2026-11-16T18:00:00+01:00',
      url: 'https://x.com/MonarchieBe',
      source: '@MonarchieBe • Royal Palace',
      isOfficialMilestone: true
    },
    {
      id: 'palace-2026-11-06',
      tag: 'Royal Consultations',
      title: 'Resignation held in abeyance pending coalition consultations',
      text: 'After bilateral consultations with the coalition party presidents at the Royal Palace of Brussels, HM the King kept his decision on the resignation offer in abeyance.',
      timestamp: '2026-11-06T19:00:00+01:00',
      url: 'https://x.com/MonarchieBe',
      source: '@MonarchieBe • Royal Palace',
      isOfficialMilestone: true
    },
    {
      id: 'palace-2026-11-02',
      tag: 'Official Communiqué',
      title: 'Prime Minister tenders initial resignation of the Federal Government',
      text: 'Prime Minister Bart De Wever was received in audience by HM the King at the Royal Palace of Brussels and tendered the resignation of the Federal Government. The King reserved his decision.',
      timestamp: '2026-11-02T15:35:00+01:00',
      url: 'https://x.com/MonarchieBe',
      source: '@MonarchieBe • Royal Palace',
      isOfficialMilestone: true
    }
  ];

  /* ------------------------------------------------------------------------
     5. STRICT TOPICAL FILTER
     ------------------------------------------------------------------------ */
  const OFF_TOPIC_BLOCKLIST_REGEX =
    /(estonie|estonia|estland|tallinn|manneken[\s-]?pis|football|voetbal|diables rouges|rode duivels|jupiler pro league|anderlecht|club brugge|union saint-gilloise|standard de liège|champions league|red flames|cyclisme|wielrennen|grand prix|formule 1|météo|weerbericht|carnaval|festival|concert|cinéma|faits divers|accident de la route|verkeersongeval|grand cactus|tarmac comedy|musiq3|verdi|traviata|chanson des restos|marco borsato|oudejaarsduik|schroevendraaier|strandcabines|visveiling|voedselbank|oplichting|800\.000 euro|beerschot|hauttekeete|inbreker|herstal|vrede op aarde|quinoa|rats à bruxelles|ratten met slimme|stad oostende|gemeenteraad|conseil communal|bourgmestre|burgemeester)/i;

  const STRICT_CORE_FEDERAL_REGEX =
    /(gouvernement fédéral|gouvernement de wever|regering-de wever|federale regering|affaires courantes|lopende zaken|laufende geschäfte|démission du gouvernement|chute du gouvernement|val van de regering|ontslag van de regering|crise gouvernementale|regeringscrisis|crise politique|impasse politique|politieke crisis|politieke stilstand|crise budgétaire|begrotingscrisis|formation fédérale|regeringsvorming|formateur|informateur|démineur|koninklijk paleis|palais royal|roi philippe|koning filip|discours de noël.*roi|kersttoespraak|article 96|artikel 96|douzièmes provisoires|voorlopige twaalfden|wetstraat 16|rue de la loi 16|kernkabinet|kern fédéral|conseil des ministres|ministerraad|coalition arizona|arizona-coalitie|doorstart van arizona|arizona-regering|accord de gouvernement|regeerakkoord|conclave budgétaire|begrotingsconclaaf|élections anticipées|vervroegde verkiezingen|begrotingsvoorstel|proposition de budget|begrotingsonderhandelingen|de wever ii)/i;

  const FEDERAL_ACTOR_REGEX =
    /(bart de wever|de wever|jan jambon|georges-louis bouchez|bouchez|conner rousseau|maxime prévôt|maxime prevot|sammy mahdi|frank vandenbroucke|david clarinval|vincent van peteghem|theo francken|\bn-va\b|\bvooruit\b|les engagés|\bcd&v\b|\barizona\b|\bopen vld\b|\bgroen\b|\becolo\b|\bptb\b|\bpvda\b)/i;

  const FEDERAL_CRISIS_CONTEXT_REGEX =
    /(budget|begroting|\bkern\b|négociations|onderhandelingen|palais|paleis|\broi\b|\bkoning\b|coalition|coalitie|crise|crisis|démission|ontslag|sanering|économies|besparingen|\btva\b|\bbtw\b|plus-values|meerwaardebelasting|gouvernement|regering|chambre|kamer|parlement|élections|verkiezingen|proposition|voorstel|chute|val\b|wetstraat|rue de la loi|f-35|bpost|pensioen|werkloosheid|chômage|staatshervorming|grondwet|constitution)/i;

  function passesStrictFederalGovFilter(article) {
    const title = (article.title || '').trim();
    if (title.length < 22) return false;
    const combinedText = `${title} ${article.summary || ''}`.trim();
    if (OFF_TOPIC_BLOCKLIST_REGEX.test(combinedText)) return false;
    if (STRICT_CORE_FEDERAL_REGEX.test(combinedText)) return true;
    return FEDERAL_ACTOR_REGEX.test(combinedText) && FEDERAL_CRISIS_CONTEXT_REGEX.test(combinedText);
  }

  /* ------------------------------------------------------------------------
     6. THEME & QUADRILINGUAL UI CONTROLLERS
     ------------------------------------------------------------------------ */
  function setText(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str || '';
    return div.innerHTML;
  }

  function applyUiLanguage() {
    const t = UI_TRANSLATIONS[state.uiLang] || UI_TRANSLATIONS.en;
    document.documentElement.setAttribute('lang', state.uiLang);
    localStorage.setItem(STORAGE_KEYS.lang, state.uiLang);

    document.querySelectorAll('.lang-btn').forEach((btn) => {
      const isActive = btn.getAttribute('data-lang-choice') === state.uiLang;
      if (isActive) {
        btn.style.backgroundColor = 'var(--md-sys-color-primary)';
        btn.style.color = 'var(--md-sys-color-on-primary)';
        btn.setAttribute('aria-pressed', 'true');
      } else {
        btn.style.backgroundColor = 'transparent';
        btn.style.color = 'var(--md-sys-color-on-surface-variant)';
        btn.setAttribute('aria-pressed', 'false');
      }
    });

    setText('headerTagline', t.headerTagline);
    setText('liveSyncLabel', t.liveSync);
    const syncPillEl = document.getElementById('syncPill');
    if (syncPillEl && t.syncPillTitle) syncPillEl.title = t.syncPillTitle;

    setText('shareBtnLabel', t.shareBtn);
    setText('copyShareLabel', t.copyShare);
    const heroHeadingEl = document.getElementById('hero-counter-heading');
    if (heroHeadingEl) {
      if (Array.isArray(t.heroTitle) && t.heroTitle.length >= 2) {
        heroHeadingEl.innerHTML = `${escapeHtml(t.heroTitle[0])}<br /><span class="hero-title-line2">${escapeHtml(t.heroTitle[1])}</span>`;
      } else {
        heroHeadingEl.textContent = String(t.heroTitle || '');
      }
    }
    setText('heroSubtitlePrefix', t.heroSubtitleCaretaker);
    setText('timerModeText', t.timerElapsedLabel);
    setText('unitHoursLabel', t.unitHours);
    setText('unitMinutesLabel', t.unitMinutes);
    setText('referencePrefixLabel', t.referencePrefix);
    setText('phaseBadgeText', t.phaseCaretaker);

    setText('benchmarksTitle', t.benchmarksTitle);
    setText('benchmarksSubtitle', t.benchmarksSubtitle);
    setText('bench1ProgressPrefix', t.benchProgressPrefix);
    setText('bench2ProgressPrefix', t.benchProgressPrefix);
    setText('bench3ProgressPrefix', t.benchProgressPrefix);
    setText('bench1Title', t.bench1Title);
    setText('bench1Days', t.bench1Days);
    setText('bench1Desc', t.bench1Desc);
    setText('bench2Title', t.bench2Title);
    setText('bench2Days', t.bench2Days);
    setText('bench2Desc', t.bench2Desc);
    setText('bench3Title', t.bench3Title);
    setText('bench3Days', t.bench3Days);
    setText('bench3Desc', t.bench3Desc);

    setText('briefing-section-heading', t.briefingHeading);
    setText('briefingDateBadge', t.briefingDateBadge);
    const briefingBody = document.getElementById('briefingBody');
    const isBriefingHidden = briefingBody && briefingBody.classList.contains('hidden');
    setText('briefingToggleText', isBriefingHidden ? t.briefingExpand : t.briefingCollapse);

    renderBriefingSection();

    setText('fr-col-heading', t.frColTitle);
    const frInput = document.getElementById('frFilterInput');
    if (frInput) frInput.placeholder = t.frFilterPlaceholder;
    setText('frFooterSource', t.frFooterSource);
    setText('frFooterLinkText', t.frFooterLink);

    setText('nl-col-heading', t.nlColTitle);
    const nlInput = document.getElementById('nlFilterInput');
    if (nlInput) nlInput.placeholder = t.nlFilterPlaceholder;
    setText('nlFooterSource', t.nlFooterSource);
    setText('nlFooterLinkText', t.nlFooterLink);

    setText('en-col-heading', t.enColTitle);
    const enInput = document.getElementById('enFilterInput');
    if (enInput) enInput.placeholder = t.enFilterPlaceholder;
    setText('enFooterSource', t.enFooterSource);
    setText('enFooterLinkText', t.enFooterLink);

    setText('monarchy-heading', t.monarchyTitle);
    setText('monarchySourceLabel', t.monarchySourceLabel);
    setText('monarchyEnPill', t.monarchyEnPill);
    setText('monarchyOfficialBadge', t.monarchyOfficialBadge);
    setText('mobTabPalaceLabel', t.mobTabPalace || 'Palace');
    setText('monarchyFooterLeft', t.monarchyFooterLeft);
    setText('monarchyFooterLinkText', t.monarchyFooterLink);

    // Localize the "Original (XX)" default option label in each column's translate dropdown
    [
      ['frTranslateSelect', 'FR'],
      ['nlTranslateSelect', 'NL'],
      ['enTranslateSelect', 'EN'],
      ['palaceTranslateSelect', 'EN']
    ].forEach(([selectId, code]) => {
      const sel = document.getElementById(selectId);
      const opt = sel?.querySelector('option[value="orig"]');
      if (opt) opt.textContent = t.translateOrigLabel(code);
    });

    setText('footerBadge', t.footerBadge);
    setText('footerDescription', t.footerDescription);

    setText('globalTranslateTitle', t.globalTranslateTitle);
    setText('globalTranslateDesc', t.globalTranslateDesc);
    setText('globalTranslateGoLabel', t.globalTranslateGo);
    setText('globalTranslateLocalNote', t.globalTranslateLocalNote);
    setText('globalTranslateTip', t.globalTranslateTip);
    const gtBtn = document.getElementById('globalTranslateBtn');
    if (gtBtn) {
      gtBtn.title = t.globalTranslateTitle;
      gtBtn.setAttribute('aria-label', t.globalTranslateTitle);
    }

    updateCounterDisplay(true);
    updateFeedStatusBadges();
    renderArticleColumn('frArticlesList', state.frArticles, 'fr', state.frFilterQuery);
    renderArticleColumn('nlArticlesList', state.nlArticles, 'nl', state.nlFilterQuery);
    renderArticleColumn('enArticlesList', state.enArticles, 'en', state.enFilterQuery);
    renderMonarchyCommuniques();
    syncColumnHeaderHeights();
  }

  function formatBriefingUpdatedDate(isoString, locale) {
    if (!isoString) return '';
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return '';
    try {
      return new Intl.DateTimeFormat(locale || 'en-GB', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: BRUSSELS_TZ
      }).format(d);
    } catch {
      return '';
    }
  }

  let lastBriefingRenderKey = '';

  function renderBriefingSection(forceRender = false) {
    const t = UI_TRANSLATIONS[state.uiLang] || UI_TRANSLATIONS.en;
    const lang = state.uiLang || 'en';
    const data = state.briefingData;

    const briefingBodyEl = document.getElementById('briefingBody');
    const staticUpdatedAt = briefingBodyEl?.getAttribute('data-briefing-updated') || '';

    // When Google Translate (translate.goog) has already server-translated the static English HTML,
    // keep those translated DOM nodes intact unless briefing.json is genuinely newer or user switches UI lang.
    if (IS_EXTERNALLY_TRANSLATED && !forceRender && lang === 'en') {
      if (!data || !data.updatedAt || data.updatedAt === staticUpdatedAt) {
        return;
      }
    }

    const renderKey = `${lang}|${data?.updatedAt || 'static'}`;
    if (!forceRender && renderKey === lastBriefingRenderKey) {
      return;
    }
    lastBriefingRenderKey = renderKey;

    const updatedLabel = data?.updatedAt ? formatBriefingUpdatedDate(data.updatedAt, t.locale) : '';
    setText(
      'briefingSubheading',
      updatedLabel ? `${t.briefingSubheading} · ${t.briefingUpdatedPrefix} ${updatedLabel}` : t.briefingSubheading
    );

    const msContainer = document.getElementById('briefingMilestonesStrip');
    if (msContainer) {
      if (data && Array.isArray(data.milestones) && data.milestones.length > 0) {
        msContainer.innerHTML = data.milestones
          .map((ms) => {
            const dateText = ms.date?.[lang] || ms.date?.en || '';
            const bodyText = ms.text?.[lang] || ms.text?.en || '';
            const activeClass = ms.isActive ? ' milestone-item-active' : '';
            return `
              <div class="milestone-item${activeClass}">
                <span class="milestone-date">${escapeHtml(dateText)}</span>
                <span class="milestone-text">${escapeHtml(bodyText)}</span>
              </div>
            `;
          })
          .join('');
      } else {
        setText('ms1Date', t.ms1Date);
        setText('ms1Text', t.ms1Text);
        setText('ms2Date', t.ms2Date);
        setText('ms2Text', t.ms2Text);
        setText('ms3Date', t.ms3Date);
        setText('ms3Text', t.ms3Text);
        setText('ms4Date', t.ms4Date);
        setText('ms4Text', t.ms4Text);
      }
    }

    const cardsContainer = document.getElementById('briefingCardsGrid');
    if (cardsContainer) {
      if (data && Array.isArray(data.cards) && data.cards.length > 0) {
        cardsContainer.innerHTML = data.cards
          .map((card) => {
            const titleText = card.title?.[lang] || card.title?.en || '';
            const bodyText = card.body?.[lang] || card.body?.en || '';
            const metaText =
              typeof card.meta === 'string' ? card.meta : card.meta?.[lang] || card.meta?.en || '';
            const iconSvg = BRIEFING_CARD_ICONS[card.icon] || BRIEFING_CARD_ICONS.shield;
            return `
              <article class="briefing-card">
                <div>
                  <div class="briefing-card-title">
                    <span class="icon icon-md" aria-hidden="true">${iconSvg}</span>
                    <span>${escapeHtml(titleText)}</span>
                  </div>
                  <p class="briefing-card-body">${escapeHtml(bodyText)}</p>
                </div>
                ${metaText ? `<div class="briefing-card-meta">${escapeHtml(metaText)}</div>` : ''}
              </article>
            `;
          })
          .join('');
      } else {
        setText('briefCard1Title', t.briefCard1Title);
        setText('briefCard1Body', t.briefCard1Body);
        setText('briefCard2Title', t.briefCard2Title);
        setText('briefCard2Body', t.briefCard2Body);
        setText('briefCard3Title', t.briefCard3Title);
        setText('briefCard3Body', t.briefCard3Body);
      }
    }
  }

  function syncColumnHeaderHeights() {
    const headers = Array.from(document.querySelectorAll('.four-col-grid .panel-column-header'));
    if (!headers.length) return;
    headers.forEach((h) => {
      h.style.minHeight = '';
    });
    if (typeof window === 'undefined' || window.innerWidth < 768) return;

    if (window.innerWidth >= 1180) {
      const maxH = Math.max(...headers.map((h) => h.offsetHeight || 0));
      if (maxH > 0) headers.forEach((h) => (h.style.minHeight = `${maxH}px`));
    } else {
      for (let i = 0; i < headers.length; i += 2) {
        const pair = headers.slice(i, i + 2);
        const maxH = Math.max(...pair.map((h) => h.offsetHeight || 0));
        if (maxH > 0) pair.forEach((h) => (h.style.minHeight = `${maxH}px`));
      }
    }
  }

  /* ------------------------------------------------------------------------
     7. UNIFIED LIVE COUNTER ENGINE (DAYS • HOURS • MINUTES, NO SECONDS)
        Anchored strictly to Saturday, 12 Dec 2026 at 15:00 CET (Belgian Time)
        Only writes DOM nodes when their underlying value actually changes so
        external full-page translators (e.g. Google Translate) never flicker.
     ------------------------------------------------------------------------ */
  const lastCounterState = {
    uiLang: null,
    brusselsClock: null,
    wholeDays: null,
    remHours: null,
    remMinutes: null
  };

  function updateCounterDisplay(forceStaticText = false) {
    const t = UI_TRANSLATIONS[state.uiLang] || UI_TRANSLATIONS.en;
    const now = new Date();
    const start = new Date(CARETAKER_START_ISO);
    const diffMs = Math.max(0, now.getTime() - start.getTime());

    const totalMinutes = Math.floor(diffMs / 60000);
    const wholeDays = Math.floor(totalMinutes / 1440);
    const remAfterDays = totalMinutes % 1440;
    const remHours = Math.floor(remAfterDays / 60);
    const remMinutes = remAfterDays % 60;

    state.currentDays = wholeDays;

    const langChanged = forceStaticText || lastCounterState.uiLang !== state.uiLang;
    if (langChanged) {
      // Preserve Google Translate's server-translated static English date label on initial load
      if (!(IS_EXTERNALLY_TRANSLATED && lastCounterState.uiLang === null && state.uiLang === 'en')) {
        setText('targetDateHumanLabel', formatDateHuman(start, t.locale, state.uiLang));
      }
      setText('referenceTimestampLabel', formatBrusselsIsoLabel(start, state.uiLang));
      lastCounterState.uiLang = state.uiLang;
    }

    const brusselsClockStr = formatBrusselsTimeShort(now, state.uiLang);
    if (langChanged || lastCounterState.brusselsClock !== brusselsClockStr) {
      const brusselsClockEl = document.getElementById('brusselsClockBadge');
      if (brusselsClockEl) {
        brusselsClockEl.textContent = brusselsClockStr;
        const dstLabel = isBrusselsSummerTime(now) ? t.summerTimeTag : t.winterTimeTag;
        brusselsClockEl.title = `Europe/Brussels • ${dstLabel} (${getBrusselsTzLabel(now, state.uiLang)})`;
      }
      lastCounterState.brusselsClock = brusselsClockStr;
    }

    if (langChanged || lastCounterState.wholeDays !== wholeDays) {
      setText('daysCounterValue', String(wholeDays));
      if (!(IS_EXTERNALLY_TRANSLATED && lastCounterState.wholeDays === null && state.uiLang === 'en' && wholeDays !== 1)) {
        setText('daysUnitLabel', wholeDays === 1 ? t.daySingular : t.dayPlural);
      }

      const b541 = document.getElementById('benchBar541');
      const b494 = document.getElementById('benchBar494');
      const b236 = document.getElementById('benchBar236');
      if (b541) b541.style.width = Math.min(100, Math.max(1.5, (wholeDays / 541) * 100)) + '%';
      if (b494) b494.style.width = Math.min(100, Math.max(1.5, (wholeDays / 494) * 100)) + '%';
      if (b236) b236.style.width = Math.min(100, Math.max(1.5, (wholeDays / 236) * 100)) + '%';

      const formatBenchProgress = (target) => {
        const rawPct = (wholeDays / target) * 100;
        const pctStr = rawPct >= 100 ? '100%+' : rawPct >= 10 ? `${Math.round(rawPct)}%` : `${rawPct.toFixed(1)}%`;
        return `${wholeDays} / ${target} (${pctStr})`;
      };
      setText('bench1ProgressValue', formatBenchProgress(541));
      setText('bench2ProgressValue', formatBenchProgress(494));
      setText('bench3ProgressValue', formatBenchProgress(236));
      lastCounterState.wholeDays = wholeDays;
    }

    if (langChanged || lastCounterState.remHours !== remHours) {
      setText('clockHours', String(remHours).padStart(2, '0'));
      lastCounterState.remHours = remHours;
    }

    if (langChanged || lastCounterState.remMinutes !== remMinutes) {
      setText('clockMinutes', String(remMinutes).padStart(2, '0'));
      lastCounterState.remMinutes = remMinutes;
    }
  }

  /* ------------------------------------------------------------------------
     8. SHARING ENGINE (NATIVE SHARE + COPY + X / BLUESKY / LINKEDIN / WA / EMAIL)
     ------------------------------------------------------------------------ */
  function getLiveSharePayload() {
    const t = UI_TRANSLATIONS[state.uiLang] || UI_TRANSLATIONS.en;
    const text = t.sharePrompt(state.currentDays);
    const subject = t.shareEmailSubject(state.currentDays);
    return { text, subject, url: CANONICAL_SHARE_URL };
  }

  async function copyTextToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // Fallback below
      }
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }

  function bindShareControls() {
    const nativeBtn = document.getElementById('nativeShareBtn');
    if (nativeBtn && typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      nativeBtn.classList.remove('hidden');
      nativeBtn.addEventListener('click', async () => {
        const { text, subject, url } = getLiveSharePayload();
        try {
          await navigator.share({ title: subject, text, url });
        } catch {
          // User cancelled native share sheet
        }
      });
    }

    document.getElementById('copyShareBtn')?.addEventListener('click', async () => {
      const t = UI_TRANSLATIONS[state.uiLang] || UI_TRANSLATIONS.en;
      const { text } = getLiveSharePayload();
      const ok = await copyTextToClipboard(text);
      if (ok) showSnackbar(t.shareCopied);
    });

    document.getElementById('shareEmailBtn')?.addEventListener('click', () => {
      const { text, subject } = getLiveSharePayload();
      window.location.href = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`;
    });

    document.getElementById('shareWhatsAppBtn')?.addEventListener('click', () => {
      const { text } = getLiveSharePayload();
      window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener,noreferrer');
    });

    document.getElementById('shareLinkedInBtn')?.addEventListener('click', () => {
      const { url } = getLiveSharePayload();
      window.open(
        `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(url)}`,
        '_blank',
        'noopener,noreferrer'
      );
    });

    document.getElementById('shareXBtn')?.addEventListener('click', () => {
      const { text } = getLiveSharePayload();
      window.open(`https://x.com/intent/tweet?text=${encodeURIComponent(text)}`, '_blank', 'noopener,noreferrer');
    });

    document.getElementById('shareBlueskyBtn')?.addEventListener('click', () => {
      const { text } = getLiveSharePayload();
      window.open(`https://bsky.app/intent/compose?text=${encodeURIComponent(text)}`, '_blank', 'noopener,noreferrer');
    });

    // Instagram & TikTok do not offer a web URL share intent: use native share sheet on mobile/tablet,
    // or copy the live status + link to clipboard and open the platform on desktop.
    async function shareViaClipboardOrNative(appName, appUrl) {
      const t = UI_TRANSLATIONS[state.uiLang] || UI_TRANSLATIONS.en;
      const { text, subject, url } = getLiveSharePayload();
      const isTouchDevice = typeof navigator !== 'undefined' && typeof navigator.share === 'function' && window.innerWidth < 1024;
      if (isTouchDevice) {
        try {
          await navigator.share({ title: subject, text, url });
          return;
        } catch {
          // Fall back to clipboard copy if user dismissed or OS blocked
        }
      }
      await copyTextToClipboard(text);
      showSnackbar(t.shareCopiedForApp(appName));
      window.open(appUrl, '_blank', 'noopener,noreferrer');
    }

    document.getElementById('shareInstagramBtn')?.addEventListener('click', () => {
      shareViaClipboardOrNative('Instagram', 'https://www.instagram.com/');
    });

    document.getElementById('shareTikTokBtn')?.addEventListener('click', () => {
      shareViaClipboardOrNative('TikTok', 'https://www.tiktok.com/');
    });
  }

  /* ------------------------------------------------------------------------
     9. ARTICLE & PALACE RENDERERS (ORIGINAL LANGUAGES + BELGIAN TIME)
     ------------------------------------------------------------------------ */
  function formatArticleTime(isoString, articleLang) {
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) {
      const justNow = articleLang === 'fr' ? 'À l’instant' : articleLang === 'nl' ? 'Zojuist' : 'Just now';
      return { relative: justNow, exact: '', isFresh: false };
    }

    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMin = Math.max(1, Math.floor(diffMs / 60000));
    const isFresh = diffMs >= 0 && diffMs < 24 * 60 * 60 * 1000;

    let relative = '';
    if (diffMin < 60) {
      relative =
        articleLang === 'fr'
          ? `Il y a ${diffMin} min`
          : articleLang === 'nl'
            ? `${diffMin} min geleden`
            : `${diffMin}m ago`;
    } else if (diffMin < 1440) {
      const hrs = Math.floor(diffMin / 60);
      relative =
        articleLang === 'fr' ? `Il y a ${hrs} h` : articleLang === 'nl' ? `${hrs} u geleden` : `${hrs}h ago`;
    } else {
      const days = Math.floor(diffMin / 1440);
      relative =
        articleLang === 'fr' ? `Il y a ${days} j` : articleLang === 'nl' ? `${days} d geleden` : `${days}d ago`;
    }

    const p = getBrusselsParts(date);
    const nowP = getBrusselsParts(now);
    const pad = (n) => String(n).padStart(2, '0');
    const tz = getBrusselsTzLabel(date, articleLang === 'de' ? 'de' : 'en');
    const isSameBrusselsDay = p.year === nowP.year && p.month === nowP.month && p.day === nowP.day;

    const exact = isSameBrusselsDay
      ? `${pad(p.hour)}:${pad(p.minute)} ${tz}`
      : `${pad(p.day)}/${pad(p.month)} ${pad(p.hour)}:${pad(p.minute)} ${tz}`;

    return { relative, exact, isFresh };
  }

  function formatPalaceTimestamp(isoString) {
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) return '';
    try {
      const formatted = new Intl.DateTimeFormat('en-GB', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
        timeZone: BRUSSELS_TZ
      }).format(date);
      return `${formatted} ${getBrusselsTzLabel(date, 'en')}`;
    } catch {
      return formatBrusselsIsoLabel(date, 'en');
    }
  }

  const lastColumnRenderKeys = { fr: '', nl: '', en: '', palace: '' };

  function renderArticleColumn(containerId, articles, articleLang, filterQuery, forceRender = false) {
    const container = document.getElementById(containerId);
    if (!container) return;

    const t = UI_TRANSLATIONS[state.uiLang] || UI_TRANSLATIONS.en;
    const targetLang = state.colLang[articleLang] || 'orig';
    const isTranslating = targetLang !== 'orig' && targetLang !== articleLang;
    container.setAttribute('lang', IS_EXTERNALLY_TRANSLATED ? 'en' : isTranslating ? targetLang : articleLang);

    let list = articles.slice(0, MAX_ARTICLES_PER_COLUMN);
    const q = (filterQuery || '').trim().toLowerCase();
    const renderSig = `${state.uiLang}|${targetLang}|${q}|${list.map((a) => `${a.id}:${a.timestamp}`).join(',')}`;
    if (!forceRender && lastColumnRenderKeys[articleLang] === renderSig) {
      return;
    }
    lastColumnRenderKeys[articleLang] = renderSig;
    if (q) {
      list = list.filter((art) => {
        const tr = isTranslating ? art.translations?.[targetLang] : null;
        return (
          (art.title || '').toLowerCase().includes(q) ||
          (art.summary || '').toLowerCase().includes(q) ||
          (art.category || '').toLowerCase().includes(q) ||
          (tr?.title || '').toLowerCase().includes(q) ||
          (tr?.summary || '').toLowerCase().includes(q)
        );
      });
    }

    const ctaLabel =
      articleLang === 'fr' ? 'RTBF' : articleLang === 'nl' ? 'VRT NWS' : 'Brussels Times';
    const newBadgeLabel = articleLang === 'fr' ? 'NOUVEAU' : articleLang === 'nl' ? 'NIEUW' : 'NEW';
    const defaultCat =
      articleLang === 'fr' ? 'Politique fédérale' : articleLang === 'nl' ? 'Federale politiek' : 'Federal Politics';

    let bannerHtml = '';
    if (isTranslating) {
      const hasAnyTranslation = list.some((art) => Boolean(art.translations?.[targetLang]?.title));
      const noticeText = hasAnyTranslation
        ? t.translateNotice(articleLang.toUpperCase(), targetLang.toUpperCase())
        : t.translatePendingNotice(articleLang.toUpperCase());
      bannerHtml = `
        <div class="translation-notice ${hasAnyTranslation ? '' : 'translation-notice-warn'}">
          <span>${escapeHtml(noticeText)}</span>
          <button type="button" class="translation-reset-btn" data-reset-col="${articleLang}">${escapeHtml(t.translateResetBtn)}</button>
        </div>
      `;
    }

    if (list.length === 0) {
      const emptyMsg =
        articleLang === 'fr'
          ? 'Aucun article ne correspond à ce filtre dans les 10 dernières dépêches.'
          : articleLang === 'nl'
            ? 'Geen artikels gevonden voor deze zoekterm binnen de 10 laatste berichten.'
            : 'No articles match this filter within the 10 latest dispatches.';
      container.innerHTML = `${bannerHtml}<div class="empty-state">${escapeHtml(emptyMsg)}</div>`;
      return;
    }

    container.innerHTML =
      bannerHtml +
      list
        .map((article, idx) => {
          const timeInfo = formatArticleTime(article.timestamp, articleLang);
          const rankNumber = String(idx + 1).padStart(2, '0');
          const tr = isTranslating ? article.translations?.[targetLang] : null;
          const displayTitle = tr?.title || article.title;
          const displaySummary = tr?.title ? tr.summary || '' : article.summary || '';
          const hasSummary = Boolean(displaySummary.trim());
          const showOrigRef = Boolean(tr?.title && tr.title !== article.title);
          const safeFallbackUrl =
            articleLang === 'fr'
              ? 'https://www.rtbf.be/en-continu'
              : articleLang === 'nl'
                ? 'https://www.vrt.be/vrtnws/nl/rubrieken/binnenland/politiek/'
                : 'https://www.brusselstimes.com/belgium/politics';
          const safeArticleUrl = sanitizeExternalUrl(article.url, safeFallbackUrl);

          return `
            <article class="wire-item m3-card-animate">
              <div class="wire-meta-row">
                <div class="wire-kicker-group">
                  <span class="wire-rank tabular-nums">${rankNumber}</span>
                  <span class="wire-sep" aria-hidden="true">·</span>
                  <span class="wire-kicker">${escapeHtml(article.category || defaultCat)}</span>
                  ${timeInfo.isFresh ? `<span class="wire-new-tag">${newBadgeLabel}</span>` : ''}
                </div>
                <div class="article-time tabular-nums">
                  <span>${escapeHtml(timeInfo.relative)}</span>
                </div>
              </div>

              <h3 class="article-title">
                <a href="${escapeHtml(safeArticleUrl)}" target="_blank" rel="noopener noreferrer">
                  ${escapeHtml(displayTitle)}
                </a>
              </h3>

              ${showOrigRef ? `<p class="wire-orig-ref notranslate" translate="no" lang="${articleLang}">${articleLang.toUpperCase()}: ${escapeHtml(article.title)}</p>` : ''}

              ${hasSummary ? `<p class="article-summary">${escapeHtml(displaySummary)}</p>` : ''}

              <div class="article-cta-row">
                <span class="article-time tabular-nums">${timeInfo.exact ? `<span class="article-time-exact">${escapeHtml(timeInfo.exact)}</span>` : ''}</span>
                <a href="${escapeHtml(safeArticleUrl)}" target="_blank" rel="noopener noreferrer" class="article-cta">
                  <span>${ctaLabel}</span>
                  <span class="icon icon-sm" aria-hidden="true">${ICON_EXT}</span>
                </a>
              </div>
            </article>
          `;
        })
        .join('');
  }

  function renderMonarchyCommuniques(forceRender = false) {
    const container = document.getElementById('monarchyCommuniquesView');
    if (!container) return;

    const t = UI_TRANSLATIONS[state.uiLang] || UI_TRANSLATIONS.en;
    const targetLang = state.colLang.palace || 'orig';
    const isTranslating = targetLang !== 'orig' && targetLang !== 'en';
    container.setAttribute('lang', isTranslating ? targetLang : 'en');

    const list = (state.palaceItems && state.palaceItems.length > 0
      ? state.palaceItems
      : OFFICIAL_PALACE_MILESTONES
    ).slice(0, MAX_PALACE_ITEMS);

    const renderSig = `${state.uiLang}|${targetLang}|${list.map((p) => `${p.id}:${p.timestamp}`).join(',')}`;
    if (!forceRender && lastColumnRenderKeys.palace === renderSig) {
      return;
    }
    lastColumnRenderKeys.palace = renderSig;

    let bannerHtml = '';
    if (isTranslating) {
      bannerHtml = `
        <div class="translation-notice">
          <span>${escapeHtml(t.translatePalaceNotice(targetLang.toUpperCase()))}</span>
          <button type="button" class="translation-reset-btn" data-reset-col="palace">${escapeHtml(t.translateResetBtn)}</button>
        </div>
      `;
    }

    container.innerHTML =
      bannerHtml +
      list
        .map((post) => {
          const dateLabel = formatPalaceTimestamp(post.timestamp);
          const tr = isTranslating ? post.translations?.[targetLang] : null;
          const displayTag = tr?.tag || post.tag || 'Royal Palace';
          const displayTitle = tr?.title || post.title;
          const displayText = tr?.text || post.text;
          const showOrigRef = Boolean(tr?.title && post.title && tr.title !== post.title);
          const safePalaceUrl = sanitizeExternalUrl(post.url, 'https://x.com/MonarchieBe');
          const ctaText = safePalaceUrl.includes('x.com') ? 'View on X' : 'Read on monarchie.be';

          return `
            <article class="wire-item m3-card-animate">
              <div class="wire-meta-row">
                <span class="wire-kicker">${escapeHtml(displayTag)}</span>
                <span class="article-time tabular-nums">${escapeHtml(dateLabel)}</span>
              </div>
              ${displayTitle ? `<h3 class="palace-title">${escapeHtml(displayTitle)}</h3>` : ''}
              ${showOrigRef ? `<p class="wire-orig-ref notranslate" translate="no" lang="en">EN: ${escapeHtml(post.title)}</p>` : ''}
              <p class="palace-text">${escapeHtml(displayText)}</p>
              <div class="palace-footer-row">
                <span class="palace-source">${escapeHtml(post.source || '@MonarchieBe • EN')}</span>
                <a href="${escapeHtml(safePalaceUrl)}" target="_blank" rel="noopener noreferrer" class="palace-link">
                  <span>${ctaText}</span>
                  <span class="icon icon-sm" aria-hidden="true">${ICON_EXT}</span>
                </a>
              </div>
            </article>
          `;
        })
        .join('');
  }

  function updateFeedStatusBadges() {
    const t = UI_TRANSLATIONS[state.uiLang] || UI_TRANSLATIONS.en;
    const syncDate = state.lastSyncIso ? new Date(state.lastSyncIso) : new Date();
    const timeStr = formatBrusselsTimeShort(syncDate, state.uiLang);

    const badgeFor = (prefix, mode) => {
      if (mode === 'live') return `${prefix} • ${t.statusLive} • ${timeStr}`;
      if (mode === 'cached') return `${prefix} • ${t.statusCached} • ${timeStr}`;
      if (mode === 'offline') return `${prefix} • ${t.statusOffline}`;
      return `${prefix} • …`;
    };

    setText('frFeedStatusText', badgeFor('RTBF', state.feedMode.fr));
    setText('nlFeedStatusText', badgeFor('VRT NWS', state.feedMode.nl));
    setText('enFeedStatusText', badgeFor('Brussels Times', state.feedMode.en));
    setText('monarchyEnPill', t.monarchyEnPill);
    updateSyncStatusUI();
    syncColumnHeaderHeights();
  }

  /* ------------------------------------------------------------------------
     10. RELIABLE LIVE FEED ENGINE (100% STATIC-HOST READY, ZERO VENDOR LOCK-IN)
     ------------------------------------------------------------------------ */
  function stripHtmlTags(html) {
    const tmp = document.createElement('div');
    tmp.innerHTML = html || '';
    return (tmp.textContent || tmp.innerText || '').replace(/\s+/g, ' ').trim();
  }

  function decodeBase64DataUri(contents) {
    if (!contents || !contents.startsWith('data:')) return contents;
    const idx = contents.indexOf('base64,');
    if (idx === -1) return contents;
    try {
      const bin = atob(contents.slice(idx + 7));
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      return new TextDecoder('utf-8').decode(bytes);
    } catch {
      return contents;
    }
  }

  function parseXmlFeed(xmlString, defaultUrl, defaultCategory, isGoogleNews) {
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(xmlString, 'text/xml');
      const atomEntries = Array.from(doc.getElementsByTagName('entry'));
      if (atomEntries.length > 0) {
        return atomEntries
          .map((entry, idx) => {
            const title = stripHtmlTags(entry.getElementsByTagName('title')[0]?.textContent || '');
            const summary = stripHtmlTags(
              entry.getElementsByTagName('summary')[0]?.textContent ||
                entry.getElementsByTagName('content')[0]?.textContent ||
                ''
            );
            const links = Array.from(entry.getElementsByTagName('link'));
            const altLink =
              links.find((l) => l.getAttribute('rel') === 'alternate' && l.getAttribute('href')) ||
              links.find((l) => l.getAttribute('href'));
            const url = altLink?.getAttribute('href') || defaultUrl;
            const dateRaw =
              entry.getElementsByTagName('updated')[0]?.textContent ||
              entry.getElementsByTagName('published')[0]?.textContent ||
              new Date().toISOString();
            const parsedDate = new Date(dateRaw);
            return {
              id: 'atom-' + idx + '-' + title.slice(0, 16),
              title,
              summary,
              category: defaultCategory,
              timestamp: Number.isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString(),
              url
            };
          })
          .filter((a) => a.title.length >= 16);
      }

      const items = Array.from(doc.getElementsByTagName('item'));
      return items
        .map((item, idx) => {
          let title = stripHtmlTags(item.getElementsByTagName('title')[0]?.textContent || '');
          const link = (item.getElementsByTagName('link')[0]?.textContent || defaultUrl).trim();
          let desc = stripHtmlTags(item.getElementsByTagName('description')[0]?.textContent || '');
          const pubDateRaw = item.getElementsByTagName('pubDate')[0]?.textContent || new Date().toISOString();
          const parsedDate = new Date(pubDateRaw);

          if (isGoogleNews) {
            title = title.replace(/\s+-\s+(?:-\s+)?[^-]{2,45}$/, '').trim();
            const normT = title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 28);
            const normD = desc.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 28);
            if (normT && normD.startsWith(normT)) desc = '';
          }

          return {
            id: 'rss-' + idx + '-' + title.slice(0, 16),
            title,
            summary: desc,
            category: defaultCategory,
            timestamp: Number.isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString(),
            url: link || defaultUrl
          };
        })
        .filter((a) => a.title.length >= 16);
    } catch {
      return [];
    }
  }

  async function fetchClientFallbackFeed(rssUrl, defaultUrl, defaultCategory, opts) {
    const { allowDirect = false, directOnly = false, isGoogleNews = false } = opts || {};

    if (allowDirect) {
      try {
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), 5000);
        const res = await fetch(rssUrl, { signal: ctrl.signal });
        clearTimeout(tid);
        if (res.ok) {
          const text = await res.text();
          const parsed = parseXmlFeed(text, defaultUrl, defaultCategory, isGoogleNews);
          if (parsed.length > 0) return parsed;
        }
      } catch {
        // Fall through only when directOnly is false
      }
    }

    if (directOnly) return [];

    const proxies = [
      { type: 'raw', url: `https://api.allorigins.win/raw?url=${encodeURIComponent(rssUrl)}` },
      { type: 'allorigins', url: `https://api.allorigins.win/get?url=${encodeURIComponent(rssUrl)}` },
      { type: 'rss2json', url: `https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(rssUrl)}` }
    ];

    for (const proxy of proxies) {
      const ctrl = new AbortController();
      const tid = setTimeout(() => ctrl.abort(), 7000);
      try {
        const res = await fetch(proxy.url, { signal: ctrl.signal });
        clearTimeout(tid);
        if (!res.ok) continue;

        if (proxy.type === 'raw') {
          const parsed = parseXmlFeed(await res.text(), defaultUrl, defaultCategory, isGoogleNews);
          if (parsed.length > 0) return parsed;
        } else if (proxy.type === 'allorigins') {
          const data = await res.json();
          if (data && data.contents) {
            const parsed = parseXmlFeed(decodeBase64DataUri(data.contents), defaultUrl, defaultCategory, isGoogleNews);
            if (parsed.length > 0) return parsed;
          }
        } else if (proxy.type === 'rss2json') {
          const data = await res.json();
          if (data && data.status === 'ok' && Array.isArray(data.items)) {
            return data.items
              .map((item, idx) => {
                let title = stripHtmlTags(item.title || '');
                let desc = stripHtmlTags(item.description || item.content || '');
                if (isGoogleNews) {
                  title = title.replace(/\s+-\s+(?:-\s+)?[^-]{2,45}$/, '').trim();
                  const normT = title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 28);
                  const normD = desc.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 28);
                  if (normT && normD.startsWith(normT)) desc = '';
                }
                const parsedDate = new Date(item.pubDate || Date.now());
                return {
                  id: 'r2j-' + idx + '-' + title.slice(0, 16),
                  title,
                  summary: desc,
                  category: defaultCategory,
                  timestamp: Number.isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString(),
                  url: item.link || defaultUrl
                };
              })
              .filter((a) => a.title.length >= 16);
          }
        }
      } catch {
        clearTimeout(tid);
      }
    }
    return [];
  }

  function dedupAndFilterArticles(incoming) {
    const filtered = incoming.filter((a) => passesStrictFederalGovFilter(a));
    const seen = new Set();
    const out = [];
    for (const item of filtered) {
      const key = (item.title || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]/g, '')
        .slice(0, 44);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
    out.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    return out.slice(0, MAX_ARTICLES_PER_COLUMN);
  }

  function saveFeedsCache(payload) {
    try {
      localStorage.setItem(
        STORAGE_KEYS.feedsCache,
        JSON.stringify({
          savedAt: Date.now(),
          fetchedAt: payload.fetchedAt,
          fr: payload.fr,
          nl: payload.nl,
          en: payload.en,
          palace: payload.palace
        })
      );
    } catch {
      // Ignore storage quota errors
    }
  }

  function loadFeedsCache() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.feedsCache);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.savedAt || Date.now() - parsed.savedAt > CACHE_MAX_AGE_MS) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  async function tryStaticFeedsJson(manualTrigger) {
    if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') {
      return null;
    }
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), 12000);
    try {
      const bucket = Math.floor(Date.now() / 60000);
      const url = manualTrigger
        ? `./data/feeds.json?refresh=1&t=${Date.now()}`
        : `./data/feeds.json?t=${bucket}`;
      const res = await fetch(url, {
        signal: ctrl.signal,
        cache: 'no-cache',
        headers: { Accept: 'application/json' }
      });
      clearTimeout(tid);
      if (!res.ok) return null;
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json') && !contentType.includes('text/plain')) return null;
      const data = await res.json();
      if (!data || !Array.isArray(data.fr) || !Array.isArray(data.nl)) return null;
      return data;
    } catch {
      clearTimeout(tid);
      return null;
    }
  }

  async function tryStaticBriefingJson(manualTrigger) {
    if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') {
      return null;
    }
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), 8000);
    try {
      const bucket = Math.floor(Date.now() / 60000);
      const url = manualTrigger
        ? `./data/briefing.json?t=${Date.now()}`
        : `./data/briefing.json?t=${bucket}`;
      const res = await fetch(url, {
        signal: ctrl.signal,
        cache: 'no-cache',
        headers: { Accept: 'application/json' }
      });
      clearTimeout(tid);
      if (!res.ok) return null;
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json') && !contentType.includes('text/plain')) return null;
      const data = await res.json();
      if (!data || !Array.isArray(data.milestones) || !Array.isArray(data.cards)) return null;
      return data;
    } catch {
      clearTimeout(tid);
      return null;
    }
  }

  async function syncAllFeeds(manualTrigger = false) {
    if (state.isSyncing) return;
    state.isSyncing = true;

    const refreshIcon = document.getElementById('refreshIcon');
    if (refreshIcon) refreshIcon.style.transform = 'rotate(360deg)';

    let anyLiveSuccess = false;

    try {
      const [feedsData, briefingData, rtbfBreaking] = await Promise.all([
        tryStaticFeedsJson(manualTrigger),
        tryStaticBriefingJson(manualTrigger),
        fetchClientFallbackFeed(
          'https://rss.rtbf.be/article/rss/highlight_rtbfinfo_info-belgique.xml?source=internal',
          'https://www.rtbf.be/en-continu',
          'Politique fédérale',
          { allowDirect: true, directOnly: true, isGoogleNews: false }
        ).catch(() => [])
      ]);

      if (briefingData) {
        state.briefingData = briefingData;
        renderBriefingSection();
        if (Array.isArray(briefingData.palace) && briefingData.palace.length > 0) {
          state.palaceItems = briefingData.palace.slice(0, MAX_PALACE_ITEMS);
        }
      }

      if (feedsData) {
        if (feedsData.fr.length > 0) {
          const mergedFr =
            rtbfBreaking.length > 0
              ? dedupAndFilterArticles([...rtbfBreaking, ...feedsData.fr])
              : feedsData.fr.slice(0, MAX_ARTICLES_PER_COLUMN);
          state.frArticles = mergedFr.length > 0 ? mergedFr : feedsData.fr.slice(0, MAX_ARTICLES_PER_COLUMN);
          state.feedMode.fr = 'live';
          anyLiveSuccess = true;
        }
        if (feedsData.nl.length > 0) {
          state.nlArticles = feedsData.nl.slice(0, MAX_ARTICLES_PER_COLUMN);
          state.feedMode.nl = 'live';
          anyLiveSuccess = true;
        }
        if (Array.isArray(feedsData.en) && feedsData.en.length > 0) {
          state.enArticles = feedsData.en.slice(0, MAX_ARTICLES_PER_COLUMN);
          state.feedMode.en = 'live';
          anyLiveSuccess = true;
        }
        if (
          (!briefingData || !Array.isArray(briefingData.palace) || briefingData.palace.length === 0) &&
          Array.isArray(feedsData.palace) &&
          feedsData.palace.length > 0
        ) {
          state.palaceItems = feedsData.palace.slice(0, MAX_PALACE_ITEMS);
        }
        state.deeplEnabled = Boolean(feedsData.translation?.enabled);
        state.lastSyncIso = feedsData.fetchedAt || new Date().toISOString();

        if (anyLiveSuccess) {
          saveFeedsCache({
            fetchedAt: state.lastSyncIso,
            fr: state.frArticles,
            nl: state.nlArticles,
            en: state.enArticles,
            palace: state.palaceItems
          });
        }
      } else {
        // Fallback when opened directly via file:// without a local server
        const [rtbfGnews, vrtAtom, vrtGnews] = await Promise.all([
          fetchClientFallbackFeed(
            'https://news.google.com/rss/search?q=' +
              encodeURIComponent('site:rtbf.be/article "De Wever" OR "affaires courantes" OR "Arizona"') +
              '&hl=fr&gl=BE&ceid=BE:fr',
            'https://www.rtbf.be/en-continu',
            'Politique fédérale',
            { allowDirect: false, isGoogleNews: true }
          ),
          fetchClientFallbackFeed(
            'https://www.vrt.be/vrtnws/nl.rss.articles.xml',
            'https://www.vrt.be/vrtnws/nl/rubrieken/binnenland/politiek/',
            'Federale politiek',
            { allowDirect: false, isGoogleNews: false }
          ),
          fetchClientFallbackFeed(
            'https://news.google.com/rss/search?q=' +
              encodeURIComponent('site:vrt.be/vrtnws/nl "De Wever" OR "lopende zaken" OR "Arizona"') +
              '&hl=nl&gl=BE&ceid=BE:nl',
            'https://www.vrt.be/vrtnws/nl/rubrieken/binnenland/politiek/',
            'Federale politiek',
            { allowDirect: false, isGoogleNews: true }
          )
        ]);

        const frLive = dedupAndFilterArticles([...rtbfBreaking, ...rtbfGnews]);
        const nlLive = dedupAndFilterArticles([...vrtAtom, ...vrtGnews]);

        if (frLive.length > 0) {
          state.frArticles = frLive;
          state.feedMode.fr = 'live';
          anyLiveSuccess = true;
        }
        if (nlLive.length > 0) {
          state.nlArticles = nlLive;
          state.feedMode.nl = 'live';
          anyLiveSuccess = true;
        }

        if (anyLiveSuccess) {
          state.lastSyncIso = new Date().toISOString();
          saveFeedsCache({
            fetchedAt: state.lastSyncIso,
            fr: state.frArticles,
            nl: state.nlArticles,
            en: state.enArticles,
            palace: state.palaceItems
          });
        }
      }

      if (state.frArticles.length === 0) state.frArticles = [...OFFLINE_FR_SNAPSHOT];
      if (state.nlArticles.length === 0) state.nlArticles = [...OFFLINE_NL_SNAPSHOT];
      if (state.enArticles.length === 0) state.enArticles = [...OFFLINE_EN_SNAPSHOT];

      renderArticleColumn('frArticlesList', state.frArticles, 'fr', state.frFilterQuery);
      renderArticleColumn('nlArticlesList', state.nlArticles, 'nl', state.nlFilterQuery);
      renderArticleColumn('enArticlesList', state.enArticles, 'en', state.enFilterQuery);
      renderMonarchyCommuniques();
      updateFeedStatusBadges();

      if (manualTrigger) {
        const t = UI_TRANSLATIONS[state.uiLang] || UI_TRANSLATIONS.en;
        showSnackbar(anyLiveSuccess ? t.snackSyncComplete : t.snackSyncCached);
      }
    } catch {
      // Preserve existing feeds intact
    } finally {
      state.isSyncing = false;
      state.syncRemaining = SYNC_INTERVAL_SECONDS;
      setTimeout(() => {
        if (refreshIcon) refreshIcon.style.transform = 'rotate(0deg)';
      }, 520);
    }
  }

  /* ------------------------------------------------------------------------
     11. HEADER FEED STATUS & SNACKBAR
     ------------------------------------------------------------------------ */
  function updateSyncStatusUI() {
    if (!state.lastSyncIso) {
      setText('syncUpdatedTime', '—');
      setText('syncUpdatedMobile', '—');
      return;
    }
    const syncDate = new Date(state.lastSyncIso);
    if (Number.isNaN(syncDate.getTime())) {
      setText('syncUpdatedTime', '—');
      setText('syncUpdatedMobile', '—');
      return;
    }
    const t = UI_TRANSLATIONS[state.uiLang] || UI_TRANSLATIONS.en;
    const formatted = formatBrusselsDateTimeShort(syncDate, t.locale, state.uiLang);
    setText('syncUpdatedTime', formatted.desktop);
    setText('syncUpdatedMobile', formatted.mobile);
  }

  let snackbarTimeout = null;
  function showSnackbar(message) {
    const bar = document.getElementById('m3Snackbar');
    const text = document.getElementById('m3SnackbarText');
    if (!bar || !text) return;

    text.textContent = message;
    bar.classList.add('visible');

    clearTimeout(snackbarTimeout);
    snackbarTimeout = setTimeout(() => {
      bar.classList.remove('visible');
    }, 3200);
  }

  /* ------------------------------------------------------------------------
     12. INITIALIZATION & EVENT BINDINGS
     ------------------------------------------------------------------------ */
  function bindGlobalTranslatePopover() {
    const wrap = document.getElementById('globalTranslateWrap');
    const btn = document.getElementById('globalTranslateBtn');
    const popover = document.getElementById('globalTranslatePopover');
    const closeBtn = document.getElementById('globalTranslateCloseBtn');
    const select = document.getElementById('globalTranslateSelect');
    const goBtn = document.getElementById('globalTranslateGoBtn');
    const localNote = document.getElementById('globalTranslateLocalNote');
    if (!wrap || !btn || !popover) return;

    if (!ENABLE_GLOBAL_TRANSLATE) {
      wrap.classList.add('hidden');
      return;
    }

    const host = (window.location.hostname || '').toLowerCase();
    const isLocal =
      window.location.protocol === 'file:' ||
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host.endsWith('.local');
    if (localNote) {
      localNote.classList.toggle('hidden', !isLocal);
    }

    function setOpen(open) {
      popover.classList.toggle('hidden', !open);
      btn.setAttribute('aria-expanded', String(open));
    }

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      setOpen(popover.classList.contains('hidden'));
    });

    closeBtn?.addEventListener('click', () => setOpen(false));

    document.addEventListener('click', (e) => {
      if (!popover.classList.contains('hidden') && !wrap.contains(e.target)) {
        setOpen(false);
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !popover.classList.contains('hidden')) {
        setOpen(false);
        btn.focus();
      }
    });

    function getUntranslatedSiteUrl() {
      const loc = window.location;
      if (isLocal) return CANONICAL_SHARE_URL;
      if (host.endsWith('.translate.goog')) {
        const rawSub = host.slice(0, -'.translate.goog'.length);
        const origHost = rawSub.replace(/--/g, '\u0000').replace(/-/g, '.').replace(/\u0000/g, '-');
        return `https://${origHost}${loc.pathname}`;
      }
      return `${loc.origin}${loc.pathname}`;
    }

    if (IS_EXTERNALLY_TRANSLATED && select) {
      try {
        const curTl = new URLSearchParams(window.location.search).get('_x_tr_tl');
        if (curTl && Array.from(select.options).some((opt) => opt.value === curTl)) {
          select.value = curTl;
        }
      } catch {
        // Ignore query parse issues
      }
    }

    goBtn?.addEventListener('click', () => {
      const targetLang = select?.value || 'es';
      setOpen(false);
      if (IS_EXTERNALLY_TRANSLATED) {
        try {
          const nextUrl = new URL(window.location.href);
          nextUrl.searchParams.set('_x_tr_sl', 'en');
          nextUrl.searchParams.set('_x_tr_tl', targetLang);
          window.location.assign(nextUrl.toString());
          return;
        } catch {
          // Fall through to standard redirect
        }
      }
      const targetUrl = getUntranslatedSiteUrl();
      const translateUrl = `https://translate.google.com/translate?sl=en&tl=${encodeURIComponent(targetLang)}&u=${encodeURIComponent(targetUrl)}`;
      window.open(translateUrl, '_blank', 'noopener,noreferrer');
    });
  }

  function applyMobileFeedTab(colKey) {
    state.mobileActiveCol = colKey;
    document.querySelectorAll('.mobile-feed-tab').forEach((tab) => {
      const active = tab.getAttribute('data-mobile-col') === colKey;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.four-col-grid [data-col-key]').forEach((panel) => {
      const active = panel.getAttribute('data-col-key') === colKey;
      panel.setAttribute('data-mobile-active', String(active));
    });
  }

  function initApp() {
    const cached = loadFeedsCache();
    if (
      cached &&
      Array.isArray(cached.fr) &&
      cached.fr.length > 0 &&
      Array.isArray(cached.nl) &&
      cached.nl.length > 0 &&
      Array.isArray(cached.en) &&
      cached.en.length > 0
    ) {
      state.frArticles = cached.fr;
      state.nlArticles = cached.nl;
      state.enArticles = cached.en;
      state.palaceItems =
        Array.isArray(cached.palace) && cached.palace.length > 0 ? cached.palace : [...OFFICIAL_PALACE_MILESTONES];
      state.lastSyncIso = cached.fetchedAt || new Date(cached.savedAt).toISOString();
      state.feedMode = { fr: 'cached', nl: 'cached', en: 'cached' };
    } else if (!IS_EXTERNALLY_TRANSLATED) {
      state.frArticles = [...OFFLINE_FR_SNAPSHOT];
      state.nlArticles = [...OFFLINE_NL_SNAPSHOT];
      state.enArticles = [...OFFLINE_EN_SNAPSHOT];
      state.palaceItems = [...OFFICIAL_PALACE_MILESTONES];
      state.feedMode = { fr: 'offline', nl: 'offline', en: 'offline' };
    } else {
      state.palaceItems = [...OFFICIAL_PALACE_MILESTONES];
      state.feedMode = { fr: 'loading', nl: 'loading', en: 'loading' };
    }

    document.documentElement.setAttribute('data-theme', 'light');
    applyMobileFeedTab(state.mobileActiveCol);
    if (IS_EXTERNALLY_TRANSLATED) {
      // Preserve Google Translate's server-translated static English UI on initial load
      document.querySelectorAll('.lang-btn').forEach((btn) => {
        const active = btn.getAttribute('data-lang-choice') === state.uiLang;
        btn.style.backgroundColor = active ? 'var(--md-sys-color-primary)' : 'transparent';
        btn.style.color = active ? 'var(--md-sys-color-on-primary)' : 'var(--md-sys-color-on-surface-variant)';
        btn.setAttribute('aria-pressed', String(active));
      });
    } else {
      applyUiLanguage();
    }
    bindShareControls();
    bindGlobalTranslatePopover();

    if (state.frArticles.length > 0) {
      renderArticleColumn('frArticlesList', state.frArticles, 'fr', state.frFilterQuery);
    }
    if (state.nlArticles.length > 0) {
      renderArticleColumn('nlArticlesList', state.nlArticles, 'nl', state.nlFilterQuery);
    }
    if (state.enArticles.length > 0) {
      renderArticleColumn('enArticlesList', state.enArticles, 'en', state.enFilterQuery);
    }
    renderMonarchyCommuniques();
    updateFeedStatusBadges();

    updateCounterDisplay(true);
    updateSyncStatusUI();

    setInterval(() => {
      updateCounterDisplay();

      state.syncRemaining -= 1;
      if (state.syncRemaining <= 0) {
        state.syncRemaining = SYNC_INTERVAL_SECONDS;
        syncAllFeeds(false);
      }
    }, 1000);

    syncAllFeeds(false);

    document.querySelectorAll('.lang-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const chosenLang = btn.getAttribute('data-lang-choice');
        if (chosenLang && validLangs.includes(chosenLang)) {
          state.uiLang = chosenLang;
          if (chosenLang === 'fr' || chosenLang === 'nl' || chosenLang === 'en') {
            applyMobileFeedTab(chosenLang);
          }
          applyUiLanguage();
          renderBriefingSection(true);
        }
      });
    });

    document.querySelectorAll('.mobile-feed-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        const col = tab.getAttribute('data-mobile-col');
        if (col) applyMobileFeedTab(col);
      });
    });

    document.getElementById('frFilterInput')?.addEventListener('input', (e) => {
      state.frFilterQuery = e.target.value || '';
      renderArticleColumn('frArticlesList', state.frArticles, 'fr', state.frFilterQuery);
    });

    document.getElementById('nlFilterInput')?.addEventListener('input', (e) => {
      state.nlFilterQuery = e.target.value || '';
      renderArticleColumn('nlArticlesList', state.nlArticles, 'nl', state.nlFilterQuery);
    });

    document.getElementById('enFilterInput')?.addEventListener('input', (e) => {
      state.enFilterQuery = e.target.value || '';
      renderArticleColumn('enArticlesList', state.enArticles, 'en', state.enFilterQuery);
    });

    // Per-column optional translation dropdowns (default: Original)
    const selectBindings = [
      ['frTranslateSelect', 'fr', () => renderArticleColumn('frArticlesList', state.frArticles, 'fr', state.frFilterQuery)],
      ['nlTranslateSelect', 'nl', () => renderArticleColumn('nlArticlesList', state.nlArticles, 'nl', state.nlFilterQuery)],
      ['enTranslateSelect', 'en', () => renderArticleColumn('enArticlesList', state.enArticles, 'en', state.enFilterQuery)],
      ['palaceTranslateSelect', 'palace', () => renderMonarchyCommuniques()]
    ];

    selectBindings.forEach(([selectId, colKey, rerender]) => {
      const sel = document.getElementById(selectId);
      if (!sel) return;
      if (state.colLang[colKey] && state.colLang[colKey] !== 'orig') {
        sel.value = state.colLang[colKey];
        const wrap = sel.closest('.translate-select-wrap');
        if (wrap) wrap.classList.add('is-translated');
      }
      sel.addEventListener('change', () => {
        state.colLang[colKey] = sel.value || 'orig';
        const wrap = sel.closest('.translate-select-wrap');
        if (wrap) wrap.classList.toggle('is-translated', state.colLang[colKey] !== 'orig');
        rerender();
      });
    });

    // 1-click "Original" reset buttons inside translation disclosure banners
    document.addEventListener('click', (e) => {
      const btn = e.target?.closest?.('[data-reset-col]');
      if (!btn) return;
      const colKey = btn.getAttribute('data-reset-col');
      const binding = selectBindings.find((b) => b[1] === colKey);
      if (!binding) return;
      const [selectId, , rerender] = binding;
      state.colLang[colKey] = 'orig';
      const sel = document.getElementById(selectId);
      if (sel) {
        sel.value = 'orig';
        const wrap = sel.closest('.translate-select-wrap');
        if (wrap) wrap.classList.remove('is-translated');
      }
      rerender();
    });

    document.getElementById('manualRefreshBtn')?.addEventListener('click', () => {
      syncAllFeeds(true);
    });

    const briefingToggleBtn = document.getElementById('toggleBriefingDetailsBtn');
    const briefingBody = document.getElementById('briefingBody');
    const briefingChevron = document.getElementById('briefingChevron');
    briefingToggleBtn?.addEventListener('click', () => {
      const t = UI_TRANSLATIONS[state.uiLang] || UI_TRANSLATIONS.en;
      const willHide = !briefingBody.classList.contains('hidden');
      briefingBody.classList.toggle('hidden');
      briefingToggleBtn.setAttribute('aria-expanded', String(!willHide));
      setText('briefingToggleText', willHide ? t.briefingExpand : t.briefingCollapse);
      if (briefingChevron) briefingChevron.style.transform = willHide ? 'rotate(0deg)' : 'rotate(180deg)';
    });
    window.addEventListener?.('resize', syncColumnHeaderHeights);
  }

  window.__nogovTime = {
    getBrusselsOffsetMinutes,
    getBrusselsTzLabel,
    formatBrusselsIsoLabel
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initApp);
  } else {
    initApp();
  }
})();
