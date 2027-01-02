/**
 * parse-manual-instant (BACKGROUND version)
 *
 * Called by the app after ticket-sold photos are uploaded to Supabase Storage.
 * Receives JSON: { storeKey, recordId, recordDate, selectedBusinessDate, imageUrls }
 * Fetches each image, sends all to OpenAI, then patches the cloud state row
 * so that the scan record transitions from "processing" → "pending-review".
 *
 * Deploy as: supabase/functions/parse-manual-instant/index.ts
 */

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function parseJsonContent(content: string) {
  const trimmed = content.trim();
  try { return JSON.parse(trimmed); } catch { /* fall through */ }
  const match = trimmed.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("Model did not return JSON.");
  return JSON.parse(match[0]);
}

async function urlToBase64(imageUrl: string): Promise<{ base64: string; mediaType: string }> {
  const response = await fetch(imageUrl);
  if (!response.ok) throw new Error(`Could not fetch image from storage (${response.status}).`);
  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  const contentType = response.headers.get("content-type") || "image/jpeg";
  const mediaType = contentType.split(";")[0].trim() || "image/jpeg";
  return { base64: btoa(binary), mediaType };
}

function buildManualInstantPrompt(businessDate: string): string {
  return `
You extract Ohio Lottery manual instant sold ticket lines from multiple receipt photos.
These photos are usually 3-4 pages and may overlap. Return strict JSON only, no markdown.

CRITICAL DATE RULE:
- The receipt may have a printer timestamp at the very top — IGNORE that date.
- The correct report/business date appears DIRECTLY BELOW the section header that says "INSTANT TICKET SOLD HISTORY", "TICKET SOLD HISTORY", or "SALES SUMMARY". It is the date that describes the period covered by this report.
- Return that date as reportDate in YYYY-MM-DD format.
- If the year is missing from the receipt date, infer it from the selected business date: ${businessDate || "unknown"}.
- If no report date is visible at all, return an empty reportDate, set reportDateVerified to false, and add a warning. Never substitute the selected date for an unreadable receipt date.

Task:
- Read every visible sold ticket line.
- Extract the exact 4-digit game number/book number when visible. Never infer missing digits. If unreadable, place the line under unmatchedLines.
- Extract the dollar amount for that line. Amounts may be negative or explicitly zero. Use dollars, not ticket counts. Return null when unreadable; never use zero to mean unknown. If any component of a game's total is unreadable, return null for that game total and include the line in unmatchedLines.
- If the same exact line appears twice because two photos overlap, count it once.
- If the same game number appears multiple times with different amounts or clearly separate lines, keep/add them.
- Do not rely on game name spelling.

Return:
{
  "reportDate": "YYYY-MM-DD or empty string",
  "reportDateVerified": true or false,
  "lines": [
    {
      "gameNumber": "1053",
      "amount": 50,
      "page": 1,
      "rawText": "short OCR text for audit",
      "duplicate": false,
      "confidence": "high" | "medium" | "low"
    }
  ],
  "noSales": false,
  "totalsByGame": [
    { "gameNumber": "1053", "amount": 50, "lineCount": 2, "confidence": "high" }
  ],
  "duplicatesRemoved": [
    { "gameNumber": "1053", "amount": 30, "pages": [1, 2], "reason": "overlap duplicate" }
  ],
  "unmatchedLines": [
    { "amount": 10, "page": 2, "rawText": "line where game number was unreadable" }
  ],
  "warnings": []
}

Important:
- totalsByGame amount must equal the sum of non-duplicate lines for that game.
- Preserve 4 digits including leading zero if visible, for example 0762. Only set noSales to true if the report explicitly says there were no sales; do not use it for unreadable or cropped images.
- If uncertain whether a repeated same-value line is a duplicate, mark confidence low and include a warning.
`.trim();
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);

  const openAiKey = Deno.env.get("OPENAI_API_KEY");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (!openAiKey) return jsonResponse({ error: "OPENAI_API_KEY is not set." }, 500);
  if (!supabaseUrl) return jsonResponse({ error: "SUPABASE_URL is not set." }, 500);
  if (!supabaseServiceKey) return jsonResponse({ error: "SUPABASE_SERVICE_ROLE_KEY is not set." }, 500);

  let body: {
    storeKey?: string;
    recordId?: string;
    recordDate?: string;
    selectedBusinessDate?: string;
    preserveSelectedDate?: boolean;
    imageUrls?: string[];
  };

  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body." }, 400);
  }

  const { storeKey, recordId, recordDate, selectedBusinessDate, imageUrls } = body;
  if (!storeKey || !recordId || !imageUrls?.length) {
    return jsonResponse({ error: "Missing required fields: storeKey, recordId, imageUrls." }, 400);
  }

  const businessDate = selectedBusinessDate || recordDate || "";

  try {
    // 1. Fetch all images from storage and convert to base64 (max 6)
    const imageContent: { type: string; image_url: string }[] = [];
    for (const url of imageUrls.slice(0, 6)) {
      const { base64, mediaType } = await urlToBase64(url);
      imageContent.push({ type: "input_image", image_url: `data:${mediaType};base64,${base64}` });
    }

    // 2. Call OpenAI with all images
    const prompt = buildManualInstantPrompt(businessDate);
    const openAiResponse = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${openAiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4.1-mini",
        input: [
          {
            role: "user",
            content: [
              { type: "input_text", text: prompt },
              ...imageContent,
            ],
          },
        ],
        temperature: 0,
      }),
    });

    if (!openAiResponse.ok) {
      const errorText = await openAiResponse.text();
      throw new Error(`OpenAI error ${openAiResponse.status}: ${errorText.slice(0, 400)}`);
    }

    const aiResult = await openAiResponse.json();
    const outputText = aiResult.output_text ||
      aiResult.output?.flatMap((item: { content?: { text?: string; output_text?: string }[] }) => item.content || [])
        ?.map((c: { text?: string; output_text?: string }) => c.text || c.output_text || "")
        ?.join("\n") || "";

    if (!outputText.trim()) throw new Error("OpenAI returned no readable text.");
    const parsed = parseJsonContent(outputText);

    // Normalize reportDate
    const rawDate: string = parsed.reportDate || "";
    let reportDate = rawDate;
    if (/^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(rawDate)) {
      const parts = rawDate.split("/");
      const year = parts[2].length === 2 ? `20${parts[2]}` : parts[2];
      reportDate = `${year}-${parts[0].padStart(2, "0")}-${parts[1].padStart(2, "0")}`;
    }
    const validIso = /^\d{4}-\d{2}-\d{2}$/.test(reportDate);
    const validated = validIso ? new Date(reportDate + "T12:00:00Z") : null;
    const verified = Boolean(validated && !Number.isNaN(validated.getTime()) && validated.toISOString().slice(0, 10) === reportDate && parsed.reportDateVerified !== false);
    parsed.reportDateVerified = verified;
    parsed.reportDate = verified ? reportDate : "";

    // Updated clients keep the upload under the selected date and explicitly
    // check the receipt date before allowing any data entry or submission.
    const targetDate = body.preserveSelectedDate ? (businessDate || recordDate || "") : (parsed.reportDate || businessDate || recordDate || "");

    // 3. Read current cloud state
    const readRes = await fetch(
      `${supabaseUrl}/rest/v1/app_state_snapshots?store_key=eq.${encodeURIComponent(storeKey)}&select=state,updated_at`,
      {
        headers: {
          apikey: supabaseServiceKey,
          Authorization: `Bearer ${supabaseServiceKey}`,
          "Content-Type": "application/json",
        },
      },
    );

    if (!readRes.ok) {
      const text = await readRes.text();
      throw new Error(`Could not read cloud state (${readRes.status}): ${text.slice(0, 300)}`);
    }

    const rows: { state: Record<string, unknown>; updated_at: string }[] = await readRes.json();
    if (!rows.length) throw new Error("Cloud state row not found.");
    const cloudState = rows[0].state as {
      scanRecords?: Record<string, {
        id?: string;
        status?: string;
        parsedReportDate?: string;
        parsed?: unknown;
        processedAt?: string;
        processingError?: string;
        totals?: unknown;
      }[]>;
    };

    const scanRecords: Record<string, {
      id?: string;
      status?: string;
      parsedReportDate?: string;
      parsed?: unknown;
      processedAt?: string;
      processingError?: string;
      totals?: unknown;
    }[]> = cloudState.scanRecords
      ? JSON.parse(JSON.stringify(cloudState.scanRecords))
      : {};

    // 4. Find and update the specific scan record by id
    let found = false;
    for (const date of Object.keys(scanRecords)) {
      const records = scanRecords[date] || [];
      const idx = records.findIndex((r) => r?.id === recordId);
      if (idx >= 0) {
        const existing = records[idx];
        records.splice(idx, 1);
        if (!records.length) delete scanRecords[date];
        else scanRecords[date] = records;

        scanRecords[targetDate] = scanRecords[targetDate] || [];
        scanRecords[targetDate].push({
          ...existing,
          status: "pending-review",
          parsed,
          parsedReportDate: parsed.reportDate,
          processedAt: new Date().toISOString(),
          processingError: "",
        });
        found = true;
        break;
      }
    }

    if (!found) {
      return jsonResponse({ ok: true, warning: "Record not found by id; parsed result not saved.", parsed });
    }

    // 5. Write updated state back
    const updatedState = { ...cloudState, scanRecords };
    const writeRes = await fetch(
      `${supabaseUrl}/rest/v1/app_state_snapshots?store_key=eq.${encodeURIComponent(storeKey)}`,
      {
        method: "PATCH",
        headers: {
          apikey: supabaseServiceKey,
          Authorization: `Bearer ${supabaseServiceKey}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify({ state: updatedState, updated_at: new Date().toISOString() }),
      },
    );

    if (!writeRes.ok) {
      const text = await writeRes.text();
      throw new Error(`Could not write cloud state (${writeRes.status}): ${text.slice(0, 300)}`);
    }

    return jsonResponse({ ok: true, parsed, targetDate });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";

    // Attempt to mark the record as parse-error in cloud state
    try {
      const readRes2 = await fetch(
        `${supabaseUrl}/rest/v1/app_state_snapshots?store_key=eq.${encodeURIComponent(storeKey)}&select=state`,
        {
          headers: {
            apikey: supabaseServiceKey!,
            Authorization: `Bearer ${supabaseServiceKey}`,
            "Content-Type": "application/json",
          },
        },
      );
      if (readRes2.ok) {
        const rows2: { state: Record<string, unknown> }[] = await readRes2.json();
        if (rows2.length) {
          const cs = rows2[0].state as {
            scanRecords?: Record<string, { id?: string; status?: string; processedAt?: string; processingError?: string }[]>;
          };
          const sr = cs.scanRecords ? JSON.parse(JSON.stringify(cs.scanRecords)) : {};
          for (const date of Object.keys(sr)) {
            const idx = (sr[date] || []).findIndex((r: { id?: string }) => r?.id === recordId);
            if (idx >= 0) {
              sr[date][idx] = { ...sr[date][idx], status: "parse-error", processingError: message, processedAt: new Date().toISOString() };
              await fetch(`${supabaseUrl}/rest/v1/app_state_snapshots?store_key=eq.${encodeURIComponent(storeKey)}`, {
                method: "PATCH",
                headers: {
                  apikey: supabaseServiceKey!,
                  Authorization: `Bearer ${supabaseServiceKey}`,
                  "Content-Type": "application/json",
                  Prefer: "return=minimal",
                },
                body: JSON.stringify({ state: { ...cs, scanRecords: sr }, updated_at: new Date().toISOString() }),
              });
              break;
            }
          }
        }
      }
    } catch { /* best effort */ }

    return jsonResponse({ error: message }, 500);
  }
});
