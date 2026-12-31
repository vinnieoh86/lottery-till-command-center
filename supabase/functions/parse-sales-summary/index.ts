/**
 * parse-sales-summary (BACKGROUND version)
 *
 * Called by the app after a photo is uploaded to Supabase Storage.
 * Receives JSON: { storeKey, recordId, recordDate, selectedBusinessDate, imageUrl }
 * Fetches the image, sends it to OpenAI, then patches the cloud state row
 * so that the scan record transitions from "processing" → "pending-review".
 *
 * Deploy as: supabase/functions/parse-sales-summary/index.ts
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

function buildSalesSummaryPrompt(businessDate: string): string {
  return `
You extract values from an Ohio Lottery SALES SUMMARY receipt photo.

CRITICAL DATE RULE:
- The receipt has TWO dates: (1) a printer timestamp near the very top (ignore this), and (2) the report/business date printed DIRECTLY BELOW the "SALES SUMMARY - DAY" or "SALES SUMMARY" section header (this is the one you must return).
- The correct date appears immediately after the "SALES SUMMARY" heading line, often labeled "DAY" or showing the period covered by the report.
- DO NOT use the printer timestamp at the top of the receipt.
- If the DAY date under the SALES SUMMARY header is visible, convert it to YYYY-MM-DD. If the year is missing, infer it from the selected business date: ${businessDate || "unknown"}.
- If you cannot read the DAY date at all, return an empty reportDate, set reportDateVerified to false, and add a warning. Never substitute the selected date for an unreadable receipt date.

Return strict JSON only, no markdown, no explanation.

Fields required:
{
  "reportDate": "YYYY-MM-DD or empty string",
  "reportDateVerified": true or false,
  "grossSales": number or null,
  "onlineCancels": number or null,
  "onlineCashes": number or null,
  "cashlessOnlineOnlySales": number or null,
  "instantCashes": number or null,
  "cashlessInstantSales": number or null,
  "officePayout": number or null,
  "misprintWithoutCancel": number or null,
  "adjustments": number or null,
  "confidence": "high" | "medium" | "low",
  "fieldConfidence": {"grossSales": "high" | "medium" | "low", "...": "high" | "medium" | "low"},
  "warnings": string[]
}

Label mapping:
- Gross Sales → grossSales
- ONLINE section: Cancels → onlineCancels
- ONLINE section: Cashes → onlineCashes
- Cashless Online Sales → cashlessOnlineOnlySales
- Adjustments in returned JSON = combined total of any visible Lottery Cash + Adjustments + Coupons + Promo lines added together
- INSTANT section: Cashes or Instant Cashes → instantCashes (use the dollar amount on the right, not the small count on the left)
- Cashless Instant Sales → cashlessInstantSales
- Office Payout → officePayout
- Misprint W/Out Cancel / Misprint Without Cancel / Misprint w/out cancel → misprintWithoutCancel

Return null for a missing or unreadable value. A literal zero is valid only when the printed value is explicitly zero. Never infer a number from a missing line. For each field, give fieldConfidence; mark low when any digit is uncertain and use null for unreadable numbers. If adjustments components are unclear, return null for adjustments rather than an incomplete sum. Never fail entirely because one field is missing.
Do not calculate cashless total; the app does it.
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
    imageUrl?: string;
  };

  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body." }, 400);
  }

  const { storeKey, recordId, recordDate, selectedBusinessDate, imageUrl } = body;
  if (!storeKey || !recordId || !imageUrl) {
    return jsonResponse({ error: "Missing required fields: storeKey, recordId, imageUrl." }, 400);
  }

  const businessDate = selectedBusinessDate || recordDate || "";

  try {
    // 1. Fetch image from storage and convert to base64
    const { base64, mediaType } = await urlToBase64(imageUrl);

    // 2. Call OpenAI with the image
    const prompt = buildSalesSummaryPrompt(businessDate);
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
              { type: "input_image", image_url: `data:${mediaType};base64,${base64}` },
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

    // 3. Read current cloud state from Supabase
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
      }[]>;
    };
    const scanRecords: Record<string, {
      id?: string;
      status?: string;
      parsedReportDate?: string;
      parsed?: unknown;
      processedAt?: string;
      processingError?: string;
    }[]> = cloudState.scanRecords
      ? JSON.parse(JSON.stringify(cloudState.scanRecords))
      : {};

    // 4. Find and update the specific scan record by id
    let found = false;
    const allDates = Object.keys(scanRecords);
    for (const date of allDates) {
      const records = scanRecords[date] || [];
      const idx = records.findIndex((r) => r?.id === recordId);
      if (idx >= 0) {
        const existing = records[idx];
        records.splice(idx, 1);
        if (!records.length) delete scanRecords[date];
        else scanRecords[date] = records;

        // Move to targetDate if different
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
      // If not found by id (e.g. the record was on a different date key), just return success
      // The app will pick up results on next cloud sync
      return jsonResponse({ ok: true, warning: "Record not found by id; parsed result not saved to cloud state.", parsed });
    }

    // 5. Write updated state back to Supabase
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
