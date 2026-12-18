/**
 * Deterministic parser for vendor contract Confluence pages and raw clauses.
 * Handles prose ("Vendor: X"), Confluence tables ("Vendor | X"),
 * unstructured renewal/cancellation sentences, monthly vs. annual pricing,
 * ISO or text-formatted dates, and category inference.
 */

const MONTHS = {
  jan: '01', january: '01',
  feb: '02', february: '02',
  mar: '03', march: '03',
  apr: '04', april: '04',
  may: '05',
  jun: '06', june: '06',
  jul: '07', july: '07',
  aug: '08', august: '08',
  sep: '09', sept: '09', september: '09',
  oct: '10', october: '10',
  nov: '11', november: '11',
  dec: '12', december: '12',
};

const CATEGORY_RULES = [
  { category: 'Cloud Infrastructure', pattern: /\b(cloud|aws|azure|gcp|hosting|server|compute|scale)\b/i },
  { category: 'Observability & Monitoring', pattern: /\b(datadog|data\s*dog|monitoring|observability|sentry|splunk|new\s*relic)\b/i },
  { category: 'Design & Creative', pattern: /\b(figma|adobe|canva|sketch|design|miro)\b/i },
  { category: 'Collaboration & Comms', pattern: /\b(slack|zoom|teams|notion|loom|intercom)\b/i },
  { category: 'Security & Identity', pattern: /\b(okta|auth0|crowdstrike|1password|snyk|security|sso)\b/i },
  { category: 'Sales & CRM', pattern: /\b(salesforce|hubspot|pipedrive|crm|gong|outreach)\b/i },
  { category: 'DevTools & CI/CD', pattern: /\b(github|gitlab|vercel|circleci|docker|linear|postman)\b/i },
];

function normalizeDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();

  // Format 1: ISO YYYY-MM-DD (e.g., 2027-01-05)
  const iso = s.match(/\b(20\d{2})[-/](\d{1,2})[-/](\d{1,2})\b/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  }

  // Format 2: Month Name DD, YYYY (e.g., March 15, 2027)
  const mdy = s.match(/\b([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(20\d{2})\b/);
  if (mdy) {
    const mm = MONTHS[mdy[1].toLowerCase()];
    if (mm) return `${mdy[3]}-${mm}-${mdy[2].padStart(2, '0')}`;
  }

  // Format 3: DD Month Name YYYY (e.g., 15 March 2027)
  const dmy = s.match(/\b(\d{1,2})\s+([A-Za-z]+)\.?,?\s+(20\d{2})\b/);
  if (dmy) {
    const mm = MONTHS[dmy[2].toLowerCase()];
    if (mm) return `${dmy[3]}-${mm}-${dmy[1].padStart(2, '0')}`;
  }

  return null;
}

function parseVendorName(title, text) {
  // 1) Explicit label or table cell
  const labelMatch = text.match(
    /(?:Vendor(?:\s*Name)?|Provider|Supplier|Counterparty)\s*[:\-]?\s*([A-Za-z0-9 &.,'-]{2,60}?)(?=\s+(?:Annual\s*Cost|Renewal\s*Date|Notice\s*Period|Cancellation\s*Notice|Effective\s*Date|Contract\s*Value|Monthly\s*Cost|Category|$))/i
  );
  if (labelMatch?.[1]) {
    return labelMatch[1].trim();
  }

  // 2) Clean title if provided and not a generic placeholder
  if (title && !/^(untitled|raw\s*clause|pasted\s*contract)$/i.test(String(title).trim())) {
    const cleanedTitle =
      String(title)
        .replace(/\b(MSA|Contract|Agreement|Subscription|Renewal|Vendor)\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim() || String(title).trim();
    if (cleanedTitle) return cleanedTitle;
  }

  // 3) Unstructured prose fallback (e.g., "agreement with Acme Cloud" or "Acme Analytics subscription")
  const proseMatch = text.match(
    /(?:agreement|contract|subscription|service)\s+(?:with|for)\s+([A-Z][A-Za-z0-9 &.-]{1,40}?)(?=\s+(?:auto-?renews|renews|for\s+\$|on\s+|unless|,|\n|\.))/
  );
  if (proseMatch?.[1]) {
    return proseMatch[1].trim();
  }

  return 'Unknown Vendor';
}

function parseAnnualCost(text) {
  // 1) Explicit annual figure
  const annual = text.match(
    /(?:Annual\s*(?:Cost|Spend|Fee|Value)|Total\s*Annual\s*(?:Cost|Value)|auto-?renews\s+annually\s+for)\s*[:\-]?\s*(?:USD|\$)?\s*([\d,]+(?:\.\d{1,2})?)/i
  );
  if (annual?.[1]) return Number(annual[1].replace(/,/g, ''));

  // 2) Monthly figure -> multiply by 12 (handles both "Monthly Cost: $2,000" and "$2,000/mo")
  const monthlyLabeled = text.match(
    /Monthly\s*(?:Cost|Spend|Fee|Price)\s*[:\-]?\s*(?:USD|\$)?\s*([\d,]+(?:\.\d{1,2})?)/i
  );
  if (monthlyLabeled?.[1]) return Number(monthlyLabeled[1].replace(/,/g, '')) * 12;

  const monthlySuffix = text.match(
    /(?:USD|\$)\s*([\d,]+(?:\.\d{1,2})?)\s*(?:\/mo|per\s*month|monthly)\b/i
  );
  if (monthlySuffix?.[1]) return Number(monthlySuffix[1].replace(/,/g, '')) * 12;

  // 3) Generic labeled cost or first dollar amount
  const generic = text.match(
    /(?:Cost|Value|Price|Amount|for\s*\$|\$|USD)\s*[:\-]?\s*(?:USD|\$)?\s*([\d,]+(?:\.\d{1,2})?)/i
  );
  if (generic?.[1]) return Number(generic[1].replace(/,/g, ''));

  return 0;
}

function parseRenewalDate(text) {
  // 1) Labeled renewal/expiration/prior-to date
  const labeled = text.match(
    /(?:Auto-?Renewal|Renewal\s*Date|Expiration\s*Date|Expires(?:\s*on)?|End\s*Date|prior\s+to|before)\s*[:\-]?\s*([A-Za-z0-9,./ -]{6,45})/i
  );
  const fromLabel = normalizeDate(labeled?.[1]);
  if (fromLabel) return fromLabel;

  // 2) Fallback: collect all ISO or text dates and pick the latest one (avoids Effective/Start Date)
  const candidates = [
    ...[...text.matchAll(/\b20\d{2}[-/]\d{1,2}[-/]\d{1,2}\b/g)].map((m) => normalizeDate(m[0])),
    ...[
      ...text.matchAll(
        /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+20\d{2}\b/gi
      ),
    ].map((m) => normalizeDate(m[0])),
    ...[
      ...text.matchAll(
        /\b\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?,?\s+20\d{2}\b/gi
      ),
    ].map((m) => normalizeDate(m[0])),
  ]
    .filter(Boolean)
    .sort();

  return candidates.length > 0 ? candidates[candidates.length - 1] : null;
}

function parseNoticeDays(text) {
  const labeled = text.match(
    /(?:Cancellation\s*)?Notice(?:\s*Period)?\s*[:\-]?\s*(\d{1,3})\s*days?/i
  );
  if (labeled?.[1]) return Number(labeled[1]);

  const prior = text.match(
    /(\d{1,3})\s*[-]?\s*days?\s*(?:prior|advance|written|before|canc(?:el|ell)ed)/i
  );
  if (prior?.[1]) return Number(prior[1]);

  return 30;
}

function parseCategory(title, text) {
  // 1) Explicit "Category: ..." field in Confluence page
  const labeled = text.match(
    /(?:Category|Software\s*Type|Department|Tool\s*Type)\s*[:\-]?\s*([A-Za-z &/\-]{3,40}?)(?=\s+(?:Annual\s*Cost|Renewal\s*Date|Notice\s*Period|Vendor|Effective\s*Date|$))/i
  );
  if (labeled?.[1]) {
    return labeled[1].trim();
  }

  // 2) Smart keyword inference across title + content
  const haystack = `${title || ''} ${text || ''}`;
  for (const rule of CATEGORY_RULES) {
    if (rule.pattern.test(haystack)) {
      return rule.category;
    }
  }

  return null;
}

export function parseContractPage(page) {
  const text = String(page?.content || '');
  return {
    vendorName: parseVendorName(page?.title, text),
    annualCost: parseAnnualCost(text),
    renewalDate: parseRenewalDate(text),
    noticeDays: parseNoticeDays(text),
    category: parseCategory(page?.title, text),
    confluenceUrl: page?.confluencePageUrl || '',
  };
}




