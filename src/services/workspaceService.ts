import type { SportsCard } from '../types.ts';
import { SORT_BIN_META } from '../types.ts';

export interface DriveFileSummary {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
}

export interface FormResponseRow {
  responseId: string;
  createTime: string;
  answers: Array<{ question: string; value: string }>;
}

const SHEET_HEADERS = [
  'ID',
  'Player',
  'Sport',
  'Year',
  'Brand',
  'Set',
  'Card #',
  'Team',
  'Parallel',
  'Serial #',
  'Rookie',
  'Auto',
  'Graded',
  'Grade Est.',
  'Condition Score',
  'Sort Bin',
  'Est. Low ($)',
  'Est. Mid ($)',
  'Est. High ($)',
  'eBay Title',
  'Status',
  'Source',
  'eBay Description',
];

function cardToRow(c: SportsCard): (string | number)[] {
  return [
    c.id,
    c.playerName,
    c.sport,
    c.year,
    c.brand,
    c.setName,
    c.cardNumber,
    c.team,
    c.parallel,
    c.serialNumber || '',
    c.isRookie ? 'Yes' : 'No',
    c.isAutographed ? 'Yes' : 'No',
    c.isGraded ? c.grader || 'Yes' : 'No',
    c.gradeEstimate || '',
    Number(c.conditionScore ?? 0).toFixed(2),
    SORT_BIN_META[c.sortBin]?.label ?? c.sortBin,
    Number(c.estimatedPriceLow ?? 0).toFixed(2),
    Number(c.estimatedPriceMid ?? 0).toFixed(2),
    Number(c.estimatedPriceHigh ?? 0).toFixed(2),
    c.ebayTitle || '',
    c.listingStatus,
    c.scanSource,
    c.ebayDescription || '',
  ];
}

async function googleFetch(url: string, accessToken: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${accessToken}`);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(url, { ...init, headers });
  if (res.status === 401) {
    throw new Error('GOOGLE_AUTH_EXPIRED');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg =
      (data as { error?: { message?: string } })?.error?.message ||
      `Google API error (${res.status})`;
    throw new Error(msg);
  }
  return data;
}

// ── Google Drive Listings ────────────────────────────────────────────────────
export async function listUserSpreadsheets(accessToken: string): Promise<DriveFileSummary[]> {
  const q = encodeURIComponent("mimeType='application/vnd.google-apps.spreadsheet' and trashed=false");
  const url = `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=15&orderBy=modifiedTime%20desc&fields=files(id,name,mimeType,modifiedTime)`;
  const data = (await googleFetch(url, accessToken)) as { files?: DriveFileSummary[] };
  return data.files ?? [];
}

export async function listUserForms(accessToken: string): Promise<DriveFileSummary[]> {
  const q = encodeURIComponent("mimeType='application/vnd.google-apps.form' and trashed=false");
  const url = `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=15&orderBy=modifiedTime%20desc&fields=files(id,name,mimeType,modifiedTime)`;
  const data = (await googleFetch(url, accessToken)) as { files?: DriveFileSummary[] };
  return data.files ?? [];
}

// ── Google Sheets Sync ───────────────────────────────────────────────────────
export async function createCardInventorySheet(
  accessToken: string,
  title: string,
  cards: SportsCard[],
): Promise<{ spreadsheetId: string; spreadsheetUrl: string; rowsWritten: number }> {
  const created = (await googleFetch(
    'https://sheets.googleapis.com/v4/spreadsheets',
    accessToken,
    {
      method: 'POST',
      body: JSON.stringify({
        properties: { title },
        sheets: [{ properties: { title: 'CardVault Inventory' } }],
      }),
    },
  )) as { spreadsheetId: string; spreadsheetUrl: string };

  const safeId = encodeURIComponent(created.spreadsheetId);
  const values = [SHEET_HEADERS, ...cards.map(cardToRow)];

  await googleFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${safeId}/values/${encodeURIComponent("'CardVault Inventory'!A1")}?valueInputOption=USER_ENTERED`,
    accessToken,
    {
      method: 'PUT',
      body: JSON.stringify({ values }),
    },
  );

  return {
    spreadsheetId: created.spreadsheetId,
    spreadsheetUrl: created.spreadsheetUrl,
    rowsWritten: cards.length,
  };
}

export async function syncCardsToExistingSheet(
  accessToken: string,
  spreadsheetId: string,
  cards: SportsCard[],
): Promise<{ spreadsheetUrl: string; sheetTab: string; rowsWritten: number }> {
  const safeId = encodeURIComponent(spreadsheetId.trim());
  const meta = (await googleFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${safeId}?fields=spreadsheetUrl,sheets.properties.title`,
    accessToken,
  )) as {
    spreadsheetUrl?: string;
    sheets?: Array<{ properties?: { title?: string } }>;
  };

  const firstTab = meta.sheets?.[0]?.properties?.title || 'Sheet1';
  const values = [SHEET_HEADERS, ...cards.map(cardToRow)];
  const range = encodeURIComponent(`'${firstTab.replace(/'/g, "''")}'!A1`);

  // Clear old rows before updating to keep inventory synced cleanly
  await googleFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${safeId}/values/${encodeURIComponent(`'${firstTab.replace(/'/g, "''")}'!A:Z`)}:clear`,
    accessToken,
    { method: 'POST' },
  );

  await googleFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${safeId}/values/${range}?valueInputOption=USER_ENTERED`,
    accessToken,
    {
      method: 'PUT',
      body: JSON.stringify({ values }),
    },
  );

  return {
    spreadsheetUrl: meta.spreadsheetUrl || `https://docs.google.com/spreadsheets/d/${safeId}/edit`,
    sheetTab: firstTab,
    rowsWritten: cards.length,
  };
}

// ── Google Forms Buyer Offer / Card Intake Integration ───────────────────────
export async function createBuyerOfferForm(
  accessToken: string,
  title: string,
  highlightCards: SportsCard[],
): Promise<{ formId: string; responderUri: string; editUrl: string }> {
  const created = (await googleFetch('https://forms.googleapis.com/v1/forms', accessToken, {
    method: 'POST',
    body: JSON.stringify({
      info: {
        title,
        documentTitle: title,
      },
    }),
  })) as { formId: string; responderUri?: string };

  const safeFormId = encodeURIComponent(created.formId.trim());
  const cardOptions =
    highlightCards.length > 0
      ? highlightCards.slice(0, 15).map((c) => ({
          value: `${c.year} ${c.brand} ${c.playerName} #${c.cardNumber} ($${Number(c.estimatedPriceMid || 0).toFixed(2)})`.slice(0, 120),
        }))
      : [{ value: 'General Collection Inquiry' }];

  await googleFetch(`https://forms.googleapis.com/v1/forms/${safeFormId}:batchUpdate`, accessToken, {
    method: 'POST',
    body: JSON.stringify({
      requests: [
        {
          updateFormInfo: {
            info: {
              description:
                'Submit an offer, trade proposal, or consignment card intake request directly into CardVault XR.',
            },
            updateMask: 'description',
          },
        },
        {
          createItem: {
            item: {
              title: 'Buyer / Collector Name',
              questionItem: {
                question: { required: true, textQuestion: { paragraph: false } },
              },
            },
            location: { index: 0 },
          },
        },
        {
          createItem: {
            item: {
              title: 'Contact Email or eBay Handle',
              questionItem: {
                question: { required: true, textQuestion: { paragraph: false } },
              },
            },
            location: { index: 1 },
          },
        },
        {
          createItem: {
            item: {
              title: 'Card of Interest',
              questionItem: {
                question: {
                  required: false,
                  choiceQuestion: {
                    type: 'DROP_DOWN',
                    options: cardOptions,
                  },
                },
              },
            },
            location: { index: 2 },
          },
        },
        {
          createItem: {
            item: {
              title: 'Offer Amount (USD) or Trade Notes',
              questionItem: {
                question: { required: true, textQuestion: { paragraph: true } },
              },
            },
            location: { index: 3 },
          },
        },
      ],
    }),
  });

  const info = (await googleFetch(
    `https://forms.googleapis.com/v1/forms/${safeFormId}`,
    accessToken,
  )) as { responderUri?: string };

  return {
    formId: created.formId,
    responderUri: info.responderUri || created.responderUri || `https://docs.google.com/forms/d/${safeFormId}/viewform`,
    editUrl: `https://docs.google.com/forms/d/${safeFormId}/edit`,
  };
}

export async function fetchFormResponses(
  accessToken: string,
  formId: string,
): Promise<{ title: string; responderUri: string; responses: FormResponseRow[] }> {
  const safeFormId = encodeURIComponent(formId.trim());
  const form = (await googleFetch(
    `https://forms.googleapis.com/v1/forms/${safeFormId}`,
    accessToken,
  )) as {
    info?: { title?: string };
    responderUri?: string;
    items?: Array<{
      title?: string;
      questionItem?: { question?: { questionId?: string } };
    }>;
  };

  const questionTitles = new Map<string, string>();
  for (const item of form.items ?? []) {
    const qid = item.questionItem?.question?.questionId;
    if (qid) questionTitles.set(qid, item.title || 'Question');
  }

  const respData = (await googleFetch(
    `https://forms.googleapis.com/v1/forms/${safeFormId}/responses`,
    accessToken,
  )) as {
    responses?: Array<{
      responseId?: string;
      createTime?: string;
      answers?: Record<
        string,
        {
          textAnswers?: { answers?: Array<{ value?: string }> };
        }
      >;
    }>;
  };

  const responses: FormResponseRow[] = (respData.responses ?? []).map((r) => {
    const entries = Object.entries(r.answers ?? {}).map(([qid, ans]) => ({
      question: questionTitles.get(qid) || qid,
      value: (ans.textAnswers?.answers ?? []).map((a) => a.value ?? '').join(', '),
    }));
    return {
      responseId: r.responseId || '',
      createTime: r.createTime || '',
      answers: entries,
    };
  });

  return {
    title: form.info?.title || 'Google Form',
    responderUri: form.responderUri || `https://docs.google.com/forms/d/${safeFormId}/viewform`,
    responses,
  };
}
